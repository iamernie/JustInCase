import { DateTime } from 'luxon'
import { BaseModel, column, belongsTo, hasMany, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { BelongsTo, HasMany } from '@adonisjs/lucid/types/relations'
import SyncVaultRemote from './sync_vault_remote.js'
import SyncVaultRun from './sync_vault_run.js'

export type SyncVaultScheduleKind = 'manual' | 'every_hours' | 'daily'

// JustInCase: a Sync Vault job, copying one source folder into storage/vault/<slug>.
export default class SyncVaultJob extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()
  static table = 'sync_vault_jobs'

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare name: string

  @column()
  declare slug: string

  @column()
  declare remote_id: number

  @column()
  declare source_path: string

  @column()
  declare schedule_kind: SyncVaultScheduleKind

  @column()
  declare schedule_hours: number | null

  // HH:MM
  @column()
  declare schedule_time: string | null

  @column({
    serialize(value) {
      return Boolean(value)
    },
  })
  declare enabled: boolean

  @column()
  declare bwlimit: string | null

  // Null means no cap
  @column()
  declare max_bytes: number | null

  @column.dateTime()
  declare next_run_at: DateTime | null

  // No FK constraint; may point at a pruned run
  @column()
  declare last_run_id: number | null

  @column()
  declare size_bytes: number

  @column()
  declare file_count: number

  @column()
  declare consecutive_failures: number

  @belongsTo(() => SyncVaultRemote, { foreignKey: 'remote_id', localKey: 'id' })
  declare remote: BelongsTo<typeof SyncVaultRemote>

  @hasMany(() => SyncVaultRun, { foreignKey: 'job_id', localKey: 'id' })
  declare runs: HasMany<typeof SyncVaultRun>

  @column.dateTime({ autoCreate: true })
  declare created_at: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updated_at: DateTime
}
