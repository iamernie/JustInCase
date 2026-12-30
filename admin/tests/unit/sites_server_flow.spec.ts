import * as assert from 'node:assert/strict'
import { posix } from 'node:path'
import { test } from 'node:test'

import {
  SitesError,
  SitesLock,
  SitesServer,
  portFromConfig,
  serverStateFor,
  type SitesContainerSpec,
  type SitesDb,
  type SitesDbOps,
  type SitesDockerLike,
  type SitesServerFs,
  type SitesServiceRow,
} from '../../app/services/sites_server.js'
import { SitesService } from '../../app/services/sites_service.js'
import { renderBundle } from '../../app/utils/sites_nginx_conf.js'
import type { SitesPathsFs } from '../../app/utils/sites_paths.js'
import type { SiteRow } from '../../types/sites.js'
import { JIC_SITES_SERVER_ROW } from '../../database/seeders/jic_sites_catalog.js'

// ── Fakes ─────────────────────────────────────────────────────────────────────

const ROOT = '/app/storage'
const DIR = `${ROOT}/sites-server`
const LIVE_CONF = `${DIR}/conf.d/sites.conf`
const HASH = '$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/'
const NOW = new Date('2026-12-30T12:00:00.000Z')

const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })

interface FileEntry {
  data: string
  mode: number
  uid: number
  gid: number
}

class FakeFs implements SitesServerFs {
  files = new Map<string, FileEntry>()
  dirs = new Set<string>(['/'])
  log: string[] = []

  private addDir(p: string) {
    let cur = p
    while (cur !== '/' && !this.dirs.has(cur)) {
      this.dirs.add(cur)
      cur = posix.dirname(cur)
    }
  }
  async readFile(p: string) {
    const f = this.files.get(p)
    if (!f) throw enoent(p)
    return f.data
  }
  async writeFile(p: string, data: string, opts: { mode: number }) {
    if (!this.dirs.has(posix.dirname(p))) throw enoent(posix.dirname(p))
    this.files.set(p, { data, mode: opts.mode, uid: 0, gid: 0 })
    this.log.push(`write ${p}`)
  }
  async mkdir(p: string) {
    this.addDir(p)
  }
  async chmod(p: string, mode: number) {
    const f = this.files.get(p)
    if (f) f.mode = mode
  }
  async chown(p: string, uid: number, gid: number) {
    const f = this.files.get(p)
    if (!f) throw enoent(p)
    f.uid = uid
    f.gid = gid
  }
  async rename(from: string, to: string) {
    if (this.dirs.has(from)) {
      this.log.push(`rename-dir ${from} ${to}`)
      throw new Error('directory rename is not allowed in this test')
    }
    const f = this.files.get(from)
    if (!f) throw enoent(from)
    this.files.delete(from)
    this.files.set(to, f)
    this.log.push(`rename ${from} ${to}`)
  }
  async rm(p: string) {
    if (this.dirs.has(p)) this.log.push(`rm-dir ${p}`)
    for (const k of [...this.files.keys()]) if (k === p || k.startsWith(`${p}/`)) this.files.delete(k)
    for (const d of [...this.dirs]) if (d === p || d.startsWith(`${p}/`)) this.dirs.delete(d)
  }
  async readdir(p: string) {
    if (!this.dirs.has(p)) throw enoent(p)
    const names = new Set<string>()
    for (const k of [...this.files.keys(), ...this.dirs]) {
      if (k !== p && posix.dirname(k) === p) names.add(posix.basename(k))
    }
    return [...names].sort()
  }
}

function makeDb(initial: SiteRow[] = []) {
  const state = { rows: initial.map((r) => ({ ...r })), nextId: initial.length + 1 }
  const opsOn = (rows: SiteRow[]): SitesDbOps => ({
    async listSites() {
      return rows.map((r) => ({ ...r })).sort((a, b) => a.slug.localeCompare(b.slug))
    },
    async findSite(id) {
      const r = rows.find((x) => x.id === id)
      return r ? { ...r } : null
    },
    async findSiteBySlug(slug) {
      const r = rows.find((x) => x.slug === slug)
      return r ? { ...r } : null
    },
    async insertSite(row) {
      const r = { ...row, id: state.nextId++ }
      rows.push(r)
      return { ...r }
    },
    async updateSite(id, patch) {
      const r = rows.find((x) => x.id === id)
      if (!r) throw new Error('row not found')
      Object.assign(r, patch)
    },
    async deleteSite(id) {
      const i = rows.findIndex((x) => x.id === id)
      if (i >= 0) rows.splice(i, 1)
    },
  })
  const db: SitesDb = {
    ...opsOn(state.rows),
    async transaction<T>(fn: (tx: SitesDbOps) => Promise<T>): Promise<T> {
      const copy = state.rows.map((r) => ({ ...r }))
      const out = await fn(opsOn(copy))
      state.rows.splice(0, state.rows.length, ...copy) // commit
      return out
    },
  }
  return { db, state }
}

class FakeDocker implements SitesDockerLike {
  images: string[] = ['nginx:1.29-alpine']
  containers: Array<{ Id: string; Names: string[]; State: string }> = []
  checkExit = 0
  checkOutput = ''
  portExit = 0
  conflicts: { port: number; usedBy: string }[] = []
  preflight = { success: true, message: 'ok' }
  specs: SitesContainerSpec[] = []
  kills: Array<{ id: string; signal: string }> = []
  removed: string[] = []
  pulls: string[] = []
  calls: string[] = []

  docker = {
    createContainer: async (spec: SitesContainerSpec) => {
      this.specs.push(spec)
      const isPort = spec.name.includes('_portcheck_')
      const exit = isPort ? this.portExit : this.checkExit
      const output = isPort ? '' : this.checkOutput
      return {
        start: async () => undefined,
        wait: async () => ({ StatusCode: exit }),
        logs: async () => Buffer.from(output),
        stop: async () => undefined,
        remove: async () => {
          this.removed.push(spec.name)
        },
      }
    },
    getContainer: (id: string) => ({
      kill: async (opts: { signal: string }) => {
        this.kills.push({ id, signal: opts.signal })
      },
    }),
    listContainers: async () => this.containers,
    listImages: async () => this.images.map((t) => ({ RepoTags: [t] })),
  }
  async pullImage(name: string) {
    this.pulls.push(name)
    this.images.push(name)
  }
  async getHostStorageRoot() {
    return '/opt/justincase/storage'
  }
  async checkPortConflicts() {
    return { conflicts: this.conflicts }
  }
  async createContainerPreflight(name: string) {
    this.calls.push(`preflight ${name}`)
    return this.preflight
  }
  async affectContainer(name: string, action: string) {
    this.calls.push(`${action} ${name}`)
    return { success: true, message: 'started' }
  }
}

function setup(opts: { rows?: SiteRow[]; serviceRow?: SitesServiceRow | null } = {}) {
  const fs = new FakeFs()
  const docker = new FakeDocker()
  const { db, state } = makeDb(opts.rows ?? [])
  const logs: string[] = []
  const logger = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string) => logs.push(`error ${m}`),
  }
  const serviceRow = opts.serviceRow === undefined ? null : opts.serviceRow
  const server = new SitesServer({
    db,
    docker,
    fs,
    root: ROOT,
    now: () => NOW,
    logger,
    findServiceRow: async () => serviceRow,
    lock: new SitesLock(),
  })
  return { fs, docker, db, state, server, logs }
}

function row(over: Partial<SiteRow> = {}): SiteRow {
  return {
    id: 1,
    title: 'Joplin',
    slug: 'joplin',
    root: 'vault',
    folder: 'joplin',
    auth_user: null,
    password_hash: null,
    show_on_home: true,
    enabled: true,
    ...over,
  }
}

const insert = (values: Partial<SiteRow>) => async (tx: SitesDbOps) => {
  const full: Partial<SiteRow> = row(values)
  delete full.id
  return tx.insertSite(full as Omit<SiteRow, 'id'>)
}

async function stateJson(fs: FakeFs) {
  return JSON.parse(await fs.readFile(`${DIR}/state.json`))
}

const RUNNING = { Id: 'abc123', Names: ['/justincase_sites_server'], State: 'running' }

// ── Apply ─────────────────────────────────────────────────────────────────────

test('apply: checks the candidate, promotes, records the time and reloads a running server', async () => {
  const { fs, docker, state, server } = setup()
  docker.containers = [RUNNING]
  const created = await server.apply(insert({ slug: 'joplin', auth_user: 'joplin', password_hash: HASH }))
  assert.equal(created.slug, 'joplin')
  assert.equal(state.rows.length, 1)

  const want = renderBundle(state.rows)
  assert.equal(await fs.readFile(LIVE_CONF), want.conf)
  const ht = fs.files.get(`${DIR}/htpasswd/joplin`)!
  assert.equal(ht.data, `joplin:${HASH}\n`)
  assert.equal(ht.mode, 0o640)
  assert.equal(ht.gid, 101)
  assert.equal(fs.files.get(LIVE_CONF)!.mode, 0o644)

  const check = docker.specs.find((s) => s.name.includes('_check_'))!
  assert.deepEqual(check.Cmd, ['nginx', '-t', '-q'])
  assert.equal(check.Image, 'nginx:1.29-alpine')
  assert.equal(check.HostConfig.NetworkMode, 'none')
  assert.equal(check.HostConfig.AutoRemove, false)
  assert.equal(check.HostConfig.Memory, 64 * 1024 * 1024)
  assert.equal(check.Labels['justincase.sites'], 'check')
  assert.deepEqual(check.HostConfig.Binds, [
    '/opt/justincase/storage/sites-server/candidate/conf.d:/etc/nginx/conf.d:ro',
    '/opt/justincase/storage/sites-server/candidate/htpasswd:/etc/nginx/htpasswd:ro',
    '/opt/justincase/storage/sites:/srv/sites:ro',
    '/opt/justincase/storage/vault:/srv/vault:ro',
  ])
  assert.ok(docker.removed.includes(check.name), 'the check container is always removed')

  assert.deepEqual(docker.kills, [{ id: 'abc123', signal: 'SIGHUP' }])
  const st = await stateJson(fs)
  assert.equal(st.last_applied_at, NOW.toISOString())
  assert.equal(st.last_error, null)
  assert.ok(fs.dirs.has(`${ROOT}/sites`), 'storage/sites is created')
})

test('apply: an nginx -t failure rolls the change back and leaves live untouched', async () => {
  const { fs, docker, state, server } = setup()
  docker.containers = [RUNNING]
  await server.apply(insert({ slug: 'joplin' }))
  const liveBefore = await fs.readFile(LIVE_CONF)
  const killsBefore = docker.kills.length

  docker.checkExit = 1
  docker.checkOutput =
    'nginx: [emerg] unknown directive "bogus" in /etc/nginx/conf.d/sites.conf:20\n' +
    'nginx: configuration file /etc/nginx/nginx.conf test failed\n'
  await assert.rejects(
    server.apply(insert({ slug: 'second', root: 'sites', folder: 'second' })),
    (err: unknown) =>
      err instanceof SitesError &&
      err.code === 'config_rejected' &&
      err.message === '[emerg] unknown directive "bogus" in sites.conf:20'
  )
  assert.deepEqual(
    state.rows.map((r) => r.slug),
    ['joplin'],
    'the transaction was rolled back'
  )
  assert.equal(await fs.readFile(LIVE_CONF), liveBefore, 'live config untouched')
  assert.equal(docker.kills.length, killsBefore, 'no reload')
  assert.match((await stateJson(fs)).last_error, /unknown directive/)
})

test('apply: promote renames files inside the bound folders, never the folders', async () => {
  const { fs, server } = setup()
  await server.apply(insert({ slug: 'a', folder: 'a', auth_user: 'u', password_hash: HASH }))
  await server.apply(insert({ slug: 'b', folder: 'b', auth_user: 'u', password_hash: HASH }))
  assert.ok(!fs.log.some((l) => l.startsWith('rename-dir')))
  assert.ok(!fs.log.some((l) => l === `rm-dir ${DIR}/conf.d` || l === `rm-dir ${DIR}/htpasswd`))
  const renames = fs.log.filter((l) => l.startsWith('rename ') && !l.includes('state.json'))
  assert.ok(renames.length >= 4)
  for (const l of renames) {
    const [, from, to] = l.split(' ')
    assert.equal(from, `${to}.tmp`, l)
    assert.ok(
      posix.dirname(to) === `${DIR}/conf.d` || posix.dirname(to) === `${DIR}/htpasswd`,
      l
    )
  }
})

test('apply: stale htpasswd files are removed; last-good holds the previous live config', async () => {
  const { fs, state, server } = setup()
  await server.apply(insert({ slug: 'a', folder: 'a', auth_user: 'u', password_hash: HASH }))
  const first = await fs.readFile(LIVE_CONF)
  await server.apply(async (tx) => tx.updateSite(state.rows[0].id, { auth_user: null, password_hash: null }))
  assert.equal(fs.files.has(`${DIR}/htpasswd/a`), false)
  assert.equal(await fs.readFile(`${DIR}/last-good/conf.d/sites.conf`), first)
  assert.equal(fs.files.has(`${DIR}/last-good/htpasswd/a`), true)
})

test('apply: HUP only when the container is running', async () => {
  for (const containers of [[], [{ ...RUNNING, State: 'exited' }]]) {
    const { docker, server } = setup()
    docker.containers = containers
    await server.apply(insert({}))
    assert.deepEqual(docker.kills, [], JSON.stringify(containers))
  }
})

test('apply: without the image no check runs, the config is still promoted', async () => {
  const { fs, docker, server } = setup()
  docker.images = []
  await server.apply(insert({}))
  assert.equal(docker.specs.length, 0)
  assert.ok((await fs.readFile(LIVE_CONF)).includes('location /sites/joplin/'))
})

test('apply: a row the renderer refuses rolls back as invalid', async () => {
  const { state, server } = setup()
  await assert.rejects(
    server.apply(insert({ folder: 'bad$folder' })),
    (err: unknown) => err instanceof SitesError && err.code === 'invalid'
  )
  assert.equal(state.rows.length, 0)
})

test('apply: one lock; a waiter that gives up gets busy', async () => {
  const { server } = setup()
  const order: string[] = []
  let releaseFirst!: () => void
  const first = server.lock.run(
    () =>
      new Promise<void>((resolve) => {
        order.push('first')
        releaseFirst = resolve
      })
  )
  await assert.rejects(
    server.apply(insert({}), 20),
    (err: unknown) => err instanceof SitesError && err.code === 'busy'
  )
  const second = server.lock.run(async () => {
    order.push('second')
  })
  releaseFirst()
  await first
  await second
  assert.deepEqual(order, ['first', 'second'])
})

// ── Boot rebuild ──────────────────────────────────────────────────────────────

test('rebuild: unchanged when live matches, applied when it differs', async () => {
  const { fs, server } = setup({ rows: [row()] })
  assert.equal(await server.rebuild(), 'applied')
  assert.equal(await server.rebuild(), 'unchanged')
  await fs.writeFile(LIVE_CONF, 'edited by hand\n', { mode: 0o644 })
  assert.equal(await server.rebuild(), 'applied')
  assert.equal(await fs.readFile(LIVE_CONF), renderBundle([row()]).conf)
})

test('rebuild: a rejected config restores last-good into live and records the error', async () => {
  const { fs, docker, state, server } = setup()
  docker.containers = [RUNNING]
  await server.apply(insert({ slug: 'a', folder: 'a' })) // live = A
  const configA = await fs.readFile(LIVE_CONF)
  await server.apply(insert({ slug: 'b', folder: 'b' })) // live = A+B, last-good = A
  state.rows.push(row({ id: 99, slug: 'c', folder: 'c' })) // DB changed behind our back
  const kills = docker.kills.length

  docker.checkExit = 1
  docker.checkOutput = 'nginx: [emerg] something broke in /etc/nginx/conf.d/sites.conf:3\n'
  assert.equal(await server.rebuild(), 'restored')
  assert.equal(await fs.readFile(LIVE_CONF), configA)
  assert.equal(docker.kills.length, kills + 1, 'reloaded onto the restored config')
  assert.match((await stateJson(fs)).last_error, /something broke in sites\.conf:3/)
})

test('rebuild: never throws', async () => {
  const { docker, server } = setup({ rows: [row()] })
  docker.docker.createContainer = async () => {
    throw new Error('socket gone')
  }
  assert.equal(await server.rebuild(), 'failed')
})

// ── Server state, install, turn on ───────────────────────────────────────────

const ROW_CONFIG = JSON.stringify({ HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8510' }] } } })

test('state mapping and port parsing', () => {
  assert.equal(serverStateFor(null, null), 'not_installed')
  const r = (over: Partial<SitesServiceRow>): SitesServiceRow => ({
    installed: false,
    installation_status: 'idle',
    container_config: null,
    ...over,
  })
  assert.equal(serverStateFor(r({}), null), 'not_installed')
  assert.equal(serverStateFor(r({ installation_status: 'installing' }), null), 'installing')
  assert.equal(serverStateFor(r({ installation_status: 'error' }), null), 'error')
  assert.equal(serverStateFor(r({ installed: true }), 'running'), 'running')
  assert.equal(serverStateFor(r({ installed: true }), 'exited'), 'stopped')
  assert.equal(serverStateFor(r({ installed: true }), null), 'stopped')
  assert.equal(serverStateFor(r({ installed: true }), 'unknown'), 'error')
  assert.equal(portFromConfig(ROW_CONFIG), 8510)
  assert.equal(portFromConfig({ HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '9000' }] } } }), 9000)
  assert.equal(portFromConfig('not json'), null)
  assert.equal(portFromConfig(null), null)
})

test('turn on before the catalog row exists returns not_installed and touches nothing', async () => {
  const { docker, server } = setup({ serviceRow: null })
  const view = await server.turnOn()
  assert.equal(view.state, 'not_installed')
  assert.equal(view.port, null)
  assert.deepEqual(docker.calls, [])
  assert.equal(docker.specs.length, 0)
})

test('install: a port published by another container is refused', async () => {
  const { docker, server } = setup({
    serviceRow: { installed: false, installation_status: 'idle', container_config: ROW_CONFIG },
  })
  docker.conflicts = [{ port: 8510, usedBy: 'justincase_other' }]
  await assert.rejects(
    server.turnOn(),
    (err: unknown) => err instanceof SitesError && err.code === 'port_in_use' && /justincase_other/.test(err.message)
  )
  assert.deepEqual(docker.calls, [])
})

test('install: a host listener found by the netstat container is refused', async () => {
  const { docker, server } = setup({
    serviceRow: { installed: false, installation_status: 'idle', container_config: ROW_CONFIG },
  })
  docker.images = []
  docker.portExit = 1
  await assert.rejects(
    server.install(),
    (err: unknown) => err instanceof SitesError && err.code === 'port_in_use'
  )
  assert.deepEqual(docker.pulls, ['nginx:1.29-alpine'], 'the image is pulled before the host check')
  const spec = docker.specs.find((s) => s.name.includes('_portcheck_'))!
  assert.equal(spec.HostConfig.NetworkMode, 'host')
  assert.match(spec.Cmd.join(' '), /netstat -ltn/)
  assert.match(spec.Cmd.join(' '), /\[:\.\]8510 /)
  assert.deepEqual(docker.calls, [])
})

test('install: a free port goes on to the preflight; turn on starts an installed server', async () => {
  const { docker, server } = setup({
    serviceRow: { installed: false, installation_status: 'idle', container_config: ROW_CONFIG },
  })
  await server.install()
  assert.deepEqual(docker.calls, ['preflight justincase_sites_server'])

  const installed = setup({
    serviceRow: { installed: true, installation_status: 'idle', container_config: ROW_CONFIG },
  })
  installed.docker.containers = [{ ...RUNNING, State: 'exited' }]
  const view = await installed.server.turnOn()
  assert.deepEqual(installed.docker.calls, ['start justincase_sites_server'])
  assert.equal(view.port, 8510)
})

test('preinstall: writes the config and throws when nginx rejects it', async () => {
  const ok = setup({ rows: [row()] })
  await ok.server.preinstall()
  assert.ok((await ok.fs.readFile(LIVE_CONF)).includes('/sites/joplin/'))
  assert.ok(ok.fs.dirs.has(`${ROOT}/sites`))

  const bad = setup({ rows: [row()] })
  bad.docker.checkExit = 1
  bad.docker.checkOutput = 'nginx: [emerg] nope\n'
  await assert.rejects(bad.server.preinstall(), /Pre-install action failed/)
  await assert.rejects(bad.fs.readFile(LIVE_CONF))
})

// ── Service on top of the server ──────────────────────────────────────────────

const noFs: SitesPathsFs = {
  lstat: async (p) => {
    throw enoent(p)
  },
  realpath: async (p) => p,
  readdir: async (p) => {
    throw enoent(p)
  },
}

test('service: create, slug taken, views never carry the hash, delete keeps nothing else', async () => {
  const { db, state, server } = setup()
  const service = new SitesService({
    server,
    db,
    fs: noFs,
    root: ROOT,
    logger: { warn: () => undefined },
    hash: () => HASH,
  })
  const view = await service.createSite({
    title: 'Joplin',
    slug: 'joplin',
    root: 'vault',
    folder: 'joplin',
    password_enabled: true,
    password: 'abcd',
  })
  assert.equal(view.has_password, true)
  assert.equal(view.auth_user, 'joplin')
  assert.equal(view.path, '/sites/joplin/')
  assert.equal(view.status.folder, 'missing')
  assert.ok(!JSON.stringify(view).includes('apr1'))
  assert.ok(!('password_hash' in view))

  await assert.rejects(
    service.createSite({ title: 'Again', slug: 'joplin', root: 'sites', folder: 'x' }),
    (err: unknown) => err instanceof SitesError && err.code === 'slug_taken' && err.field === 'slug'
  )
  await assert.rejects(
    service.updateSite(42, { title: 'x' }),
    (err: unknown) => err instanceof SitesError && err.code === 'not_found'
  )
  const edited = await service.updateSite(view.id, { title: 'Renamed', password: '' })
  assert.equal(edited.title, 'Renamed')
  assert.equal(state.rows[0].password_hash, HASH, 'blank password kept the hash')

  assert.deepEqual(await service.deleteSite(view.id), { id: view.id })
  assert.equal(state.rows.length, 0)
  const overview = await service.overview()
  assert.deepEqual(overview.sites, [])
  assert.equal(overview.server.state, 'not_installed')
})

test('service: the first site installs from the catalog row; a port conflict lands in last_error', async () => {
  const catalogRow: SitesServiceRow = {
    installed: JIC_SITES_SERVER_ROW.installed,
    installation_status: JIC_SITES_SERVER_ROW.installation_status,
    container_config: JIC_SITES_SERVER_ROW.container_config,
  }
  const site = { title: 'Joplin', slug: 'joplin', root: 'vault' as const, folder: 'joplin' }
  const make = (s: ReturnType<typeof setup>) =>
    new SitesService({
      server: s.server,
      db: s.db,
      fs: noFs,
      root: ROOT,
      logger: { warn: () => undefined },
      hash: () => HASH,
    })

  const ok = setup({ serviceRow: catalogRow })
  await make(ok).createSite(site)
  assert.deepEqual(ok.docker.calls, ['preflight justincase_sites_server'], 'normal curated install flow')
  const portCheck = ok.docker.specs.find((sp) => sp.name.includes('_portcheck_'))!
  assert.match(portCheck.Cmd.join(' '), /\[:\.\]8510 /, 'the catalog port is checked')

  const taken = setup({ serviceRow: catalogRow })
  taken.docker.conflicts = [{ port: 8510, usedBy: 'justincase_other' }]
  const view = await make(taken).createSite(site)
  assert.equal(view.slug, 'joplin', 'the site is still saved')
  assert.deepEqual(taken.docker.calls, [], 'no install after a port conflict')
  assert.match((await stateJson(taken.fs)).last_error, /Port 8510 is already used by justincase_other/)
})
