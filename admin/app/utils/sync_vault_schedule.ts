import type { SyncVaultScheduleFields } from '../../types/sync-vault.js'

/**
 * Sync Vault (JustInCase fork): when a job runs next.
 *
 * Time zone assumption: "daily at HH:MM" means the device's local wall-clock
 * time (the container's TZ, as for the update window in update_window.ts). The
 * next daily run is built with the local-time Date constructor
 * (`new Date(y, m, d, h, min)`), never by adding 24 hours, so it lands on HH:MM
 * on both sides of a DST change. A time that does not exist on the change day
 * (02:30 when clocks jump from 02:00 to 03:00) is moved forward by the
 * constructor (to 03:30); a time that occurs twice resolves to its first
 * occurrence. `every_hours` counts real elapsed hours, so DST does not affect it.
 */

export const MIN_SCHEDULE_HOURS = 1
export const MAX_SCHEDULE_HOURS = 168

const HOUR_MS = 3_600_000

/** Parse `HH:MM` (24-hour) into [hours, minutes], or null when malformed. */
export function parseScheduleTime(hhmm: unknown): [number, number] | null {
  if (typeof hhmm !== 'string') return null
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm)
  return m ? [Number(m[1]), Number(m[2])] : null
}

/**
 * The next time this job should run after `now`, or null when it is never
 * scheduled: manual, disabled, or a malformed hours/time value.
 *
 * - every_hours: now + schedule_hours hours.
 * - daily: the next HH:MM local time strictly after now (today if still ahead,
 *   otherwise tomorrow).
 */
export function computeNextRun(job: SyncVaultScheduleFields, now: Date): Date | null {
  if (!job.enabled) return null
  switch (job.schedule_kind) {
    case 'every_hours': {
      const h = job.schedule_hours
      if (!Number.isInteger(h) || h! < MIN_SCHEDULE_HOURS || h! > MAX_SCHEDULE_HOURS) return null
      return new Date(now.getTime() + h! * HOUR_MS)
    }
    case 'daily': {
      const t = parseScheduleTime(job.schedule_time)
      if (!t) return null
      const [hh, mm] = t
      const y = now.getFullYear()
      const mo = now.getMonth()
      const d = now.getDate()
      const today = new Date(y, mo, d, hh, mm, 0, 0)
      if (today.getTime() > now.getTime()) return today
      // Day + 1 through the constructor: rolls over month and year ends and keeps HH:MM across DST.
      return new Date(y, mo, d + 1, hh, mm, 0, 0)
    }
    default:
      return null
  }
}

/** True when an enabled, scheduled job's next_run_at has arrived. */
export function isDue(job: SyncVaultScheduleFields, now: Date): boolean {
  if (!job.enabled || job.schedule_kind === 'manual') return false
  const next = job.next_run_at
  if (!(next instanceof Date) || Number.isNaN(next.getTime())) return false
  return next.getTime() <= now.getTime()
}
