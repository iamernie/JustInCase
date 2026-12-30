/**
 * Sites (JustInCase fork): the pure logic behind the Sites pages, the folder
 * picker and the per-site home tiles. No React, no window, no axios, so the
 * unit specs (tests/unit/sites_ui_*.spec.ts) load it with plain node:test.
 *
 * The input rules mirror app/utils/sites_paths.ts and app/validators/sites.ts.
 * They are copied rather than imported so the browser bundle never pulls in
 * server modules; the server checks everything again anyway.
 */
import type {
  FolderEntry,
  SiteInput,
  SiteRoot,
  SiteStatus,
  SiteView,
  SitesOverview,
  SitesServerView,
} from '../../types/sites.js'

// ── Rules (same values as the server) ────────────────────────────────────────

export const SITES_DEFAULT_PORT = 8510
export const TITLE_MAX = 80
export const SLUG_MAX = 48
export const PASSWORD_MIN = 4
export const PASSWORD_MAX = 128
/** The picker lists at most this many levels below a root. */
export const FOLDER_PICKER_MAX_DEPTH = 4
/** Per-site home tiles sit after the apps and before the system tiles (50-53). */
export const SITE_HOME_TILE_ORDER = 45
/** The settings page polls this often while the server is installing. */
export const INSTALL_POLL_MS = 3_000
/** How long the server waits for another change before answering 'busy'. */
export const BUSY_WAIT_MS = 15_000

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
export const RESERVED_SITE_SLUGS: readonly string[] = ['sites', '_restored', '.trash']
export const AUTH_USER_PATTERN = /^[A-Za-z0-9._-]{1,32}$/
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/

export const ROOT_LABELS: Readonly<Record<SiteRoot, string>> = {
  sites: 'Your sites folder',
  vault: 'Sync Vault copies',
}

/** Where each root lives on the device, for the form's "Folder" line. */
export const ROOT_DIRS: Readonly<Record<SiteRoot, string>> = {
  sites: 'storage/sites',
  vault: 'storage/vault',
}

export const PASSWORD_HELP =
  'A simple lock to keep casual visitors out. It is not strong security: on a home network without HTTPS the password can be seen by others on the network.'

export const BUSY_MESSAGE = 'Another change to Sites is still being applied. Try again in a moment.'

// ── Links ────────────────────────────────────────────────────────────────────

/**
 * The address of a site on the Sites server: `http://<host>:<port>/sites/<slug>/`.
 * `hostname` is window.location.hostname (IPv6 hosts already carry brackets).
 * Null when the server has no port (no catalog row).
 */
export function siteUrl(hostname: string, port: number | null, slug: string): string | null {
  if (port === null || !hostname) return null
  return `http://${hostname}:${port}/sites/${encodeURIComponent(slug)}/`
}

/** The address the banner shows: `http://<host>:<port>/sites/`. */
export function serverUrl(hostname: string, port: number | null): string | null {
  if (port === null || !hostname) return null
  return `http://${hostname}:${port}/sites/`
}

// ── Server state banner ──────────────────────────────────────────────────────

export type BannerTone = 'success' | 'info' | 'warning' | 'error'

export interface ServerBanner {
  tone: BannerTone
  title: string
  message: string
  /** Show the Turn on button. */
  turnOn: boolean
  /** Show a spinner and poll the overview every INSTALL_POLL_MS. */
  installing: boolean
  /** The last apply or install error, when there is one and it is not the main message. */
  detail: string | null
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function serverBanner(
  server: SitesServerView,
  siteCount: number,
  hostname: string
): ServerBanner {
  const lastError = server.last_error && server.last_error.trim() !== '' ? server.last_error : null
  switch (server.state) {
    case 'installing':
      return {
        tone: 'info',
        title: 'Turning on the Sites server',
        message: 'This can take a minute.',
        turnOn: false,
        installing: true,
        detail: null,
      }
    case 'running': {
      const url = serverUrl(hostname, server.port)
      return {
        tone: 'success',
        title: 'Sites server is on',
        message: url ? `Your sites are served at ${url}` : 'Your sites are being served.',
        turnOn: false,
        installing: false,
        detail: lastError,
      }
    }
    case 'stopped':
      return {
        tone: 'warning',
        title: 'Sites server is off',
        message:
          siteCount > 0
            ? 'The server is stopped, so your sites are not being served.'
            : 'The server is stopped.',
        turnOn: true,
        installing: false,
        detail: lastError,
      }
    case 'error':
      return {
        tone: 'error',
        title: 'Sites server has a problem',
        message: lastError ?? 'It could not be installed or started. Check Service Logs for details.',
        turnOn: true,
        installing: false,
        detail: null,
      }
    case 'not_installed':
    default:
      return {
        tone: siteCount > 0 ? 'warning' : 'info',
        title: 'Sites server is off',
        message:
          siteCount > 0
            ? `The server is not installed. Your ${plural(siteCount, 'site is', 'sites are')} kept but not served until you turn it on.`
            : 'It is installed when you add your first site.',
        turnOn: true,
        installing: false,
        detail: lastError,
      }
  }
}

/** The server is up, so site links work. */
export const serverServing = (server: SitesServerView | null | undefined) =>
  !!server && server.state === 'running'

// ── Site status in plain words ───────────────────────────────────────────────

export interface StatusWords {
  tone: 'green' | 'amber' | 'red'
  label: string
  /** The longer line for the table, when there is more to say. */
  detail: string | null
}

export function siteStatusWords(status: SiteStatus): StatusWords {
  switch (status.folder) {
    case 'missing':
      return { tone: 'red', label: 'Folder not found', detail: null }
    case 'not_a_folder':
      return { tone: 'red', label: 'Not a folder', detail: null }
    case 'link':
      return {
        tone: 'red',
        label: 'Folder is a link',
        detail: 'Links are not served. Choose the real folder instead.',
      }
    case 'unreadable':
      return {
        tone: 'red',
        label: "Can't be read",
        detail: "nginx can't read this folder (fix: make the files readable by everyone, chmod -R o+rX)",
      }
    case 'ok':
    default:
      break
  }
  if (status.unreadable_count > 0) {
    return {
      tone: 'amber',
      label: plural(status.unreadable_count, 'file not readable', 'files not readable'),
      detail: "nginx can't read some files (fix: make the files readable by everyone, chmod -R o+rX)",
    }
  }
  if (!status.has_index) {
    return { tone: 'amber', label: 'No index.html', detail: 'No index.html at the top of this folder' }
  }
  if (status.link_count > 0) {
    return {
      tone: 'amber',
      label: plural(status.link_count, 'link not served', 'links not served'),
      detail: `${plural(status.link_count, 'link', 'links')} will not be served`,
    }
  }
  return { tone: 'green', label: 'Ready', detail: null }
}

// ── The /sites page ──────────────────────────────────────────────────────────

export interface SiteCard {
  id: number
  title: string
  url: string | null
  /** The display form of the link, without the scheme. */
  linkText: string | null
  locked: boolean
}

/** One card per enabled site, in the API's order. */
export function siteCards(overview: SitesOverview, hostname: string): SiteCard[] {
  return overview.sites
    .filter((s) => s.enabled)
    .map((s) => {
      const url = siteUrl(hostname, overview.server.port, s.slug)
      return {
        id: s.id,
        title: s.title,
        url,
        linkText: url ? url.replace(/^http:\/\//, '') : null,
        locked: s.has_password,
      }
    })
}

// ── Home tiles ───────────────────────────────────────────────────────────────

/** A home tile without its icon (the hook adds the React element). */
export interface SiteHomeTile {
  label: string
  to: string
  target: '_blank'
  description: string
  installed: true
  displayOrder: number
  poweredBy: null
}

/**
 * Tiles for enabled sites with "Show on home". None while the server is not
 * installed (the links would go nowhere); a stopped server keeps its tiles.
 * A site with a password still gets one: the browser asks for the login.
 */
export function siteHomeTiles(
  overview: SitesOverview | null | undefined,
  hostname: string
): SiteHomeTile[] {
  if (!overview) return []
  const { server } = overview
  if (server.state === 'not_installed' || server.port === null) return []
  const tiles: SiteHomeTile[] = []
  for (const s of overview.sites) {
    if (!s.enabled || !s.show_on_home) continue
    const url = siteUrl(hostname, server.port, s.slug)
    if (!url) continue
    tiles.push({
      label: s.title,
      to: url,
      target: '_blank',
      description: s.has_password ? 'Your site. Asks for a user name and password.' : 'Your site',
      installed: true,
      displayOrder: SITE_HOME_TILE_ORDER,
      poweredBy: null,
    })
  }
  return tiles
}

// ── The add / edit form ──────────────────────────────────────────────────────

export interface SiteForm {
  title: string
  slug: string
  /** The owner typed in the slug field, so the title no longer fills it. */
  slugTouched: boolean
  root: SiteRoot
  folder: string
  passwordEnabled: boolean
  authUser: string
  /** The owner typed in the user name field, so the slug no longer fills it. */
  authUserTouched: boolean
  /** Write-only, never prefilled, never trimmed. Blank on edit keeps the stored one. */
  password: string
  showOnHome: boolean
  enabled: boolean
  /** Editing a site that already has a password. */
  hadPassword: boolean
}

export interface FormProblem {
  message: string
  field: string | null
}

/** Same rule as the Sync Vault folder name: lowercase, dashes, at most 48. */
export function slugFromTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '')
}

export function slugProblem(slug: string): string | null {
  if (slug.length === 0) return 'Web address name is required.'
  if (RESERVED_SITE_SLUGS.includes(slug)) return `"${slug}" is reserved; choose another web address name.`
  if (!SLUG_PATTERN.test(slug)) {
    return 'Web address name must be 1 to 48 lowercase letters, digits or dashes, starting with a letter or digit.'
  }
  return null
}

export function authUserProblem(user: string): string | null {
  return AUTH_USER_PATTERN.test(user)
    ? null
    : 'User name must be 1 to 32 letters, digits, dots, dashes or underscores.'
}

/** A new password (not blank). */
export function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters.`
  if (pw.length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters.`
  if (!PRINTABLE_ASCII.test(pw)) {
    return 'Password must use only plain keyboard characters (letters, digits, spaces and ASCII symbols).'
  }
  return null
}

/** A new form (site = null) or one prefilled from a site. Never holds a password. */
export function formFromSite(site: SiteView | null): SiteForm {
  if (!site) {
    return {
      title: '',
      slug: '',
      slugTouched: false,
      root: 'sites',
      folder: '',
      passwordEnabled: false,
      authUser: '',
      authUserTouched: false,
      password: '',
      showOnHome: true,
      enabled: true,
      hadPassword: false,
    }
  }
  return {
    title: site.title,
    slug: site.slug,
    slugTouched: true,
    root: site.root,
    folder: site.folder,
    passwordEnabled: site.has_password,
    authUser: site.auth_user ?? site.slug,
    authUserTouched: site.auth_user !== null,
    password: '',
    showOnHome: site.show_on_home,
    enabled: site.enabled,
    hadPassword: site.has_password,
  }
}

/** The title fills the slug until the owner edits the slug; the slug fills the user name the same way. */
export function withTitle(form: SiteForm, title: string): SiteForm {
  return form.slugTouched ? { ...form, title } : withSlug({ ...form, title }, slugFromTitle(title), false)
}

export function withSlug(form: SiteForm, slug: string, touched = true): SiteForm {
  return {
    ...form,
    slug,
    slugTouched: form.slugTouched || touched,
    authUser: form.authUserTouched ? form.authUser : slug,
  }
}

export function withAuthUser(form: SiteForm, authUser: string): SiteForm {
  return { ...form, authUser, authUserTouched: true }
}

/** Turning the password on fills an empty user name with the slug. */
export function withPasswordEnabled(form: SiteForm, on: boolean): SiteForm {
  return {
    ...form,
    passwordEnabled: on,
    authUser: on && form.authUser === '' ? form.slug : form.authUser,
  }
}

/** Changing the root clears the chosen folder (it belongs to the other root). */
export function withRoot(form: SiteForm, root: SiteRoot): SiteForm {
  return root === form.root ? form : { ...form, root, folder: '' }
}

/** The first problem the form has, checked in field order, or null. */
export function formProblem(form: SiteForm): FormProblem | null {
  const title = form.title.trim()
  if (title === '') return { message: 'Title is required.', field: 'title' }
  if (title.length > TITLE_MAX) {
    return { message: `Title must be at most ${TITLE_MAX} characters.`, field: 'title' }
  }
  const slugMsg = slugProblem(form.slug)
  if (slugMsg) return { message: slugMsg, field: 'slug' }
  if (form.folder === '') return { message: 'Choose a folder.', field: 'folder' }
  if (form.passwordEnabled) {
    const userMsg = authUserProblem(form.authUser)
    if (userMsg) return { message: userMsg, field: 'auth_user' }
    if (form.password !== '') {
      const pwMsg = passwordProblem(form.password)
      if (pwMsg) return { message: pwMsg, field: 'password' }
    } else if (!form.hadPassword) {
      return { message: `Enter a password (at least ${PASSWORD_MIN} characters).`, field: 'password' }
    }
  }
  return null
}

/** The request body. A blank password is left out, so an edit keeps the stored one. */
export function formPayload(form: SiteForm): SiteInput {
  const payload: SiteInput = {
    title: form.title.trim(),
    slug: form.slug,
    root: form.root,
    folder: form.folder,
    password_enabled: form.passwordEnabled,
    show_on_home: form.showOnHome,
    enabled: form.enabled,
  }
  if (form.passwordEnabled) {
    payload.auth_user = form.authUser
    if (form.password !== '') payload.password = form.password
  }
  return payload
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * The banner text and field for a failed request. The controller sends
 * `{ message, error, field? }`; vine's 400 adds `errors[]` with the field.
 * Shape-only access, so it works on an AxiosError or a plain object.
 */
export function problemFromError(err: unknown, fallback: string): FormProblem {
  const e = err as {
    message?: unknown
    response?: { status?: number; data?: Record<string, unknown> | null }
  } | null
  const data = e?.response?.data ?? null
  const code = typeof data?.error === 'string' ? data.error : null
  const errors = Array.isArray(data?.errors) ? (data!.errors as Array<Record<string, unknown>>) : []
  const first = errors[0] ?? null
  const field =
    typeof data?.field === 'string'
      ? data.field
      : typeof first?.field === 'string'
        ? first.field
        : null

  let message = typeof data?.message === 'string' && data.message !== '' ? data.message : null
  if (code === 'busy') message = message ?? BUSY_MESSAGE
  if (code === 'invalid' && !data?.field && typeof first?.message === 'string') {
    message = message ? `${message} ${first.message}` : first.message
  }
  if (!message) {
    message = e?.response ? fallback : 'Could not reach JustInCase. Check the connection and try again.'
  }
  return { message, field }
}

// ── Folder picker ────────────────────────────────────────────────────────────

export const folderDepth = (path: string) => (path === '' ? 0 : path.split('/').length)

/** A folder can be opened when it is a real folder above the depth limit. */
export function canOpenFolder(entry: FolderEntry): boolean {
  return entry.kind === 'dir' && folderDepth(entry.path) < FOLDER_PICKER_MAX_DEPTH
}

/** A folder can be chosen when it is a real folder (links are never served). */
export function canChooseFolder(entry: FolderEntry): boolean {
  return entry.kind === 'dir'
}

export interface Crumb {
  label: string
  path: string
}

/** The root, then one crumb per segment of `path`. */
export function folderCrumbs(root: SiteRoot, path: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: ROOT_LABELS[root], path: '' }]
  if (path === '') return crumbs
  const parts = path.split('/')
  parts.forEach((part, i) => crumbs.push({ label: part, path: parts.slice(0, i + 1).join('/') }))
  return crumbs
}

/** The parent of a picker path ('' for the top). */
export function parentFolder(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}
