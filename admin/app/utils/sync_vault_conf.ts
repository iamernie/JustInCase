/**
 * Sync Vault (JustInCase fork): rclone.conf text helpers and the log scrubber.
 *
 * rclone.conf is INI-like: `[name]` section headers and `key = value` lines.
 * These functions work on the text only (the runner does the file IO and the
 * atomic write). replaceToken keeps every other byte of the file as it was,
 * line endings included.
 */

function isHeader(line: string): boolean {
  return /^\s*\[[^\]]*\]\s*$/.test(line)
}

function isHeaderFor(line: string, section: string): boolean {
  return line.trim() === `[${section}]`
}

/** Split into lines that keep their own line ending (`\n` or `\r\n`). */
function splitKeepingEndings(text: string): Array<{ content: string; ending: string }> {
  const parts = text.split(/(?<=\n)/)
  return parts
    .filter((p) => p !== '')
    .map((p) => {
      const content = p.replace(/\r?\n$/, '')
      return { content, ending: p.slice(content.length) }
    })
}

/**
 * The block for `[section]`: its header and every line up to the next header,
 * with trailing blank lines dropped and a final newline. Null when the section
 * is not there. With duplicate headers, the first one wins.
 */
export function extractSection(text: string, section: string): string | null {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => isHeaderFor(l, section))
  if (start === -1) return null
  let end = start + 1
  while (end < lines.length && !isHeader(lines[end])) end++
  const block = lines.slice(start, end)
  while (block.length > 1 && block[block.length - 1].trim() === '') block.pop()
  return `${block.join('\n')}\n`
}

const KEY_LINE = (key: string) => new RegExp(`^(\\s*${key}\\s*=\\s*)(.*)$`, 'i')

/** The value of `key` inside `[section]`, or null when the section or key is missing. */
export function readSectionValue(text: string, section: string, key: string): string | null {
  const block = extractSection(text, section)
  if (block === null) return null
  const re = KEY_LINE(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  for (const line of block.split('\n').slice(1)) {
    const m = re.exec(line)
    if (m) return m[2].trim()
  }
  return null
}

/**
 * Replace the value of the `token = ...` line in `[section]` with `tokenJson`.
 * Every other byte stays the same, including the spacing before the value and
 * the line endings. Returns null when the section has no token line. Throws
 * when `tokenJson` is not single-line JSON (it would corrupt the file).
 */
export function replaceToken(text: string, section: string, tokenJson: string): string | null {
  if (typeof tokenJson !== 'string' || tokenJson === '' || /[\r\n]/.test(tokenJson)) {
    throw new Error('Sync Vault: token must be single-line JSON')
  }
  try {
    JSON.parse(tokenJson)
  } catch {
    throw new Error('Sync Vault: token must be single-line JSON')
  }

  const re = KEY_LINE('token')
  let inSection = false
  let replaced = false
  const out = splitKeepingEndings(text).map(({ content, ending }) => {
    if (isHeader(content)) {
      inSection = isHeaderFor(content, section)
      return content + ending
    }
    if (inSection && !replaced) {
      const m = re.exec(content)
      if (m) {
        replaced = true
        return m[1] + tokenJson + ending
      }
    }
    return content + ending
  })
  return replaced ? out.join('') : null
}

// ── Log scrubbing ─────────────────────────────────────────────────────────────

const MASK = '***'
/** Keys whose values never appear in logs or API responses. */
const SECRET_KEYS = 'client_secret|password|pass|secret|access_token|refresh_token|token'

// key = value / key=value. The value is a {...} JSON blob, a quoted string, or one word.
const KEY_VALUE = new RegExp(
  `(^|[^A-Za-z0-9_-])(${SECRET_KEYS})([ \\t]*=[ \\t]*)(\\{.*\\}|"[^"\\n]*"|'[^'\\n]*'|\\S+)`,
  'gi'
)
// "key": "value" or "key": {...} inside JSON.
const JSON_PAIR = new RegExp(
  `("(?:${SECRET_KEYS})"\\s*:\\s*)("(?:[^"\\\\\\n]|\\\\.)*"|\\{[^}\\n]*\\})`,
  'gi'
)
// --pass x, --pass=x, and backend-prefixed forms such as --webdav-pass or --drive-client-secret.
const FLAG = /(--(?:[a-z0-9]+-)*(?:client-secret|password|pass|secret|token))(=|[ \t]+)(\S+)/gi
// Credentials inside a URL: scheme://user:password@host.
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi

/**
 * Remove secret values from log text: `pass`, `password`, `secret`,
 * `client_secret` and `token` (plus `access_token` and `refresh_token`) as
 * key=value pairs or JSON members, `--pass`/`--token` style arguments, and
 * passwords inside URLs. Keys match case-insensitively; the key stays, the
 * value becomes `***`.
 */
export function scrubForLog(line: string): string {
  if (typeof line !== 'string' || line === '') return ''
  return line
    .replace(KEY_VALUE, (_m, pre, key, sep) => `${pre}${key}${sep}${MASK}`)
    .replace(JSON_PAIR, (_m, pre) => `${pre}"${MASK}"`)
    .replace(FLAG, (_m, flag, sep) => `${flag}${sep}${MASK}`)
    .replace(URL_CREDENTIALS, (_m, pre, _pw, at) => `${pre}${MASK}${at}`)
}
