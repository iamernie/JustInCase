import { DateTime } from 'luxon'
import { BaseModel, column, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { SiteRoot } from '../../types/sites.js'

// JustInCase: a Sites entry, one folder served by the nginx Sites server at /sites/<slug>/.
export default class Site extends BaseModel {
  static namingStrategy = new SnakeCaseNamingStrategy()
  static table = 'sites'

  @column({ isPrimary: true })
  declare id: number

  // Display only; never written into the nginx config
  @column()
  declare title: string

  @column()
  declare slug: string

  // 'sites' | 'vault'
  @column()
  declare root: SiteRoot

  // Relative to the root, never empty
  @column()
  declare folder: string

  // Null means no password
  @column()
  declare auth_user: string | null

  // $apr1$ only; never serialized
  @column({ serializeAs: null })
  declare password_hash: string | null

  @column({
    serialize(value) {
      return Boolean(value)
    },
  })
  declare show_on_home: boolean

  @column({
    serialize(value) {
      return Boolean(value)
    },
  })
  declare enabled: boolean

  @column.dateTime({ autoCreate: true })
  declare created_at: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updated_at: DateTime
}
