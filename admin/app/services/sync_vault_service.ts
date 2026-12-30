/**
 * Sync Vault (JustInCase fork): the service layer.
 *
 * Sources (remotes), jobs, runs, the overview the settings page polls, the
 * "Recently removed" listing and restore. No HTTP here: the controller (S6)
 * validates requests, calls these methods and maps SyncVaultError codes to
 * status codes. The queue jobs (S5) call markQueued, startRun and finishRun.
 *
 * Secrets. Source passwords and OAuth tokens live only in the master
 * rclone.conf (storage/sync-vault/rclone.conf, 0600, directory 0700). rclone
 * owns that file: every change goes through `rclone config create|update|delete`
 * run by SyncVaultRunner.configCommand (no network, argv arrays, never a
 * shell), and passwords are obscured by `rclone obscure` first. Passwords are
 * write-only: no result of this service holds a password, token, secret or any
 * config text, a blank password on edit keeps the stored one, and there is no
 * reveal method. Every message and log line passes through scrubForLog.
 *
 * Dependencies are injected (db, fs, runner, now) so plain node:test specs can
 * use fakes. The Lucid adapter (lucidSyncVaultDb) and the Adonis logger are
 * loaded lazily, as in fallback_hotspot_service.ts, so this module loads
 * outside a booted app.
 */
import * as nodeFs from 'node:fs/promises'
import { posix } from 'node:path'
import { DateTime } from 'luxon'
import type SyncVaultJobModel from '#models/sync_vault_job'
import type SyncVaultRemoteModel from '#models/sync_vault_remote'
import type SyncVaultRunModel from '#models/sync_vault_run'
import type {
  SyncVaultAuthState,
  SyncVaultJob,
  SyncVaultRemote,
  SyncVaultRemoteKind,
  SyncVaultRun,
  SyncVaultRunStatus,
  SyncVaultRunTrigger,
  SyncVaultScheduleKind,
} from '../../types/sync-vault.js'
import { isValidBwlimit } from '../utils/sync_vault_commands.js'
import { extractSection, readSectionValue, scrubForLog } from '../utils/sync_vault_conf.js'
import {
  RESTORED_DIR_NAME,
  TRASH_DIR_NAME,
  isPathUnder,
  isStamp,
  parseStamp,
  resolveUnder,
  validateRestorePath,
  validateSlug,
  validateSourcePath,
} from '../utils/sync_vault_paths.js'
import { SYNC_VAULT_FLOOR_BYTES, formatSize } from '../utils/sync_vault_preflight.js'
import {
  MAX_SCHEDULE_HOURS,
  MIN_SCHEDULE_HOURS,
  computeNextRun,
  parseScheduleTime,
} from '../utils/sync_vault_schedule.js'
import {
  DRIVE_READONLY_SCOPE,
  isSigninKind,
  looksLikeSigninProblem,
  mapExitCode,
  parseTokenInput,
  validateSigninRedirect,
  type SigninFinishOutput,
  type SigninKind,
  type SigninStartOutput,
  type SyncVaultCommandOutput,
  type SyncVaultRunnerResult,
  type SyncVaultTestOutput,
} from './sync_vault_runner.js'

// ── Constants ─────────────────────────────────────────────────────────────────

export const DEFAULT_STORAGE_ROOT = '/app/storage'
export const REMOTE_KINDS: readonly SyncVaultRemoteKind[] = [
  'nextcloud',
  'webdav',
  'smb',
  'onedrive',
  'dropbox',
  'drive',
]
export const OAUTH_KINDS: readonly SyncVaultRemoteKind[] = ['onedrive', 'dropbox', 'drive']
export const SCHEDULE_KINDS: readonly SyncVaultScheduleKind[] = ['manual', 'every_hours', 'daily']

/** Runs kept per job (listRuns never returns more). */
export const MAX_RUNS_LISTED = 30
/** Lines returned by runLog. */
export const LOG_TAIL_LINES = 400
/** Bytes read from the end of a log file for runLog. */
const LOG_TAIL_BYTES = 512 * 1024
/** Files listed per trash folder in listRemoved. */
export const REMOVED_CAP_PER_STAMP = 500
/** Entries the overview's trash size walk visits before it stops (and says so). */
export const TRASH_WALK_MAX_ENTRIES = 50_000
/** Deepest folder level any walk descends to. */
const WALK_MAX_DEPTH = 32

/** The disk bar turns amber below this, or below LOW_FREE_RATIO of the disk. */
export const LOW_FREE_BYTES = 20 * 1024 * 1024 * 1024
export const LOW_FREE_RATIO = 0.1

const TEXT_MAX = 300
const NAME_MAX = 80
const ACTIVE: readonly SyncVaultRunStatus[] = ['queued', 'running']

// ── Errors ────────────────────────────────────────────────────────────────────

export type SyncVaultErrorCode =
  | 'invalid' // bad input (controller: 422)
  | 'not_found' // 404
  | 'in_use' // a source still used by jobs (409)
  | 'busy' // the job is already queued or running (409)
  | 'invalid_state' // a run is not in the state the call needs (409)
  | 'rclone_failed' // rclone refused a config change (502 or 422)
  | 'restore_failed' // the copy out of the trash failed (500)

/** A refusal with a plain, scrubbed message. `field` names the input field for 'invalid'. */
export class SyncVaultError extends Error {
  readonly code: SyncVaultErrorCode
  readonly field: string | null
  constructor(code: SyncVaultErrorCode, message: string, field: string | null = null) {
    super(clip(scrubForLog(message), TEXT_MAX))
    this.name = 'SyncVaultError'
    this.code = code
    this.field = field
  }
}

// ── Rows, the database interface and its Lucid implementation ─────────────────

export type SyncVaultRemoteRow = SyncVaultRemote
/** A job as stored. `last_status` is not a column: views derive it from last_run_id. */
export interface SyncVaultJobRow extends Omit<SyncVaultJob, 'next_run_at' | 'last_status'> {
  next_run_at: Date | null
}
export interface SyncVaultRunRow extends Omit<SyncVaultRun, 'started_at' | 'finished_at'> {
  started_at: Date | null
  finished_at: Date | null
}

type Patch<T> = Partial<Omit<T, 'id'>>

/** The queries this service makes. Lists come back in id order; runs newest first. */
export interface SyncVaultDb {
  listRemotes(): Promise<SyncVaultRemoteRow[]>
  findRemote(id: number): Promise<SyncVaultRemoteRow | null>
  insertRemote(row: Omit<SyncVaultRemoteRow, 'id'>): Promise<SyncVaultRemoteRow>
  updateRemote(id: number, patch: Patch<SyncVaultRemoteRow>): Promise<void>
  deleteRemote(id: number): Promise<void>
  countJobsUsingRemote(remoteId: number): Promise<number>

  listJobs(): Promise<SyncVaultJobRow[]>
  findJob(id: number): Promise<SyncVaultJobRow | null>
  findJobBySlug(slug: string): Promise<SyncVaultJobRow | null>
  insertJob(row: Omit<SyncVaultJobRow, 'id'>): Promise<SyncVaultJobRow>
  updateJob(id: number, patch: Patch<SyncVaultJobRow>): Promise<void>
  /** Deletes the job and its runs. */
  deleteJob(id: number): Promise<void>

  findRun(id: number): Promise<SyncVaultRunRow | null>
  /** Newest first. */
  listRuns(jobId: number, limit: number): Promise<SyncVaultRunRow[]>
  /** The job's queued or running run, if any. */
  findActiveRun(jobId: number): Promise<SyncVaultRunRow | null>
  /** Every queued or running run. */
  listActiveRuns(): Promise<SyncVaultRunRow[]>
  insertRun(row: Omit<SyncVaultRunRow, 'id'>): Promise<SyncVaultRunRow>
  updateRun(id: number, patch: Patch<SyncVaultRunRow>): Promise<void>
}

const toJs = (d: DateTime | null | undefined): Date | null => (d ? d.toJSDate() : null)
const toLuxon = (d: Date | null): DateTime | null => (d ? DateTime.fromJSDate(d) : null)
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v))
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

function remoteFromModel(m: SyncVaultRemoteModel): SyncVaultRemoteRow {
  return {
    id: m.id,
    name: m.name,
    kind: m.kind,
    rclone_section: m.rclone_section,
    url: m.url,
    host: m.host,
    share: m.share,
    domain: m.domain,
    username: m.username,
    secret_set: Boolean(m.secret_set),
    auth_state: m.auth_state,
    auth_message: m.auth_message,
  }
}

function jobFromModel(m: SyncVaultJobModel): SyncVaultJobRow {
  return {
    id: m.id,
    name: m.name,
    slug: m.slug,
    remote_id: m.remote_id,
    source_path: m.source_path ?? '',
    schedule_kind: m.schedule_kind,
    schedule_hours: numOrNull(m.schedule_hours),
    schedule_time: m.schedule_time,
    enabled: Boolean(m.enabled),
    bwlimit: m.bwlimit,
    max_bytes: numOrNull(m.max_bytes),
    next_run_at: toJs(m.next_run_at),
    last_run_id: numOrNull(m.last_run_id),
    size_bytes: num(m.size_bytes),
    file_count: num(m.file_count),
    consecutive_failures: num(m.consecutive_failures),
  }
}

function runFromModel(m: SyncVaultRunModel): SyncVaultRunRow {
  return {
    id: m.id,
    job_id: m.job_id,
    trigger: m.trigger,
    status: m.status,
    started_at: toJs(m.started_at),
    finished_at: toJs(m.finished_at),
    source_bytes: numOrNull(m.source_bytes),
    source_files: numOrNull(m.source_files),
    bytes_transferred: numOrNull(m.bytes_transferred),
    files_removed: numOrNull(m.files_removed),
    exit_code: numOrNull(m.exit_code),
    error_summary: m.error_summary,
    log_file: m.log_file,
  }
}

/** Date fields become luxon DateTimes; everything else passes as is. */
function toModelValues(patch: object): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    out[k] = v instanceof Date ? toLuxon(v) : v
  }
  return out
}

async function models() {
  const [remote, job, run] = await Promise.all([
    import('#models/sync_vault_remote'),
    import('#models/sync_vault_job'),
    import('#models/sync_vault_run'),
  ])
  return { Remote: remote.default, Job: job.default, Run: run.default }
}

/** SyncVaultDb over the Lucid models (loaded on first use). */
export const lucidSyncVaultDb: SyncVaultDb = {
  async listRemotes() {
    const { Remote } = await models()
    return (await Remote.query().orderBy('id', 'asc')).map(remoteFromModel)
  },
  async findRemote(id) {
    const { Remote } = await models()
    const m = await Remote.find(id)
    return m ? remoteFromModel(m) : null
  },
  async insertRemote(row) {
    const { Remote } = await models()
    return remoteFromModel(await Remote.create(toModelValues(row) as never))
  },
  async updateRemote(id, patch) {
    const { Remote } = await models()
    const m = await Remote.findOrFail(id)
    await m.merge(toModelValues(patch) as never).save()
  },
  async deleteRemote(id) {
    const { Remote } = await models()
    await Remote.query().where('id', id).delete()
  },
  async countJobsUsingRemote(remoteId) {
    const { Job } = await models()
    return (await Job.query().where('remote_id', remoteId).select('id')).length
  },
  async listJobs() {
    const { Job } = await models()
    return (await Job.query().orderBy('id', 'asc')).map(jobFromModel)
  },
  async findJob(id) {
    const { Job } = await models()
    const m = await Job.find(id)
    return m ? jobFromModel(m) : null
  },
  async findJobBySlug(slug) {
    const { Job } = await models()
    const m = await Job.query().where('slug', slug).first()
    return m ? jobFromModel(m) : null
  },
  async insertJob(row) {
    const { Job } = await models()
    return jobFromModel(await Job.create(toModelValues(row) as never))
  },
  async updateJob(id, patch) {
    const { Job } = await models()
    const m = await Job.findOrFail(id)
    await m.merge(toModelValues(patch) as never).save()
  },
  async deleteJob(id) {
    const { Job, Run } = await models()
    await Run.query().where('job_id', id).delete()
    await Job.query().where('id', id).delete()
  },
  async findRun(id) {
    const { Run } = await models()
    const m = await Run.find(id)
    return m ? runFromModel(m) : null
  },
  async listRuns(jobId, limit) {
    const { Run } = await models()
    return (await Run.query().where('job_id', jobId).orderBy('id', 'desc').limit(limit)).map(
      runFromModel
    )
  },
  async findActiveRun(jobId) {
    const { Run } = await models()
    const m = await Run.query()
      .where('job_id', jobId)
      .whereIn('status', [...ACTIVE])
      .orderBy('id', 'desc')
      .first()
    return m ? runFromModel(m) : null
  },
  async listActiveRuns() {
    const { Run } = await models()
    return (
      await Run.query()
        .whereIn('status', [...ACTIVE])
        .orderBy('id', 'asc')
    ).map(runFromModel)
  },
  async insertRun(row) {
    const { Run } = await models()
    return runFromModel(await Run.create(toModelValues(row) as never))
  },
  async updateRun(id, patch) {
    const { Run } = await models()
    const m = await Run.findOrFail(id)
    await m.merge(toModelValues(patch) as never).save()
  },
}

// ── Other dependencies ────────────────────────────────────────────────────────

export interface DirentLike {
  name: string
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface StatLike {
  size: number
  mtime: Date
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface FileHandleLike {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

/** The slice of node:fs/promises this service uses. */
export interface SyncVaultServiceFs {
  mkdir(path: string, opts: { recursive: boolean; mode: number }): Promise<unknown>
  chmod(path: string, mode: number): Promise<void>
  writeFile(path: string, data: string, opts: { mode: number; flag?: string }): Promise<void>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  readdir(path: string, opts: { withFileTypes: true }): Promise<DirentLike[]>
  lstat(path: string): Promise<StatLike>
  realpath(path: string): Promise<string>
  rm(path: string, opts: { recursive?: boolean; force?: boolean }): Promise<void>
  statfs(path: string): Promise<{ bsize: number; blocks: number; bavail: number }>
  open(path: string, flags: 'r'): Promise<FileHandleLike>
}

/** The runner methods this service calls (SyncVaultRunner fits). */
export interface SyncVaultServiceRunner {
  configCommand(argv: string[]): Promise<SyncVaultCommandOutput>
  testRemote(
    remote: Pick<SyncVaultRemote, 'id' | 'rclone_section' | 'kind' | 'share'>
  ): Promise<SyncVaultTestOutput>
  restore(
    job: Pick<SyncVaultJob, 'id' | 'slug'>,
    stamp: string,
    path: string
  ): Promise<SyncVaultRunnerResult>
  /** S7 sign-in. Optional so the S4 fakes still fit; the real runner has them. */
  startSignin?(remoteId: number, kind: SigninKind): Promise<SigninStartOutput>
  finishSignin?(remoteId: number, target: string): Promise<SigninFinishOutput>
  removeSignin?(remoteId: number): Promise<boolean>
  signinRemoteIds?(): Promise<Set<number>>
}

/** The slice of fetch the OneDrive drive lookup uses (S7). */
export type SyncVaultFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface SyncVaultLogger {
  info(msg: string): void
  warn(msg: string): void
}

export interface SyncVaultServiceDeps {
  runner: SyncVaultServiceRunner
  /** Defaults to lucidSyncVaultDb. */
  db?: SyncVaultDb
  /** Defaults to node:fs/promises. */
  fs?: SyncVaultServiceFs
  now?: () => Date
  /** Storage root as this process sees it. Defaults to /app/storage. */
  root?: string
  logger?: SyncVaultLogger
  /** Defaults to globalThis.fetch (only the OneDrive drive lookup uses it). */
  fetch?: SyncVaultFetch
}

let appLogger: SyncVaultLogger | null = null
async function resolveAppLogger(): Promise<SyncVaultLogger> {
  if (!appLogger) {
    appLogger = (await import('@adonisjs/core/services/logger'))
      .default as unknown as SyncVaultLogger
  }
  return appLogger
}

// ── Inputs and results ────────────────────────────────────────────────────────

/** Create or edit a source. On edit, omitted fields keep their value; a blank password keeps the stored one. */
export interface SyncVaultRemoteInput {
  name?: string
  kind?: SyncVaultRemoteKind
  url?: string | null
  host?: string | null
  share?: string | null
  domain?: string | null
  username?: string | null
  password?: string | null
}

export interface SyncVaultTestResult {
  ok: boolean
  message: string
  remote: SyncVaultRemote
}

/** listRemotes rows: the source plus whether a sign-in container is waiting for it (S7). */
export type SyncVaultRemoteListed = SyncVaultRemote & { signin_running: boolean }

/** oauth/start: the link to open and what to do with it. Nothing is stored. */
export interface SyncVaultSigninStart {
  url: string
  hint: string
}

/** oauth/finish body (read by the controller; checked here). Exactly one of the two. */
export interface SyncVaultSigninFinishInput {
  redirect_url?: unknown
  token?: unknown
}

/** Create or edit a job. On edit, omitted fields keep their value. */
export interface SyncVaultJobInput {
  name?: string
  slug?: string
  remote_id?: number
  source_path?: string
  schedule_kind?: SyncVaultScheduleKind
  schedule_hours?: number | null
  schedule_time?: string | null
  enabled?: boolean
  bwlimit?: string | null
  max_bytes?: number | null
}

/** What finishRun records. Give `result` for a run that started rclone. */
export interface SyncVaultFinishInput {
  /** The sync's runner result (or the failed preflight's). */
  result?: SyncVaultRunnerResult | null
  /** A preflight refusal, or a run found orphaned when the worker started. */
  outcome?: 'refused' | 'interrupted' | null
  /** The refusal or failure text, in plain words. */
  message?: string | null
  /** The source size from the preflight. */
  source?: { bytes: number; count: number } | null
  /** The copy's size after the run (localSize); used for success and partial. */
  local?: { bytes: number; count: number } | null
}

export type SyncVaultDiskLevel = 'ok' | 'low' | 'critical' | 'unknown'

export interface SyncVaultDiskInfo {
  total_bytes: number | null
  free_bytes: number | null
  used_bytes: number | null
  floor_bytes: number
  level: SyncVaultDiskLevel
  message: string | null
}

export interface SyncVaultOverviewJob extends SyncVaultJob {
  remote_name: string | null
  /** The queued or running run, else the last finished one. */
  latest_run: SyncVaultRun | null
  active: boolean
}

export interface SyncVaultOverview {
  jobs: SyncVaultOverviewJob[]
  remotes: SyncVaultRemote[]
  queue: { queued: number; running: number }
  disk: SyncVaultDiskInfo
  /** `complete` is false when the walk hit its entry budget (bytes is then a lower bound). */
  trash: { bytes: number; complete: boolean }
}

export interface SyncVaultRemovedFile {
  /** Relative to the trash folder; pass it to restore(). */
  path: string
  size: number
  mtime: string
}

export interface SyncVaultRemovedGroup {
  stamp: string
  /** The run start the stamp names (when the files were moved aside). */
  deleted_at: string
  files: SyncVaultRemovedFile[]
  /** More than REMOVED_CAP_PER_STAMP files; only the first ones are listed. */
  truncated: boolean
}

export interface SyncVaultRestoreResult {
  /** Relative to storage/vault. */
  restored_to: string
  message: string
}

export interface SyncVaultLogTail {
  run_id: number
  lines: string[]
  /** Older lines exist that are not included. */
  truncated: boolean
}

// ── Pure helpers (exported for the spec) ──────────────────────────────────────

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const hasControl = (s: string) =>
  [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)

/**
 * A one-line, plain rclone error: the last ERROR/CRITICAL/Failed line (else the
 * last line), without the timestamp, level and "Failed to <cmd>:" prefixes,
 * scrubbed and cut to 300 characters.
 */
export function cleanRcloneMessage(text: string): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const pick =
    [...lines].reverse().find((l) => /\b(ERROR|CRITICAL|Fatal error)\b|Failed to /.test(l)) ??
    lines[lines.length - 1]
  const body = pick
    .replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/, '')
    .replace(/^(?:ERROR|CRITICAL|NOTICE|INFO|DEBUG|Fatal error)\s*:\s*/i, '')
    .replace(/^:\s*/, '')
    .replace(/^Failed to [a-z]+(?: file system for "[^"]*")?:\s*/i, '')
    .trim()
  return clip(scrubForLog(body), TEXT_MAX)
}

/** Disk warning level: red below the 5 GiB floor, amber below 20 GiB or 10 % free. */
export function diskLevel(
  freeBytes: number | null,
  totalBytes: number | null
): { level: SyncVaultDiskLevel; message: string | null } {
  if (freeBytes === null || !Number.isFinite(freeBytes)) {
    return { level: 'unknown', message: 'Could not read the free disk space.' }
  }
  if (freeBytes < SYNC_VAULT_FLOOR_BYTES) {
    return { level: 'critical', message: 'Syncs paused: disk almost full.' }
  }
  const ratioLow = totalBytes !== null && totalBytes > 0 && freeBytes < totalBytes * LOW_FREE_RATIO
  if (freeBytes < LOW_FREE_BYTES || ratioLow) {
    return { level: 'low', message: `Disk space is getting low: ${formatSize(freeBytes)} free.` }
  }
  return { level: 'ok', message: null }
}

/** The run status, error summary and exit code finishRun records. */
export function mapFinishStatus(input: SyncVaultFinishInput): {
  status: Exclude<SyncVaultRunStatus, 'queued' | 'running'>
  error_summary: string | null
  exit_code: number | null
} {
  const say = (s: string | null | undefined, fallback: string) =>
    clip(scrubForLog(s && s.trim() ? s.trim() : fallback), TEXT_MAX)
  if (input.outcome === 'interrupted') {
    return {
      status: 'interrupted',
      error_summary: say(input.message, 'Stopped when the app restarted. The next run catches up.'),
      exit_code: null,
    }
  }
  if (input.outcome === 'refused') {
    return {
      status: 'refused',
      error_summary: say(input.message, 'Refused before starting.'),
      exit_code: null,
    }
  }
  const r = input.result
  if (r) {
    const exit = Number.isInteger(r.exitCode) && r.exitCode >= 0 ? r.exitCode : null
    if (r.status === 'success') return { status: 'success', error_summary: null, exit_code: exit }
    const summary = r.detail ? `${r.summary} (${r.detail})` : r.summary
    return { status: r.status, error_summary: say(summary, 'Failed.'), exit_code: exit }
  }
  return { status: 'failed', error_summary: say(input.message, 'Failed.'), exit_code: null }
}

/** `rclone config create` argv for a source. OAuth kinds get a placeholder section only. */
export function buildConfigCreateArgv(
  section: string,
  remote: Pick<SyncVaultRemote, 'kind' | 'url' | 'host' | 'share' | 'domain' | 'username'>,
  obscuredPass: string | null
): string[] {
  if (OAUTH_KINDS.includes(remote.kind)) {
    return ['config', 'create', section, remote.kind, '--non-interactive']
  }
  const pairs = sectionPairs(remote, obscuredPass)
  const backend = remote.kind === 'smb' ? 'smb' : 'webdav'
  return [
    'config',
    'create',
    section,
    backend,
    ...pairs.map(([k, v]) => `${k}=${v}`),
    '--non-interactive',
    '--no-obscure',
  ]
}

/** `rclone config update` argv with only the given key/value pairs. */
export function buildConfigUpdateArgv(section: string, pairs: Array<[string, string]>): string[] {
  return [
    'config',
    'update',
    section,
    ...pairs.map(([k, v]) => `${k}=${v}`),
    '--non-interactive',
    '--no-obscure',
  ]
}

// ── Sign-in (S7) constants and helpers ──

/**
 * Passed with the token so `rclone config create|update --non-interactive`
 * does not try to run its own OAuth flow (the config container has no network).
 * TODO(S7-device): `rclone config update --help` documents
 * `config_refresh_token=false` for update; confirm it, and confirm create with a
 * token= value does not start a browser flow either.
 */
export const OAUTH_CONFIG_NO_REFRESH: readonly string[] = ['config_refresh_token=false']

/**
 * OneDrive needs drive_id and drive_type in its section. They are read from
 * Microsoft Graph with the new access token (rclone itself asks the same API
 * when configured interactively).
 * TODO(S7-device): verify whether `config create|update … token=… --non-interactive`
 * fills drive_id itself; if it does, this lookup can go.
 */
export const ONEDRIVE_DRIVE_URL = 'https://graph.microsoft.com/v1.0/me/drive'
/** rclone's onedrive drive_type values (match Graph's driveType). */
export const ONEDRIVE_DRIVE_TYPES: readonly string[] = ['personal', 'business', 'documentLibrary']
/** Used when Graph omits driveType. TODO(S7-device): check with a personal account. */
export const ONEDRIVE_DEFAULT_DRIVE_TYPE = 'personal'
const ONEDRIVE_LOOKUP_TIMEOUT_MS = 15 * 1000

const VENDOR_NAME: Record<SigninKind, string> = {
  onedrive: 'Microsoft',
  dropbox: 'Dropbox',
  drive: 'Google',
}

/** What the page tells the user next to the link. */
export function signinHint(kind: SigninKind): string {
  return (
    `Open this link in a browser on any computer or phone and sign in to ${VENDOR_NAME[kind]}. ` +
    'After you allow access, the browser goes to a page at 127.0.0.1:53682 that does not load. ' +
    "Copy that page's full address from the address bar and paste it here."
  )
}

/** `{ id, driveType }` from Graph's /me/drive to rclone's drive_id / drive_type, or null. */
export function parseOneDriveDrive(body: unknown): { drive_id: string; drive_type: string } | null {
  if (!body || typeof body !== 'object') return null
  const { id, driveType } = body as { id?: unknown; driveType?: unknown }
  if (typeof id !== 'string' || !/^[A-Za-z0-9!._-]{1,200}$/.test(id)) return null
  const type =
    typeof driveType === 'string' && ONEDRIVE_DRIVE_TYPES.includes(driveType)
      ? driveType
      : ONEDRIVE_DEFAULT_DRIVE_TYPE
  return { drive_id: id, drive_type: type }
}

/**
 * `rclone config update <section> token=<json> …` when the section exists,
 * else `rclone config create <section> <kind> token=<json> …`. `extra` holds
 * the kind's pairs (drive: scope; onedrive: drive_id, drive_type).
 */
export function buildTokenConfigArgv(
  section: string,
  kind: SigninKind,
  tokenJson: string,
  exists: boolean,
  extra: Array<[string, string]>
): string[] {
  const pairs = [`token=${tokenJson}`, ...extra.map(([k, v]) => `${k}=${v}`)]
  const head = exists ? ['config', 'update', section] : ['config', 'create', section, kind]
  return [...head, ...pairs, ...OAUTH_CONFIG_NO_REFRESH, '--non-interactive']
}

/** The rclone option pairs a password-type source writes (OAuth kinds: none). */
function sectionPairs(
  r: Pick<SyncVaultRemote, 'kind' | 'url' | 'host' | 'share' | 'domain' | 'username'>,
  obscuredPass: string | null
): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  if (r.kind === 'nextcloud' || r.kind === 'webdav') {
    pairs.push(['url', r.url ?? ''])
    pairs.push(['vendor', r.kind === 'nextcloud' ? 'nextcloud' : 'other'])
    if (r.username) pairs.push(['user', r.username])
  } else if (r.kind === 'smb') {
    pairs.push(['host', r.host ?? ''])
    pairs.push(['share', r.share ?? ''])
    if (r.username) pairs.push(['user', r.username])
    if (r.domain) pairs.push(['domain', r.domain])
  }
  if (obscuredPass) pairs.push(['pass', obscuredPass])
  return pairs
}

// ── Views (explicit field lists: nothing else ever leaves the service) ────────

function remoteView(r: SyncVaultRemoteRow): SyncVaultRemote {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    rclone_section: r.rclone_section,
    url: r.url,
    host: r.host,
    share: r.share,
    domain: r.domain,
    username: r.username,
    secret_set: Boolean(r.secret_set),
    auth_state: r.auth_state,
    auth_message: r.auth_message ? clip(scrubForLog(r.auth_message), TEXT_MAX) : null,
  }
}

function jobView(j: SyncVaultJobRow, lastStatus: SyncVaultRunStatus | null): SyncVaultJob {
  return {
    id: j.id,
    name: j.name,
    slug: j.slug,
    remote_id: j.remote_id,
    source_path: j.source_path,
    schedule_kind: j.schedule_kind,
    schedule_hours: j.schedule_hours,
    schedule_time: j.schedule_time,
    enabled: Boolean(j.enabled),
    bwlimit: j.bwlimit,
    max_bytes: j.max_bytes,
    next_run_at: j.next_run_at ? j.next_run_at.toISOString() : null,
    last_run_id: j.last_run_id,
    last_status: lastStatus,
    size_bytes: j.size_bytes,
    file_count: j.file_count,
    consecutive_failures: j.consecutive_failures,
  }
}

function runView(r: SyncVaultRunRow): SyncVaultRun {
  return {
    id: r.id,
    job_id: r.job_id,
    trigger: r.trigger,
    status: r.status,
    started_at: r.started_at ? r.started_at.toISOString() : null,
    finished_at: r.finished_at ? r.finished_at.toISOString() : null,
    source_bytes: r.source_bytes,
    source_files: r.source_files,
    bytes_transferred: r.bytes_transferred,
    files_removed: r.files_removed,
    exit_code: r.exit_code,
    error_summary: r.error_summary ? clip(scrubForLog(r.error_summary), TEXT_MAX) : null,
    log_file: r.log_file,
  }
}

// ── Input validation ──────────────────────────────────────────────────────────

function text(
  value: unknown,
  label: string,
  field: string,
  opts: { required: boolean; max: number }
): string | null {
  if (value === undefined || value === null) {
    if (opts.required) throw new SyncVaultError('invalid', `${label} is required.`, field)
    return null
  }
  if (typeof value !== 'string')
    throw new SyncVaultError('invalid', `${label} must be text.`, field)
  const v = value.trim()
  if (v === '') {
    if (opts.required) throw new SyncVaultError('invalid', `${label} is required.`, field)
    return null
  }
  if (v.length > opts.max) {
    throw new SyncVaultError(
      'invalid',
      `${label} is too long (${opts.max} characters at most).`,
      field
    )
  }
  if (hasControl(v)) {
    throw new SyncVaultError('invalid', `${label} must not contain control characters.`, field)
  }
  return v
}

const HOST_PATTERN = /^[A-Za-z0-9[][A-Za-z0-9.:[\]-]{0,252}$/
const DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** The new password, or null when blank (keep the stored one, or none). */
function passwordOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string')
    throw new SyncVaultError('invalid', 'Password must be text.', 'password')
  if (value.length > 1024) throw new SyncVaultError('invalid', 'Password is too long.', 'password')
  if (hasControl(value)) {
    throw new SyncVaultError('invalid', 'Password must not contain control characters.', 'password')
  }
  return value
}

type RemoteFields = Pick<
  SyncVaultRemote,
  'name' | 'kind' | 'url' | 'host' | 'share' | 'domain' | 'username'
>

/** Validate a create (current null) or the merge of an edit with the stored row. */
function validateRemote(
  input: SyncVaultRemoteInput,
  current: SyncVaultRemoteRow | null
): RemoteFields {
  if (!input || typeof input !== 'object')
    throw new SyncVaultError('invalid', 'Source must be an object.')
  const pick = <K extends keyof SyncVaultRemoteInput>(k: K) =>
    input[k] === undefined && current ? (current as unknown as SyncVaultRemoteInput)[k] : input[k]

  const kind = (current ? current.kind : input.kind) as SyncVaultRemoteKind
  if (current && input.kind !== undefined && input.kind !== current.kind) {
    throw new SyncVaultError(
      'invalid',
      'The kind of a source cannot be changed. Add a new source instead.',
      'kind'
    )
  }
  if (!REMOTE_KINDS.includes(kind))
    throw new SyncVaultError('invalid', 'Choose the kind of source.', 'kind')

  const name = text(pick('name'), 'Name', 'name', { required: true, max: NAME_MAX })!
  const empty = { url: null, host: null, share: null, domain: null, username: null }
  if (OAUTH_KINDS.includes(kind)) return { name, kind, ...empty }

  if (kind === 'smb') {
    const host = text(pick('host'), 'Server', 'host', { required: true, max: 253 })!
    if (!HOST_PATTERN.test(host)) {
      throw new SyncVaultError('invalid', 'Server must be a host name or an IP address.', 'host')
    }
    const share = text(pick('share'), 'Share', 'share', { required: true, max: NAME_MAX })!
    if (/[/\\]/.test(share)) {
      throw new SyncVaultError('invalid', 'Share is just the share name, without slashes.', 'share')
    }
    const username = text(pick('username'), 'User name', 'username', { required: true, max: 128 })
    const domain = text(pick('domain'), 'Domain', 'domain', { required: false, max: 64 })
    if (domain !== null && !DOMAIN_PATTERN.test(domain)) {
      throw new SyncVaultError(
        'invalid',
        'Domain may contain letters, digits, dots, dashes and underscores.',
        'domain'
      )
    }
    return { ...empty, name, kind, host, share, username, domain }
  }

  // nextcloud and webdav
  const username = text(pick('username'), 'User name', 'username', {
    required: kind === 'nextcloud',
    max: 128,
  })
  const rawUrl = text(pick('url'), 'Server address', 'url', { required: true, max: 500 })!
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SyncVaultError(
      'invalid',
      'Server address must be a full address such as https://cloud.example.com.',
      'url'
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SyncVaultError(
      'invalid',
      'Server address must start with https:// or http://.',
      'url'
    )
  }
  if (parsed.username || parsed.password) {
    throw new SyncVaultError(
      'invalid',
      'Put the user name and password in their own fields, not in the address.',
      'url'
    )
  }
  if (/\s/.test(rawUrl))
    throw new SyncVaultError('invalid', 'Server address must not contain spaces.', 'url')
  let url = rawUrl
  // Nextcloud's WebDAV root is /remote.php/dav/files/<user>; fill it in when only the server was given.
  if (kind === 'nextcloud' && !/\/remote\.php\//.test(parsed.pathname)) {
    url = `${rawUrl.replace(/\/+$/, '')}/remote.php/dav/files/${encodeURIComponent(username!)}`
  }
  return { ...empty, name, kind, url, username }
}

function intOrNull(
  v: unknown,
  label: string,
  field: string,
  min: number,
  max: number
): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new SyncVaultError(
      'invalid',
      `${label} must be a whole number from ${min} to ${max}.`,
      field
    )
  }
  return n
}

type JobFields = Pick<
  SyncVaultJobRow,
  | 'name'
  | 'slug'
  | 'remote_id'
  | 'source_path'
  | 'schedule_kind'
  | 'schedule_hours'
  | 'schedule_time'
  | 'enabled'
  | 'bwlimit'
  | 'max_bytes'
>

/** Validate a create (current null) or the merge of an edit with the stored row. */
export function validateJobInput(
  input: SyncVaultJobInput,
  current: SyncVaultJobRow | null
): JobFields {
  if (!input || typeof input !== 'object')
    throw new SyncVaultError('invalid', 'Job must be an object.')
  const pick = <K extends keyof SyncVaultJobInput>(k: K): unknown =>
    input[k] === undefined && current ? (current as unknown as SyncVaultJobInput)[k] : input[k]

  const name = text(pick('name'), 'Name', 'name', { required: true, max: NAME_MAX })!

  const slug = pick('slug')
  if (current && slug !== current.slug) {
    throw new SyncVaultError(
      'invalid',
      'The folder name cannot be changed. Create a new job instead.',
      'slug'
    )
  }
  const slugError = validateSlug(slug)
  if (slugError) throw new SyncVaultError('invalid', slugError, 'slug')

  const remoteId = pick('remote_id')
  if (typeof remoteId !== 'number' || !Number.isSafeInteger(remoteId) || remoteId < 1) {
    throw new SyncVaultError('invalid', 'Choose a source.', 'remote_id')
  }

  const sourcePath = pick('source_path') ?? ''
  const pathError = validateSourcePath(sourcePath)
  if (pathError) throw new SyncVaultError('invalid', pathError, 'source_path')

  const kind = (pick('schedule_kind') ?? 'manual') as SyncVaultScheduleKind
  if (!SCHEDULE_KINDS.includes(kind)) {
    throw new SyncVaultError('invalid', 'Choose when the job runs.', 'schedule_kind')
  }
  let hours: number | null = null
  let time: string | null = null
  if (kind === 'every_hours') {
    hours = intOrNull(
      pick('schedule_hours'),
      'Hours',
      'schedule_hours',
      MIN_SCHEDULE_HOURS,
      MAX_SCHEDULE_HOURS
    )
    if (hours === null) {
      throw new SyncVaultError(
        'invalid',
        `Hours must be a whole number from ${MIN_SCHEDULE_HOURS} to ${MAX_SCHEDULE_HOURS}.`,
        'schedule_hours'
      )
    }
  } else if (kind === 'daily') {
    const t = pick('schedule_time')
    if (!parseScheduleTime(t)) {
      throw new SyncVaultError(
        'invalid',
        'Time must be HH:MM (24-hour), for example 03:30.',
        'schedule_time'
      )
    }
    time = t as string
  }

  const enabled = pick('enabled')
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new SyncVaultError('invalid', 'Enabled must be true or false.', 'enabled')
  }

  const rawBw = pick('bwlimit')
  let bwlimit: string | null = null
  if (rawBw !== undefined && rawBw !== null && rawBw !== '') {
    const candidate = typeof rawBw === 'string' ? rawBw.trim().toUpperCase() : rawBw
    if (!isValidBwlimit(candidate)) {
      throw new SyncVaultError(
        'invalid',
        'Bandwidth limit must be a number with an optional K, M or G (for example 2M).',
        'bwlimit'
      )
    }
    bwlimit = candidate
  }

  const maxBytes = intOrNull(pick('max_bytes'), 'Size cap', 'max_bytes', 1, Number.MAX_SAFE_INTEGER)

  return {
    name,
    slug: slug as string,
    remote_id: remoteId,
    source_path: sourcePath as string,
    schedule_kind: kind,
    schedule_hours: hours,
    schedule_time: time,
    enabled: enabled === undefined ? true : enabled,
    bwlimit,
    max_bytes: maxBytes,
  }
}

export const SMB_SHARE_IN_PATH_MESSAGE =
  'The share is already set on the server. Enter only folders inside it.'

/**
 * For an SMB source the share is already the root of the job's path (see
 * sourceRemotePath), so a source_path that starts with the share name would
 * point at <share>/<share>/... Refused with a SyncVaultError on source_path.
 * Other kinds, and an empty path, pass.
 */
export function assertSourcePathFitsRemote(
  remote: Pick<SyncVaultRemoteRow, 'kind' | 'share'>,
  sourcePath: string
): void {
  if (remote.kind !== 'smb' || !remote.share || sourcePath === '') return
  const first = sourcePath.split('/')[0]
  if (first.toLowerCase() === remote.share.toLowerCase()) {
    throw new SyncVaultError('invalid', SMB_SHARE_IN_PATH_MESSAGE, 'source_path')
  }
}

// ── The service ───────────────────────────────────────────────────────────────

export class SyncVaultService {
  /** Serializes changes to rclone.conf (the controller builds a service per request). */
  private static configChain: Promise<unknown> = Promise.resolve()
  /** Serializes markQueued so one process never queues a job twice. */
  private static queueChain: Promise<unknown> = Promise.resolve()

  private readonly db: SyncVaultDb
  private readonly fs: SyncVaultServiceFs
  private readonly runner: SyncVaultServiceRunner
  private readonly now: () => Date
  private readonly root: string
  private readonly injectedLogger?: SyncVaultLogger
  private readonly fetchFn?: SyncVaultFetch

  constructor(deps: SyncVaultServiceDeps) {
    this.runner = deps.runner
    this.db = deps.db ?? lucidSyncVaultDb
    this.fs = deps.fs ?? (nodeFs as unknown as SyncVaultServiceFs)
    this.now = deps.now ?? (() => new Date())
    this.root = (deps.root ?? DEFAULT_STORAGE_ROOT).replace(/\/+$/, '')
    this.injectedLogger = deps.logger
    this.fetchFn = deps.fetch
  }

  // ── Paths (this process's view) ──

  private get svDir() {
    return `${this.root}/sync-vault`
  }
  private get masterPath() {
    return `${this.svDir}/rclone.conf`
  }
  private get vaultDir() {
    return `${this.root}/vault`
  }
  private logDir(slug: string) {
    return `${this.svDir}/logs/${slug}`
  }
  private trashDir(slug: string) {
    return `${this.vaultDir}/${TRASH_DIR_NAME}/${slug}`
  }

  // ── Sources ──

  /** Each source with `signin_running` (one Docker list by label; false when Docker cannot be asked). */
  async listRemotes(): Promise<SyncVaultRemoteListed[]> {
    const rows = await this.db.listRemotes()
    let running = new Set<number>()
    if (this.runner.signinRemoteIds && rows.some((r) => OAUTH_KINDS.includes(r.kind))) {
      running = await this.runner.signinRemoteIds().catch(() => new Set<number>())
    }
    return rows.map((r) => ({ ...remoteView(r), signin_running: running.has(r.id) }))
  }

  /**
   * Add a source. Password kinds: `rclone obscure`, then `rclone config create`.
   * OAuth kinds: a placeholder section and auth_state 'needs_signin' (sign-in is S7).
   * On an rclone failure the row is removed again and nothing is kept.
   */
  createRemote(input: SyncVaultRemoteInput): Promise<SyncVaultRemote> {
    return this.serialConfig(async () => {
      const fields = validateRemote(input, null)
      const oauth = OAUTH_KINDS.includes(fields.kind)
      const password = oauth ? null : passwordOf(input.password)
      if (fields.kind === 'nextcloud' && !password) {
        throw new SyncVaultError('invalid', 'Password is required.', 'password')
      }
      await this.ensureMaster()
      const obscured = password ? await this.obscure(password) : null

      const row = await this.db.insertRemote({
        ...fields,
        rclone_section: null,
        secret_set: obscured !== null,
        auth_state: oauth ? 'needs_signin' : 'ok',
        auth_message: oauth ? 'Sign in to finish adding this source.' : null,
      })
      const section = `jic_${row.id}`
      try {
        await this.db.updateRemote(row.id, { rclone_section: section })
        await this.rclone(
          buildConfigCreateArgv(section, fields, obscured),
          'Could not save the source'
        )
      } catch (err) {
        await this.removeSection(section).catch(() => undefined)
        await this.db.deleteRemote(row.id).catch(() => undefined)
        throw err
      }
      await this.log(
        'info',
        `Source ${row.id} added (${fields.kind}, password ${obscured ? 'set' : 'not set'})`
      )
      return remoteView({ ...row, rclone_section: section })
    })
  }

  /**
   * Edit a source. The name only changes the row. Changed connection fields and
   * a non-blank password go to `rclone config update` (only the changed keys);
   * a blank password keeps the stored one. The section name never changes.
   */
  updateRemote(id: number, input: SyncVaultRemoteInput): Promise<SyncVaultRemote> {
    return this.serialConfig(async () => {
      const row = await this.requireRemote(id)
      const fields = validateRemote(input, row)
      const oauth = OAUTH_KINDS.includes(row.kind)
      const password = oauth ? null : passwordOf(input.password)
      const section = row.rclone_section ?? `jic_${row.id}`

      const before = sectionPairs(row, null)
      const after = sectionPairs(fields, null)
      const changed = after.filter(([k, v]) => before.find(([bk]) => bk === k)?.[1] !== v)
      // A key the edit dropped (an emptied optional field) is reset explicitly.
      for (const [k] of before) {
        if (!after.some(([ak]) => ak === k)) {
          changed.push([k, k === 'domain' ? 'WORKGROUP' : ''])
        }
      }

      const patch: Patch<SyncVaultRemoteRow> = {}
      if (fields.name !== row.name) patch.name = fields.name
      for (const k of ['url', 'host', 'share', 'domain', 'username'] as const) {
        if (fields[k] !== row[k]) patch[k] = fields[k]
      }

      if (!oauth && (changed.length > 0 || password)) {
        await this.ensureMaster()
        const obscured = password ? await this.obscure(password) : null
        if (await this.hasSection(section)) {
          const pairs = obscured ? [...changed, ['pass', obscured] as [string, string]] : changed
          await this.rclone(buildConfigUpdateArgv(section, pairs), 'Could not save the source')
        } else {
          // The section is gone (config lost or hand-edited): write it again in full.
          await this.rclone(
            buildConfigCreateArgv(section, fields, obscured),
            'Could not save the source'
          )
          patch.secret_set = obscured !== null
        }
        if (obscured) patch.secret_set = true
        patch.auth_state = 'ok'
        patch.auth_message = null
      }
      if (row.rclone_section !== section) patch.rclone_section = section

      if (Object.keys(patch).length > 0) await this.db.updateRemote(id, patch)
      await this.log(
        'info',
        `Source ${id} updated (${Object.keys(patch).join(', ') || 'no changes'}${password ? ', new password' : ''})`
      )
      return remoteView({ ...row, ...patch })
    })
  }

  /** Remove a source and its rclone section. Refused while any job uses it. */
  deleteRemote(id: number): Promise<{ deleted: true }> {
    return this.serialConfig(async () => {
      const row = await this.requireRemote(id)
      const used = await this.db.countJobsUsingRemote(id)
      if (used > 0) {
        throw new SyncVaultError(
          'in_use',
          `This source is used by ${used} job${used === 1 ? '' : 's'}. Remove ${used === 1 ? 'it' : 'them'} first.`
        )
      }
      await this.removeSection(row.rclone_section ?? `jic_${row.id}`)
      await this.db.deleteRemote(id)
      await this.log('info', `Source ${id} removed`)
      return { deleted: true }
    })
  }

  /**
   * `rclone lsf <section>: --max-depth 1` (SMB: `<section>:<share>`) (60 s).
   * Updates the source's auth state.
   */
  async testRemote(id: number): Promise<SyncVaultTestResult> {
    const row = await this.requireRemote(id)
    const out = await this.runner.testRemote({
      id: row.id,
      rclone_section: row.rclone_section,
      kind: row.kind,
      share: row.share,
    })
    let ok = false
    let message: string
    let auth: SyncVaultAuthState = 'error'
    if (out.missing) {
      message = "This source's settings are missing. Edit the source and save it again."
    } else if (out.timedOut) {
      message = 'No answer from the source within 60 seconds.'
    } else if (out.exitCode === 0) {
      ok = true
      auth = 'ok'
      const n = out.stdout.split(/\r?\n/).filter((l) => l.trim() !== '').length
      message = `Connected. ${n} item${n === 1 ? '' : 's'} at the top level.`
    } else {
      const cleaned = cleanRcloneMessage(out.stderr)
      if (looksLikeSigninProblem(out.stderr)) {
        auth = 'needs_signin'
        message = cleaned ? `Sign in again. ${cleaned}` : 'Sign in again.'
      } else {
        message = cleaned || mapExitCode(out.exitCode).summary
      }
    }
    message = clip(scrubForLog(message), TEXT_MAX)
    const patch = { auth_state: auth, auth_message: ok ? null : message }
    await this.db.updateRemote(id, patch)
    return { ok, message, remote: remoteView({ ...row, ...patch }) }
  }

  // ── Sign-in (S7) ──

  /**
   * Start the sign-in for a OneDrive, Dropbox or Google Drive source: the
   * runner starts `rclone authorize` in its own container and returns the link.
   * Nothing is stored; the source is marked 'needs_signin' until finish.
   */
  async startSignIn(id: number): Promise<SyncVaultSigninStart> {
    const row = await this.requireRemote(id)
    const kind = this.signinKindOf(row)
    if (!this.runner.startSignin) throw new Error('Sync Vault: the runner cannot sign in')
    const out = await this.runner.startSignin(row.id, kind)
    if (!out.ok) {
      const tail = out.lines.join(' | ')
      throw new SyncVaultError(
        'rclone_failed',
        `Could not start the sign-in.${tail ? ` rclone said: ${tail}` : ''}`
      )
    }
    await this.db.updateRemote(row.id, {
      auth_state: 'needs_signin',
      auth_message: 'Sign-in started; waiting for the paste-back',
    })
    await this.log('info', `Source ${row.id}: sign-in started (${kind})`)
    return { url: out.url, hint: signinHint(kind) }
  }

  /**
   * Finish the sign-in with `{ redirect_url }` (the address the browser landed
   * on, replayed inside the sign-in container) or `{ token }` (from
   * `rclone authorize` run elsewhere). The token goes into the master config
   * (`config update`, or `config create` when the section is missing), then
   * the connection is tested: ok → auth_state 'ok'; otherwise 'error' with the
   * scrubbed message. Returns the test result.
   */
  async finishSignIn(id: number, input: SyncVaultSigninFinishInput): Promise<SyncVaultTestResult> {
    const row = await this.requireRemote(id)
    const kind = this.signinKindOf(row)
    const body = input && typeof input === 'object' ? input : {}
    const hasRedirect = body.redirect_url !== undefined && body.redirect_url !== null
    const hasToken = body.token !== undefined && body.token !== null
    if (hasRedirect === hasToken) {
      throw new SyncVaultError(
        'invalid',
        'Paste either the address the browser landed on or a token, not both.',
        hasRedirect ? 'token' : 'redirect_url'
      )
    }

    let tokenJson: string
    if (hasRedirect) {
      const check = validateSigninRedirect(body.redirect_url)
      if (!check.ok) throw new SyncVaultError('invalid', check.reason, 'redirect_url')
      if (!this.runner.finishSignin) throw new Error('Sync Vault: the runner cannot sign in')
      const out = await this.runner.finishSignin(row.id, check.target)
      if (!out.ok) {
        if (out.reason === 'no_signin') {
          throw new SyncVaultError(
            'invalid_state',
            'No sign-in is waiting for this source. Start the sign-in again.'
          )
        }
        const tail = out.lines.join(' | ')
        throw new SyncVaultError(
          'rclone_failed',
          `${out.reason === 'timeout' ? 'The sign-in did not finish within 60 seconds.' : 'The sign-in did not finish.'} Start it again.${tail ? ` rclone said: ${tail}` : ''}`
        )
      }
      const token = parseTokenInput(out.token)
      if (!token.ok)
        throw new SyncVaultError('rclone_failed', 'rclone returned an unreadable token.')
      tokenJson = token.json
    } else {
      const token = parseTokenInput(body.token)
      if (!token.ok) throw new SyncVaultError('invalid', token.reason, 'token')
      tokenJson = token.json
      // A sign-in started on this device is no longer needed.
      await this.runner.removeSignin?.(row.id).catch(() => false)
    }

    const extra: Array<[string, string]> = []
    if (kind === 'drive') extra.push(['scope', DRIVE_READONLY_SCOPE])
    if (kind === 'onedrive') extra.push(...(await this.oneDriveDrivePairs(tokenJson)))

    const section = row.rclone_section ?? `jic_${row.id}`
    await this.serialConfig(async () => {
      await this.ensureMaster()
      const exists = await this.hasSection(section)
      await this.rclone(
        buildTokenConfigArgv(section, kind, tokenJson, exists, extra),
        'Could not save the sign-in'
      )
      if (!(await this.hasToken(section))) {
        throw new SyncVaultError('rclone_failed', 'Could not save the sign-in. Start it again.')
      }
      await this.db.updateRemote(row.id, { rclone_section: section, secret_set: true })
    })
    await this.log(
      'info',
      `Source ${row.id}: sign-in saved (${hasRedirect ? 'redirect' : 'token'})`
    )

    const result = await this.testRemote(row.id)
    if (result.ok) {
      return { ...result, message: `Signed in. ${result.message}` }
    }
    const message = clip(scrubForLog(`Signed in, but the test failed. ${result.message}`), TEXT_MAX)
    await this.db.updateRemote(row.id, { auth_state: 'error', auth_message: message })
    return {
      ok: false,
      message,
      remote: { ...result.remote, auth_state: 'error', auth_message: message },
    }
  }

  private signinKindOf(row: SyncVaultRemoteRow): SigninKind {
    if (!isSigninKind(row.kind) || !OAUTH_KINDS.includes(row.kind)) {
      throw new SyncVaultError(
        'invalid',
        'Only OneDrive, Dropbox and Google Drive sources sign in.'
      )
    }
    return row.kind as SigninKind
  }

  /** drive_id and drive_type for a OneDrive section, from Graph with the new access token. */
  private async oneDriveDrivePairs(tokenJson: string): Promise<Array<[string, string]>> {
    const accessToken = (JSON.parse(tokenJson) as { access_token: string }).access_token
    const fetchFn = this.fetchFn ?? (globalThis.fetch as unknown as SyncVaultFetch | undefined)
    const fail = (why: string) =>
      new SyncVaultError(
        'rclone_failed',
        `Signed in, but could not read the OneDrive details (${why}).`
      )
    if (!fetchFn) throw fail('no fetch')
    let drive: ReturnType<typeof parseOneDriveDrive> = null
    try {
      const res = await fetchFn(ONEDRIVE_DRIVE_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(ONEDRIVE_LOOKUP_TIMEOUT_MS),
      })
      if (!res.ok) throw fail(`HTTP ${res.status}`)
      drive = parseOneDriveDrive(await res.json())
    } catch (err) {
      if (err instanceof SyncVaultError) throw err
      throw fail('no answer')
    }
    if (!drive) throw fail('unexpected answer')
    return [
      ['drive_id', drive.drive_id],
      ['drive_type', drive.drive_type],
    ]
  }

  // ── Jobs ──

  async listJobs(): Promise<SyncVaultJob[]> {
    const jobs = await this.db.listJobs()
    return Promise.all(jobs.map(async (j) => jobView(j, await this.lastStatusOf(j))))
  }

  /** Validate, compute next_run_at, create /vault/<slug> (0755) and the logs folder. */
  async createJob(input: SyncVaultJobInput): Promise<SyncVaultJob> {
    const fields = validateJobInput(input, null)
    const remote = await this.requireRemote(fields.remote_id, 'remote_id')
    assertSourcePathFitsRemote(remote, fields.source_path)
    if (await this.db.findJobBySlug(fields.slug)) {
      throw new SyncVaultError(
        'invalid',
        `Another job already uses the folder "${fields.slug}".`,
        'slug'
      )
    }
    await this.ensureJobFolders(fields.slug)
    const row = await this.db.insertJob({
      ...fields,
      next_run_at: computeNextRun(fields, this.now()),
      last_run_id: null,
      size_bytes: 0,
      file_count: 0,
      consecutive_failures: 0,
    })
    await this.log('info', `Job ${row.id} created (${row.slug}, ${row.schedule_kind})`)
    return jobView(row, null)
  }

  /** Validate the merge; next_run_at is recomputed only when the schedule or enabled changed. */
  async updateJob(id: number, input: SyncVaultJobInput): Promise<SyncVaultJob> {
    const row = await this.requireJob(id)
    const fields = validateJobInput(input, row)
    const remote =
      fields.remote_id !== row.remote_id
        ? await this.requireRemote(fields.remote_id, 'remote_id')
        : await this.db.findRemote(fields.remote_id)
    if (remote) assertSourcePathFitsRemote(remote, fields.source_path)
    const scheduleChanged =
      fields.schedule_kind !== row.schedule_kind ||
      fields.schedule_hours !== row.schedule_hours ||
      fields.schedule_time !== row.schedule_time ||
      fields.enabled !== row.enabled
    const patch: Patch<SyncVaultJobRow> = { ...fields }
    if (scheduleChanged) patch.next_run_at = computeNextRun(fields, this.now())
    await this.db.updateJob(id, patch)
    const next = { ...row, ...patch }
    return jobView(next, await this.lastStatusOf(next))
  }

  /**
   * Remove a job and its runs (refused while queued or running). With
   * deleteFiles the copy, its trash and its _restored folder go too; otherwise
   * the copy stays in storage/vault/<slug>. Run logs are always removed.
   */
  async deleteJob(
    id: number,
    opts: { deleteFiles?: boolean } = {}
  ): Promise<{ deleted: true; files_removed: boolean }> {
    const row = await this.requireJob(id)
    if (await this.db.findActiveRun(id)) {
      throw new SyncVaultError('busy', 'This job is queued or running. Cancel it first.')
    }
    if (validateSlug(row.slug) !== null)
      throw new SyncVaultError('invalid', 'This job has an invalid folder name.')
    const deleteFiles = opts.deleteFiles === true
    if (deleteFiles) {
      for (const dir of [
        `${this.vaultDir}/${row.slug}`,
        this.trashDir(row.slug),
        `${this.vaultDir}/${RESTORED_DIR_NAME}/${row.slug}`,
      ]) {
        await this.fs.rm(dir, { recursive: true, force: true })
      }
    }
    await this.fs.rm(this.logDir(row.slug), { recursive: true, force: true })
    await this.db.deleteJob(id)
    await this.log(
      'info',
      `Job ${id} removed (${row.slug}, files ${deleteFiles ? 'removed' : 'kept'})`
    )
    return { deleted: true, files_removed: deleteFiles }
  }

  // ── Runs (S5 calls markQueued, startRun, finishRun) ──

  /** Create a 'queued' run. Refused with code 'busy' while the job has a queued or running run. */
  markQueued(
    job: number | Pick<SyncVaultJob, 'id'>,
    trigger: SyncVaultRunTrigger = 'manual'
  ): Promise<SyncVaultRun> {
    const jobId = typeof job === 'number' ? job : job.id
    const run = SyncVaultService.queueChain.then(async () => {
      await this.requireJob(jobId)
      if (await this.db.findActiveRun(jobId)) {
        throw new SyncVaultError('busy', 'This job is already queued or running.')
      }
      const row = await this.db.insertRun({
        job_id: jobId,
        trigger,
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
      })
      return runView(row)
    })
    SyncVaultService.queueChain = run.catch(() => undefined)
    return run
  }

  /** queued → running, with started_at and the log file path (relative to storage). */
  async startRun(runId: number): Promise<SyncVaultRun> {
    const run = await this.requireRun(runId)
    if (run.status !== 'queued') {
      throw new SyncVaultError('invalid_state', `Run ${runId} is ${run.status}, not queued.`)
    }
    const job = await this.requireJob(run.job_id)
    const patch = {
      status: 'running' as const,
      started_at: this.now(),
      log_file: `sync-vault/logs/${job.slug}/${runId}.log`,
    }
    await this.db.updateRun(runId, patch)
    return runView({ ...run, ...patch })
  }

  /**
   * Record a run's end (see mapFinishStatus) and update its job: last_run_id,
   * size and file count (success and partial, from `local`), the failure
   * streak (reset on success, +1 on failed or interrupted), next_run_at. A
   * result that looks like an expired sign-in marks the source 'needs_signin'.
   * A run that already ended is returned unchanged.
   */
  async finishRun(runId: number, input: SyncVaultFinishInput): Promise<SyncVaultRun> {
    const run = await this.requireRun(runId)
    if (!ACTIVE.includes(run.status)) return runView(run)
    const now = this.now()
    const mapped = mapFinishStatus(input ?? {})
    const runPatch: Patch<SyncVaultRunRow> = {
      status: mapped.status,
      finished_at: now,
      exit_code: mapped.exit_code,
      error_summary: mapped.error_summary,
    }
    if (input?.source) {
      runPatch.source_bytes = input.source.bytes
      runPatch.source_files = input.source.count
    }
    await this.db.updateRun(runId, runPatch)

    const job = await this.db.findJob(run.job_id)
    if (job) {
      const jobPatch: Patch<SyncVaultJobRow> = {
        last_run_id: runId,
        next_run_at: computeNextRun(job, now),
      }
      if (mapped.status === 'success') jobPatch.consecutive_failures = 0
      else if (mapped.status === 'failed' || mapped.status === 'interrupted') {
        jobPatch.consecutive_failures = job.consecutive_failures + 1
      }
      if ((mapped.status === 'success' || mapped.status === 'partial') && input?.local) {
        jobPatch.size_bytes = input.local.bytes
        jobPatch.file_count = input.local.count
      }
      await this.db.updateJob(job.id, jobPatch)

      const remote = await this.db.findRemote(job.remote_id)
      if (remote && input?.result?.needsSignin) {
        await this.db.updateRemote(remote.id, {
          auth_state: 'needs_signin',
          auth_message: 'Sign in again: the source refused the saved sign-in.',
        })
      } else if (remote && mapped.status === 'success' && remote.auth_state !== 'ok') {
        await this.db.updateRemote(remote.id, { auth_state: 'ok', auth_message: null })
      }
    }
    await this.log(
      'info',
      `Run ${runId} finished: ${mapped.status}${mapped.error_summary ? ` (${mapped.error_summary})` : ''}`
    )
    return runView({ ...run, ...runPatch })
  }

  /** The job's runs, newest first, at most 30. */
  async listRuns(jobId: number, limit = MAX_RUNS_LISTED): Promise<SyncVaultRun[]> {
    await this.requireJob(jobId)
    const n = Math.min(MAX_RUNS_LISTED, Math.max(1, Math.floor(Number(limit) || MAX_RUNS_LISTED)))
    return (await this.db.listRuns(jobId, n)).map(runView)
  }

  /** The last 400 lines of a run's rclone log, each scrubbed. */
  async runLog(runId: number): Promise<SyncVaultLogTail> {
    const run = await this.requireRun(runId)
    const job = await this.requireJob(run.job_id)
    const file = `${this.logDir(job.slug)}/${runId}.log`
    let raw: { text: string; cut: boolean }
    try {
      raw = await this.readTail(file, LOG_TAIL_BYTES)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT')
        return { run_id: runId, lines: [], truncated: false }
      throw err
    }
    let lines = raw.text.split(/\r?\n/)
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    if (raw.cut && lines.length) lines.shift() // the first line was cut in the middle
    const truncated = raw.cut || lines.length > LOG_TAIL_LINES
    lines = lines.slice(-LOG_TAIL_LINES).map((l) => scrubForLog(l))
    return { run_id: runId, lines, truncated }
  }

  // ── Recently removed ──

  /** storage/vault/.trash/<slug>/<stamp>/…, newest stamp first, at most 500 files per stamp. */
  async listRemoved(jobId: number): Promise<SyncVaultRemovedGroup[]> {
    const job = await this.requireJob(jobId)
    const root = this.trashDir(job.slug)
    let entries: DirentLike[]
    try {
      entries = await this.fs.readdir(root, { withFileTypes: true })
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return []
      throw err
    }
    const stamps = entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && isStamp(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()

    const groups: SyncVaultRemovedGroup[] = []
    for (const stamp of stamps) {
      const files: SyncVaultRemovedFile[] = []
      let truncated = false
      await this.walk(`${root}/${stamp}`, '', 0, async (rel, st) => {
        if (files.length >= REMOVED_CAP_PER_STAMP) {
          truncated = true
          return false
        }
        files.push({ path: rel, size: st.size, mtime: st.mtime.toISOString() })
        return true
      })
      if (files.length === 0) continue
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      groups.push({ stamp, deleted_at: parseStamp(stamp)!.toISOString(), files, truncated })
    }
    return groups
  }

  /**
   * Copy one file out of the trash to storage/vault/_restored/<slug>/<stamp>/<path>.
   * The path must be a regular file whose realpath stays inside its trash folder.
   * Nothing is recorded in the database.
   */
  async restore(jobId: number, stamp: string, path: string): Promise<SyncVaultRestoreResult> {
    const job = await this.requireJob(jobId)
    if (!isStamp(stamp))
      throw new SyncVaultError('invalid', 'Choose a date from Recently removed.', 'folder')
    const pathError = validateRestorePath(path)
    if (pathError) throw new SyncVaultError('invalid', pathError, 'path')

    const stampDir = `${this.trashDir(job.slug)}/${stamp}`
    const candidate = resolveUnder(stampDir, path)
    if (!candidate)
      throw new SyncVaultError('invalid', 'That file is outside Recently removed.', 'path')
    const gone = () =>
      new SyncVaultError('not_found', 'That file is no longer in Recently removed.')
    let realTrash: string
    let realStamp: string
    let realFile: string
    let st: StatLike
    try {
      realTrash = await this.fs.realpath(`${this.vaultDir}/${TRASH_DIR_NAME}`)
      realStamp = await this.fs.realpath(stampDir)
      realFile = await this.fs.realpath(candidate)
      st = await this.fs.lstat(candidate)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') throw gone()
      throw err
    }
    if (
      !isPathUnder(realTrash, realStamp) ||
      !isPathUnder(realStamp, realFile) ||
      realFile === realStamp
    ) {
      throw new SyncVaultError('invalid', 'That file is outside Recently removed.', 'path')
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new SyncVaultError('invalid', 'Only single files can be restored.', 'path')
    }

    const result = await this.runner.restore({ id: job.id, slug: job.slug }, stamp, path)
    if (result.status !== 'success') {
      throw new SyncVaultError('restore_failed', `Could not restore the file. ${result.summary}`)
    }
    const restoredTo = posix.join(RESTORED_DIR_NAME, job.slug, stamp, path)
    await this.log('info', `Job ${job.id}: restored a file from ${stamp}`)
    return { restored_to: restoredTo, message: `Restored to ${restoredTo}.` }
  }

  // ── Overview ──

  /** What the settings page polls: jobs with their latest run, the queue, disk and trash. */
  async overview(): Promise<SyncVaultOverview> {
    const [remotes, jobs, active] = await Promise.all([
      this.db.listRemotes(),
      this.db.listJobs(),
      this.db.listActiveRuns(),
    ])
    const remoteName = new Map(remotes.map((r) => [r.id, r.name]))
    const outJobs: SyncVaultOverviewJob[] = []
    for (const j of jobs) {
      const last = j.last_run_id ? await this.db.findRun(j.last_run_id) : null
      const act = active.filter((r) => r.job_id === j.id).sort((a, b) => b.id - a.id)[0] ?? null
      const latest = act ?? last
      outJobs.push({
        ...jobView(j, last ? last.status : null),
        remote_name: remoteName.get(j.remote_id) ?? null,
        latest_run: latest ? runView(latest) : null,
        active: act !== null,
      })
    }
    return {
      jobs: outJobs,
      remotes: remotes.map(remoteView),
      queue: {
        queued: active.filter((r) => r.status === 'queued').length,
        running: active.filter((r) => r.status === 'running').length,
      },
      disk: await this.diskInfo(),
      trash: await this.trashSize(),
    }
  }

  // ── Internals ──

  private async log(level: 'info' | 'warn', msg: string): Promise<void> {
    const logger = this.injectedLogger ?? (await resolveAppLogger())
    logger[level](`[SyncVaultService] ${scrubForLog(msg)}`)
  }

  private serialConfig<T>(fn: () => Promise<T>): Promise<T> {
    const run = SyncVaultService.configChain.then(fn)
    SyncVaultService.configChain = run.catch(() => undefined)
    return run
  }

  private async requireRemote(
    id: number,
    field: string | null = null
  ): Promise<SyncVaultRemoteRow> {
    const row = Number.isSafeInteger(id) ? await this.db.findRemote(id) : null
    if (!row) {
      throw field
        ? new SyncVaultError('invalid', 'That source does not exist.', field)
        : new SyncVaultError('not_found', 'Source not found.')
    }
    return row
  }

  private async requireJob(id: number): Promise<SyncVaultJobRow> {
    const row = Number.isSafeInteger(id) ? await this.db.findJob(id) : null
    if (!row) throw new SyncVaultError('not_found', 'Job not found.')
    return row
  }

  private async requireRun(id: number): Promise<SyncVaultRunRow> {
    const row = Number.isSafeInteger(id) ? await this.db.findRun(id) : null
    if (!row) throw new SyncVaultError('not_found', 'Run not found.')
    return row
  }

  private async lastStatusOf(
    j: Pick<SyncVaultJobRow, 'last_run_id'>
  ): Promise<SyncVaultRunStatus | null> {
    if (!j.last_run_id) return null
    return (await this.db.findRun(j.last_run_id))?.status ?? null
  }

  /** storage/sync-vault (0700) and an empty rclone.conf (0600) if there is none. */
  private async ensureMaster(): Promise<void> {
    await this.fs.mkdir(this.svDir, { recursive: true, mode: 0o700 })
    await this.fs.chmod(this.svDir, 0o700)
    try {
      await this.fs.writeFile(this.masterPath, '', { mode: 0o600, flag: 'wx' })
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') throw err
    }
    await this.fs.chmod(this.masterPath, 0o600)
  }

  /** storage/vault/<slug> (0755) and storage/sync-vault/logs/<slug> (0700, as the runner keeps it). */
  private async ensureJobFolders(slug: string): Promise<void> {
    await this.fs.mkdir(this.vaultDir, { recursive: true, mode: 0o755 })
    await this.fs.mkdir(`${this.vaultDir}/${slug}`, { recursive: true, mode: 0o755 })
    await this.fs.chmod(`${this.vaultDir}/${slug}`, 0o755)
    await this.fs.mkdir(this.svDir, { recursive: true, mode: 0o700 })
    await this.fs.mkdir(this.logDir(slug), { recursive: true, mode: 0o700 })
  }

  /** Only reports presence; the config text never leaves this method. */
  private async hasSection(section: string): Promise<boolean> {
    try {
      return extractSection(await this.fs.readFile(this.masterPath, 'utf8'), section) !== null
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return false
      throw err
    }
  }

  /** Whether the section has a token line; the value never leaves this method. */
  private async hasToken(section: string): Promise<boolean> {
    try {
      return (
        readSectionValue(await this.fs.readFile(this.masterPath, 'utf8'), section, 'token') !== null
      )
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return false
      throw err
    }
  }

  /** `rclone config delete <section>` when present; throws when it is still there afterwards. */
  private async removeSection(section: string): Promise<void> {
    if (!(await this.hasSection(section))) return
    await this.runner.configCommand(['config', 'delete', section])
    if (await this.hasSection(section)) {
      throw new SyncVaultError('rclone_failed', "Could not remove the source's settings.")
    }
  }

  /** `rclone obscure -- <password>`; returns the obscured value. */
  private async obscure(password: string): Promise<string> {
    const out = await this.runner.configCommand(['obscure', '--', password])
    const value = out.stdout.trim()
    if (out.exitCode !== 0 || !/^[A-Za-z0-9_-]{8,}$/.test(value)) {
      const why = cleanRcloneMessage(out.stderr)
      throw new SyncVaultError(
        'rclone_failed',
        `Could not prepare the password.${why ? ` ${why}` : ''}`
      )
    }
    return value
  }

  private async rclone(argv: string[], what: string): Promise<void> {
    const out = await this.runner.configCommand(argv)
    if (out.exitCode !== 0) {
      const why = cleanRcloneMessage(out.stderr || out.stdout)
      throw new SyncVaultError('rclone_failed', `${what}.${why ? ` ${why}` : ''}`)
    }
  }

  /**
   * Depth-first walk of regular files under `dir` (symlinks are never followed
   * or listed). `visit` returns false to stop the whole walk.
   */
  private async walk(
    dir: string,
    rel: string,
    depth: number,
    visit: (rel: string, st: StatLike) => Promise<boolean>
  ): Promise<boolean> {
    if (depth > WALK_MAX_DEPTH) return true
    let entries: DirentLike[]
    try {
      entries = await this.fs.readdir(dir, { withFileTypes: true })
    } catch {
      return true
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue
      const childRel = rel ? `${rel}/${e.name}` : e.name
      const child = `${dir}/${e.name}`
      if (e.isDirectory()) {
        if (!(await this.walk(child, childRel, depth + 1, visit))) return false
      } else if (e.isFile()) {
        let st: StatLike
        try {
          st = await this.fs.lstat(child)
        } catch {
          continue
        }
        if (!(await visit(childRel, st))) return false
      }
    }
    return true
  }

  /**
   * Total size of storage/vault/.trash. The fixed levels (.trash/<slug>/<stamp>)
   * are walked in full; below them the walk stops after TRASH_WALK_MAX_ENTRIES
   * files and reports complete: false.
   */
  private async trashSize(): Promise<{ bytes: number; complete: boolean }> {
    let bytes = 0
    let seen = 0
    const complete = await this.walk(
      `${this.vaultDir}/${TRASH_DIR_NAME}`,
      '',
      0,
      async (_rel, st) => {
        if (++seen > TRASH_WALK_MAX_ENTRIES) return false
        bytes += st.size
        return true
      }
    )
    return { bytes, complete }
  }

  private async diskInfo(): Promise<SyncVaultDiskInfo> {
    let total: number | null = null
    let free: number | null = null
    for (const p of [this.vaultDir, this.root]) {
      try {
        const s = await this.fs.statfs(p)
        total = Number(s.blocks) * Number(s.bsize)
        free = Number(s.bavail) * Number(s.bsize)
        break
      } catch {
        // storage/vault not created yet: measure the storage root instead
      }
    }
    const { level, message } = diskLevel(free, total)
    return {
      total_bytes: total,
      free_bytes: free,
      used_bytes: total !== null && free !== null ? Math.max(0, total - free) : null,
      floor_bytes: SYNC_VAULT_FLOOR_BYTES,
      level,
      message,
    }
  }

  /** The last `max` bytes of a file; `cut` when the file is longer. */
  private async readTail(file: string, max: number): Promise<{ text: string; cut: boolean }> {
    const st = await this.fs.lstat(file)
    if (!st.isFile()) return { text: '', cut: false }
    if (st.size <= max) return { text: await this.fs.readFile(file, 'utf8'), cut: false }
    const handle = await this.fs.open(file, 'r')
    try {
      const buf = Buffer.alloc(max)
      const { bytesRead } = await handle.read(buf, 0, max, st.size - max)
      return { text: buf.subarray(0, bytesRead).toString('utf8'), cut: true }
    } finally {
      await handle.close()
    }
  }
}
