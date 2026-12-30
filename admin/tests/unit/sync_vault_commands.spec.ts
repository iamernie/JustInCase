import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildPostSizeArgv,
  buildPreflightArgv,
  buildPruneArgv,
  buildRestoreArgv,
  buildSyncArgv,
  isLocalOnly,
  isValidBwlimit,
  sourceRemotePath,
} from '../../app/utils/sync_vault_commands.js'
import type { SyncVaultCommandJob } from '../../types/sync-vault.js'

const JOB: SyncVaultCommandJob = {
  section: 'jic_3',
  kind: 'nextcloud',
  share: null,
  source_path: 'Cabnet/Shared Docs',
  slug: 'cabnet',
  stamp: '2026-12-21T0315',
  runId: 42,
  bwlimit: null,
  maxDelete: 250,
}

const CONF = ['--config', '/config/rclone.conf']

// ── Exact argv per mode ───────────────────────────────────────────────────────

test('preflight: size <section>:<path> --json', () => {
  assert.deepEqual(buildPreflightArgv(JOB), ['size', ...CONF, 'jic_3:Cabnet/Shared Docs', '--json'])
  assert.deepEqual(buildPreflightArgv({ section: 'jic_3', kind: 'webdav', share: null, source_path: '' }), [
    'size',
    ...CONF,
    'jic_3:',
    '--json',
  ])
})

test('sync: exact argv without bwlimit', () => {
  assert.deepEqual(buildSyncArgv(JOB), [
    'sync',
    ...CONF,
    'jic_3:Cabnet/Shared Docs',
    '/vault/cabnet',
    '--backup-dir',
    '/vault/.trash/cabnet/2026-12-21T0315',
    '--max-delete',
    '250',
    '--transfers',
    '2',
    '--checkers',
    '4',
    '--use-mmap',
    '--stats',
    '30s',
    '--stats-one-line',
    '--log-level',
    'INFO',
    '--log-file',
    '/logs/42.log',
  ])
})

test('post-size, prune and restore: exact argv', () => {
  assert.deepEqual(buildPostSizeArgv(JOB), ['size', ...CONF, '/vault/cabnet', '--json'])
  assert.deepEqual(buildPruneArgv({ slug: 'cabnet', stamp: '2026-12-01T0300' }), [
    'purge',
    ...CONF,
    '/vault/.trash/cabnet/2026-12-01T0300',
  ])
  assert.deepEqual(
    buildRestoreArgv({ slug: 'cabnet', stamp: '2026-12-01T0300', path: 'a b/report.pdf' }),
    [
      'copyto',
      ...CONF,
      '/vault/.trash/cabnet/2026-12-01T0300/a b/report.pdf',
      '/vault/_restored/cabnet/2026-12-01T0300/a b/report.pdf',
    ]
  )
})

// ── Source path (SMB share) ───────────────────────────────────────────────────

test('sourceRemotePath: SMB puts the share first and never yields a bare section', () => {
  const smb = { section: 'jic_1', kind: 'smb', share: 'Cabinet' }
  assert.equal(sourceRemotePath({ ...smb, source_path: '' }), 'jic_1:Cabinet')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Taxes' }), 'jic_1:Cabinet/Taxes')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Taxes/2025' }), 'jic_1:Cabinet/Taxes/2025')
  assert.throws(() => sourceRemotePath({ ...smb, share: null, source_path: '' }))
  assert.throws(() => sourceRemotePath({ ...smb, share: null, source_path: 'Taxes' }))
  assert.throws(() => sourceRemotePath({ ...smb, share: '', source_path: '' }))
})

test('sourceRemotePath: SMB folder naming the share (pre-fix rows) resolves to the share', () => {
  const smb = { section: 'jic_1', kind: 'smb', share: 'Cabinet' }
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Cabinet' }), 'jic_1:Cabinet')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'cabinet' }), 'jic_1:Cabinet')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'CABINET' }), 'jic_1:Cabinet')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Cabinet/Taxes' }), 'jic_1:Cabinet/Taxes')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'cabinet/Taxes/2025' }), 'jic_1:Cabinet/Taxes/2025')
  assert.equal(sourceRemotePath({ ...smb, source_path: '/Cabinet' }), 'jic_1:Cabinet')
  // Only a whole first segment matches: a longer name is a real subfolder.
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Cabinets' }), 'jic_1:Cabinet/Cabinets')
  assert.equal(sourceRemotePath({ ...smb, source_path: 'Taxes/Cabinet' }), 'jic_1:Cabinet/Taxes/Cabinet')
})

test('sourceRemotePath: other kinds are <section>:<source_path> as before', () => {
  for (const kind of ['nextcloud', 'webdav']) {
    assert.equal(sourceRemotePath({ section: 'jic_3', kind, share: null, source_path: '' }), 'jic_3:')
    assert.equal(
      sourceRemotePath({ section: 'jic_3', kind, share: null, source_path: 'Shared/Family' }),
      'jic_3:Shared/Family'
    )
    // A stray share value on a non-SMB row is ignored.
    assert.equal(
      sourceRemotePath({ section: 'jic_3', kind, share: 'X', source_path: 'Photos' }),
      'jic_3:Photos'
    )
  }
})

test('preflight and sync use the share for SMB', () => {
  const smbJob = { ...JOB, section: 'jic_1', kind: 'smb', share: 'Cabinet', source_path: '' }
  assert.deepEqual(buildPreflightArgv(smbJob), ['size', ...CONF, 'jic_1:Cabinet', '--json'])
  assert.equal(buildSyncArgv(smbJob)[3], 'jic_1:Cabinet')
  assert.equal(buildSyncArgv({ ...smbJob, source_path: 'Taxes' })[3], 'jic_1:Cabinet/Taxes')
  assert.throws(() => buildPreflightArgv({ ...smbJob, share: null }))
  assert.throws(() => buildSyncArgv({ ...smbJob, share: null }))
})

// ── Direction ─────────────────────────────────────────────────────────────────

test('direction is fixed: source is always the remote, destination always /vault/<slug>', () => {
  const argv = buildSyncArgv({ ...JOB, ...({ destination: '/etc', dest: 'jic_3:' } as object) })
  assert.equal(argv[3], 'jic_3:Cabnet/Shared Docs')
  assert.equal(argv[4], '/vault/cabnet')
  assert.equal(argv.includes('/etc'), false)
  // Every path argument that is not the source lives under /vault.
  for (const arg of argv.filter(
    (a) => a.startsWith('/') && !a.startsWith('/config') && !a.startsWith('/logs')
  )) {
    assert.ok(arg.startsWith('/vault/'), arg)
  }
})

test('builders refuse rows that could redirect a write or smuggle a flag', () => {
  const bad: Array<Partial<SyncVaultCommandJob>> = [
    { section: 'other' },
    { section: 'jic_3:/' },
    { section: '/vault' },
    { source_path: '../x' },
    { source_path: '/etc' },
    { source_path: 'a//b' },
    { slug: '../etc' },
    { slug: '.trash' },
    { slug: '_restored' },
    { slug: 'Cabnet' },
    { slug: '-x' },
    { stamp: 'yesterday' },
    { stamp: '2026-12-21T0315/../..' },
    { runId: 0 },
    { runId: 1.5 },
    { maxDelete: 0 },
    { maxDelete: Number.NaN },
  ]
  for (const patch of bad) {
    assert.throws(() => buildSyncArgv({ ...JOB, ...patch }), JSON.stringify(patch))
  }
  assert.throws(() => buildPreflightArgv({ section: 'jic_3', kind: 'webdav', share: null, source_path: '..' }))
  assert.throws(() => buildPostSizeArgv({ slug: '.trash' }))
  assert.throws(() => buildPruneArgv({ slug: 'cabnet', stamp: '..' }))
  assert.throws(() => buildPruneArgv({ slug: 'cabnet', stamp: '' }))
  for (const path of ['', '../../etc/passwd', '/etc/passwd', 'a/../../b', 'a\\b', 'a/./b', 'a/']) {
    assert.throws(() => buildRestoreArgv({ slug: 'cabnet', stamp: '2026-12-01T0300', path }), path)
  }
})

// ── bwlimit ───────────────────────────────────────────────────────────────────

test('bwlimit is appended only when it validates', () => {
  for (const bw of ['512K', '10M', '1G', '800']) {
    const argv = buildSyncArgv({ ...JOB, bwlimit: bw })
    assert.deepEqual(argv.slice(-2), ['--bwlimit', bw], bw)
    assert.equal(isValidBwlimit(bw), true)
  }
  for (const bw of [
    null,
    '',
    '10MB',
    '1.5M',
    '10m',
    '-1',
    '10M --delete-before',
    '10M;rm',
    ' 10M',
  ]) {
    const argv = buildSyncArgv({ ...JOB, bwlimit: bw as string | null })
    assert.equal(argv.includes('--bwlimit'), false, String(bw))
    assert.equal(argv[argv.length - 1], '/logs/42.log')
  }
})

// ── Local-only marking ────────────────────────────────────────────────────────

test('post_size, prune and restore are local only; preflight and sync use the network', () => {
  assert.equal(isLocalOnly('post_size'), true)
  assert.equal(isLocalOnly('prune'), true)
  assert.equal(isLocalOnly('restore'), true)
  assert.equal(isLocalOnly('preflight'), false)
  assert.equal(isLocalOnly('sync'), false)
})

test('local-only argv never names a remote', () => {
  const local = [
    buildPostSizeArgv(JOB),
    buildPruneArgv(JOB),
    buildRestoreArgv({ slug: JOB.slug, stamp: JOB.stamp, path: 'x.txt' }),
  ]
  for (const argv of local) {
    assert.equal(
      argv.some((a) => a.includes('jic_')),
      false,
      argv.join(' ')
    )
  }
})
