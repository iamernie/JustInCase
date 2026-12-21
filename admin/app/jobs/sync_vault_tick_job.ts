import type { Job } from 'bullmq'
import type { SyncVaultRun, SyncVaultScheduleFields } from '../../types/sync-vault.js'
import { computeNextRun, isDue } from '../utils/sync_vault_schedule.js'
import type { SyncVaultDb, SyncVaultFinishInput } from '../services/sync_vault_service.js'

/**
 * Sync Vault (JustInCase fork): every 15 minutes, queue the jobs that are due.
 *
 * The Adonis logger, QueueService and the run job are imported lazily so the
 * spec can load selectDueJobs and queueDueJobs outside a booted app.
 */

type DueCandidate = SyncVaultScheduleFields & { id: number }

/**
 * The jobs to queue now: enabled, scheduled (not manual), next_run_at reached
 * (isDue), and without a queued or running run.
 */
export function selectDueJobs<T extends DueCandidate>(
  jobs: readonly T[],
  now: Date,
  activeRunJobIds: Iterable<number>
): T[] {
  const active = new Set(activeRunJobIds)
  return jobs.filter((j) => j.schedule_kind !== 'manual' && !active.has(j.id) && isDue(j, now))
}

interface Logger {
  info(msg: string): void
  warn(msg: string): void
}

export interface QueueDueDeps {
  db: Pick<SyncVaultDb, 'listJobs' | 'listActiveRuns' | 'updateJob'>
  service: {
    markQueued(jobId: number, trigger: 'schedule'): Promise<SyncVaultRun>
    finishRun(runId: number, input: SyncVaultFinishInput): Promise<SyncVaultRun>
  }
  enqueue: (jobId: number, runId: number) => Promise<unknown>
  now: () => Date
  logger: Logger
}

/**
 * For each due job: advance next_run_at first (so a missed or repeated tick
 * cannot queue it twice), create the queued run (skipped when the service
 * says the job is busy), then add it to the queue. A run that cannot be added
 * is finished as failed rather than left 'queued' forever.
 */
export async function queueDueJobs(
  deps: QueueDueDeps
): Promise<{ queued: number[]; skipped: number[] }> {
  const now = deps.now()
  const [jobs, active] = await Promise.all([deps.db.listJobs(), deps.db.listActiveRuns()])
  const due = selectDueJobs(
    jobs,
    now,
    active.map((r) => r.job_id)
  )
  const queued: number[] = []
  const skipped: number[] = []
  for (const job of due) {
    await deps.db.updateJob(job.id, { next_run_at: computeNextRun(job, now) })
    let run: SyncVaultRun
    try {
      run = await deps.service.markQueued(job.id, 'schedule')
    } catch (err) {
      if ((err as { code?: string }).code !== 'busy') {
        deps.logger.warn(
          `[SyncVaultTickJob] Job ${job.id}: not queued: ${err instanceof Error ? err.message : String(err)}`
        )
      }
      skipped.push(job.id)
      continue
    }
    try {
      await deps.enqueue(job.id, run.id)
      queued.push(job.id)
    } catch (err) {
      deps.logger.warn(
        `[SyncVaultTickJob] Job ${job.id}: could not add run ${run.id} to the queue: ${err instanceof Error ? err.message : String(err)}`
      )
      await deps.service
        .finishRun(run.id, { message: 'Could not add the run to the queue.' })
        .catch(() => undefined)
      skipped.push(job.id)
    }
  }
  return { queued, skipped }
}

export class SyncVaultTickJob {
  static get queue() {
    return 'system'
  }

  static get key() {
    return 'sync-vault-tick'
  }

  async handle(_job: Job) {
    const { default: logger } = await import('@adonisjs/core/services/logger')
    const { QueueService } = await import('#services/queue_service')
    const { SyncVaultRunJob, enqueueRun, syncVaultContext } =
      await import('#jobs/sync_vault_run_job')
    const { service } = await syncVaultContext()
    const { lucidSyncVaultDb } = await import('#services/sync_vault_service')
    const queue = QueueService.getInstance().getQueue(SyncVaultRunJob.queue)

    const result = await queueDueJobs({
      db: lucidSyncVaultDb,
      service,
      enqueue: (jobId, runId) => enqueueRun(queue, jobId, { runId }),
      now: () => new Date(),
      logger,
    })
    if (result.queued.length) {
      logger.info(`[SyncVaultTickJob] Queued ${result.queued.length} Sync Vault job(s)`)
    }
    return result
  }

  static async schedule() {
    const { default: logger } = await import('@adonisjs/core/services/logger')
    const { QueueService } = await import('#services/queue_service')
    const queueService = QueueService.getInstance()
    const queue = queueService.getQueue(this.queue)

    await queue.upsertJobScheduler(
      'sync-vault-tick',
      { pattern: '*/15 * * * *' }, // Every 15 minutes; each job's next_run_at decides
      {
        name: this.key,
        opts: {
          removeOnComplete: { count: 12 },
          removeOnFail: { count: 5 },
        },
      }
    )

    logger.info('[SyncVaultTickJob] Sync Vault tick scheduled with cron: */15 * * * *')
  }
}
