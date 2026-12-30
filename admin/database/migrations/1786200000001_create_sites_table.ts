import { BaseSchema } from '@adonisjs/lucid/schema'

// JustInCase: Sites. One row serves one folder at /sites/<slug>/ on the Sites server.
export default class extends BaseSchema {
  protected tableName = 'sites'

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      // Display only; never written into the nginx config
      table.string('title', 80).notNullable()
      table.string('slug', 48).notNullable().unique()
      // sites | vault
      table.string('root', 8).notNullable()
      // Relative to the root, never empty
      table.string('folder', 1024).notNullable()
      // Null means no password
      table.string('auth_user', 32).nullable()
      // $apr1$ only; set if and only if auth_user is set
      table.string('password_hash', 64).nullable()
      table.boolean('show_on_home').notNullable().defaultTo(true)
      table.boolean('enabled').notNullable().defaultTo(true)
      table.timestamp('created_at')
      table.timestamp('updated_at')
    })
  }

  async down() {
    this.schema.dropTable(this.tableName)
  }
}
