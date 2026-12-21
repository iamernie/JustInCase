import { BaseSchema } from '@adonisjs/lucid/schema'

// JustInCase: seeded service names move from the upstream "nomad_" prefix to ours.
// Idempotent: only rows still carrying the old prefix are touched (none on fresh installs).
// Containers must be renamed to match; the app looks containers up by service name.
export default class extends BaseSchema {
  async up(): Promise<void> {
    await this.db
      .rawQuery(
        "UPDATE services SET service_name = CONCAT('justincase_', SUBSTRING(service_name, 7)) WHERE service_name LIKE 'nomad\\_%'"
      )
      .exec()
  }

  async down(): Promise<void> {
    await this.db
      .rawQuery(
        "UPDATE services SET service_name = CONCAT('nomad_', SUBSTRING(service_name, 12)) WHERE service_name LIKE 'justincase\\_%'"
      )
      .exec()
  }
}
