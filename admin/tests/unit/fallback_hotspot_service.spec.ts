import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_CONFIG,
  FallbackHotspotService,
  generatePassword,
  isHeartbeatFresh,
  maskPsk,
  sanitizeAgentStatus,
  type FallbackHotspotKvKey,
  type FallbackHotspotStore,
} from '../../app/services/fallback_hotspot_service.js'
import {
  isValidPsk,
  isValidSsid,
  updateFallbackHotspotSettingsValidator,
  validateFallbackHotspotConfig,
} from '../../app/validators/fallbackHotspot.js'

// ── Harness: in-memory KV store, silent logger, fixed clock, temp shared dir ──

class MemoryStore implements FallbackHotspotStore {
  data = new Map<string, string | boolean>()
  async get(key: FallbackHotspotKvKey) {
    return this.data.has(key) ? this.data.get(key)! : null
  }
  async set(key: FallbackHotspotKvKey, value: string | boolean) {
    this.data.set(key, value)
  }
}

const silent = { info() {}, warn() {}, error() {} }
const T0 = Date.parse('2026-12-21T14:00:00Z')

function harness(opts: { sharedDir?: string | null } = {}) {
  const dir = opts.sharedDir === null ? null : (opts.sharedDir ?? mkdtempSync(join(tmpdir(), 'jic-hotspot-')))
  const store = new MemoryStore()
  const clock = { ms: T0 }
  const service = new FallbackHotspotService({
    sharedDir: dir ?? join(tmpdir(), 'jic-hotspot-missing-dir-does-not-exist'),
    store,
    logger: silent,
    now: () => new Date(clock.ms),
  })
  const writeStatus = (fields: Record<string, unknown>) =>
    writeFileSync(join(dir!, 'status.json'), JSON.stringify(fields))
  const cleanup = () => dir && rmSync(dir, { recursive: true, force: true })
  return { dir, store, clock, service, writeStatus, cleanup }
}

const iso = (ms: number) => new Date(ms).toISOString()
const PSK = 'correct horse 1' // 15 chars

// ── Validation ────────────────────────────────────────────────────────────────

test('SSID: rejects empty, over 32 bytes, quotes, backslashes, control chars, leading dash or space', () => {
  for (const ssid of ['JustInCase', 'a', 'x'.repeat(32), 'Home WiFi', 'Café 5', 'my-net']) {
    assert.equal(isValidSsid(ssid), true, ssid)
  }
  for (const ssid of ['', 'x'.repeat(33), 'é'.repeat(17), 'a"b', "a'b", 'a`b', 'a\\b', 'a\nb', 'a\tb', '-x', ' x', 'x ', 'a​b']) {
    assert.equal(isValidSsid(ssid), false, JSON.stringify(ssid))
  }
})

test('PSK: 8-63 printable ASCII without quotes or backslashes', () => {
  for (const psk of ['12345678', 'x'.repeat(63), PSK, 'Ab#$%&()*+,-./:;<=>?@[]^_{|}~']) {
    assert.equal(isValidPsk(psk), true, psk)
  }
  for (const psk of ['1234567', 'x'.repeat(64), 'abc"defgh', "abc'defgh", 'abc\\defgh', 'abc`defgh', 'abcd\nefgh', 'pässwörd1']) {
    assert.equal(isValidPsk(psk), false, JSON.stringify(psk))
  }
})

test('full-config check rejects bad mode, channel/band pairs, thresholds and probes, naming the field only', () => {
  const ok = { ...DEFAULT_CONFIG, probes: DEFAULT_CONFIG.probes.map((p) => ({ ...p })) }
  assert.equal(validateFallbackHotspotConfig(ok), null)

  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ mode: 'on' }, /mode/],
    [{ channel: 0 }, /channel/],
    [{ channel: 12 }, /channel/],
    [{ channel: 6.5 }, /channel/],
    [{ band: 'a', channel: 6 }, /channel/],
    [{ band: 'n' }, /band/],
    [{ hotspot_ip: '8.8.8.1/24' }, /address/],
    [{ hotspot_ip: '10.42.0.0/24' }, /address/],
    [{ hotspot_ip: '10.42.0.1/16' }, /address/],
    [{ fail_threshold: 0 }, /fail_threshold/],
    [{ probe_interval_s: 601 }, /probe_interval_s/],
    [{ manual_override_s: 59 }, /manual_override_s/],
    [{ eth_interface: 'wlan0' }, /eth_interface/],
    [{ probes: [] }, /probes/],
    [{ probes: [{ type: 'icmp', target: '127.0.0.1' }] }, /probes\[0\]/],
    [{ probes: [{ type: 'http', target: 'https://example.com/' }] }, /probes\[0\]/],
    [{ probes: [{ type: 'dns', target: 'localhost' }] }, /probes\[0\]/],
    [{ mode: 'auto', psk: '' }, /password/i],
  ]
  for (const [patch, re] of bad) {
    const msg = validateFallbackHotspotConfig({ ...ok, ...patch } as any)
    assert.ok(msg, JSON.stringify(patch))
    assert.match(msg!, re, JSON.stringify(patch))
  }
  assert.equal(validateFallbackHotspotConfig({ ...ok, band: 'a', channel: 36 }), null)

  const pskMsg = validateFallbackHotspotConfig({ ...ok, psk: 'secret"pw1' })
  assert.ok(pskMsg && !pskMsg.includes('secret'), 'error must not echo the password')
})

test('PUT validator: mode required, ssid trimmed, bad values rejected', async () => {
  const out = await updateFallbackHotspotSettingsValidator.validate({ mode: 'auto', ssid: '  Home  ', psk: '' })
  assert.equal(out.ssid, 'Home')
  assert.equal(out.psk, '')

  for (const body of [
    {},
    { mode: 'on' },
    { mode: 'off', ssid: 'a"b' },
    { mode: 'off', psk: 'short' },
    { mode: 'off', psk: 'has\\backslash' },
    { mode: 'off', channel: 12 },
    { mode: 'off', channel: 6.5 },
    { mode: 'off', band: 'n' },
    { mode: 'off', fail_threshold: 21 },
    { mode: 'off', probes: [] },
  ]) {
    await assert.rejects(updateFallbackHotspotSettingsValidator.validate(body), JSON.stringify(body))
  }
})

test('service refuses invalid saves without touching KV or the shared dir', async () => {
  const h = harness()
  try {
    for (const input of [
      { mode: 'auto' }, // no password stored
      { mode: 'off', ssid: '-bad' },
      { mode: 'off', psk: 'abc' },
      { mode: 'off', channel: 13 },
      { mode: 'nope' },
    ]) {
      const r = await h.service.saveSettings(input as any)
      assert.equal(r.saved, false, JSON.stringify(input))
    }
    assert.equal(h.store.data.size, 0)
    assert.equal(existsSync(join(h.dir!, 'config.json')), false)
  } finally {
    h.cleanup()
  }
})

// ── Settings: masking, reveal, keep-on-empty ──────────────────────────────────

test('getSettings returns defaults, masks the PSK, and only reveals it on request', async () => {
  const h = harness()
  try {
    const defaults = await h.service.getSettings()
    assert.equal(defaults.mode, 'off')
    assert.equal(defaults.ssid, 'JustInCase')
    assert.equal(defaults.channel, 6)
    assert.equal(defaults.psk_set, false)
    assert.equal(defaults.psk_masked, '')
    assert.equal('psk' in defaults, false)

    const saved = await h.service.saveSettings({ mode: 'auto', psk: PSK })
    assert.equal(saved.saved, true)

    const masked = await h.service.getSettings()
    assert.equal(masked.psk_set, true)
    assert.equal(masked.psk_masked, '•'.repeat(12))
    assert.equal('psk' in masked, false)
    assert.equal(JSON.stringify(masked).includes(PSK), false)

    const revealed = await h.service.getSettings({ reveal: true })
    assert.equal(revealed.psk, PSK)

    assert.equal(maskPsk('12345678'), '••••••••')
  } finally {
    h.cleanup()
  }
})

test('an omitted, null or empty psk keeps the stored password', async () => {
  const h = harness()
  try {
    await h.service.saveSettings({ mode: 'auto', psk: PSK })
    for (const psk of [undefined, null, '']) {
      const r = await h.service.saveSettings({ mode: 'auto', ssid: 'Other', psk })
      assert.equal(r.saved, true)
      assert.equal((await h.service.getSettings({ reveal: true })).psk, PSK)
    }
  } finally {
    h.cleanup()
  }
})

// ── config.json write-through ─────────────────────────────────────────────────

test('save writes the FULL config.json atomically with mode 0640', async () => {
  const h = harness()
  try {
    const r = await h.service.saveSettings({ mode: 'auto', psk: PSK, band: 'a', channel: 40 })
    assert.equal(r.saved, true)
    assert.equal(r.saved && r.agent_reachable, true)

    const file = join(h.dir!, 'config.json')
    assert.equal(statSync(file).mode & 0o777, 0o640)
    assert.equal(existsSync(`${file}.tmp`), false)

    const cfg = JSON.parse(readFileSync(file, 'utf-8'))
    for (const key of [
      'mode', 'ssid', 'psk', 'channel', 'band', 'hotspot_ip', 'probe_interval_s', 'fail_threshold',
      'recover_threshold', 'min_hotspot_s', 'manual_override_s', 'probes',
      'suppress_if_wifi_has_internet', 'eth_interface', 'wlan_interface', 'hotspot_connection',
    ]) {
      assert.ok(key in cfg, key)
    }
    assert.equal(cfg.psk, PSK)
    assert.equal(cfg.channel, 40)
    assert.equal(cfg.hotspot_connection, 'justincase-hotspot')

    // A second save that changes one field still writes every field.
    writeFileSync(`${file}.tmp`, 'stale leftover')
    await h.service.saveSettings({ mode: 'off' })
    const cfg2 = JSON.parse(readFileSync(file, 'utf-8'))
    assert.equal(cfg2.mode, 'off')
    assert.equal(cfg2.psk, PSK)
    assert.equal(cfg2.channel, 40)
    assert.equal(cfg2.probes.length, DEFAULT_CONFIG.probes.length)
    assert.equal(existsSync(`${file}.tmp`), false)
  } finally {
    h.cleanup()
  }
})

test('a missing shared dir does not fail the save: KV keeps it, agent_reachable is false', async () => {
  const h = harness({ sharedDir: null })
  const r = await h.service.saveSettings({ mode: 'auto', psk: PSK })
  assert.equal(r.saved, true)
  assert.equal(r.saved && r.agent_reachable, false)
  assert.equal(r.saved && r.agent_present, false)
  assert.equal(h.store.data.get('fallbackHotspot.mode'), 'auto')
  assert.equal((await h.service.getSettings()).psk_set, true)
})

// ── Status and heartbeat freshness ────────────────────────────────────────────

test('isHeartbeatFresh: within 3 x interval + 60 s, future counts as present, junk does not', () => {
  const now = new Date(T0)
  assert.equal(isHeartbeatFresh(iso(T0), 30, now), true)
  assert.equal(isHeartbeatFresh(iso(T0 - 150_000), 30, now), true)
  assert.equal(isHeartbeatFresh(iso(T0 - 151_000), 30, now), false)
  assert.equal(isHeartbeatFresh(iso(T0 + 3_600_000), 30, now), true)
  assert.equal(isHeartbeatFresh(null, 30, now), false)
  assert.equal(isHeartbeatFresh('yesterday', 30, now), false)
})

test('getStatus: fresh heartbeat, stale heartbeat, missing and corrupt status.json', async () => {
  const h = harness()
  try {
    const missing = await h.service.getStatus()
    assert.equal(missing.agent_present, false)
    assert.equal(missing.mode, 'off')

    writeFileSync(join(h.dir!, 'status.json'), '{not json')
    assert.equal((await h.service.getStatus()).agent_present, false)

    h.writeStatus({ heartbeat: iso(T0 - 5_000), eth_internet: true, hotspot: 'up', mode: 'auto', handled_id: null })
    const fresh = await h.service.getStatus()
    assert.equal(fresh.agent_present, true)
    assert.equal(fresh.heartbeat_age_s, 5)
    assert.equal(fresh.ethernet_online, true)
    assert.equal(fresh.hotspot_up, true)
    assert.equal(fresh.agent_mode, 'auto')
    assert.equal(fresh.mode, 'off') // the app's configured mode, from KV

    h.writeStatus({ heartbeat: iso(T0 - 10 * 60_000), eth_internet: true, hotspot: 'up' })
    const stale = await h.service.getStatus()
    assert.equal(stale.agent_present, false)
    assert.equal(stale.ethernet_online, false)
    assert.equal(stale.hotspot_up, false)
  } finally {
    h.cleanup()
  }
})

test('status never carries a psk, even when status.json is planted with one', async () => {
  assert.equal('psk' in (sanitizeAgentStatus({ psk: 'leak', heartbeat: iso(T0) }) ?? {}), false)
  const h = harness()
  try {
    h.writeStatus({ heartbeat: iso(T0), psk: 'leaked-secret', extra: 'x', hotspot: 'bogus' })
    const s = await h.service.getStatus()
    assert.equal(JSON.stringify(s).includes('leaked-secret'), false)
    assert.equal('extra' in s, false)
    assert.equal(s.hotspot, null)
  } finally {
    h.cleanup()
  }
})

// ── Requests ──────────────────────────────────────────────────────────────────

test('requests: monotonic ids, pending refusal under 30 s, agent missing', async () => {
  const h = harness()
  try {
    // No agent yet.
    const none = await h.service.request('start')
    assert.equal(none.accepted, false)
    assert.equal(none.reason, 'agent_missing')
    assert.equal(existsSync(join(h.dir!, 'request.json')), false)

    h.writeStatus({ heartbeat: iso(T0), handled_id: null })
    const first = await h.service.request('start')
    assert.equal(first.accepted, true)
    assert.equal(first.id, 1)
    const req = JSON.parse(readFileSync(join(h.dir!, 'request.json'), 'utf-8'))
    assert.deepEqual(req, { cmd: 'start', id: 1, ts: iso(T0) })
    assert.equal(statSync(join(h.dir!, 'request.json')).mode & 0o777, 0o640)
    assert.equal((await h.service.getStatus()).pending_request, true)

    // Unhandled and 10 s old: refused.
    h.clock.ms = T0 + 10_000
    h.writeStatus({ heartbeat: iso(h.clock.ms), handled_id: null })
    const pending = await h.service.request('stop')
    assert.equal(pending.accepted, false)
    assert.equal(pending.reason, 'pending')

    // Handled: the next one gets id 2.
    h.writeStatus({ heartbeat: iso(h.clock.ms), handled_id: 1 })
    const second = await h.service.request('check')
    assert.equal(second.accepted, true)
    assert.equal(second.id, 2)

    // Unhandled but older than 30 s: allowed again.
    h.clock.ms = T0 + 45_000
    h.writeStatus({ heartbeat: iso(h.clock.ms), handled_id: 1 })
    const third = await h.service.request('stop')
    assert.equal(third.accepted, true)
    assert.equal(third.id, 3)

    // Never below what the agent already handled (e.g. after a database reset).
    h.clock.ms = T0 + 50_000
    h.writeStatus({ heartbeat: iso(h.clock.ms), handled_id: 50 })
    const fourth = await h.service.request('check')
    assert.equal(fourth.id, 51)

    const bogus = await h.service.request('reboot' as any)
    assert.equal(bogus.accepted, false)
    assert.equal(bogus.reason, 'invalid')
  } finally {
    h.cleanup()
  }
})

test('saving with a live agent also queues a check request', async () => {
  const h = harness()
  try {
    h.writeStatus({ heartbeat: iso(T0), handled_id: null })
    const r = await h.service.saveSettings({ mode: 'auto', psk: PSK })
    assert.equal(r.saved && r.agent_present, true)
    const req = JSON.parse(readFileSync(join(h.dir!, 'request.json'), 'utf-8'))
    assert.equal(req.cmd, 'check')
  } finally {
    h.cleanup()
  }
})

// ── Password generator ────────────────────────────────────────────────────────

test('generatePassword: 16 chars from a safe alphabet, valid as a PSK', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const pw = generatePassword()
    assert.equal(pw.length, 16)
    assert.match(pw, /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789]{16}$/)
    assert.equal(isValidPsk(pw), true)
    seen.add(pw)
  }
  assert.equal(seen.size, 200)
})
