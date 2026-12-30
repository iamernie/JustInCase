/*
|--------------------------------------------------------------------------
| Sites routes (JustInCase fork)
|--------------------------------------------------------------------------
|
| Every Sites page and API route lives here, behind one import line in
| start/routes.ts. The API sits under /api/system/sites; the two pages only
| render their Inertia page.
|
*/
import SitesController from '#controllers/sites_controller'
import router from '@adonisjs/core/services/router'
import { documented } from '#start/openapi/documented'
import {
  createSiteValidator,
  siteFoldersQueryValidator,
  siteIdParamsValidator,
  updateSiteValidator,
} from '#validators/sites'

router.on('/sites').renderInertia('sites')
router.on('/settings/sites').renderInertia('settings/sites')

router
  .group(() => {
    documented(router.get('/overview', [SitesController, 'overview']), {
      summary: 'Get the Sites server state and every site with its folder status',
      tags: ['system'],
    })
    documented(router.get('/folders', [SitesController, 'folders']), {
      summary: 'List the child folders of a Sites folder picker path (one level)',
      tags: ['system'],
      query: siteFoldersQueryValidator,
    })
    documented(router.post('/', [SitesController, 'create']), {
      summary: 'Add a site (starts the Sites server install when it is not installed)',
      tags: ['system'],
      request: createSiteValidator,
    })
    documented(router.put('/:id', [SitesController, 'update']), {
      summary: 'Edit a site (a blank password keeps the stored one)',
      tags: ['system'],
      params: siteIdParamsValidator,
      request: updateSiteValidator,
    })
    documented(router.delete('/:id', [SitesController, 'destroy']), {
      summary: 'Remove a site (its files are kept)',
      tags: ['system'],
      params: siteIdParamsValidator,
    })
    documented(router.post('/server/turn-on', [SitesController, 'turnOn']), {
      summary: 'Install the Sites server when missing, otherwise start it',
      tags: ['system'],
    })
  })
  .prefix('/api/system/sites')
