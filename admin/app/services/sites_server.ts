/**
 * Sites (JustInCase fork): the nginx Sites server. Render, validate, promote,
 * reload, port check, install, preinstall and the boot rebuild.
 *
 * Layout under storage/sites-server (never bound into a served path):
 *   conf.d/sites.conf      0644      the live config (bound to /etc/nginx/conf.d:ro)
 *   htpasswd/<slug>        0640 0:101 (bound to /etc/nginx/htpasswd:ro)
 *   candidate/{conf.d,htpasswd}/     render target for nginx -t
 *   last-good/{conf.d,htpasswd}/     copy of live before every promote
 *   state.json             { last_applied_at, last_error }
 *
 * conf.d and htpasswd are bound as directories, so promote replaces FILES in
 * place (write <name>.tmp, rename inside the same directory) and never renames
 * a directory: a renamed host directory would leave the container on the old
 * inode.
 *
 * Apply flow (one in-process lock, shared by the API, the preinstall hook and
 * the boot rebuild): DB transaction → render from the transaction's rows →
 * write candidate → `nginx -t -q` in a throwaway container when the image is
 * local (failure rolls the transaction back: 'config_rejected') → commit →
 * copy live to last-good → promote file by file → SIGHUP when running.
 *
 * Everything is injected so the flow spec runs on fakes. This module imports
 * no Adonis service, model or logger at module scope; buildSitesServer loads
 * the real ones lazily.
 */
import { posix } from 'node:path'
import type { SiteRow, SitesServerState, SitesServerView } from '../../types/sites.js'
import { SERVICE_NAMES } from '../../constants/service_names.js'
import { NGINX_GID, SITES_SERVER_DIR_NAME, STORAGE_ROOT_ADMIN } from '../utils/sites_paths.js'
import {
  CONF_FILE_NAME,
  CONTAINER_CONF_DIR,
  CONTAINER_HTPASSWD_DIR,
  CONTAINER_ROOTS,
  NGINX_IMAGE,
  SitesRenderError,
  firstNginxError,
  renderBundle,
  type SitesBundle,
} from '../utils/sites_nginx_conf.js'

// ── Constants ─────────────────────────────────────────────────────────────────

export const SITES_DEFAULT_PORT = 8510
export const SITES_CHECK_LABEL = 'justincase.sites'
/** How long an API change waits for the lock before answering 'busy'. */
export const API_LOCK_WAIT_MS = 15_000
/** The preinstall hook and the boot rebuild wait this long. */
export const BACKGROUND_LOCK_WAIT_MS = 120_000
export const NGINX_TEST_TIMEOUT_MS = 60_000
export const PORT_CHECK_TIMEOUT_MS = 30_000
const CHECK_MEMORY_BYTES = 64 * 1024 * 1024
const PORT_CHECK_MEMORY_BYTES = 32 * 1024 * 1024
const MESSAGE_MAX = 300
const TMP_SUFFIX = '.tmp'

const clip = (s: string, max = MESSAGE_MAX) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)
const errText = (err: unknown) => clip(err instanceof Error ? err.message : String(err))
const errCode = (err: unknown) => (err as { code?: string } | null)?.code

// ── Errors ────────────────────────────────────────────────────────────────────

export type SitesErrorCode =
  | 'invalid' // 400
  | 'not_found' // 404
  | 'slug_taken' // 409
  | 'port_in_use' // 409
  | 'busy' // 409
  | 'config_rejected' // 422, message holds the first nginx -t error line
  | 'docker_failed' // 502

/** A refusal with a plain message. `field` names the input field for 'invalid' and 'slug_taken'. */
export class SitesError extends Error {
  readonly code: SitesErrorCode
  readonly field: string | null
  constructor(code: SitesErrorCode, message: string, field: string | null = null) {
    super(clip(message))
    this.name = 'SitesError'
    this.code = code
    this.field = field
  }
}

// ── The lock ──────────────────────────────────────────────────────────────────

/**
 * A FIFO mutex. run() waits up to `waitMs` for its turn, then throws
 * SitesError 'busy' (a waiter that gave up still passes its turn on).
 */
export class SitesLock {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(fn: () => Promise<T>, waitMs = Number.POSITIVE_INFINITY): Promise<T> {
    const prev = this.tail
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tail = prev.then(() => done)

    let timer: ReturnType<typeof setTimeout> | undefined
    const acquired = Number.isFinite(waitMs)
      ? await Promise.race([
          prev.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs)
            timer.unref?.()
          }),
        ])
      : await prev.then(() => true)
    clearTimeout(timer)
    if (!acquired) {
      void prev.then(release)
      throw new SitesError(
        'busy',
        'Another change to Sites is still being applied. Try again in a moment.'
      )
    }
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

/** The one lock this process uses for every apply. */
export const sitesApplyLock = new SitesLock()

// ── Injected dependencies ─────────────────────────────────────────────────────

/** The row queries the apply flow needs. Lists come back sorted by slug. */
export interface SitesDbOps {
  listSites(): Promise<SiteRow[]>
  findSite(id: number): Promise<SiteRow | null>
  findSiteBySlug(slug: string): Promise<SiteRow | null>
  insertSite(row: Omit<SiteRow, 'id'>): Promise<SiteRow>
  updateSite(id: number, patch: Partial<Omit<SiteRow, 'id'>>): Promise<void>
  deleteSite(id: number): Promise<void>
}

export interface SitesDb extends SitesDbOps {
  /** Runs `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: SitesDbOps) => Promise<T>): Promise<T>
}

export interface SitesContainerSpec {
  Image: string
  name: string
  Labels: Record<string, string>
  Cmd: string[]
  Tty: false
  HostConfig: {
    AutoRemove: false
    Binds: string[]
    Memory: number
    NetworkMode: 'none' | 'host'
    SecurityOpt: string[]
    LogConfig: { Type: 'json-file'; Config: { 'max-size': string; 'max-file': string } }
  }
}

export interface SitesContainerLike {
  start(): Promise<unknown>
  wait(): Promise<{ StatusCode?: number } | undefined>
  logs(opts: { stdout: true; stderr: true; follow?: false }): Promise<Buffer>
  stop(opts?: { t?: number }): Promise<unknown>
  remove(opts?: { force?: boolean }): Promise<unknown>
}

export interface SitesDockerodeLike {
  createContainer(spec: SitesContainerSpec): Promise<SitesContainerLike>
  getContainer(id: string): { kill(opts: { signal: string }): Promise<unknown> }
  listContainers(opts: { all: true }): Promise<Array<{ Id: string; Names: string[]; State: string }>>
  listImages(): Promise<Array<{ RepoTags?: string[] | null }>>
}

/** The DockerService methods used here (DockerService fits). */
export interface SitesDockerLike {
  docker: SitesDockerodeLike
  pullImage(imageName: string): Promise<void>
  getHostStorageRoot(): Promise<string>
  checkPortConflicts(ports: number[]): Promise<{ conflicts: { port: number; usedBy: string }[] }>
  createContainerPreflight(serviceName: string): Promise<{ success: boolean; message: string }>
  affectContainer(
    serviceName: string,
    action: 'start' | 'stop' | 'restart'
  ): Promise<{ success: boolean; message: string }>
}

/** The slice of node:fs/promises used here. */
export interface SitesServerFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, opts: { mode: number; flag?: string }): Promise<void>
  mkdir(path: string, opts: { recursive: boolean; mode: number }): Promise<unknown>
  chmod(path: string, mode: number): Promise<void>
  chown(path: string, uid: number, gid: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(path: string, opts: { recursive?: boolean; force?: boolean }): Promise<void>
  readdir(path: string): Promise<string[]>
}

/** The catalog row fields read here (the Service model fits). */
export interface SitesServiceRow {
  installed: boolean
  installation_status: 'idle' | 'installing' | 'error' | string
  container_config: string | object | null
}

export interface SitesLogger {
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
}

export interface SitesServerDeps {
  db: SitesDb
  docker: SitesDockerLike
  fs: SitesServerFs
  /** Storage root as this process sees it (normally /app/storage). */
  root: string
  now: () => Date
  logger: SitesLogger
  /** The Sites catalog row, or null before the row exists. */
  findServiceRow: () => Promise<SitesServiceRow | null>
  /** Install progress for the Supply Depot (service-installation channel). */
  broadcast?: (status: string, message: string) => void
  /** Defaults to sitesApplyLock. */
  lock?: SitesLock
}

// ── Pure helpers ──────────────────────────────────────────────────────────────

/** The host port published for 80/tcp in a catalog row's container_config, or null. */
export function portFromConfig(config: string | object | null | undefined): number | null {
  if (!config) return null
  let parsed: any
  try {
    parsed = typeof config === 'string' ? JSON.parse(config) : config
  } catch {
    return null
  }
  const binding = parsed?.HostConfig?.PortBindings?.['80/tcp']?.[0]?.HostPort
  const port = Number.parseInt(String(binding ?? ''), 10)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

/** Split a non-TTY Docker log buffer into stdout and stderr (8-byte frame headers). */
export function demuxLogs(buf: Buffer): { stdout: string; stderr: string } {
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
  return { stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }
}

/** The server state from the catalog row and the container's Docker state. */
export function serverStateFor(
  row: SitesServiceRow | null,
  containerState: string | null | 'unknown'
): SitesServerState {
  if (!row) return 'not_installed'
  if (row.installation_status === 'installing') return 'installing'
  if (!row.installed) return row.installation_status === 'error' ? 'error' : 'not_installed'
  if (containerState === 'unknown') return 'error'
  return containerState === 'running' ? 'running' : 'stopped'
}

interface SitesState {
  last_applied_at: string | null
  last_error: string | null
}

interface RunOutcome {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export type RebuildResult = 'unchanged' | 'applied' | 'restored' | 'failed'

// ── The server ────────────────────────────────────────────────────────────────

export class SitesServer {
  readonly lock: SitesLock
  private readonly dir: string

  constructor(private readonly deps: SitesServerDeps) {
    this.lock = deps.lock ?? sitesApplyLock
    this.dir = posix.join(deps.root, SITES_SERVER_DIR_NAME)
  }

  // ── Paths ──

  private path(...parts: string[]): string {
    return posix.join(this.dir, ...parts)
  }

  private get liveConf() {
    return this.path('conf.d')
  }
  private get liveHt() {
    return this.path('htpasswd')
  }

  // ── State file ──

  async readState(): Promise<SitesState> {
    try {
      const raw = JSON.parse(await this.deps.fs.readFile(this.path('state.json'), 'utf8'))
      return {
        last_applied_at: typeof raw?.last_applied_at === 'string' ? raw.last_applied_at : null,
        last_error: typeof raw?.last_error === 'string' ? raw.last_error : null,
      }
    } catch {
      return { last_applied_at: null, last_error: null }
    }
  }

  async writeState(patch: Partial<SitesState>): Promise<void> {
    try {
      const next = { ...(await this.readState()), ...patch }
      if (next.last_error) next.last_error = clip(next.last_error)
      await this.deps.fs.mkdir(this.dir, { recursive: true, mode: 0o755 })
      const tmp = this.path(`state.json${TMP_SUFFIX}`)
      await this.deps.fs.writeFile(tmp, JSON.stringify(next) + '\n', { mode: 0o600 })
      await this.deps.fs.rename(tmp, this.path('state.json'))
    } catch (err) {
      this.deps.logger.warn(`[Sites] Could not write state.json: ${errText(err)}`)
    }
  }

  // ── Directories ──

  /** storage/sites and every sites-server folder. Modes apply only when a folder is created. */
  async ensureDirs(): Promise<void> {
    const { fs, root } = this.deps
    await fs.mkdir(posix.join(root, 'sites'), { recursive: true, mode: 0o755 })
    await fs.mkdir(this.dir, { recursive: true, mode: 0o755 })
    await fs.mkdir(this.liveConf, { recursive: true, mode: 0o755 })
    await fs.mkdir(this.liveHt, { recursive: true, mode: 0o755 })
    for (const sub of ['candidate', 'last-good']) {
      await fs.mkdir(this.path(sub), { recursive: true, mode: 0o700 })
    }
  }

  // ── Render and files ──

  /** Render rows; a row that cannot be rendered becomes SitesError 'invalid'. */
  render(rows: readonly SiteRow[]): SitesBundle {
    try {
      return renderBundle(rows)
    } catch (err) {
      if (err instanceof SitesRenderError) throw new SitesError('invalid', err.message)
      throw err
    }
  }

  private async listNames(dir: string): Promise<string[]> {
    try {
      return await this.deps.fs.readdir(dir)
    } catch (err) {
      if (errCode(err) === 'ENOENT') return []
      throw err
    }
  }

  /** Write one file with its final mode (and 0:101 for htpasswd). */
  private async writeFileAs(path: string, data: string, htpasswd: boolean): Promise<void> {
    const { fs } = this.deps
    const mode = htpasswd ? 0o640 : 0o644
    await fs.writeFile(path, data, { mode, flag: 'w' })
    await fs.chmod(path, mode)
    if (htpasswd) await fs.chown(path, 0, NGINX_GID)
  }

  /** Fresh candidate/{conf.d,htpasswd} (these folders are only ever bound into the check container). */
  async writeCandidate(bundle: SitesBundle): Promise<void> {
    const { fs } = this.deps
    for (const sub of ['conf.d', 'htpasswd']) {
      await fs.rm(this.path('candidate', sub), { recursive: true, force: true })
      await fs.mkdir(this.path('candidate', sub), { recursive: true, mode: 0o755 })
    }
    await this.writeFileAs(this.path('candidate', 'conf.d', CONF_FILE_NAME), bundle.conf, false)
    for (const [slug, text] of Object.entries(bundle.htpasswd)) {
      await this.writeFileAs(this.path('candidate', 'htpasswd', slug), text, true)
    }
  }

  /**
   * Replace the files of a bound directory in place: each file goes to
   * <name>.tmp and is renamed inside the same directory; names not in `files`
   * are removed. The directory itself is never renamed or removed.
   */
  private async replaceFilesIn(
    dir: string,
    files: Record<string, string>,
    htpasswd: boolean
  ): Promise<void> {
    const { fs } = this.deps
    await fs.mkdir(dir, { recursive: true, mode: 0o755 })
    for (const [name, text] of Object.entries(files)) {
      const tmp = posix.join(dir, `${name}${TMP_SUFFIX}`)
      await this.writeFileAs(tmp, text, htpasswd)
      await fs.rename(tmp, posix.join(dir, name))
    }
    for (const name of await this.listNames(dir)) {
      if (!Object.prototype.hasOwnProperty.call(files, name)) {
        await fs.rm(posix.join(dir, name), { force: true })
      }
    }
  }

  private async readFilesIn(dir: string): Promise<Record<string, string> | null> {
    const names = await this.listNames(dir)
    const out: Record<string, string> = {}
    for (const name of names) {
      if (name.endsWith(TMP_SUFFIX)) continue
      try {
        out[name] = await this.deps.fs.readFile(posix.join(dir, name), 'utf8')
      } catch (err) {
        if (errCode(err) === 'ENOENT' || errCode(err) === 'EISDIR') continue
        throw err
      }
    }
    return out
  }

  /** Copy live into last-good (last-good is never bound, so its folders may be recreated). */
  async snapshotLastGood(): Promise<void> {
    const { fs } = this.deps
    const conf = await this.readFilesIn(this.liveConf)
    if (!conf || !conf[CONF_FILE_NAME]) return // nothing live yet: keep the previous last-good
    const ht = (await this.readFilesIn(this.liveHt)) ?? {}
    for (const [sub, files, isHt] of [
      ['conf.d', conf, false],
      ['htpasswd', ht, true],
    ] as const) {
      await fs.rm(this.path('last-good', sub), { recursive: true, force: true })
      await fs.mkdir(this.path('last-good', sub), { recursive: true, mode: 0o700 })
      for (const [name, text] of Object.entries(files)) {
        await this.writeFileAs(this.path('last-good', sub, name), text, isHt)
      }
    }
  }

  /** Put last-good back into live, file by file. False when there is no last-good config. */
  async restoreLastGood(): Promise<boolean> {
    const conf = await this.readFilesIn(this.path('last-good', 'conf.d'))
    if (!conf || !conf[CONF_FILE_NAME]) return false
    const ht = (await this.readFilesIn(this.path('last-good', 'htpasswd'))) ?? {}
    await this.replaceFilesIn(this.liveConf, conf, false)
    await this.replaceFilesIn(this.liveHt, ht, true)
    return true
  }

  /** Copy live to last-good, then replace the live files with the bundle. */
  async promote(bundle: SitesBundle): Promise<void> {
    await this.snapshotLastGood()
    await this.replaceFilesIn(this.liveConf, { [CONF_FILE_NAME]: bundle.conf }, false)
    await this.replaceFilesIn(this.liveHt, bundle.htpasswd, true)
  }

  /** True when live already holds exactly this bundle. */
  async liveMatches(bundle: SitesBundle): Promise<boolean> {
    const conf = (await this.readFilesIn(this.liveConf)) ?? {}
    const confNames = Object.keys(conf)
    if (confNames.length !== 1 || conf[CONF_FILE_NAME] !== bundle.conf) return false
    const ht = (await this.readFilesIn(this.liveHt)) ?? {}
    const want = Object.keys(bundle.htpasswd)
    if (Object.keys(ht).length !== want.length) return false
    return want.every((slug) => ht[slug] === bundle.htpasswd[slug])
  }

  // ── Docker ──

  async imageLocal(): Promise<boolean> {
    try {
      const images = await this.deps.docker.docker.listImages()
      return images.some((i) => Array.isArray(i.RepoTags) && i.RepoTags.includes(NGINX_IMAGE))
    } catch (err) {
      this.deps.logger.warn(`[Sites] Could not list images: ${errText(err)}`)
      return false
    }
  }

  async containerInfo(): Promise<{ Id: string; State: string } | null> {
    const list = await this.deps.docker.docker.listContainers({ all: true })
    return list.find((c) => c.Names.includes(`/${SERVICE_NAMES.SITES_SERVER}`)) ?? null
  }

  /** Create, start, wait (with a timeout), read output, always remove. */
  private async runContainer(spec: SitesContainerSpec, timeoutMs: number): Promise<RunOutcome> {
    let container: SitesContainerLike | null = null
    try {
      container = await this.deps.docker.docker.createContainer(spec)
      await container.start()
      const waiting = container.wait()
      let timer: ReturnType<typeof setTimeout> | undefined
      let res = await Promise.race([
        waiting,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs)
          timer.unref?.()
        }),
      ])
      clearTimeout(timer)
      let timedOut = false
      if (res === 'timeout') {
        timedOut = true
        await container.stop({ t: 2 }).catch(() => undefined)
        res = await waiting.catch(() => undefined)
      }
      const status = (res as { StatusCode?: number } | undefined)?.StatusCode
      const raw = await container.logs({ stdout: true, stderr: true })
      const { stdout, stderr } = demuxLogs(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)))
      return { exitCode: timedOut || typeof status !== 'number' ? -1 : status, stdout, stderr, timedOut }
    } finally {
      if (container) await container.remove({ force: true }).catch(() => undefined)
    }
  }

  private baseSpec(kind: string, cmd: string[]): SitesContainerSpec {
    return {
      Image: NGINX_IMAGE,
      name: `justincase_sites_${kind}_${this.deps.now().getTime()}`,
      Labels: { [SITES_CHECK_LABEL]: kind },
      Cmd: cmd,
      Tty: false,
      HostConfig: {
        AutoRemove: false, // read the output first, then remove
        Binds: [],
        Memory: CHECK_MEMORY_BYTES,
        NetworkMode: 'none',
        SecurityOpt: ['no-new-privileges'],
        LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
      },
    }
  }

  /** The `nginx -t` container: candidate config at the live paths plus the content binds, all read-only. */
  async checkSpec(): Promise<SitesContainerSpec> {
    const host = (await this.deps.docker.getHostStorageRoot()).replace(/\/+$/, '')
    const spec = this.baseSpec('check', ['nginx', '-t', '-q'])
    spec.HostConfig.Binds = [
      `${host}/${SITES_SERVER_DIR_NAME}/candidate/conf.d:${CONTAINER_CONF_DIR}:ro`,
      `${host}/${SITES_SERVER_DIR_NAME}/candidate/htpasswd:${CONTAINER_HTPASSWD_DIR}:ro`,
      `${host}/sites:${CONTAINER_ROOTS.sites}:ro`,
      `${host}/vault:${CONTAINER_ROOTS.vault}:ro`,
    ]
    return spec
  }

  /** Run `nginx -t -q` on the candidate. Docker failures become 'docker_failed'. */
  async nginxTest(): Promise<{ ok: true } | { ok: false; message: string }> {
    let out: RunOutcome
    try {
      out = await this.runContainer(await this.checkSpec(), NGINX_TEST_TIMEOUT_MS)
    } catch (err) {
      throw new SitesError('docker_failed', `Could not check the configuration: ${errText(err)}`)
    }
    if (out.timedOut) {
      throw new SitesError('docker_failed', 'Checking the configuration took too long.')
    }
    if (out.exitCode === 0) return { ok: true }
    return { ok: false, message: firstNginxError(`${out.stderr}\n${out.stdout}`) }
  }

  /** SIGHUP the running Sites container (nginx reloads, keeping the old config if the new one is bad). */
  async hupIfRunning(): Promise<boolean> {
    try {
      const info = await this.containerInfo()
      if (!info || info.State !== 'running') return false
      await this.deps.docker.docker.getContainer(info.Id).kill({ signal: 'SIGHUP' })
      return true
    } catch (err) {
      this.deps.logger.warn(`[Sites] Could not reload nginx: ${errText(err)}`)
      return false
    }
  }

  // ── Apply ──

  /**
   * The apply flow around one change. `mutate` runs inside the transaction;
   * its result is returned after the new config is live.
   */
  async apply<T>(
    mutate: (tx: SitesDbOps) => Promise<T>,
    waitMs = API_LOCK_WAIT_MS
  ): Promise<T> {
    return this.lock.run(async () => {
      await this.ensureDirs()
      const { value, bundle } = await this.deps.db.transaction(async (tx) => {
        const mutated = await mutate(tx)
        const rendered = this.render(await tx.listSites())
        await this.writeCandidate(rendered)
        if (await this.imageLocal()) {
          const check = await this.nginxTest()
          if (!check.ok) {
            await this.writeState({ last_error: check.message })
            throw new SitesError('config_rejected', check.message)
          }
        }
        return { value: mutated, bundle: rendered }
      })
      await this.promoteAndReload(bundle)
      return value
    }, waitMs)
  }

  private async promoteAndReload(bundle: SitesBundle): Promise<void> {
    try {
      await this.promote(bundle)
    } catch (err) {
      const message = `The change was saved but the live configuration could not be written: ${errText(err)}`
      await this.writeState({ last_error: message })
      this.deps.logger.error(`[Sites] ${message}`)
      throw err
    }
    await this.writeState({ last_applied_at: this.deps.now().toISOString(), last_error: null })
    await this.hupIfRunning()
  }

  /**
   * Boot: render from the DB and compare with live. When they differ, check
   * (if the image is local), promote and reload. When the check fails, put
   * last-good back into live and record the error. Never throws.
   */
  async rebuild(): Promise<RebuildResult> {
    try {
      return await this.lock.run<RebuildResult>(async () => {
        await this.ensureDirs()
        let bundle: SitesBundle
        try {
          bundle = this.render(await this.deps.db.listSites())
        } catch (err) {
          return this.restoreAfterFailure(`Stored sites could not be rendered: ${errText(err)}`)
        }
        if (await this.liveMatches(bundle)) return 'unchanged'
        await this.writeCandidate(bundle)
        if (await this.imageLocal()) {
          const check = await this.nginxTest()
          if (!check.ok) return this.restoreAfterFailure(check.message)
        }
        await this.promoteAndReload(bundle)
        this.deps.logger.info('[Sites] Configuration rebuilt from the database.')
        return 'applied'
      }, BACKGROUND_LOCK_WAIT_MS)
    } catch (err) {
      this.deps.logger.error(`[Sites] Boot rebuild failed: ${errText(err)}`)
      await this.writeState({ last_error: `Rebuild failed: ${errText(err)}` })
      return 'failed'
    }
  }

  private async restoreAfterFailure(message: string): Promise<RebuildResult> {
    await this.writeState({ last_error: message })
    const restored = await this.restoreLastGood()
    if (restored) {
      await this.hupIfRunning()
      this.deps.logger.warn(`[Sites] Configuration rejected, last good one restored: ${message}`)
      return 'restored'
    }
    this.deps.logger.error(`[Sites] Configuration rejected and no last good one to restore: ${message}`)
    return 'failed'
  }

  /**
   * The docker_service preinstall hook (wired in pass 2): folders, storage/sites
   * 0755, then the config, checked with nginx -t (the image was just pulled).
   * Throws on failure, so the install stops, like the MeshCore hook.
   */
  async preinstall(): Promise<void> {
    const say = (status: string, message: string) => this.deps.broadcast?.(status, message)
    say('preinstall', 'Preparing the Sites server configuration...')
    try {
      await this.lock.run(async () => {
        await this.ensureDirs()
        const bundle = this.render(await this.deps.db.listSites())
        await this.writeCandidate(bundle)
        if (await this.imageLocal()) {
          const check = await this.nginxTest()
          if (!check.ok) {
            await this.writeState({ last_error: check.message })
            throw new SitesError('config_rejected', check.message)
          }
        }
        await this.promoteAndReload(bundle)
      }, BACKGROUND_LOCK_WAIT_MS)
      say('preinstall', 'Sites server configuration is ready.')
    } catch (err) {
      say('preinstall-error', `Failed to prepare the Sites server: ${errText(err)}`)
      throw new Error(`Pre-install action failed: ${errText(err)}`)
    }
  }

  // ── Server state, port check, install, turn on ──

  async view(): Promise<SitesServerView> {
    const [row, state] = await Promise.all([this.deps.findServiceRow(), this.readState()])
    if (!row) return { state: 'not_installed', port: null, ...state }
    let containerState: string | null | 'unknown' = null
    if (row.installed && row.installation_status !== 'installing') {
      try {
        containerState = (await this.containerInfo())?.State ?? null
      } catch (err) {
        this.deps.logger.warn(`[Sites] Could not read the container state: ${errText(err)}`)
        containerState = 'unknown'
      }
    }
    return {
      state: serverStateFor(row, containerState),
      port: portFromConfig(row.container_config) ?? SITES_DEFAULT_PORT,
      ...state,
    }
  }

  /**
   * Refuse a port another container publishes or a host process listens on.
   * Docker only reports its own ports, and the admin is bridged, so host
   * listeners are found by a throwaway NetworkMode host container running
   * busybox netstat. Pulls the image first when needed. A failing host check
   * is logged and skipped (a late collision is still reported by DockerService).
   */
  async checkPort(port: number): Promise<void> {
    const { docker, logger } = this.deps
    const { conflicts } = await docker.checkPortConflicts([port])
    const other = conflicts.find((c) => c.usedBy !== SERVICE_NAMES.SITES_SERVER)
    if (other) {
      throw new SitesError(
        'port_in_use',
        `Port ${port} is already used by ${other.usedBy}. Change the Sites port or stop that app.`
      )
    }
    if (!(await this.imageLocal())) {
      try {
        await docker.pullImage(NGINX_IMAGE)
      } catch (err) {
        throw new SitesError('docker_failed', `Could not download ${NGINX_IMAGE}: ${errText(err)}`)
      }
    }
    const spec = this.baseSpec('portcheck', [
      'sh',
      '-c',
      `! netstat -ltn 2>/dev/null | grep -Eq "[:.]${port} "`,
    ])
    spec.HostConfig.NetworkMode = 'host'
    spec.HostConfig.Memory = PORT_CHECK_MEMORY_BYTES
    try {
      const out = await this.runContainer(spec, PORT_CHECK_TIMEOUT_MS)
      if (out.exitCode === 1) {
        throw new SitesError(
          'port_in_use',
          `Port ${port} is already in use on this machine. Stop whatever is using it, then try again.`
        )
      }
      if (out.exitCode !== 0) {
        logger.warn(`[Sites] Host port check gave exit code ${out.exitCode}; continuing.`)
      }
    } catch (err) {
      if (err instanceof SitesError) throw err
      logger.warn(`[Sites] Host port check could not run: ${errText(err)}; continuing.`)
    }
  }

  /**
   * Install the Sites server from its catalog row. Without the row (pass 2
   * adds it) this does nothing. Already installed or installing: nothing to do.
   */
  async install(): Promise<void> {
    const row = await this.deps.findServiceRow()
    if (!row || row.installed || row.installation_status === 'installing') return
    await this.checkPort(portFromConfig(row.container_config) ?? SITES_DEFAULT_PORT)
    const res = await this.deps.docker.createContainerPreflight(SERVICE_NAMES.SITES_SERVER)
    if (res.success) return
    if (/already installed/i.test(res.message)) return
    if (/in progress/i.test(res.message)) {
      throw new SitesError('busy', 'The Sites server is already being installed.')
    }
    throw new SitesError('docker_failed', res.message)
  }

  /** Install when missing, otherwise start the container. Returns the new view. */
  async turnOn(): Promise<SitesServerView> {
    const row = await this.deps.findServiceRow()
    if (!row || row.installation_status === 'installing') return this.view()
    if (!row.installed) {
      await this.install()
      return this.view()
    }
    const res = await this.deps.docker.affectContainer(SERVICE_NAMES.SITES_SERVER, 'start')
    if (!res.success) throw new SitesError('docker_failed', res.message)
    return this.view()
  }
}

// ── Lucid adapter and the real wiring (loaded lazily) ─────────────────────────

function rowFromModel(m: any): SiteRow {
  return {
    id: Number(m.id),
    title: m.title,
    slug: m.slug,
    root: m.root,
    folder: m.folder,
    auth_user: m.auth_user ?? null,
    password_hash: m.password_hash ?? null,
    show_on_home: Boolean(m.show_on_home),
    enabled: Boolean(m.enabled),
  }
}

function lucidOps(trx?: unknown): SitesDbOps {
  const opts = trx ? ({ client: trx } as any) : undefined
  const model = async () => (await import('#models/site')).default
  return {
    async listSites() {
      const Site = await model()
      return (await Site.query(opts).orderBy('slug', 'asc')).map(rowFromModel)
    },
    async findSite(id) {
      const Site = await model()
      const m = await Site.find(id, opts)
      return m ? rowFromModel(m) : null
    },
    async findSiteBySlug(slug) {
      const Site = await model()
      const m = await Site.query(opts).where('slug', slug).first()
      return m ? rowFromModel(m) : null
    },
    async insertSite(row) {
      const Site = await model()
      return rowFromModel(await Site.create(row as never, opts))
    },
    async updateSite(id, patch) {
      const Site = await model()
      const m = await Site.findOrFail(id, opts)
      await m.merge(patch as never).save()
    },
    async deleteSite(id) {
      const Site = await model()
      await Site.query(opts).where('id', id).delete()
    },
  }
}

/** SitesDb over the Site model; transactions through Lucid's db.transaction. */
export const lucidSitesDb: SitesDb = {
  ...lucidOps(),
  async transaction<T>(fn: (tx: SitesDbOps) => Promise<T>): Promise<T> {
    const db = (await import('@adonisjs/lucid/services/db')).default
    return db.transaction(async (trx) => fn(lucidOps(trx)))
  },
}

async function lucidFindServiceRow(): Promise<SitesServiceRow | null> {
  const Service = (await import('#models/service')).default
  const s = await Service.query().where('service_name', SERVICE_NAMES.SITES_SERVER).first()
  return s
    ? {
        installed: Boolean(s.installed),
        installation_status: s.installation_status,
        container_config: s.container_config,
      }
    : null
}

/** A SitesServer on the real database, Docker, fs, logger and transmit. */
export async function buildSitesServer(docker?: SitesDockerLike): Promise<SitesServer> {
  const [{ default: logger }, nodeFs, { default: transmit }, { BROADCAST_CHANNELS }] =
    await Promise.all([
      import('@adonisjs/core/services/logger'),
      import('node:fs/promises'),
      import('@adonisjs/transmit/services/main'),
      import('../../constants/broadcast.js'),
    ])
  let dockerService = docker
  if (!dockerService) {
    const { DockerService } = await import('#services/docker_service')
    dockerService = new DockerService() as unknown as SitesDockerLike
  }
  return new SitesServer({
    db: lucidSitesDb,
    docker: dockerService,
    fs: nodeFs as unknown as SitesServerFs,
    root: STORAGE_ROOT_ADMIN,
    now: () => new Date(),
    logger: logger as unknown as SitesLogger,
    findServiceRow: lucidFindServiceRow,
    broadcast: (status, message) => {
      transmit.broadcast(BROADCAST_CHANNELS.SERVICE_INSTALLATION, {
        service_name: SERVICE_NAMES.SITES_SERVER,
        timestamp: new Date().toISOString(),
        status,
        message,
      })
      logger.info(`[Sites] [${SERVICE_NAMES.SITES_SERVER}] ${status}: ${message}`)
    },
  })
}

/**
 * The docker_service.ts preinstall hook (pass 2 adds the call after the
 * MeshCore block): `await runSitesServerPreinstall(this)`.
 */
export async function runSitesServerPreinstall(docker: unknown): Promise<void> {
  const server = await buildSitesServer(docker as SitesDockerLike)
  await server.preinstall()
}
