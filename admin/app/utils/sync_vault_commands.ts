import type { SyncVaultCommand, SyncVaultCommandJob } from '../../types/sync-vault.js'
import {
  RESTORED_DIR_NAME,
  TRASH_DIR_NAME,
  VAULT_MOUNT,
  isPathUnder,
  isStamp,
  validateRestorePath,
  validateSlug,
  validateSourcePath,
} from './sync_vault_paths.js'

/**
 * Sync Vault (JustInCase fork): rclone argv builders.
 *
 * Each builder returns an argv array (never a shell string) whose first element
 * is the rclone subcommand, followed by `--config /config/rclone.conf`. The
 * builders take job fields, never a destination path: the source is always
 * `<section>:<source_path>` (SMB: `<section>:<share>/<source_path>`, with a
 * first folder equal to the share dropped, see sourceRemotePath) and every write lands under /vault/<slug>,
 * /vault/.trash/<slug> or /vault/_restored/<slug>, so input cannot reverse the
 * direction or point a write elsewhere. Invalid input throws; a bad row is a
 * bug or tampering, not something to run anyway.
 */

/** Config path inside the rclone container (per-run directory bound at /config). */
export const RCLONE_CONFIG_PATH = '/config/rclone.conf'
/** Log directory inside the rclone container. */
export const RCLONE_LOG_DIR = '/logs'

export const SECTION_PATTERN = /^jic_\d+$/
export const BWLIMIT_PATTERN = /^\d+[KMG]?$/

const LOCAL_ONLY: ReadonlySet<SyncVaultCommand> = new Set(['post_size', 'prune', 'restore'])

/**
 * True for commands that only touch /vault: the runner starts them with
 * NetworkMode 'none' and no config bind.
 */
export function isLocalOnly(command: SyncVaultCommand): boolean {
  return LOCAL_ONLY.has(command)
}

/** True when `bwlimit` is a value rclone accepts here (`^\d+[KMG]?$`). */
export function isValidBwlimit(bwlimit: unknown): bwlimit is string {
  return typeof bwlimit === 'string' && BWLIMIT_PATTERN.test(bwlimit)
}

function assertSection(section: string): void {
  if (typeof section !== 'string' || !SECTION_PATTERN.test(section)) {
    throw new Error(`Sync Vault: invalid rclone section ${JSON.stringify(section)}`)
  }
}

function assertSlug(slug: string): void {
  if (validateSlug(slug) !== null)
    throw new Error(`Sync Vault: invalid slug ${JSON.stringify(slug)}`)
}

function assertStamp(stamp: string): void {
  if (!isStamp(stamp)) throw new Error(`Sync Vault: invalid stamp ${JSON.stringify(stamp)}`)
}

function assertSourcePath(p: string): void {
  if (validateSourcePath(p) !== null) throw new Error('Sync Vault: invalid source path')
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Sync Vault: ${label} must be a positive integer`)
  }
}

const head = (subcommand: string) => [subcommand, '--config', RCLONE_CONFIG_PATH]
const mirrorDir = (slug: string) => `${VAULT_MOUNT}/${slug}`
const trashDir = (slug: string, stamp: string) =>
  `${VAULT_MOUNT}/${TRASH_DIR_NAME}/${slug}/${stamp}`
const restoredDir = (slug: string, stamp: string) =>
  `${VAULT_MOUNT}/${RESTORED_DIR_NAME}/${slug}/${stamp}`

/**
 * The rclone source for a job. rclone's SMB backend has no share option: the
 * first path element is the share, and a bare `<section>:` is the whole server
 * (every share). So for SMB the share always leads the path and a missing share
 * throws. Every other kind is `<section>:<source_path>`.
 *
 * SMB jobs saved before assertSourcePathFitsRemote existed may hold the share
 * name as the first folder (`Cabinet`, `Cabinet/Taxes`). When the first segment
 * equals the share (case-insensitive, leading slashes ignored) it is dropped, so
 * those rows resolve to `<section>:<share>[/rest]` instead of
 * `<share>/<share>/...`. Any other first segment is kept as is.
 */
export function sourceRemotePath(input: {
  section: string
  kind: string
  share: string | null
  source_path: string
}): string {
  if (input.kind === 'smb') {
    if (typeof input.share !== 'string' || input.share === '') {
      throw new Error('Sync Vault: an SMB source has no share')
    }
    const segments = input.source_path.replace(/^\/+/, '').split('/')
    if (segments[0].toLowerCase() === input.share.toLowerCase()) segments.shift()
    const rest = segments.join('/')
    return rest === ''
      ? `${input.section}:${input.share}`
      : `${input.section}:${input.share}/${rest}`
  }
  return `${input.section}:${input.source_path}`
}

/** `size <section>:<source_path> --json` (network; SMB: `<section>:<share>/<source_path>`). */
export function buildPreflightArgv(
  job: Pick<SyncVaultCommandJob, 'section' | 'source_path' | 'kind' | 'share'>
): string[] {
  assertSection(job.section)
  assertSourcePath(job.source_path)
  return [...head('size'), sourceRemotePath(job), '--json']
}

/**
 * `sync <section>:<source_path> /vault/<slug> --backup-dir /vault/.trash/<slug>/<stamp> ...`
 * (network). `--bwlimit` is added only when the job's value is valid; an
 * invalid one is dropped rather than passed to rclone.
 */
export function buildSyncArgv(job: SyncVaultCommandJob): string[] {
  assertSection(job.section)
  assertSourcePath(job.source_path)
  assertSlug(job.slug)
  assertStamp(job.stamp)
  assertPositiveInt(job.runId, 'runId')
  assertPositiveInt(job.maxDelete, 'maxDelete')
  const argv = [
    ...head('sync'),
    sourceRemotePath(job),
    mirrorDir(job.slug),
    '--backup-dir',
    trashDir(job.slug, job.stamp),
    '--max-delete',
    String(job.maxDelete),
    '--transfers',
    '2',
    '--checkers',
    '4',
    '--use-mmap',
    '--stats',
    '30s',
    '--stats-one-line',
    '--log-level',
    'INFO',
    '--log-file',
    `${RCLONE_LOG_DIR}/${job.runId}.log`,
  ]
  if (isValidBwlimit(job.bwlimit)) argv.push('--bwlimit', job.bwlimit)
  return argv
}

/** `size /vault/<slug> --json` (local only). */
export function buildPostSizeArgv(job: Pick<SyncVaultCommandJob, 'slug'>): string[] {
  assertSlug(job.slug)
  return [...head('size'), mirrorDir(job.slug), '--json']
}

/** `purge /vault/.trash/<slug>/<stamp>` for one expired stamp (local only). */
export function buildPruneArgv(job: Pick<SyncVaultCommandJob, 'slug' | 'stamp'>): string[] {
  assertSlug(job.slug)
  assertStamp(job.stamp)
  return [...head('purge'), trashDir(job.slug, job.stamp)]
}

/**
 * `copyto /vault/.trash/<slug>/<stamp>/<path> /vault/_restored/<slug>/<stamp>/<path>`
 * (local only). The path is validated and both ends are checked to stay inside
 * their folder.
 */
export function buildRestoreArgv(
  job: Pick<SyncVaultCommandJob, 'slug' | 'stamp'> & { path: string }
): string[] {
  assertSlug(job.slug)
  assertStamp(job.stamp)
  if (validateRestorePath(job.path) !== null) throw new Error('Sync Vault: invalid restore path')
  const fromRoot = trashDir(job.slug, job.stamp)
  const toRoot = restoredDir(job.slug, job.stamp)
  const from = `${fromRoot}/${job.path}`
  const to = `${toRoot}/${job.path}`
  if (!isPathUnder(fromRoot, from) || !isPathUnder(toRoot, to)) {
    throw new Error('Sync Vault: restore path escapes its folder')
  }
  return [...head('copyto'), from, to]
}
