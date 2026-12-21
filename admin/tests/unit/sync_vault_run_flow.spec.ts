import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  executeRun,
  pruneAllJobs,
  recoverAfterRestart,
  syncNotes,
  type RunFlowDeps,
  type RunFlowRunner,
} from '../../app/services/sync_vault_run_flow.js'
import {
  mapFinishStatus,
  type SyncVaultFinishInput,
  type SyncVaultJobRow,
  type SyncVaultRemoteRow,
  type SyncVaultRunRow,
} from '../../app/services/sync_vault_service.js'
import type {
  SyncVaultRunnerResult,
  SyncVaultSizeResult,
  SyncVaultSyncInput,
  SyncVaultSyncResult,
} from '../../app/services/sync_vault_runner.js'
import { queueDueJobs, selectDueJobs } from '../../app/jobs/sync_vault_tick_job.js'
import { formatStamp } from '../../app/utils/sync_vault_paths.js'
import type { SyncVaultRun } from '../../types/sync-vault.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const GiB = 1024 ** 3
const NOW = new Date(2026, 11, 21, 14, 0, 0, 0) // local time
const HOUR = 3_600_000

function jobRow(over: Partial<SyncVaultJobRow> = {}): SyncVaultJobRow {
  return {
    id: 1,
    name: 'Photos',
    slug: 'photos',
    remote_id: 7,
    source_path: 'Photos',
    schedule_kind: 'every_hours',
    schedule_hours: 6,
    schedule_time: null,
    enabled: true,
    bwlimit: null,
    max_bytes: null,
    next_run_at: new Date(NOW.getTime() - 60_000),
    last_run_id: null,
    size_bytes: 1 * GiB,
    file_count: 1000,
    consecutive_failures: 0,
    ...over,
  }
}

const REMOTE: SyncVaultRemoteRow = {
  id: 7,
  name: 'Nextcloud',
  kind: 'nextcloud',
  rclone_section: 'jic_7',
  url: 'https://cloud.example.com/remote.php/dav/files/me',
  host: null,
  share: null,
  domain: null,
  username: 'me',
  secret_set: true,
  auth_state: 'ok',
  auth_message: null,
}

function runRow(over: Partial<SyncVaultRunRow> = {}): SyncVaultRunRow {
  return {
    id: 42,
    job_id: 1,
    trigger: 'schedule',
    status: 'queued',
    started_at: null,
    finished_at: null,
    source_bytes: null,
    source_files: null,
    bytes_transferred: null,
    files_removed: null,
    exit_code: null,
    error_summary: null,
    log_file: null,
    ...over,
  }
}

const ok = (over: Partial<SyncVaultRunnerResult> = {}): SyncVaultRunnerResult => ({
  exitCode: 0,
  status: 'success',
  summary: 'Finished.',
  detail: null,
  needsSignin: false,
  ...over,
})

const size = (bytes: number | null, count: number | null, over = {}): SyncVaultSizeResult => ({
  ...ok(),
  bytes,
  count,
  ...over,
})

// ── Fakes ─────────────────────────────────────────────────────────────────────

class World {
  runs = new Map<number, SyncVaultRunRow>([[42, runRow()]])
  jobs = new Map<number, SyncVaultJobRow>([[1, jobRow()]])
  remotes = new Map<number, SyncVaultRemoteRow>([[7, REMOTE]])
  calls: string[] = []
  finished: Array<{ runId: number; input: SyncVaultFinishInput }> = []
  runUpdates: Array<{ id: number; patch: Partial<SyncVaultRunRow> }> = []
  logs: string[] = []
  freeBytes: number | null = 100 * GiB
  stamps: string[] = []

  preflightResult: SyncVaultSizeResult = size(2 * GiB, 1200)
  syncResult: SyncVaultSyncResult | Error = { ...ok(), stats: null, token: 'unchanged' }
  localResult: SyncVaultSizeResult = size(2 * GiB, 1200)
  syncInput: SyncVaultSyncInput | null = null
  pruned: string[] = []

  runner: RunFlowRunner = {
    preflight: async () => {
      this.calls.push('preflight')
      return this.preflightResult
    },
    sync: async (input) => {
      this.calls.push('sync')
      this.syncInput = input
      if (this.syncResult instanceof Error) throw this.syncResult
      return this.syncResult
    },
    localSize: async () => {
      this.calls.push('localSize')
      return this.localResult
    },
    prune: async (_job, stamp) => {
      this.calls.push(`prune:${stamp}`)
      this.pruned.push(stamp)
      return ok()
    },
  }

  deps(): RunFlowDeps {
    const w = this
    return {
      service: {
        async startRun(runId) {
          w.calls.push('startRun')
          const run = w.runs.get(runId)!
          if (run.status !== 'queued') throw new Error(`Run ${runId} is ${run.status}, not queued.`)
          run.status = 'running'
          run.started_at = NOW
          return view(run)
        },
        async finishRun(runId, input) {
          w.calls.push('finishRun')
          w.finished.push({ runId, input })
          const run = w.runs.get(runId)!
          const mapped = mapFinishStatus(input)
          run.status = mapped.status
          run.error_summary = mapped.error_summary
          return view(run)
        },
        async overview() {
          w.calls.push('overview')
          return { disk: { free_bytes: w.freeBytes } }
        },
      },
      db: {
        findRun: async (id) => w.runs.get(id) ?? null,
        findJob: async (id) => w.jobs.get(id) ?? null,
        findRemote: async (id) => w.remotes.get(id) ?? null,
        findActiveRun: async (jobId) =>
          [...w.runs.values()].find(
            (r) => r.job_id === jobId && (r.status === 'queued' || r.status === 'running')
          ) ?? null,
        listActiveRuns: async () =>
          [...w.runs.values()].filter((r) => r.status === 'queued' || r.status === 'running'),
        listJobs: async () => [...w.jobs.values()],
        updateRun: async (id, patch) => {
          w.runUpdates.push({ id, patch })
          Object.assign(w.runs.get(id)!, patch)
        },
      },
      runner: this.runner,
      now: () => NOW,
      listStamps: async () => this.stamps,
      logger: {
        info: (m) => w.logs.push(`info ${m}`),
        warn: (m) => w.logs.push(`warn ${m}`),
        error: (m) => w.logs.push(`error ${m}`),
      },
    }
  }
}

function view(r: SyncVaultRunRow): SyncVaultRun {
  return {
    ...r,
    started_at: r.started_at ? r.started_at.toISOString() : null,
    finished_at: r.finished_at ? r.finished_at.toISOString() : null,
  }
}

const OLD_STAMP = formatStamp(new Date(NOW.getTime() - 10 * 24 * HOUR))
const FRESH_STAMP = formatStamp(new Date(NOW.getTime() - 2 * 24 * HOUR))

// ── Refused ───────────────────────────────────────────────────────────────────

test('refused (disk floor): never calls sync, records refused with the source size', async () => {
  const w = new World()
  w.freeBytes = 1 * GiB
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'refused')
  assert.ok(!w.calls.includes('sync'))
  assert.ok(!w.calls.includes('localSize'))
  assert.equal(w.finished.length, 1)
  assert.equal(w.finished[0].input.outcome, 'refused')
  assert.deepEqual(w.finished[0].input.source, { bytes: 2 * GiB, count: 1200 })
  assert.match(w.runs.get(42)!.error_summary!, /Not enough free space/)
})

test('refused (over the cap): never calls sync', async () => {
  const w = new World()
  w.jobs.set(1, jobRow({ max_bytes: 1 * GiB }))
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'refused')
  assert.ok(!w.calls.includes('sync'))
  assert.match(out.message, /cap/)
})

test('refused (unreadable free space): never calls sync', async () => {
  const w = new World()
  w.freeBytes = null
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'refused')
  assert.ok(!w.calls.includes('sync'))
})

test('source looks empty: refused, unless "Run anyway"', async () => {
  const w = new World()
  w.preflightResult = size(0, 0)
  assert.equal((await executeRun(w.deps(), { jobId: 1, runId: 42 })).status, 'refused')

  const w2 = new World()
  w2.preflightResult = size(0, 0)
  const out = await executeRun(w2.deps(), { jobId: 1, runId: 42, allowEmptySource: true })
  assert.equal(out.status, 'success')
  assert.ok(w2.calls.includes('sync'))
})

test('preflight that cannot reach the source: failed, sync never called', async () => {
  const w = new World()
  w.preflightResult = size(null, null, {
    exitCode: 7,
    status: 'failed',
    summary: 'Could not reach the source.',
  })
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'failed')
  assert.ok(!w.calls.includes('sync'))
})

// ── Success ───────────────────────────────────────────────────────────────────

test('success: sync, localSize, prune of expired stamps only, finishRun success', async () => {
  const w = new World()
  w.stamps = [OLD_STAMP, FRESH_STAMP, 'not-a-stamp']
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'success')
  assert.deepEqual(
    w.calls.filter((c) => c !== 'overview'),
    ['startRun', 'preflight', 'sync', 'localSize', `prune:${OLD_STAMP}`, 'finishRun']
  )
  assert.deepEqual(w.pruned, [OLD_STAMP])
  const input = w.finished[0].input
  assert.equal(input.result!.status, 'success')
  assert.deepEqual(input.local, { bytes: 2 * GiB, count: 1200 })
  assert.deepEqual(input.source, { bytes: 2 * GiB, count: 1200 })
  // Sync input: stamp from the run start, --max-delete from the last file count.
  assert.equal(w.syncInput!.stamp, formatStamp(NOW))
  assert.equal(w.syncInput!.maxDelete, 250)
  assert.equal(w.syncInput!.runId, 42)
  assert.equal(w.syncInput!.remote.rclone_section, 'jic_7')
})

test('success with a stats line and a failed token save: summary keeps both, not a failure', async () => {
  const w = new World()
  w.syncResult = { ...ok(), stats: '2 GiB / 2 GiB, 100%, 3 MiB/s, ETA 0s', token: 'save_failed' }
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'success')
  assert.equal(w.runs.get(42)!.status, 'success')
  assert.match(w.runs.get(42)!.error_summary!, /Last progress: 2 GiB/)
  assert.match(w.runs.get(42)!.error_summary!, /sign-in could not be saved/)
})

test('success without notes leaves the summary empty', async () => {
  const w = new World()
  await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(w.runs.get(42)!.error_summary, null)
  assert.equal(w.runUpdates.length, 0)
})

test("no runId: the job's queued run is used", async () => {
  const w = new World()
  const out = await executeRun(w.deps(), { jobId: 1 })
  assert.equal(out.runId, 42)
  assert.equal(out.status, 'success')
})

// ── Other mappings ────────────────────────────────────────────────────────────

test('partial: localSize still runs, status partial with the summary and stats', async () => {
  const w = new World()
  w.syncResult = {
    ...ok({ exitCode: 6, status: 'partial', summary: 'Too many deletions; nothing more removed.' }),
    stats: '1 GiB / 2 GiB, 50%, 1 MiB/s, ETA 10m',
    token: 'unchanged',
  }
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'partial')
  assert.ok(w.calls.includes('localSize'))
  assert.ok(w.finished[0].input.local)
  assert.match(w.runs.get(42)!.error_summary!, /Too many deletions.*Last progress: 1 GiB/)
})

test('failed: no localSize, prune still runs, status failed', async () => {
  const w = new World()
  w.stamps = [OLD_STAMP]
  w.syncResult = {
    ...ok({ exitCode: 3, status: 'failed', summary: 'Folder not found at source.' }),
    stats: null,
    token: 'unchanged',
  }
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'failed')
  assert.ok(!w.calls.includes('localSize'))
  assert.deepEqual(w.pruned, [OLD_STAMP])
  assert.equal(w.finished[0].input.local, null)
})

test('cancelled: status cancelled, no localSize', async () => {
  const w = new World()
  w.syncResult = {
    ...ok({ exitCode: 143, status: 'cancelled', summary: 'Cancelled.' }),
    stats: null,
    token: 'unchanged',
  }
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'cancelled')
  assert.ok(!w.calls.includes('localSize'))
})

test('thrown error: finished as failed with the message cut to 300 characters, never rethrown', async () => {
  const w = new World()
  w.syncResult = new Error(`Docker said no ${'x'.repeat(500)}`)
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'failed')
  const msg = w.finished[0].input.message!
  assert.ok(msg.length <= 300)
  assert.match(msg, /^Docker said no/)
  assert.equal(w.runs.get(42)!.status, 'failed')
  assert.ok(w.logs.some((l) => l.startsWith('error ')))
})

test('a run that is not queued (cancelled while waiting) is skipped', async () => {
  const w = new World()
  w.runs.set(42, runRow({ status: 'cancelled' }))
  const out = await executeRun(w.deps(), { jobId: 1, runId: 42 })
  assert.equal(out.status, 'skipped')
  assert.deepEqual(w.calls, [])
})

test('syncNotes', () => {
  assert.equal(syncNotes({ stats: null, token: 'unchanged' }), null)
  assert.equal(syncNotes({ stats: null, token: 'saved' }), null)
  assert.match(syncNotes({ stats: 'a / b, 1%, c, ETA d', token: 'unchanged' })!, /^Last progress/)
})

// ── Prune job and worker start ────────────────────────────────────────────────

test('pruneAllJobs skips jobs with an active run', async () => {
  const w = new World()
  w.jobs.set(2, jobRow({ id: 2, slug: 'docs' }))
  w.stamps = [OLD_STAMP]
  const res = await pruneAllJobs(w.deps())
  // Job 1 has queued run 42; only job 2 is pruned.
  assert.equal(res.jobs, 1)
  assert.equal(res.pruned, 1)
})

test('recoverAfterRestart: running runs interrupted, queued runs re-added, Docker errors logged', async () => {
  const w = new World()
  w.runs.set(43, runRow({ id: 43, job_id: 2, status: 'running' }))
  const deps = w.deps()
  const enqueued: Array<[number, number]> = []
  const res = await recoverAfterRestart({
    runner: {
      reapOrphans: async () => {
        throw new Error('connect ENOENT /var/run/docker.sock')
      },
    },
    service: deps.service,
    db: deps.db,
    enqueue: async (jobId, runId) => {
      enqueued.push([jobId, runId])
    },
    logger: deps.logger,
  })
  assert.deepEqual(res.interrupted, [43])
  assert.equal(w.runs.get(43)!.status, 'interrupted')
  assert.deepEqual(enqueued, [[1, 42]])
  assert.ok(w.logs.some((l) => l.startsWith('warn ') && /leftover containers/.test(l)))
})

// ── Tick: due selection ───────────────────────────────────────────────────────

test('selectDueJobs: manual, disabled, not yet due and busy jobs are skipped', () => {
  const past = new Date(NOW.getTime() - 1000)
  const jobs = [
    jobRow({ id: 1, next_run_at: past }),
    jobRow({ id: 2, schedule_kind: 'manual', next_run_at: past }),
    jobRow({ id: 3, enabled: false, next_run_at: past }),
    jobRow({ id: 4, next_run_at: new Date(NOW.getTime() + 1000) }),
    jobRow({ id: 5, next_run_at: past }),
    jobRow({ id: 6, next_run_at: null }),
    jobRow({ id: 7, next_run_at: NOW, schedule_kind: 'daily', schedule_time: '14:00' }),
  ]
  assert.deepEqual(
    selectDueJobs(jobs, NOW, [5]).map((j) => j.id),
    [1, 7]
  )
})

function tickDeps(jobs: SyncVaultJobRow[], active: SyncVaultRunRow[], busy = new Set<number>()) {
  const updates: Array<{ id: number; next: Date | null | undefined }> = []
  const enqueued: number[] = []
  let nextRun = 100
  return {
    updates,
    enqueued,
    deps: {
      db: {
        listJobs: async () => jobs,
        listActiveRuns: async () => active,
        updateJob: async (id: number, patch: Partial<SyncVaultJobRow>) => {
          updates.push({ id, next: patch.next_run_at })
        },
      },
      service: {
        markQueued: async (jobId: number) => {
          if (busy.has(jobId)) {
            throw Object.assign(new Error('busy'), { code: 'busy' })
          }
          return view(runRow({ id: nextRun++, job_id: jobId }))
        },
        finishRun: async () => view(runRow({ status: 'failed' })),
      },
      enqueue: async (jobId: number) => {
        enqueued.push(jobId)
      },
      now: () => NOW,
      logger: { info: () => undefined, warn: () => undefined },
    },
  }
}

test('queueDueJobs: next_run_at advanced before queueing, manual and active jobs skipped', async () => {
  const jobs = [jobRow({ id: 1 }), jobRow({ id: 2, schedule_kind: 'manual' }), jobRow({ id: 3 })]
  const t = tickDeps(jobs, [runRow({ id: 9, job_id: 3, status: 'running' })])
  const res = await queueDueJobs(t.deps)
  assert.deepEqual(res.queued, [1])
  assert.deepEqual(t.enqueued, [1])
  assert.equal(t.updates.length, 1)
  assert.equal(t.updates[0].id, 1)
  assert.equal(t.updates[0].next!.getTime(), NOW.getTime() + 6 * HOUR)
})

test('queueDueJobs: a busy job (run created elsewhere meanwhile) is not queued twice', async () => {
  const t = tickDeps([jobRow({ id: 1 })], [], new Set([1]))
  const res = await queueDueJobs(t.deps)
  assert.deepEqual(res.queued, [])
  assert.deepEqual(res.skipped, [1])
  assert.deepEqual(t.enqueued, [])
  // next_run_at is still advanced, so the next tick does not try again at once.
  assert.equal(t.updates.length, 1)
})
