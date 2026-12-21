import { DateTime } from 'luxon'
import { BaseModel, column, hasMany, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { HasMany } from '@adonisjs/lucid/types/relations'
import SyncVaultJob from './sync_vault_job.js'

export type SyncVaultRemoteKind = 'nextcloud' | 'webdav' | 'smb' | 'onedrive' | 'dropbox' | 'drive'
export type SyncVaultAuthState = 'ok' | 'needs_signin' | 'error'

// JustInCase: a Sync Vault source. No passwords or tokens here; they live only in rclone.conf.
export default class SyncVaultRemote extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()
  static table = 'sync_vault_remotes'

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare name: string

  @column()
  declare kind: SyncVaultRemoteKind

  // Always jic_<id>
  @column()
  declare rclone_section: string | null

  @column()
  declare url: string | null

  @column()
  declare host: string | null

  @column()
  declare share: string | null

  @column()
  declare domain: string | null

  @column()
  declare username: string | null

  @column({
    serialize(value) {
      return Boolean(value)
    },
  })
  declare secret_set: boolean

  @column()
  declare auth_state: SyncVaultAuthState

  @column()
  declare auth_message: string | null

  @hasMany(() => SyncVaultJob, { foreignKey: 'remote_id', localKey: 'id' })
  declare jobs: HasMany<typeof SyncVaultJob>

  @column.dateTime({ autoCreate: true })
  declare created_at: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updated_at: DateTime
}
