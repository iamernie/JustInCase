import { Job } from 'bullmq'
import { QueueService } from '#services/queue_service'
import logger from '@adonisjs/core/services/logger'
import { lucidSyncVaultDb } from '#services/sync_vault_service'
import { pruneAllJobs } from '#services/sync_vault_run_flow'
import { syncVaultContext } from '#jobs/sync_vault_run_job'

/**
 * Sync Vault (JustInCase fork): nightly removal of trash folders older than
 * the retention (7 days), for every job. No sync. Jobs with a queued or
 * running run are skipped; their run prunes at its end.
 */
export class SyncVaultPruneJob {
  static get queue() {
    return 'system'
  }

  static get key() {
    return 'sync-vault-prune'
  }

  async handle(_job: Job) {
    const { flow } = await syncVaultContext()
    const result = await pruneAllJobs({ ...flow, db: lucidSyncVaultDb })
    logger.info(
      `[SyncVaultPruneJob] ${result.jobs} job(s) checked, ${result.pruned} folder(s) removed, ${result.failed} failed`
    )
    return result
  }

  static async schedule() {
    const queueService = QueueService.getInstance()
    const queue = queueService.getQueue(this.queue)

    await queue.upsertJobScheduler(
      'nightly-sync-vault-prune',
      { pattern: '30 3 * * *' }, // 03:30 every night
      {
        name: this.key,
        opts: {
          removeOnComplete: { count: 7 },
          removeOnFail: { count: 5 },
        },
      }
    )

    logger.info('[SyncVaultPruneJob] Sync Vault prune scheduled with cron: 30 3 * * *')
  }
}
