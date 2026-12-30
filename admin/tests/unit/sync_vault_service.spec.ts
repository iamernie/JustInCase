import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import * as nodeFs from 'node:fs/promises'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LOW_FREE_BYTES,
  REMOVED_CAP_PER_STAMP,
  SyncVaultError,
  SyncVaultService,
  cleanRcloneMessage,
  diskLevel,
  mapFinishStatus,
  type SyncVaultDb,
  type SyncVaultJobRow,
  type SyncVaultRemoteRow,
  type SyncVaultRunRow,
  type SyncVaultServiceFs,
  type SyncVaultServiceRunner,
} from '../../app/services/sync_vault_service.js'
import type {
  SyncVaultCommandOutput,
  SyncVaultRunnerResult,
  SyncVaultTestOutput,
} from '../../app/services/sync_vault_runner.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const GiB = 1024 ** 3
const PASSWORD = 'Hunter2-Very$ecret'
const PASSWORD_2 = 'second-Pa55word'
const TOKEN_TEXT = '{"access_token":"AAA-tok","refresh_token":"RRR-tok"}'
/** Strings that must never appear in anything the service returns or logs. */
const SECRETS = [PASSWORD, PASSWORD_2, 'OBSCURED', 'AAA-tok', 'RRR-tok', 'hunter2']

const NOW = new Date(2026, 11, 21, 14, 0, 0, 0) // local time

// ── Fakes ─────────────────────────────────────────────────────────────────────

class MemoryDb implements SyncVaultDb {
  remotes = new Map<number, SyncVaultRemoteRow>()
  jobs = new Map<number, SyncVaultJobRow>()
  runs = new Map<number, SyncVaultRunRow>()
  private ids = { remote: 0, job: 0, run: 0 }

  async listRemotes() {
    return [...this.remotes.values()].map((r) => ({ ...r }))
  }
  async findRemote(id: number) {
    const r = this.remotes.get(id)
    return r ? { ...r } : null
  }
  async insertRemote(row: Omit<SyncVaultRemoteRow, 'id'>) {
    const r = { ...row, id: ++this.ids.remote }
    this.remotes.set(r.id, r)
    return { ...r }
  }
  async updateRemote(id: number, patch: Partial<SyncVaultRemoteRow>) {
    this.remotes.set(id, { ...this.remotes.get(id)!, ...patch })
  }
  async deleteRemote(id: number) {
    this.remotes.delete(id)
  }
  async countJobsUsingRemote(remoteId: number) {
    return [...this.jobs.values()].filter((j) => j.remote_id === remoteId).length
  }
  async listJobs() {
    return [...this.jobs.values()].map((j) => ({ ...j }))
  }
  async findJob(id: number) {
    const j = this.jobs.get(id)
    return j ? { ...j } : null
  }
  async findJobBySlug(slug: string) {
    const j = [...this.jobs.values()].find((x) => x.slug === slug)
    return j ? { ...j } : null
  }
  async insertJob(row: Omit<SyncVaultJobRow, 'id'>) {
    const j = { ...row, id: ++this.ids.job }
    this.jobs.set(j.id, j)
    return { ...j }
  }
  async updateJob(id: number, patch: Partial<SyncVaultJobRow>) {
    this.jobs.set(id, { ...this.jobs.get(id)!, ...patch })
  }
  async deleteJob(id: number) {
    this.jobs.delete(id)
    for (const [k, r] of this.runs) if (r.job_id === id) this.runs.delete(k)
  }
  async findRun(id: number) {
    const r = this.runs.get(id)
    return r ? { ...r } : null
  }
  async listRuns(jobId: number, limit: number) {
    return [...this.runs.values()]
      .filter((r) => r.job_id === jobId)
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
  }
  async findActiveRun(jobId: number) {
    return (
      [...this.runs.values()].find(
        (r) => r.job_id === jobId && (r.status === 'queued' || r.status === 'running')
      ) ?? null
    )
  }
  async listActiveRuns() {
    return [...this.runs.values()].filter((r) => r.status === 'queued' || r.status === 'running')
  }
  async insertRun(row: Omit<SyncVaultRunRow, 'id'>) {
    const r = { ...row, id: ++this.ids.run }
    this.runs.set(r.id, r)
    return { ...r }
  }
  async updateRun(id: number, patch: Partial<SyncVaultRunRow>) {
    this.runs.set(id, { ...this.runs.get(id)!, ...patch })
  }
}

/** Records argv; config create/delete edit the real master file in the temp root like rclone would. */
class FakeRunner implements SyncVaultServiceRunner {
  calls: string[][] = []
  restores: Array<{ job: { id: number; slug: string }; stamp: string; path: string }> = []
  failNext: SyncVaultCommandOutput | null = null
  testOutput: SyncVaultTestOutput = {
    exitCode: 0,
    stdout: 'a/\nb.txt\n',
    stderr: '',
    missing: false,
    timedOut: false,
  }
  private obscureCount = 0
  private master: string
  constructor(master: string) {
    this.master = master
  }

  async configCommand(argv: string[]): Promise<SyncVaultCommandOutput> {
    this.calls.push([...argv])
    if (this.failNext) {
      const out = this.failNext
      this.failNext = null
      return out
    }
    if (argv[0] === 'obscure') {
      return {
        exitCode: 0,
        stdout: `OBSCURED${String(++this.obscureCount).padStart(4, '0')}\n`,
        stderr: '',
      }
    }
    const [, verb, section] = argv
    const text = existsSync(this.master) ? readFileSync(this.master, 'utf8') : ''
    if (verb === 'create') {
      const pairs = argv.slice(4).filter((a) => !a.startsWith('--'))
      const block = [
        `[${section}]`,
        `type = ${argv[3]}`,
        ...pairs.map((p) => p.replace('=', ' = ')),
      ]
      writeFileSync(this.master, `${text}${block.join('\n')}\n\n`)
    } else if (verb === 'delete') {
      const out: string[] = []
      let skip = false
      for (const line of text.split('\n')) {
        if (/^\[.*\]$/.test(line.trim())) skip = line.trim() === `[${section}]`
        if (!skip) out.push(line)
      }
      writeFileSync(this.master, out.join('\n'))
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  async testRemote(): Promise<SyncVaultTestOutput> {
    return this.testOutput
  }

  async restore(job: { id: number; slug: string }, stamp: string, path: string) {
    this.restores.push({ job: { id: job.id, slug: job.slug }, stamp, path })
    const ok: SyncVaultRunnerResult = {
      exitCode: 0,
      status: 'success',
      summary: 'Finished.',
      detail: null,
      needsSignin: false,
    }
    return ok
  }
}

type StatFs = { bsize: number; blocks: number; bavail: number }

function harness(opts: { free?: number; total?: number; statfsFails?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jic-sv-service-'))
  const disk = { free: opts.free ?? 500 * GiB, total: opts.total ?? 1024 * GiB }
  const statfs = async (): Promise<StatFs> => {
    if (opts.statfsFails) throw Object.assign(new Error('nope'), { code: 'ENOSYS' })
    return { bsize: 4096, blocks: disk.total / 4096, bavail: disk.free / 4096 }
  }
  const fs = {
    mkdir: nodeFs.mkdir,
    chmod: nodeFs.chmod,
    writeFile: nodeFs.writeFile,
    readFile: nodeFs.readFile,
    readdir: nodeFs.readdir,
    lstat: nodeFs.lstat,
    realpath: nodeFs.realpath,
    rm: nodeFs.rm,
    open: nodeFs.open,
    statfs,
  } as unknown as SyncVaultServiceFs
  const db = new MemoryDb()
  const master = join(root, 'sync-vault', 'rclone.conf')
  const runner = new FakeRunner(master)
  const logs: string[] = []
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) }
  const clock = { now: NOW }
  const service = new SyncVaultService({ db, fs, runner, root, logger, now: () => clock.now })
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  return { root, db, runner, logs, clock, service, master, disk, cleanup }
}

function assertNoSecrets(value: unknown, label = 'value') {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of SECRETS) {
    assert.ok(!s.includes(secret), `${label} contains ${secret}: ${s}`)
  }
}

async function rejectsWith(p: Promise<unknown>, code: string, field?: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof SyncVaultError, `not a SyncVaultError: ${String(err)}`)
    assert.equal(err.code, code, err.message)
    if (field !== undefined) assert.equal(err.field, field)
    assertNoSecrets(err.message, 'error message')
    return true
  })
}

const NEXTCLOUD = {
  name: 'Family cloud',
  kind: 'nextcloud' as const,
  url: 'https://cloud.example.com/',
  username: 'someone',
  password: PASSWORD,
}

const JOB = {
  name: 'Cabnet',
  slug: 'cabnet',
  source_path: 'Cabnet',
  schedule_kind: 'daily' as const,
  schedule_time: '03:30',
}

const success = (extra: Partial<SyncVaultRunnerResult> = {}): SyncVaultRunnerResult => ({
  exitCode: 0,
  status: 'success',
  summary: 'Finished.',
  detail: null,
  needsSignin: false,
  ...extra,
})

// ── Sources ───────────────────────────────────────────────────────────────────

test('nextcloud: obscure first (password last argv), then config create with the WebDAV root filled in', async () => {
  const h = harness()
  try {
    const remote = await h.service.createRemote(NEXTCLOUD)
    assert.deepEqual(h.runner.calls, [
      ['obscure', '--', PASSWORD],
      [
        'config',
        'create',
        'jic_1',
        'webdav',
        'url=https://cloud.example.com/remote.php/dav/files/someone',
        'vendor=nextcloud',
        'user=someone',
        'pass=OBSCURED0001',
        '--non-interactive',
        '--no-obscure',
      ],
    ])
    assert.equal(remote.rclone_section, 'jic_1')
    assert.equal(remote.secret_set, true)
    assert.equal(remote.auth_state, 'ok')
    assert.equal(remote.url, 'https://cloud.example.com/remote.php/dav/files/someone')
    assertNoSecrets(remote, 'createRemote result')
    // Master config and its folder were created with tight modes.
    assert.equal(statSync(h.master).mode & 0o777, 0o600)
    assert.equal(statSync(join(h.root, 'sync-vault')).mode & 0o777, 0o700)
  } finally {
    h.cleanup()
  }
})

test('smb: config create with host, share, user, domain and the obscured pass', async () => {
  const h = harness()
  try {
    const remote = await h.service.createRemote({
      name: 'NAS',
      kind: 'smb',
      host: 'nas.local',
      share: 'family',
      username: 'someone',
      domain: 'HOME',
      password: PASSWORD,
    })
    assert.deepEqual(h.runner.calls[1], [
      'config',
      'create',
      'jic_1',
      'smb',
      'host=nas.local',
      'share=family',
      'user=someone',
      'domain=HOME',
      'pass=OBSCURED0001',
      '--non-interactive',
      '--no-obscure',
    ])
    assert.equal(remote.host, 'nas.local')
    assertNoSecrets(remote)
  } finally {
    h.cleanup()
  }
})

test('OAuth kinds: placeholder section only, needs_signin, no obscure, password ignored', async () => {
  const h = harness()
  try {
    const remote = await h.service.createRemote({
      name: 'OneDrive',
      kind: 'onedrive',
      password: PASSWORD,
    })
    assert.deepEqual(h.runner.calls, [
      ['config', 'create', 'jic_1', 'onedrive', '--non-interactive'],
    ])
    assert.equal(remote.auth_state, 'needs_signin')
    assert.equal(remote.secret_set, false)
  } finally {
    h.cleanup()
  }
})

test('edit: a blank password keeps the stored one; only changed keys go to config update', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    h.runner.calls = []

    for (const password of ['', null, undefined]) {
      const r = await h.service.updateRemote(id, { name: 'Renamed', password })
      assert.equal(r.secret_set, true)
      assert.equal(r.name, 'Renamed')
    }
    assert.deepEqual(h.runner.calls, [], 'name-only edits never touch rclone.conf')

    await h.service.updateRemote(id, { username: 'other' })
    assert.deepEqual(h.runner.calls, [
      ['config', 'update', 'jic_1', 'user=other', '--non-interactive', '--no-obscure'],
    ])
    assert.equal(h.db.remotes.get(id)!.username, 'other')
    assert.equal(h.db.remotes.get(id)!.rclone_section, 'jic_1', 'section name never changes')

    h.runner.calls = []
    const r = await h.service.updateRemote(id, { password: PASSWORD_2 })
    assert.deepEqual(h.runner.calls, [
      ['obscure', '--', PASSWORD_2],
      ['config', 'update', 'jic_1', 'pass=OBSCURED0002', '--non-interactive', '--no-obscure'],
    ])
    assertNoSecrets(r)
    await rejectsWith(h.service.updateRemote(id, { kind: 'smb' }), 'invalid', 'kind')
  } finally {
    h.cleanup()
  }
})

test('delete: refused while a job uses the source; otherwise config delete and the row goes', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: id })
    await rejectsWith(h.service.deleteRemote(id), 'in_use')
    assert.ok(h.db.remotes.has(id))

    await h.service.deleteJob(job.id)
    h.runner.calls = []
    await h.service.deleteRemote(id)
    assert.deepEqual(h.runner.calls, [['config', 'delete', 'jic_1']])
    assert.equal(h.db.remotes.has(id), false)
    assert.ok(!readFileSync(h.master, 'utf8').includes('[jic_1]'))
  } finally {
    h.cleanup()
  }
})

test('create: an rclone failure removes the row again and the error is scrubbed', async () => {
  const h = harness()
  try {
    // Fail the config create (the second call), not the obscure.
    const original = h.runner.configCommand.bind(h.runner)
    let n = 0
    h.runner.configCommand = async (argv: string[]) => {
      if (++n === 2) {
        h.runner.calls.push(argv)
        return {
          exitCode: 1,
          stdout: '',
          stderr: '2026/12/21 14:00:00 CRITICAL: Failed to create: pass=OBSCURED0001 rejected',
        }
      }
      return original(argv)
    }
    await rejectsWith(h.service.createRemote(NEXTCLOUD), 'rclone_failed')
    assert.equal(h.db.remotes.size, 0)
  } finally {
    h.cleanup()
  }
})

test('source validation: required fields, URL rules, SMB host and share', async () => {
  const h = harness()
  try {
    await rejectsWith(h.service.createRemote({ ...NEXTCLOUD, name: ' ' }), 'invalid', 'name')
    await rejectsWith(h.service.createRemote({ ...NEXTCLOUD, url: 'ftp://x' }), 'invalid', 'url')
    await rejectsWith(
      h.service.createRemote({ ...NEXTCLOUD, url: 'https://u:p@cloud.example.com' }),
      'invalid',
      'url'
    )
    await rejectsWith(h.service.createRemote({ ...NEXTCLOUD, password: '' }), 'invalid', 'password')
    await rejectsWith(
      h.service.createRemote({ ...NEXTCLOUD, password: 'a\nb' }),
      'invalid',
      'password'
    )
    const smb = { name: 'NAS', kind: 'smb' as const, host: 'nas.local', share: 'a', username: 'u' }
    await rejectsWith(h.service.createRemote({ ...smb, host: '-bad host' }), 'invalid', 'host')
    await rejectsWith(h.service.createRemote({ ...smb, share: 'a/b' }), 'invalid', 'share')
    await rejectsWith(h.service.createRemote({ ...smb, kind: 'ftp' as never }), 'invalid', 'kind')
    assert.deepEqual(h.runner.calls, [], 'nothing reaches rclone on invalid input')
  } finally {
    h.cleanup()
  }
})

test('test connection: counts entries; failures are cleaned, scrubbed and set the auth state', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    let r = await h.service.testRemote(id)
    assert.equal(r.ok, true)
    assert.equal(r.message, 'Connected. 2 items at the top level.')

    h.runner.testOutput = {
      exitCode: 1,
      stdout: '',
      stderr:
        "2026/12/21 14:00:00 ERROR : : error listing: 401 Unauthorized pass=hunter2\n2026/12/21 14:00:00 Failed to lsf: couldn't list files: 401 Unauthorized",
      missing: false,
      timedOut: false,
    }
    r = await h.service.testRemote(id)
    assert.equal(r.ok, false)
    assert.equal(r.message, "couldn't list files: 401 Unauthorized")
    assert.equal(r.remote.auth_state, 'error')

    h.runner.testOutput = { ...h.runner.testOutput, stderr: 'ERROR : oauth2: "invalid_grant"' }
    r = await h.service.testRemote(id)
    assert.equal(r.remote.auth_state, 'needs_signin')
    assert.match(r.message, /^Sign in again/)

    h.runner.testOutput = { ...h.runner.testOutput, timedOut: true, exitCode: -1 }
    r = await h.service.testRemote(id)
    assert.match(r.message, /60 seconds/)
    assertNoSecrets(r)
  } finally {
    h.cleanup()
  }
})

test('cleanRcloneMessage strips the timestamp, level and "Failed to x:" prefixes and scrubs', () => {
  assert.equal(
    cleanRcloneMessage(
      '2026/12/21 14:00:00 CRITICAL: Failed to create file system for "jic_1:": didn\'t find section'
    ),
    "didn't find section"
  )
  assert.equal(
    cleanRcloneMessage('NOTICE: x\nplain last line token=abc'),
    'plain last line token=***'
  )
  assert.equal(cleanRcloneMessage(''), '')
})

// ── Jobs ──────────────────────────────────────────────────────────────────────

test('jobs: validation errors name the field and nothing is created', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const base = { ...JOB, remote_id: id }
    await rejectsWith(h.service.createJob({ ...base, slug: '_restored' }), 'invalid', 'slug')
    await rejectsWith(h.service.createJob({ ...base, slug: 'Bad Slug' }), 'invalid', 'slug')
    await rejectsWith(
      h.service.createJob({ ...base, source_path: '../etc' }),
      'invalid',
      'source_path'
    )
    await rejectsWith(
      h.service.createJob({ ...base, source_path: '/abs' }),
      'invalid',
      'source_path'
    )
    await rejectsWith(h.service.createJob({ ...base, bwlimit: '10 MB' }), 'invalid', 'bwlimit')
    await rejectsWith(
      h.service.createJob({ ...base, schedule_time: '25:00' }),
      'invalid',
      'schedule_time'
    )
    await rejectsWith(
      h.service.createJob({ ...base, schedule_kind: 'every_hours', schedule_hours: 0 }),
      'invalid',
      'schedule_hours'
    )
    await rejectsWith(
      h.service.createJob({ ...base, schedule_kind: 'every_hours', schedule_hours: 169 }),
      'invalid',
      'schedule_hours'
    )
    await rejectsWith(h.service.createJob({ ...base, max_bytes: -1 }), 'invalid', 'max_bytes')
    await rejectsWith(h.service.createJob({ ...base, remote_id: 99 }), 'invalid', 'remote_id')
    assert.equal(h.db.jobs.size, 0)

    const job = await h.service.createJob({ ...base, bwlimit: '2m' })
    assert.equal(job.bwlimit, '2M')
    await rejectsWith(h.service.createJob({ ...base, name: 'Again' }), 'invalid', 'slug')
    await rejectsWith(h.service.updateJob(job.id, { slug: 'other' }), 'invalid', 'slug')
  } finally {
    h.cleanup()
  }
})

test('jobs: an SMB folder that repeats the share name is refused on create and on update', async () => {
  const h = harness()
  const shareMessage = 'The share is already set on the server. Enter only folders inside it.'
  const refusedForShare = async (p: Promise<unknown>) => {
    await rejectsWith(p, 'invalid', 'source_path')
    await assert.rejects(p, (err: unknown) => (err as Error).message === shareMessage)
  }
  try {
    const smb = await h.service.createRemote({
      name: 'NAS',
      kind: 'smb',
      host: 'nas.local',
      share: 'Cabinet',
      username: 'someone',
      password: PASSWORD,
    })
    const cloud = await h.service.createRemote(NEXTCLOUD)
    const base = { ...JOB, remote_id: smb.id }

    // Create: the share name as the first segment, any case, alone or nested.
    for (const sourcePath of ['Cabinet', 'cabinet', 'CABINET/Taxes']) {
      await refusedForShare(h.service.createJob({ ...base, source_path: sourcePath }))
    }
    assert.equal(h.db.jobs.size, 0)

    // Empty (the whole share), a folder inside it, and a look-alike name are fine.
    const whole = await h.service.createJob({ ...base, source_path: '' })
    assert.equal(whole.source_path, '')
    const taxes = await h.service.createJob({
      ...base,
      name: 'Taxes',
      slug: 'taxes',
      source_path: 'Taxes',
    })
    await h.service.createJob({ ...base, name: 'Other', slug: 'other', source_path: 'Cabinets' })

    // Other kinds keep accepting a first segment that happens to match.
    const onCloud = await h.service.createJob({
      ...base,
      name: 'Cloud',
      slug: 'cloud',
      remote_id: cloud.id,
      source_path: 'Cabinet',
    })

    // Update: same remote, new path.
    await refusedForShare(h.service.updateJob(taxes.id, { source_path: 'cabinet/Taxes' }))
    assert.equal(h.db.jobs.get(taxes.id)?.source_path, 'Taxes')
    // Update: moving a job onto the SMB source with a path that repeats the share.
    await refusedForShare(h.service.updateJob(onCloud.id, { remote_id: smb.id }))
    assert.equal(h.db.jobs.get(onCloud.id)?.remote_id, cloud.id)
    // Update with a good path goes through.
    const moved = await h.service.updateJob(taxes.id, { source_path: 'Taxes/2025' })
    assert.equal(moved.source_path, 'Taxes/2025')
  } finally {
    h.cleanup()
  }
})

test('jobs: next_run_at per schedule; folders created 0755; edit recomputes only on schedule change', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const daily = await h.service.createJob({ ...JOB, remote_id: id })
    assert.equal(daily.next_run_at, new Date(2026, 11, 22, 3, 30).toISOString())
    assert.equal(statSync(join(h.root, 'vault', 'cabnet')).mode & 0o777, 0o755)
    assert.ok(existsSync(join(h.root, 'sync-vault', 'logs', 'cabnet')))

    const hourly = await h.service.createJob({
      name: 'Photos',
      slug: 'photos',
      remote_id: id,
      source_path: '',
      schedule_kind: 'every_hours',
      schedule_hours: 6,
    })
    assert.equal(hourly.next_run_at, new Date(NOW.getTime() + 6 * 3600_000).toISOString())

    const manual = await h.service.createJob({
      name: 'M',
      slug: 'm',
      remote_id: id,
      schedule_kind: 'manual',
    })
    assert.equal(manual.next_run_at, null)

    h.clock.now = new Date(2026, 11, 21, 16, 0)
    const renamed = await h.service.updateJob(daily.id, { name: 'Cabnet copy' })
    assert.equal(renamed.next_run_at, daily.next_run_at, 'a rename keeps next_run_at')
    const off = await h.service.updateJob(daily.id, { enabled: false })
    assert.equal(off.next_run_at, null)
    const back = await h.service.updateJob(daily.id, { enabled: true, schedule_time: '15:00' })
    assert.equal(back.next_run_at, new Date(2026, 11, 22, 15, 0).toISOString())
  } finally {
    h.cleanup()
  }
})

test('jobs: delete keeps the folder by default; delete_files removes copy, trash and _restored', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const a = await h.service.createJob({ ...JOB, remote_id: id })
    await h.service.deleteJob(a.id)
    assert.ok(existsSync(join(h.root, 'vault', 'cabnet')))

    const b = await h.service.createJob({ ...JOB, remote_id: id })
    mkdirSync(join(h.root, 'vault', '.trash', 'cabnet', '2026-12-20T0300'), { recursive: true })
    mkdirSync(join(h.root, 'vault', '_restored', 'cabnet'), { recursive: true })
    await h.service.markQueued(b.id)
    await rejectsWith(h.service.deleteJob(b.id, { deleteFiles: true }), 'busy')
    const run = [...h.db.runs.values()][0]
    await h.service.finishRun(run.id, { outcome: 'refused', message: 'x' })
    const res = await h.service.deleteJob(b.id, { deleteFiles: true })
    assert.equal(res.files_removed, true)
    for (const p of ['cabnet', '.trash/cabnet', '_restored/cabnet']) {
      assert.equal(existsSync(join(h.root, 'vault', p)), false, p)
    }
  } finally {
    h.cleanup()
  }
})

// ── Runs ──────────────────────────────────────────────────────────────────────

test('markQueued: creates a queued run and refuses a second one while queued or running', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: id })
    const run = await h.service.markQueued(job)
    assert.equal(run.status, 'queued')
    assert.equal(run.trigger, 'manual')
    await rejectsWith(h.service.markQueued(job.id, 'schedule'), 'busy')

    const started = await h.service.startRun(run.id)
    assert.equal(started.status, 'running')
    assert.equal(started.started_at, NOW.toISOString())
    assert.equal(started.log_file, `sync-vault/logs/cabnet/${run.id}.log`)
    await rejectsWith(h.service.markQueued(job.id), 'busy')
    await rejectsWith(h.service.startRun(run.id), 'invalid_state')

    await h.service.finishRun(run.id, { result: success() })
    const again = await h.service.markQueued(job.id, 'schedule')
    assert.equal(again.trigger, 'schedule')
    await rejectsWith(h.service.markQueued(999), 'not_found')
  } finally {
    h.cleanup()
  }
})

test('finishRun: maps every outcome and updates the job and the source', async () => {
  const h = harness()
  try {
    const { id: remoteId } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: remoteId })
    const finish = async (input: Parameters<SyncVaultService['finishRun']>[1]) => {
      const run = await h.service.markQueued(job.id)
      await h.service.startRun(run.id)
      const done = await h.service.finishRun(run.id, input)
      return { done, job: h.db.jobs.get(job.id)! }
    }

    let r = await finish({
      result: success(),
      local: { bytes: 100, count: 3 },
      source: { bytes: 90, count: 3 },
    })
    assert.equal(r.done.status, 'success')
    assert.equal(r.done.error_summary, null)
    assert.equal(r.done.exit_code, 0)
    assert.equal(r.done.source_bytes, 90)
    assert.equal(r.job.size_bytes, 100)
    assert.equal(r.job.file_count, 3)
    assert.equal(r.job.consecutive_failures, 0)
    assert.equal(r.job.last_run_id, r.done.id)
    assert.equal(r.job.next_run_at!.getTime(), new Date(2026, 11, 22, 3, 30).getTime())

    const failed = success({
      exitCode: 5,
      status: 'failed',
      summary: 'Could not reach the source.',
      detail: 'dial tcp: timeout',
    })
    r = await finish({ result: failed })
    assert.equal(r.done.status, 'failed')
    assert.equal(r.done.error_summary, 'Could not reach the source. (dial tcp: timeout)')
    assert.equal(r.job.consecutive_failures, 1)
    r = await finish({ result: failed })
    assert.equal(r.job.consecutive_failures, 2)

    r = await finish({
      result: success({
        exitCode: 6,
        status: 'partial',
        summary: 'Too many deletions; nothing more removed.',
      }),
      local: { bytes: 80, count: 2 },
    })
    assert.equal(r.done.status, 'partial')
    assert.equal(r.job.size_bytes, 80)
    assert.equal(r.job.consecutive_failures, 2, 'partial leaves the streak alone')

    r = await finish({
      result: success({ exitCode: 143, status: 'cancelled', summary: 'Cancelled.' }),
    })
    assert.equal(r.done.status, 'cancelled')
    assert.equal(r.job.consecutive_failures, 2)

    r = await finish({ outcome: 'refused', message: 'Needs about 9.0 GB, 2.0 GB free.' })
    assert.equal(r.done.status, 'refused')
    assert.equal(r.done.error_summary, 'Needs about 9.0 GB, 2.0 GB free.')
    assert.equal(r.done.exit_code, null)

    r = await finish({ outcome: 'interrupted' })
    assert.equal(r.done.status, 'interrupted')
    assert.equal(r.job.consecutive_failures, 3)

    r = await finish({ message: 'Docker said no' })
    assert.equal(r.done.status, 'failed')
    assert.equal(r.done.error_summary, 'Docker said no')

    r = await finish({
      result: success({ exitCode: 1, status: 'failed', summary: 'x', needsSignin: true }),
    })
    assert.equal(h.db.remotes.get(remoteId)!.auth_state, 'needs_signin')
    r = await finish({ result: success() })
    assert.equal(
      h.db.remotes.get(remoteId)!.auth_state,
      'ok',
      'a good run clears the sign-in warning'
    )
    assert.equal(r.job.consecutive_failures, 0)

    // A finished run is returned unchanged.
    const again = await h.service.finishRun(r.done.id, { outcome: 'interrupted' })
    assert.equal(again.status, 'success')
  } finally {
    h.cleanup()
  }
})

test('mapFinishStatus: secrets in summaries are scrubbed and clipped', () => {
  const m = mapFinishStatus({
    result: success({
      exitCode: 1,
      status: 'failed',
      summary: 'Failed',
      detail: `token=${TOKEN_TEXT}`,
    }),
  })
  assert.equal(m.status, 'failed')
  assertNoSecrets(m)
  const long = mapFinishStatus({ outcome: 'refused', message: 'x'.repeat(500) })
  assert.equal(long.error_summary!.length, 300)
  assert.equal(
    mapFinishStatus({ result: success({ exitCode: -1, status: 'failed', summary: 'Timed out' }) })
      .exit_code,
    null
  )
})

test('runLog: last 400 lines, every line scrubbed; a large file is read from the end', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: id })
    const run = await h.service.markQueued(job.id)
    const logDir = join(h.root, 'sync-vault', 'logs', 'cabnet')

    assert.deepEqual(await h.service.runLog(run.id), {
      run_id: run.id,
      lines: [],
      truncated: false,
    })

    const lines = Array.from({ length: 450 }, (_, i) => `2026/12/21 14:00:${i} INFO : line ${i}`)
    lines[440] = '2026/12/21 14:00:00 DEBUG : pass = hunter2'
    lines[445] = `2026/12/21 14:00:00 DEBUG : token = ${TOKEN_TEXT}`
    writeFileSync(join(logDir, `${run.id}.log`), lines.join('\n') + '\n')
    let tail = await h.service.runLog(run.id)
    assert.equal(tail.lines.length, 400)
    assert.equal(tail.truncated, true)
    assert.equal(tail.lines[399], '2026/12/21 14:00:449 INFO : line 449')
    assert.ok(tail.lines.some((l) => l.includes('pass = ***')))
    assertNoSecrets(tail, 'runLog')

    const big = Array.from({ length: 12_000 }, (_, i) => `INFO : ${'x'.repeat(60)} ${i}`)
    writeFileSync(join(logDir, `${run.id}.log`), big.join('\n') + '\n')
    tail = await h.service.runLog(run.id)
    assert.equal(tail.lines.length, 400)
    assert.ok(tail.lines[399].endsWith(' 11999'))
  } finally {
    h.cleanup()
  }
})

// ── Recently removed ──────────────────────────────────────────────────────────

test('listRemoved: grouped by stamp (newest first), files with size and mtime, junk folders skipped, 500 cap', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: id })
    const trash = join(h.root, 'vault', '.trash', 'cabnet')
    assert.deepEqual(await h.service.listRemoved(job.id), [])

    mkdirSync(join(trash, '2026-12-19T0300', 'sub'), { recursive: true })
    writeFileSync(join(trash, '2026-12-19T0300', 'a.txt'), 'aaa')
    writeFileSync(join(trash, '2026-12-19T0300', 'sub', 'b.txt'), 'bbbbb')
    mkdirSync(join(trash, '2026-12-21T0300'), { recursive: true })
    writeFileSync(join(trash, '2026-12-21T0300', 'c.txt'), 'c')
    mkdirSync(join(trash, 'not-a-stamp'), { recursive: true })
    writeFileSync(join(trash, 'not-a-stamp', 'x.txt'), 'x')
    mkdirSync(join(trash, '2026-12-20T0300'), { recursive: true }) // empty: not listed
    symlinkSync('/etc', join(trash, '2026-12-21T0300', 'escape'))

    const groups = await h.service.listRemoved(job.id)
    assert.deepEqual(
      groups.map((g) => g.stamp),
      ['2026-12-21T0300', '2026-12-19T0300']
    )
    assert.deepEqual(
      groups[1].files.map((f) => [f.path, f.size]),
      [
        ['a.txt', 3],
        ['sub/b.txt', 5],
      ]
    )
    assert.deepEqual(
      groups[0].files.map((f) => f.path),
      ['c.txt'],
      'symlinks are not listed'
    )
    assert.equal(groups[0].deleted_at, new Date(2026, 11, 21, 3, 0).toISOString())
    assert.match(groups[0].files[0].mtime, /^\d{4}-\d{2}-\d{2}T/)

    const many = join(trash, '2026-12-21T0400')
    mkdirSync(many)
    for (let i = 0; i <= REMOVED_CAP_PER_STAMP; i++) writeFileSync(join(many, `f${i}.txt`), '')
    const [capped] = await h.service.listRemoved(job.id)
    assert.equal(capped.stamp, '2026-12-21T0400')
    assert.equal(capped.files.length, REMOVED_CAP_PER_STAMP)
    assert.equal(capped.truncated, true)
  } finally {
    h.cleanup()
  }
})

test('restore: path rules and symlink escapes are refused; a good file goes to the runner', async () => {
  const h = harness()
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const job = await h.service.createJob({ ...JOB, remote_id: id })
    const stampDir = join(h.root, 'vault', '.trash', 'cabnet', '2026-12-20T0300')
    mkdirSync(join(stampDir, 'docs'), { recursive: true })
    writeFileSync(join(stampDir, 'docs', 'plan.odt'), 'old')
    mkdirSync(join(h.root, 'outside'))
    writeFileSync(join(h.root, 'outside', 'secret.txt'), 's')
    symlinkSync(join(h.root, 'outside'), join(stampDir, 'linkdir'))
    symlinkSync(join(h.root, 'outside', 'secret.txt'), join(stampDir, 'link.txt'))

    const s = '2026-12-20T0300'
    await rejectsWith(h.service.restore(job.id, 'yesterday', 'docs/plan.odt'), 'invalid', 'folder')
    await rejectsWith(h.service.restore(job.id, s, '../x'), 'invalid', 'path')
    await rejectsWith(h.service.restore(job.id, s, '/etc/passwd'), 'invalid', 'path')
    await rejectsWith(h.service.restore(job.id, s, 'linkdir/secret.txt'), 'invalid', 'path')
    await rejectsWith(h.service.restore(job.id, s, 'link.txt'), 'invalid', 'path')
    await rejectsWith(h.service.restore(job.id, s, 'docs'), 'invalid', 'path')
    await rejectsWith(h.service.restore(job.id, s, 'docs/missing.odt'), 'not_found')
    assert.equal(h.runner.restores.length, 0)

    const res = await h.service.restore(job.id, s, 'docs/plan.odt')
    assert.deepEqual(h.runner.restores, [
      { job: { id: job.id, slug: 'cabnet' }, stamp: s, path: 'docs/plan.odt' },
    ])
    assert.equal(res.restored_to, '_restored/cabnet/2026-12-20T0300/docs/plan.odt')
    assert.equal(h.db.runs.size, 0, 'restore records nothing in the database')
  } finally {
    h.cleanup()
  }
})

// ── Overview ──────────────────────────────────────────────────────────────────

test('diskLevel: red below the 5 GiB floor, amber below 20 GiB or 10 %, else ok', () => {
  assert.equal(diskLevel(4 * GiB, 1024 * GiB).level, 'critical')
  assert.equal(diskLevel(4 * GiB, 1024 * GiB).message, 'Syncs paused: disk almost full.')
  assert.equal(diskLevel(5 * GiB, 1024 * GiB).level, 'low', 'exactly at the floor is not red')
  assert.equal(diskLevel(LOW_FREE_BYTES - 1, 1024 * GiB).level, 'low')
  assert.equal(diskLevel(30 * GiB, 1024 * GiB).level, 'low', '30 GiB of 1 TiB is under 10 %')
  assert.equal(diskLevel(30 * GiB, 100 * GiB).level, 'ok')
  assert.equal(diskLevel(null, null).level, 'unknown')
})

test('overview: jobs with latest run, queue counts, disk level and trash size; no secrets', async () => {
  const h = harness({ free: 10 * GiB, total: 1024 * GiB })
  try {
    const { id } = await h.service.createRemote(NEXTCLOUD)
    const a = await h.service.createJob({ ...JOB, remote_id: id })
    const b = await h.service.createJob({ ...JOB, name: 'Photos', slug: 'photos', remote_id: id })
    const ra = await h.service.markQueued(a.id)
    await h.service.startRun(ra.id)
    await h.service.finishRun(ra.id, { result: success(), local: { bytes: 7, count: 1 } })
    const rb = await h.service.markQueued(b.id)
    await h.service.startRun(rb.id)
    const rq = await h.service.markQueued(a.id)

    const stamp = join(h.root, 'vault', '.trash', 'cabnet', '2026-12-20T0300', 'deep', 'er')
    mkdirSync(stamp, { recursive: true })
    writeFileSync(join(stamp, 'f.bin'), Buffer.alloc(1000))

    const o = await h.service.overview()
    assert.equal(o.disk.level, 'low')
    assert.equal(o.disk.free_bytes, 10 * GiB)
    assert.equal(o.disk.used_bytes, 1014 * GiB)
    assert.deepEqual(o.queue, { queued: 1, running: 1 })
    assert.deepEqual(o.trash, { bytes: 1000, complete: true })
    const ja = o.jobs.find((j) => j.id === a.id)!
    assert.equal(ja.latest_run!.id, rq.id, 'the queued run is the latest')
    assert.equal(ja.last_status, 'success')
    assert.equal(ja.active, true)
    assert.equal(ja.remote_name, 'Family cloud')
    assert.equal(o.jobs.find((j) => j.id === b.id)!.latest_run!.status, 'running')
    assertNoSecrets(o, 'overview')
    assertNoSecrets(await h.service.listRemotes(), 'listRemotes')
    assertNoSecrets(await h.service.listJobs(), 'listJobs')
    assertNoSecrets(h.logs, 'log lines')

    h.disk.free = 3 * GiB
    assert.equal((await h.service.overview()).disk.level, 'critical')
    h.disk.free = 400 * GiB
    assert.equal((await h.service.overview()).disk.level, 'ok')
  } finally {
    h.cleanup()
  }
})

test('overview: unreadable disk reads as unknown', async () => {
  const h = harness({ statfsFails: true })
  try {
    const o = await h.service.overview()
    assert.equal(o.disk.level, 'unknown')
    assert.equal(o.disk.free_bytes, null)
    assert.deepEqual(o.trash, { bytes: 0, complete: true })
  } finally {
    h.cleanup()
  }
})
