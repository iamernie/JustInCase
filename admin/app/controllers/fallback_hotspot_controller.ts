/**
 * Fallback Hotspot (JustInCase fork): settings, status and manual commands for the
 * host agent. Routes live under /api/system/fallback-hotspot (start/routes.ts).
 *
 * Responses are `{ success, data | message }`. The PSK only leaves the server in
 * GET settings?reveal=1, and settings responses are never cached.
 */
import { FallbackHotspotService } from '#services/fallback_hotspot_service'
import {
  fallbackHotspotSettingsQueryValidator,
  updateFallbackHotspotSettingsValidator,
} from '#validators/fallbackHotspot'
import type { FallbackHotspotCommand } from '../../types/fallback-hotspot.js'
import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'

@inject()
export default class FallbackHotspotController {
  constructor(private fallbackHotspotService: FallbackHotspotService) {}

  async status({ response }: HttpContext) {
    try {
      const status = await this.fallbackHotspotService.getStatus()
      return response.send({ success: true, data: status })
    } catch (error) {
      logger.error({ err: error }, '[FallbackHotspotController] Failed to read hotspot status')
      return response.status(500).send({ success: false, message: 'Failed to read hotspot status' })
    }
  }

  async getSettings({ request, response }: HttpContext) {
    const { reveal } = await request.validateUsing(fallbackHotspotSettingsQueryValidator)
    try {
      const settings = await this.fallbackHotspotService.getSettings({ reveal: reveal === true })
      response.header('Cache-Control', 'no-store')
      return response.send({ success: true, data: settings })
    } catch (error) {
      logger.error({ err: error }, '[FallbackHotspotController] Failed to read hotspot settings')
      return response.status(500).send({ success: false, message: 'Failed to read hotspot settings' })
    }
  }

  async saveSettings({ request, response }: HttpContext) {
    const payload = await request.validateUsing(updateFallbackHotspotSettingsValidator)
    try {
      const result = await this.fallbackHotspotService.saveSettings(payload)
      if (!result.saved) {
        return response.status(422).send({ success: false, message: result.message })
      }
      response.header('Cache-Control', 'no-store')
      return response.send({
        success: true,
        message: result.message,
        data: {
          agent_reachable: result.agent_reachable,
          agent_present: result.agent_present,
          settings: result.settings,
        },
      })
    } catch (error) {
      // Never log the request body: it may hold the password.
      logger.error({ err: error }, '[FallbackHotspotController] Failed to save hotspot settings')
      return response.status(500).send({ success: false, message: 'Failed to save hotspot settings' })
    }
  }

  async start(ctx: HttpContext) {
    return this.dispatch(ctx, 'start')
  }

  async stop(ctx: HttpContext) {
    return this.dispatch(ctx, 'stop')
  }

  /**
   * Asks the agent for an immediate check. The agent acts within about a second, but
   * the request path never sleeps: the reply carries the status as it is right now and
   * the UI's status polling picks up the fresh result.
   */
  async check(ctx: HttpContext) {
    return this.dispatch(ctx, 'check')
  }

  private async dispatch({ response }: HttpContext, cmd: FallbackHotspotCommand) {
    try {
      const result = await this.fallbackHotspotService.request(cmd)
      const status = await this.fallbackHotspotService.getStatus()
      if (result.accepted) {
        return response.send({
          success: true,
          message: result.message,
          data: { accepted: true, id: result.id, status },
        })
      }
      const code =
        result.reason === 'pending' ? 409 : result.reason === 'agent_missing' ? 503 : result.reason === 'invalid' ? 422 : 500
      return response.status(code).send({
        success: false,
        message: result.message,
        data: { accepted: false, reason: result.reason, status },
      })
    } catch (error) {
      logger.error({ err: error }, `[FallbackHotspotController] Failed to send hotspot command: ${cmd}`)
      return response.status(500).send({ success: false, message: 'Failed to send the hotspot command' })
    }
  }
}
