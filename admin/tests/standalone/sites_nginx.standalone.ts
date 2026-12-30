/**
 * Opt-in check (JustInCase fork, Sites): render the golden nginx configs and
 * have the real image accept them with `nginx -t`. Not part of CI (Ubuntu
 * runners have no nginx); run it on the dev box. Skips when no Docker socket
 * is found or the docker CLI is missing.
 *
 * Run from admin/ (the helpers import with .js paths, so use the ts-node loader):
 *   node --import ts-node-maintained/register/esm tests/standalone/sites_nginx.standalone.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NGINX_IMAGE,
  firstNginxError,
  renderBundle,
  type NginxSite,
} from '../../app/utils/sites_nginx_conf.js'
import { apr1 } from '../../app/utils/sites_apr1.js'

const socket = (process.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '') || '/var/run/docker.sock'
if (!process.env.DOCKER_HOST?.startsWith('tcp://') && !existsSync(socket)) {
  console.log(`SKIP: no Docker socket at ${socket}`)
  process.exit(0)
}
if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}']).status !== 0) {
  console.log('SKIP: docker CLI not usable')
  process.exit(0)
}

const HASH = apr1('myPassword', 'r31.....')
const site = (over: Partial<NginxSite>): NginxSite => ({
  slug: 'joplin',
  root: 'vault',
  folder: 'joplin',
  auth_user: null,
  password_hash: null,
  enabled: true,
  ...over,
})

const CASES: Array<[string, NginxSite[]]> = [
  ['no sites', []],
  ['one site with a password', [site({ auth_user: 'joplin', password_hash: HASH })]],
  [
    'three sites, one disabled, spaces in a folder',
    [
      site({ slug: 'alpha', folder: 'docs/site', auth_user: 'me.1', password_hash: HASH }),
      site({ slug: 'zeta', root: 'sites', folder: 'Zeta Site/public' }),
      site({ slug: 'off', root: 'sites', folder: 'off', enabled: false }),
    ],
  ],
]

function nginxTest(dir: string): { status: number | null; output: string } {
  const res = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      `${dir}/conf.d:/etc/nginx/conf.d:ro`,
      '-v',
      `${dir}/htpasswd:/etc/nginx/htpasswd:ro`,
      '-v',
      `${dir}/sites:/srv/sites:ro`,
      '-v',
      `${dir}/vault:/srv/vault:ro`,
      NGINX_IMAGE,
      'nginx',
      '-t',
    ],
    { encoding: 'utf8' }
  )
  return { status: res.status, output: `${res.stderr ?? ''}${res.stdout ?? ''}` }
}

async function prepare(confText: string, htpasswd: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jic-sites-nginx-'))
  await chmod(dir, 0o755)
  for (const sub of ['conf.d', 'htpasswd', 'sites', 'vault']) {
    await mkdir(join(dir, sub), { recursive: true, mode: 0o755 })
  }
  await writeFile(join(dir, 'conf.d', 'sites.conf'), confText, { mode: 0o644 })
  for (const [slug, text] of Object.entries(htpasswd)) {
    await writeFile(join(dir, 'htpasswd', slug), text, { mode: 0o644 })
  }
  return dir
}

let passed = 0
for (const [name, sites] of CASES) {
  const bundle = renderBundle(sites)
  const dir = await prepare(bundle.conf, bundle.htpasswd)
  try {
    const res = nginxTest(dir)
    assert.equal(res.status, 0, `${name}: nginx -t failed:\n${res.output}`)
    assert.match(res.output, /syntax is ok/)
    passed++
    console.log(`  ok - ${name}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Sanity: a broken config must be caught, and firstNginxError must read it.
{
  const broken = renderBundle([]).conf.replace('autoindex off;', 'autoindex off; bogus_directive on;')
  const dir = await prepare(broken, {})
  try {
    const res = nginxTest(dir)
    assert.notEqual(res.status, 0, 'a broken config must fail nginx -t')
    const line = firstNginxError(res.output)
    assert.match(line, /bogus_directive/)
    assert.match(line, /sites\.conf:\d+/)
    assert.ok(!line.includes('/etc/nginx'), `paths not trimmed: ${line}`)
    passed++
    console.log(`  ok - broken config rejected: ${line}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

console.log(`\n${passed} passed`)
