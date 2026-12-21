import * as nodeFs from 'node:fs/promises'
import type { Job, Queue } from 'bullmq'
import { QueueService } from '#services/queue_service'
import logger from '@adonisjs/core/services/logger'
import { SyncVaultRunner, type DockerServiceLike, type FsLike } from '#services/sync_vault_runner'
import {
  DEFAULT_STORAGE_ROOT,
  SyncVaultService,
  lucidSyncVaultDb,
  type SyncVaultServiceFs,
} from '#services/sync_vault_service'
import {
  executeRun,
  makeStampLister,
  recoverAfterRestart,
  type RunFlowDeps,
} from '#services/sync_vault_run_flow'

/**
 * Sync Vault (JustInCase fork): one sync run. A thin wrapper around
 * executeRun (sync_vault_run_flow.ts), which never throws, so a run never fails
 * in BullMQ terms: its outcome is in the sync_vault_runs row. Queue
 * concurrency is 1 (work.ts), so runs go one at a time.
 */

/** BullMQ job id for a Sync Vault job: the same job can never be queued twice. */
export function syncVaultRunJobId(jobId: number): string {
  return `sync-vault-run-${jobId}`
}

export interface SyncVaultRunJobData {
  jobId: number
  runId: number | null
  allowEmptySource: boolean
}

/**
 * Add the run for Sync Vault job `jobId` to the queue. The caller creates the
 * 'queued' run first (SyncVaultService.markQueued; the tick does, and so must
 * the run-now endpoint). A finished job left under the same BullMQ id (a failed
 * one is kept for inspection) is removed first, otherwise BullMQ would ignore
 * the add.
 */
export async function enqueueRun(
  queue: Queue,
  jobId: number,
  opts: { runId?: number | null; allowEmptySource?: boolean } = {}
) {
  const id = syncVaultRunJobId(jobId)
  const existing = await queue.getJob(id)
  if (existing && ((await existing.isFailed()) || (await existing.isCompleted()))) {
    await existing.remove()
  }
  const data: SyncVaultRunJobData = {
    jobId,
    runId: opts.runId ?? null,
    allowEmptySource: opts.allowEmptySource === true,
  }
  return queue.add(SyncVaultRunJob.key, data, {
    jobId: id,
    attempts: 1, // no BullMQ retries: the next scheduled run is the retry
    removeOnComplete: true,
    removeOnFail: false, // failures stay inspectable
  })
}

interface SyncVaultContext {
  runner: SyncVaultRunner
  service: SyncVaultService
  flow: RunFlowDeps
}

let context: Promise<SyncVaultContext> | null = null

/**
 * One runner per process, so worker-start recovery and the runs share its
 * record of the containers this process has running.
 */
export function syncVaultContext(): Promise<SyncVaultContext> {
  if (!context) {
    context = buildContext()
    context.catch(() => {
      context = null
    })
  }
  return context
}

async function buildContext(): Promise<SyncVaultContext> {
  const { DockerService } = await import('#services/docker_service')
  const runner = new SyncVaultRunner({
    docker: new DockerService() as unknown as DockerServiceLike,
    fs: nodeFs as unknown as FsLike,
    root: DEFAULT_STORAGE_ROOT,
    production: process.env.NODE_ENV === 'production',
  })
  const service = new SyncVaultService({ runner })
  return {
    runner,
    service,
    flow: {
      service,
      db: lucidSyncVaultDb,
      runner,
      now: () => new Date(),
      listStamps: makeStampLister(nodeFs as unknown as SyncVaultServiceFs, DEFAULT_STORAGE_ROOT),
      logger,
    },
  }
}

export class SyncVaultRunJob {
  static get queue() {
    return 'sync-vault'
  }

  static get key() {
    return 'sync-vault-run'
  }

  async handle(job: Job) {
    const data = (job.data ?? {}) as Partial<SyncVaultRunJobData>
    if (!Number.isSafeInteger(data.jobId)) {
      logger.warn(`[SyncVaultRunJob] Ignoring job ${job.id}: no Sync Vault job id`)
      return { status: 'skipped' }
    }
    const { flow } = await syncVaultContext()
    const outcome = await executeRun(flow, {
      jobId: data.jobId!,
      runId: Number.isSafeInteger(data.runId) ? data.runId : null,
      allowEmptySource: data.allowEmptySource === true,
    })
    logger.info(
      `[SyncVaultRunJob] Job ${data.jobId} run ${outcome.runId ?? '-'}: ${outcome.status}`
    )
    return outcome
  }

  /**
   * Call once when a worker for this queue starts, before it takes a run:
   * leftover rclone containers are removed and their runs marked interrupted.
   * Never throws, so a Docker error cannot stop the worker from starting.
   */
  static async recoverOnBoot() {
    try {
      const { runner, service } = await syncVaultContext()
      const queue = QueueService.getInstance().getQueue(this.queue)
      await recoverAfterRestart({
        runner,
        service,
        db: lucidSyncVaultDb,
        enqueue: (jobId, runId) => enqueueRun(queue, jobId, { runId }),
        logger,
      })
    } catch (error) {
      logger.error(
        `[SyncVaultRunJob] Worker-start cleanup failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}
