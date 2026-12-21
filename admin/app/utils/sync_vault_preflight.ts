import type { SyncVaultPreflightInput, SyncVaultPreflightResult } from '../../types/sync-vault.js'

/**
 * Sync Vault (JustInCase fork): the checks made before a sync container starts,
 * and the --max-delete value.
 *
 * Rules, in this order (the first that fails is reported):
 *   1. disk_floor:   free bytes below the floor (MIN_FREE_BYTES, 5 GiB).
 *   2. needs_space:  source bytes + floor > free bytes + current folder size.
 *   3. over_cap:     the job has a cap and the source is bigger than it.
 *   4. source_empty: the source has no files while the folder already has some
 *                    (a revoked share looks like this); skipped on "Run anyway".
 * Each limit itself passes: exactly at the floor, exactly enough space or
 * exactly at the cap is allowed. Unreadable numbers refuse the run.
 */

/** Same value as MIN_FREE_BYTES in image_disk_preflight.ts (not imported: that module loads the logger). */
export const SYNC_VAULT_FLOOR_BYTES = 5 * 1024 * 1024 * 1024
export const MIN_MAX_DELETE = 100

/** Binary units with plain labels, one decimal: 5 GiB reads "5.0 GB". */
export function formatSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes)
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return i === 0 ? `${Math.round(value)} bytes` : `${value.toFixed(1)} ${units[i]}`
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

export function evaluatePreflight(input: SyncVaultPreflightInput): SyncVaultPreflightResult {
  const { freeBytes, floorBytes, sourceBytes, sourceCount, folderBytes, folderCount } = input
  const maxBytes = input.maxBytes ?? null

  if (!isCount(freeBytes) || !isCount(floorBytes)) {
    return { ok: false, reason: 'disk_floor', message: 'Could not read the free disk space.' }
  }
  if (freeBytes < floorBytes) {
    return {
      ok: false,
      reason: 'disk_floor',
      message: `Not enough free space: ${formatSize(freeBytes)} free, syncs need at least ${formatSize(floorBytes)}.`,
    }
  }
  if (
    !isCount(sourceBytes) ||
    !isCount(sourceCount) ||
    !isCount(folderBytes) ||
    !isCount(folderCount)
  ) {
    return {
      ok: false,
      reason: 'needs_space',
      message: 'Could not measure the source or the folder.',
    }
  }
  if (sourceBytes + floorBytes > freeBytes + folderBytes) {
    return {
      ok: false,
      reason: 'needs_space',
      message: `Needs about ${formatSize(sourceBytes)}, ${formatSize(freeBytes)} free.`,
    }
  }
  if (maxBytes !== null && Number.isFinite(maxBytes) && sourceBytes > maxBytes) {
    return {
      ok: false,
      reason: 'over_cap',
      message: `Source is ${formatSize(sourceBytes)}, over this job's cap of ${formatSize(maxBytes)}.`,
    }
  }
  if (!input.allowEmptySource && sourceCount === 0 && folderCount > 0) {
    return {
      ok: false,
      reason: 'source_empty',
      message: 'Source looks empty, but the copy has files. Nothing was changed.',
    }
  }
  return { ok: true }
}

/** --max-delete for a run: max(100, 25% of the last file count, rounded down). */
export function maxDeleteFor(lastFileCount: number | null | undefined): number {
  if (typeof lastFileCount !== 'number' || !Number.isFinite(lastFileCount) || lastFileCount < 0) {
    return MIN_MAX_DELETE
  }
  return Math.max(MIN_MAX_DELETE, Math.floor(lastFileCount * 0.25))
}
