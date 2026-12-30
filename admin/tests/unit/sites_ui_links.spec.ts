/**
 * Sites UI: the link form used by the /sites page, the settings table and the
 * banner (inertia/lib/sites_ui.ts siteUrl, serverUrl, siteCards).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { serverUrl, siteCards, siteUrl } from '../../inertia/lib/sites_ui.js'
import type { SiteView, SitesOverview } from '../../types/sites.js'

function site(overrides: Partial<SiteView> = {}): SiteView {
  const slug = overrides.slug ?? 'recipes'
  return {
    id: 1,
    title: 'Recipes',
    slug,
    root: 'sites',
    folder: 'recipes',
    has_password: false,
    auth_user: null,
    show_on_home: true,
    enabled: true,
    path: `/sites/${slug}/`,
    status: { folder: 'ok', has_index: true, unreadable_count: 0, link_count: 0, last_change: null },
    ...overrides,
  }
}

test('siteUrl: http, the page host, the server port, /sites/<slug>/ with the trailing slash', () => {
  assert.equal(siteUrl('nomad.lan', 8510, 'recipes'), 'http://nomad.lan:8510/sites/recipes/')
  assert.equal(siteUrl('192.168.1.5', 8510, 'a-b-1'), 'http://192.168.1.5:8510/sites/a-b-1/')
})

test('siteUrl: an IPv6 host keeps its brackets', () => {
  assert.equal(siteUrl('[fd00::5]', 8510, 'x'), 'http://[fd00::5]:8510/sites/x/')
})

test('siteUrl and serverUrl: no port or no host gives no link', () => {
  assert.equal(siteUrl('nomad.lan', null, 'recipes'), null)
  assert.equal(siteUrl('', 8510, 'recipes'), null)
  assert.equal(serverUrl('nomad.lan', null), null)
})

test('serverUrl: the /sites/ address the banner shows', () => {
  assert.equal(serverUrl('nomad.lan', 8510), 'http://nomad.lan:8510/sites/')
})

test('siteCards: one card per enabled site, with the lock flag and the link text without http://', () => {
  const overview: SitesOverview = {
    server: { state: 'running', port: 8510, last_applied_at: null, last_error: null },
    sites: [
      site({ id: 1, title: 'Recipes', slug: 'recipes' }),
      site({ id: 2, title: 'Hidden', slug: 'hidden', enabled: false }),
      site({ id: 3, title: 'Notes', slug: 'notes', has_password: true, auth_user: 'notes', show_on_home: false }),
    ],
  }
  assert.deepEqual(siteCards(overview, 'nomad.lan'), [
    {
      id: 1,
      title: 'Recipes',
      url: 'http://nomad.lan:8510/sites/recipes/',
      linkText: 'nomad.lan:8510/sites/recipes/',
      locked: false,
    },
    {
      id: 3,
      title: 'Notes',
      url: 'http://nomad.lan:8510/sites/notes/',
      linkText: 'nomad.lan:8510/sites/notes/',
      locked: true,
    },
  ])
})

test('siteCards: without a port the cards have no link', () => {
  const overview: SitesOverview = {
    server: { state: 'not_installed', port: null, last_applied_at: null, last_error: null },
    sites: [site()],
  }
  const [card] = siteCards(overview, 'nomad.lan')
  assert.equal(card.url, null)
  assert.equal(card.linkText, null)
})
