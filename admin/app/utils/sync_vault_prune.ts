import { parseStamp } from './sync_vault_paths.js'

/**
 * Sync Vault (JustInCase fork): which per-run trash folders have expired.
 *
 * Trash folders are named by their run's start time (formatStamp), so expiry
 * goes by the name, not by file times: a trashed file keeps its original
 * modification time, which can be years old. Anything that does not parse as a
 * stamp is skipped, so it is never deleted.
 */

export const TRASH_RETENTION_DAYS = 7

/**
 * The stamps strictly older than `days` days before `now`, oldest first, without
 * duplicates. The cutoff is `days` calendar days back in local wall-clock time
 * (same hour and minute), so a DST change inside the window does not shift it.
 * A stamp exactly at the cutoff is kept. `days` below 1 or not an integer
 * returns nothing, so a bad setting can never purge the current run.
 */
export function listExpiredStamps(
  stamps: readonly string[],
  now: Date,
  days: number = TRASH_RETENTION_DAYS
): string[] {
  if (!Number.isInteger(days) || days < 1) return []
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return []
  const cutoff = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - days,
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    now.getMilliseconds()
  ).getTime()

  const expired = new Map<string, number>()
  for (const s of stamps) {
    const date = parseStamp(s)
    if (date && date.getTime() < cutoff) expired.set(s, date.getTime())
  }
  return [...expired.entries()].sort((a, b) => a[1] - b[1]).map(([s]) => s)
}
