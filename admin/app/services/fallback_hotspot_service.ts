/**
 * Fallback Hotspot (JustInCase fork), server side.
 *
 * Settings live in the KVStore (`fallbackHotspot.*`) and are written through, as one
 * complete object, to config.json in a directory shared with the host agent
 * (install/fallback-hotspot/jic-fallback-hotspot.py). Manual commands go to
 * request.json; the agent reports back in status.json. See
 * install/fallback-hotspot/README.md for the file protocol.
 *
 * Every write to the shared directory is atomic (a fresh `<name>.tmp`, then rename),
 * so the agent never reads a half-written file. The PSK is never logged and never
 * leaves this service unless a caller explicitly asks for it (`reveal`).
 *
 * The Adonis logger and the KVStore model are loaded lazily, the same way
 * SystemController lazily imports #models/service. The logger service throws at
 * import time outside a booted app, and loading it lazily keeps this module usable
 * from plain node:test unit specs, which inject their own store and logger.
 */
import { randomInt } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import type { KVStoreKey } from '../../types/kv_store.js'
import type {
  FallbackHotspotAgentStatus,
  FallbackHotspotCommand,
  FallbackHotspotConfig,
  FallbackHotspotMode,
  FallbackHotspotProbe,
  FallbackHotspotRequestResult,
  FallbackHotspotSaveResult,
  FallbackHotspotSettings,
  FallbackHotspotSettingsInput,
  FallbackHotspotState,
  FallbackHotspotStatus,
} from '../../types/fallback-hotspot.js'
import {
  FALLBACK_HOTSPOT_BANDS,
  FALLBACK_HOTSPOT_COMMANDS,
  FALLBACK_HOTSPOT_MODES,
  isValidPsk,
  validateFallbackHotspotConfig,
} from '../validators/fallbackHotspot.js'

export const DEFAULT_SHARED_DIR = '/app/net-shared'
/** The agent's connection name. Constant: the app never lets anyone change it. */
const HOTSPOT_CONNECTION = 'justincase-hotspot'
/** The agent refuses channel files over 16 KiB; so do we. */
const MAX_FILE_BYTES = 16 * 1024
/** An unhandled request younger than this blocks a new one. */
const PENDING_REQUEST_MS = 30 * 1000
/** Agent text fields are cut to this length before they reach the UI. */
const MAX_TEXT = 300

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
const PASSWORD_LENGTH = 16

export const DEFAULT_PROBES: FallbackHotspotProbe[] = [
  { type: 'icmp', target: '1.1.1.1' },
  { type: 'icmp', target: '8.8.8.8' },
  { type: 'http', target: 'http://connectivity-check.ubuntu.com/' },
  { type: 'http', target: 'http://www.gstatic.com/generate_204' },
  { type: 'dns', target: 'example.com' },
]

/**
 * Defaults. `psk` starts empty: the agent stays inactive until a password is set.
 *
 * The PSK is stored as is in the KVStore. That is acceptable here: it is the password
 * of a local WiFi network the Pi itself broadcasts, the same trust level as the app's
 * other local settings (the Homebox API pepper is stored the same way), the agent
 * needs it in clear anyway, and the app has no login yet, so encrypting it at rest
 * would not keep it from anyone who can reach the settings page.
 */
export const DEFAULT_CONFIG: FallbackHotspotConfig = {
  mode: 'off',
  ssid: 'JustInCase',
  psk: '',
  channel: 6,
  band: 'bg',
  hotspot_ip: '10.42.0.1/24',
  probe_interval_s: 30,
  fail_threshold: 2,
  recover_threshold: 4,
  min_hotspot_s: 300,
  manual_override_s: 3600,
  suppress_if_wifi_has_internet: true,
  eth_interface: 'eth0',
  wlan_interface: 'wlan0',
  probes: DEFAULT_PROBES,
}

/** KV key per config field. */
const KV_KEYS = {
  mode: 'fallbackHotspot.mode',
  ssid: 'fallbackHotspot.ssid',
  psk: 'fallbackHotspot.psk',
  channel: 'fallbackHotspot.channel',
  band: 'fallbackHotspot.band',
  hotspot_ip: 'fallbackHotspot.hotspotIp',
  probe_interval_s: 'fallbackHotspot.probeIntervalS',
  fail_threshold: 'fallbackHotspot.failThreshold',
  recover_threshold: 'fallbackHotspot.recoverThreshold',
  min_hotspot_s: 'fallbackHotspot.minHotspotS',
  manual_override_s: 'fallbackHotspot.manualOverrideS',
  suppress_if_wifi_has_internet: 'fallbackHotspot.suppressIfWifiHasInternet',
  eth_interface: 'fallbackHotspot.ethInterface',
  wlan_interface: 'fallbackHotspot.wlanInterface',
  probes: 'fallbackHotspot.probes',
} as const satisfies Record<keyof FallbackHotspotConfig, KVStoreKey>

const KV_LAST_REQUEST_ID = 'fallbackHotspot.lastRequestId' satisfies KVStoreKey
const KV_LAST_REQUEST_AT = 'fallbackHotspot.lastRequestAt' satisfies KVStoreKey

export type FallbackHotspotKvKey =
  | (typeof KV_KEYS)[keyof typeof KV_KEYS]
  | typeof KV_LAST_REQUEST_ID
  | typeof KV_LAST_REQUEST_AT

/** The slice of the KVStore this service uses. Booleans may come back as booleans or strings. */
export interface FallbackHotspotStore {
  get(key: FallbackHotspotKvKey): Promise<string | boolean | null>
  set(key: FallbackHotspotKvKey, value: string | boolean): Promise<void>
}

export interface FallbackHotspotLogger {
  info(msg: string): void
  warn(msg: string): void
  error(obj: unknown, msg?: string): void
}

export interface FallbackHotspotDeps {
  sharedDir?: string
  store?: FallbackHotspotStore
  logger?: FallbackHotspotLogger
  now?: () => Date
}

const kvStore: FallbackHotspotStore = {
  async get(key) {
    const { default: KVStore } = await import('#models/kv_store')
    return KVStore.getValue(key)
  },
  async set(key, value) {
    const { default: KVStore } = await import('#models/kv_store')
    await KVStore.setValue(key, value as never)
  },
}

let appLogger: FallbackHotspotLogger | null = null
async function resolveAppLogger(): Promise<FallbackHotspotLogger> {
  if (!appLogger) {
    appLogger = (await import('@adonisjs/core/services/logger')).default as unknown as FallbackHotspotLogger
  }
  return appLogger
}

// --------------------------------------------------------------------------- pure helpers

/** '•' repeated min(length, 12). */
export function maskPsk(psk: string): string {
  return '•'.repeat(Math.min(psk.length, 12))
}

/** Agent is present when its heartbeat is within 3 x probe_interval_s + 60 s. A future heartbeat (clock jump) counts as present. */
export function isHeartbeatFresh(heartbeat: string | null | undefined, probeIntervalS: number, now: Date): boolean {
  const age = heartbeatAgeSeconds(heartbeat, now)
  if (age === null) return false
  return age <= 3 * probeIntervalS + 60
}

export function heartbeatAgeSeconds(heartbeat: string | null | undefined, now: Date): number | null {
  if (typeof heartbeat !== 'string' || !heartbeat) return null
  const t = Date.parse(heartbeat)
  if (Number.isNaN(t)) return null
  return Math.round((now.getTime() - t) / 1000)
}

function text(v: unknown, max = MAX_TEXT): string | null {
  return typeof v === 'string' ? v.slice(0, max) : null
}

function nonNegInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

const AGENT_STATES: readonly FallbackHotspotState[] = ['off', 'starting', 'up', 'stopping', 'error', 'suppressed']

/** Whitelists and type-checks status.json. Unknown keys (and anything named psk) are dropped. */
export function sanitizeAgentStatus(raw: unknown): FallbackHotspotAgentStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Record<string, unknown>
  const ov = s.override as Record<string, unknown> | null | undefined
  return {
    agent_version:
      typeof s.agent_version === 'number' ? s.agent_version : text(s.agent_version, 32),
    heartbeat: text(s.heartbeat, 40),
    eth_internet: typeof s.eth_internet === 'boolean' ? s.eth_internet : null,
    last_check: text(s.last_check, 40),
    consecutive_fail: nonNegInt(s.consecutive_fail) ?? 0,
    consecutive_good: nonNegInt(s.consecutive_good) ?? 0,
    hotspot: AGENT_STATES.includes(s.hotspot as FallbackHotspotState)
      ? (s.hotspot as FallbackHotspotState)
      : null,
    since: text(s.since, 40),
    clients: nonNegInt(s.clients),
    suppressed: s.suppressed === true,
    agent_mode: (FALLBACK_HOTSPOT_MODES as readonly unknown[]).includes(s.mode)
      ? (s.mode as FallbackHotspotMode)
      : null,
    ssid: text(s.ssid, 64),
    message: text(s.message),
    handled_id: nonNegInt(s.handled_id),
    override:
      ov && typeof ov === 'object' && (ov.kind === 'start' || ov.kind === 'stop') && typeof ov.until === 'string'
        ? { kind: ov.kind, until: ov.until.slice(0, 40) }
        : null,
  }
}

/** 16 characters from an alphabet without quotes, backslashes or look-alikes (0/O, 1/l/I). */
export function generatePassword(): string {
  let out = ''
  for (let i = 0; i < PASSWORD_LENGTH; i++) {
    out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]
  }
  return out
}

// --------------------------------------------------------------------------- service

export class FallbackHotspotService {
  /** Serializes request() across instances (the controller gets a fresh service per request). */
  private static requestQueue: Promise<unknown> = Promise.resolve()

  private readonly sharedDir: string
  private readonly store: FallbackHotspotStore
  private readonly injectedLogger?: FallbackHotspotLogger
  private readonly now: () => Date

  constructor(deps: FallbackHotspotDeps = {}) {
    this.sharedDir = deps.sharedDir ?? process.env.HOTSPOT_SHARED_DIR ?? DEFAULT_SHARED_DIR
    this.store = deps.store ?? kvStore
    this.injectedLogger = deps.logger
    this.now = deps.now ?? (() => new Date())
  }

  generatePassword(): string {
    return generatePassword()
  }

  // ------------------------------------------------------------------------- settings

  /** Settings for the UI. The PSK value is included only when `reveal` is true. */
  async getSettings(options: { reveal?: boolean } = {}): Promise<FallbackHotspotSettings> {
    return this.toSettings(await this.loadConfig(), options.reveal === true)
  }

  /**
   * Validates the merge of the stored settings and `input`, stores it, then writes the
   * full config.json for the agent. A missing or read-only shared directory does not
   * fail the save: the settings are kept and apply once the agent is installed.
   */
  async saveSettings(input: FallbackHotspotSettingsInput): Promise<FallbackHotspotSaveResult> {
    if (!input || typeof input !== 'object') {
      return { saved: false, message: 'Settings must be an object.' }
    }
    const current = await this.loadConfig()
    const next: FallbackHotspotConfig = { ...current }
    const fields = Object.keys(DEFAULT_CONFIG) as (keyof FallbackHotspotConfig)[]
    for (const key of fields) {
      if (key === 'psk') continue
      const value = (input as unknown as Record<string, unknown>)[key]
      if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value
    }
    if (typeof next.ssid === 'string') next.ssid = next.ssid.trim()
    if (Array.isArray(next.probes)) {
      next.probes = next.probes.map((p) =>
        p && typeof p === 'object' ? { type: p.type, target: typeof p.target === 'string' ? p.target.trim() : p.target } : p
      )
    }
    // An omitted, null or empty psk keeps the stored password.
    if (input.psk !== undefined && input.psk !== null && input.psk !== '') {
      next.psk = input.psk
    }

    const error = validateFallbackHotspotConfig(next)
    if (error) return { saved: false, message: error }

    await this.persistConfig(next)

    const log = await this.logger()
    log.info(
      `[FallbackHotspotService] Settings saved (mode=${next.mode}, ssid=${next.ssid}, band=${next.band}, ` +
        `channel=${next.channel}, psk=${next.psk ? '<set>' : '<unset>'})`
    )

    let agentReachable = true
    try {
      await this.writeShared('config.json', next)
    } catch (err) {
      agentReachable = false
      log.warn(
        `[FallbackHotspotService] Could not write config.json to ${this.sharedDir}: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`
      )
    }

    const status = await this.readAgentStatus()
    const agentPresent = !!status && isHeartbeatFresh(status.heartbeat, next.probe_interval_s, this.now())
    if (agentReachable && agentPresent) {
      // The agent reloads config.json every loop anyway; a check makes it happen now.
      await this.request('check')
    }

    let message: string
    if (!agentReachable) {
      message = 'Hotspot settings saved. They apply when the hotspot helper is installed and running.'
    } else if (!agentPresent) {
      message = 'Hotspot settings saved. The hotspot helper is not running; they apply when it starts.'
    } else {
      message = 'Hotspot settings saved.'
    }
    return {
      saved: true,
      agent_reachable: agentReachable,
      agent_present: agentPresent,
      message,
      settings: this.toSettings(next, false),
    }
  }

  // ------------------------------------------------------------------------- status

  async getStatus(): Promise<FallbackHotspotStatus> {
    const [config, status, lastId] = await Promise.all([
      this.loadConfig(),
      this.readAgentStatus(),
      this.lastRequestId(),
    ])
    const now = this.now()
    if (!status) {
      return {
        agent_present: false,
        heartbeat_age_s: null,
        ethernet_online: false,
        hotspot_up: false,
        mode: config.mode,
        pending_request: false,
      }
    }
    const present = isHeartbeatFresh(status.heartbeat, config.probe_interval_s, now)
    return {
      ...status,
      agent_present: present,
      heartbeat_age_s: heartbeatAgeSeconds(status.heartbeat, now),
      ethernet_online: present && status.eth_internet === true,
      hotspot_up: present && status.hotspot === 'up',
      mode: config.mode,
      pending_request: lastId > 0 && (status.handled_id === null || status.handled_id < lastId),
    }
  }

  // ------------------------------------------------------------------------- requests

  /** Writes request.json {cmd, id, ts}. Refuses while an earlier request is unhandled and under 30 s old. */
  request(cmd: FallbackHotspotCommand): Promise<FallbackHotspotRequestResult> {
    const run = FallbackHotspotService.requestQueue.then(() => this.doRequest(cmd))
    FallbackHotspotService.requestQueue = run.catch(() => undefined)
    return run
  }

  private async doRequest(cmd: FallbackHotspotCommand): Promise<FallbackHotspotRequestResult> {
    if (!(FALLBACK_HOTSPOT_COMMANDS as readonly unknown[]).includes(cmd)) {
      return { accepted: false, reason: 'invalid', message: 'Unknown command.' }
    }
    const log = await this.logger()
    const [config, status, lastId, lastAtRaw] = await Promise.all([
      this.loadConfig(),
      this.readAgentStatus(),
      this.lastRequestId(),
      this.store.get(KV_LAST_REQUEST_AT),
    ])
    const now = this.now()
    if (!status || !isHeartbeatFresh(status.heartbeat, config.probe_interval_s, now)) {
      return {
        accepted: false,
        reason: 'agent_missing',
        message: 'The hotspot helper is not installed or not running on this device.',
      }
    }

    const handled = status.handled_id
    const lastAt = typeof lastAtRaw === 'string' ? Date.parse(lastAtRaw) : Number.NaN
    const unhandled = lastId > 0 && (handled === null || handled < lastId)
    if (unhandled && !Number.isNaN(lastAt) && now.getTime() - lastAt < PENDING_REQUEST_MS) {
      return {
        accepted: false,
        reason: 'pending',
        message: 'The previous hotspot command is still being handled. Try again in a few seconds.',
      }
    }

    // Monotonic, and never below what the agent has already handled (e.g. after a database reset).
    const id = Math.max(lastId, handled ?? 0) + 1
    const ts = now.toISOString()
    try {
      await this.writeShared('request.json', { cmd, id, ts })
    } catch (err) {
      log.warn(
        `[FallbackHotspotService] Could not write request.json to ${this.sharedDir}: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`
      )
      return { accepted: false, reason: 'write_failed', message: 'Could not send the command to the hotspot helper.' }
    }
    await this.store.set(KV_LAST_REQUEST_ID, String(id))
    await this.store.set(KV_LAST_REQUEST_AT, ts)
    log.info(`[FallbackHotspotService] Request ${id}: ${cmd}`)
    return { accepted: true, id, message: `Command "${cmd}" sent to the hotspot helper.` }
  }

  // ------------------------------------------------------------------------- internals

  private async logger(): Promise<FallbackHotspotLogger> {
    return this.injectedLogger ?? resolveAppLogger()
  }

  private toSettings(config: FallbackHotspotConfig, reveal: boolean): FallbackHotspotSettings {
    const { psk, ...rest } = config
    const settings: FallbackHotspotSettings = {
      ...rest,
      probes: rest.probes.map((p) => ({ ...p })),
      psk_set: psk.length > 0,
      psk_masked: maskPsk(psk),
    }
    if (reveal) settings.psk = psk
    return settings
  }

  /** Reads every field from the KVStore; a missing or unusable value falls back to its default. */
  private async loadConfig(): Promise<FallbackHotspotConfig> {
    const keys = Object.keys(KV_KEYS) as (keyof FallbackHotspotConfig)[]
    const values = await Promise.all(keys.map((k) => this.store.get(KV_KEYS[k])))
    const raw = Object.fromEntries(keys.map((k, i) => [k, values[i]])) as Record<
      keyof FallbackHotspotConfig,
      string | boolean | null
    >

    const str = (v: string | boolean | null) => (typeof v === 'string' ? v : null)
    const int = (v: string | boolean | null) => {
      const s = str(v)
      return s !== null && /^-?\d+$/.test(s.trim()) ? Number(s) : null
    }
    let probes: FallbackHotspotProbe[] | null = null
    try {
      const parsed = str(raw.probes) ? JSON.parse(str(raw.probes)!) : null
      if (Array.isArray(parsed)) probes = parsed
    } catch {
      probes = null
    }
    const mode = str(raw.mode)
    const band = str(raw.band)
    const suppress = raw.suppress_if_wifi_has_internet

    const cfg: FallbackHotspotConfig = {
      mode: (FALLBACK_HOTSPOT_MODES as readonly unknown[]).includes(mode)
        ? (mode as FallbackHotspotMode)
        : DEFAULT_CONFIG.mode,
      ssid: str(raw.ssid) ?? DEFAULT_CONFIG.ssid,
      psk: str(raw.psk) ?? DEFAULT_CONFIG.psk,
      channel: int(raw.channel) ?? DEFAULT_CONFIG.channel,
      band: (FALLBACK_HOTSPOT_BANDS as readonly unknown[]).includes(band)
        ? (band as FallbackHotspotConfig['band'])
        : DEFAULT_CONFIG.band,
      hotspot_ip: str(raw.hotspot_ip) ?? DEFAULT_CONFIG.hotspot_ip,
      probe_interval_s: int(raw.probe_interval_s) ?? DEFAULT_CONFIG.probe_interval_s,
      fail_threshold: int(raw.fail_threshold) ?? DEFAULT_CONFIG.fail_threshold,
      recover_threshold: int(raw.recover_threshold) ?? DEFAULT_CONFIG.recover_threshold,
      min_hotspot_s: int(raw.min_hotspot_s) ?? DEFAULT_CONFIG.min_hotspot_s,
      manual_override_s: int(raw.manual_override_s) ?? DEFAULT_CONFIG.manual_override_s,
      suppress_if_wifi_has_internet:
        suppress === null || suppress === undefined
          ? DEFAULT_CONFIG.suppress_if_wifi_has_internet
          : suppress === true || suppress === 'true' || suppress === '1',
      eth_interface: str(raw.eth_interface) ?? DEFAULT_CONFIG.eth_interface,
      wlan_interface: str(raw.wlan_interface) ?? DEFAULT_CONFIG.wlan_interface,
      probes: probes ?? DEFAULT_CONFIG.probes.map((p) => ({ ...p })),
    }
    // Only validated saves write these keys, but a hand-edited row must not poison
    // every later save: if the stored values do not validate, use the defaults
    // (keeping the mode and a valid password).
    if (!isValidPsk(cfg.psk)) cfg.psk = ''
    if (validateFallbackHotspotConfig({ ...cfg, mode: 'off' }) !== null) {
      return { ...DEFAULT_CONFIG, mode: cfg.mode, psk: cfg.psk, probes: DEFAULT_PROBES.map((p) => ({ ...p })) }
    }
    return cfg
  }

  private async persistConfig(cfg: FallbackHotspotConfig): Promise<void> {
    const keys = Object.keys(KV_KEYS) as (keyof FallbackHotspotConfig)[]
    for (const key of keys) {
      const value = cfg[key]
      let serialized: string | boolean
      if (key === 'probes') serialized = JSON.stringify(value)
      else if (typeof value === 'boolean') serialized = value
      else serialized = String(value)
      await this.store.set(KV_KEYS[key], serialized)
    }
  }

  private async lastRequestId(): Promise<number> {
    const raw = await this.store.get(KV_LAST_REQUEST_ID)
    const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : 0
    return Number.isSafeInteger(n) ? n : 0
  }

  /** Reads status.json; a missing, oversized, non-regular or unparsable file reads as null. */
  private async readAgentStatus(): Promise<FallbackHotspotAgentStatus | null> {
    const file = join(this.sharedDir, 'status.json')
    try {
      const st = await lstat(file)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
      return sanitizeAgentStatus(JSON.parse(await readFile(file, 'utf-8')))
    } catch {
      return null
    }
  }

  /**
   * Atomic write into the shared directory: remove any stale `<name>.tmp`, create it
   * exclusively (O_EXCL never follows a planted symlink), chmod 0640, then rename over
   * `<name>`. The agent only ever sees the old file or the complete new one.
   */
  private async writeShared(name: 'config.json' | 'request.json', payload: object): Promise<void> {
    const body = this.serialize(name, payload)
    if (Buffer.byteLength(body, 'utf8') > MAX_FILE_BYTES) {
      throw Object.assign(new Error(`${name} would exceed 16 KiB`), { code: 'EFBIG' })
    }
    const target = join(this.sharedDir, name)
    const tmp = `${target}.tmp`
    await rm(tmp, { force: true })
    try {
      await writeFile(tmp, body, { mode: 0o640, flag: 'wx' })
      await chmod(tmp, 0o640)
      await rename(tmp, target)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  private serialize(name: string, payload: object): string {
    if (name === 'config.json') {
      const cfg = payload as FallbackHotspotConfig
      // The FULL object every time, so the agent never sees a partial config.
      const out = {
        mode: cfg.mode,
        ssid: cfg.ssid,
        psk: cfg.psk,
        channel: cfg.channel,
        band: cfg.band,
        hotspot_ip: cfg.hotspot_ip,
        probe_interval_s: cfg.probe_interval_s,
        fail_threshold: cfg.fail_threshold,
        recover_threshold: cfg.recover_threshold,
        min_hotspot_s: cfg.min_hotspot_s,
        manual_override_s: cfg.manual_override_s,
        probes: cfg.probes.map((p) => ({ type: p.type, target: p.target })),
        suppress_if_wifi_has_internet: cfg.suppress_if_wifi_has_internet,
        eth_interface: cfg.eth_interface,
        wlan_interface: cfg.wlan_interface,
        hotspot_connection: HOTSPOT_CONNECTION,
        written_at: this.now().toISOString(),
      }
      return JSON.stringify(out, null, 1) + '\n'
    }
    return JSON.stringify(payload) + '\n'
  }
}
