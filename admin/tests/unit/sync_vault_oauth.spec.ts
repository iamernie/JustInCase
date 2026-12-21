/**
 * Sync Vault S7 (sign-in): the pure parts only. The sample rclone outputs below
 * are what rclone 1.71 is EXPECTED to print; they are to verify on the device
 * with the owner's account (see the TODO(S7-device) comments in the runner).
 */
import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DRIVE_READONLY_SCOPE,
  RCLONE_IMAGE,
  SIGNIN_LABEL_VALUE,
  SIGNIN_MEMORY_BYTES,
  SYNC_VAULT_LABEL,
  SYNC_VAULT_REMOTE_LABEL,
  buildSigninArgv,
  buildSigninSpec,
  buildSigninWgetArgv,
  extractAuthorizeUrl,
  findTokenInOutput,
  lastSigninLines,
  normalizeToken,
  parseRedirectLocation,
  parseTokenInput,
  validateSigninRedirect,
} from '../../app/services/sync_vault_runner.js'
import { buildTokenConfigArgv, parseOneDriveDrive } from '../../app/services/sync_vault_service.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const GOOGLE_URL =
  'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=202264815644.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2F&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.readonly&state=g00gleState'
const MICROSOFT_URL =
  'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2F&response_type=code&scope=Files.Read+Files.ReadWrite+offline_access&state=m1crosoftState'
const DROPBOX_URL =
  'https://www.dropbox.com/oauth2/authorize?client_id=5jcck7diasz0rqy&response_type=code&state=dr0pboxState&token_access_type=offline'

const authorizeOutput = (url: string) =>
  [
    '2026/12/21 10:00:00 NOTICE: Make sure your Redirect URL is set to "http://127.0.0.1:53682/" in your custom config.',
    `2026/12/21 10:00:00 NOTICE: Please go to the following link: ${url}`,
    '2026/12/21 10:00:00 NOTICE: Log in and authorize rclone for access',
    '2026/12/21 10:00:00 NOTICE: Waiting for code...',
  ].join('\n')

const TOKEN_OBJ = {
  access_token: 'ya29.ACCESS-secret',
  token_type: 'Bearer',
  refresh_token: '1//REFRESH-secret',
  expiry: '2026-12-21T11:00:00.000000000Z',
}
const TOKEN_JSON = JSON.stringify(TOKEN_OBJ)

const SUCCESS_OUTPUT = [
  authorizeOutput(GOOGLE_URL),
  '2026/12/21 10:01:00 NOTICE: Got code',
  'Paste the following into your remote machine --->',
  TOKEN_JSON,
  '<---End paste',
].join('\n')

// ── Authorize URL extraction ──────────────────────────────────────────────────

test('extractAuthorizeUrl: Google, Microsoft and Dropbox links, skipping the loopback redirect note', () => {
  for (const url of [GOOGLE_URL, MICROSOFT_URL, DROPBOX_URL]) {
    assert.deepEqual(extractAuthorizeUrl(authorizeOutput(url)), { url, loopback: false })
  }
})

test('extractAuthorizeUrl: rclone local /auth link only → flagged loopback', () => {
  const out =
    '2026/12/21 10:00:00 NOTICE: Please go to the following link: http://127.0.0.1:53682/auth?state=Zx9q\n' +
    '2026/12/21 10:00:00 NOTICE: Waiting for code...'
  assert.deepEqual(extractAuthorizeUrl(out), {
    url: 'http://127.0.0.1:53682/auth?state=Zx9q',
    loopback: true,
  })
})

test('extractAuthorizeUrl: trailing punctuation dropped; nothing found → null', () => {
  assert.deepEqual(extractAuthorizeUrl(`Go to ${DROPBOX_URL}.`), {
    url: DROPBOX_URL,
    loopback: false,
  })
  assert.equal(extractAuthorizeUrl('2026/12/21 NOTICE: Waiting for code...'), null)
  assert.equal(extractAuthorizeUrl(''), null)
})

test('parseRedirectLocation: takes the https provider Location from wget -S output', () => {
  const out = [
    'Connecting to 127.0.0.1:53682 (127.0.0.1:53682)',
    '  HTTP/1.1 307 Temporary Redirect',
    `  Location: ${GOOGLE_URL}`,
    '  Date: Mon, 21 Dec 2026 10:00:00 GMT',
  ].join('\n')
  assert.equal(parseRedirectLocation(out), GOOGLE_URL)
  assert.equal(parseRedirectLocation('  Location: http://127.0.0.1:53682/elsewhere'), null)
  assert.equal(parseRedirectLocation('  Location: /relative'), null)
  assert.equal(parseRedirectLocation('no headers'), null)
})

// ── Redirect URL validation ───────────────────────────────────────────────────

test('validateSigninRedirect: accepts 127.0.0.1 and localhost on 53682 with a code', () => {
  assert.deepEqual(validateSigninRedirect('http://127.0.0.1:53682/?state=abc&code=4/0AbCd'), {
    ok: true,
    target: '/?state=abc&code=4/0AbCd',
  })
  assert.deepEqual(validateSigninRedirect('  http://localhost:53682/?code=M.C507_BAY  '), {
    ok: true,
    target: '/?code=M.C507_BAY',
  })
  assert.deepEqual(validateSigninRedirect('http://LOCALHOST:53682/?code=x#fragment'), {
    ok: true,
    target: '/?code=x',
  })
})

test('validateSigninRedirect: rejects other hosts, ports, schemes, missing code, errors, credentials', () => {
  const rejected = [
    'http://evil.example:53682/?code=x',
    'http://127.0.0.2:53682/?code=x',
    'http://0.0.0.0:53682/?code=x',
    'http://[::1]:53682/?code=x',
    'http://127.0.0.1.evil.example:53682/?code=x',
    'http://127.0.0.1:53682@evil.example/?code=x',
    'http://user:pw@127.0.0.1:53682/?code=x',
    'https://127.0.0.1:53682/?code=x',
    'http://127.0.0.1/?code=x',
    'http://127.0.0.1:8080/?code=x',
    'http://127.0.0.1:53682/?state=x',
    'http://127.0.0.1:53682/?code=',
    'http://127.0.0.1:53682/?code=x&error=access_denied',
    'http://127.0.0.1:53682/?code=a b',
    'file:///etc/passwd?code=x',
    'javascript:alert(1)//?code=x',
    '127.0.0.1:53682/?code=x',
    '',
  ]
  for (const raw of rejected) {
    const r = validateSigninRedirect(raw)
    assert.equal(r.ok, false, `accepted ${raw}`)
  }
  for (const raw of [null, undefined, 42, { redirect_url: 'x' }]) {
    assert.equal(validateSigninRedirect(raw).ok, false)
  }
  assert.equal(validateSigninRedirect(`http://127.0.0.1:53682/?code=${'a'.repeat(5000)}`).ok, false)
})

test('wget argv: always 127.0.0.1:53682 plus only the validated path and query', () => {
  const inputs = [
    'http://127.0.0.1:53682/?state=abc&code=4/0AbCd',
    'http://localhost:53682/?code=x#frag',
    'http://127.0.0.1:53682//evil.example/x?code=1',
    'http://127.0.0.1:53682/%2F%2Fevil?code=1&next=http://evil.example/',
  ]
  for (const raw of inputs) {
    const r = validateSigninRedirect(raw)
    assert.ok(r.ok, raw)
    const argv = buildSigninWgetArgv(r.target)
    assert.equal(argv.length, 3)
    assert.deepEqual(argv.slice(0, 2), ['wget', '-qO-'])
    assert.equal(argv[2], `http://127.0.0.1:53682${r.target}`)
    const u = new URL(argv[2])
    assert.equal(u.host, '127.0.0.1:53682')
    assert.equal(`${u.pathname}${u.search}`, r.target)
    assert.equal(u.hash, '')
  }
})

test('buildSigninWgetArgv: refuses anything that is not a path', () => {
  for (const t of ['', 'evil.example/x', 'http://evil.example/', '/a b', '/a\nb', '?code=x']) {
    assert.throws(() => buildSigninWgetArgv(t), /invalid sign-in target/, JSON.stringify(t))
  }
})

// ── Token JSON validation ─────────────────────────────────────────────────────

test('normalizeToken: keeps the known keys, single-line JSON; refuses bad shapes', () => {
  const r = normalizeToken({ ...TOKEN_OBJ, extra: 'dropped', expires_in: 3599 })
  assert.ok(r.ok)
  assert.equal(r.json, JSON.stringify({ ...TOKEN_OBJ, expires_in: 3599 }))
  assert.ok(!r.json.includes('\n'))
  assert.ok(!r.json.includes('dropped'))

  for (const bad of [
    null,
    'text',
    [TOKEN_OBJ],
    {},
    { access_token: '' },
    { access_token: 42 },
    { access_token: 'a\nb' },
    { access_token: 'ok', refresh_token: 7 },
    { access_token: 'ok', expires_in: 'soon' },
  ]) {
    assert.equal(normalizeToken(bad).ok, false, JSON.stringify(bad))
  }
})

test('parseTokenInput: object, JSON text, pretty JSON, or the whole rclone authorize output', () => {
  for (const input of [TOKEN_OBJ, TOKEN_JSON, JSON.stringify(TOKEN_OBJ, null, 2), SUCCESS_OUTPUT]) {
    const r = parseTokenInput(input)
    assert.ok(r.ok, String(input))
    assert.equal(r.json, TOKEN_JSON)
  }
  for (const bad of [
    '',
    '   ',
    'not a token',
    '{"refresh_token":"x"}',
    12,
    null,
    'x'.repeat(20000),
  ]) {
    assert.equal(parseTokenInput(bad).ok, false, String(bad).slice(0, 40))
  }
})

test('findTokenInOutput: bare JSON between the markers, a base64 blob, or nothing', () => {
  assert.equal(findTokenInOutput(SUCCESS_OUTPUT), TOKEN_JSON)
  const blob = Buffer.from(JSON.stringify({ token: TOKEN_JSON })).toString('base64')
  assert.equal(
    findTokenInOutput(`Paste the following into your remote machine --->\n${blob}\n<---End paste`),
    TOKEN_JSON
  )
  assert.equal(findTokenInOutput(authorizeOutput(GOOGLE_URL)), null)
  assert.equal(
    findTokenInOutput('2026/12/21 CRITICAL: Failed to get token: oauth2: "invalid_grant"'),
    null
  )
})

test('lastSigninLines: never returns token lines, scrubs the rest', () => {
  const lines = lastSigninLines(`${SUCCESS_OUTPUT}\nERROR: bad --drive-client-secret=s3cr3t`)
  assert.ok(lines.length > 0)
  const all = lines.join('\n')
  assert.ok(!all.includes('ACCESS-secret'))
  assert.ok(!all.includes('REFRESH-secret'))
  assert.ok(!all.includes('s3cr3t'))
})

// ── Container spec and config argv ────────────────────────────────────────────

test('buildSigninArgv / buildSigninSpec: authorize with no browser, drive read-only, 128 MiB, no binds', () => {
  assert.deepEqual(buildSigninArgv('dropbox'), ['authorize', 'dropbox', '--auth-no-open-browser'])
  assert.deepEqual(buildSigninArgv('onedrive'), ['authorize', 'onedrive', '--auth-no-open-browser'])
  assert.deepEqual(buildSigninArgv('drive'), [
    'authorize',
    'drive',
    '--auth-no-open-browser',
    '--drive-scope',
    DRIVE_READONLY_SCOPE,
  ])
  assert.throws(() => buildSigninArgv('webdav' as never))

  const spec = buildSigninSpec(7, 'drive')
  assert.equal(spec.Image, RCLONE_IMAGE)
  assert.equal(spec.name, 'justincase_syncvault_signin_7')
  assert.equal(spec.Labels[SYNC_VAULT_LABEL], SIGNIN_LABEL_VALUE)
  assert.equal(spec.Labels[SYNC_VAULT_REMOTE_LABEL], '7')
  assert.deepEqual(spec.HostConfig.Binds, [])
  assert.equal(spec.HostConfig.Memory, SIGNIN_MEMORY_BYTES)
  assert.equal(SIGNIN_MEMORY_BYTES, 128 * 1024 * 1024)
  assert.equal(spec.HostConfig.NetworkMode, 'bridge')
  assert.equal(spec.NetworkingConfig, undefined)
  assert.throws(() => buildSigninSpec(0, 'drive'))
})

test('buildTokenConfigArgv: update when the section exists, create with the kind otherwise', () => {
  assert.deepEqual(buildTokenConfigArgv('jic_3', 'dropbox', TOKEN_JSON, true, []), [
    'config',
    'update',
    'jic_3',
    `token=${TOKEN_JSON}`,
    'config_refresh_token=false',
    '--non-interactive',
  ])
  assert.deepEqual(
    buildTokenConfigArgv('jic_4', 'onedrive', TOKEN_JSON, false, [
      ['drive_id', 'abc123'],
      ['drive_type', 'personal'],
    ]),
    [
      'config',
      'create',
      'jic_4',
      'onedrive',
      `token=${TOKEN_JSON}`,
      'drive_id=abc123',
      'drive_type=personal',
      'config_refresh_token=false',
      '--non-interactive',
    ]
  )
})

test('parseOneDriveDrive: id and driveType; unknown type falls back; bad id refused', () => {
  assert.deepEqual(parseOneDriveDrive({ id: 'b!AbC-12_x', driveType: 'business' }), {
    drive_id: 'b!AbC-12_x',
    drive_type: 'business',
  })
  assert.deepEqual(parseOneDriveDrive({ id: '0123abcd' }), {
    drive_id: '0123abcd',
    drive_type: 'personal',
  })
  assert.equal(parseOneDriveDrive({ id: 'a b' }), null)
  assert.equal(parseOneDriveDrive({ id: 'x\ny', driveType: 'personal' }), null)
  assert.equal(parseOneDriveDrive(null), null)
})
