import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import { formatStamp } from '../../app/utils/sync_vault_paths.js'
import { TRASH_RETENTION_DAYS, listExpiredStamps } from '../../app/utils/sync_vault_prune.js'

// A zone with DST, for the window-across-DST case. Each spec file runs in its own process.
process.env.TZ = 'America/Toronto'

// Local-time constructor: 2026-12-21 14:00 on the device.
const NOW = new Date(2026, 11, 21, 14, 0)

test('default window is 7 days', () => {
  assert.equal(TRASH_RETENTION_DAYS, 7)
})

test('7-day edge: exactly 7 days old is kept, one minute older is expired', () => {
  const edge = '2026-12-14T1400'
  const older = '2026-12-14T1359'
  const newer = '2026-12-14T1401'
  assert.deepEqual(listExpiredStamps([edge, older, newer], NOW), [older])
})

test('recent, old and future stamps; result is oldest first without duplicates', () => {
  const stamps = [
    '2026-12-21T0300', // today
    '2026-12-01T0300',
    '2026-11-20T0300',
    '2026-12-01T0300', // duplicate
    '2027-01-05T0300', // clock skew: future
    '2026-12-10T2359',
  ]
  assert.deepEqual(listExpiredStamps(stamps, NOW), [
    '2026-11-20T0300',
    '2026-12-01T0300',
    '2026-12-10T2359',
  ])
})

test('unparsable folder names are never returned, even when they look ancient', () => {
  const junk = [
    '',
    '.',
    '..',
    'notes',
    '2001-01-01',
    '2001-01-01T00:00',
    '2001-02-30T0000',
    '2001-01-01T0000.partial',
    '../2001-01-01T0000',
    '2001-01-01T0000/..',
    ' 2001-01-01T0000',
  ]
  assert.deepEqual(listExpiredStamps(junk, NOW), [])
  assert.deepEqual(listExpiredStamps([...junk, '2001-01-01T0000'], NOW), ['2001-01-01T0000'])
})

test('custom window, and a bad window deletes nothing', () => {
  const stamps = ['2026-12-20T1500', '2026-12-19T1400', '2026-12-01T0000']
  assert.deepEqual(listExpiredStamps(stamps, NOW, 1), ['2026-12-01T0000', '2026-12-19T1400'])
  for (const days of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(listExpiredStamps(stamps, NOW, days), [], String(days))
  }
  assert.deepEqual(listExpiredStamps(stamps, new Date('nope')), [])
})

test('a stamp made by formatStamp 8 days ago expires; 6 days ago does not', () => {
  const eight = formatStamp(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 8, 9, 30))
  const six = formatStamp(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 6, 9, 30))
  assert.deepEqual(listExpiredStamps([six, eight], NOW), [eight])
})

test('the window is counted in calendar days across a DST change', () => {
  // Clocks went forward on 2026-03-08. A run at 2026-03-05 10:00 is exactly 7 local days
  // before 2026-03-12 10:00 (only 167 real hours), and is kept until a minute later.
  const now = new Date(2026, 2, 12, 10, 0)
  assert.deepEqual(listExpiredStamps(['2026-03-05T1000'], now), [])
  assert.deepEqual(listExpiredStamps(['2026-03-05T1000'], new Date(2026, 2, 12, 10, 1)), [
    '2026-03-05T1000',
  ])
})
