/**
 * Sites UI: the server state banner and the site status words
 * (inertia/lib/sites_ui.ts serverBanner, serverServing, siteStatusWords).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { serverBanner, serverServing, siteStatusWords } from '../../inertia/lib/sites_ui.js'
import type { SiteStatus, SitesServerView } from '../../types/sites.js'

function server(overrides: Partial<SitesServerView> = {}): SitesServerView {
  return { state: 'running', port: 8510, last_applied_at: null, last_error: null, ...overrides }
}

function status(overrides: Partial<SiteStatus> = {}): SiteStatus {
  return { folder: 'ok', has_index: true, unreadable_count: 0, link_count: 0, last_change: null, ...overrides }
}

test('serverBanner: running shows the /sites/ address and no Turn on', () => {
  const b = serverBanner(server(), 2, 'nomad.lan')
  assert.equal(b.tone, 'success')
  assert.equal(b.title, 'Sites server is on')
  assert.match(b.message, /http:\/\/nomad\.lan:8510\/sites\//)
  assert.equal(b.turnOn, false)
  assert.equal(b.installing, false)
  assert.equal(b.detail, null)
})

test('serverBanner: installing shows the spinner state and polls, with no button', () => {
  const b = serverBanner(server({ state: 'installing' }), 1, 'h')
  assert.equal(b.installing, true)
  assert.equal(b.turnOn, false)
})

test('serverBanner: not installed with no sites says it installs with the first site', () => {
  const b = serverBanner(server({ state: 'not_installed', port: null }), 0, 'h')
  assert.equal(b.tone, 'info')
  assert.equal(b.title, 'Sites server is off')
  assert.match(b.message, /first site/)
  assert.equal(b.turnOn, true)
})

test('serverBanner: not installed while sites exist says they are kept but not served', () => {
  const one = serverBanner(server({ state: 'not_installed', port: null }), 1, 'h')
  assert.equal(one.tone, 'warning')
  assert.match(one.message, /Your 1 site is kept but not served/)
  assert.equal(one.turnOn, true)
  const many = serverBanner(server({ state: 'not_installed', port: null }), 3, 'h')
  assert.match(many.message, /Your 3 sites are kept/)
})

test('serverBanner: stopped offers Turn on', () => {
  const b = serverBanner(server({ state: 'stopped' }), 2, 'h')
  assert.equal(b.tone, 'warning')
  assert.equal(b.title, 'Sites server is off')
  assert.equal(b.turnOn, true)
  assert.match(b.message, /not being served/)
})

test('serverBanner: error shows last_error as the message and offers Turn on', () => {
  const b = serverBanner(server({ state: 'error', last_error: 'Port 8510 is already in use.' }), 1, 'h')
  assert.equal(b.tone, 'error')
  assert.equal(b.message, 'Port 8510 is already in use.')
  assert.equal(b.detail, null)
  assert.equal(b.turnOn, true)
})

test('serverBanner: error without last_error still says something plain', () => {
  const b = serverBanner(server({ state: 'error', last_error: null }), 1, 'h')
  assert.ok(b.message.length > 0)
})

test('serverBanner: a last_error on a running or stopped server shows as the detail line', () => {
  assert.equal(serverBanner(server({ last_error: 'bad line' }), 1, 'h').detail, 'bad line')
  assert.equal(serverBanner(server({ state: 'stopped', last_error: 'x' }), 1, 'h').detail, 'x')
  assert.equal(serverBanner(server({ last_error: '   ' }), 1, 'h').detail, null)
})

test('serverServing: only a running server serves', () => {
  assert.equal(serverServing(server()), true)
  for (const state of ['not_installed', 'installing', 'stopped', 'error'] as const) {
    assert.equal(serverServing(server({ state })), false, state)
  }
  assert.equal(serverServing(null), false)
})

test('siteStatusWords: the plain words for each folder state', () => {
  assert.deepEqual(siteStatusWords(status()), { tone: 'green', label: 'Ready', detail: null })
  assert.equal(siteStatusWords(status({ folder: 'missing' })).label, 'Folder not found')
  assert.match(siteStatusWords(status({ folder: 'unreadable' })).detail ?? '', /chmod -R o\+rX/)
  assert.equal(siteStatusWords(status({ folder: 'link' })).tone, 'red')
  assert.equal(siteStatusWords(status({ has_index: false })).detail, 'No index.html at the top of this folder')
  assert.equal(siteStatusWords(status({ link_count: 2 })).detail, '2 links will not be served')
  assert.equal(siteStatusWords(status({ link_count: 1 })).detail, '1 link will not be served')
  assert.equal(siteStatusWords(status({ unreadable_count: 3 })).tone, 'amber')
})
