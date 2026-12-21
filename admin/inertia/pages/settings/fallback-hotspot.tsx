import { Head, Link } from '@inertiajs/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import SettingsLayout from '~/layouts/SettingsLayout'
import StyledButton from '~/components/StyledButton'
import StyledSectionHeader from '~/components/StyledSectionHeader'
import Alert from '~/components/Alert'
import Input from '~/components/inputs/Input'
import Select from '~/components/inputs/Select'
import { useNotifications } from '~/context/NotificationContext'
import api from '~/lib/api'
import type {
  FallbackHotspotBand,
  FallbackHotspotCommand,
  FallbackHotspotMode,
  FallbackHotspotSettings,
  FallbackHotspotSettingsInput,
  FallbackHotspotState,
  FallbackHotspotStatus,
} from '../../../types/fallback-hotspot'

// Fallback Hotspot settings page (JustInCase fork). Talks to /api/system/fallback-hotspot/*.
// The stored password is never prefilled: it is fetched with ?reveal=1 only when the user
// presses Show, and dropped again on Hide.

const STATUS_POLL_MS = 10_000
const CHECK_REFRESH_MS = 2_000

const MODE_OPTIONS: { value: FallbackHotspotMode; label: string; description: string }[] = [
  { value: 'off', label: 'Off', description: 'The hotspot never starts on its own.' },
  {
    value: 'auto',
    label: 'Automatic',
    description: 'Start when the wired connection loses internet, stop when it is back.',
  },
  { value: 'always', label: 'Always on', description: 'Keep the hotspot running all the time.' },
]

const MODE_LABELS: Record<FallbackHotspotMode, string> = {
  off: 'Off',
  auto: 'Automatic',
  always: 'Always on',
}

const HOTSPOT_LABELS: Record<FallbackHotspotState, string> = {
  off: 'Off',
  starting: 'Starting',
  up: 'Up',
  stopping: 'Stopping',
  error: 'Error',
  suppressed: 'Held off (the house WiFi still has internet)',
}

const BAND_CHANNELS: Record<FallbackHotspotBand, number[]> = {
  bg: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  a: [36, 40, 44, 48],
}
const RECOMMENDED_BG = new Set([1, 6, 11])
const DEFAULT_CHANNEL: Record<FallbackHotspotBand, number> = { bg: 6, a: 36 }

/** Same ranges as the server validator (admin/app/validators/fallbackHotspot.ts). */
const NUMBER_FIELDS = [
  { key: 'probe_interval_s', label: 'Check interval (seconds)', min: 5, max: 600 },
  { key: 'fail_threshold', label: 'Failed checks before starting', min: 1, max: 20 },
  { key: 'recover_threshold', label: 'Good checks before stopping', min: 1, max: 60 },
  { key: 'min_hotspot_s', label: 'Minimum hotspot time (seconds)', min: 0, max: 86400 },
  { key: 'manual_override_s', label: 'Manual override time (seconds)', min: 60, max: 86400 },
] as const
type NumberKey = (typeof NUMBER_FIELDS)[number]['key']

/** Same alphabet and length as generatePassword() in the service (no look-alike characters). */
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
const PASSWORD_LENGTH = 16

function generatePassword(): string {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % PASSWORD_ALPHABET.length)
  let out = ''
  const buf = new Uint8Array(32)
  while (out.length < PASSWORD_LENGTH) {
    crypto.getRandomValues(buf)
    for (const b of buf) {
      if (b < limit && out.length < PASSWORD_LENGTH) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]
    }
  }
  return out
}

function relativeTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 5) return 'just now'
  if (s < 60) return `${s} s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

function clockTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function errorMessage(err: any, fallback: string): string {
  // Our own 422s carry `message`; vine's standard 422 carries `errors[0].message`.
  return err?.response?.data?.message || err?.response?.data?.errors?.[0]?.message || err?.message || fallback
}

type FormState = {
  mode: FallbackHotspotMode
  ssid: string
  band: FallbackHotspotBand
  channel: number
  hotspot_ip: string
  suppress_if_wifi_has_internet: boolean
} & Record<NumberKey, string>

function toForm(s: FallbackHotspotSettings): FormState {
  return {
    mode: s.mode,
    ssid: s.ssid,
    band: s.band,
    channel: s.channel,
    hotspot_ip: s.hotspot_ip,
    suppress_if_wifi_has_internet: s.suppress_if_wifi_has_internet,
    probe_interval_s: String(s.probe_interval_s),
    fail_threshold: String(s.fail_threshold),
    recover_threshold: String(s.recover_threshold),
    min_hotspot_s: String(s.min_hotspot_s),
    manual_override_s: String(s.manual_override_s),
  }
}

function StatusRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="py-3 sm:grid sm:grid-cols-3 sm:gap-4">
      <dt className="text-sm font-medium text-text-secondary">{label}</dt>
      <dd className="mt-1 text-sm text-text-primary sm:col-span-2 sm:mt-0">{children}</dd>
    </div>
  )
}

export default function FallbackHotspotPage() {
  const { addNotification } = useNotifications()

  // ---------------------------------------------------------------- status
  const [status, setStatus] = useState<FallbackHotspotStatus | null>(null)
  const [statusFailed, setStatusFailed] = useState(false)
  const mountedRef = useRef(true)
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([])

  const refreshStatus = useCallback(async () => {
    try {
      const next = await api.getFallbackHotspotStatus()
      if (!mountedRef.current) return
      setStatus(next)
      setStatusFailed(false)
    } catch {
      // Quiet on purpose: polling retries every 10 s, the card says the status is unavailable.
      if (mountedRef.current) setStatusFailed(true)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    refreshStatus()
    const interval = setInterval(refreshStatus, STATUS_POLL_MS)
    return () => {
      mountedRef.current = false
      clearInterval(interval)
      timersRef.current.forEach(clearTimeout)
      timersRef.current = []
    }
  }, [refreshStatus])

  const refreshStatusLater = (ms: number) => {
    timersRef.current.push(setTimeout(refreshStatus, ms))
  }

  // ---------------------------------------------------------------- settings
  const [settings, setSettings] = useState<FallbackHotspotSettings | null>(null)
  const [settingsLoadError, setSettingsLoadError] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // Password field. `pskDirty` means the user typed or generated a new value; only then is
  // it sent on save. A revealed stored value is never dirty and is cleared on Hide.
  const [pskInput, setPskInput] = useState('')
  const [pskDirty, setPskDirty] = useState(false)
  const [pskVisible, setPskVisible] = useState(false)
  const [revealing, setRevealing] = useState(false)

  const loadSettings = useCallback(async () => {
    try {
      setSettingsLoadError(null)
      const s = await api.getFallbackHotspotSettings()
      if (!mountedRef.current) return
      setSettings(s)
      setForm(toForm(s))
    } catch (err) {
      if (mountedRef.current) setSettingsLoadError(errorMessage(err, 'Could not load the hotspot settings.'))
    }
  }, [])

  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => (f ? { ...f, [key]: value } : f))

  const changeBand = (band: FallbackHotspotBand) =>
    setForm((f) =>
      f ? { ...f, band, channel: BAND_CHANNELS[band].includes(f.channel) ? f.channel : DEFAULT_CHANNEL[band] } : f
    )

  const handleShowPassword = async () => {
    if (pskDirty || !settings?.psk_set) {
      setPskVisible(true)
      return
    }
    setRevealing(true)
    try {
      const s = await api.getFallbackHotspotSettings(true)
      if (!mountedRef.current) return
      setPskInput(s.psk ?? '')
      setPskVisible(true)
    } catch (err) {
      addNotification({ type: 'error', message: errorMessage(err, 'Could not reveal the password.') })
    } finally {
      if (mountedRef.current) setRevealing(false)
    }
  }

  const handleHidePassword = () => {
    setPskVisible(false)
    if (!pskDirty) setPskInput('')
  }

  const handleGenerate = () => {
    setPskInput(generatePassword())
    setPskDirty(true)
    setPskVisible(true)
  }

  const validateForm = (f: FormState): string | null => {
    if (f.ssid.trim() === '') return 'Network name is required.'
    if (new TextEncoder().encode(f.ssid).length > 32) return 'Network name must be at most 32 bytes.'
    if (pskDirty && pskInput !== '' && (pskInput.length < 8 || pskInput.length > 63)) {
      return 'Password must be 8-63 characters.'
    }
    for (const field of NUMBER_FIELDS) {
      const raw = f[field.key].trim()
      const n = Number(raw)
      if (raw === '' || !Number.isInteger(n) || n < field.min || n > field.max) {
        return `${field.label} must be a whole number from ${field.min} to ${field.max}.`
      }
    }
    return null
  }

  const handleSave = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault()
    if (!form) return
    const problem = validateForm(form)
    if (problem) {
      setSaveError(problem)
      return
    }
    setSaveError(null)
    const payload: FallbackHotspotSettingsInput = {
      mode: form.mode,
      ssid: form.ssid.trim(),
      band: form.band,
      channel: form.channel,
      hotspot_ip: form.hotspot_ip.trim(),
      suppress_if_wifi_has_internet: form.suppress_if_wifi_has_internet,
      probe_interval_s: Number(form.probe_interval_s),
      fail_threshold: Number(form.fail_threshold),
      recover_threshold: Number(form.recover_threshold),
      min_hotspot_s: Number(form.min_hotspot_s),
      manual_override_s: Number(form.manual_override_s),
    }
    // Omitted psk = keep the stored password.
    if (pskDirty && pskInput !== '') payload.psk = pskInput

    setSaving(true)
    try {
      const res = await api.updateFallbackHotspotSettings(payload)
      if (!mountedRef.current) return
      setSettings(res.data.settings)
      setForm(toForm(res.data.settings))
      setPskInput('')
      setPskDirty(false)
      setPskVisible(false)
      let message = res.message || 'Hotspot settings saved.'
      if (!res.data.agent_reachable && !/helper/i.test(message)) {
        message += ' The settings apply once the hotspot helper is installed.'
      }
      addNotification({ type: res.data.agent_reachable ? 'success' : 'info', message })
      refreshStatus()
    } catch (err) {
      const msg = errorMessage(err, 'Could not save the hotspot settings.')
      setSaveError(msg)
      addNotification({ type: 'error', message: msg })
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  // ---------------------------------------------------------------- actions
  const [busyAction, setBusyAction] = useState<FallbackHotspotCommand | null>(null)
  const [confirmStart, setConfirmStart] = useState(false)

  const runAction = async (cmd: FallbackHotspotCommand) => {
    setBusyAction(cmd)
    setConfirmStart(false)
    try {
      const res = await api.fallbackHotspotAction(cmd)
      if (!mountedRef.current) return
      if (res.data?.status) setStatus(res.data.status)
      addNotification({ type: 'success', message: res.message })
    } catch (err: any) {
      const code = err?.response?.status
      if (code === 409) {
        addNotification({ type: 'info', message: 'A previous command is still being processed. Try again in a few seconds.' })
      } else if (code === 503) {
        addNotification({ type: 'error', message: 'The hotspot helper is not running on this device.' })
      } else {
        addNotification({ type: 'error', message: errorMessage(err, 'Could not send the hotspot command.') })
      }
    } finally {
      if (mountedRef.current) setBusyAction(null)
      refreshStatus()
      if (cmd === 'check') refreshStatusLater(CHECK_REFRESH_MS)
    }
  }

  // ---------------------------------------------------------------- render helpers
  const agentPresent = status?.agent_present ?? false
  const actionsDisabledReason = !status
    ? 'Waiting for the hotspot status.'
    : !agentPresent
      ? 'Unavailable: the hotspot helper is not running on this device.'
      : null

  const renderEthernet = () => {
    const checked = relativeTime(status?.last_check)
    const suffix = checked ? <span className="text-text-muted"> (checked {checked})</span> : null
    if (!status || !status.agent_present || status.eth_internet === null || status.eth_internet === undefined) {
      return <><span className="text-text-muted font-medium">Unknown</span>{suffix}</>
    }
    return status.eth_internet ? (
      <><span className="text-desert-green font-medium">Online</span>{suffix}</>
    ) : (
      <><span className="text-desert-red font-medium">Offline</span>{suffix}</>
    )
  }

  const renderHotspot = () => {
    const state = status?.agent_present ? status.hotspot : null
    if (!state) return <span className="text-text-muted font-medium">Unknown</span>
    const color = state === 'up' ? 'text-desert-green' : state === 'error' ? 'text-desert-red' : 'text-text-primary'
    const since = relativeTime(status?.since)
    return (
      <div>
        <span className={`${color} font-medium`}>{HOTSPOT_LABELS[state] ?? state}</span>
        {since && state !== 'off' && <span className="text-text-muted"> (since {since})</span>}
        {status?.message && <p className="mt-1 text-text-secondary">{status.message}</p>}
        {status?.override && (
          <p className="mt-1 text-desert-orange">
            Manual {status.override.kind === 'start' ? 'start' : 'stop'} in effect until{' '}
            {clockTime(status.override.until) ?? status.override.until}
          </p>
        )}
      </div>
    )
  }

  const channelOptions = form
    ? BAND_CHANNELS[form.band].map((c) => ({
        value: c,
        label: form.band === 'bg' && RECOMMENDED_BG.has(c) ? `${c} (recommended)` : String(c),
      }))
    : []

  return (
    <SettingsLayout>
      <Head title="Fallback Hotspot" />
      <div className="xl:pl-72 w-full">
        <main className="px-6 lg:px-12 py-6 lg:py-8">
          <div className="mb-8">
            <h1 className="text-4xl font-bold text-desert-green mb-2">Fallback Hotspot</h1>
            <p className="text-text-secondary">
              When the wired connection loses internet, this device turns its own WiFi into a secure
              access point so phones and laptops can keep using JustInCase.
            </p>
          </div>

          {status && !status.agent_present && (
            <div className="mb-6">
              <Alert
                type="info"
                title="The hotspot helper is not installed on this device"
                message="You can still choose settings here; they apply once the helper is installed and running."
                variant="bordered"
              >
                <Link href="/docs/fallback-hotspot" className="font-medium underline text-desert-green">
                  See the one-time install steps
                </Link>
              </Alert>
            </div>
          )}

          {/* ------------------------------------------------ Status */}
          <StyledSectionHeader title="Status" className="mb-4" />
          <section
            aria-live="polite"
            aria-label="Hotspot status"
            className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8"
          >
            {!status && !statusFailed && <p className="text-sm text-text-muted">Loading status…</p>}
            {statusFailed && (
              <p className="text-sm text-text-muted mb-2">
                Status is unavailable right now. Retrying every {STATUS_POLL_MS / 1000} seconds.
              </p>
            )}
            {status && (
              <dl className="divide-y divide-border-subtle">
                <StatusRow label="Ethernet internet">{renderEthernet()}</StatusRow>
                <StatusRow label="Hotspot">{renderHotspot()}</StatusRow>
                <StatusRow label="Devices joined">
                  {status.agent_present && typeof status.clients === 'number' ? (
                    status.clients
                  ) : (
                    <span className="text-text-muted">Not available</span>
                  )}
                </StatusRow>
                <StatusRow label="Mode">
                  {MODE_LABELS[status.mode] ?? status.mode}
                  {status.agent_present && status.agent_mode && status.agent_mode !== status.mode && (
                    <span className="text-text-muted">
                      {' '}
                      (the helper is still using {MODE_LABELS[status.agent_mode] ?? status.agent_mode})
                    </span>
                  )}
                </StatusRow>
                {status.pending_request && (
                  <StatusRow label="Command">
                    <span className="text-desert-orange">Waiting for the helper to pick up the last command…</span>
                  </StatusRow>
                )}
              </dl>
            )}
          </section>

          {/* ------------------------------------------------ Actions */}
          <StyledSectionHeader title="Actions" className="mb-4" />
          <section className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8">
            <div className="flex flex-wrap gap-3">
              <StyledButton
                variant="ghost"
                icon="IconRefresh"
                onClick={() => runAction('check')}
                loading={busyAction === 'check'}
                disabled={!!actionsDisabledReason || busyAction !== null}
                aria-describedby={actionsDisabledReason ? 'hotspot-actions-reason' : undefined}
              >
                Check now
              </StyledButton>
              <StyledButton
                variant="primary"
                icon="IconPlayerPlay"
                onClick={() => setConfirmStart(true)}
                loading={busyAction === 'start'}
                disabled={!!actionsDisabledReason || busyAction !== null || confirmStart}
                aria-describedby={actionsDisabledReason ? 'hotspot-actions-reason' : undefined}
              >
                Start now
              </StyledButton>
              <StyledButton
                variant="outline"
                icon="IconPlayerStop"
                onClick={() => runAction('stop')}
                loading={busyAction === 'stop'}
                disabled={!!actionsDisabledReason || busyAction !== null}
                aria-describedby={actionsDisabledReason ? 'hotspot-actions-reason' : undefined}
              >
                Stop now
              </StyledButton>
            </div>
            {actionsDisabledReason && (
              <p id="hotspot-actions-reason" className="mt-3 text-sm text-text-muted">
                {actionsDisabledReason}
              </p>
            )}
            {confirmStart && (
              <div className="mt-4 rounded-md bg-desert-orange-light p-4" role="alertdialog" aria-labelledby="hotspot-confirm-start">
                <p id="hotspot-confirm-start" className="text-sm text-text-primary mb-3">
                  Starting the hotspot disconnects this device from the house WiFi. If you are using
                  JustInCase over the house WiFi, this page will stop responding until you join the
                  hotspot network. Manual start lasts for the manual override time, or until you press Stop now.
                </p>
                <div className="flex gap-3">
                  <StyledButton variant="primary" size="sm" onClick={() => runAction('start')}>
                    Yes, start the hotspot
                  </StyledButton>
                  <StyledButton variant="ghost" size="sm" onClick={() => setConfirmStart(false)}>
                    Cancel
                  </StyledButton>
                </div>
              </div>
            )}
          </section>

          {/* ------------------------------------------------ Settings */}
          <StyledSectionHeader title="Settings" className="mb-4" />
          <section className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8">
            {settingsLoadError && (
              <Alert type="error" title="Could not load the settings" message={settingsLoadError} variant="bordered">
                <StyledButton variant="ghost" size="sm" icon="IconRefresh" onClick={loadSettings}>
                  Try again
                </StyledButton>
              </Alert>
            )}
            {!form && !settingsLoadError && <p className="text-sm text-text-muted">Loading settings…</p>}
            {form && settings && (
              <form onSubmit={handleSave} className="space-y-6" noValidate>
                <fieldset>
                  <legend className="block text-base/6 font-medium text-text-primary">Mode</legend>
                  <div className="mt-2 space-y-3">
                    {MODE_OPTIONS.map((opt) => (
                      <label key={opt.value} htmlFor={`hotspot-mode-${opt.value}`} className="flex items-start gap-3 cursor-pointer">
                        <input
                          id={`hotspot-mode-${opt.value}`}
                          type="radio"
                          name="mode"
                          value={opt.value}
                          checked={form.mode === opt.value}
                          onChange={() => update('mode', opt.value)}
                          className="mt-1 accent-desert-green"
                        />
                        <span>
                          <span className="block text-sm font-medium text-text-primary">{opt.label}</span>
                          <span className="block text-sm text-text-muted">{opt.description}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <Input
                  name="ssid"
                  label="Network name"
                  helpText="The WiFi name phones and laptops will see. Up to 32 characters."
                  value={form.ssid}
                  maxLength={32}
                  autoComplete="off"
                  onChange={(e) => update('ssid', e.target.value)}
                />

                <div>
                  <label htmlFor="psk" className="block text-base/6 font-medium text-text-primary">
                    Password
                  </label>
                  <p id="psk-help" className="mt-1 text-sm text-text-muted">
                    {settings.psk_set
                      ? `A password is stored (${settings.psk_masked}). Leave this empty to keep it, or type or generate a new one (8-63 characters).`
                      : 'No password is stored yet. Set one (8-63 characters) before choosing Automatic or Always on.'}
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    <input
                      id="psk"
                      name="psk"
                      type={pskVisible ? 'text' : 'password'}
                      value={pskInput}
                      maxLength={63}
                      autoComplete="new-password"
                      spellCheck={false}
                      aria-describedby="psk-help"
                      placeholder={settings.psk_set ? 'Keep the stored password' : 'New password'}
                      onChange={(e) => {
                        setPskInput(e.target.value)
                        setPskDirty(true)
                      }}
                      className="block flex-1 min-w-48 rounded-md bg-surface-primary px-3 py-2 text-base text-text-primary border border-border-default placeholder:text-text-muted focus:outline focus:outline-2 focus:-outline-offset-2 focus:outline-primary sm:text-sm/6 font-mono"
                    />
                    {pskVisible ? (
                      <StyledButton variant="ghost" onClick={handleHidePassword} aria-controls="psk">
                        Hide
                      </StyledButton>
                    ) : (
                      <StyledButton
                        variant="ghost"
                        aria-controls="psk"
                        onClick={handleShowPassword}
                        loading={revealing}
                        disabled={!pskDirty && !settings.psk_set}
                        title={!pskDirty && !settings.psk_set ? 'No password is stored yet' : undefined}
                      >
                        Show
                      </StyledButton>
                    )}
                    <StyledButton variant="ghost" icon="IconShieldLock" onClick={handleGenerate}>
                      Generate
                    </StyledButton>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Select<FallbackHotspotBand>
                    name="band"
                    label="Band"
                    value={form.band}
                    onChange={changeBand}
                    options={[
                      { value: 'bg', label: '2.4 GHz (recommended: longer range, works with older devices)' },
                      { value: 'a', label: '5 GHz' },
                    ]}
                  />
                  <Select<number>
                    name="channel"
                    label="Channel"
                    value={form.channel}
                    onChange={(c) => update('channel', c)}
                    options={channelOptions}
                  />
                </div>

                <div className="text-sm text-text-secondary">
                  Wired interface: <span className="font-mono text-text-primary">{settings.eth_interface}</span>
                  {' · '}
                  WiFi interface: <span className="font-mono text-text-primary">{settings.wlan_interface}</span>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setShowAdvanced((v) => !v)}
                    aria-expanded={showAdvanced}
                    aria-controls="hotspot-advanced"
                    className="text-sm font-medium text-desert-green hover:underline"
                  >
                    {showAdvanced ? '▾' : '▸'} Advanced
                  </button>
                  {showAdvanced && (
                    <div id="hotspot-advanced" className="mt-4 space-y-4 border-t border-border-subtle pt-4">
                      <Input
                        name="hotspot_ip"
                        label="Hotspot address"
                        helpText="The address of this device on the hotspot network, as a private /24 (default 10.42.0.1/24)."
                        value={form.hotspot_ip}
                        autoComplete="off"
                        onChange={(e) => update('hotspot_ip', e.target.value)}
                      />
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {NUMBER_FIELDS.map((field) => (
                          <Input
                            key={field.key}
                            name={field.key}
                            label={field.label}
                            helpText={`${field.min} to ${field.max}`}
                            type="number"
                            inputMode="numeric"
                            min={field.min}
                            max={field.max}
                            step={1}
                            value={form[field.key]}
                            onChange={(e) => update(field.key, e.target.value)}
                          />
                        ))}
                      </div>
                      <label htmlFor="suppress_if_wifi_has_internet" className="flex items-start gap-3 cursor-pointer">
                        <input
                          id="suppress_if_wifi_has_internet"
                          type="checkbox"
                          checked={form.suppress_if_wifi_has_internet}
                          onChange={(e) => update('suppress_if_wifi_has_internet', e.target.checked)}
                          className="mt-1 accent-desert-green"
                        />
                        <span>
                          <span className="block text-sm font-medium text-text-primary">
                            Hold off while the house WiFi still has internet
                          </span>
                          <span className="block text-sm text-text-muted">
                            This device has one WiFi radio: starting the hotspot drops the house WiFi,
                            which other devices may still use to reach JustInCase.
                          </span>
                        </span>
                      </label>
                    </div>
                  )}
                </div>

                {saveError && (
                  <p role="alert" className="text-sm text-desert-red">
                    {saveError}
                  </p>
                )}

                <div>
                  <StyledButton variant="primary" icon="IconCheck" loading={saving} onClick={handleSave}>
                    Save settings
                  </StyledButton>
                </div>
              </form>
            )}
          </section>

          <p className="text-sm text-text-secondary">
            <Link href="/docs/fallback-hotspot" className="font-medium text-desert-green hover:underline">
              How the fallback hotspot works →
            </Link>
          </p>
        </main>
      </div>
    </SettingsLayout>
  )
}
