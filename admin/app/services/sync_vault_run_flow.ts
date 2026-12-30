/**
 * Sync Vault (JustInCase fork): what one run does, start to finish, and the
 * other steps the queue jobs take (prune, recovery when the worker starts).
 *
 * The BullMQ jobs in app/jobs/sync_vault_*_job.ts are thin wrappers around the
 * functions here. Everything is injected (service, db reads, runner, clock,
 * stamp lister, logger), so the spec drives it with fakes. This module imports
 * no Adonis service, model or logger.
 *
 * Nothing here throws: every failure ends as a finished run (or a log line when
 * there is no run to finish). BullMQ retries are off for runs (attempts 1); the
 * next scheduled run is the retry.
 */
import type { SyncVaultJob, SyncVaultRun, SyncVaultRunStatus } from '../../types/sync-vault.js'
import { scrubForLog } from '../utils/sync_vault_conf.js'
import { TRASH_DIR_NAME, formatStamp, isStamp, validateSlug } from '../utils/sync_vault_paths.js'
import {
  SYNC_VAULT_FLOOR_BYTES,
  evaluatePreflight,
  maxDeleteFor,
} from '../utils/sync_vault_preflight.js'
import { listExpiredStamps } from '../utils/sync_vault_prune.js'
import type {
  SyncVaultRunnerJob,
  SyncVaultRunnerRemote,
  SyncVaultRunnerResult,
  SyncVaultSizeResult,
  SyncVaultSyncInput,
  SyncVaultSyncResult,
} from './sync_vault_runner.js'
import type { DirentLike, SyncVaultDb, SyncVaultFinishInput } from './sync_vault_service.js'

export const RUN_MESSAGE_MAX = 300

// ── Dependencies ──────────────────────────────────────────────────────────────

/** The service methods the flow calls (SyncVaultService fits). */
export interface RunFlowService {
  startRun(runId: number): Promise<SyncVaultRun>
  finishRun(runId: number, input: SyncVaultFinishInput): Promise<SyncVaultRun>
  /** Only disk.free_bytes is read. */
  overview(): Promise<{ disk: { free_bytes: number | null } }>
}

/** The row reads (and two narrow writes) the flow needs; lucidSyncVaultDb fits. */
export type RunFlowDb = Pick<
  SyncVaultDb,
  | 'findRun'
  | 'findJob'
  | 'findRemote'
  | 'findActiveRun'
  | 'listActiveRuns'
  | 'listJobs'
  | 'updateRun'
>

/** The runner methods the flow calls (SyncVaultRunner fits). */
export interface RunFlowRunner {
  preflight(job: SyncVaultRunnerJob, remote: SyncVaultRunnerRemote): Promise<SyncVaultSizeResult>
  sync(input: SyncVaultSyncInput): Promise<SyncVaultSyncResult>
  localSize(job: Pick<SyncVaultJob, 'id' | 'slug'>): Promise<SyncVaultSizeResult>
  prune(job: Pick<SyncVaultJob, 'id' | 'slug'>, stamp: string): Promise<SyncVaultRunnerResult>
}

export interface RunFlowLogger {
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
}

export interface RunFlowDeps {
  service: RunFlowService
  db: RunFlowDb
  runner: RunFlowRunner
  now: () => Date
  /** Stamp folder names under storage/vault/.trash/<slug> (see makeStampLister). */
  listStamps: (slug: string) => Promise<string[]>
  logger: RunFlowLogger
}

export interface RunRef {
  jobId: number
  /** The queued run; when absent, the job's active run is used. */
  runId?: number | null
  /** "Run anyway" after a source_empty refusal. */
  allowEmptySource?: boolean
}

export interface RunFlowOutcome {
  /** 'skipped' when there was no queued run to start. */
  status: SyncVaultRunStatus | 'skipped'
  runId: number | null
  message: string
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** An error's message, scrubbed, one line, at most 300 characters. */
export function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const one = scrubForLog(raw || 'Unexpected error.')
    .replace(/\s+/g, ' ')
    .trim()
  return clip(one || 'Unexpected error.', RUN_MESSAGE_MAX)
}

const TOKEN_NOTE = 'A refreshed sign-in could not be saved; it is retried when the worker restarts.'

/** The notes a finished sync adds to its run summary: the stats line and a token warning. */
export function syncNotes(res: Pick<SyncVaultSyncResult, 'stats' | 'token'>): string | null {
  const parts: string[] = []
  if (res.stats) parts.push(`Last progress: ${res.stats}.`)
  if (res.token === 'save_failed') parts.push(TOKEN_NOTE)
  return parts.length ? parts.join(' ') : null
}

/**
 * Lists stamp folders of a job's trash with node:fs-like readdir. Symlinks and
 * names that are not stamps are skipped (never pruned); a missing folder is empty.
 */
export function makeStampLister(
  fs: { readdir(path: string, opts: { withFileTypes: true }): Promise<DirentLike[]> },
  storageRoot: string
): (slug: string) => Promise<string[]> {
  const root = storageRoot.replace(/\/+$/, '')
  return async (slug) => {
    if (validateSlug(slug) !== null) return []
    try {
      const entries = await fs.readdir(`${root}/vault/${TRASH_DIR_NAME}/${slug}`, {
        withFileTypes: true,
      })
      return entries
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && isStamp(e.name))
        .map((e) => e.name)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return []
      throw err
    }
  }
}

// ── Prune ─────────────────────────────────────────────────────────────────────

/** Purge the job's trash folders older than the retention. Never throws. */
export async function pruneExpired(
  deps: Pick<RunFlowDeps, 'runner' | 'now' | 'listStamps' | 'logger'>,
  job: Pick<SyncVaultJob, 'id' | 'slug'>
): Promise<{ pruned: string[]; failed: string[] }> {
  const pruned: string[] = []
  const failed: string[] = []
  let expired: string[]
  try {
    expired = listExpiredStamps(await deps.listStamps(job.slug), deps.now())
  } catch (err) {
    deps.logger.warn(`[SyncVault] Job ${job.id}: could not list its trash: ${errorText(err)}`)
    return { pruned, failed }
  }
  for (const stamp of expired) {
    try {
      const res = await deps.runner.prune({ id: job.id, slug: job.slug }, stamp)
      if (res.status === 'success') pruned.push(stamp)
      else {
        failed.push(stamp)
        deps.logger.warn(`[SyncVault] Job ${job.id}: prune of ${stamp} failed: ${res.summary}`)
      }
    } catch (err) {
      failed.push(stamp)
      deps.logger.warn(`[SyncVault] Job ${job.id}: prune of ${stamp} failed: ${errorText(err)}`)
    }
  }
  if (pruned.length) {
    deps.logger.info(`[SyncVault] Job ${job.id}: removed ${pruned.length} expired trash folder(s)`)
  }
  return { pruned, failed }
}

/** The nightly prune: every job without a queued or running run. Never throws. */
export async function pruneAllJobs(
  deps: Pick<RunFlowDeps, 'db' | 'runner' | 'now' | 'listStamps' | 'logger'>
): Promise<{ jobs: number; pruned: number; failed: number }> {
  const totals = { jobs: 0, pruned: 0, failed: 0 }
  let jobs: Awaited<ReturnType<RunFlowDb['listJobs']>>
  let busy: Set<number>
  try {
    jobs = await deps.db.listJobs()
    busy = new Set((await deps.db.listActiveRuns()).map((r) => r.job_id))
  } catch (err) {
    deps.logger.error(`[SyncVault] Prune: could not list jobs: ${errorText(err)}`)
    return totals
  }
  for (const job of jobs) {
    if (busy.has(job.id)) continue // the run prunes at its end
    const res = await pruneExpired(deps, job)
    totals.jobs++
    totals.pruned += res.pruned.length
    totals.failed += res.failed.length
  }
  return totals
}

// ── One run ───────────────────────────────────────────────────────────────────

/**
 * Start the queued run and carry it to the end:
 *   1. preflight with live numbers (source size, free disk) → refused, or failed
 *      when the source could not be measured;
 *   2. the sync (success / partial / failed / cancelled, mapped by the service);
 *   3. after success or partial, the copy's new size;
 *   4. prune of the job's expired trash folders;
 *   5. finishRun (the service keeps consecutive_failures and next_run_at).
 * Any thrown error finishes the run as failed with the message (300 chars).
 */
export async function executeRun(deps: RunFlowDeps, ref: RunRef): Promise<RunFlowOutcome> {
  const { db, service, runner, logger } = deps
  let runId: number
  let startedAt: Date
  try {
    const run = ref.runId ? await db.findRun(ref.runId) : await db.findActiveRun(ref.jobId)
    if (!run || run.status !== 'queued' || run.job_id !== ref.jobId) {
      const msg = `Job ${ref.jobId}: no queued run to start (${run ? `run ${run.id} is ${run.status}` : 'none found'}).`
      logger.warn(`[SyncVault] ${msg}`)
      return { status: 'skipped', runId: run?.id ?? null, message: msg }
    }
    runId = run.id
    const started = await service.startRun(runId)
    startedAt = started.started_at ? new Date(started.started_at) : deps.now()
  } catch (err) {
    // Cancelled while queued, or the database is unreachable: nothing was started.
    const msg = `Job ${ref.jobId}: run not started: ${errorText(err)}`
    logger.warn(`[SyncVault] ${msg}`)
    return { status: 'skipped', runId: ref.runId ?? null, message: msg }
  }

  const finish = async (input: SyncVaultFinishInput): Promise<RunFlowOutcome> => {
    const done = await service.finishRun(runId, input)
    return { status: done.status, runId, message: done.error_summary ?? 'Finished.' }
  }

  try {
    const job = await db.findJob(ref.jobId)
    if (!job) return await finish({ message: 'This job no longer exists.' })
    const remote = await db.findRemote(job.remote_id)
    if (!remote) return await finish({ message: "This job's source no longer exists." })
    const rJob: SyncVaultRunnerJob = {
      id: job.id,
      slug: job.slug,
      source_path: job.source_path,
      bwlimit: job.bwlimit,
      remote_kind: remote.kind,
      remote_share: remote.share,
    }
    const rRemote: SyncVaultRunnerRemote = { id: remote.id, rclone_section: remote.rclone_section }

    // 1. Preflight with live numbers.
    const pre = await runner.preflight(rJob, rRemote)
    if (pre.status !== 'success' || pre.bytes === null || pre.count === null) {
      const status = pre.status === 'cancelled' ? 'cancelled' : 'failed'
      return await finish({ result: { ...pre, status } })
    }
    const source = { bytes: pre.bytes, count: pre.count }
    const free = (await service.overview()).disk.free_bytes
    const verdict = evaluatePreflight({
      freeBytes: free ?? Number.NaN,
      floorBytes: SYNC_VAULT_FLOOR_BYTES,
      sourceBytes: source.bytes,
      sourceCount: source.count,
      folderBytes: job.size_bytes,
      folderCount: job.file_count,
      maxBytes: job.max_bytes,
      allowEmptySource: ref.allowEmptySource === true,
    })
    if (!verdict.ok) {
      logger.info(`[SyncVault] Run ${runId} refused (${verdict.reason}): ${verdict.message}`)
      return await finish({ outcome: 'refused', message: verdict.message, source })
    }

    // 2. The sync.
    const res = await runner.sync({
      runId,
      job: rJob,
      remote: rRemote,
      stamp: formatStamp(startedAt),
      maxDelete: maxDeleteFor(job.file_count),
    })
    const notes = syncNotes(res)
    if (res.token === 'save_failed') {
      logger.warn(`[SyncVault] Run ${runId}: refreshed token not saved (kept for the next start)`)
    }

    // 3. The copy's size after a run that changed it.
    let local: { bytes: number; count: number } | null = null
    if (res.status === 'success' || res.status === 'partial') {
      try {
        const size = await runner.localSize(rJob)
        if (size.status === 'success' && size.bytes !== null && size.count !== null) {
          local = { bytes: size.bytes, count: size.count }
        } else {
          logger.warn(`[SyncVault] Run ${runId}: could not measure the copy: ${size.summary}`)
        }
      } catch (err) {
        logger.warn(`[SyncVault] Run ${runId}: could not measure the copy: ${errorText(err)}`)
      }
    }

    // 4. Prune expired trash folders (never the one this run just made).
    await pruneExpired(deps, rJob)

    // 5. Record the end.
    const result: SyncVaultRunnerResult = {
      exitCode: res.exitCode,
      status: res.status,
      summary: notes && res.status !== 'success' ? `${res.summary} ${notes}` : res.summary,
      detail: res.detail,
      needsSignin: res.needsSignin,
    }
    const outcome = await finish({ result, source, local })
    if (res.status === 'success' && notes) {
      // finishRun clears the summary on success; keep the stats line and any token note.
      await db.updateRun(runId, { error_summary: clip(notes, RUN_MESSAGE_MAX) })
      outcome.message = notes
    }
    if (res.stats) logger.info(`[SyncVault] Run ${runId}: ${res.stats}`)
    return outcome
  } catch (err) {
    const message = errorText(err)
    logger.error(`[SyncVault] Run ${runId} failed: ${message}`)
    try {
      return await finish({ message })
    } catch (finishErr) {
      logger.error(
        `[SyncVault] Run ${runId}: could not record the failure: ${errorText(finishErr)}`
      )
      return { status: 'failed', runId, message }
    }
  }
}

// ── Worker start ──────────────────────────────────────────────────────────────

export interface RecoverDeps {
  runner: { reapOrphans(): Promise<number[]> }
  service: Pick<RunFlowService, 'finishRun'>
  db: Pick<RunFlowDb, 'listActiveRuns'>
  /** Re-adds a queued run's BullMQ job (a no-op when it is still there). */
  enqueue: (jobId: number, runId: number) => Promise<unknown>
  logger: RunFlowLogger
}

/**
 * Once, when the process that runs the sync-vault queue starts, before any run:
 * remove leftover rclone containers, mark every run still 'running' as
 * 'interrupted' (this process just started, so none of them is really running),
 * and re-add queued runs to the queue in case Redis lost them. Never throws.
 */
export async function recoverAfterRestart(
  deps: RecoverDeps
): Promise<{ reaped: number[]; interrupted: number[]; requeued: number[] }> {
  const out = { reaped: [] as number[], interrupted: [] as number[], requeued: [] as number[] }
  try {
    out.reaped = await deps.runner.reapOrphans()
  } catch (err) {
    deps.logger.warn(`[SyncVault] Could not clean up leftover containers: ${errorText(err)}`)
  }
  let active: Awaited<ReturnType<RunFlowDb['listActiveRuns']>> = []
  try {
    active = await deps.db.listActiveRuns()
  } catch (err) {
    deps.logger.warn(`[SyncVault] Could not list unfinished runs: ${errorText(err)}`)
    return out
  }
  for (const run of active) {
    try {
      if (run.status === 'running') {
        await deps.service.finishRun(run.id, { outcome: 'interrupted' })
        out.interrupted.push(run.id)
      } else {
        await deps.enqueue(run.job_id, run.id)
        out.requeued.push(run.id)
      }
    } catch (err) {
      deps.logger.warn(`[SyncVault] Run ${run.id}: recovery failed: ${errorText(err)}`)
    }
  }
  if (out.reaped.length || out.interrupted.length || out.requeued.length) {
    deps.logger.info(
      `[SyncVault] Worker start: ${out.reaped.length} container(s) removed, ` +
        `${out.interrupted.length} run(s) interrupted, ${out.requeued.length} queued run(s) re-added`
    )
  }
  return out
}
