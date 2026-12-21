import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SYNC_VAULT_FLOOR_BYTES,
  evaluatePreflight,
  formatSize,
  maxDeleteFor,
} from '../../app/utils/sync_vault_preflight.js'
import type { SyncVaultPreflightInput } from '../../types/sync-vault.js'

const GiB = 1024 ** 3
const FLOOR = 5 * GiB

const base: SyncVaultPreflightInput = {
  freeBytes: 100 * GiB,
  floorBytes: FLOOR,
  sourceBytes: 10 * GiB,
  sourceCount: 1000,
  folderBytes: 9 * GiB,
  folderCount: 900,
  maxBytes: null,
}

const reasonOf = (patch: Partial<SyncVaultPreflightInput>) => {
  const r = evaluatePreflight({ ...base, ...patch })
  return r.ok ? 'ok' : r.reason
}

test('floor constant matches MIN_FREE_BYTES (5 GiB)', () => {
  assert.equal(SYNC_VAULT_FLOOR_BYTES, FLOOR)
})

test('a normal run passes', () => {
  assert.deepEqual(evaluatePreflight(base), { ok: true })
})

test('disk_floor: below the floor refuses, exactly at the floor passes the floor rule', () => {
  const r = evaluatePreflight({ ...base, freeBytes: FLOOR - 1, sourceBytes: 0, folderBytes: 0 })
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.reason, 'disk_floor')
  assert.match(!r.ok ? r.message : '', /Not enough free space/)
  // At the floor with an empty source and no folder: source 0 + floor <= free + 0, so it passes.
  assert.equal(
    reasonOf({ freeBytes: FLOOR, sourceBytes: 0, sourceCount: 0, folderBytes: 0, folderCount: 0 }),
    'ok'
  )
  // The floor wins over every other rule.
  assert.equal(reasonOf({ freeBytes: 1, sourceCount: 0, maxBytes: 1 }), 'disk_floor')
})

test('needs_space: source + floor must fit in free + current folder size, boundary included', () => {
  // 10 + 5 = 15 GiB needed; free 6 + folder 9 = 15 GiB available: allowed.
  assert.equal(reasonOf({ freeBytes: 6 * GiB, folderBytes: 9 * GiB }), 'ok')
  // One byte more than that: refused.
  const r = evaluatePreflight({ ...base, freeBytes: 6 * GiB, folderBytes: 9 * GiB - 1 })
  assert.equal(!r.ok && r.reason, 'needs_space')
  assert.equal(!r.ok && r.message, 'Needs about 10.0 GB, 6.0 GB free.')
  // A first sync of a big source onto a small disk.
  assert.equal(
    reasonOf({ freeBytes: 20 * GiB, sourceBytes: 30 * GiB, folderBytes: 0 }),
    'needs_space'
  )
})

test('over_cap: only when a cap is set and the source is above it; equal passes', () => {
  assert.equal(reasonOf({ maxBytes: 10 * GiB }), 'ok')
  assert.equal(reasonOf({ maxBytes: null }), 'ok')
  assert.equal(reasonOf({ maxBytes: undefined }), 'ok')
  const r = evaluatePreflight({ ...base, maxBytes: 10 * GiB - 1 })
  assert.equal(!r.ok && r.reason, 'over_cap')
  assert.match(!r.ok ? r.message : '', /^Source is 10\.0 GB, over this job's cap of 10\.0 GB\.$/)
})

test('source_empty: an empty source over a folder with files is refused unless the user said run anyway', () => {
  const empty = { sourceBytes: 0, sourceCount: 0 }
  const r = evaluatePreflight({ ...base, ...empty })
  assert.equal(!r.ok && r.reason, 'source_empty')
  assert.match(!r.ok ? r.message : '', /Source looks empty/)
  assert.equal(reasonOf({ ...empty, allowEmptySource: true }), 'ok')
  // First sync of an empty source: nothing to lose, allowed.
  assert.equal(reasonOf({ ...empty, folderBytes: 0, folderCount: 0 }), 'ok')
  // One file at the source is not "empty".
  assert.equal(reasonOf({ sourceBytes: 1, sourceCount: 1 }), 'ok')
})

test('unreadable numbers refuse the run', () => {
  assert.equal(reasonOf({ freeBytes: Number.NaN }), 'disk_floor')
  assert.equal(reasonOf({ freeBytes: -1 }), 'disk_floor')
  assert.equal(reasonOf({ sourceBytes: Number.NaN }), 'needs_space')
  assert.equal(reasonOf({ sourceCount: Number.POSITIVE_INFINITY }), 'needs_space')
  assert.equal(reasonOf({ folderBytes: undefined as unknown as number }), 'needs_space')
})

test('messages are plain words, with sizes in GB', () => {
  assert.equal(formatSize(FLOOR), '5.0 GB')
  assert.equal(formatSize(512), '512 bytes')
  assert.equal(formatSize(1536 * 1024), '1.5 MB')
  assert.equal(formatSize(2 * 1024 * GiB), '2.0 TB')
})

test('maxDeleteFor: max(100, floor(25% of the last file count))', () => {
  assert.equal(maxDeleteFor(0), 100)
  assert.equal(maxDeleteFor(399), 100)
  assert.equal(maxDeleteFor(400), 100)
  assert.equal(maxDeleteFor(403), 100)
  assert.equal(maxDeleteFor(404), 101)
  assert.equal(maxDeleteFor(10_000), 2500)
  assert.equal(maxDeleteFor(10_003), 2500)
  for (const n of [null, undefined, Number.NaN, -5]) {
    assert.equal(maxDeleteFor(n as number | null | undefined), 100, String(n))
  }
})
