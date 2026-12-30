/**
 * Sites (JustInCase fork): the service layer. Site CRUD, the overview the
 * pages poll, the folder picker listing and "Turn on".
 *
 * Every change goes through SitesServer.apply (one lock, one transaction, the
 * nginx check, promote, reload). Input rules are re-checked here
 * (resolveSiteInput), whoever the caller is. No result holds a password or a
 * hash: views carry `has_password` only.
 *
 * Dependencies are injected so plain node:test specs can use fakes; the real
 * wiring (sitesContext) loads Lucid, Docker and the logger lazily.
 */
import type {
  FolderEntry,
  SiteInput,
  SiteRoot,
  SiteRow,
  SiteView,
  SitesOverview,
  SitesServerView,
} from '../../types/sites.js'
import { apr1 } from '../utils/sites_apr1.js'
import {
  FolderListError,
  STORAGE_ROOT_ADMIN,
  isSiteRoot,
  listFolder,
  siteFolderStatus,
  validateAuthUser,
  validateFolderListPath,
  validateSiteFolder,
  validateSitePassword,
  validateSiteSlug,
  validateSiteTitle,
  type SitesPathsFs,
} from '../utils/sites_paths.js'
import { SitesError, type SitesDbOps, type SitesServer } from './sites_server.js'

export { SitesError, type SitesErrorCode } from './sites_server.js'

// ── Pure input resolution ─────────────────────────────────────────────────────

const invalid = (message: string, field: string) => new SitesError('invalid', message, field)
const blank = (v: unknown) => v === null || v === undefined || v === ''

/**
 * The row a create (existing = null) or edit would store, or SitesError
 * 'invalid' with the field. Omitted fields keep their value. With a password:
 * the user name defaults to the stored one, then to the slug; a blank password
 * keeps the stored hash and is required only when there is none.
 */
export function resolveSiteInput(
  existing: Omit<SiteRow, 'id'> | null,
  input: SiteInput,
  hash: (password: string) => string = (pw) => apr1(pw)
): Omit<SiteRow, 'id'> {
  const title = input.title !== undefined ? input.title : existing?.title
  const titleMsg = validateSiteTitle(title)
  if (titleMsg) throw invalid(titleMsg, 'title')

  const slug = input.slug !== undefined ? input.slug : existing?.slug
  const slugMsg = validateSiteSlug(slug)
  if (slugMsg) throw invalid(slugMsg, 'slug')

  const root = input.root !== undefined ? input.root : existing?.root
  if (!isSiteRoot(root)) {
    throw invalid('Choose your sites folder or Sync Vault copies.', 'root')
  }
  const folder = input.folder !== undefined ? input.folder : existing?.folder
  const folderMsg = validateSiteFolder(root, folder)
  if (folderMsg) throw invalid(folderMsg, 'folder')

  const passwordOn =
    input.password_enabled !== undefined
      ? input.password_enabled === true
      : existing
        ? existing.auth_user !== null
        : false

  let authUser: string | null = null
  let passwordHash: string | null = null
  if (passwordOn) {
    authUser = !blank(input.auth_user)
      ? (input.auth_user as string)
      : (existing?.auth_user ?? (slug as string))
    const userMsg = validateAuthUser(authUser)
    if (userMsg) throw invalid(userMsg, 'auth_user')
    if (!blank(input.password)) {
      const pwMsg = validateSitePassword(input.password)
      if (pwMsg) throw invalid(pwMsg, 'password')
      passwordHash = hash(input.password as string)
    } else if (existing?.password_hash) {
      passwordHash = existing.password_hash
    } else {
      throw invalid('Enter a password (at least 4 characters).', 'password')
    }
  }

  return {
    title: (title as string).trim(),
    slug: slug as string,
    root,
    folder: folder as string,
    auth_user: authUser,
    password_hash: passwordHash,
    show_on_home:
      input.show_on_home !== undefined ? input.show_on_home : (existing?.show_on_home ?? true),
    enabled: input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true),
  }
}

const isDuplicate = (err: unknown) => {
  const code = (err as { code?: string } | null)?.code
  return code === 'ER_DUP_ENTRY' || code === 'SQLITE_CONSTRAINT' || code === '23505'
}

// ── Service ───────────────────────────────────────────────────────────────────

export interface SitesServiceLogger {
  warn(msg: string): void
}

export interface SitesServiceDeps {
  server: Pick<SitesServer, 'apply' | 'view' | 'install' | 'turnOn' | 'writeState'>
  /** Reads outside the apply flow. */
  db: Pick<SitesDbOps, 'listSites' | 'findSite'>
  /** node:fs/promises in the app; a temp dir or fake in specs. */
  fs: SitesPathsFs
  /** Storage root as this process sees it. Defaults to /app/storage. */
  root?: string
  logger: SitesServiceLogger
  hash?: (password: string) => string
}

export class SitesService {
  private readonly root: string

  constructor(private readonly deps: SitesServiceDeps) {
    this.root = deps.root ?? STORAGE_ROOT_ADMIN
  }

  async view(row: SiteRow): Promise<SiteView> {
    let status: SiteView['status']
    try {
      status = await siteFolderStatus(this.deps.fs, this.root, row.root, row.folder)
    } catch {
      status = {
        folder: 'unreadable',
        has_index: false,
        unreadable_count: 0,
        link_count: 0,
        last_change: null,
      }
    }
    return {
      id: row.id,
      title: row.title,
      slug: row.slug,
      root: row.root,
      folder: row.folder,
      has_password: row.password_hash !== null,
      auth_user: row.auth_user,
      show_on_home: row.show_on_home,
      enabled: row.enabled,
      path: `/sites/${row.slug}/`,
      status,
    }
  }

  async overview(): Promise<SitesOverview> {
    const [server, rows] = await Promise.all([this.deps.server.view(), this.deps.db.listSites()])
    return { server, sites: await Promise.all(rows.map((r) => this.view(r))) }
  }

  /** Add a site, then start the server install when it is not installed (errors go to last_error). */
  async createSite(input: SiteInput): Promise<SiteView> {
    const row = await this.deps.server.apply(async (tx) => {
      const values = resolveSiteInput(null, input, this.deps.hash)
      if (await tx.findSiteBySlug(values.slug)) throw this.slugTaken(values.slug)
      try {
        return await tx.insertSite(values)
      } catch (err) {
        if (isDuplicate(err)) throw this.slugTaken(values.slug)
        throw err
      }
    })
    await this.installIfNeeded()
    return this.view(row)
  }

  async updateSite(id: number, input: SiteInput): Promise<SiteView> {
    const row = await this.deps.server.apply(async (tx) => {
      const existing = await tx.findSite(id)
      if (!existing) throw new SitesError('not_found', 'This site no longer exists.')
      const values = resolveSiteInput(existing, input, this.deps.hash)
      if (values.slug !== existing.slug) {
        const other = await tx.findSiteBySlug(values.slug)
        if (other && other.id !== id) throw this.slugTaken(values.slug)
      }
      try {
        await tx.updateSite(id, values)
      } catch (err) {
        if (isDuplicate(err)) throw this.slugTaken(values.slug)
        throw err
      }
      return { ...values, id }
    })
    return this.view(row)
  }

  /** Remove the row. No file is touched. */
  async deleteSite(id: number): Promise<{ id: number }> {
    await this.deps.server.apply(async (tx) => {
      if (!(await tx.findSite(id))) throw new SitesError('not_found', 'This site no longer exists.')
      await tx.deleteSite(id)
    })
    return { id }
  }

  async listFolders(root: SiteRoot, path: string | null | undefined): Promise<FolderEntry[]> {
    const rel = path ?? ''
    const msg = validateFolderListPath(root, rel)
    if (msg) throw invalid(msg, 'path')
    try {
      return await listFolder(this.deps.fs, this.root, root, rel)
    } catch (err) {
      if (err instanceof FolderListError) throw invalid(err.message, 'path')
      throw err
    }
  }

  async turnOn(): Promise<SitesServerView> {
    return this.deps.server.turnOn()
  }

  private slugTaken(slug: string) {
    return new SitesError('slug_taken', `Another site already uses /sites/${slug}/.`, 'slug')
  }

  private async installIfNeeded(): Promise<void> {
    try {
      await this.deps.server.install()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.logger.warn(`[Sites] Could not start the Sites server install: ${message}`)
      await this.deps.server.writeState({ last_error: message })
    }
  }
}

// ── Real wiring ───────────────────────────────────────────────────────────────

interface SitesContext {
  server: SitesServer
  service: SitesService
}

let context: Promise<SitesContext> | null = null

/** One server and service per process (the apply lock is module-wide anyway). */
export function sitesContext(): Promise<SitesContext> {
  if (!context) {
    context = buildContext()
    context.catch(() => {
      context = null
    })
  }
  return context
}

async function buildContext(): Promise<SitesContext> {
  const [{ buildSitesServer, lucidSitesDb }, nodeFs, { default: logger }] = await Promise.all([
    import('./sites_server.js'),
    import('node:fs/promises'),
    import('@adonisjs/core/services/logger'),
  ])
  const server = await buildSitesServer()
  const service = new SitesService({
    server,
    db: lucidSitesDb,
    fs: nodeFs as unknown as SitesPathsFs,
    logger: logger as unknown as SitesServiceLogger,
  })
  return { server, service }
}
