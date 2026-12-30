import { posix } from 'node:path'
import type { FolderEntry, SiteFolderState, SiteRoot, SiteStatus } from '../../types/sites.js'
import {
  RESERVED_SLUGS,
  isPathUnder,
  validateSlug,
  validateSourcePath,
} from './sync_vault_paths.js'

/**
 * Sites (JustInCase fork): names, folder rules, the folder picker listing and
 * the per-site folder status.
 *
 * The validators are pure and return a plain-word message or null (the
 * sync_vault_paths.ts convention). The listing and status functions take an
 * injected fs (node:fs/promises fits) and do no other IO, so the spec runs them
 * against a temp dir.
 *
 * Every list and every save passes the same guard: validateSourcePath, the
 * segment pattern, an lstat walk that refuses any link (what nginx's
 * `disable_symlinks on` enforces), and realpath containment under the root.
 */

/** The storage root inside the admin container. */
export const STORAGE_ROOT_ADMIN = '/app/storage'
export const SITE_ROOTS: readonly SiteRoot[] = ['sites', 'vault']
/** Folder names under storage/ for each root. */
export const ROOT_DIR_NAMES: Readonly<Record<SiteRoot, string>> = { sites: 'sites', vault: 'vault' }
/** Config, htpasswd and state for the nginx server. Never bound into a served path. */
export const SITES_SERVER_DIR_NAME = 'sites-server'

/** One folder name. Excludes `"`, `\`, `$`, `;`, `{`, `}`, control characters, and a leading dot. */
export const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/
/** Basic-auth user name: no `:` (the htpasswd separator). */
export const AUTH_USER_PATTERN = /^[A-Za-z0-9._-]{1,32}$/
/** Slugs no site can use. `sites` keeps /sites/sites/ from confusing anyone. */
export const SITE_RESERVED_SLUGS: readonly string[] = ['sites', ...RESERVED_SLUGS]

export const TITLE_MAX = 80
export const FOLDER_MAX = 1024
export const PASSWORD_MIN = 4
export const PASSWORD_MAX = 128

/** The picker lists folders down to this many levels below a root. */
export const FOLDER_LIST_MAX_DEPTH = 4
export const FOLDER_LIST_MAX_ENTRIES = 500
/** The status scan stops after this many entries or levels. */
export const SCAN_MAX_ENTRIES = 2000
export const SCAN_MAX_DEPTH = 6

/** The nginx user and group in the official Alpine image. */
export const NGINX_UID = 101
export const NGINX_GID = 101

const hasControl = (s: string) =>
  [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)

// ── Validators ────────────────────────────────────────────────────────────────

export function isSiteRoot(root: unknown): root is SiteRoot {
  return typeof root === 'string' && (SITE_ROOTS as readonly string[]).includes(root)
}

export function validateSiteTitle(title: unknown): string | null {
  if (typeof title !== 'string' || title.trim().length === 0) return 'Title is required.'
  if (title.trim().length > TITLE_MAX) return `Title must be at most ${TITLE_MAX} characters.`
  if (hasControl(title)) return 'Title must not contain control characters.'
  return null
}

/** A sync vault slug (`^[a-z0-9][a-z0-9-]{0,47}$`), and not `sites`. */
export function validateSiteSlug(slug: unknown): string | null {
  if (typeof slug === 'string' && SITE_RESERVED_SLUGS.includes(slug)) {
    return `"${slug}" is reserved; choose another web address name.`
  }
  const msg = validateSlug(slug)
  if (msg === null) return null
  if (typeof slug !== 'string' || slug.length === 0) return 'Web address name is required.'
  return 'Web address name must be 1 to 48 lowercase letters, digits or dashes, starting with a letter or digit.'
}

/** Folder names checked one by one; returns the first problem. */
function validateSegments(p: string, label: string): string | null {
  for (const segment of p.split('/')) {
    if (!SEGMENT_PATTERN.test(segment)) {
      return `${label}: "${segment.slice(0, 40)}" is not allowed. Folder names must start with a letter or digit and use only letters, digits, spaces, dots, dashes and underscores (at most 100 characters).`
    }
  }
  return null
}

function validateRelativeUnderRoot(root: SiteRoot, p: string, label: string): string | null {
  const base = validateSourcePath(p)
  if (base !== null) return base.replace(/^Source folder/, label)
  if (p === '') return null
  const seg = validateSegments(p, label)
  if (seg !== null) return seg
  if (root === 'vault' && RESERVED_SLUGS.includes(p.split('/')[0])) {
    return `${label}: "${p.split('/')[0]}" is a Sync Vault system folder and cannot be served.`
  }
  return null
}

/**
 * A site's folder, relative to its root. Never empty: serving all of the vault
 * would expose .trash and _restored.
 */
export function validateSiteFolder(root: unknown, folder: unknown): string | null {
  if (!isSiteRoot(root)) return 'Choose where the folder is: your sites folder or Sync Vault copies.'
  if (typeof folder !== 'string' || folder === '') return 'Choose a folder.'
  if (folder.length > FOLDER_MAX) return 'Folder is too long.'
  return validateRelativeUnderRoot(root, folder, 'Folder')
}

/** A folder picker path: empty for the top of the root, at most FOLDER_LIST_MAX_DEPTH - 1 levels deep. */
export function validateFolderListPath(root: unknown, p: unknown): string | null {
  if (!isSiteRoot(root)) return 'Choose your sites folder or Sync Vault copies.'
  if (p === null || p === undefined || p === '') return null
  if (typeof p !== 'string') return 'Path must be text.'
  const msg = validateRelativeUnderRoot(root, p, 'Path')
  if (msg !== null) return msg
  if (p.split('/').length >= FOLDER_LIST_MAX_DEPTH) {
    return `Folders deeper than ${FOLDER_LIST_MAX_DEPTH} levels cannot be chosen.`
  }
  return null
}

/** The basic-auth user name rule. */
export function validateAuthUser(user: unknown): string | null {
  if (typeof user !== 'string' || !AUTH_USER_PATTERN.test(user)) {
    return 'User name must be 1 to 32 letters, digits, dots, dashes or underscores.'
  }
  return null
}

/**
 * A new password: 4 to 128 printable ASCII characters. Non-ASCII is refused
 * because browsers encode Basic credentials inconsistently.
 */
export function validateSitePassword(pw: unknown): string | null {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN) {
    return `Password must be at least ${PASSWORD_MIN} characters.`
  }
  if (pw.length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters.`
  if (!/^[\x20-\x7e]+$/.test(pw)) {
    return 'Password must use only plain keyboard characters (letters, digits, spaces and ASCII symbols).'
  }
  return null
}

// ── Paths ─────────────────────────────────────────────────────────────────────

/** The absolute folder of a root, as this process sees it. */
export function rootDir(storageRoot: string, root: SiteRoot): string {
  return posix.join(storageRoot, ROOT_DIR_NAMES[root])
}

/** The absolute folder of a site. Call only with a validated folder. */
export function siteDir(storageRoot: string, root: SiteRoot, folder: string): string {
  return posix.join(rootDir(storageRoot, root), folder)
}

// ── Readability (the admin runs as root, nginx workers as 101:101) ───────────

export interface ModeLike {
  mode: number
  uid: number
  gid: number
}

/**
 * Whether nginx's workers can read this entry. A folder needs r and x, a file
 * needs r, for others, or for the owner when it is uid 101, or for the group
 * when it is gid 101.
 */
export function isReadableByNginx(st: ModeLike, kind: 'dir' | 'file'): boolean {
  const need = kind === 'dir' ? 0o5 : 0o4
  const mode = st.mode & 0o777
  if ((mode & need) === need) return true
  if (st.uid === NGINX_UID && ((mode >> 6) & need) === need) return true
  if (st.gid === NGINX_GID && ((mode >> 3) & need) === need) return true
  return false
}

// ── fs-backed checks ──────────────────────────────────────────────────────────

export interface SitesStatLike extends ModeLike {
  mtime: Date
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface SitesDirentLike {
  name: string
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

/** The slice of node:fs/promises the checks use. */
export interface SitesPathsFs {
  lstat(path: string): Promise<SitesStatLike>
  realpath(path: string): Promise<string>
  readdir(path: string, opts: { withFileTypes: true }): Promise<SitesDirentLike[]>
}

const errCode = (err: unknown) => (err as { code?: string } | null)?.code

export interface ResolvedFolder {
  state: SiteFolderState
  /** The absolute folder (set even when the state is not ok). */
  abs: string
}

/**
 * Walk from the root down to `rel` with lstat: a missing part gives 'missing',
 * a link 'link', a file 'not_a_folder', and a folder nginx cannot enter
 * 'unreadable'. Then the realpath must stay under the root's realpath. `rel`
 * must already be validated; an empty `rel` checks the root itself.
 */
export async function resolveFolder(
  fs: SitesPathsFs,
  storageRoot: string,
  root: SiteRoot,
  rel: string
): Promise<ResolvedFolder> {
  const base = rootDir(storageRoot, root)
  const abs = rel === '' ? base : posix.join(base, rel)
  const parts = rel === '' ? [] : rel.split('/')
  let unreadable = false
  let current = base
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) current = posix.join(current, parts[i])
    let st: SitesStatLike
    try {
      st = await fs.lstat(current)
    } catch (err) {
      if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return { state: 'missing', abs }
      throw err
    }
    // The root itself may be a link on some installs; containment below still holds.
    if (st.isSymbolicLink() && i >= 0) return { state: 'link', abs }
    if (!st.isSymbolicLink() && !st.isDirectory()) return { state: 'not_a_folder', abs }
    if (!st.isSymbolicLink() && !isReadableByNginx(st, 'dir')) unreadable = true
  }
  const [realBase, realAbs] = await Promise.all([fs.realpath(base), fs.realpath(abs)])
  if (!isPathUnder(realBase, realAbs)) return { state: 'link', abs }
  return { state: unreadable ? 'unreadable' : 'ok', abs }
}

async function hasIndex(fs: SitesPathsFs, dir: string): Promise<boolean> {
  try {
    const st = await fs.lstat(posix.join(dir, 'index.html'))
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * The picker listing: child folders and links of `rel`, one level, sorted,
 * at most FOLDER_LIST_MAX_ENTRIES. Dot entries, files and names the segment
 * rule refuses are left out; at the vault top so are .trash and _restored.
 * A missing root lists as empty. Throws a plain Error with a user message when
 * `rel` is not a folder that can be listed.
 */
export async function listFolder(
  fs: SitesPathsFs,
  storageRoot: string,
  root: SiteRoot,
  rel: string
): Promise<FolderEntry[]> {
  const msg = validateFolderListPath(root, rel)
  if (msg !== null) throw new FolderListError(msg)
  const resolved = await resolveFolder(fs, storageRoot, root, rel)
  if (resolved.state === 'missing' && rel === '') return []
  if (resolved.state === 'missing') throw new FolderListError('This folder no longer exists.')
  if (resolved.state === 'link') throw new FolderListError('Links cannot be opened.')
  if (resolved.state === 'not_a_folder') throw new FolderListError('This is not a folder.')

  const dirents = await fs.readdir(resolved.abs, { withFileTypes: true })
  const atVaultTop = root === 'vault' && rel === ''
  const out: FolderEntry[] = []
  const names = dirents
    .filter((d) => !d.name.startsWith('.'))
    .filter((d) => !(atVaultTop && RESERVED_SLUGS.includes(d.name)))
    .filter((d) => SEGMENT_PATTERN.test(d.name))
    .filter((d) => d.isDirectory() || d.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .slice(0, FOLDER_LIST_MAX_ENTRIES)
  for (const d of names) {
    const path = rel === '' ? d.name : `${rel}/${d.name}`
    const abs = posix.join(resolved.abs, d.name)
    if (d.isSymbolicLink()) {
      out.push({ name: d.name, path, kind: 'link', has_index: false, nginx_readable: false })
      continue
    }
    let readable = false
    try {
      readable = isReadableByNginx(await fs.lstat(abs), 'dir')
    } catch {
      continue // vanished between readdir and lstat
    }
    out.push({ name: d.name, path, kind: 'dir', has_index: await hasIndex(fs, abs), nginx_readable: readable })
  }
  return out
}

export class FolderListError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FolderListError'
  }
}

/**
 * A site's folder status: the folder state, index.html at the top, and a
 * sampled scan (SCAN_MAX_ENTRIES entries, SCAN_MAX_DEPTH levels) counting
 * entries nginx cannot read and links it will not serve, plus the newest mtime.
 * Dot entries are skipped (nginx answers 404 for them anyway).
 */
export async function siteFolderStatus(
  fs: SitesPathsFs,
  storageRoot: string,
  root: SiteRoot,
  folder: string
): Promise<SiteStatus> {
  const empty: SiteStatus = {
    folder: 'missing',
    has_index: false,
    unreadable_count: 0,
    link_count: 0,
    last_change: null,
  }
  if (validateSiteFolder(root, folder) !== null) return empty
  let resolved: ResolvedFolder
  try {
    resolved = await resolveFolder(fs, storageRoot, root, folder)
  } catch {
    return { ...empty, folder: 'unreadable' }
  }
  if (resolved.state === 'missing' || resolved.state === 'link' || resolved.state === 'not_a_folder') {
    return { ...empty, folder: resolved.state }
  }

  let newest = 0
  let unreadable = 0
  let links = 0
  let seen = 0
  try {
    newest = (await fs.lstat(resolved.abs)).mtime.getTime()
  } catch {
    // keep 0
  }
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolved.abs, depth: 0 }]
  scan: while (queue.length) {
    const { dir, depth } = queue.shift()!
    let dirents: SitesDirentLike[]
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue
      if (++seen > SCAN_MAX_ENTRIES) break scan
      const abs = posix.join(dir, d.name)
      let st: SitesStatLike
      try {
        st = await fs.lstat(abs)
      } catch {
        continue
      }
      if (st.mtime.getTime() > newest) newest = st.mtime.getTime()
      if (st.isSymbolicLink()) {
        links++
        continue
      }
      if (st.isDirectory()) {
        if (!isReadableByNginx(st, 'dir')) {
          unreadable++
          continue
        }
        if (depth + 1 < SCAN_MAX_DEPTH) queue.push({ dir: abs, depth: depth + 1 })
      } else if (st.isFile() && !isReadableByNginx(st, 'file')) {
        unreadable++
      }
    }
  }

  return {
    folder: resolved.state,
    has_index: await hasIndex(fs, resolved.abs),
    unreadable_count: unreadable,
    link_count: links,
    last_change: newest > 0 ? new Date(newest).toISOString() : null,
  }
}
