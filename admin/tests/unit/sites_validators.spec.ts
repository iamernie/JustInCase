import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createSiteValidator,
  siteFoldersQueryValidator,
  siteIdParamsValidator,
  updateSiteValidator,
} from '../../app/validators/sites.js'
import { SitesError, resolveSiteInput } from '../../app/services/sites_service.js'
import type { SiteRow } from '../../types/sites.js'

const base = { title: 'Joplin notes', slug: 'joplin', root: 'vault', folder: 'joplin' }

// ── vine schemas ──────────────────────────────────────────────────────────────

test('create: minimal body passes, title is trimmed, folder is not', async () => {
  const out = await createSiteValidator.validate({ ...base, title: '  Joplin  ', folder: 'my site ' })
  assert.equal(out.title, 'Joplin')
  assert.equal(out.folder, 'my site ')
  assert.equal(out.root, 'vault')
})

test('create: lengths', async () => {
  await assert.rejects(createSiteValidator.validate({ ...base, title: '' }))
  await assert.rejects(createSiteValidator.validate({ ...base, title: 'x'.repeat(81) }))
  await createSiteValidator.validate({ ...base, title: 'x'.repeat(80) })
  await assert.rejects(createSiteValidator.validate({ ...base, slug: 'x'.repeat(49) }))
  await assert.rejects(createSiteValidator.validate({ ...base, folder: '' }))
  await assert.rejects(createSiteValidator.validate({ ...base, folder: 'x'.repeat(1025) }))
  for (const key of ['title', 'slug', 'root', 'folder']) {
    const body: Record<string, unknown> = { ...base }
    delete body[key]
    await assert.rejects(createSiteValidator.validate(body), key)
  }
})

test('create: root is an enum', async () => {
  await createSiteValidator.validate({ ...base, root: 'sites' })
  await assert.rejects(createSiteValidator.validate({ ...base, root: 'storage' }))
  await assert.rejects(createSiteValidator.validate({ ...base, root: '' }))
})

test('auth_user regex: no colon, no spaces, 1-32', async () => {
  await createSiteValidator.validate({ ...base, auth_user: 'me.1_x-y' })
  await createSiteValidator.validate({ ...base, auth_user: null })
  for (const u of ['a:b', 'a b', 'x'.repeat(33), 'é']) {
    await assert.rejects(createSiteValidator.validate({ ...base, auth_user: u }), u)
  }
})

test('password: blank or null allowed by the schema, else 4-128 printable ASCII, untrimmed', async () => {
  assert.equal((await updateSiteValidator.validate({ password: '' })).password, '')
  assert.equal((await updateSiteValidator.validate({ password: null })).password, null)
  assert.equal((await updateSiteValidator.validate({ password: '  ab  ' })).password, '  ab  ')
  await assert.rejects(updateSiteValidator.validate({ password: 'abc' }))
  await assert.rejects(updateSiteValidator.validate({ password: 'pässwörd' }))
})

test('booleans', async () => {
  const out = await createSiteValidator.validate({
    ...base,
    password_enabled: false,
    show_on_home: false,
    enabled: true,
  })
  assert.equal(out.show_on_home, false)
  await assert.rejects(createSiteValidator.validate({ ...base, enabled: 'perhaps' }))
})

test('update: everything optional', async () => {
  const out = await updateSiteValidator.validate({})
  assert.ok(Object.values(out).every((v) => v === undefined))
  await assert.rejects(updateSiteValidator.validate({ title: '' }))
  await assert.rejects(updateSiteValidator.validate({ root: 'x' }))
})

test('folders query and id params', async () => {
  const q = await siteFoldersQueryValidator.validate({ root: 'sites' })
  assert.equal(q.root, 'sites')
  assert.equal(q.path ?? null, null)
  await siteFoldersQueryValidator.validate({ root: 'vault', path: 'joplin' })
  await assert.rejects(siteFoldersQueryValidator.validate({ root: 'etc' }))
  assert.equal((await siteIdParamsValidator.validate({ id: '3' })).id, 3)
  await assert.rejects(siteIdParamsValidator.validate({ id: '0' }))
  await assert.rejects(siteIdParamsValidator.validate({ id: '1.5' }))
})

// ── resolveSiteInput (the service-level rules) ───────────────────────────────

const fakeHash = (pw: string) => `$apr1$fakesalt$${'h'.repeat(22 - Math.min(pw.length, 22))}${pw.slice(0, 22)}`

const stored: Omit<SiteRow, 'id'> = {
  title: 'Joplin',
  slug: 'joplin',
  root: 'vault',
  folder: 'joplin',
  auth_user: 'joplin',
  password_hash: '$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/',
  show_on_home: true,
  enabled: true,
}

function invalidField(fn: () => unknown): string | null {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof SitesError)
    assert.equal(err.code, 'invalid')
    return err.field
  }
  assert.fail('expected SitesError invalid')
}

test('a blank password keeps the stored hash', () => {
  for (const password of [undefined, null, '']) {
    const out = resolveSiteInput(stored, { title: 'New title', password }, fakeHash)
    assert.equal(out.password_hash, stored.password_hash, String(password))
    assert.equal(out.auth_user, 'joplin')
    assert.equal(out.title, 'New title')
  }
})

test('a new password replaces the hash; turning the password off clears both', () => {
  const out = resolveSiteInput(stored, { password: 'newpass' }, fakeHash)
  assert.equal(out.password_hash, fakeHash('newpass'))
  const off = resolveSiteInput(stored, { password_enabled: false }, fakeHash)
  assert.equal(off.auth_user, null)
  assert.equal(off.password_hash, null)
})

test('create with a password: required, user defaults to the slug', () => {
  const out = resolveSiteInput(
    null,
    { ...base, root: 'vault', password_enabled: true, password: 'abcd' },
    fakeHash
  )
  assert.equal(out.auth_user, 'joplin')
  assert.equal(out.password_hash, fakeHash('abcd'))
  assert.equal(out.show_on_home, true)
  assert.equal(out.enabled, true)
  assert.equal(
    invalidField(() =>
      resolveSiteInput(null, { ...base, root: 'vault', password_enabled: true }, fakeHash)
    ),
    'password'
  )
  assert.equal(
    invalidField(() =>
      resolveSiteInput(
        null,
        { ...base, root: 'vault', password_enabled: true, password: 'abc' },
        fakeHash
      )
    ),
    'password'
  )
})

test('service rules name the field', () => {
  const v = { ...base, root: 'vault' as const }
  assert.equal(invalidField(() => resolveSiteInput(null, { ...v, slug: 'sites' })), 'slug')
  assert.equal(invalidField(() => resolveSiteInput(null, { ...v, slug: 'Bad Slug' })), 'slug')
  assert.equal(invalidField(() => resolveSiteInput(null, { ...v, folder: '.trash' })), 'folder')
  assert.equal(invalidField(() => resolveSiteInput(null, { ...v, folder: 'a$b' })), 'folder')
  assert.equal(invalidField(() => resolveSiteInput(null, { ...v, title: '   ' })), 'title')
  assert.equal(
    invalidField(() =>
      resolveSiteInput(null, { ...v, password_enabled: true, auth_user: 'a:b', password: 'abcd' })
    ),
    'auth_user'
  )
  // Changing the root re-checks the kept folder.
  assert.equal(
    invalidField(() => resolveSiteInput({ ...stored, folder: '_x' } as never, { root: 'sites' })),
    'folder'
  )
})
