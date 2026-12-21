/**
 * Sync Vault (JustInCase fork): the rclone runner.
 *
 * Every rclone command runs in a throwaway container (create, start, wait, read
 * output, remove), the same pattern as BenchmarkService._runSysbenchCommand
 * (benchmark_service.ts:1563-1615). The container never gets the Docker socket.
 *
 * Two roots are involved:
 *   - `deps.root` is the storage root as THIS process sees it (normally
 *     /app/storage). All file IO (per-run config, token write-back, log reads)
 *     goes through `deps.fs` under it.
 *   - The host root, from DockerService.getHostStorageRoot(), is the same
 *     directory as the Docker daemon sees it. Only bind mounts use it.
 *
 * Layout under the root:
 *   vault/                      bound as /vault (whole, so trash moves are renames)
 *   sync-vault/rclone.conf      master config (0600); never bound into a container
 *   sync-vault/run/<key>/       per-run dir (0700) holding rclone.conf (0600) with
 *                               ONLY the job's remote section; bound as /config
 *   sync-vault/logs/<slug>/     bound as /logs; rclone writes <runId>.log here
 *
 * After every networked command the `token` line of the per-run config is
 * compared with the master. When rclone refreshed it (OneDrive rotates its
 * refresh token), the new value is written back to the master atomically
 * (tmp + rename, 0600) with replaceToken, then the run dir is deleted.
 *
 * Non-zero rclone exits never throw: they come back as { exitCode, status,
 * summary }. Only Docker and file IO errors throw. No returned string ever holds
 * config contents, tokens or passwords; log-derived text goes through scrubForLog.
 *
 * This module imports no Adonis service, model or logger, so plain node:test
 * specs can load it with injected fakes.
 */
import { posix } from 'node:path'
import type {
  SyncVaultCommand,
  SyncVaultJob,
  SyncVaultRemote,
  SyncVaultRunStatus,
} from '../../types/sync-vault.js'
import {
  RCLONE_CONFIG_PATH,
  SECTION_PATTERN,
  buildPostSizeArgv,
  buildPreflightArgv,
  buildPruneArgv,
  buildRestoreArgv,
  buildSyncArgv,
  isLocalOnly,
} from '../utils/sync_vault_commands.js'
import {
  extractSection,
  readSectionValue,
  replaceToken,
  scrubForLog,
} from '../utils/sync_vault_conf.js'
import { VAULT_MOUNT } from '../utils/sync_vault_paths.js'

// ── Constants ─────────────────────────────────────────────────────────────────

/**
 * The one place the rclone image is pinned. OPERATOR: confirm this tag exists
 * on Docker Hub with a linux/arm64 variant before the device test
 * (`docker manifest inspect rclone/rclone:1.71.1`). Never use :latest.
 */
export const RCLONE_IMAGE = 'rclone/rclone:1.71.1'

export const SYNC_VAULT_CONTAINER_PREFIX = 'justincase_syncvault_'
export const SYNC_VAULT_LABEL = 'io.justincase.syncvault'
export const SYNC_VAULT_RUN_LABEL = 'io.justincase.syncvault.run'
/** Same value as DockerService.NOMAD_NETWORK (docker_service.ts:39); not imported (that module loads Adonis). */
export const SYNC_VAULT_NETWORK = 'justincase_default'

export const SYNC_VAULT_MEMORY_BYTES = 512 * 1024 * 1024
/** Turn off on the device if SMB turns out to need a capability. */
export const SYNC_VAULT_DROP_ALL_CAPS = true
/** Turn off on the device if it gets in the way. */
export const SYNC_VAULT_NO_NEW_PRIVILEGES = true

/** How long a source size (preflight) may take before the container is stopped. */
export const PREFLIGHT_TIMEOUT_MS = 10 * 60 * 1000
/** How long a local size of the copy may take. */
export const LOCAL_SIZE_TIMEOUT_MS = 10 * 60 * 1000
/** How long a local `rclone config …` / `rclone obscure` may take. */
export const CONFIG_COMMAND_TIMEOUT_MS = 60 * 1000
/** How long the connection test (`lsf <section>: --max-depth 1`) may take. */
export const TEST_REMOTE_TIMEOUT_MS = 60 * 1000
/** The only rclone subcommands configCommand runs. */
const CONFIG_SUBCOMMANDS: ReadonlySet<string> = new Set(['config', 'obscure'])
/** Grace period for rclone to exit on SIGTERM (cancel, timeout). */
const STOP_GRACE_SECONDS = 10

const CONTAINER_CONFIG_DIR = '/config'
const CONTAINER_LOG_DIR = '/logs'
const CONF_NAME = 'rclone.conf'
const SUMMARY_MAX = 300
const DETAIL_MAX = 200

// ── Injected dependencies (structural; DockerService and node:fs/promises fit) ─

export interface SyncVaultContainerSpec {
  Image: string
  name: string
  Labels: Record<string, string>
  Cmd: string[]
  Tty: false
  HostConfig: {
    AutoRemove: false
    Binds: string[]
    Memory: number
    LogConfig: { Type: 'json-file'; Config: { 'max-size': string; 'max-file': string } }
    CapDrop?: string[]
    SecurityOpt?: string[]
    NetworkMode?: 'none'
  }
  NetworkingConfig?: { EndpointsConfig: Record<string, Record<string, never>> }
}

export interface ContainerLike {
  start(): Promise<unknown>
  wait(): Promise<{ StatusCode?: number } | undefined>
  logs(opts: { stdout: true; stderr: true; follow?: false }): Promise<Buffer>
  stop(opts?: { t?: number }): Promise<unknown>
  remove(opts?: { force?: boolean }): Promise<unknown>
}

export interface DockerodeLike {
  createContainer(spec: SyncVaultContainerSpec): Promise<ContainerLike>
  getContainer(idOrName: string): ContainerLike
  listContainers(opts: {
    all: boolean
    filters: { label: string[] }
  }): Promise<Array<{ Id: string; Labels?: Record<string, string> }>>
  listImages(): Promise<Array<{ RepoTags?: string[] | null }>>
}

export interface DockerServiceLike {
  docker: DockerodeLike
  pullImage(imageName: string): Promise<void>
  getHostStorageRoot(): Promise<string>
}

export interface FsLike {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, opts: { mode: number; flag?: string }): Promise<void>
  mkdir(path: string, opts: { recursive: boolean; mode: number }): Promise<unknown>
  chmod(path: string, mode: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(path: string, opts: { recursive?: boolean; force?: boolean }): Promise<void>
  readdir(path: string): Promise<string[]>
}

export interface SyncVaultRunnerDeps {
  docker: DockerServiceLike
  fs: FsLike
  /** Storage root as this process sees it (normally /app/storage). */
  root: string
  /** NODE_ENV === 'production': attach networked containers to justincase_default. */
  production: boolean
}

// ── Inputs and results ────────────────────────────────────────────────────────

export type SyncVaultRunnerJob = Pick<SyncVaultJob, 'id' | 'slug' | 'source_path' | 'bwlimit'>
export type SyncVaultRunnerRemote = Pick<SyncVaultRemote, 'id' | 'rclone_section'>

export interface SyncVaultSyncInput {
  runId: number
  job: SyncVaultRunnerJob
  remote: SyncVaultRunnerRemote
  /** formatStamp(run start), the trash folder name. */
  stamp: string
  /** maxDeleteFor(job.file_count). */
  maxDelete: number
}

export interface SyncVaultRunnerResult {
  /** rclone's exit code; -1 when there was none (timeout, missing config). */
  exitCode: number
  status: Extract<SyncVaultRunStatus, 'success' | 'partial' | 'failed' | 'cancelled'>
  /** Plain words, at most 300 characters, no secrets. */
  summary: string
  /** Last rclone error line, scrubbed, at most 200 characters. */
  detail: string | null
  /** The output looks like an expired or revoked sign-in (to verify on device). */
  needsSignin: boolean
}

export interface SyncVaultSizeResult extends SyncVaultRunnerResult {
  count: number | null
  bytes: number | null
}

export type SyncVaultTokenOutcome = 'unchanged' | 'saved' | 'save_failed'

/** Output of configCommand and testRemote. stdout and stderr went through scrubForLog. */
export interface SyncVaultCommandOutput {
  /** rclone's exit code; -1 when there was none (timeout). */
  exitCode: number
  stdout: string
  stderr: string
}

export interface SyncVaultTestOutput extends SyncVaultCommandOutput {
  /** The section is not in the master config, so nothing ran. */
  missing: boolean
  timedOut: boolean
}

export interface SyncVaultSyncResult extends SyncVaultRunnerResult {
  /** Last --stats-one-line line, scrubbed ("1.2 GiB / 5 GiB, 25%, 3 MiB/s, ETA 3m"). */
  stats: string | null
  /** Whether a refreshed token was written back. On save_failed the run dir is kept for reapOrphans. */
  token: SyncVaultTokenOutcome
}

// ── Pure helpers (exported for the unit spec) ─────────────────────────────────

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/**
 * rclone exit code to a run status and plain summary.
 * 0 success; 3 folder not found; 5 and 7 temporary or network; 6 too many
 * deletions or an empty-looking source; anything else failed. The exact
 * meaning of each code is to verify on the device (design section 9).
 */
export function mapExitCode(
  exitCode: number,
  logText = ''
): Pick<SyncVaultRunnerResult, 'status' | 'summary'> {
  switch (exitCode) {
    case 0:
      return { status: 'success', summary: 'Finished.' }
    case 3:
      return { status: 'failed', summary: 'Folder not found at source.' }
    case 5:
    case 7:
      return {
        status: 'failed',
        summary:
          'Could not reach the source (temporary or network error). It will try again next time.',
      }
    case 6:
      if (/max[- _]?delete/i.test(logText)) {
        return { status: 'partial', summary: 'Too many deletions; nothing more removed.' }
      }
      return {
        status: 'partial',
        summary: 'Too many deletions, or the source looks empty; nothing more removed.',
      }
    default:
      return { status: 'failed', summary: `Failed (rclone exit code ${exitCode}).` }
  }
}

const SIGNIN_PATTERN =
  /invalid_grant|couldn't fetch token|failed to refresh token|token expired|unauthorized_client|AADSTS\d+/i

export function looksLikeSigninProblem(text: string): boolean {
  return SIGNIN_PATTERN.test(text)
}

/**
 * Split a non-TTY Docker log buffer into stdout and stderr (8-byte frame
 * headers: stream type, 3 zero bytes, big-endian length). A buffer that is not
 * framed comes back whole as stdout.
 */
export function demuxDockerLogs(buf: Buffer): { stdout: string; stderr: string } {
  const out: Buffer[] = []
  const err: Buffer[] = []
  let i = 0
  while (i + 8 <= buf.length) {
    const type = buf[i]
    if ((type !== 0 && type !== 1 && type !== 2) || buf[i + 1] || buf[i + 2] || buf[i + 3]) {
      return { stdout: buf.toString('utf8'), stderr: '' }
    }
    const len = buf.readUInt32BE(i + 4)
    if (i + 8 + len > buf.length) return { stdout: buf.toString('utf8'), stderr: '' }
    ;(type === 2 ? err : out).push(buf.subarray(i + 8, i + 8 + len))
    i += 8 + len
  }
  if (i !== buf.length) return { stdout: buf.toString('utf8'), stderr: '' }
  return {
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
  }
}

/** `rclone size --json` output to { count, bytes }, or null when unreadable. */
export function parseSizeJson(stdout: string): { count: number; bytes: number } | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue
    try {
      const parsed = JSON.parse(lines[i]) as { count?: unknown; bytes?: unknown }
      const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
      if (ok(parsed.count) && ok(parsed.bytes)) return { count: parsed.count, bytes: parsed.bytes }
    } catch {
      // not the JSON line; keep looking
    }
  }
  return null
}

const STATS_LINE = /\bINFO\s*:\s+(\S.*? \/ .*?, (?:\d+%|-),.*)$/

/** The last --stats-one-line line in an rclone log, scrubbed, without the timestamp. */
export function findStatsLine(logText: string): string | null {
  const lines = logText.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = STATS_LINE.exec(lines[i])
    if (m) return clip(scrubForLog(m[1].trim()), DETAIL_MAX)
  }
  return null
}

/** The last ERROR/CRITICAL/Failed line in rclone output, scrubbed. */
export function findErrorLine(text: string): string | null {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (/\b(ERROR|CRITICAL)\b|Failed to/.test(line)) {
      const body = line.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\s+/, '').trim()
      if (body) return clip(scrubForLog(body), DETAIL_MAX)
    }
  }
  return null
}

/**
 * The master config text with the token from the per-run config written into
 * `section`, or null when nothing needs writing (no token in the run config,
 * the same token, no token line in the master, or a value that is not
 * single-line JSON).
 */
export function planTokenWriteBack(
  masterText: string,
  runText: string,
  section: string
): string | null {
  const fresh = readSectionValue(runText, section, 'token')
  if (!fresh) return null
  if (readSectionValue(masterText, section, 'token') === fresh) return null
  try {
    return replaceToken(masterText, section, fresh)
  } catch {
    return null
  }
}

/** The per-run config text: only `[section]`, or null when the master lacks it. */
export function buildRunConfig(masterText: string, section: string): string | null {
  return extractSection(masterText, section)
}

export interface ContainerSpecInput {
  /** Run id for sync, or an op key such as `preflight-4-lx2k9a0`. [A-Za-z0-9_.-] only. */
  key: string
  command: SyncVaultCommand
  argv: string[]
  hostRoot: string
  production: boolean
  /** Needed for sync (the /logs bind). */
  slug?: string
}

/**
 * The createContainer payload. Binds per command:
 *   preflight  /config only
 *   sync       /vault, /config, /logs
 *   post_size  /vault read-only
 *   prune, restore  /vault
 * Local-only commands get NetworkMode 'none' and no NetworkingConfig. No
 * command ever gets the Docker socket.
 */
export function buildContainerSpec(input: ContainerSpecInput): SyncVaultContainerSpec {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.key)) {
    throw new Error('Sync Vault: invalid container key')
  }
  const root = input.hostRoot.replace(/\/+$/, '')
  const vault = `${root}/vault:${VAULT_MOUNT}`
  const config = `${root}/sync-vault/run/${input.key}:${CONTAINER_CONFIG_DIR}`
  const local = isLocalOnly(input.command)

  let binds: string[]
  switch (input.command) {
    case 'preflight':
      binds = [config]
      break
    case 'sync':
      if (!input.slug) throw new Error('Sync Vault: sync needs a slug')
      binds = [vault, config, `${root}/sync-vault/logs/${input.slug}:${CONTAINER_LOG_DIR}`]
      break
    case 'post_size':
      binds = [`${vault}:ro`]
      break
    default:
      binds = [vault]
  }

  const spec: SyncVaultContainerSpec = {
    Image: RCLONE_IMAGE,
    name: `${SYNC_VAULT_CONTAINER_PREFIX}${input.key}`,
    Labels: { [SYNC_VAULT_LABEL]: 'run', [SYNC_VAULT_RUN_LABEL]: input.key },
    // The image's entrypoint is `rclone`, so Cmd starts with the subcommand.
    Cmd: [...input.argv],
    Tty: false,
    HostConfig: {
      AutoRemove: false, // same reason as benchmark_service.ts:1573: read output first
      Binds: binds,
      Memory: SYNC_VAULT_MEMORY_BYTES,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      ...(SYNC_VAULT_DROP_ALL_CAPS && { CapDrop: ['ALL'] }),
      ...(SYNC_VAULT_NO_NEW_PRIVILEGES && { SecurityOpt: ['no-new-privileges'] }),
      ...(local && { NetworkMode: 'none' as const }),
    },
  }
  // As docker_service.ts:890-897 does for the app's own containers.
  if (!local && input.production) {
    spec.NetworkingConfig = { EndpointsConfig: { [SYNC_VAULT_NETWORK]: {} } }
  }
  return spec
}

// ── The runner ────────────────────────────────────────────────────────────────

/** Returned (spread, never mutated) when the remote's section is not in the master config. */
const MISSING_SETTINGS: SyncVaultRunnerResult = {
  exitCode: -1,
  status: 'failed',
  summary: "This source's settings are missing. Open the source, check it and save it again.",
  detail: null,
  needsSignin: false,
}

/** One image check/pull per Docker service object, i.e. per process. */
const imageReady = new WeakMap<DockerServiceLike, Promise<void>>()

interface ContainerOutcome {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

let opCounter = 0

export class SyncVaultRunner {
  private readonly docker: DockerServiceLike
  private readonly fs: FsLike
  private readonly root: string
  private readonly production: boolean
  /** Keys of containers this runner has running (reapOrphans leaves their run dirs alone). */
  private readonly active = new Set<string>()
  /** Run ids cancel() was called for. */
  private readonly cancelled = new Set<string>()

  constructor(deps: SyncVaultRunnerDeps) {
    this.docker = deps.docker
    this.fs = deps.fs
    this.root = deps.root.replace(/\/+$/, '')
    this.production = deps.production
  }

  // ── Paths (this process's view) ──

  private get svDir() {
    return `${this.root}/sync-vault`
  }
  private get masterPath() {
    return `${this.svDir}/${CONF_NAME}`
  }
  private runDir(key: string) {
    return `${this.svDir}/run/${key}`
  }
  private logDir(slug: string) {
    return `${this.svDir}/logs/${slug}`
  }

  // ── Public API ──

  /** `rclone size <section>:<source_path> --json`, with a timeout. */
  async preflight(
    job: SyncVaultRunnerJob,
    remote: SyncVaultRunnerRemote
  ): Promise<SyncVaultSizeResult> {
    const section = this.sectionOf(remote)
    if (!section) return { ...MISSING_SETTINGS, count: null, bytes: null }
    const argv = buildPreflightArgv({ section, source_path: job.source_path })
    const key = this.opKey('preflight', job.id)
    const out = await this.runNetworked(
      key,
      section,
      'preflight',
      argv,
      undefined,
      PREFLIGHT_TIMEOUT_MS
    )
    if ('missing' in out) return { ...out.missing, count: null, bytes: null }
    return this.sizeResult(out.outcome, 'Could not read the size of the source.')
  }

  /** The sync itself. Reads the run's log file afterwards for the stats line. */
  async sync(run: SyncVaultSyncInput): Promise<SyncVaultSyncResult> {
    const section = this.sectionOf(run.remote)
    if (!section) return { ...MISSING_SETTINGS, stats: null, token: 'unchanged' }
    const argv = buildSyncArgv({
      section,
      source_path: run.job.source_path,
      slug: run.job.slug,
      stamp: run.stamp,
      runId: run.runId,
      bwlimit: run.job.bwlimit,
      maxDelete: run.maxDelete,
    })
    const key = String(run.runId)
    await this.ensureDir(this.logDir(run.job.slug))
    await this.fs.mkdir(`${this.root}/vault`, { recursive: true, mode: 0o755 })

    const out = await this.runNetworked(key, section, 'sync', argv, run.job.slug)
    if ('missing' in out) return { ...out.missing, stats: null, token: 'unchanged' }

    const logText = await this.readLog(run.job.slug, run.runId)
    const wasCancelled = this.cancelled.delete(key)
    const combined = `${logText}\n${out.outcome.stderr}`
    const base = this.resultFrom(out.outcome, combined, wasCancelled)
    return { ...base, stats: findStatsLine(logText), token: out.token }
  }

  /** `rclone size /vault/<slug> --json` (no network, vault read-only). */
  async localSize(job: Pick<SyncVaultJob, 'id' | 'slug'>): Promise<SyncVaultSizeResult> {
    const argv = buildPostSizeArgv({ slug: job.slug })
    const outcome = await this.runLocal(
      this.opKey('size', job.id),
      'post_size',
      argv,
      LOCAL_SIZE_TIMEOUT_MS
    )
    return this.sizeResult(outcome, 'Could not measure the local copy.')
  }

  /** `rclone purge /vault/.trash/<slug>/<stamp>` (no network). The caller picks expired stamps. */
  async prune(
    job: Pick<SyncVaultJob, 'id' | 'slug'>,
    stamp: string
  ): Promise<SyncVaultRunnerResult> {
    const argv = buildPruneArgv({ slug: job.slug, stamp })
    const outcome = await this.runLocal(this.opKey('prune', job.id), 'prune', argv)
    return this.resultFrom(outcome, outcome.stderr, false)
  }

  /** `rclone copyto` from the trash folder to /vault/_restored/<slug>/<stamp>/<path> (no network). */
  async restore(
    job: Pick<SyncVaultJob, 'id' | 'slug'>,
    stamp: string,
    path: string
  ): Promise<SyncVaultRunnerResult> {
    const argv = buildRestoreArgv({ slug: job.slug, stamp, path })
    const outcome = await this.runLocal(this.opKey('restore', job.id), 'restore', argv)
    return this.resultFrom(outcome, outcome.stderr, false)
  }

  /**
   * Stop a sync's container (SIGTERM, then SIGKILL after the grace period).
   * The pending sync() then returns status 'cancelled'. False when no such
   * container exists.
   */
  async cancel(runId: number): Promise<boolean> {
    const key = String(runId)
    this.cancelled.add(key)
    try {
      await this.docker.docker
        .getContainer(`${SYNC_VAULT_CONTAINER_PREFIX}${key}`)
        .stop({ t: STOP_GRACE_SECONDS })
      return true
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode
      if (code === 304) return true // already stopped
      if (code === 404) {
        this.cancelled.delete(key)
        return false
      }
      throw err
    }
  }

  /**
   * Force-remove every container labelled io.justincase.syncvault (call once
   * when the worker starts, before any run), then sweep leftover run dirs,
   * saving any refreshed token they hold first. Returns the numeric run ids
   * found on containers (op keys such as preflight-… are removed but not returned).
   */
  async reapOrphans(): Promise<number[]> {
    const list = await this.docker.docker.listContainers({
      all: true,
      filters: { label: [SYNC_VAULT_LABEL] },
    })
    const runIds: number[] = []
    for (const c of list) {
      const labels = c.Labels ?? {}
      if (labels[SYNC_VAULT_LABEL] !== 'run') continue
      const key = labels[SYNC_VAULT_RUN_LABEL] ?? ''
      if (this.active.has(key)) continue
      try {
        await this.docker.docker.getContainer(c.Id).remove({ force: true })
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 404) throw err
      }
      if (/^\d+$/.test(key)) runIds.push(Number(key))
    }

    let dirs: string[] = []
    try {
      dirs = await this.fs.readdir(`${this.svDir}/run`)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
    for (const key of dirs) {
      if (this.active.has(key)) continue
      const dir = this.runDir(key)
      let section: string | null = null
      try {
        const text = await this.fs.readFile(`${dir}/${CONF_NAME}`, 'utf8')
        section = /^\s*\[([^\]]+)\]/m.exec(text)?.[1] ?? null
      } catch {
        section = null
      }
      const token =
        section && SECTION_PATTERN.test(section)
          ? await this.saveTokenFrom(dir, section)
          : 'unchanged'
      if (token !== 'save_failed') await this.fs.rm(dir, { recursive: true, force: true })
    }
    return runIds
  }

  /**
   * Run `rclone config …` or `rclone obscure …` against the MASTER config, with
   * no network (NetworkMode 'none'), the memory limit, and the container always
   * removed afterwards. `--config /config/rclone.conf` is inserted after the
   * subcommand. argv is passed as an array, never through a shell; a secret
   * argument must be the last element (after `--`).
   *
   * The master's DIRECTORY (storage/sync-vault, 0700) is bound at /config, not
   * the file itself: rclone saves its config by renaming the old file to
   * rclone.conf.old and renaming a temp file over it, and a rename over a
   * single-file bind mount fails (EBUSY). Afterwards rclone.conf.old is deleted
   * and the master is chmodded back to 0600.
   *
   * Non-zero exits do not throw. stdout and stderr go through scrubForLog
   * (an `obscure` result is a bare word and is not touched by it).
   */
  async configCommand(argv: string[]): Promise<SyncVaultCommandOutput> {
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !CONFIG_SUBCOMMANDS.has(argv[0]) ||
      argv.some((a) => typeof a !== 'string' || a.includes('\0'))
    ) {
      throw new Error('Sync Vault: invalid config command')
    }
    await this.ensureDir(this.svDir)
    const hostRoot = (await this.docker.getHostStorageRoot()).replace(/\/+$/, '')
    const key = this.opKey('config', 0)
    const spec: SyncVaultContainerSpec = {
      Image: RCLONE_IMAGE,
      name: `${SYNC_VAULT_CONTAINER_PREFIX}${key}`,
      Labels: { [SYNC_VAULT_LABEL]: 'run', [SYNC_VAULT_RUN_LABEL]: key },
      Cmd: [argv[0], '--config', RCLONE_CONFIG_PATH, ...argv.slice(1)],
      Tty: false,
      HostConfig: {
        // Removed by runContainer right after its output is read (an
        // auto-removed container can vanish before its logs are fetched).
        AutoRemove: false,
        Binds: [`${hostRoot}/sync-vault:${CONTAINER_CONFIG_DIR}`],
        Memory: SYNC_VAULT_MEMORY_BYTES,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        ...(SYNC_VAULT_DROP_ALL_CAPS && { CapDrop: ['ALL'] }),
        ...(SYNC_VAULT_NO_NEW_PRIVILEGES && { SecurityOpt: ['no-new-privileges'] }),
        NetworkMode: 'none',
      },
    }
    try {
      const out = await this.runContainer(spec, key, CONFIG_COMMAND_TIMEOUT_MS)
      return {
        exitCode: out.timedOut ? -1 : out.exitCode,
        stdout: scrubForLog(out.stdout),
        stderr: scrubForLog(out.stderr),
      }
    } finally {
      await this.fs.rm(`${this.masterPath}.old`, { force: true }).catch(() => undefined)
      await this.fs.chmod(this.masterPath, 0o600).catch(() => undefined)
    }
  }

  /**
   * Connection test: `rclone lsf <section>: --max-depth 1` with a 60 s timeout,
   * through the same per-run config (and token write-back) as a sync. The
   * preflight is not reused because `size` walks the whole tree.
   */
  async testRemote(remote: SyncVaultRunnerRemote): Promise<SyncVaultTestOutput> {
    const section = this.sectionOf(remote)
    const none = { exitCode: -1, stdout: '', stderr: '', missing: true, timedOut: false }
    if (!section) return none
    const argv = ['lsf', '--config', RCLONE_CONFIG_PATH, `${section}:`, '--max-depth', '1']
    const out = await this.runNetworked(
      this.opKey('test', remote.id),
      section,
      'preflight',
      argv,
      undefined,
      TEST_REMOTE_TIMEOUT_MS
    )
    if ('missing' in out) return none
    return {
      exitCode: out.outcome.timedOut ? -1 : out.outcome.exitCode,
      stdout: scrubForLog(out.outcome.stdout),
      stderr: scrubForLog(out.outcome.stderr),
      missing: false,
      timedOut: out.outcome.timedOut,
    }
  }

  // ── Internals ──

  private sectionOf(remote: SyncVaultRunnerRemote): string | null {
    const s = remote.rclone_section ?? `jic_${remote.id}`
    return SECTION_PATTERN.test(s) ? s : null
  }

  private opKey(kind: string, jobId: number): string {
    opCounter = (opCounter + 1) % 1_000_000
    return `${kind}-${jobId}-${Date.now().toString(36)}${opCounter.toString(36)}`
  }

  private async ensureDir(path: string): Promise<void> {
    await this.fs.mkdir(path, { recursive: true, mode: 0o700 })
    await this.fs.chmod(path, 0o700)
  }

  /** Atomic write, 0600: remove stale tmp, create exclusively, chmod, rename. */
  private async writeAtomic(target: string, body: string): Promise<void> {
    const tmp = `${target}.tmp`
    await this.fs.rm(tmp, { force: true })
    try {
      await this.fs.writeFile(tmp, body, { mode: 0o600, flag: 'wx' })
      await this.fs.chmod(tmp, 0o600)
      await this.fs.rename(tmp, target)
    } catch (err) {
      await this.fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  private async ensureImage(): Promise<void> {
    let p = imageReady.get(this.docker)
    if (!p) {
      p = (async () => {
        const images = await this.docker.docker.listImages()
        if (images.some((i) => (i.RepoTags ?? []).includes(RCLONE_IMAGE))) return
        await this.docker.pullImage(RCLONE_IMAGE)
      })()
      imageReady.set(this.docker, p)
      // A failed pull is retried on the next call instead of sticking for the process.
      p.catch(() => imageReady.delete(this.docker))
    }
    await p
  }

  /** Create, start, wait (optionally with a timeout), read output, always remove. */
  private async runContainer(
    spec: SyncVaultContainerSpec,
    key: string,
    timeoutMs?: number
  ): Promise<ContainerOutcome> {
    await this.ensureImage()
    let container: ContainerLike | null = null
    this.active.add(key)
    try {
      container = await this.docker.docker.createContainer(spec)
      await container.start()
      const waiting = container.wait()
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let res: { StatusCode?: number } | undefined | 'timeout'
      if (timeoutMs) {
        res = await Promise.race([
          waiting,
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs)
          }),
        ])
        clearTimeout(timer)
        if (res === 'timeout') {
          timedOut = true
          await container.stop({ t: STOP_GRACE_SECONDS }).catch(() => undefined)
          res = await waiting.catch(() => undefined)
        }
      } else {
        res = await waiting
      }
      const statusCode = (res as { StatusCode?: number } | undefined)?.StatusCode
      const code = typeof statusCode === 'number' ? statusCode : -1
      const raw = await container.logs({ stdout: true, stderr: true })
      const { stdout, stderr } = demuxDockerLogs(
        Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
      )
      return { exitCode: timedOut ? -1 : code, stdout, stderr, timedOut }
    } finally {
      this.active.delete(key)
      if (container) await container.remove({ force: true }).catch(() => undefined)
    }
  }

  private async runLocal(
    key: string,
    command: SyncVaultCommand,
    argv: string[],
    timeoutMs?: number
  ): Promise<ContainerOutcome> {
    const hostRoot = await this.docker.getHostStorageRoot()
    const spec = buildContainerSpec({ key, command, argv, hostRoot, production: this.production })
    return this.runContainer(spec, key, timeoutMs)
  }

  /**
   * Write the per-run config (only `section`), run, then write a refreshed token
   * back and delete the run dir. Returns `missing` instead of running when the
   * master has no such section.
   */
  private async runNetworked(
    key: string,
    section: string,
    command: SyncVaultCommand,
    argv: string[],
    slug?: string,
    timeoutMs?: number
  ): Promise<
    { missing: SyncVaultRunnerResult } | { outcome: ContainerOutcome; token: SyncVaultTokenOutcome }
  > {
    const missing = { missing: MISSING_SETTINGS }
    let master: string
    try {
      master = await this.fs.readFile(this.masterPath, 'utf8')
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return missing
      throw err
    }
    const block = buildRunConfig(master, section)
    if (block === null) return missing

    const dir = this.runDir(key)
    await this.ensureDir(this.svDir)
    await this.ensureDir(`${this.svDir}/run`)
    await this.fs.rm(dir, { recursive: true, force: true })
    await this.ensureDir(dir)
    const conf = `${dir}/${CONF_NAME}`
    await this.fs.writeFile(conf, block, { mode: 0o600, flag: 'wx' })
    await this.fs.chmod(conf, 0o600)

    let outcome: ContainerOutcome
    try {
      const hostRoot = await this.docker.getHostStorageRoot()
      const spec = buildContainerSpec({
        key,
        command,
        argv,
        hostRoot,
        production: this.production,
        slug,
      })
      outcome = await this.runContainer(spec, key, timeoutMs)
    } catch (err) {
      // Docker failed; rclone never ran (or was force-removed), so nothing to save.
      await this.fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
    const token = await this.saveTokenFrom(dir, section)
    // On save_failed the dir (and its fresh token) stays for reapOrphans to retry.
    if (token !== 'save_failed') await this.fs.rm(dir, { recursive: true, force: true })
    return { outcome, token }
  }

  /** Compare the run dir's token with the master; write it back if rclone refreshed it. */
  private async saveTokenFrom(dir: string, section: string): Promise<SyncVaultTokenOutcome> {
    try {
      const runText = await this.fs.readFile(`${dir}/${CONF_NAME}`, 'utf8')
      // Re-read the master right before writing so a concurrent edit is not lost.
      const master = await this.fs.readFile(this.masterPath, 'utf8')
      const updated = planTokenWriteBack(master, runText, section)
      if (updated === null) return 'unchanged'
      await this.writeAtomic(this.masterPath, updated)
      return 'saved'
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return 'unchanged'
      return 'save_failed'
    }
  }

  private async readLog(slug: string, runId: number): Promise<string> {
    try {
      return await this.fs.readFile(posix.join(this.logDir(slug), `${runId}.log`), 'utf8')
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return ''
      throw err
    }
  }

  private resultFrom(
    outcome: ContainerOutcome,
    text: string,
    wasCancelled: boolean
  ): SyncVaultRunnerResult {
    const detail = findErrorLine(text)
    const needsSignin = outcome.exitCode !== 0 && looksLikeSigninProblem(text)
    if (wasCancelled) {
      return {
        exitCode: outcome.exitCode,
        status: 'cancelled',
        summary: 'Cancelled.',
        detail,
        needsSignin: false,
      }
    }
    if (outcome.timedOut) {
      return {
        exitCode: -1,
        status: 'failed',
        summary: 'Timed out before rclone finished.',
        detail,
        needsSignin,
      }
    }
    const mapped = mapExitCode(outcome.exitCode, text)
    const summary = needsSignin ? 'The source needs you to sign in again.' : mapped.summary
    return {
      exitCode: outcome.exitCode,
      status: mapped.status,
      summary: clip(summary, SUMMARY_MAX),
      detail,
      needsSignin,
    }
  }

  private sizeResult(outcome: ContainerOutcome, unreadable: string): SyncVaultSizeResult {
    const base = this.resultFrom(outcome, outcome.stderr, false)
    if (base.status !== 'success') return { ...base, count: null, bytes: null }
    const size = parseSizeJson(outcome.stdout)
    if (!size) return { ...base, status: 'failed', summary: unreadable, count: null, bytes: null }
    return { ...base, count: size.count, bytes: size.bytes }
  }
}
