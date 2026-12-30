import * as assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import {
  FolderListError,
  SEGMENT_PATTERN,
  isReadableByNginx,
  listFolder,
  resolveFolder,
  siteFolderStatus,
  validateAuthUser,
  validateFolderListPath,
  validateSiteFolder,
  validateSiteSlug,
  type SitesPathsFs,
} from '../../app/utils/sites_paths.js'
import { isPathUnder } from '../../app/utils/sync_vault_paths.js'

const realFs = fs as unknown as SitesPathsFs

// ── Pure rules ────────────────────────────────────────────────────────────────

test('segment pattern: letters, digits, space, dot, dash, underscore; no leading dot', () => {
  for (const s of ['a', 'Joplin', 'my site', 'v1.2', 'a_b-c', '0', 'x'.repeat(100)]) {
    assert.ok(SEGMENT_PATTERN.test(s), s)
  }
  for (const s of ['', '.git', '..', '_x', '-x', ' x', 'a"b', 'a\\b', 'a$b', 'a;b', 'a{b', 'a}b', 'a\nb', 'a\u0000b', 'é', 'x'.repeat(101)]) {
    assert.ok(!SEGMENT_PATTERN.test(s), JSON.stringify(s))
  }
})

test('site folder: never empty, relative, segment rule, vault system folders refused', () => {
  assert.equal(validateSiteFolder('sites', 'my site/public'), null)
  assert.equal(validateSiteFolder('vault', 'joplin'), null)
  assert.notEqual(validateSiteFolder('sites', ''), null)
  assert.notEqual(validateSiteFolder('vault', ''), null)
  assert.notEqual(validateSiteFolder('vault', '.trash'), null)
  assert.notEqual(validateSiteFolder('vault', '.trash/joplin'), null)
  assert.notEqual(validateSiteFolder('vault', '_restored'), null)
  assert.notEqual(validateSiteFolder('vault', '_restored/joplin/x'), null)
  assert.notEqual(validateSiteFolder('sites', '../etc'), null)
  assert.notEqual(validateSiteFolder('sites', 'a/../../etc'), null)
  assert.notEqual(validateSiteFolder('sites', '/etc'), null)
  assert.notEqual(validateSiteFolder('other', 'x'), null)
  assert.notEqual(validateSiteFolder('sites', 'x'.repeat(1025)), null)
})

test('folder list path: empty is the top, depth is capped', () => {
  assert.equal(validateFolderListPath('sites', ''), null)
  assert.equal(validateFolderListPath('sites', null), null)
  assert.equal(validateFolderListPath('sites', 'a/b/c'), null)
  assert.notEqual(validateFolderListPath('sites', 'a/b/c/d'), null)
  assert.notEqual(validateFolderListPath('vault', '.trash'), null)
  assert.notEqual(validateFolderListPath('nope', ''), null)
})

test('slug and user name rules', () => {
  assert.equal(validateSiteSlug('joplin'), null)
  for (const s of ['', 'sites', '_restored', '.trash', 'Bad', 'a b']) {
    assert.notEqual(validateSiteSlug(s), null, s)
  }
  assert.equal(validateAuthUser('me.1_x-y'), null)
  for (const u of ['', 'a:b', 'a b', 'x'.repeat(33), 'é']) assert.notEqual(validateAuthUser(u), null, u)
})

test('isPathUnder refuses a .. escape', () => {
  assert.equal(isPathUnder('/app/storage/sites', '/app/storage/sites/a/../../vault'), false)
  assert.equal(isPathUnder('/app/storage/sites', '/app/storage/sites/a/../b'), true)
  assert.equal(isPathUnder('/app/storage/sites', '/app/storage/sitesx'), false)
})

test('readability for nginx (uid/gid 101) with fake stat modes', () => {
  const st = (mode: number, uid = 0, gid = 0) => ({ mode, uid, gid })
  assert.equal(isReadableByNginx(st(0o40755), 'dir'), true)
  assert.equal(isReadableByNginx(st(0o40750), 'dir'), false)
  assert.equal(isReadableByNginx(st(0o40750, 0, 101), 'dir'), true)
  assert.equal(isReadableByNginx(st(0o40700, 101, 0), 'dir'), true)
  assert.equal(isReadableByNginx(st(0o40744), 'dir'), false, 'r without x')
  assert.equal(isReadableByNginx(st(0o100644), 'file'), true)
  assert.equal(isReadableByNginx(st(0o100640), 'file'), false)
  assert.equal(isReadableByNginx(st(0o100640, 0, 101), 'file'), true)
  assert.equal(isReadableByNginx(st(0o100600, 101, 101), 'file'), true)
  assert.equal(isReadableByNginx(st(0o100600, 0, 101), 'file'), false)
})

// ── Temp-dir fixture ──────────────────────────────────────────────────────────

let root = ''
let outside = ''

before(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'jic-sites-'))
  outside = await fs.mkdtemp(join(tmpdir(), 'jic-sites-outside-'))
  const s = join(root, 'sites')
  await fs.mkdir(join(s, 'good', 'sub'), { recursive: true })
  await fs.writeFile(join(s, 'good', 'index.html'), '<h1>hi</h1>')
  await fs.writeFile(join(s, 'good', 'sub', 'page.html'), 'x')
  await fs.mkdir(join(s, 'good', 'private'))
  await fs.chmod(join(s, 'good', 'private'), 0o700)
  await fs.writeFile(join(s, 'good', 'secret.txt'), 'x')
  await fs.chmod(join(s, 'good', 'secret.txt'), 0o600)
  await fs.symlink(join(s, 'good', 'sub'), join(s, 'good', 'inner-link'))
  await fs.writeFile(join(s, 'good', '.hidden'), 'x')
  await fs.mkdir(join(s, 'noindex'))
  await fs.mkdir(join(s, 'locked'))
  await fs.chmod(join(s, 'locked'), 0o700)
  await fs.mkdir(join(s, 'Bad(Name)'))
  await fs.mkdir(join(s, '.dot'))
  await fs.writeFile(join(s, 'readme.txt'), 'x')
  await fs.symlink(outside, join(s, 'linkout'))
  await fs.symlink(join(s, 'good'), join(s, 'linkin'))
  const v = join(root, 'vault')
  await fs.mkdir(join(v, '.trash', 'joplin'), { recursive: true })
  await fs.mkdir(join(v, '_restored'), { recursive: true })
  await fs.mkdir(join(v, 'joplin'), { recursive: true })
  // Independent of the runner's umask.
  for (const d of [s, join(s, 'good'), join(s, 'good', 'sub'), join(s, 'noindex'), v, join(v, 'joplin')]) {
    await fs.chmod(d, 0o755)
  }
  for (const f of [join(s, 'good', 'index.html'), join(s, 'good', 'sub', 'page.html')]) {
    await fs.chmod(f, 0o644)
  }
})

after(async () => {
  await fs.rm(root, { recursive: true, force: true })
  await fs.rm(outside, { recursive: true, force: true })
})

test('listing the sites top: dirs and links only, hidden and bad names left out, sorted', async () => {
  const entries = await listFolder(realFs, root, 'sites', '')
  assert.deepEqual(
    entries.map((e) => e.name),
    ['good', 'linkin', 'linkout', 'locked', 'noindex']
  )
  const by = Object.fromEntries(entries.map((e) => [e.name, e]))
  assert.deepEqual(by.good, { name: 'good', path: 'good', kind: 'dir', has_index: true, nginx_readable: true })
  assert.equal(by.noindex.has_index, false)
  assert.equal(by.locked.nginx_readable, false)
  assert.equal(by.linkin.kind, 'link', 'a link inside the root is still a link')
  assert.equal(by.linkout.kind, 'link')
  assert.equal(by.linkout.nginx_readable, false)
})

test('listing a sub folder gives relative paths', async () => {
  const entries = await listFolder(realFs, root, 'sites', 'good')
  assert.deepEqual(
    entries.map((e) => [e.name, e.path, e.kind]),
    [
      ['inner-link', 'good/inner-link', 'link'],
      ['private', 'good/private', 'dir'],
      ['sub', 'good/sub', 'dir'],
    ]
  )
})

test('the vault top hides .trash and _restored', async () => {
  const entries = await listFolder(realFs, root, 'vault', '')
  assert.deepEqual(entries.map((e) => e.name), ['joplin'])
})

test('a missing root lists as empty', async () => {
  const empty = await fs.mkdtemp(join(tmpdir(), 'jic-sites-empty-'))
  try {
    assert.deepEqual(await listFolder(realFs, empty, 'vault', ''), [])
  } finally {
    await fs.rm(empty, { recursive: true, force: true })
  }
})

test('links cannot be descended into, escaping or not', async () => {
  await assert.rejects(listFolder(realFs, root, 'sites', 'linkout'), FolderListError)
  await assert.rejects(listFolder(realFs, root, 'sites', 'linkin'), FolderListError)
  assert.equal((await resolveFolder(realFs, root, 'sites', 'linkout')).state, 'link')
  assert.equal((await resolveFolder(realFs, root, 'sites', 'linkin')).state, 'link')
  await assert.rejects(listFolder(realFs, root, 'sites', '../vault'), FolderListError)
  await assert.rejects(listFolder(realFs, root, 'sites', 'readme.txt'), FolderListError)
})

test('site status: ok with index, counts links and unreadable entries, newest mtime', async () => {
  const st = await siteFolderStatus(realFs, root, 'sites', 'good')
  assert.equal(st.folder, 'ok')
  assert.equal(st.has_index, true)
  assert.equal(st.link_count, 1)
  assert.equal(st.unreadable_count, 2, 'private/ (0700) and secret.txt (0600)')
  assert.ok(st.last_change && !Number.isNaN(Date.parse(st.last_change)))
})

test('site status: missing, link, not a folder, unreadable', async () => {
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'nope')).folder, 'missing')
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'linkout')).folder, 'link')
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'linkin')).folder, 'link')
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'readme.txt')).folder, 'not_a_folder')
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'locked')).folder, 'unreadable')
  assert.equal((await siteFolderStatus(realFs, root, 'sites', 'noindex')).has_index, false)
})
