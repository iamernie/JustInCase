/**
 * Fallback Hotspot (JustInCase fork): request validation for the settings API,
 * plus the full-config check the service runs again before anything is stored.
 *
 * The rules mirror validate_config() in install/fallback-hotspot/jic-fallback-hotspot.py
 * (the host agent re-checks every value itself), and are a little stricter where
 * that is cheap: quotes, backticks and backslashes are refused in the password too,
 * and the hotspot address must be RFC 1918.
 *
 * vine handles types, enums and ranges; validateFallbackHotspotConfig() covers what
 * vine cannot express (SSID byte length, band/channel pairs, IPv4 checks, probe URLs),
 * the same split as updateSettingSchema + validateSettingValue in validators/settings.ts.
 * Error messages name the field, never the value (the value may be the password).
 */
import vine from '@vinejs/vine'
import type { FallbackHotspotConfig, FallbackHotspotProbe } from '../../types/fallback-hotspot.js'

export const FALLBACK_HOTSPOT_MODES = ['off', 'auto', 'always'] as const
export const FALLBACK_HOTSPOT_BANDS = ['bg', 'a'] as const
export const FALLBACK_HOTSPOT_COMMANDS = ['start', 'stop', 'check'] as const
export const FALLBACK_HOTSPOT_PROBE_TYPES = ['icmp', 'http', 'dns'] as const

/** Channels the agent accepts per band (non-DFS only on 5 GHz). */
export const FALLBACK_HOTSPOT_BAND_CHANNELS: Record<'bg' | 'a', number[]> = {
  bg: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  a: [36, 40, 44, 48],
}

/** Integer ranges, identical to INT_RANGES in the agent. */
export const FALLBACK_HOTSPOT_INT_RANGES = {
  probe_interval_s: [5, 600],
  fail_threshold: [1, 20],
  recover_threshold: [1, 60],
  min_hotspot_s: [0, 86400],
  manual_override_s: [60, 86400],
} as const

export const FALLBACK_HOTSPOT_MAX_PROBES = 6

/**
 * SSID: printable (no Unicode control/format/separator characters other than the
 * plain space), no quotes, backticks or backslashes, no leading '-', no leading or
 * trailing space. Same character rule as the agent's str.isprintable() check.
 * The 32-byte limit is checked separately (UTF-8 bytes, not characters).
 */
const SSID_CHAR = String.raw`[^\p{C}\p{Z}"'\x60\\]`
export const SSID_RE = new RegExp(`^(?!-)${SSID_CHAR}(?:(?:${SSID_CHAR}| )*${SSID_CHAR})?$`, 'u')

/** WPA2 passphrase: 8-63 printable ASCII, minus " ' ` and \. */
const PSK_CHARS = String.raw`[\x20\x21\x23-\x26\x28-\x5B\x5D-\x5F\x61-\x7E]`
export const PSK_RE = new RegExp(`^${PSK_CHARS}{8,63}$`)
/** Same, but the empty string is allowed (it means "keep the stored password"). */
const PSK_OR_EMPTY_RE = new RegExp(`^(?:${PSK_CHARS}{8,63})?$`)

const ETH_RE = /^(eth|en)[a-z0-9]{1,13}$/
const WLAN_RE = /^wl[a-z0-9]{1,13}$/
const HOST_LABEL_RE = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/
const HTTP_URL_RE = /^http:\/\/([A-Za-z0-9.-]{1,253})(:[0-9]{1,5})?(\/[A-Za-z0-9._~/%?=&+-]*)?$/
const HOTSPOT_IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/24$/

const probeSchema = vine.object({
  type: vine.enum(FALLBACK_HOTSPOT_PROBE_TYPES),
  target: vine.string().trim().minLength(1).maxLength(253),
})

/** PUT /api/system/fallback-hotspot/settings */
export const updateFallbackHotspotSettingsValidator = vine.compile(
  vine.object({
    mode: vine.enum(FALLBACK_HOTSPOT_MODES),
    ssid: vine.string().trim().minLength(1).maxLength(32).regex(SSID_RE).optional(),
    // Not trimmed: spaces are legal in a WPA2 passphrase. Empty or null keeps the stored one.
    psk: vine.string().regex(PSK_OR_EMPTY_RE).nullable().optional(),
    band: vine.enum(FALLBACK_HOTSPOT_BANDS).optional(),
    channel: vine
      .number()
      .withoutDecimals()
      .in([...FALLBACK_HOTSPOT_BAND_CHANNELS.bg, ...FALLBACK_HOTSPOT_BAND_CHANNELS.a])
      .optional(),
    hotspot_ip: vine.string().trim().regex(HOTSPOT_IP_RE).optional(),
    probe_interval_s: vine.number().withoutDecimals().range([5, 600]).optional(),
    fail_threshold: vine.number().withoutDecimals().range([1, 20]).optional(),
    recover_threshold: vine.number().withoutDecimals().range([1, 60]).optional(),
    min_hotspot_s: vine.number().withoutDecimals().range([0, 86400]).optional(),
    manual_override_s: vine.number().withoutDecimals().range([60, 86400]).optional(),
    suppress_if_wifi_has_internet: vine.boolean().optional(),
    eth_interface: vine.string().trim().regex(ETH_RE).optional(),
    wlan_interface: vine.string().trim().regex(WLAN_RE).optional(),
    probes: vine.array(probeSchema).minLength(1).maxLength(FALLBACK_HOTSPOT_MAX_PROBES).optional(),
  })
)

/** GET /api/system/fallback-hotspot/settings?reveal=1 */
export const fallbackHotspotSettingsQueryValidator = vine.compile(
  vine.object({
    reveal: vine.boolean().optional(),
  })
)

// --------------------------------------------------------------------------- pure checks

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v)
}

function parseIPv4(text: string): number[] | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith('0'))) return null
    const n = Number(p)
    if (n > 255) return null
    octets.push(n)
  }
  return octets
}

export function isValidSsid(ssid: unknown): ssid is string {
  return (
    typeof ssid === 'string' &&
    Buffer.byteLength(ssid, 'utf8') >= 1 &&
    Buffer.byteLength(ssid, 'utf8') <= 32 &&
    SSID_RE.test(ssid)
  )
}

export function isValidPsk(psk: unknown): psk is string {
  return typeof psk === 'string' && PSK_RE.test(psk)
}

/** A private (RFC 1918) /24 address that is neither the network nor the broadcast address. */
export function isValidHotspotIp(text: unknown): text is string {
  if (typeof text !== 'string' || !text.endsWith('/24')) return false
  const o = parseIPv4(text.slice(0, -3))
  if (!o) return false
  const rfc1918 = o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)
  return rfc1918 && o[3] !== 0 && o[3] !== 255
}

/** An IPv4 literal that is not loopback, multicast, unspecified, link-local or reserved (agent rule). */
export function isPublicIPv4(text: string): boolean {
  const o = parseIPv4(text)
  if (!o) return false
  if (o[0] === 0 || o[0] === 127) return false // unspecified / this-network, loopback
  if (o[0] >= 224) return false // multicast 224/4, reserved 240/4, broadcast
  if (o[0] === 169 && o[1] === 254) return false // link-local
  return true
}

export function isValidHostname(name: string): boolean {
  if (name.length < 1 || name.length > 253) return false
  const labels = name.replace(/\.$/, '').split('.')
  return labels.length >= 2 && labels.every((l) => HOST_LABEL_RE.test(l))
}

export function isValidProbe(p: unknown): p is FallbackHotspotProbe {
  if (!p || typeof p !== 'object') return false
  const { type, target } = p as Record<string, unknown>
  if (typeof target !== 'string') return false
  if (type === 'icmp') return isPublicIPv4(target)
  if (type === 'dns') return isValidHostname(target)
  if (type === 'http') {
    if (target.length > 200) return false
    const m = HTTP_URL_RE.exec(target)
    if (!m) return false
    if (!isValidHostname(m[1]) && !isPublicIPv4(m[1])) return false
    if (m[2] === undefined) return true
    const port = Number(m[2].slice(1))
    return port >= 1 && port <= 65535
  }
  return false
}

/**
 * Checks a complete config (the merge of the stored settings and a PUT body).
 * Returns an error message naming the field, or null when the config is valid.
 * Runs in the service on every save, whoever the caller is.
 */
export function validateFallbackHotspotConfig(cfg: FallbackHotspotConfig): string | null {
  if (!(FALLBACK_HOTSPOT_MODES as readonly unknown[]).includes(cfg.mode)) {
    return 'mode must be off, auto or always.'
  }
  if (!isValidSsid(cfg.ssid)) {
    return 'Network name (SSID) must be 1-32 bytes of printable characters, with no quotes, backticks or backslashes, no leading "-" and no leading or trailing space.'
  }
  if (cfg.psk !== '' && !isValidPsk(cfg.psk)) {
    return 'Password must be 8-63 printable ASCII characters, with no quotes, backticks or backslashes.'
  }
  if (cfg.mode !== 'off' && cfg.psk === '') {
    return 'Set a password (8-63 characters) before turning the hotspot on.'
  }
  if (!(FALLBACK_HOTSPOT_BANDS as readonly unknown[]).includes(cfg.band)) {
    return 'band must be bg (2.4 GHz) or a (5 GHz).'
  }
  if (!isInt(cfg.channel) || !FALLBACK_HOTSPOT_BAND_CHANNELS[cfg.band].includes(cfg.channel)) {
    return cfg.band === 'bg'
      ? 'channel must be 1-11 for 2.4 GHz.'
      : 'channel must be 36, 40, 44 or 48 for 5 GHz.'
  }
  if (!isValidHotspotIp(cfg.hotspot_ip)) {
    return 'Hotspot address must be a private /24 address such as 10.42.0.1/24 (not the network or broadcast address).'
  }
  for (const [key, [lo, hi]] of Object.entries(FALLBACK_HOTSPOT_INT_RANGES)) {
    const v = cfg[key as keyof typeof FALLBACK_HOTSPOT_INT_RANGES]
    if (!isInt(v) || v < lo || v > hi) return `${key} must be a whole number from ${lo} to ${hi}.`
  }
  if (typeof cfg.suppress_if_wifi_has_internet !== 'boolean') {
    return 'suppress_if_wifi_has_internet must be true or false.'
  }
  if (typeof cfg.eth_interface !== 'string' || !ETH_RE.test(cfg.eth_interface)) {
    return 'eth_interface must look like eth0 or enp1s0.'
  }
  if (typeof cfg.wlan_interface !== 'string' || !WLAN_RE.test(cfg.wlan_interface)) {
    return 'wlan_interface must look like wlan0.'
  }
  if (cfg.eth_interface === cfg.wlan_interface) {
    return 'eth_interface and wlan_interface must differ.'
  }
  if (cfg.ssid === cfg.eth_interface || cfg.ssid === cfg.wlan_interface) {
    return 'Network name (SSID) must not equal an interface name.'
  }
  if (
    !Array.isArray(cfg.probes) ||
    cfg.probes.length < 1 ||
    cfg.probes.length > FALLBACK_HOTSPOT_MAX_PROBES
  ) {
    return `probes must list 1 to ${FALLBACK_HOTSPOT_MAX_PROBES} checks.`
  }
  for (const [i, p] of cfg.probes.entries()) {
    if (!isValidProbe(p)) {
      return `probes[${i}] is invalid: icmp needs a public IPv4 address, dns a hostname, http a plain http:// URL of at most 200 characters.`
    }
  }
  return null
}
