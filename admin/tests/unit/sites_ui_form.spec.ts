/**
 * Sites UI: the add / edit form (prefill, slug and user name filling, the
 * password minimum, the request body), error mapping and the folder picker
 * helpers (inertia/lib/sites_ui.ts).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUSY_MESSAGE,
  PASSWORD_MIN,
  canChooseFolder,
  canOpenFolder,
  folderCrumbs,
  formFromSite,
  formPayload,
  formProblem,
  parentFolder,
  passwordProblem,
  problemFromError,
  slugFromTitle,
  slugProblem,
  withAuthUser,
  withPasswordEnabled,
  withRoot,
  withSlug,
  withTitle,
  type SiteForm,
} from '../../inertia/lib/sites_ui.js'
import type { FolderEntry, SiteView } from '../../types/sites.js'

function site(overrides: Partial<SiteView> = {}): SiteView {
  const slug = overrides.slug ?? 'joplin'
  return {
    id: 7,
    title: 'Joplin notes',
    slug,
    root: 'vault',
    folder: 'joplin/site',
    has_password: false,
    auth_user: null,
    show_on_home: true,
    enabled: true,
    path: `/sites/${slug}/`,
    status: { folder: 'ok', has_index: true, unreadable_count: 0, link_count: 0, last_change: null },
    ...overrides,
  }
}

/** A filled, valid new form. */
function filled(overrides: Partial<SiteForm> = {}): SiteForm {
  return { ...withTitle(formFromSite(null), 'Family recipes'), folder: 'recipes', ...overrides }
}

// ── Prefill ──────────────────────────────────────────────────────────────────

test('formFromSite(null): empty, sites folder, on home and enabled, no password', () => {
  const f = formFromSite(null)
  assert.equal(f.title, '')
  assert.equal(f.slug, '')
  assert.equal(f.root, 'sites')
  assert.equal(f.folder, '')
  assert.equal(f.passwordEnabled, false)
  assert.equal(f.password, '')
  assert.equal(f.showOnHome, true)
  assert.equal(f.enabled, true)
  assert.equal(f.hadPassword, false)
})

test('formFromSite(site): prefilled from the site, never with a password', () => {
  const f = formFromSite(site({ has_password: true, auth_user: 'family', show_on_home: false }))
  assert.equal(f.title, 'Joplin notes')
  assert.equal(f.slug, 'joplin')
  assert.equal(f.root, 'vault')
  assert.equal(f.folder, 'joplin/site')
  assert.equal(f.passwordEnabled, true)
  assert.equal(f.authUser, 'family')
  assert.equal(f.password, '')
  assert.equal(f.hadPassword, true)
  assert.equal(f.showOnHome, false)
})

test('formFromSite(site without password): user name is prefilled with the slug', () => {
  const f = formFromSite(site())
  assert.equal(f.authUser, 'joplin')
  assert.equal(f.passwordEnabled, false)
})

// ── Filling ──────────────────────────────────────────────────────────────────

test('slugFromTitle: lowercase and dashes, accents dropped, at most 48', () => {
  assert.equal(slugFromTitle('Family Recipes!'), 'family-recipes')
  assert.equal(slugFromTitle('  Café  Menu  '), 'cafe-menu')
  assert.equal(slugFromTitle('x'.repeat(60)).length, 48)
  assert.equal(slugFromTitle('---'), '')
})

test('the title fills the slug and the user name until each is edited', () => {
  let f = withTitle(formFromSite(null), 'My Notes')
  assert.equal(f.slug, 'my-notes')
  assert.equal(f.authUser, 'my-notes')
  assert.equal(f.slugTouched, false)

  f = withSlug(f, 'notes')
  assert.equal(f.slugTouched, true)
  assert.equal(f.authUser, 'notes')
  f = withTitle(f, 'Other title')
  assert.equal(f.slug, 'notes', 'an edited slug no longer follows the title')

  f = withAuthUser(f, 'family')
  f = withSlug(f, 'notes2')
  assert.equal(f.authUser, 'family', 'an edited user name no longer follows the slug')
})

test('editing: the title does not change the slug of an existing site', () => {
  const f = withTitle(formFromSite(site()), 'Renamed')
  assert.equal(f.slug, 'joplin')
})

test('turning the password on fills an empty user name with the slug', () => {
  const f = withPasswordEnabled({ ...filled(), authUser: '' }, true)
  assert.equal(f.authUser, 'family-recipes')
  assert.equal(withPasswordEnabled(withAuthUser(filled(), 'me'), true).authUser, 'me')
})

test('changing the root clears the folder', () => {
  const f = withRoot(filled({ folder: 'recipes' }), 'vault')
  assert.equal(f.root, 'vault')
  assert.equal(f.folder, '')
  assert.equal(withRoot(f, 'vault'), f)
})

// ── Checks ───────────────────────────────────────────────────────────────────

test('formProblem: field order title, slug, folder, user name, password', () => {
  assert.equal(formProblem(formFromSite(null))?.field, 'title')
  assert.equal(formProblem(filled({ slug: 'Bad Slug' }))?.field, 'slug')
  assert.equal(formProblem(filled({ slug: 'sites' }))?.field, 'slug')
  assert.equal(formProblem(filled({ folder: '' }))?.field, 'folder')
  assert.equal(formProblem(filled({ passwordEnabled: true, authUser: 'a:b', password: 'abcd' }))?.field, 'auth_user')
  assert.equal(formProblem(filled()), null)
})

test('formProblem: the password minimum is 4', () => {
  assert.equal(PASSWORD_MIN, 4)
  const on = { passwordEnabled: true, authUser: 'family' }
  assert.equal(formProblem(filled({ ...on, password: 'abc' }))?.field, 'password')
  assert.match(formProblem(filled({ ...on, password: 'abc' }))!.message, /at least 4/)
  assert.equal(formProblem(filled({ ...on, password: 'abcd' })), null)
  assert.equal(passwordProblem('abcd'), null)
  assert.match(passwordProblem('x'.repeat(129)) ?? '', /at most 128/)
  assert.match(passwordProblem('pässwörd') ?? '', /plain keyboard/)
  assert.equal(passwordProblem('  sp ace  '), null, 'spaces count and are not trimmed')
})

test('formProblem: a new password-protected site needs a password; an edit may leave it blank', () => {
  const on = { passwordEnabled: true, authUser: 'family', password: '' }
  assert.equal(formProblem(filled(on))?.field, 'password')
  assert.equal(formProblem(filled({ ...on, hadPassword: true })), null)
})

test('slugProblem: the reserved names and the pattern', () => {
  assert.equal(slugProblem('ok-1'), null)
  assert.match(slugProblem('_restored') ?? '', /reserved/)
  assert.match(slugProblem('.trash') ?? '', /reserved/)
  assert.match(slugProblem('-x') ?? '', /lowercase/)
  assert.match(slugProblem('') ?? '', /required/)
})

// ── Request body ─────────────────────────────────────────────────────────────

test('formPayload: no password fields when the password is off', () => {
  assert.deepEqual(formPayload(filled({ title: '  Family recipes  ' })), {
    title: 'Family recipes',
    slug: 'family-recipes',
    root: 'sites',
    folder: 'recipes',
    password_enabled: false,
    show_on_home: true,
    enabled: true,
  })
})

test('formPayload: the password is sent untrimmed; a blank one is left out so the stored one is kept', () => {
  const p = formPayload(filled({ passwordEnabled: true, authUser: 'family', password: ' pw12 ' }))
  assert.equal(p.auth_user, 'family')
  assert.equal(p.password, ' pw12 ')
  const keep = formPayload(filled({ passwordEnabled: true, authUser: 'family', password: '', hadPassword: true }))
  assert.equal(keep.password_enabled, true)
  assert.equal('password' in keep, false)
})

// ── Errors ───────────────────────────────────────────────────────────────────

test('problemFromError: the controller message and field', () => {
  const err = {
    response: { status: 409, data: { success: false, message: 'Another site already uses /sites/a/.', error: 'slug_taken', field: 'slug' } },
  }
  assert.deepEqual(problemFromError(err, 'fallback'), {
    message: 'Another site already uses /sites/a/.',
    field: 'slug',
  })
})

test('problemFromError: busy keeps the plain message, with a default when the body has none', () => {
  const withMsg = { response: { status: 409, data: { error: 'busy', message: 'Wait please.' } } }
  assert.equal(problemFromError(withMsg, 'f').message, 'Wait please.')
  const bare = { response: { status: 409, data: { error: 'busy' } } }
  assert.equal(problemFromError(bare, 'f').message, BUSY_MESSAGE)
})

test('problemFromError: vine errors add the first rule message and its field', () => {
  const err = {
    response: {
      status: 400,
      data: {
        message: 'Some fields are not valid.',
        error: 'invalid',
        errors: [{ field: 'password', message: 'The password field format is invalid', rule: 'regex' }],
      },
    },
  }
  assert.deepEqual(problemFromError(err, 'f'), {
    message: 'Some fields are not valid. The password field format is invalid',
    field: 'password',
  })
})

test('problemFromError: a server error without a body uses the fallback; no response says it could not connect', () => {
  assert.equal(problemFromError({ response: { status: 500, data: null } }, 'Could not save.').message, 'Could not save.')
  assert.match(problemFromError(new Error('Network Error'), 'Could not save.').message, /Could not reach/)
  assert.equal(problemFromError(null, 'x').field, null)
})

// ── Folder picker ────────────────────────────────────────────────────────────

const entry = (path: string, kind: FolderEntry['kind'] = 'dir'): FolderEntry => ({
  name: path.split('/').pop()!,
  path,
  kind,
  has_index: false,
  nginx_readable: true,
})

test('folder picker: links cannot be opened or chosen; depth 4 can be chosen but not opened', () => {
  assert.equal(canOpenFolder(entry('a')), true)
  assert.equal(canOpenFolder(entry('a/b/c')), true)
  assert.equal(canOpenFolder(entry('a/b/c/d')), false)
  assert.equal(canChooseFolder(entry('a/b/c/d')), true)
  assert.equal(canOpenFolder(entry('a', 'link')), false)
  assert.equal(canChooseFolder(entry('a', 'link')), false)
})

test('folder picker: crumbs and parent', () => {
  assert.deepEqual(folderCrumbs('vault', ''), [{ label: 'Sync Vault copies', path: '' }])
  assert.deepEqual(folderCrumbs('sites', 'a/b'), [
    { label: 'Your sites folder', path: '' },
    { label: 'a', path: 'a' },
    { label: 'b', path: 'a/b' },
  ])
  assert.equal(parentFolder('a/b/c'), 'a/b')
  assert.equal(parentFolder('a'), '')
  assert.equal(parentFolder(''), '')
})
