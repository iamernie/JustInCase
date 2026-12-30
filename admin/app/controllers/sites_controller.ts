/**
 * Sites (JustInCase fork): the nginx Sites server and its sites, for the
 * settings page and the /sites page. Routes live in start/jic_sites_routes.ts
 * under /api/system/sites.
 *
 * Responses are `{ success, data | message }`, as in sync_vault_controller.ts.
 * Refusals add `error` (the SitesError code) and `field` (the input field).
 * Status codes: 400 invalid, 404 not found, 409 slug taken / port in use /
 * busy, 422 nginx rejected the config, 502 Docker failed, 500 otherwise.
 *
 * No response holds a password or a hash (views carry has_password only), no
 * response echoes the request body, and request bodies are never logged.
 */
import { SitesError, sitesContext, type SitesErrorCode } from '#services/sites_service'
import {
  createSiteValidator,
  siteFoldersQueryValidator,
  siteIdParamsValidator,
  updateSiteValidator,
} from '#validators/sites'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import { errors as vineErrors } from '@vinejs/vine'

const STATUS_FOR: Record<SitesErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  slug_taken: 409,
  port_in_use: 409,
  busy: 409,
  config_rejected: 422,
  docker_failed: 502,
}

type Response = HttpContext['response']

export default class SitesController {
  async overview({ response }: HttpContext) {
    return this.handle(response, 'Failed to read Sites status', async () => {
      const { service } = await sitesContext()
      return this.ok(response, await service.overview())
    })
  }

  async create({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to add the site', async () => {
      const payload = await request.validateUsing(createSiteValidator)
      const { service } = await sitesContext()
      return this.ok(response, await service.createSite(payload), 'Site added.')
    })
  }

  async update({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to save the site', async () => {
      const id = await this.idOf(request)
      const payload = await request.validateUsing(updateSiteValidator)
      const { service } = await sitesContext()
      return this.ok(response, await service.updateSite(id, payload), 'Site saved.')
    })
  }

  /** Removes the site only; its folder and files are kept. */
  async destroy({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to remove the site', async () => {
      const id = await this.idOf(request)
      const { service } = await sitesContext()
      return this.ok(response, await service.deleteSite(id), 'Site removed. Its files were kept.')
    })
  }

  async folders({ request, response }: HttpContext) {
    return this.handle(response, 'Failed to list folders', async () => {
      const { root, path } = await siteFoldersQueryValidator.validate(request.qs())
      const { service } = await sitesContext()
      return this.ok(response, await service.listFolders(root, path))
    })
  }

  /** Installs the server when it is missing, otherwise starts it. */
  async turnOn({ response }: HttpContext) {
    return this.handle(response, 'Failed to turn on the Sites server', async () => {
      const { service } = await sitesContext()
      return this.ok(response, await service.turnOn())
    })
  }

  // ── Helpers ──

  private async idOf(request: HttpContext['request']): Promise<number> {
    const { id } = await siteIdParamsValidator.validate(request.params())
    return id
  }

  private ok(response: Response, data: unknown, message?: string) {
    response.header('Cache-Control', 'no-store')
    return response.send(message ? { success: true, message, data } : { success: true, data })
  }

  /** Runs a handler and maps validation errors and SitesErrors to their status codes. */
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
      if (error instanceof SitesError) {
        return response.status(STATUS_FOR[error.code] ?? 500).send({
          success: false,
          message: error.message,
          error: error.code,
          field: error.field ?? undefined,
        })
      }
      // Never log the request body: it may hold a password.
      logger.error({ err: error }, `[SitesController] ${failure}`)
      return response.status(500).send({ success: false, message: failure })
    }
  }
}
