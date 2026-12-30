import logger from '@adonisjs/core/services/logger'
import type { ApplicationService } from '@adonisjs/core/types'

/**
 * Sites (JustInCase fork): rebuild the nginx Sites config from the database on
 * every admin start (web environment only).
 *
 * Renders the rows, compares with the live files and, when they differ, checks
 * the new config with nginx -t (when the image is local), promotes it and
 * reloads a running server. A rejected config puts last-good back. Failures are
 * logged and never stop the admin.
 */
export default class JicSitesProvider {
  constructor(protected app: ApplicationService) {}

  async boot() {
    if (this.app.getEnvironment() !== 'web') return

    setImmediate(async () => {
      try {
        const { buildSitesServer } = await import('#services/sites_server')
        const server = await buildSitesServer()
        const result = await server.rebuild()
        logger.info(`[JicSitesProvider] Sites config at boot: ${result}`)
      } catch (err: any) {
        logger.error(`[JicSitesProvider] Sites config rebuild failed: ${err?.message ?? err}`)
        // Non-fatal: the Sites server keeps its last config.
      }
    })
  }
}
