import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import { computeNextRun, isDue, parseScheduleTime } from '../../app/utils/sync_vault_schedule.js'
import type { SyncVaultScheduleFields } from '../../types/sync-vault.js'

// Pin a zone with DST so the boundary tests mean something on any machine.
// node --test runs each spec file in its own process, so this does not leak.
process.env.TZ = 'America/Toronto'

const HOUR = 3_600_000

const daily = (
  time: string,
  extra: Partial<SyncVaultScheduleFields> = {}
): SyncVaultScheduleFields => ({
  schedule_kind: 'daily',
  schedule_hours: null,
  schedule_time: time,
  enabled: true,
  ...extra,
})

const everyHours = (
  h: number | null,
  extra: Partial<SyncVaultScheduleFields> = {}
): SyncVaultScheduleFields => ({
  schedule_kind: 'every_hours',
  schedule_hours: h,
  schedule_time: null,
  enabled: true,
  ...extra,
})

test('the zone override took effect (EST in winter, EDT in summer)', () => {
  assert.equal(new Date('2026-01-15T12:00:00Z').getTimezoneOffset(), 300)
  assert.equal(new Date('2026-07-15T12:00:00Z').getTimezoneOffset(), 240)
})

test('manual and disabled jobs are never scheduled', () => {
  const now = new Date('2026-12-21T10:00:00-05:00')
  assert.equal(computeNextRun({ ...daily('03:00'), schedule_kind: 'manual' }, now), null)
  assert.equal(computeNextRun(daily('03:00', { enabled: false }), now), null)
  assert.equal(computeNextRun(everyHours(6, { enabled: false }), now), null)
})

test('every_hours: now + H hours; malformed hours give null', () => {
  const now = new Date('2026-12-21T10:00:00-05:00')
  assert.equal(computeNextRun(everyHours(6), now)!.getTime(), now.getTime() + 6 * HOUR)
  assert.equal(computeNextRun(everyHours(1), now)!.getTime(), now.getTime() + HOUR)
  assert.equal(computeNextRun(everyHours(168), now)!.getTime(), now.getTime() + 168 * HOUR)
  for (const h of [0, 169, 1.5, -3, null, Number.NaN]) {
    assert.equal(computeNextRun(everyHours(h), now), null, String(h))
  }
})

test('daily: later today when the time is still ahead, tomorrow when it has passed or is now', () => {
  const now = new Date('2026-12-21T10:00:00-05:00')
  assert.equal(
    computeNextRun(daily('22:30'), now)!.toISOString(),
    new Date('2026-12-21T22:30:00-05:00').toISOString()
  )
  assert.equal(
    computeNextRun(daily('03:00'), now)!.toISOString(),
    new Date('2026-12-22T03:00:00-05:00').toISOString()
  )
  assert.equal(
    computeNextRun(daily('10:00'), now)!.toISOString(),
    new Date('2026-12-22T10:00:00-05:00').toISOString()
  )
  // Year rollover.
  const nye = new Date('2026-12-31T23:00:00-05:00')
  assert.equal(
    computeNextRun(daily('00:15'), nye)!.toISOString(),
    new Date('2027-01-01T00:15:00-05:00').toISOString()
  )
  for (const t of ['3:00', '24:00', '12:60', '', 'noon', null]) {
    assert.equal(computeNextRun(daily(t as string), now), null, String(t))
  }
})

test('daily across DST: the next run stays at 03:00 local, not 24 h later', () => {
  // Spring forward: Sun 2026-03-08 02:00 EST -> 03:00 EDT. Saturday noon EST to Sunday 03:00 EDT is 14 h.
  const sat = new Date('2026-03-07T12:00:00-05:00')
  const spring = computeNextRun(daily('03:00'), sat)!
  assert.equal(spring.toISOString(), new Date('2026-03-08T03:00:00-04:00').toISOString())
  assert.equal(spring.getHours(), 3)
  assert.equal(spring.getTime() - sat.getTime(), 14 * HOUR)

  // Fall back: Sun 2026-11-01 02:00 EDT -> 01:00 EST. Saturday noon EDT to Sunday 03:00 EST is 16 h.
  const satFall = new Date('2026-10-31T12:00:00-04:00')
  const fall = computeNextRun(daily('03:00'), satFall)!
  assert.equal(fall.toISOString(), new Date('2026-11-01T03:00:00-05:00').toISOString())
  assert.equal(fall.getHours(), 3)
  assert.equal(fall.getTime() - satFall.getTime(), 16 * HOUR)

  // And the day after the change is back to a 24 h gap at 03:00.
  const after = computeNextRun(daily('03:00'), new Date(fall.getTime() + 60_000))!
  assert.equal(after.toISOString(), new Date('2026-11-02T03:00:00-05:00').toISOString())
})

test('daily at a time skipped by spring forward still gives a valid run that day', () => {
  const sat = new Date('2026-03-07T12:00:00-05:00')
  const next = computeNextRun(daily('02:30'), sat)!
  assert.equal(Number.isNaN(next.getTime()), false)
  assert.equal(next.getDate(), 8)
  assert.equal(next.getTime() > sat.getTime(), true)
})

test('parseScheduleTime', () => {
  assert.deepEqual(parseScheduleTime('00:00'), [0, 0])
  assert.deepEqual(parseScheduleTime('23:59'), [23, 59])
  assert.equal(parseScheduleTime('7:05'), null)
})

test('isDue: enabled, scheduled and next_run_at reached', () => {
  const now = new Date('2026-12-21T10:00:00-05:00')
  const past = new Date(now.getTime() - 1)
  const future = new Date(now.getTime() + 1)
  assert.equal(isDue(everyHours(6, { next_run_at: past }), now), true)
  assert.equal(isDue(everyHours(6, { next_run_at: now }), now), true)
  assert.equal(isDue(everyHours(6, { next_run_at: future }), now), false)
  assert.equal(isDue(everyHours(6, { next_run_at: null }), now), false)
  assert.equal(isDue(everyHours(6, { next_run_at: past, enabled: false }), now), false)
  assert.equal(isDue({ ...daily('03:00'), schedule_kind: 'manual', next_run_at: past }, now), false)
  assert.equal(isDue(daily('03:00', { next_run_at: new Date('nope') }), now), false)
})
