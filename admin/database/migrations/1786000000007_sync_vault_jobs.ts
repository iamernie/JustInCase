import { BaseSchema } from '@adonisjs/lucid/schema'

// JustInCase: Sync Vault jobs. One job copies one source folder into storage/vault/<slug>.
export default class extends BaseSchema {
  protected tableName = 'sync_vault_jobs'

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      table.string('name').notNullable()
      // Destination folder name under /vault
      table.string('slug', 48).notNullable().unique()
      // No onDelete: a source that a job still uses cannot be removed
      table
        .integer('remote_id')
        .unsigned()
        .notNullable()
        .index()
        .references('id')
        .inTable('sync_vault_remotes')
      table.text('source_path').notNullable()
      // manual | every_hours | daily
      table.string('schedule_kind', 16).notNullable()
      table.integer('schedule_hours').nullable()
      // HH:MM
      table.string('schedule_time', 5).nullable()
      table.boolean('enabled').notNullable().defaultTo(true)
      table.string('bwlimit', 16).nullable()
      // Null means no cap
      table.bigInteger('max_bytes').nullable()
      table.timestamp('next_run_at').nullable()
      // No FK so runs can be pruned without touching jobs
      table.integer('last_run_id').unsigned().nullable().index()
      table.bigInteger('size_bytes').notNullable().defaultTo(0)
      table.integer('file_count').notNullable().defaultTo(0)
      table.integer('consecutive_failures').notNullable().defaultTo(0)
      table.timestamp('created_at')
      table.timestamp('updated_at')
    })
  }

  async down() {
    this.schema.dropTable(this.tableName)
  }
}
