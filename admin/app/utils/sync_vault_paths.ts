import { posix } from 'node:path'

/**
 * Sync Vault (JustInCase fork): names, paths and run stamps.
 *
 * Pure functions only (no fs). Paths inside the rclone container are POSIX, so
 * everything here uses `path.posix`. The validators return a plain-word error
 * message, or null when the value is fine (the same convention as
 * validateFallbackHotspotConfig).
 */

/** The vault root inside the admin container. */
export const VAULT_ROOT_ADMIN = '/app/storage/vault'
/** The vault root inside the rclone container (the whole storage/vault is bound here). */
export const VAULT_MOUNT = '/vault'
/** Per-run backup folders: /vault/.trash/<slug>/<stamp>. */
export const TRASH_DIR_NAME = '.trash'
/** Restored files: /vault/_restored/<slug>/<stamp>/<path>. */
export const RESTORED_DIR_NAME = '_restored'
/** Folder names under the vault root that a job can never use. */
export const RESERVED_SLUGS: readonly string[] = [RESTORED_DIR_NAME, TRASH_DIR_NAME]

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
/** Longest relative path accepted for a source or restore path. */
export const MAX_RELATIVE_PATH_LENGTH = 1024

/** Validate a job's folder name: `^[a-z0-9][a-z0-9-]{0,47}$`, not a reserved name. */
export function validateSlug(slug: unknown): string | null {
  if (typeof slug !== 'string' || slug.length === 0) return 'Folder name is required.'
  if (RESERVED_SLUGS.includes(slug)) return `"${slug}" is reserved; choose another folder name.`
  if (!SLUG_PATTERN.test(slug)) {
    return 'Folder name must be 1 to 48 lowercase letters, digits or dashes, starting with a letter or digit.'
  }
  return null
}

function validateRelative(p: string, label: string): string | null {
  if (p.length > MAX_RELATIVE_PATH_LENGTH) return `${label} is too long.`
  if (p.includes('\\')) return `${label} must not contain backslashes.`
  // Control characters (incl. newline and NUL) never belong in a path we pass on.
  if ([...p].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))
    return `${label} must not contain control characters.`
  if (p.startsWith('/')) return `${label} must be relative (no leading slash).`
  for (const segment of p.split('/')) {
    if (segment === '') return `${label} must not contain empty parts (// or a trailing slash).`
    if (segment === '..' || segment === '.') return `${label} must not contain "." or ".." parts.`
  }
  return null
}

/**
 * Validate a job's source folder, relative to the source's root. An empty
 * string means the source's top folder. Rejects absolute paths, `..` and `.`
 * parts, empty parts, backslashes and control characters.
 */
export function validateSourcePath(p: unknown): string | null {
  if (typeof p !== 'string') return 'Source folder must be text.'
  if (p === '') return null
  return validateRelative(p, 'Source folder')
}

/** Validate a file path inside one trash folder. Same rules as a source path, but never empty. */
export function validateRestorePath(p: unknown): string | null {
  if (typeof p !== 'string' || p === '') return 'Choose a file to restore.'
  return validateRelative(p, 'Path')
}

/**
 * True when `candidate` is `root` itself or inside it, after both are resolved
 * and normalized. Pass the realpath of each to catch symlink escapes; this
 * function does no IO itself. `/a/bc` is not inside `/a/b`.
 */
export function isPathUnder(root: string, candidate: string): boolean {
  const r = posix.resolve('/', root)
  const c = posix.resolve('/', candidate)
  if (c === r) return true
  return c.startsWith(r === '/' ? '/' : `${r}/`)
}

/**
 * Join a relative path under `root` and return the absolute result, or null when
 * the path is invalid (see validateRestorePath) or would land outside `root`.
 */
export function resolveUnder(root: string, relative: string): string | null {
  if (validateRestorePath(relative) !== null) return null
  const resolved = posix.resolve('/', root, relative)
  return isPathUnder(root, resolved) ? resolved : null
}

// ── Run stamps ────────────────────────────────────────────────────────────────

const STAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})$/

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/**
 * Format a run's start time as its trash folder name, `YYYY-MM-DDTHHMM`, in the
 * device's local time. Throws on an invalid Date.
 */
export function formatStamp(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError('formatStamp needs a valid Date')
  }
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}${pad(date.getMinutes())}`
  )
}

/**
 * Parse a trash folder name back into a local-time Date, or null when it is not
 * exactly a stamp formatStamp could have produced (out-of-range fields, Feb 30,
 * or a wall-clock time skipped by a DST change all give null).
 */
export function parseStamp(s: unknown): Date | null {
  if (typeof s !== 'string') return null
  const m = STAMP_PATTERN.exec(s)
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  const date = new Date(y, mo - 1, d, h, mi, 0, 0)
  // The Date constructor rolls invalid fields over (Feb 30 -> Mar 2); reject those.
  if (formatStamp(date) !== s) return null
  return date
}

/** True when `s` parses as a stamp. */
export function isStamp(s: unknown): boolean {
  return parseStamp(s) !== null
}
