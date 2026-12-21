import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  RESERVED_SLUGS,
  formatStamp,
  isPathUnder,
  isStamp,
  parseStamp,
  resolveUnder,
  validateRestorePath,
  validateSlug,
  validateSourcePath,
} from '../../app/utils/sync_vault_paths.js'

// ── Slugs ─────────────────────────────────────────────────────────────────────

test('slug: lowercase letters, digits and dashes, 1-48 chars, starting with a letter or digit', () => {
  for (const slug of ['cabnet', 'a', '0', 'home-photos', '2026-taxes', 'a' + 'b'.repeat(47)]) {
    assert.equal(validateSlug(slug), null, slug)
  }
  for (const slug of [
    '',
    'a' + 'b'.repeat(48),
    'Cabnet',
    '-x',
    'a_b',
    'a.b',
    'a b',
    'a/b',
    '..',
    '../etc',
    'é',
    'a\n',
    null,
    undefined,
    42,
  ]) {
    assert.ok(validateSlug(slug), JSON.stringify(slug))
  }
})

test('slug: reserved names are refused by name', () => {
  assert.deepEqual([...RESERVED_SLUGS].sort(), ['.trash', '_restored'])
  for (const slug of RESERVED_SLUGS) {
    assert.match(validateSlug(slug)!, /reserved/, slug)
  }
})

// ── Source and restore paths ──────────────────────────────────────────────────

test('source path: relative, no .., no leading slash, no empty parts, no backslashes', () => {
  for (const p of [
    '',
    'Cabnet',
    'Cabnet/Shared Docs',
    'a/b/c',
    'Photos 2026',
    '.hidden',
    'a..b',
    '...',
  ]) {
    assert.equal(validateSourcePath(p), null, JSON.stringify(p))
  }
  for (const p of [
    '..',
    '../x',
    'a/../b',
    'a/..',
    '.',
    './a',
    '/Cabnet',
    '/',
    'a//b',
    'a/',
    '//',
    'a\\b',
    '..\\x',
    'a\nb',
    'a\0b',
    'x'.repeat(1025),
    null,
    7,
  ]) {
    assert.ok(validateSourcePath(p), JSON.stringify(p))
  }
})

test('restore path: same rules, and never empty', () => {
  assert.equal(validateRestorePath('docs/report.pdf'), null)
  for (const p of ['', '..', '../../etc/passwd', '/etc/passwd', 'a//b', 'a\\b', undefined]) {
    assert.ok(validateRestorePath(p), JSON.stringify(p))
  }
})

test('isPathUnder: same folder or below, never a sibling with the same prefix', () => {
  const root = '/vault/.trash/cabnet/2026-12-01T0300'
  assert.equal(isPathUnder(root, root), true)
  assert.equal(isPathUnder(root, `${root}/a/b.txt`), true)
  assert.equal(isPathUnder(root, `${root}/`), true)
  assert.equal(isPathUnder(root, `${root}x/a`), false)
  assert.equal(isPathUnder(root, '/vault/.trash/cabnet'), false)
  assert.equal(isPathUnder(root, `${root}/../../other/x`), false)
  assert.equal(isPathUnder('/vault/cabnet', '/vault/cabnet-evil/x'), false)
})

test('symlink escape: a realpath outside the root is refused even when the input path looked fine', () => {
  // The service passes fs.realpath() results; a link inside the trash pointing at /etc resolves outside.
  const root = '/app/storage/vault/.trash/cabnet/2026-12-01T0300'
  const lookedFine = `${root}/innocent-link/passwd`
  const realpath = '/etc/passwd'
  assert.equal(validateRestorePath('innocent-link/passwd'), null)
  assert.equal(isPathUnder(root, lookedFine), true)
  assert.equal(isPathUnder(root, realpath), false)
  assert.equal(isPathUnder('/app/storage/vault', '/app/storage/vault-other/x'), false)
})

test('resolveUnder: joins inside the root, refuses invalid or escaping paths', () => {
  const root = '/vault/.trash/cabnet/2026-12-01T0300'
  assert.equal(resolveUnder(root, 'a/b.txt'), `${root}/a/b.txt`)
  for (const p of ['../x', '../../../../etc/passwd', '/etc/passwd', '', 'a/../../x']) {
    assert.equal(resolveUnder(root, p), null, p)
  }
})

// ── Stamps ────────────────────────────────────────────────────────────────────

test('formatStamp uses local time, YYYY-MM-DDTHHMM, zero-padded', () => {
  assert.equal(formatStamp(new Date(2026, 0, 5, 3, 7)), '2026-01-05T0307')
  assert.equal(formatStamp(new Date(2026, 11, 31, 23, 59, 59)), '2026-12-31T2359')
  assert.throws(() => formatStamp(new Date('nope')))
})

test('stamp round trip: parse(format(d)) is d to the minute, format(parse(s)) is s', () => {
  for (const d of [
    new Date(2026, 0, 1, 0, 0),
    new Date(2026, 6, 15, 12, 34),
    new Date(2028, 1, 29, 23, 59),
  ]) {
    const s = formatStamp(d)
    assert.equal(parseStamp(s)!.getTime(), d.getTime(), s)
  }
  for (const s of ['2026-12-21T0315', '2024-02-29T0000']) {
    assert.equal(formatStamp(parseStamp(s)!), s)
    assert.equal(isStamp(s), true)
  }
})

test('parseStamp returns null for garbage and impossible dates', () => {
  for (const s of [
    '',
    'yesterday',
    '2026-12-21',
    '2026-12-21T03:15',
    '2026-12-21T315',
    '2026-12-21T03150',
    ' 2026-12-21T0315',
    '2026-12-21T0315 ',
    '2026-13-01T0000',
    '2026-00-01T0000',
    '2026-02-30T0000',
    '2026-02-29T0000',
    '2026-12-32T0000',
    '2026-12-21T2400',
    '2026-12-21T2360',
    '2026-12-21T0315.bak',
    '../2026-12-21T0315',
    null,
    20261221,
  ]) {
    assert.equal(parseStamp(s), null, JSON.stringify(s))
    assert.equal(isStamp(s), false)
  }
})
