import { Head } from '@inertiajs/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import SettingsLayout from '~/layouts/SettingsLayout'
import StyledButton from '~/components/StyledButton'
import StyledSectionHeader from '~/components/StyledSectionHeader'
import StyledModal from '~/components/StyledModal'
import Alert from '~/components/Alert'
import Input from '~/components/inputs/Input'
import Select from '~/components/inputs/Select'
import { useNotifications } from '~/context/NotificationContext'
import api from '~/lib/api'
import type {
  SyncVaultOverview,
  SyncVaultOverviewJob,
  SyncVaultRemoteInput,
  SyncVaultRemovedGroup,
  SyncVaultJobInput,
  SyncVaultLogTail,
} from '~/lib/api'
import type {
  SyncVaultAuthState,
  SyncVaultRemote,
  SyncVaultRemoteKind,
  SyncVaultRunStatus,
  SyncVaultScheduleKind,
} from '../../../types/sync-vault'

// Sync Vault settings page (JustInCase fork). Talks to /api/system/sync-vault/*.
// Passwords and sign-in tokens are write-only: no field is ever prefilled with one, the
// sign-in paste box is cleared after every submit, and nothing here logs or prints them.

const POLL_ACTIVE_MS = 5_000
const POLL_IDLE_MS = 30_000
const LOG_REFRESH_MS = 5_000

const GIB = 1024 ** 3
/** Same thresholds as diskLevel() in the service: amber below 20 GiB or 10 % free. */
const LOW_FREE_BYTES = 20 * GIB
const LOW_FREE_RATIO = 0.1

const OAUTH_KINDS: SyncVaultRemoteKind[] = ['onedrive', 'dropbox', 'drive']
const isOauthKind = (k: SyncVaultRemoteKind) => OAUTH_KINDS.includes(k)

const KIND_LABELS: Record<SyncVaultRemoteKind, string> = {
  nextcloud: 'Nextcloud',
  webdav: 'WebDAV',
  smb: 'Windows share (SMB)',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  drive: 'Google Drive',
}

const VENDOR: Record<string, string> = { onedrive: 'Microsoft', dropbox: 'Dropbox', drive: 'Google' }

const KIND_OPTIONS = (Object.keys(KIND_LABELS) as SyncVaultRemoteKind[]).map((k) => ({
  value: k,
  label: KIND_LABELS[k],
}))

const AUTH_BADGES: Record<SyncVaultAuthState, { label: string; tone: Tone }> = {
  ok: { label: 'Connected', tone: 'green' },
  needs_signin: { label: 'Needs sign-in', tone: 'amber' },
  error: { label: 'Error', tone: 'red' },
}

const RUN_BADGES: Record<SyncVaultRunStatus, { label: string; tone: Tone }> = {
  queued: { label: 'Waiting', tone: 'blue' },
  running: { label: 'Running', tone: 'blue' },
  success: { label: 'Done', tone: 'green' },
  partial: { label: 'Partly done', tone: 'amber' },
  failed: { label: 'Failed', tone: 'red' },
  refused: { label: 'Not started', tone: 'amber' },
  cancelled: { label: 'Cancelled', tone: 'gray' },
  interrupted: { label: 'Interrupted', tone: 'gray' },
}

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'gray'
const TONE_CLASSES: Record<Tone, string> = {
  green: 'border-desert-green text-desert-green',
  amber: 'border-desert-orange text-desert-orange',
  red: 'border-desert-red text-desert-red',
  blue: 'border-border-default text-text-primary',
  gray: 'border-border-subtle text-text-muted',
}

function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  )
}

const SIZE_UNITS = [
  { value: 'MB', label: 'MB', bytes: 1024 ** 2 },
  { value: 'GB', label: 'GB', bytes: 1024 ** 3 },
  { value: 'TB', label: 'TB', bytes: 1024 ** 4 },
] as const
type SizeUnit = (typeof SIZE_UNITS)[number]['value']
const unitBytes = (u: SizeUnit) => SIZE_UNITS.find((x) => x.value === u)!.bytes

/** Same rules as validateSlug (app/utils/sync_vault_paths.ts). */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const RESERVED_SLUGS = ['_restored', '.trash']
function slugProblem(slug: string): string | null {
  if (slug.length === 0) return 'Folder name is required.'
  if (RESERVED_SLUGS.includes(slug)) return `"${slug}" is reserved; choose another folder name.`
  if (!SLUG_PATTERN.test(slug)) {
    return 'Folder name must be 1 to 48 lowercase letters, digits or dashes, starting with a letter or digit.'
  }
  return null
}
function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 48)
    .replace(/-+$/, '')
}

const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const BWLIMIT_RE = /^\d+[KMG]?$/

function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '-'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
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

function dateTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t)
    ? null
    : new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function scheduleText(job: SyncVaultOverviewJob): string {
  if (job.schedule_kind === 'every_hours') {
    return job.schedule_hours === 1 ? 'Every hour' : `Every ${job.schedule_hours} hours`
  }
  if (job.schedule_kind === 'daily') return `Daily at ${job.schedule_time}`
  return 'Manual only'
}

/** The last rclone --stats-one-line progress line, without its timestamp and level. */
function statsLineOf(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (/ETA|\d+%/.test(line)) {
      return line
        .replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/, '')
        .replace(/^(?:INFO|NOTICE)\s*:\s*/, '')
        .trim()
    }
  }
  return null
}

type ApiError = { message: string; field: string | null }
function apiError(err: any, fallback: string): ApiError {
  // The controller sends `message` (and `field` for its own checks); vine's 400 adds `errors[]`.
  const data = err?.response?.data
  const first = data?.errors?.[0]
  let message: string = data?.message || err?.message || fallback
  if (first?.message && data?.error === 'invalid' && !data?.field) message = `${message} ${first.message}`
  return { message, field: data?.field ?? first?.field ?? null }
}

// ── Form shapes ──────────────────────────────────────────────────────────────

type SourceForm = {
  kind: SyncVaultRemoteKind
  name: string
  url: string
  host: string
  share: string
  domain: string
  username: string
  password: string
}
const EMPTY_SOURCE: SourceForm = {
  kind: 'nextcloud',
  name: '',
  url: '',
  host: '',
  share: '',
  domain: '',
  username: '',
  password: '',
}

type JobForm = {
  name: string
  slug: string
  slugTouched: boolean
  remote_id: number | null
  source_path: string
  schedule_kind: SyncVaultScheduleKind
  schedule_hours: string
  schedule_time: string
  enabled: boolean
  cap: string
  capUnit: SizeUnit
  bwlimit: string
}

function jobToForm(job: SyncVaultOverviewJob | null, firstRemoteId: number | null): JobForm {
  if (!job) {
    return {
      name: '',
      slug: '',
      slugTouched: false,
      remote_id: firstRemoteId,
      source_path: '',
      schedule_kind: 'daily',
      schedule_hours: '6',
      schedule_time: '03:00',
      enabled: true,
      cap: '',
      capUnit: 'GB',
      bwlimit: '',
    }
  }
  let cap = ''
  let capUnit: SizeUnit = 'GB'
  if (job.max_bytes) {
    capUnit = job.max_bytes >= 1024 ** 4 ? 'TB' : job.max_bytes >= GIB ? 'GB' : 'MB'
    cap = String(Math.round((job.max_bytes / unitBytes(capUnit)) * 100) / 100)
  }
  return {
    name: job.name,
    slug: job.slug,
    slugTouched: true,
    remote_id: job.remote_id,
    source_path: job.source_path,
    schedule_kind: job.schedule_kind,
    schedule_hours: String(job.schedule_hours ?? 6),
    schedule_time: job.schedule_time ?? '03:00',
    enabled: job.enabled,
    cap,
    capUnit,
    bwlimit: job.bwlimit ?? '',
  }
}

const FIELD_INPUT_CLASS =
  'block w-full rounded-md bg-surface-primary px-3 py-2 text-base text-text-primary border border-border-default placeholder:text-text-muted focus:outline focus:outline-2 focus:-outline-offset-2 focus:outline-primary sm:text-sm/6'

type SigninState = {
  remote: SyncVaultRemote
  phase: 'starting' | 'ready' | 'start_failed' | 'submitting' | 'done' | 'failed'
  url: string | null
  hint: string | null
  line: string
}

export default function SyncVaultPage() {
  const { addNotification } = useNotifications()
  const mountedRef = useRef(true)

  // ---------------------------------------------------------------- overview + polling
  const [overview, setOverview] = useState<SyncVaultOverview | null>(null)
  const [overviewFailed, setOverviewFailed] = useState(false)
  const [statsLines, setStatsLines] = useState<Record<number, string>>({})

  const refresh = useCallback(async () => {
    try {
      const next = await api.getSyncVaultOverview()
      if (!mountedRef.current) return
      setOverview(next)
      setOverviewFailed(false)
      const running = next.jobs.filter((j) => j.latest_run?.status === 'running')
      const lines: Record<number, string> = {}
      await Promise.all(
        running.map(async (j) => {
          try {
            const tail = await api.getSyncVaultRunLog(j.latest_run!.id)
            const line = statsLineOf(tail.lines)
            if (line) lines[j.id] = line
          } catch {
            // Quiet: the row just shows "Running" without progress.
          }
        })
      )
      if (mountedRef.current) setStatsLines(lines)
    } catch {
      // Quiet on purpose: polling retries, and the page says so.
      if (mountedRef.current) setOverviewFailed(true)
    }
  }, [])

  const anyActive =
    !!overview &&
    (overview.jobs.some((j) => j.active) || overview.queue.queued + overview.queue.running > 0)
  const pollMs = anyActive ? POLL_ACTIVE_MS : POLL_IDLE_MS

  useEffect(() => {
    mountedRef.current = true
    refresh()
    return () => {
      mountedRef.current = false
    }
  }, [refresh])

  useEffect(() => {
    const interval = setInterval(refresh, pollMs)
    return () => clearInterval(interval)
  }, [refresh, pollMs])

  const remotes = overview?.remotes ?? []
  const jobs = overview?.jobs ?? []

  // ---------------------------------------------------------------- busy flags
  const [busy, setBusy] = useState<string | null>(null)

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    try {
      await fn()
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  // ---------------------------------------------------------------- sources
  const [sourceOpen, setSourceOpen] = useState(false)
  const [editingSource, setEditingSource] = useState<SyncVaultRemote | null>(null)
  const [sourceForm, setSourceForm] = useState<SourceForm>(EMPTY_SOURCE)
  const [sourceError, setSourceError] = useState<ApiError | null>(null)
  const [sourceSaving, setSourceSaving] = useState(false)

  const openAddSource = () => {
    setEditingSource(null)
    setSourceForm(EMPTY_SOURCE)
    setSourceError(null)
    setSourceOpen(true)
  }

  const openEditSource = (r: SyncVaultRemote) => {
    setEditingSource(r)
    setSourceForm({
      kind: r.kind,
      name: r.name,
      url: r.url ?? '',
      host: r.host ?? '',
      share: r.share ?? '',
      domain: r.domain ?? '',
      username: r.username ?? '',
      password: '',
    })
    setSourceError(null)
    setSourceOpen(true)
  }

  const closeSource = () => {
    setSourceOpen(false)
    setSourceForm(EMPTY_SOURCE) // drops any typed password
    setSourceError(null)
  }

  const updateSource = <K extends keyof SourceForm>(key: K, value: SourceForm[K]) =>
    setSourceForm((f) => ({ ...f, [key]: value }))

  const saveSource = async () => {
    const f = sourceForm
    if (f.name.trim() === '') {
      setSourceError({ message: 'Name is required.', field: 'name' })
      return
    }
    const payload: SyncVaultRemoteInput = { name: f.name.trim() }
    if (!editingSource) payload.kind = f.kind
    if (f.kind === 'smb') {
      payload.host = f.host.trim()
      payload.share = f.share.trim()
      payload.username = f.username.trim()
      payload.domain = f.domain.trim() || null
    } else if (f.kind === 'nextcloud' || f.kind === 'webdav') {
      payload.url = f.url.trim()
      payload.username = f.username.trim() || null
    }
    // Write-only: an empty field keeps the stored password.
    if (!isOauthKind(f.kind) && f.password !== '') payload.password = f.password

    setSourceSaving(true)
    setSourceError(null)
    try {
      const res = editingSource
        ? await api.updateSyncVaultRemote(editingSource.id, payload)
        : await api.createSyncVaultRemote(payload)
      if (!mountedRef.current) return
      addNotification({ type: 'success', message: res.message })
      closeSource()
      refresh()
      if (!editingSource && isOauthKind(res.data.kind)) openSignin(res.data)
    } catch (err) {
      const e = apiError(err, 'Could not save the source.')
      if (mountedRef.current) setSourceError(e)
    } finally {
      if (mountedRef.current) setSourceSaving(false)
    }
  }

  const testSource = (r: SyncVaultRemote) =>
    act(`test-${r.id}`, async () => {
      try {
        const res = await api.testSyncVaultRemote(r.id)
        addNotification({ type: res.data.ok ? 'success' : 'error', message: res.message })
      } catch (err) {
        addNotification({ type: 'error', message: apiError(err, 'Could not test the source.').message })
      }
      refresh()
    })

  const [removeSource, setRemoveSource] = useState<SyncVaultRemote | null>(null)
  const confirmRemoveSource = () => {
    const r = removeSource
    if (!r) return
    act(`remove-source-${r.id}`, async () => {
      try {
        const res = await api.deleteSyncVaultRemote(r.id)
        addNotification({ type: 'success', message: res.message })
      } catch (err) {
        addNotification({ type: 'error', message: apiError(err, 'Could not remove the source.').message })
      }
      if (mountedRef.current) setRemoveSource(null)
      refresh()
    })
  }

  // ---------------------------------------------------------------- sign-in
  const [signin, setSignin] = useState<SigninState | null>(null)
  const [signinPaste, setSigninPaste] = useState('')

  const openSignin = async (remote: SyncVaultRemote) => {
    setSigninPaste('')
    setSignin({ remote, phase: 'starting', url: null, hint: null, line: 'Getting the sign-in link…' })
    try {
      const res = await api.startSyncVaultSignIn(remote.id)
      if (!mountedRef.current) return
      setSignin((s) =>
        s && s.remote.id === remote.id
          ? {
              ...s,
              phase: 'ready',
              url: res.data.url,
              hint: res.data.hint,
              line: 'Waiting for you to sign in and paste the address.',
            }
          : s
      )
    } catch (err) {
      const e = apiError(err, 'Could not start the sign-in.')
      if (!mountedRef.current) return
      setSignin((s) =>
        s && s.remote.id === remote.id
          ? {
              ...s,
              phase: 'start_failed',
              line: `${e.message} You can still paste a token from rclone authorize below.`,
            }
          : s
      )
    }
  }

  const closeSignin = () => {
    setSignin(null)
    setSigninPaste('')
  }

  const submitSignin = async () => {
    if (!signin) return
    const value = signinPaste.trim()
    setSigninPaste('') // never keep the pasted address or token around
    if (value === '') return
    const remote = signin.remote
    const body = value.startsWith('{') ? { token: value } : { redirect_url: value }
    setSignin((s) => (s ? { ...s, phase: 'submitting', line: 'Checking the sign-in…' } : s))
    try {
      const res = await api.finishSyncVaultSignIn(remote.id, body)
      if (!mountedRef.current) return
      setSignin((s) =>
        s ? { ...s, phase: res.data.ok ? 'done' : 'failed', line: res.message } : s
      )
      addNotification({ type: res.data.ok ? 'success' : 'error', message: res.message })
    } catch (err) {
      const e = apiError(err, 'Could not finish the sign-in.')
      if (mountedRef.current) setSignin((s) => (s ? { ...s, phase: 'failed', line: e.message } : s))
    }
    refresh()
  }

  // ---------------------------------------------------------------- jobs
  const [jobOpen, setJobOpen] = useState(false)
  const [editingJob, setEditingJob] = useState<SyncVaultOverviewJob | null>(null)
  const [jobForm, setJobForm] = useState<JobForm>(() => jobToForm(null, null))
  const [jobError, setJobError] = useState<ApiError | null>(null)
  const [jobSaving, setJobSaving] = useState(false)

  const openAddJob = () => {
    setEditingJob(null)
    setJobForm(jobToForm(null, remotes[0]?.id ?? null))
    setJobError(null)
    setJobOpen(true)
  }

  const openEditJob = (job: SyncVaultOverviewJob) => {
    setEditingJob(job)
    setJobForm(jobToForm(job, null))
    setJobError(null)
    setJobOpen(true)
  }

  const updateJob = <K extends keyof JobForm>(key: K, value: JobForm[K]) =>
    setJobForm((f) => ({ ...f, [key]: value }))

  const changeJobName = (name: string) =>
    setJobForm((f) => ({ ...f, name, slug: f.slugTouched ? f.slug : slugFromName(name) }))

  const liveSlugProblem = jobForm.slug === '' && !jobForm.slugTouched ? null : slugProblem(jobForm.slug)

  const validateJob = (f: JobForm): ApiError | null => {
    if (f.name.trim() === '') return { message: 'Name is required.', field: 'name' }
    if (!editingJob) {
      const p = slugProblem(f.slug)
      if (p) return { message: p, field: 'slug' }
    }
    if (!f.remote_id) return { message: 'Choose a source.', field: 'remote_id' }
    if (f.schedule_kind === 'every_hours') {
      const h = Number(f.schedule_hours)
      if (!Number.isInteger(h) || h < 1 || h > 168) {
        return { message: 'Hours must be a whole number from 1 to 168.', field: 'schedule_hours' }
      }
    }
    if (f.schedule_kind === 'daily' && !SCHEDULE_TIME_RE.test(f.schedule_time)) {
      return { message: 'Time must be HH:MM (24-hour), for example 03:30.', field: 'schedule_time' }
    }
    if (f.cap.trim() !== '') {
      const c = Number(f.cap)
      if (!Number.isFinite(c) || c <= 0) return { message: 'Size cap must be a number above 0.', field: 'max_bytes' }
    }
    if (f.bwlimit.trim() !== '' && !BWLIMIT_RE.test(f.bwlimit.trim().toUpperCase())) {
      return {
        message: 'Bandwidth limit must be a number with an optional K, M or G (for example 2M).',
        field: 'bwlimit',
      }
    }
    return null
  }

  const saveJob = async () => {
    const f = jobForm
    const problem = validateJob(f)
    if (problem) {
      setJobError(problem)
      return
    }
    const payload: SyncVaultJobInput = {
      name: f.name.trim(),
      remote_id: f.remote_id!,
      source_path: f.source_path.trim(),
      schedule_kind: f.schedule_kind,
      schedule_hours: f.schedule_kind === 'every_hours' ? Number(f.schedule_hours) : null,
      schedule_time: f.schedule_kind === 'daily' ? f.schedule_time : null,
      enabled: f.enabled,
      bwlimit: f.bwlimit.trim() === '' ? null : f.bwlimit.trim().toUpperCase(),
      max_bytes: f.cap.trim() === '' ? null : Math.max(1, Math.round(Number(f.cap) * unitBytes(f.capUnit))),
    }
    if (!editingJob) payload.slug = f.slug

    setJobSaving(true)
    setJobError(null)
    try {
      const res = editingJob
        ? await api.updateSyncVaultJob(editingJob.id, payload)
        : await api.createSyncVaultJob(payload)
      if (!mountedRef.current) return
      addNotification({ type: 'success', message: res.message })
      setJobOpen(false)
      refresh()
    } catch (err) {
      if (mountedRef.current) setJobError(apiError(err, 'Could not save the job.'))
    } finally {
      if (mountedRef.current) setJobSaving(false)
    }
  }

  const runNow = (job: SyncVaultOverviewJob) =>
    act(`run-${job.id}`, async () => {
      try {
        const res = await api.runSyncVaultJob(job.id)
        addNotification({ type: 'success', message: res.message })
      } catch (err) {
        addNotification({ type: 'error', message: apiError(err, 'Could not start the job.').message })
      }
      refresh()
    })

  const cancelRun = (job: SyncVaultOverviewJob) =>
    act(`cancel-${job.id}`, async () => {
      try {
        const res = await api.cancelSyncVaultJob(job.id)
        addNotification({ type: 'success', message: res.message })
      } catch (err) {
        addNotification({ type: 'error', message: apiError(err, 'Could not cancel the run.').message })
      }
      refresh()
    })

  const [removeJob, setRemoveJob] = useState<SyncVaultOverviewJob | null>(null)
  const [removeJobFiles, setRemoveJobFiles] = useState(false)
  const confirmRemoveJob = () => {
    const job = removeJob
    if (!job) return
    act(`remove-job-${job.id}`, async () => {
      try {
        const res = await api.deleteSyncVaultJob(job.id, removeJobFiles)
        addNotification({ type: 'success', message: res.message })
      } catch (err) {
        addNotification({ type: 'error', message: apiError(err, 'Could not remove the job.').message })
      }
      if (mountedRef.current) {
        setRemoveJob(null)
        setRemoveJobFiles(false)
      }
      refresh()
    })
  }

  // ---------------------------------------------------------------- log viewer
  const [logJobId, setLogJobId] = useState<number | null>(null)
  const [logTail, setLogTail] = useState<SyncVaultLogTail | null>(null)
  const [logError, setLogError] = useState<string | null>(null)
  const logJob = jobs.find((j) => j.id === logJobId) ?? null
  const logRunId = logJob?.latest_run?.id ?? null
  const logActive = !!logJob?.active

  useEffect(() => {
    if (logRunId === null) return
    let cancelled = false
    const load = async () => {
      try {
        const tail = await api.getSyncVaultRunLog(logRunId)
        if (!cancelled && mountedRef.current) {
          setLogTail(tail)
          setLogError(null)
        }
      } catch (err) {
        if (!cancelled && mountedRef.current) setLogError(apiError(err, 'Could not read the log.').message)
      }
    }
    load()
    if (!logActive) return () => {
      cancelled = true
    }
    const t = setInterval(load, LOG_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [logRunId, logActive])

  const openLog = (job: SyncVaultOverviewJob) => {
    setLogTail(null)
    setLogError(null)
    setLogJobId(job.id)
  }

  // ---------------------------------------------------------------- recently removed
  const [removedJob, setRemovedJob] = useState<SyncVaultOverviewJob | null>(null)
  const [removedGroups, setRemovedGroups] = useState<SyncVaultRemovedGroup[] | null>(null)
  const [removedError, setRemovedError] = useState<string | null>(null)
  const [restoredMessage, setRestoredMessage] = useState<string | null>(null)
  const [restoring, setRestoring] = useState<string | null>(null)

  const loadRemoved = async (job: SyncVaultOverviewJob) => {
    try {
      const groups = await api.listSyncVaultRemoved(job.id)
      if (mountedRef.current) {
        setRemovedGroups(groups)
        setRemovedError(null)
      }
    } catch (err) {
      if (mountedRef.current) setRemovedError(apiError(err, 'Could not list the removed files.').message)
    }
  }

  const openRemoved = (job: SyncVaultOverviewJob) => {
    setRemovedJob(job)
    setRemovedGroups(null)
    setRemovedError(null)
    setRestoredMessage(null)
    loadRemoved(job)
  }

  const restoreFile = async (stamp: string, path: string) => {
    if (!removedJob) return
    const key = `${stamp}/${path}`
    setRestoring(key)
    setRestoredMessage(null)
    try {
      const res = await api.restoreSyncVaultFile(removedJob.id, stamp, path)
      if (!mountedRef.current) return
      setRestoredMessage(res.message)
      addNotification({ type: 'success', message: res.message })
    } catch (err) {
      addNotification({ type: 'error', message: apiError(err, 'Could not restore the file.').message })
    } finally {
      if (mountedRef.current) setRestoring(null)
    }
  }

  // ---------------------------------------------------------------- render: storage
  const renderStorage = () => {
    if (!overview) return null
    const { disk, trash } = overview
    const free = disk.free_bytes
    const total = disk.total_bytes
    if (free === null || total === null || total <= 0) {
      return <p className="text-sm text-text-muted">{disk.message ?? 'Could not read the free disk space.'}</p>
    }
    const used = disk.used_bytes ?? Math.max(0, total - free)
    const critical = free < disk.floor_bytes
    const low = !critical && (free < LOW_FREE_BYTES || free < total * LOW_FREE_RATIO)
    const barColor = critical ? 'bg-desert-red' : low ? 'bg-desert-orange' : 'bg-desert-green'
    const pct = Math.min(100, Math.max(0, (used / total) * 100))
    return (
      <div className="space-y-3">
        {critical && (
          <Alert
            type="error"
            title="Syncs paused: disk almost full"
            message={`Less than ${formatBytes(disk.floor_bytes)} is free. Syncs start again once there is more room. Removing a job with its files frees space.`}
            variant="bordered"
          />
        )}
        <div
          className="h-4 w-full overflow-hidden rounded-full bg-surface-secondary border border-border-subtle"
          role="meter"
          aria-label="Vault disk space used"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={used}
        >
          <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="text-sm text-text-primary">
          <span className="font-medium">{formatBytes(used)}</span> used,{' '}
          <span className={`font-medium ${critical ? 'text-desert-red' : low ? 'text-desert-orange' : ''}`}>
            {formatBytes(free)} free
          </span>{' '}
          of {formatBytes(total)}
        </p>
        {low && <p className="text-sm text-desert-orange">Disk space is getting low.</p>}
        <p className="text-sm text-text-secondary">
          Recently removed files take {trash.complete ? '' : 'at least '}
          {formatBytes(trash.bytes)}. They are kept for 7 days.
        </p>
        {(overview.queue.running > 0 || overview.queue.queued > 0) && (
          <p className="text-sm text-text-secondary">
            {overview.queue.running} running, {overview.queue.queued} waiting.
          </p>
        )}
      </div>
    )
  }

  // ---------------------------------------------------------------- render: sources
  const renderSources = () => {
    if (!overview) return null
    if (remotes.length === 0) {
      return (
        <div className="text-center py-6">
          <p className="text-text-secondary mb-4">Add where your files live first.</p>
          <StyledButton variant="primary" icon="IconPlus" onClick={openAddSource}>
            Add a source
          </StyledButton>
        </div>
      )
    }
    return (
      <>
        <ul className="divide-y divide-border-subtle">
          {remotes.map((r) => {
            const badge = AUTH_BADGES[r.auth_state] ?? AUTH_BADGES.error
            const where =
              r.kind === 'smb'
                ? `//${r.host ?? ''}/${r.share ?? ''}`
                : r.kind === 'nextcloud' || r.kind === 'webdav'
                  ? r.url
                  : null
            return (
              <li key={r.id} className="py-4 flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-text-primary">{r.name}</span>
                    <Badge tone="gray">{KIND_LABELS[r.kind] ?? r.kind}</Badge>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                  </div>
                  {where && <p className="mt-1 text-sm text-text-muted font-mono break-all">{where}</p>}
                  {r.auth_state !== 'ok' && r.auth_message && (
                    <p className="mt-1 text-sm text-desert-red">{r.auth_message}</p>
                  )}
                  {r.auth_state === 'needs_signin' && !r.auth_message && (
                    <p className="mt-1 text-sm text-desert-orange">Sign in to finish setting up this source.</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2 shrink-0">
                  <StyledButton
                    variant="ghost"
                    size="sm"
                    icon="IconRefresh"
                    loading={busy === `test-${r.id}`}
                    disabled={busy !== null}
                    onClick={() => testSource(r)}
                  >
                    Test
                  </StyledButton>
                  {isOauthKind(r.kind) && (
                    <StyledButton
                      variant={r.auth_state === 'ok' ? 'ghost' : 'primary'}
                      size="sm"
                      icon="IconExternalLink"
                      onClick={() => openSignin(r)}
                    >
                      {r.auth_state === 'ok' ? 'Sign in again' : 'Sign in'}
                    </StyledButton>
                  )}
                  <StyledButton variant="ghost" size="sm" icon="IconPencil" onClick={() => openEditSource(r)}>
                    Edit
                  </StyledButton>
                  <StyledButton
                    variant="ghost"
                    size="sm"
                    icon="IconTrash"
                    disabled={busy !== null}
                    onClick={() => setRemoveSource(r)}
                  >
                    Remove
                  </StyledButton>
                </div>
              </li>
            )
          })}
        </ul>
        <div className="mt-4">
          <StyledButton variant="outline" icon="IconPlus" onClick={openAddSource}>
            Add a source
          </StyledButton>
        </div>
      </>
    )
  }

  // ---------------------------------------------------------------- render: jobs
  const renderLastRun = (job: SyncVaultOverviewJob) => {
    const run = job.latest_run
    if (!run) return <span className="text-text-muted">Never</span>
    const badge = RUN_BADGES[run.status] ?? { label: run.status, tone: 'gray' as Tone }
    const when = relativeTime(run.finished_at ?? run.started_at)
    return (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={badge.tone}>{badge.label}</Badge>
          {when && <span className="text-text-muted text-xs">{when}</span>}
        </div>
        {run.status === 'running' && statsLines[job.id] && (
          <p className="text-xs font-mono text-text-secondary break-all">{statsLines[job.id]}</p>
        )}
        {run.error_summary && run.status !== 'success' && (
          <p className="text-xs text-text-secondary">{run.error_summary}</p>
        )}
        {job.consecutive_failures >= 3 && (
          <p className="text-xs text-desert-orange">Failed {job.consecutive_failures} times in a row.</p>
        )}
      </div>
    )
  }

  const renderJobs = () => {
    if (!overview) return null
    const addDisabled = remotes.length === 0
    const addButton = (
      <StyledButton
        variant={jobs.length === 0 ? 'primary' : 'outline'}
        icon="IconPlus"
        onClick={openAddJob}
        disabled={addDisabled}
        aria-describedby={addDisabled ? 'sv-add-job-reason' : undefined}
      >
        Add a job
      </StyledButton>
    )
    const reason = addDisabled && (
      <p id="sv-add-job-reason" className="mt-2 text-sm text-text-muted">
        Add a source first.
      </p>
    )
    if (jobs.length === 0) {
      return (
        <div className="text-center py-6">
          <p className="text-text-secondary mb-4">No jobs yet.</p>
          {addButton}
          {reason}
        </div>
      )
    }
    return (
      <>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-left text-text-secondary border-b border-border-subtle">
                <th className="py-2 pr-4 font-medium">Name</th>
                <th className="py-2 pr-4 font-medium">From</th>
                <th className="py-2 pr-4 font-medium">Folder here</th>
                <th className="py-2 pr-4 font-medium">Schedule</th>
                <th className="py-2 pr-4 font-medium">Last run</th>
                <th className="py-2 pr-4 font-medium">Size</th>
                <th className="py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {jobs.map((job) => {
                const status = job.latest_run?.status
                const running = status === 'running' || status === 'queued'
                return (
                  <tr key={job.id} className="align-top">
                    <td className="py-3 pr-4">
                      <span className="font-medium text-text-primary">{job.name}</span>
                      {!job.enabled && (
                        <div className="mt-1">
                          <Badge tone="gray">Paused</Badge>
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-4 text-text-primary">
                      {job.remote_name ?? <span className="text-desert-red">Missing source</span>}
                      <div className="text-xs text-text-muted font-mono break-all">
                        {job.source_path ? `/${job.source_path.replace(/^\/+/, '')}` : 'Everything'}
                      </div>
                    </td>
                    <td className="py-3 pr-4 font-mono text-text-primary break-all">vault/{job.slug}</td>
                    <td className="py-3 pr-4 text-text-primary">
                      {scheduleText(job)}
                      {job.enabled && job.schedule_kind !== 'manual' && job.next_run_at && (
                        <div className="text-xs text-text-muted">Next: {dateTime(job.next_run_at)}</div>
                      )}
                    </td>
                    <td className="py-3 pr-4 min-w-48">{renderLastRun(job)}</td>
                    <td className="py-3 pr-4 text-text-primary whitespace-nowrap">
                      {formatBytes(job.size_bytes)}
                      <div className="text-xs text-text-muted">{job.file_count.toLocaleString()} files</div>
                    </td>
                    <td className="py-3">
                      <div className="flex flex-wrap gap-1 min-w-56">
                        {running ? (
                          <StyledButton
                            variant="outline"
                            size="sm"
                            icon="IconPlayerStop"
                            loading={busy === `cancel-${job.id}`}
                            disabled={busy !== null}
                            onClick={() => cancelRun(job)}
                          >
                            Cancel
                          </StyledButton>
                        ) : (
                          <StyledButton
                            variant="primary"
                            size="sm"
                            icon="IconPlayerPlay"
                            loading={busy === `run-${job.id}`}
                            disabled={busy !== null}
                            onClick={() => runNow(job)}
                          >
                            Run now
                          </StyledButton>
                        )}
                        <StyledButton variant="ghost" size="sm" icon="IconPencil" onClick={() => openEditJob(job)}>
                          Edit
                        </StyledButton>
                        <StyledButton
                          variant="ghost"
                          size="sm"
                          icon="IconLogs"
                          disabled={!job.latest_run}
                          onClick={() => openLog(job)}
                        >
                          View log
                        </StyledButton>
                        <StyledButton variant="ghost" size="sm" icon="IconFolderOpen" onClick={() => openRemoved(job)}>
                          Recently removed
                        </StyledButton>
                        <StyledButton
                          variant="ghost"
                          size="sm"
                          icon="IconTrash"
                          disabled={busy !== null || running}
                          title={running ? 'Cancel the run first' : undefined}
                          onClick={() => {
                            setRemoveJobFiles(false)
                            setRemoveJob(job)
                          }}
                        >
                          Remove
                        </StyledButton>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-4">
          {addButton}
          {reason}
        </div>
      </>
    )
  }

  // ---------------------------------------------------------------- render: modals
  const fieldError = (err: ApiError | null, ...fields: string[]) => !!err?.field && fields.includes(err.field)

  const sourceIsOauth = isOauthKind(sourceForm.kind)
  const renderSourceModal = () => (
    <StyledModal
      open={sourceOpen}
      title={editingSource ? `Edit ${editingSource.name}` : 'Add a source'}
      onClose={closeSource}
      onCancel={closeSource}
      onConfirm={saveSource}
      confirmText={!editingSource && sourceIsOauth ? 'Save and sign in' : 'Save'}
      confirmVariant="primary"
      confirmLoading={sourceSaving}
    >
      <form
        className="text-left space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          saveSource()
        }}
      >
        <Select<SyncVaultRemoteKind>
          name="sv-kind"
          label="Kind"
          value={sourceForm.kind}
          onChange={(k) => updateSource('kind', k)}
          options={KIND_OPTIONS}
          disabled={!!editingSource}
          helpText={editingSource ? 'The kind of a source cannot be changed.' : undefined}
        />
        <Input
          name="sv-name"
          label="Name"
          helpText="A short name you will recognise, for example Family Nextcloud."
          value={sourceForm.name}
          maxLength={60}
          autoComplete="off"
          error={fieldError(sourceError, 'name')}
          onChange={(e) => updateSource('name', e.target.value)}
        />
        {(sourceForm.kind === 'nextcloud' || sourceForm.kind === 'webdav') && (
          <>
            <Input
              name="sv-url"
              label={sourceForm.kind === 'nextcloud' ? 'Server address' : 'WebDAV address'}
              helpText={
                sourceForm.kind === 'nextcloud'
                  ? 'For example https://cloud.example.com. The WebDAV path is filled in for you.'
                  : 'The full WebDAV address, for example https://dav.example.com/files.'
              }
              placeholder="https://"
              value={sourceForm.url}
              autoComplete="off"
              spellCheck={false}
              error={fieldError(sourceError, 'url')}
              onChange={(e) => updateSource('url', e.target.value)}
            />
            <Input
              name="sv-username"
              label={sourceForm.kind === 'nextcloud' ? 'User name' : 'User name (if needed)'}
              value={sourceForm.username}
              autoComplete="off"
              error={fieldError(sourceError, 'username')}
              onChange={(e) => updateSource('username', e.target.value)}
            />
          </>
        )}
        {sourceForm.kind === 'smb' && (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Input
                name="sv-host"
                label="Server"
                helpText="Host name or IP address, for example 192.168.1.20."
                value={sourceForm.host}
                autoComplete="off"
                spellCheck={false}
                error={fieldError(sourceError, 'host')}
                onChange={(e) => updateSource('host', e.target.value)}
              />
              <Input
                name="sv-share"
                label="Share"
                helpText="Just the share name, without slashes."
                value={sourceForm.share}
                autoComplete="off"
                error={fieldError(sourceError, 'share')}
                onChange={(e) => updateSource('share', e.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Input
                name="sv-username"
                label="User name"
                value={sourceForm.username}
                autoComplete="off"
                error={fieldError(sourceError, 'username')}
                onChange={(e) => updateSource('username', e.target.value)}
              />
              <Input
                name="sv-domain"
                label="Domain (optional)"
                placeholder="Leave empty if unsure"
                value={sourceForm.domain}
                autoComplete="off"
                error={fieldError(sourceError, 'domain')}
                onChange={(e) => updateSource('domain', e.target.value)}
              />
            </div>
          </>
        )}
        {!sourceIsOauth && (
          <div>
            <label htmlFor="sv-password" className="block text-base/6 font-medium text-text-primary">
              Password
            </label>
            <p id="sv-password-help" className="mt-1 text-sm text-text-muted">
              {editingSource?.secret_set
                ? 'A password is stored. Leave this empty to keep it.'
                : 'The password is stored on this device only and never shown again.'}
              {sourceForm.kind === 'nextcloud' && ' An app password from Nextcloud security settings works best.'}
            </p>
            <input
              id="sv-password"
              name="sv-password"
              type="password"
              value={sourceForm.password}
              autoComplete="new-password"
              spellCheck={false}
              aria-describedby="sv-password-help"
              placeholder={editingSource?.secret_set ? 'Stored; leave blank to keep' : 'Password'}
              onChange={(e) => updateSource('password', e.target.value)}
              className={`mt-1.5 ${FIELD_INPUT_CLASS} ${fieldError(sourceError, 'password') ? '!border-red-500' : ''}`}
            />
          </div>
        )}
        {sourceIsOauth && !editingSource && (
          <p className="text-sm text-text-secondary">
            After saving, you sign in to {VENDOR[sourceForm.kind]} in a new browser tab. This device only
            reads your files; it never changes them.
          </p>
        )}
        {sourceError && (
          <p role="alert" className="text-sm text-desert-red">
            {sourceError.message}
          </p>
        )}
      </form>
    </StyledModal>
  )

  const renderSigninModal = () => {
    const s = signin
    const kind = s?.remote.kind ?? 'onedrive'
    const canSubmit =
      !!s && signinPaste.trim() !== '' && s.phase !== 'submitting' && s.phase !== 'starting'
    const lineColor =
      s?.phase === 'done'
        ? 'text-desert-green'
        : s?.phase === 'failed' || s?.phase === 'start_failed'
          ? 'text-desert-red'
          : 'text-text-secondary'
    return (
      <StyledModal
        open={!!s}
        title={s ? `Sign in: ${s.remote.name}` : 'Sign in'}
        onClose={closeSignin}
        onCancel={closeSignin}
        cancelText={s?.phase === 'done' ? 'Done' : 'Close'}
        onConfirm={s?.phase === 'done' ? undefined : submitSignin}
        confirmText="Submit"
        confirmVariant="primary"
        confirmDisabled={!canSubmit}
        confirmLoading={s?.phase === 'submitting'}
      >
        {s && (
          <div className="text-left space-y-4">
            <ol className="list-decimal pl-5 space-y-2 text-sm text-text-primary">
              <li>
                <span className="block mb-2">
                  Open the {VENDOR[kind]} sign-in page and allow access. Sign in on your computer.
                </span>
                {s.url ? (
                  <a
                    href={s.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center rounded-md bg-desert-green px-3 py-2 text-sm font-semibold text-white hover:bg-btn-green-hover"
                  >
                    Open the sign-in page
                  </a>
                ) : (
                  <span className="text-text-muted">
                    {s.phase === 'starting' ? 'Getting the link…' : 'No link available.'}
                  </span>
                )}
              </li>
              <li>
                Sign in on your computer, then copy the address you land on and paste it here. The page
                will not load; that is expected. The address starts with http://127.0.0.1:53682/.
              </li>
            </ol>
            {s.hint && <p className="text-xs text-text-muted">{s.hint}</p>}
            <div>
              <label htmlFor="sv-signin-paste" className="block text-sm font-medium text-text-primary">
                Address (or token)
              </label>
              <input
                id="sv-signin-paste"
                name="sv-signin-paste"
                type="password"
                value={signinPaste}
                autoComplete="off"
                spellCheck={false}
                placeholder="http://127.0.0.1:53682/?code=…"
                onChange={(e) => setSigninPaste(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmit) {
                    e.preventDefault()
                    submitSignin()
                  }
                }}
                className={`mt-1.5 ${FIELD_INPUT_CLASS} font-mono`}
                disabled={s.phase === 'done'}
              />
              <p className="mt-2 text-xs text-text-muted">
                If that does not work: on a computer with rclone installed, run{' '}
                <span className="font-mono">{`rclone authorize "${kind}"`}</span>, sign in, and paste the token it
                prints (the part in curly braces) into this box instead.
              </p>
            </div>
            <p role="status" aria-live="polite" className={`text-sm ${lineColor}`}>
              {s.line}
            </p>
          </div>
        )}
      </StyledModal>
    )
  }

  const scheduleOptions: { value: SyncVaultScheduleKind; label: string }[] = [
    { value: 'manual', label: 'Manual (only when you press Run now)' },
    { value: 'every_hours', label: 'Every N hours' },
    { value: 'daily', label: 'Daily at a set time' },
  ]

  const renderJobModal = () => (
    <StyledModal
      open={jobOpen}
      title={editingJob ? `Edit ${editingJob.name}` : 'Add a job'}
      onClose={() => setJobOpen(false)}
      onCancel={() => setJobOpen(false)}
      onConfirm={saveJob}
      confirmText="Save"
      confirmVariant="primary"
      confirmLoading={jobSaving}
    >
      <form
        className="text-left space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          saveJob()
        }}
      >
        <Input
          name="sv-job-name"
          label="Name"
          value={jobForm.name}
          maxLength={80}
          autoComplete="off"
          error={fieldError(jobError, 'name')}
          onChange={(e) => changeJobName(e.target.value)}
        />
        <div>
          <Input
            name="sv-job-slug"
            label="Folder name on this device"
            helpText={
              editingJob
                ? 'The folder name cannot be changed. Create a new job instead.'
                : 'Lowercase letters, digits and dashes. Files are copied to vault/<this name>.'
            }
            value={jobForm.slug}
            maxLength={48}
            autoComplete="off"
            spellCheck={false}
            disabled={!!editingJob}
            error={!editingJob && (!!liveSlugProblem || fieldError(jobError, 'slug'))}
            aria-describedby="sv-job-slug-status"
            onChange={(e) => setJobForm((f) => ({ ...f, slug: e.target.value, slugTouched: true }))}
          />
          {!editingJob && (
            <p
              id="sv-job-slug-status"
              aria-live="polite"
              className={`mt-1 text-sm ${liveSlugProblem ? 'text-desert-red' : 'text-text-muted'}`}
            >
              {liveSlugProblem ?? (jobForm.slug ? `Files go to vault/${jobForm.slug}` : '')}
            </p>
          )}
        </div>
        <Select<number | null>
          name="sv-job-remote"
          label="Source"
          value={jobForm.remote_id}
          onChange={(v) => updateJob('remote_id', v)}
          options={remotes.map((r) => ({ value: r.id, label: `${r.name} (${KIND_LABELS[r.kind] ?? r.kind})` }))}
          placeholder="Choose a source"
          error={fieldError(jobError, 'remote_id')}
        />
        <Input
          name="sv-job-path"
          label={
            remotes.find((r) => r.id === jobForm.remote_id)?.kind === 'smb'
              ? 'Folder inside the share'
              : 'Folder on the source'
          }
          helpText={
            remotes.find((r) => r.id === jobForm.remote_id)?.kind === 'smb'
              ? 'Leave empty for the whole share, or name a folder inside it, for example Taxes.'
              : 'Leave empty to copy everything, or name a folder, for example Photos or Shared/Family.'
          }
          value={jobForm.source_path}
          autoComplete="off"
          spellCheck={false}
          error={fieldError(jobError, 'source_path')}
          onChange={(e) => updateJob('source_path', e.target.value)}
        />
        <fieldset>
          <legend className="block text-base/6 font-medium text-text-primary">When it runs</legend>
          <div className="mt-2 space-y-3">
            {scheduleOptions.map((opt) => (
              <div key={opt.value} className="flex flex-wrap items-center gap-3">
                <label htmlFor={`sv-sched-${opt.value}`} className="flex items-center gap-2 cursor-pointer">
                  <input
                    id={`sv-sched-${opt.value}`}
                    type="radio"
                    name="sv-schedule"
                    value={opt.value}
                    checked={jobForm.schedule_kind === opt.value}
                    onChange={() => updateJob('schedule_kind', opt.value)}
                    className="accent-desert-green"
                  />
                  <span className="text-sm text-text-primary">{opt.label}</span>
                </label>
                {opt.value === 'every_hours' && jobForm.schedule_kind === 'every_hours' && (
                  <label className="flex items-center gap-2 text-sm text-text-primary">
                    every
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={168}
                      step={1}
                      aria-label="Hours between runs"
                      value={jobForm.schedule_hours}
                      onChange={(e) => updateJob('schedule_hours', e.target.value)}
                      className={`${FIELD_INPUT_CLASS} !w-24`}
                    />
                    hours (1 to 168)
                  </label>
                )}
                {opt.value === 'daily' && jobForm.schedule_kind === 'daily' && (
                  <label className="flex items-center gap-2 text-sm text-text-primary">
                    at
                    <input
                      type="time"
                      aria-label="Time of day"
                      value={jobForm.schedule_time}
                      onChange={(e) => updateJob('schedule_time', e.target.value)}
                      className={`${FIELD_INPUT_CLASS} !w-32`}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>
        </fieldset>
        <label htmlFor="sv-job-enabled" className="flex items-start gap-3 cursor-pointer">
          <input
            id="sv-job-enabled"
            type="checkbox"
            checked={jobForm.enabled}
            onChange={(e) => updateJob('enabled', e.target.checked)}
            className="mt-1 accent-desert-green"
          />
          <span>
            <span className="block text-sm font-medium text-text-primary">Run on its schedule</span>
            <span className="block text-sm text-text-muted">Untick to pause the schedule. Run now still works.</span>
          </span>
        </label>
        <div>
          <label htmlFor="sv-job-cap" className="block text-base/6 font-medium text-text-primary">
            Size cap (optional)
          </label>
          <p className="mt-1 text-sm text-text-muted">
            The job does not run when the source is bigger than this. Leave empty for no cap.
          </p>
          <div className="mt-1.5 flex gap-2">
            <input
              id="sv-job-cap"
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
              value={jobForm.cap}
              onChange={(e) => updateJob('cap', e.target.value)}
              placeholder="No cap"
              className={`${FIELD_INPUT_CLASS} flex-1 ${fieldError(jobError, 'max_bytes') ? '!border-red-500' : ''}`}
            />
            <Select<SizeUnit>
              name="sv-job-cap-unit"
              label="Unit"
              labelClassName="sr-only"
              containerClassName="!mt-0"
              className="w-24"
              value={jobForm.capUnit}
              onChange={(u) => updateJob('capUnit', u)}
              options={SIZE_UNITS.map((u) => ({ value: u.value, label: u.label }))}
            />
          </div>
        </div>
        <Input
          name="sv-job-bwlimit"
          label="Bandwidth limit (optional)"
          helpText="For example 2M for about 2 MB per second, or 500K. Leave empty for no limit."
          value={jobForm.bwlimit}
          autoComplete="off"
          spellCheck={false}
          placeholder="No limit"
          error={fieldError(jobError, 'bwlimit')}
          onChange={(e) => updateJob('bwlimit', e.target.value)}
        />
        {jobError && (
          <p role="alert" className="text-sm text-desert-red">
            {jobError.message}
          </p>
        )}
      </form>
    </StyledModal>
  )

  const renderLogModal = () => (
    <StyledModal
      open={logJobId !== null}
      title={logJob ? `Log: ${logJob.name}` : 'Log'}
      onClose={() => setLogJobId(null)}
      onCancel={() => setLogJobId(null)}
      cancelText="Close"
      large
    >
      <div className="text-left space-y-2">
        {logActive && <p className="text-sm text-text-muted">Running. This log refreshes every {LOG_REFRESH_MS / 1000} seconds.</p>}
        {logError && <p className="text-sm text-desert-red">{logError}</p>}
        {!logTail && !logError && <p className="text-sm text-text-muted">Loading the log…</p>}
        {logTail && (
          <>
            {logTail.truncated && <p className="text-xs text-text-muted">Showing the last {logTail.lines.length} lines.</p>}
            <pre className="max-h-[60vh] overflow-auto rounded-md bg-surface-secondary border border-border-subtle p-3 text-xs font-mono text-text-primary whitespace-pre-wrap break-all">
              {logTail.lines.length > 0 ? logTail.lines.join('\n') : 'The log is empty.'}
            </pre>
          </>
        )}
      </div>
    </StyledModal>
  )

  const renderRemovedModal = () => (
    <StyledModal
      open={removedJob !== null}
      title={removedJob ? `Recently removed: ${removedJob.name}` : 'Recently removed'}
      onClose={() => setRemovedJob(null)}
      onCancel={() => setRemovedJob(null)}
      cancelText="Close"
      large
    >
      <div className="text-left space-y-4">
        <p className="text-sm text-text-secondary">
          Files that disappeared from the source are kept here for 7 days. Restore puts a copy in the
          Restored folder (vault/_restored), so the next sync does not remove it again.
        </p>
        {restoredMessage && <Alert type="success" title="File restored" message={restoredMessage} variant="bordered" />}
        {removedError && <p className="text-sm text-desert-red">{removedError}</p>}
        {!removedGroups && !removedError && <p className="text-sm text-text-muted">Loading…</p>}
        {removedGroups && removedGroups.length === 0 && (
          <p className="text-sm text-text-muted">Nothing was removed in the last 7 days.</p>
        )}
        {removedGroups?.map((g) => {
          const total = g.files.reduce((sum, f) => sum + f.size, 0)
          return (
            <section key={g.stamp} className="border border-border-subtle rounded-md">
              <h4 className="px-3 py-2 bg-surface-secondary text-sm font-medium text-text-primary">
                {dateTime(g.deleted_at) ?? g.stamp}
                <span className="font-normal text-text-muted">
                  {' '}
                  · {g.files.length} {g.files.length === 1 ? 'file' : 'files'}, {formatBytes(total)}
                </span>
              </h4>
              <ul className="divide-y divide-border-subtle max-h-72 overflow-auto">
                {g.files.map((f) => {
                  const key = `${g.stamp}/${f.path}`
                  return (
                    <li key={key} className="px-3 py-2 flex items-center justify-between gap-3">
                      <span className="text-sm font-mono text-text-primary break-all">{f.path}</span>
                      <span className="flex items-center gap-3 shrink-0">
                        <span className="text-xs text-text-muted whitespace-nowrap">{formatBytes(f.size)}</span>
                        <StyledButton
                          variant="ghost"
                          size="sm"
                          icon="IconRefresh"
                          loading={restoring === key}
                          disabled={restoring !== null}
                          onClick={() => restoreFile(g.stamp, f.path)}
                        >
                          Restore
                        </StyledButton>
                      </span>
                    </li>
                  )
                })}
              </ul>
              {g.truncated && (
                <p className="px-3 py-2 text-xs text-text-muted">Only the first {g.files.length} files are listed.</p>
              )}
            </section>
          )
        })}
      </div>
    </StyledModal>
  )

  const renderRemoveModals = () => (
    <>
      <StyledModal
        open={removeSource !== null}
        title={removeSource ? `Remove ${removeSource.name}?` : 'Remove source?'}
        onClose={() => setRemoveSource(null)}
        onCancel={() => setRemoveSource(null)}
        onConfirm={confirmRemoveSource}
        confirmText="Remove"
        confirmVariant="danger"
        confirmLoading={!!removeSource && busy === `remove-source-${removeSource.id}`}
      >
        <p className="text-sm text-text-secondary">
          The stored password or sign-in for this source is deleted. Files already copied stay on this device.
          A source that a job still uses cannot be removed.
        </p>
      </StyledModal>
      <StyledModal
        open={removeJob !== null}
        title={removeJob ? `Remove ${removeJob.name}?` : 'Remove job?'}
        onClose={() => setRemoveJob(null)}
        onCancel={() => setRemoveJob(null)}
        onConfirm={confirmRemoveJob}
        confirmText={removeJobFiles ? 'Remove job and files' : 'Remove job'}
        confirmVariant="danger"
        confirmLoading={!!removeJob && busy === `remove-job-${removeJob.id}`}
      >
        <div className="text-left space-y-3">
          <p className="text-sm text-text-secondary">
            The job stops running. Unless you tick the box, the copied files stay in{' '}
            <span className="font-mono">vault/{removeJob?.slug}</span>.
          </p>
          <label htmlFor="sv-remove-files" className="flex items-start gap-3 cursor-pointer">
            <input
              id="sv-remove-files"
              type="checkbox"
              checked={removeJobFiles}
              onChange={(e) => setRemoveJobFiles(e.target.checked)}
              className="mt-1 accent-desert-red"
            />
            <span className="text-sm text-text-primary">
              Also delete the copied files, Recently removed and restored files for this job. This cannot be
              undone.
            </span>
          </label>
        </div>
      </StyledModal>
    </>
  )

  // ---------------------------------------------------------------- page
  return (
    <SettingsLayout>
      <Head title="Sync Vault" />
      <div className="xl:pl-72 w-full">
        <main className="px-6 lg:px-12 py-6 lg:py-8">
          <div className="mb-8">
            <h1 className="text-4xl font-bold text-desert-green mb-2">Sync Vault</h1>
            <p className="text-text-secondary">
              Keep a copy of your files from Nextcloud, a Windows share, OneDrive, Dropbox or Google Drive on
              this device, so you still have them when the internet or the service is down. This device only
              reads from your sources; it never changes them.
            </p>
          </div>

          {!overview && !overviewFailed && <p className="text-sm text-text-muted mb-6">Loading…</p>}
          {overviewFailed && (
            <p className="text-sm text-text-muted mb-6" role="status">
              Sync Vault status is unavailable right now. Retrying every {pollMs / 1000} seconds.
            </p>
          )}

          {/* ------------------------------------------------ Storage */}
          <StyledSectionHeader title="Storage" className="mb-4" />
          <section
            aria-live="polite"
            aria-label="Vault disk space"
            className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8"
          >
            {overview ? renderStorage() : <p className="text-sm text-text-muted">Waiting for the disk status.</p>}
          </section>

          {/* ------------------------------------------------ Sources */}
          <StyledSectionHeader title="Sources" className="mb-4" />
          <section className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8">
            {overview ? renderSources() : <p className="text-sm text-text-muted">Waiting for the source list.</p>}
          </section>

          {/* ------------------------------------------------ Jobs */}
          <StyledSectionHeader title="Sync jobs" className="mb-4" />
          <section
            aria-label="Sync jobs"
            className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8"
          >
            {overview ? renderJobs() : <p className="text-sm text-text-muted">Waiting for the job list.</p>}
          </section>

          {renderSourceModal()}
          {renderSigninModal()}
          {renderJobModal()}
          {renderLogModal()}
          {renderRemovedModal()}
          {renderRemoveModals()}
        </main>
      </div>
    </SettingsLayout>
  )
}
