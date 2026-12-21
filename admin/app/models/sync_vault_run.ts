import { DateTime } from 'luxon'
import { BaseModel, column, belongsTo, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import SyncVaultJob from './sync_vault_job.js'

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

// JustInCase: one Sync Vault run. The app keeps the last 30 per job.
export default class SyncVaultRun extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()
  static table = 'sync_vault_runs'

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare job_id: number

  @column()
  declare trigger: SyncVaultRunTrigger

  @column()
  declare status: SyncVaultRunStatus

  @column.dateTime()
  declare started_at: DateTime | null

  @column.dateTime()
  declare finished_at: DateTime | null

  @column()
  declare source_bytes: number | null

  @column()
  declare bytes_transferred: number | null

  @column()
  declare source_files: number | null

  @column()
  declare files_removed: number | null

  @column()
  declare exit_code: number | null

  @column()
  declare error_summary: string | null

  @column()
  declare log_file: string | null

  @belongsTo(() => SyncVaultJob, { foreignKey: 'job_id', localKey: 'id' })
  declare job: BelongsTo<typeof SyncVaultJob>

  @column.dateTime({ autoCreate: true })
  declare created_at: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updated_at: DateTime
}
