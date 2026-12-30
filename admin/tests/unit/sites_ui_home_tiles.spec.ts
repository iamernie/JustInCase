/**
 * Sites UI: the per-site home tiles (inertia/lib/sites_ui.ts siteHomeTiles).
 * Pure node:test, nothing loaded at module scope beyond the pure module.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { SITE_HOME_TILE_ORDER, siteHomeTiles } from '../../inertia/lib/sites_ui.js'
import type { SiteView, SitesOverview, SitesServerView } from '../../types/sites.js'

function site(overrides: Partial<SiteView> = {}): SiteView {
  const slug = overrides.slug ?? 'joplin'
  return {
    id: 1,
    title: 'Joplin notes',
    slug,
    root: 'vault',
    folder: 'joplin',
    has_password: false,
    auth_user: null,
    show_on_home: true,
    enabled: true,
    path: `/sites/${slug}/`,
    status: { folder: 'ok', has_index: true, unreadable_count: 0, link_count: 0, last_change: null },
    ...overrides,
  }
}

function overview(sites: SiteView[], server: Partial<SitesServerView> = {}): SitesOverview {
  return {
    server: { state: 'running', port: 8510, last_applied_at: null, last_error: null, ...server },
    sites,
  }
}

test('siteHomeTiles: no overview yet gives no tiles', () => {
  assert.deepEqual(siteHomeTiles(undefined, 'nomad.lan'), [])
  assert.deepEqual(siteHomeTiles(null, 'nomad.lan'), [])
})

test('siteHomeTiles: an enabled site on home becomes a tile linking to the server port', () => {
  const tiles = siteHomeTiles(overview([site()]), 'nomad.lan')
  assert.deepEqual(tiles, [
    {
      label: 'Joplin notes',
      to: 'http://nomad.lan:8510/sites/joplin/',
      target: '_blank',
      description: 'Your site',
      installed: true,
      displayOrder: SITE_HOME_TILE_ORDER,
      poweredBy: null,
    },
  ])
  assert.equal(SITE_HOME_TILE_ORDER, 45)
})

test('siteHomeTiles: only enabled sites with show_on_home, in the API order', () => {
  const tiles = siteHomeTiles(
    overview([
      site({ id: 1, title: 'A', slug: 'a' }),
      site({ id: 2, title: 'B', slug: 'b', show_on_home: false }),
      site({ id: 3, title: 'C', slug: 'c', enabled: false }),
      site({ id: 4, title: 'D', slug: 'd' }),
    ]),
    'nomad.lan'
  )
  assert.deepEqual(
    tiles.map((t) => t.label),
    ['A', 'D']
  )
})

test('siteHomeTiles: a site with a password still gets its tile and says it asks for a login', () => {
  const [tile] = siteHomeTiles(
    overview([site({ has_password: true, auth_user: 'joplin' })]),
    'nomad.lan'
  )
  assert.equal(tile.to, 'http://nomad.lan:8510/sites/joplin/')
  assert.match(tile.description, /password/)
})

test('siteHomeTiles: none while the server is not installed or has no port', () => {
  assert.deepEqual(siteHomeTiles(overview([site()], { state: 'not_installed', port: null }), 'h'), [])
  assert.deepEqual(siteHomeTiles(overview([site()], { state: 'not_installed', port: 8510 }), 'h'), [])
  assert.deepEqual(siteHomeTiles(overview([site()], { state: 'running', port: null }), 'h'), [])
})

test('siteHomeTiles: a stopped, installing or failing server keeps the tiles', () => {
  for (const state of ['stopped', 'installing', 'error'] as const) {
    assert.equal(siteHomeTiles(overview([site()], { state }), 'h').length, 1, state)
  }
})

test('siteHomeTiles: uses the published port the owner set', () => {
  const [tile] = siteHomeTiles(overview([site()], { port: 9001 }), '192.168.1.20')
  assert.equal(tile.to, 'http://192.168.1.20:9001/sites/joplin/')
})
