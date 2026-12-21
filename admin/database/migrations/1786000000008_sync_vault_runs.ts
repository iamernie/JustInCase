import { BaseSchema } from '@adonisjs/lucid/schema'

// JustInCase: Sync Vault run history. The app keeps the last 30 runs per job.
export default class extends BaseSchema {
  protected tableName = 'sync_vault_runs'

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      table
        .integer('job_id')
        .unsigned()
        .notNullable()
        .index()
        .references('id')
        .inTable('sync_vault_jobs')
        .onDelete('CASCADE')
      // schedule | manual
      table.string('trigger', 16).notNullable()
      // queued | running | success | partial | failed | refused | cancelled | interrupted
      table.string('status', 16).notNullable().defaultTo('queued')
      table.timestamp('started_at').nullable()
      table.timestamp('finished_at').nullable()
      table.bigInteger('source_bytes').nullable()
      table.bigInteger('bytes_transferred').nullable()
      table.integer('source_files').nullable()
      table.integer('files_removed').nullable()
      table.integer('exit_code').nullable()
      table.string('error_summary', 300).nullable()
      table.string('log_file', 255).nullable()
      table.timestamp('created_at')
      table.timestamp('updated_at')
    })
  }

  async down() {
    this.schema.dropTable(this.tableName)
  }
}
