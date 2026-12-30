import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { posix } from 'node:path'

import {
  RCLONE_IMAGE,
  SYNC_VAULT_LABEL,
  SYNC_VAULT_MEMORY_BYTES,
  SYNC_VAULT_NETWORK,
  SYNC_VAULT_RUN_LABEL,
  SyncVaultRunner,
  buildContainerSpec,
  buildRunConfig,
  demuxDockerLogs,
  findErrorLine,
  findStatsLine,
  looksLikeSigninProblem,
  mapExitCode,
  parseSizeJson,
  planTokenWriteBack,
  type ContainerLike,
  type DockerServiceLike,
  type FsLike,
  type SyncVaultContainerSpec,
} from '../../app/services/sync_vault_runner.js'
import { buildSyncArgv } from '../../app/utils/sync_vault_commands.js'
import { scrubForLog } from '../../app/utils/sync_vault_conf.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const OLD_TOKEN =
  '{"access_token":"AAA-old","token_type":"Bearer","refresh_token":"RRR-old","expiry":"2026-12-21T10:00:00Z"}'
const NEW_TOKEN =
  '{"access_token":"BBB-new","token_type":"Bearer","refresh_token":"SSS-new","expiry":"2026-12-21T11:00:00Z"}'
const SECRETS = ['AAA-old', 'RRR-old', 'BBB-new', 'SSS-new', 'obscured-pass-1', 'obscured-pass-3']

const MASTER = [
  '# managed by JustInCase',
  '[jic_1]',
  'type = webdav',
  'url = https://cloud.example/remote.php/dav/files/someone',
  'vendor = nextcloud',
  'user = someone',
  'pass = obscured-pass-1',
  '',
  '[jic_2]',
  'type = onedrive',
  `token = ${OLD_TOKEN}`,
  'drive_id = b!xyz',
  'drive_type = personal',
  '',
  '[jic_3]',
  'type = smb',
  'host = nas.local',
  'pass = obscured-pass-3',
  '',
].join('\n')

const ROOT = '/app/storage'
const HOST_ROOT = '/srv/jic/storage'
const MASTER_PATH = `${ROOT}/sync-vault/rclone.conf`
const STAMP = '2026-12-21T1400'
const STATS = '2026/12/21 14:00:30 INFO  :    1.200 GiB / 5.000 GiB, 24%, 3.000 MiB/s, ETA 22m'

const JOB = {
  id: 4,
  slug: 'cabnet',
  source_path: 'Cabnet',
  bwlimit: null,
  remote_kind: 'nextcloud',
  remote_share: null,
}
const REMOTE = { id: 2, rclone_section: 'jic_2' }

function frame(type: 1 | 2, s: string): Buffer {
  const body = Buffer.from(s, 'utf8')
  const head = Buffer.alloc(8)
  head[0] = type
  head.writeUInt32BE(body.length, 4)
  return Buffer.concat([head, body])
}

// ── Fakes: in-memory fs and Docker ────────────────────────────────────────────

const fsError = (code: string, p: string) => Object.assign(new Error(`${code}: ${p}`), { code })

class MemFs implements FsLike {
  files = new Map<string, { data: string; mode: number }>()
  dirs = new Map<string, number>()

  async readFile(p: string): Promise<string> {
    const f = this.files.get(p)
    if (!f) throw fsError('ENOENT', p)
    return f.data
  }
  async writeFile(p: string, data: string, opts: { mode: number; flag?: string }): Promise<void> {
    if (opts.flag === 'wx' && this.files.has(p)) throw fsError('EEXIST', p)
    this.files.set(p, { data, mode: opts.mode })
  }
  async mkdir(p: string, opts: { recursive: boolean; mode: number }): Promise<unknown> {
    for (let cur = p; cur !== '/' && cur !== '.'; cur = posix.dirname(cur)) {
      if (!this.dirs.has(cur)) this.dirs.set(cur, opts.mode)
    }
    return undefined
  }
  async chmod(p: string, mode: number): Promise<void> {
    if (this.files.has(p)) this.files.get(p)!.mode = mode
    else if (this.dirs.has(p)) this.dirs.set(p, mode)
    else throw fsError('ENOENT', p)
  }
  async rename(from: string, to: string): Promise<void> {
    const f = this.files.get(from)
    if (!f) throw fsError('ENOENT', from)
    this.files.delete(from)
    this.files.set(to, f)
  }
  async rm(p: string, opts: { recursive?: boolean; force?: boolean }): Promise<void> {
    const under = (k: string) => k === p || (opts.recursive && k.startsWith(`${p}/`))
    const existed = this.files.has(p) || this.dirs.has(p)
    for (const k of [...this.files.keys()]) if (under(k)) this.files.delete(k)
    for (const k of [...this.dirs.keys()]) if (under(k)) this.dirs.delete(k)
    if (!existed && !opts.force) throw fsError('ENOENT', p)
  }
  async readdir(p: string): Promise<string[]> {
    if (!this.dirs.has(p)) throw fsError('ENOENT', p)
    const names = new Set<string>()
    for (const k of [...this.files.keys(), ...this.dirs.keys()]) {
      if (posix.dirname(k) === p) names.add(posix.basename(k))
    }
    return [...names]
  }
}

type Behaviour = (
  spec: SyncVaultContainerSpec
) => Promise<{ exitCode: number; logs?: Buffer }> | { exitCode: number; logs?: Buffer }

class FakeContainer implements ContainerLike {
  exitCode = 0
  logBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  stopped = false
  removed = false
  id: string
  spec: SyncVaultContainerSpec
  private behaviour: Behaviour
  constructor(id: string, spec: SyncVaultContainerSpec, behaviour: Behaviour) {
    this.id = id
    this.spec = spec
    this.behaviour = behaviour
  }
  async start() {
    const r = await this.behaviour(this.spec)
    if (!this.stopped) this.exitCode = r.exitCode
    this.logBuf = r.logs ?? Buffer.alloc(0)
  }
  async wait() {
    return { StatusCode: this.exitCode }
  }
  async logs() {
    return this.logBuf
  }
  async stop() {
    this.stopped = true
    this.exitCode = 143
  }
  async remove() {
    this.removed = true
  }
}

class FakeDocker implements DockerServiceLike {
  pulls: string[] = []
  created: FakeContainer[] = []
  listed: Array<{ Id: string; Labels?: Record<string, string> }> = []
  removedIds: string[] = []
  behaviour: Behaviour = () => ({ exitCode: 0 })

  docker = {
    createContainer: async (spec: SyncVaultContainerSpec) => {
      const c = new FakeContainer(`id-${this.created.length + 1}`, spec, (s) => this.behaviour(s))
      this.created.push(c)
      return c
    },
    getContainer: (idOrName: string): ContainerLike => {
      const c = this.created.find((x) => x.id === idOrName || x.spec.name === idOrName)
      if (c) return c
      const removedIds = this.removedIds
      return {
        async start() {},
        async wait() {
          return { StatusCode: 0 }
        },
        async logs() {
          return Buffer.alloc(0)
        },
        async stop() {
          throw Object.assign(new Error('no such container'), { statusCode: 404 })
        },
        async remove() {
          removedIds.push(idOrName)
        },
      }
    },
    listContainers: async () => this.listed,
    listImages: async () => [] as Array<{ RepoTags?: string[] | null }>,
  }
  async pullImage(name: string) {
    this.pulls.push(name)
  }
  async getHostStorageRoot() {
    return HOST_ROOT
  }
}

function harness(opts: { production?: boolean } = {}) {
  const fs = new MemFs()
  fs.files.set(MASTER_PATH, { data: MASTER, mode: 0o600 })
  fs.dirs.set(`${ROOT}/sync-vault`, 0o700)
  const docker = new FakeDocker()
  const runner = new SyncVaultRunner({
    docker,
    fs,
    root: ROOT,
    production: opts.production ?? true,
  })
  return { fs, docker, runner }
}

const lines = (s: string) => s.split('\n')

// ── Per-run config extraction ─────────────────────────────────────────────────

test('per-run config holds only the job section: no other header, no other password', () => {
  const block = buildRunConfig(MASTER, 'jic_2')!
  assert.equal(
    block,
    [
      '[jic_2]',
      'type = onedrive',
      `token = ${OLD_TOKEN}`,
      'drive_id = b!xyz',
      'drive_type = personal',
      '',
    ].join('\n')
  )
  assert.equal((block.match(/^\[/gm) ?? []).length, 1)
  assert.ok(!block.includes('obscured-pass'))
  assert.ok(!block.includes('# managed'))
  assert.equal(buildRunConfig(MASTER, 'jic_9'), null)
})

// ── Token write-back ──────────────────────────────────────────────────────────

test('token write-back changes only the token line; every other line is byte-identical', () => {
  const runText = buildRunConfig(MASTER, 'jic_2')!.replace(OLD_TOKEN, NEW_TOKEN)
  const updated = planTokenWriteBack(MASTER, runText, 'jic_2')!
  assert.ok(updated)
  const before = lines(MASTER)
  const after = lines(updated)
  assert.equal(after.length, before.length)
  const changed = before.map((l, i) => (l === after[i] ? -1 : i)).filter((i) => i >= 0)
  assert.deepEqual(changed, [before.indexOf(`token = ${OLD_TOKEN}`)])
  assert.equal(after[changed[0]], `token = ${NEW_TOKEN}`)
})

test('token write-back: nothing to do for the same token, no token, or a non-JSON token', () => {
  assert.equal(planTokenWriteBack(MASTER, buildRunConfig(MASTER, 'jic_2')!, 'jic_2'), null)
  assert.equal(planTokenWriteBack(MASTER, buildRunConfig(MASTER, 'jic_1')!, 'jic_1'), null)
  assert.equal(planTokenWriteBack(MASTER, '[jic_2]\ntoken = not json\n', 'jic_2'), null)
})

// ── Scrubbing ─────────────────────────────────────────────────────────────────

test('a sample rclone log line loses its token, password and URL credentials', () => {
  const line =
    `2026/12/21 14:00:01 DEBUG : config: token = ${OLD_TOKEN} pass=hunter2 ` +
    'url https://someone:s3cret@cloud.example/remote.php --webdav-pass obscured-pass-1'
  const out = scrubForLog(line)
  for (const s of ['AAA-old', 'RRR-old', 'hunter2', 's3cret', 'obscured-pass-1'])
    assert.ok(!out.includes(s), s)
  assert.ok(out.includes('DEBUG : config: token = ***'))
})

test('error and stats lines come back scrubbed; sign-in problems are recognised', () => {
  const log = [
    STATS,
    "2026/12/21 14:00:31 ERROR : Failed to create file system: couldn't fetch token: invalid_grant refresh_token=RRR-old",
  ].join('\n')
  const err = findErrorLine(log)!
  assert.ok(err.startsWith('ERROR :'))
  assert.ok(!err.includes('RRR-old'))
  assert.equal(findStatsLine(log), '1.200 GiB / 5.000 GiB, 24%, 3.000 MiB/s, ETA 22m')
  assert.ok(looksLikeSigninProblem(log))
  assert.ok(!looksLikeSigninProblem(STATS))
})

// ── Exit codes ────────────────────────────────────────────────────────────────

test('exit codes map to statuses', () => {
  assert.equal(mapExitCode(0).status, 'success')
  assert.deepEqual(mapExitCode(3), { status: 'failed', summary: 'Folder not found at source.' })
  assert.equal(mapExitCode(5).status, 'failed')
  assert.match(mapExitCode(5).summary, /temporary or network/)
  assert.deepEqual(mapExitCode(7), mapExitCode(5))
  assert.equal(mapExitCode(6).status, 'partial')
  assert.match(mapExitCode(6).summary, /source looks empty/)
  assert.equal(
    mapExitCode(6, 'ERROR : --max-delete limit reached').summary,
    'Too many deletions; nothing more removed.'
  )
  for (const code of [1, 2, 4, 8, 9, 137, -1]) {
    assert.equal(mapExitCode(code).status, 'failed', String(code))
    assert.ok(mapExitCode(code).summary.includes(String(code)))
  }
})

// ── Container spec ────────────────────────────────────────────────────────────

const syncArgv = () =>
  buildSyncArgv({
    section: 'jic_2',
    kind: 'nextcloud',
    share: null,
    source_path: 'Cabnet',
    slug: 'cabnet',
    stamp: STAMP,
    runId: 7,
    bwlimit: null,
    maxDelete: 100,
  })

test('sync spec: exactly the three binds, no docker socket, hardening, network in production', () => {
  const spec = buildContainerSpec({
    key: '7',
    command: 'sync',
    argv: syncArgv(),
    hostRoot: `${HOST_ROOT}/`,
    production: true,
    slug: 'cabnet',
  })
  assert.deepEqual(spec.HostConfig.Binds, [
    `${HOST_ROOT}/vault:/vault`,
    `${HOST_ROOT}/sync-vault/run/7:/config`,
    `${HOST_ROOT}/sync-vault/logs/cabnet:/logs`,
  ])
  assert.ok(!JSON.stringify(spec).includes('docker.sock'))
  assert.equal(spec.Image, RCLONE_IMAGE)
  assert.equal(spec.name, 'justincase_syncvault_7')
  assert.deepEqual(spec.Labels, { [SYNC_VAULT_LABEL]: 'run', [SYNC_VAULT_RUN_LABEL]: '7' })
  assert.deepEqual(spec.Cmd, syncArgv())
  assert.equal(spec.HostConfig.AutoRemove, false)
  assert.equal(spec.HostConfig.Memory, SYNC_VAULT_MEMORY_BYTES)
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL'])
  assert.deepEqual(spec.HostConfig.SecurityOpt, ['no-new-privileges'])
  assert.deepEqual(spec.HostConfig.LogConfig, {
    Type: 'json-file',
    Config: { 'max-size': '10m', 'max-file': '3' },
  })
  assert.equal(spec.HostConfig.NetworkMode, undefined)
  assert.deepEqual(spec.NetworkingConfig, { EndpointsConfig: { [SYNC_VAULT_NETWORK]: {} } })

  const dev = buildContainerSpec({
    key: '7',
    command: 'sync',
    argv: syncArgv(),
    hostRoot: HOST_ROOT,
    production: false,
    slug: 'cabnet',
  })
  assert.equal(dev.NetworkingConfig, undefined)
})

test('local-only specs: NetworkMode none, no config bind, no network config', () => {
  for (const command of ['post_size', 'prune', 'restore'] as const) {
    const spec = buildContainerSpec({
      key: `x-1-${command}`,
      command,
      argv: ['size'],
      hostRoot: HOST_ROOT,
      production: true,
    })
    assert.equal(spec.HostConfig.NetworkMode, 'none')
    assert.equal(spec.NetworkingConfig, undefined)
    assert.equal(spec.HostConfig.Binds.length, 1)
    assert.ok(spec.HostConfig.Binds[0].startsWith(`${HOST_ROOT}/vault:/vault`))
  }
  const ro = buildContainerSpec({
    key: 'size-1-a',
    command: 'post_size',
    argv: ['size'],
    hostRoot: HOST_ROOT,
    production: true,
  })
  assert.deepEqual(ro.HostConfig.Binds, [`${HOST_ROOT}/vault:/vault:ro`])
  const pre = buildContainerSpec({
    key: 'preflight-1-a',
    command: 'preflight',
    argv: ['size'],
    hostRoot: HOST_ROOT,
    production: true,
  })
  assert.deepEqual(pre.HostConfig.Binds, [`${HOST_ROOT}/sync-vault/run/preflight-1-a:/config`])
  assert.throws(() =>
    buildContainerSpec({
      key: '../x',
      command: 'prune',
      argv: [],
      hostRoot: HOST_ROOT,
      production: true,
    })
  )
})

// ── Output parsing ────────────────────────────────────────────────────────────

test('docker log demux and size JSON parsing', () => {
  const buf = Buffer.concat([
    frame(2, 'NOTICE: something\n'),
    frame(1, '{"count":12,"bytes":3456}\n'),
  ])
  const { stdout, stderr } = demuxDockerLogs(buf)
  assert.equal(stderr, 'NOTICE: something\n')
  assert.deepEqual(parseSizeJson(stdout), { count: 12, bytes: 3456 })
  assert.equal(demuxDockerLogs(Buffer.from('plain text')).stdout, 'plain text')
  assert.equal(parseSizeJson('nope'), null)
  assert.equal(parseSizeJson('{"count":-1,"bytes":3}'), null)
})

// ── The runner with fakes ─────────────────────────────────────────────────────

test('sync: per-run config is only the section (0600 in a 0700 dir), refreshed token is written back, run dir removed', async () => {
  const { fs, docker, runner } = harness()
  const runDir = `${ROOT}/sync-vault/run/7`
  docker.behaviour = async () => {
    const conf = fs.files.get(`${runDir}/rclone.conf`)!
    assert.equal(conf.data, buildRunConfig(MASTER, 'jic_2'))
    assert.equal(conf.mode, 0o600)
    assert.equal(fs.dirs.get(runDir), 0o700)
    // rclone refreshes the token and logs stats
    conf.data = conf.data.replace(OLD_TOKEN, NEW_TOKEN)
    fs.files.set(`${ROOT}/sync-vault/logs/cabnet/7.log`, { data: `${STATS}\n`, mode: 0o600 })
    return { exitCode: 0 }
  }
  const result = await runner.sync({
    runId: 7,
    job: JOB,
    remote: REMOTE,
    stamp: STAMP,
    maxDelete: 100,
  })

  assert.equal(result.status, 'success')
  assert.equal(result.exitCode, 0)
  assert.equal(result.token, 'saved')
  assert.equal(result.stats, '1.200 GiB / 5.000 GiB, 24%, 3.000 MiB/s, ETA 22m')
  const master = fs.files.get(MASTER_PATH)!
  assert.equal(master.mode, 0o600)
  assert.equal(master.data, MASTER.replace(OLD_TOKEN, NEW_TOKEN))
  assert.ok(![...fs.files.keys()].some((k) => k.startsWith(runDir) || k.endsWith('.tmp')))
  assert.ok(!fs.dirs.has(runDir))
  assert.equal(fs.dirs.get(`${ROOT}/sync-vault/logs/cabnet`), 0o700)

  const [c] = docker.created
  assert.ok(c.removed)
  assert.equal(c.spec.HostConfig.Binds.length, 3)
  assert.ok(c.spec.HostConfig.Binds.every((b) => b.startsWith(`${HOST_ROOT}/`)))
  assert.ok(!JSON.stringify(c.spec).includes('docker.sock'))
  const text = JSON.stringify(result)
  for (const s of SECRETS) assert.ok(!text.includes(s), s)

  // A second run reuses the image check: one pull per process.
  docker.behaviour = () => ({ exitCode: 0 })
  const again = await runner.sync({
    runId: 8,
    job: JOB,
    remote: REMOTE,
    stamp: STAMP,
    maxDelete: 100,
  })
  assert.equal(again.token, 'unchanged')
  assert.deepEqual(docker.pulls, [RCLONE_IMAGE])
})

test('sync: exit 6 with a max-delete log is partial; errors are scrubbed', async () => {
  const { fs, docker, runner } = harness()
  docker.behaviour = () => {
    fs.files.set(`${ROOT}/sync-vault/logs/cabnet/9.log`, {
      data: `2026/12/21 14:01:00 ERROR : Local file system: max delete limit reached, token = ${OLD_TOKEN}\n`,
      mode: 0o600,
    })
    return { exitCode: 6 }
  }
  const r = await runner.sync({ runId: 9, job: JOB, remote: REMOTE, stamp: STAMP, maxDelete: 100 })
  assert.equal(r.status, 'partial')
  assert.equal(r.summary, 'Too many deletions; nothing more removed.')
  assert.ok(r.detail && !r.detail.includes('AAA-old'))
})

test('cancel during a sync gives status cancelled', async () => {
  const { docker, runner } = harness()
  docker.behaviour = async () => {
    assert.equal(await runner.cancel(11), true)
    return { exitCode: 0 }
  }
  const r = await runner.sync({ runId: 11, job: JOB, remote: REMOTE, stamp: STAMP, maxDelete: 100 })
  assert.equal(r.status, 'cancelled')
  assert.equal(await runner.cancel(999), false)
})

test('preflight parses count and bytes; spec binds only /config; dev mode has no network config', async () => {
  const { docker, runner } = harness({ production: false })
  docker.behaviour = () => ({
    exitCode: 0,
    logs: frame(1, '{"count":42,"bytes":1048576,"sizeless":0}\n'),
  })
  const r = await runner.preflight(JOB, REMOTE)
  assert.equal(r.status, 'success')
  assert.equal(r.count, 42)
  assert.equal(r.bytes, 1048576)
  const spec = docker.created[0].spec
  assert.equal(spec.HostConfig.Binds.length, 1)
  assert.ok(spec.HostConfig.Binds[0].endsWith(':/config'))
  assert.equal(spec.NetworkingConfig, undefined)
})

test('a missing section fails without starting a container', async () => {
  const { docker, runner } = harness()
  const r = await runner.preflight(JOB, { id: 5, rclone_section: 'jic_5' })
  assert.equal(r.status, 'failed')
  assert.equal(r.exitCode, -1)
  assert.equal(docker.created.length, 0)
})

test('reapOrphans removes labelled containers, returns run ids, saves tokens from leftover run dirs', async () => {
  const { fs, docker, runner } = harness()
  docker.listed = [
    { Id: 'a', Labels: { [SYNC_VAULT_LABEL]: 'run', [SYNC_VAULT_RUN_LABEL]: '12' } },
    { Id: 'b', Labels: { [SYNC_VAULT_LABEL]: 'run', [SYNC_VAULT_RUN_LABEL]: 'preflight-3-abc' } },
    { Id: 'c', Labels: { [SYNC_VAULT_LABEL]: 'other' } },
  ]
  const left = `${ROOT}/sync-vault/run/12`
  await fs.mkdir(left, { recursive: true, mode: 0o700 })
  fs.files.set(`${left}/rclone.conf`, {
    data: buildRunConfig(MASTER, 'jic_2')!.replace(OLD_TOKEN, NEW_TOKEN),
    mode: 0o600,
  })

  assert.deepEqual(await runner.reapOrphans(), [12])
  assert.deepEqual(docker.removedIds, ['a', 'b'])
  assert.equal(fs.files.get(MASTER_PATH)!.data, MASTER.replace(OLD_TOKEN, NEW_TOKEN))
  assert.ok(!fs.dirs.has(left))
})
