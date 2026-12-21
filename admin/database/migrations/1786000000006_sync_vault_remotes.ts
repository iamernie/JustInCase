import { BaseSchema } from '@adonisjs/lucid/schema'

// JustInCase: Sync Vault sources. Connection details only; passwords and tokens
// live solely in rclone.conf, never in this table.
export default class extends BaseSchema {
  protected tableName = 'sync_vault_remotes'

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      table.string('name').notNullable()
      // nextcloud | webdav | smb | onedrive | dropbox | drive (validated in the app)
      table.string('kind', 32).notNullable()
      // Always jic_<id>; set right after insert, once the id is known
      table.string('rclone_section', 64).nullable().unique()
      // WebDAV / Nextcloud
      table.text('url').nullable()
      // SMB
      table.string('host').nullable()
      table.string('share').nullable()
      table.string('domain').nullable()
      table.string('username').nullable()
      table.boolean('secret_set').notNullable().defaultTo(false)
      // ok | needs_signin | error
      table.string('auth_state', 16).notNullable().defaultTo('ok')
      table.string('auth_message', 300).nullable()
      table.timestamp('created_at')
      table.timestamp('updated_at')
    })
  }

  async down() {
    this.schema.dropTable(this.tableName)
  }
}
