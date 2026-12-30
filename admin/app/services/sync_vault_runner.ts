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
  sourceRemotePath,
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
    /** 'bridge' only for the sign-in container (S7): Docker's default network, with internet. */
    NetworkMode?: 'none' | 'bridge'
  }
  NetworkingConfig?: { EndpointsConfig: Record<string, Record<string, never>> }
}

/** The stream dockerode's exec.start resolves to (only what execIn uses). */
export interface ExecStreamLike {
  on(event: 'data', cb: (chunk: Buffer) => void): unknown
  on(event: 'end' | 'close', cb: () => void): unknown
  on(event: 'error', cb: (err: Error) => void): unknown
  destroy?(): unknown
}

export interface ExecLike {
  start(opts: { Tty: true }): Promise<ExecStreamLike>
}

export interface ContainerLike {
  start(): Promise<unknown>
  wait(): Promise<{ StatusCode?: number } | undefined>
  logs(opts: { stdout: true; stderr: true; follow?: false }): Promise<Buffer>
  stop(opts?: { t?: number }): Promise<unknown>
  remove(opts?: { force?: boolean }): Promise<unknown>
  /** S7 sign-in only (dockerode Container.exec). Optional so the S3 fakes still fit. */
  exec?(opts: {
    Cmd: string[]
    AttachStdout: true
    AttachStderr: true
    Tty: true
  }): Promise<ExecLike>
  /** S7 sign-in only (dockerode Container.inspect). */
  inspect?(): Promise<{ State?: { Running?: boolean } }>
}

export interface DockerodeLike {
  createContainer(spec: SyncVaultContainerSpec): Promise<ContainerLike>
  getContainer(idOrName: string): ContainerLike
  listContainers(opts: {
    all: boolean
    filters: { label: string[] }
  }): Promise<
    Array<{ Id: string; Labels?: Record<string, string>; Created?: number; State?: string }>
  >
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

/**
 * The job fields a run needs, plus its remote's kind and share: for SMB the
 * share leads the rclone path (see sourceRemotePath).
 */
export type SyncVaultRunnerJob = Pick<SyncVaultJob, 'id' | 'slug' | 'source_path' | 'bwlimit'> & {
  remote_kind: string
  remote_share: string | null
}
export type SyncVaultRunnerRemote = Pick<SyncVaultRemote, 'id' | 'rclone_section'>
/** testRemote also needs kind and share: an SMB test lists the share, not the server. */
export type SyncVaultTestRemote = Pick<SyncVaultRemote, 'id' | 'rclone_section' | 'kind' | 'share'>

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

// ── Sign-in (S7): constants and pure helpers ──────────────────────────────────
//
// Flow (design section 5, "OAuth"): a long-lived container runs
// `rclone authorize <kind> --auth-no-open-browser`, which prints a link and
// listens on 127.0.0.1:53682 INSIDE the container for the provider's redirect.
// The user signs in on any browser, lands on an http://127.0.0.1:53682/?code=…
// page that fails to load, and pastes that address back. The admin replays only
// its path and query against the container's own listener with busybox wget
// (`docker exec`, argv array, fixed host and port), and rclone prints the token.
//
// EVERY rclone/busybox behavior below is TO VERIFY ON DEVICE with the owner's
// account; the TODO(S7-device) comments name each one.

export type SigninKind = 'onedrive' | 'dropbox' | 'drive'
export const SIGNIN_KINDS: readonly SigninKind[] = ['onedrive', 'dropbox', 'drive']

/** Label value of the sign-in container (reapOrphans only touches 'run'). */
export const SIGNIN_LABEL_VALUE = 'signin'
/** Remote id on the sign-in container. */
export const SYNC_VAULT_REMOTE_LABEL = 'io.justincase.syncvault.remote'
export const SIGNIN_CONTAINER_PREFIX = `${SYNC_VAULT_CONTAINER_PREFIX}signin_`
export const SIGNIN_MEMORY_BYTES = 128 * 1024 * 1024

/** rclone's fixed redirect listener (TODO(S7-device): confirm 127.0.0.1:53682 in 1.71). */
export const RCLONE_AUTH_HOST = '127.0.0.1'
export const RCLONE_AUTH_PORT = 53682
const REDIRECT_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost'])

/** How long start waits for the link to appear in the container's output. */
export const SIGNIN_URL_TIMEOUT_MS = 15 * 1000
/** How long finish waits for the token after replaying the redirect. */
export const SIGNIN_TOKEN_TIMEOUT_MS = 60 * 1000
/** How long one `docker exec` of wget may take. */
export const SIGNIN_EXEC_TIMEOUT_MS = 20 * 1000
/** Sign-in containers older than this are removed when the list is read. */
export const SIGNIN_MAX_AGE_MS = 30 * 60 * 1000
const SIGNIN_POLL_MS = 500
const EXEC_OUTPUT_MAX = 64 * 1024

/**
 * rclone global flag: print the link instead of trying to open a browser.
 * TODO(S7-device): `rclone authorize --help` lists it under global flags; confirm
 * that with it the link is still printed (expected: "Please go to the following link: …").
 */
export const AUTH_NO_BROWSER_FLAG = '--auth-no-open-browser'
/**
 * Google Drive read-only scope (design: scope=drive.readonly).
 * TODO(S7-device): confirm `rclone authorize drive --drive-scope drive.readonly`
 * requests the read-only scope (the consent screen should say "See and download").
 * OneDrive and Dropbox get no read-only scope here (design: to verify).
 */
export const DRIVE_SCOPE_FLAG = '--drive-scope'
export const DRIVE_READONLY_SCOPE = 'drive.readonly'

export const isSigninKind = (k: unknown): k is SigninKind =>
  typeof k === 'string' && (SIGNIN_KINDS as readonly string[]).includes(k)

export function signinContainerName(remoteId: number): string {
  if (!Number.isSafeInteger(remoteId) || remoteId < 1) {
    throw new Error('Sync Vault: invalid remote id')
  }
  return `${SIGNIN_CONTAINER_PREFIX}${remoteId}`
}

/** `authorize <kind> --auth-no-open-browser [--drive-scope drive.readonly]` (the entrypoint is rclone). */
export function buildSigninArgv(kind: SigninKind): string[] {
  if (!isSigninKind(kind)) throw new Error('Sync Vault: not a sign-in kind')
  return [
    'authorize',
    kind,
    AUTH_NO_BROWSER_FLAG,
    ...(kind === 'drive' ? [DRIVE_SCOPE_FLAG, DRIVE_READONLY_SCOPE] : []),
  ]
}

/**
 * The sign-in container: no binds (no config, no vault, no socket), 128 MiB,
 * Docker's default bridge (it must reach the provider), caps dropped like the
 * other containers. It is removed by finish, by a new start, or once older
 * than SIGNIN_MAX_AGE_MS.
 */
export function buildSigninSpec(remoteId: number, kind: SigninKind): SyncVaultContainerSpec {
  return {
    Image: RCLONE_IMAGE,
    name: signinContainerName(remoteId),
    Labels: { [SYNC_VAULT_LABEL]: SIGNIN_LABEL_VALUE, [SYNC_VAULT_REMOTE_LABEL]: String(remoteId) },
    Cmd: buildSigninArgv(kind),
    Tty: false,
    HostConfig: {
      AutoRemove: false,
      Binds: [],
      Memory: SIGNIN_MEMORY_BYTES,
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
      ...(SYNC_VAULT_DROP_ALL_CAPS && { CapDrop: ['ALL'] }),
      ...(SYNC_VAULT_NO_NEW_PRIVILEGES && { SecurityOpt: ['no-new-privileges'] }),
      NetworkMode: 'bridge',
    },
  }
}

const hasControl = (s: string) =>
  [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
const hasSpaceOrControl = (s: string) => /\s/.test(s) || hasControl(s)

const URL_IN_TEXT = /https?:\/\/[^\s"'<>`]+/g

function isLoopbackHost(hostname: string): boolean {
  return REDIRECT_HOSTS.has(hostname) || hostname === '[::1]'
}

/**
 * The sign-in link in `rclone authorize` output: the first http(s) URL that is
 * not on the loopback address; else the first loopback one, flagged.
 *
 * TODO(S7-device): rclone's oauthutil is expected to print its OWN local link
 * (http://127.0.0.1:53682/auth?state=…) that redirects to the provider. That
 * link cannot open on the user's laptop, so the runner then follows it inside
 * the container (resolveLoopbackLink) to get the provider URL.
 */
export function extractAuthorizeUrl(text: string): { url: string; loopback: boolean } | null {
  let loopback: string | null = null
  for (const m of String(text ?? '').matchAll(URL_IN_TEXT)) {
    const candidate = m[0].replace(/[.,;:)\]]+$/, '')
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      continue
    }
    if (isLoopbackHost(parsed.hostname)) {
      loopback ??= candidate
      continue
    }
    return { url: candidate, loopback: false }
  }
  return loopback ? { url: loopback, loopback: true } : null
}

/**
 * The first `Location:` header in `wget -S` output that points to an https
 * provider page (not loopback), or null.
 */
export function parseRedirectLocation(text: string): string | null {
  for (const m of String(text ?? '').matchAll(/^\s*Location:\s*(\S+)\s*$/gim)) {
    try {
      const u = new URL(m[1])
      if (u.protocol === 'https:' && !isLoopbackHost(u.hostname)) return m[1]
    } catch {
      // relative or broken; keep looking
    }
  }
  return null
}

export type SigninRedirectCheck = { ok: true; target: string } | { ok: false; reason: string }

/**
 * The pasted redirect address. Accepted only as http://127.0.0.1:53682/… or
 * http://localhost:53682/… with a non-empty `code` (state optional), no
 * credentials, no `error`. Returns ONLY its path and query (`target`); the host
 * the admin talks to is always RCLONE_AUTH_HOST:RCLONE_AUTH_PORT inside the
 * sign-in container, so nothing else is ever fetched.
 */
export function validateSigninRedirect(raw: unknown): SigninRedirectCheck {
  const bad = (reason: string): SigninRedirectCheck => ({ ok: false, reason })
  if (typeof raw !== 'string') return bad('Paste the full address from the browser.')
  const value = raw.trim()
  if (value === '' || value.length > 4096 || hasSpaceOrControl(value)) {
    return bad('Paste the full address from the browser, on one line.')
  }
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return bad('That is not a web address. Paste the full address from the browser.')
  }
  if (u.protocol !== 'http:' || !REDIRECT_HOSTS.has(u.hostname)) {
    return bad('The address must start with http://127.0.0.1:53682/ (or http://localhost:53682/).')
  }
  if (u.port !== String(RCLONE_AUTH_PORT)) {
    return bad(`The address must use port ${RCLONE_AUTH_PORT}.`)
  }
  if (u.username || u.password) return bad('That address is not a sign-in address.')
  if (u.searchParams.get('error')) {
    return bad('The provider reported an error instead of a sign-in. Start the sign-in again.')
  }
  const code = u.searchParams.get('code')
  if (!code || code.trim() === '') {
    return bad('That address has no sign-in code. Copy the whole address after allowing access.')
  }
  const target = `${u.pathname || '/'}${u.search}`
  if (!target.startsWith('/') || hasSpaceOrControl(target)) {
    return bad('That address is not a sign-in address.')
  }
  return { ok: true, target }
}

/** `wget -qO- http://127.0.0.1:53682<target>` for docker exec (argv, never a shell). */
export function buildSigninWgetArgv(target: string): string[] {
  if (
    typeof target !== 'string' ||
    !target.startsWith('/') ||
    target.length > 4096 ||
    hasSpaceOrControl(target)
  ) {
    throw new Error('Sync Vault: invalid sign-in target')
  }
  return ['wget', '-qO-', `http://${RCLONE_AUTH_HOST}:${RCLONE_AUTH_PORT}${target}`]
}

const TOKEN_KEYS = ['access_token', 'token_type', 'refresh_token', 'expiry', 'expires_in'] as const
const TOKEN_TEXT_MAX = 16 * 1024

export type SigninTokenCheck = { ok: true; json: string } | { ok: false; reason: string }

/**
 * A token object as rclone stores it: `access_token` (required, non-empty),
 * optional `refresh_token`, `token_type`, `expiry` (strings) and `expires_in`
 * (number). Unknown keys are dropped; the result is single-line JSON.
 */
export function normalizeToken(value: unknown): SigninTokenCheck {
  const bad = (reason: string): SigninTokenCheck => ({ ok: false, reason })
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return bad('The token must be a JSON object such as {"access_token":"…",…}.')
  }
  const v = value as Record<string, unknown>
  const okText = (s: unknown, max: number) =>
    typeof s === 'string' && s.length > 0 && s.length <= max && !hasControl(s)
  if (!okText(v.access_token, 8192)) return bad('The token has no access_token.')
  const out: Record<string, unknown> = {}
  for (const k of TOKEN_KEYS) {
    if (v[k] === undefined || v[k] === null) continue
    if (k === 'expires_in') {
      if (typeof v[k] !== 'number' || !Number.isFinite(v[k])) return bad('The token is not valid.')
    } else if (!okText(v[k], 8192)) {
      return bad('The token is not valid.')
    }
    out[k] = v[k]
  }
  return { ok: true, json: JSON.stringify(out) }
}

function tokenFromCandidate(candidate: string): SigninTokenCheck | null {
  const s = candidate.trim()
  if (s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && 'access_token' in parsed) {
        return normalizeToken(parsed)
      }
    } catch {
      return null
    }
    return null
  }
  // TODO(S7-device): some rclone versions print a base64 blob between the
  // markers instead of bare JSON; accept {"access_token":…} or {"token":"<json>"} inside it.
  if (/^[A-Za-z0-9+/_-]{20,}={0,2}$/.test(s)) {
    try {
      const decoded = JSON.parse(Buffer.from(s, 'base64').toString('utf8')) as Record<
        string,
        unknown
      >
      if (decoded && typeof decoded === 'object') {
        if ('access_token' in decoded) return normalizeToken(decoded)
        if (typeof decoded.token === 'string') return tokenFromCandidate(decoded.token)
      }
    } catch {
      return null
    }
  }
  return null
}

/**
 * The token `rclone authorize` prints on success, normalised, or null. Looks
 * between `Paste the following into your remote machine --->` and
 * `<---End paste` first, then at any line that is a JSON object with access_token.
 * TODO(S7-device): confirm these markers and the bare-JSON form in rclone 1.71.
 */
export function findTokenInOutput(text: string): string | null {
  const t = String(text ?? '')
  const block = /--->\s*([\s\S]*?)\s*<---\s*End paste/i.exec(t)
  const candidates = block ? [block[1]] : []
  for (const line of t.split(/\r?\n/)) {
    if (line.trim().startsWith('{')) candidates.push(line)
  }
  for (const c of candidates) {
    const r = tokenFromCandidate(c)
    if (r?.ok) return r.json
  }
  return null
}

/**
 * What the user pasted in the token box: a JSON object (or a JSON string of
 * one), or the whole `rclone authorize` output from their own computer.
 */
export function parseTokenInput(raw: unknown): SigninTokenCheck {
  if (raw && typeof raw === 'object') return normalizeToken(raw)
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: 'Paste the token printed by rclone authorize.' }
  }
  const s = raw.trim()
  if (s.length > TOKEN_TEXT_MAX) return { ok: false, reason: 'The token is too long.' }
  try {
    return normalizeToken(JSON.parse(s))
  } catch {
    const found = findTokenInOutput(s)
    return found
      ? { ok: true, json: found }
      : { ok: false, reason: 'The token must be a JSON object such as {"access_token":"…",…}.' }
  }
}

/** The last non-empty lines of some output, scrubbed and clipped (never a token). */
export function lastSigninLines(text: string, n = 5): string[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/access_token|refresh_token/i.test(l))
    .slice(-n)
    .map((l) => clip(scrubForLog(l), DETAIL_MAX))
}

export type SigninStartOutput = { ok: true; url: string } | { ok: false; lines: string[] }

export type SigninFinishOutput =
  | { ok: true; token: string }
  | { ok: false; reason: 'no_signin' | 'timeout' | 'failed'; lines: string[] }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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
    const argv = buildPreflightArgv({
      section,
      kind: job.remote_kind,
      share: job.remote_share,
      source_path: job.source_path,
    })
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
      kind: run.job.remote_kind,
      share: run.job.remote_share,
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
   * through the same per-run config (and token write-back) as a sync. For SMB
   * the target is `<section>:<share>`, so a wrong share name fails the test
   * instead of passing against the server's share list; an SMB source without a
   * share counts as missing settings. The preflight is not reused because
   * `size` walks the whole tree.
   */
  async testRemote(remote: SyncVaultTestRemote): Promise<SyncVaultTestOutput> {
    const section = this.sectionOf(remote)
    const none = { exitCode: -1, stdout: '', stderr: '', missing: true, timedOut: false }
    if (!section) return none
    if (remote.kind === 'smb' && !remote.share) return none
    const target = sourceRemotePath({
      section,
      kind: remote.kind,
      share: remote.share,
      source_path: '',
    })
    const argv = ['lsf', '--config', RCLONE_CONFIG_PATH, target, '--max-depth', '1']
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

  // ── Sign-in (S7) ──

  /** Force-remove the remote's sign-in container. False when there was none. */
  async removeSignin(remoteId: number): Promise<boolean> {
    try {
      await this.docker.docker.getContainer(signinContainerName(remoteId)).remove({ force: true })
      return true
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return false
      throw err
    }
  }

  /**
   * Remote ids with a running sign-in container (one list call by label).
   * Containers that stopped, or are older than SIGNIN_MAX_AGE_MS, are removed
   * on the way and not returned.
   */
  async signinRemoteIds(): Promise<Set<number>> {
    const list = await this.docker.docker.listContainers({
      all: true,
      filters: { label: [`${SYNC_VAULT_LABEL}=${SIGNIN_LABEL_VALUE}`] },
    })
    const ids = new Set<number>()
    const now = Date.now()
    for (const c of list) {
      const labels = c.Labels ?? {}
      if (labels[SYNC_VAULT_LABEL] !== SIGNIN_LABEL_VALUE) continue
      const id = Number(labels[SYNC_VAULT_REMOTE_LABEL])
      const stale =
        (typeof c.State === 'string' && c.State !== 'running') ||
        (typeof c.Created === 'number' && now - c.Created * 1000 > SIGNIN_MAX_AGE_MS)
      if (stale || !Number.isSafeInteger(id) || id < 1) {
        await this.docker.docker
          .getContainer(c.Id)
          .remove({ force: true })
          .catch(() => undefined)
        continue
      }
      ids.add(id)
    }
    return ids
  }

  /**
   * Start `rclone authorize <kind>` in `justincase_syncvault_signin_<remoteId>`
   * (an older one is removed first) and wait up to 15 s for its link. A
   * loopback link (rclone's own /auth page) is followed inside the container to
   * get the provider's URL. Without a link the container is removed and the
   * last output lines (scrubbed) come back.
   */
  async startSignin(remoteId: number, kind: SigninKind): Promise<SigninStartOutput> {
    const spec = buildSigninSpec(remoteId, kind)
    await this.removeSignin(remoteId)
    await this.ensureImage()
    const container = await this.docker.docker.createContainer(spec)
    try {
      await container.start()
      const deadline = Date.now() + SIGNIN_URL_TIMEOUT_MS
      let text = ''
      let found: { url: string; loopback: boolean } | null = null
      for (;;) {
        text = await this.containerText(container)
        found = extractAuthorizeUrl(text)
        if (found || Date.now() >= deadline || !(await this.isRunning(container))) break
        await sleep(SIGNIN_POLL_MS)
      }
      if (found?.loopback) {
        const resolved = await this.resolveLoopbackLink(container, found.url)
        if (resolved) found = { url: resolved, loopback: false }
        else {
          found = null
          text += "\nCould not follow rclone's local sign-in link to the provider."
        }
      }
      if (!found) {
        await container.remove({ force: true }).catch(() => undefined)
        return { ok: false, lines: lastSigninLines(text) }
      }
      return { ok: true, url: found.url }
    } catch (err) {
      await container.remove({ force: true }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Replay the pasted redirect (only its validated path and query, `target`)
   * against rclone's listener inside the sign-in container, then read the
   * container's output until the token appears (60 s). The container is always
   * removed afterwards. 'no_signin' when no sign-in container exists.
   *
   * TODO(S7-device): confirm the rclone image has busybox `wget` (alpine base)
   * and that rclone accepts the code when the request comes from wget rather
   * than the browser (it checks `state`, which the pasted URL carries).
   */
  async finishSignin(remoteId: number, target: string): Promise<SigninFinishOutput> {
    const argv = buildSigninWgetArgv(target)
    const container = this.docker.docker.getContainer(signinContainerName(remoteId))
    try {
      try {
        await this.containerText(container)
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) {
          return { ok: false, reason: 'no_signin', lines: [] }
        }
        throw err
      }
      const wget = await this.execIn(container, argv, SIGNIN_EXEC_TIMEOUT_MS)
      const deadline = Date.now() + SIGNIN_TOKEN_TIMEOUT_MS
      let text = ''
      for (;;) {
        text = await this.containerText(container)
        const token = findTokenInOutput(text)
        if (token) return { ok: true, token }
        if (!(await this.isRunning(container))) {
          return { ok: false, reason: 'failed', lines: lastSigninLines(`${text}\n${wget}`) }
        }
        if (Date.now() >= deadline) break
        await sleep(SIGNIN_POLL_MS)
      }
      return { ok: false, reason: 'timeout', lines: lastSigninLines(`${text}\n${wget}`) }
    } finally {
      await container.remove({ force: true }).catch(() => undefined)
    }
  }

  /** Both log streams of a container as one text (rclone logs to stderr, prints the token to stdout). */
  private async containerText(container: ContainerLike): Promise<string> {
    const raw = await container.logs({ stdout: true, stderr: true })
    const { stdout, stderr } = demuxDockerLogs(
      Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    )
    return `${stderr}\n${stdout}`
  }

  /** True unless inspect says the container stopped (no inspect: assume running). */
  private async isRunning(container: ContainerLike): Promise<boolean> {
    if (typeof container.inspect !== 'function') return true
    try {
      return (await container.inspect()).State?.Running !== false
    } catch {
      return false
    }
  }

  /** `docker exec` (TTY, so one stream), output capped; resolves on end or timeout. */
  private async execIn(
    container: ContainerLike,
    cmd: string[],
    timeoutMs: number
  ): Promise<string> {
    if (typeof container.exec !== 'function') throw new Error('Sync Vault: docker exec unavailable')
    const exec = await container.exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    })
    const stream = await exec.start({ Tty: true })
    return new Promise<string>((resolve) => {
      let data = ''
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(data)
      }
      const timer = setTimeout(() => {
        stream.destroy?.()
        finish()
      }, timeoutMs)
      stream.on('data', (chunk: Buffer) => {
        if (data.length < EXEC_OUTPUT_MAX) data += chunk.toString('utf8')
      })
      stream.on('end', finish)
      stream.on('close', finish)
      stream.on('error', finish)
    })
  }

  /**
   * rclone's local link (http://127.0.0.1:53682/auth?state=…) redirects to the
   * provider. Fetch it inside the container with `wget -S -O /dev/null` (busybox:
   * -S prints the response headers) and take the Location header.
   * TODO(S7-device): confirm busybox wget's -S output carries `Location:` before
   * it follows the redirect (any error fetching the provider page is ignored).
   */
  private async resolveLoopbackLink(
    container: ContainerLike,
    link: string
  ): Promise<string | null> {
    let u: URL
    try {
      u = new URL(link)
    } catch {
      return null
    }
    if (u.protocol !== 'http:' || u.port !== String(RCLONE_AUTH_PORT)) return null
    const url = `http://${RCLONE_AUTH_HOST}:${RCLONE_AUTH_PORT}${u.pathname}${u.search}`
    const out = await this.execIn(
      container,
      ['wget', '-S', '-O', '/dev/null', url],
      SIGNIN_EXEC_TIMEOUT_MS
    ).catch(() => '')
    return parseRedirectLocation(out)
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
