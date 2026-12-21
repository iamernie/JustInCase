/**
 * Sync Vault (JustInCase fork): sources, jobs, runs and Recently removed for the
 * settings page. Routes live under /api/system/sync-vault (start/routes.ts).
 *
 * Responses are `{ success, data | message }`, as in fallback_hotspot_controller.ts.
 * Refusals add `error` (the SyncVaultError code) and `field` (the input field, for
 * 'invalid'). Status codes: 400 bad input (vine or the service's 'invalid'),
 * 404 not found, 409 busy / in use / wrong state, 502 rclone refused a config
 * change, 500 otherwise.
 *
 * Nothing here returns a password, a token or any config text (the service's
 * views never hold them), no response echoes the request body, and request
 * bodies are never logged.
 */
import {
  SyncVaultRunJob,
  enqueueRun,
  syncVaultContext,
  syncVaultRunJobId,
} from '#jobs/sync_vault_run_job'
import { QueueService } from '#services/queue_service'
import { SyncVaultError, type SyncVaultErrorCode } from '#services/sync_vault_service'
import {
  createSyncVaultJobValidator,
  createSyncVaultRemoteValidator,
  deleteSyncVaultJobQueryValidator,
  restoreSyncVaultFileValidator,
  syncVaultIdParamsValidator,
  updateSyncVaultJobValidator,
  updateSyncVaultRemoteValidator,
} from '#validators/syncVault'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import { errors as vineErrors } from '@vinejs/vine'

const STATUS_FOR: Record<SyncVaultErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  in_use: 409,
  busy: 409,
  invalid_state: 409,
  rclone_failed: 502,
  restore_failed: 500,
}

type Response = HttpContext['response']

export default class SyncVaultController {
  // ── Overview ──

  async overview({ response }: HttpContext) {
    return this.handle(response, 'Failed to read Sync Vault status', async () => {
      const { service } = await syncVaultContext()
      return this.ok(response, await service.overview())
    })
  }

  // ── Sources ──

  async listRemotes({ response }: HttpContext) {
    return this.handle(response, 'Failed to list sources', async () => {
      const { service } = await syncVaultContext()
      return this.ok(response, await service.listRemotes())
    })
  }

  async createRemote({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to add the source', async () => {
      const payload = await request.validateUsing(createSyncVaultRemoteValidator)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.createRemote(payload), 'Source added.')
    })
  }

  async updateRemote({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to save the source', async () => {
      const id = await this.idOf(request)
      const payload = await request.validateUsing(updateSyncVaultRemoteValidator)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.updateRemote(id, payload), 'Source saved.')
    })
  }

  async deleteRemote({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to remove the source', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.deleteRemote(id), 'Source removed.')
    })
  }

  async testRemote({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to test the source', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      const result = await service.testRemote(id)
      return this.ok(response, result, result.message)
    })
  }

  /**
   * Start the sign-in (OneDrive, Dropbox, Google Drive): returns `{ url, hint }`.
   * 400 for other kinds, 502 when rclone printed no link (with its last lines, scrubbed).
   */
  async oauthStart({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to start the sign-in', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.startSignIn(id), 'Sign-in started.')
    })
  }

  /**
   * Finish the sign-in with `{ redirect_url }` (http://127.0.0.1:53682/?code=…)
   * or `{ token }`. There is no vine validator for this body: both fields are
   * checked by the service (validateSigninRedirect, parseTokenInput), and only
   * these two keys are read. Returns the connection test, like testRemote.
   */
  async oauthFinish({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to finish the sign-in', async () => {
      const id = await this.idOf(request)
      const body = request.only(['redirect_url', 'token'])
      const { service } = await syncVaultContext()
      const result = await service.finishSignIn(id, body)
      return this.ok(response, result, result.message)
    })
  }

  // ── Jobs ──

  async listJobs({ response }: HttpContext) {
    return this.handle(response, 'Failed to list jobs', async () => {
      const { service } = await syncVaultContext()
      return this.ok(response, await service.listJobs())
    })
  }

  async createJob({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to add the job', async () => {
      const payload = await request.validateUsing(createSyncVaultJobValidator)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.createJob(payload), 'Job added.')
    })
  }

  async updateJob({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to save the job', async () => {
      const id = await this.idOf(request)
      const payload = await request.validateUsing(updateSyncVaultJobValidator)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.updateJob(id, payload), 'Job saved.')
    })
  }

  /** `?delete_files=1` also removes the copy, its trash and its _restored folder. */
  async deleteJob({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to remove the job', async () => {
      const id = await this.idOf(request)
      const { delete_files: deleteFiles } = await request.validateUsing(
        deleteSyncVaultJobQueryValidator
      )
      const { service } = await syncVaultContext()
      const result = await service.deleteJob(id, { deleteFiles: deleteFiles === true })
      return this.ok(
        response,
        result,
        result.files_removed ? 'Job and its files removed.' : 'Job removed. Its files were kept.'
      )
    })
  }

  /**
   * Run now: create the 'queued' run (409 'busy' when the job already has a
   * queued or running run), then add it to the sync-vault queue, the same way
   * SyncVaultTickJob does. A run that cannot be queued is finished as failed.
   */
  async runJob({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to start the job', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      const run = await service.markQueued(id, 'manual')
      try {
        const queue = QueueService.getInstance().getQueue(SyncVaultRunJob.queue)
        await enqueueRun(queue, id, { runId: run.id })
      } catch (error) {
        logger.error(
          { err: error },
          `[SyncVaultController] Job ${id}: could not queue run ${run.id}`
        )
        await service
          .finishRun(run.id, { message: 'Could not add the run to the queue.' })
          .catch(() => undefined)
        return response
          .status(500)
          .send({ success: false, message: 'Could not add the run to the queue.' })
      }
      return this.ok(response, run, 'Queued.')
    })
  }

  /**
   * Cancel the job's queued or running run.
   * - Queued: the run is finished as cancelled (the worker's startRun then
   *   refuses it) and the waiting BullMQ entry is removed when it is not active.
   * - Running: the run's container is stopped, then the run is finished as
   *   cancelled here. The worker's own finishRun is a no-op on an ended run.
   * 409 when the job has nothing queued or running, or the running run has no
   * container yet (it is still measuring the source).
   */
  async cancelJob({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to cancel the run', async () => {
      const id = await this.idOf(request)
      const { service, runner } = await syncVaultContext()
      const [latest] = await service.listRuns(id, 1)
      if (!latest || (latest.status !== 'queued' && latest.status !== 'running')) {
        throw new SyncVaultError('invalid_state', 'This job has nothing queued or running.')
      }
      const cancelled = {
        exitCode: -1,
        status: 'cancelled' as const,
        detail: null,
        needsSignin: false,
      }

      if (latest.status === 'queued') {
        const done = await service.finishRun(latest.id, {
          result: { ...cancelled, summary: 'Cancelled before it started.' },
        })
        try {
          const queue = QueueService.getInstance().getQueue(SyncVaultRunJob.queue)
          const entry = await queue.getJob(syncVaultRunJobId(id))
          if (entry && !(await entry.isActive())) await entry.remove()
        } catch (error) {
          logger.warn({ err: error }, `[SyncVaultController] Job ${id}: queue entry not removed`)
        }
        // The worker may have started it between our read and finishRun.
        await runner.cancel(latest.id).catch(() => false)
        return this.ok(response, done, 'Cancelled.')
      }

      const stopped = await runner.cancel(latest.id)
      if (!stopped) {
        throw new SyncVaultError(
          'invalid_state',
          'The run is still measuring the source. Try again in a moment.'
        )
      }
      const done = await service.finishRun(latest.id, {
        result: { ...cancelled, summary: 'Cancelled.' },
      })
      return this.ok(response, done, 'Cancelled.')
    })
  }

  async listRuns({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to list runs', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.listRuns(id))
    })
  }

  async runLog({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to read the run log', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.runLog(id))
    })
  }

  // ── Recently removed ──

  async listRemoved({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to list removed files', async () => {
      const id = await this.idOf(request)
      const { service } = await syncVaultContext()
      return this.ok(response, await service.listRemoved(id))
    })
  }

  async restore({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to restore the file', async () => {
      const id = await this.idOf(request)
      const { stamp, path } = await request.validateUsing(restoreSyncVaultFileValidator)
      const { service } = await syncVaultContext()
      const result = await service.restore(id, stamp, path)
      return this.ok(response, result, result.message)
    })
  }

  // ── Helpers ──

  private async idOf(request: HttpContext['request']): Promise<number> {
    const { id } = await syncVaultIdParamsValidator.validate(request.params())
    return id
  }

  private ok(response: Response, data: unknown, message?: string) {
    response.header('Cache-Control', 'no-store')
    return response.send(message ? { success: true, message, data } : { success: true, data })
  }

  /** Runs a handler and maps validation errors and SyncVaultErrors to their status codes. */
  private async handle(response: Response, failure: string, fn: () => Promise<unknown>) {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof vineErrors.E_VALIDATION_ERROR) {
        // vine's messages name the field and the rule, never the value.
        return response.status(400).send({
          success: false,
          message: 'Some fields are not valid.',
          error: 'invalid',
          errors: (error as { messages?: unknown }).messages ?? [],
        })
      }
      if (error instanceof SyncVaultError) {
        return response.status(STATUS_FOR[error.code] ?? 500).send({
          success: false,
          message: error.message,
          error: error.code,
          field: error.field,
        })
      }
      // Never log the request body: it may hold a password or a token.
      logger.error({ err: error }, `[SyncVaultController] ${failure}`)
      return response.status(500).send({ success: false, message: failure })
    }
  }
}
