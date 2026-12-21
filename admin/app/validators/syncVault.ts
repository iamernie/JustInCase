/**
 * Sync Vault (JustInCase fork): request validation for /api/system/sync-vault/*.
 *
 * vine checks types, enums and lengths only. The per-kind rules (which fields a
 * Nextcloud, WebDAV or SMB source needs), slug and path rules, schedule pairs and
 * bwlimit normalisation run again in SyncVaultService (validateRemote,
 * validateJobInput), whoever the caller is: the same split as
 * fallbackHotspot.ts and validators/settings.ts.
 *
 * Passwords are write-only. No validator here accepts a `token`: OAuth tokens
 * only arrive through the oauth/finish route, which S7 adds.
 */
import vine from '@vinejs/vine'

export const SYNC_VAULT_REMOTE_KINDS = [
  'nextcloud',
  'webdav',
  'smb',
  'onedrive',
  'dropbox',
  'drive',
] as const
export const SYNC_VAULT_SCHEDULE_KINDS = ['manual', 'every_hours', 'daily'] as const

/** HH:MM, 24-hour. */
export const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
/** rclone --bwlimit: a number with an optional K, M or G. */
export const BWLIMIT_RE = /^\d+[KMG]?$/
/** A trash folder name as formatStamp writes it (YYYY-MM-DDTHHMM); the service checks the date itself. */
export const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{4}$/

const PATH_MAX = 1024
const PASSWORD_MAX = 1024

// ── Sources ──

/** POST /api/system/sync-vault/remotes */
export const createSyncVaultRemoteValidator = vine.compile(
  vine.object({
    name: vine.string().trim().minLength(1).maxLength(60),
    kind: vine.enum(SYNC_VAULT_REMOTE_KINDS),
    url: vine.string().trim().maxLength(500).nullable().optional(),
    host: vine.string().trim().maxLength(253).nullable().optional(),
    share: vine.string().trim().maxLength(80).nullable().optional(),
    domain: vine.string().trim().maxLength(64).nullable().optional(),
    username: vine.string().trim().maxLength(128).nullable().optional(),
    // Not trimmed: spaces are legal in a password. Empty or null means none / keep the stored one.
    password: vine.string().maxLength(PASSWORD_MAX).nullable().optional(),
  })
)

/** PUT /api/system/sync-vault/remotes/:id (omitted fields keep their value; kind cannot change). */
export const updateSyncVaultRemoteValidator = vine.compile(
  vine.object({
    name: vine.string().trim().minLength(1).maxLength(60).optional(),
    kind: vine.enum(SYNC_VAULT_REMOTE_KINDS).optional(),
    url: vine.string().trim().maxLength(500).nullable().optional(),
    host: vine.string().trim().maxLength(253).nullable().optional(),
    share: vine.string().trim().maxLength(80).nullable().optional(),
    domain: vine.string().trim().maxLength(64).nullable().optional(),
    username: vine.string().trim().maxLength(128).nullable().optional(),
    password: vine.string().maxLength(PASSWORD_MAX).nullable().optional(),
  })
)

// ── Jobs ──

/** POST /api/system/sync-vault/jobs (source_path defaults to the source's root, schedule_kind to manual). */
export const createSyncVaultJobValidator = vine.compile(
  vine.object({
    name: vine.string().trim().minLength(1).maxLength(80),
    slug: vine.string().trim().minLength(1).maxLength(48),
    remote_id: vine.number().withoutDecimals().min(1),
    source_path: vine.string().maxLength(PATH_MAX).optional(),
    schedule_kind: vine.enum(SYNC_VAULT_SCHEDULE_KINDS).optional(),
    schedule_hours: vine.number().withoutDecimals().range([1, 168]).nullable().optional(),
    schedule_time: vine.string().trim().regex(SCHEDULE_TIME_RE).nullable().optional(),
    enabled: vine.boolean().optional(),
    bwlimit: vine.string().trim().toUpperCase().regex(BWLIMIT_RE).nullable().optional(),
    max_bytes: vine.number().withoutDecimals().min(1).nullable().optional(),
  })
)

/** PUT /api/system/sync-vault/jobs/:id (omitted fields keep their value; slug cannot change). */
export const updateSyncVaultJobValidator = vine.compile(
  vine.object({
    name: vine.string().trim().minLength(1).maxLength(80).optional(),
    slug: vine.string().trim().minLength(1).maxLength(48).optional(),
    remote_id: vine.number().withoutDecimals().min(1).optional(),
    source_path: vine.string().maxLength(PATH_MAX).optional(),
    schedule_kind: vine.enum(SYNC_VAULT_SCHEDULE_KINDS).optional(),
    schedule_hours: vine.number().withoutDecimals().range([1, 168]).nullable().optional(),
    schedule_time: vine.string().trim().regex(SCHEDULE_TIME_RE).nullable().optional(),
    enabled: vine.boolean().optional(),
    bwlimit: vine.string().trim().toUpperCase().regex(BWLIMIT_RE).nullable().optional(),
    max_bytes: vine.number().withoutDecimals().min(1).nullable().optional(),
  })
)

/** DELETE /api/system/sync-vault/jobs/:id?delete_files=1 */
export const deleteSyncVaultJobQueryValidator = vine.compile(
  vine.object({
    delete_files: vine.boolean().optional(),
  })
)

// ── Recently removed ──

/** POST /api/system/sync-vault/jobs/:id/removed/restore */
export const restoreSyncVaultFileValidator = vine.compile(
  vine.object({
    stamp: vine.string().trim().regex(STAMP_RE),
    path: vine.string().minLength(1).maxLength(PATH_MAX),
  })
)

// ── Route params ──

/** `:id` on every Sync Vault route. */
export const syncVaultIdParamsValidator = vine.compile(
  vine.object({
    id: vine.number().withoutDecimals().min(1),
  })
)
