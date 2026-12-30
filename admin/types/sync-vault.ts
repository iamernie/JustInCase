/**
 * Sync Vault (JustInCase fork). Shapes shared by the Sync Vault helpers
 * (app/utils/sync_vault_*.ts), the runner, the service, the controller and the
 * settings UI.
 *
 * Key names follow the database columns (sync_vault_remotes, sync_vault_jobs,
 * sync_vault_runs) one to one, which is why they are snake_case. This file has
 * no imports so the pure helpers and their unit tests can use it without
 * loading Lucid. The unions repeat the ones in the models on purpose.
 */

export type SyncVaultRemoteKind = 'nextcloud' | 'webdav' | 'smb' | 'onedrive' | 'dropbox' | 'drive'
export type SyncVaultAuthState = 'ok' | 'needs_signin' | 'error'
export type SyncVaultScheduleKind = 'manual' | 'every_hours' | 'daily'
export type SyncVaultRunTrigger = 'schedule' | 'manual'
export type SyncVaultRunStatus =
  | 'queued'
  | 'running'
  | 'success'
  | 'partial'
  | 'failed'
  | 'refused'
  | 'cancelled'
  | 'interrupted'

/** A source as the API returns it. Never carries a password or token. */
export interface SyncVaultRemote {
  id: number
  name: string
  kind: SyncVaultRemoteKind
  /** Always `jic_<id>`. */
  rclone_section: string | null
  url: string | null
  host: string | null
  share: string | null
  domain: string | null
  username: string | null
  /** A password or token is stored in rclone.conf. */
  secret_set: boolean
  auth_state: SyncVaultAuthState
  auth_message: string | null
}

/** A job as the API returns it. Dates are ISO strings. */
export interface SyncVaultJob {
  id: number
  name: string
  /** Folder name under storage/vault; see validateSlug. */
  slug: string
  remote_id: number
  /** Relative to the source's root; see validateSourcePath. */
  source_path: string
  schedule_kind: SyncVaultScheduleKind
  /** 1-168, used when schedule_kind is every_hours. */
  schedule_hours: number | null
  /** HH:MM local time, used when schedule_kind is daily. */
  schedule_time: string | null
  enabled: boolean
  /** `^\d+[KMG]?$` or null. */
  bwlimit: string | null
  /** Null means no cap. */
  max_bytes: number | null
  next_run_at: string | null
  last_run_id: number | null
  last_status: SyncVaultRunStatus | null
  size_bytes: number
  file_count: number
  consecutive_failures: number
}

/** A run as the API returns it. Dates are ISO strings. */
export interface SyncVaultRun {
  id: number
  job_id: number
  trigger: SyncVaultRunTrigger
  status: SyncVaultRunStatus
  started_at: string | null
  finished_at: string | null
  source_bytes: number | null
  source_files: number | null
  bytes_transferred: number | null
  files_removed: number | null
  exit_code: number | null
  /** 300 characters max, secrets scrubbed. */
  error_summary: string | null
  log_file: string | null
}

// ── Inputs of the pure helpers ────────────────────────────────────────────────

/** The job fields computeNextRun and isDue read. `next_run_at` is a plain Date here. */
export interface SyncVaultScheduleFields {
  schedule_kind: SyncVaultScheduleKind
  schedule_hours: number | null
  schedule_time: string | null
  enabled: boolean
  next_run_at?: Date | null
}

/** The rclone containers the runner starts. */
export type SyncVaultCommand = 'preflight' | 'sync' | 'post_size' | 'prune' | 'restore'

/**
 * Everything the command builders need. There is deliberately no destination
 * field: destinations are derived from `slug`, so the direction cannot be reversed.
 */
export interface SyncVaultCommandJob {
  /** rclone section, always `jic_<remote id>`. */
  section: string
  /** The remote's kind; 'smb' puts the share in front of source_path. */
  kind: string
  /** The remote's share (SMB only; required there). */
  share: string | null
  source_path: string
  slug: string
  /** Run start time from formatStamp, YYYY-MM-DDTHHMM. */
  stamp: string
  runId: number
  bwlimit: string | null
  maxDelete: number
}

export interface SyncVaultPreflightInput {
  /** Free bytes on the vault disk. */
  freeBytes: number
  /** Minimum free bytes to keep (MIN_FREE_BYTES, 5 GiB). */
  floorBytes: number
  /** From `rclone size --json` on the source. */
  sourceBytes: number
  sourceCount: number
  /** Current size of storage/vault/<slug>. */
  folderBytes: number
  folderCount: number
  /** The job's cap; null or undefined means no cap. */
  maxBytes?: number | null
  /** The user pressed "Run anyway" after a source_empty refusal. */
  allowEmptySource?: boolean
}

export type SyncVaultRefusalReason = 'disk_floor' | 'needs_space' | 'over_cap' | 'source_empty'

export type SyncVaultPreflightResult =
  | { ok: true }
  | { ok: false; reason: SyncVaultRefusalReason; message: string }
