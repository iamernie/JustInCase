/**
 * Fallback Hotspot (JustInCase fork). Shapes shared by FallbackHotspotService,
 * FallbackHotspotController and the settings UI.
 *
 * The host agent (install/fallback-hotspot/jic-fallback-hotspot.py) owns the
 * file protocol: the app writes config.json and request.json into the shared
 * directory, the agent writes status.json. Key names below match that protocol
 * one to one, which is why they are snake_case.
 */

export type FallbackHotspotMode = 'off' | 'auto' | 'always'
export type FallbackHotspotBand = 'bg' | 'a'
export type FallbackHotspotCommand = 'start' | 'stop' | 'check'
export type FallbackHotspotProbeType = 'icmp' | 'http' | 'dns'

/** What the agent reports in status.json `hotspot`. */
export type FallbackHotspotState = 'off' | 'starting' | 'up' | 'stopping' | 'error' | 'suppressed'

export interface FallbackHotspotProbe {
  type: FallbackHotspotProbeType
  target: string
}

/** The full configuration, PSK included. Server-side only; never sent to the browser as is. */
export interface FallbackHotspotConfig {
  mode: FallbackHotspotMode
  ssid: string
  psk: string
  channel: number
  band: FallbackHotspotBand
  hotspot_ip: string
  probe_interval_s: number
  fail_threshold: number
  recover_threshold: number
  min_hotspot_s: number
  manual_override_s: number
  suppress_if_wifi_has_internet: boolean
  eth_interface: string
  wlan_interface: string
  probes: FallbackHotspotProbe[]
}

/** GET settings response. `psk` is present only when the request asked for ?reveal=1. */
export interface FallbackHotspotSettings extends Omit<FallbackHotspotConfig, 'psk'> {
  psk_set: boolean
  /** '•' repeated min(length, 12); empty when no password is stored. */
  psk_masked: string
  psk?: string
}

/** PUT settings body. Every field but `mode` is optional; an omitted or empty `psk` keeps the stored one. */
export type FallbackHotspotSettingsInput = Partial<Omit<FallbackHotspotConfig, 'psk' | 'mode'>> & {
  mode: FallbackHotspotMode
  psk?: string | null
}

export type FallbackHotspotSaveResult =
  | { saved: false; message: string }
  | {
      saved: true
      /** The config file reached the shared directory. */
      agent_reachable: boolean
      /** The agent's heartbeat is fresh. */
      agent_present: boolean
      message: string
      settings: FallbackHotspotSettings
    }

/** The agent's own status.json fields, after whitelisting and type checks. */
export interface FallbackHotspotAgentStatus {
  agent_version: number | string | null
  heartbeat: string | null
  eth_internet: boolean | null
  last_check: string | null
  consecutive_fail: number
  consecutive_good: number
  hotspot: FallbackHotspotState | null
  since: string | null
  clients: number | null
  suppressed: boolean
  /** The mode the agent is actually running with (status.json `mode`). */
  agent_mode: FallbackHotspotMode | null
  ssid: string | null
  message: string | null
  handled_id: number | null
  override: { kind: 'start' | 'stop'; until: string } | null
}

/** GET status response. Never contains the PSK. */
export interface FallbackHotspotStatus extends Partial<FallbackHotspotAgentStatus> {
  /** status.json exists, parses, and its heartbeat is within 3 x probe_interval_s + 60 s. */
  agent_present: boolean
  /** Seconds since the last heartbeat (negative if the agent's clock is ahead), or null. */
  heartbeat_age_s: number | null
  /** Agent present and its last ethernet check found internet. */
  ethernet_online: boolean
  /** Agent present and the access point is up. */
  hotspot_up: boolean
  /** Configured mode from the app's settings (may differ from agent_mode until the agent reloads). */
  mode: FallbackHotspotMode
  /** The last request the app wrote has not been handled yet. */
  pending_request: boolean
}

export type FallbackHotspotRequestRefusal = 'pending' | 'agent_missing' | 'write_failed' | 'invalid'

export interface FallbackHotspotRequestResult {
  accepted: boolean
  /** Request id written to request.json (accepted only). */
  id?: number
  reason?: FallbackHotspotRequestRefusal
  message: string
}
