import { createHash, randomInt, timingSafeEqual } from 'node:crypto'

/**
 * Sites (JustInCase fork): Apache `$apr1$` MD5-crypt for nginx auth_basic files.
 *
 * nginx checks `$apr1$` itself (ngx_crypt.c), not through libc crypt(), so the
 * Alpine image's musl does not matter. This is the htpasswd default and matches
 * `openssl passwd -apr1 -salt <salt> <password>`. It is a deterrent, not strong
 * security: 1000 MD5 rounds.
 */

export const APR1_MAGIC = '$apr1$'
/** The crypt base64 alphabet, also used for salts. */
export const APR1_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
export const APR1_SALT_LENGTH = 8
/** A complete hash as apr1() writes it. */
export const APR1_HASH_PATTERN = /^\$apr1\$[./0-9A-Za-z]{1,8}\$[./0-9A-Za-z]{22}$/

const md5 = (...parts: Buffer[]) => {
  const h = createHash('md5')
  for (const p of parts) h.update(p)
  return h.digest()
}

/** 8 random characters from APR1_ALPHABET. */
export function randomApr1Salt(): string {
  let out = ''
  for (let i = 0; i < APR1_SALT_LENGTH; i++) out += APR1_ALPHABET[randomInt(APR1_ALPHABET.length)]
  return out
}

function to64(value: number, count: number): string {
  let out = ''
  let v = value
  for (let i = 0; i < count; i++) {
    out += APR1_ALPHABET[v & 0x3f]
    v >>>= 6
  }
  return out
}

/**
 * Hash `password` (UTF-8 bytes) with `salt` (1 to 8 characters of the
 * alphabet; random when omitted). Throws on a salt outside the alphabet.
 */
export function apr1(password: string, salt?: string): string {
  const saltText = salt ?? randomApr1Salt()
  if (
    saltText.length === 0 ||
    saltText.length > APR1_SALT_LENGTH ||
    [...saltText].some((ch) => !APR1_ALPHABET.includes(ch))
  ) {
    throw new RangeError('apr1 salt must be 1 to 8 characters from ./0-9A-Za-z')
  }
  const pw = Buffer.from(password, 'utf8')
  const s = Buffer.from(saltText, 'latin1')
  const magic = Buffer.from(APR1_MAGIC, 'latin1')

  const alt = md5(pw, s, pw)
  const parts: Buffer[] = [pw, magic, s]
  for (let i = pw.length; i > 0; i -= 16) parts.push(alt.subarray(0, Math.min(16, i)))
  for (let i = pw.length; i > 0; i >>= 1) {
    parts.push(i & 1 ? Buffer.from([0]) : pw.subarray(0, 1))
  }
  let final = md5(...parts)

  for (let i = 0; i < 1000; i++) {
    const round: Buffer[] = [i & 1 ? pw : final]
    if (i % 3) round.push(s)
    if (i % 7) round.push(pw)
    round.push(i & 1 ? final : pw)
    final = md5(...round)
  }

  const f = final
  const encoded =
    to64((f[0] << 16) | (f[6] << 8) | f[12], 4) +
    to64((f[1] << 16) | (f[7] << 8) | f[13], 4) +
    to64((f[2] << 16) | (f[8] << 8) | f[14], 4) +
    to64((f[3] << 16) | (f[9] << 8) | f[15], 4) +
    to64((f[4] << 16) | (f[10] << 8) | f[5], 4) +
    to64(f[11], 2)
  return `${APR1_MAGIC}${saltText}$${encoded}`
}

/** True when `hash` is a `$apr1$` hash of `password`. Constant-time compare. */
export function verifyApr1(password: string, hash: string): boolean {
  if (typeof hash !== 'string' || !APR1_HASH_PATTERN.test(hash)) return false
  const salt = hash.slice(APR1_MAGIC.length, hash.indexOf('$', APR1_MAGIC.length))
  const again = Buffer.from(apr1(password, salt), 'latin1')
  const given = Buffer.from(hash, 'latin1')
  return again.length === given.length && timingSafeEqual(again, given)
}
