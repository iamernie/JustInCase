import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  extractSection,
  readSectionValue,
  replaceToken,
  scrubForLog,
} from '../../app/utils/sync_vault_conf.js'

const OLD_TOKEN =
  '{"access_token":"AAA","token_type":"Bearer","refresh_token":"RRR","expiry":"2026-12-21T10:00:00Z"}'
const NEW_TOKEN =
  '{"access_token":"BBB","token_type":"Bearer","refresh_token":"SSS","expiry":"2026-12-21T11:00:00Z"}'

const CONF = [
  '# managed by JustInCase',
  '[jic_1]',
  'type = webdav',
  'url = https://cloud.example/remote.php/dav/files/ernie',
  'vendor = nextcloud',
  'user = ernie',
  'pass = obscured1',
  '',
  '[jic_2]',
  'type = onedrive',
  `token = ${OLD_TOKEN}`,
  'drive_id = b!xyz',
  'drive_type = personal',
  '',
  '[jic_20]',
  'type = drive',
  'scope = drive.readonly',
  `token = ${OLD_TOKEN}`,
  '',
].join('\n')

// ── Section extraction ────────────────────────────────────────────────────────

test('extractSection returns the header and its lines only', () => {
  assert.equal(
    extractSection(CONF, 'jic_2'),
    [
      '[jic_2]',
      'type = onedrive',
      `token = ${OLD_TOKEN}`,
      'drive_id = b!xyz',
      'drive_type = personal',
      '',
    ].join('\n')
  )
  // The last section, and a name that is a prefix of another (jic_2 vs jic_20) stays separate.
  assert.equal(
    extractSection(CONF, 'jic_20'),
    ['[jic_20]', 'type = drive', 'scope = drive.readonly', `token = ${OLD_TOKEN}`, ''].join('\n')
  )
  assert.equal(extractSection(CONF, 'jic_1')!.includes('onedrive'), false)
})

test('extractSection: missing section, CRLF files, no trailing newline', () => {
  assert.equal(extractSection(CONF, 'jic_3'), null)
  assert.equal(extractSection(CONF, 'jic'), null)
  assert.equal(extractSection('', 'jic_1'), null)
  assert.equal(extractSection('[a]\r\nx = 1\r\n[b]\r\ny = 2', 'b'), '[b]\ny = 2\n')
  assert.equal(extractSection('[a]\r\nx = 1\r\n\r\n[b]', 'a'), '[a]\nx = 1\n')
  assert.equal(extractSection('  [a]  \nx = 1', 'a'), '  [a]  \nx = 1\n')
})

test('readSectionValue reads one key from one section', () => {
  assert.equal(readSectionValue(CONF, 'jic_2', 'token'), OLD_TOKEN)
  assert.equal(readSectionValue(CONF, 'jic_1', 'token'), null)
  assert.equal(readSectionValue(CONF, 'jic_1', 'type'), 'webdav')
  assert.equal(readSectionValue(CONF, 'nope', 'type'), null)
})

// ── Token write-back ──────────────────────────────────────────────────────────

test('replaceToken changes only the token line of that section; everything else is byte-identical', () => {
  const out = replaceToken(CONF, 'jic_2', NEW_TOKEN)!
  assert.ok(out)
  const before = CONF.split('\n')
  const after = out.split('\n')
  assert.equal(after.length, before.length)
  const changed = before.map((line, i) => (line === after[i] ? -1 : i)).filter((i) => i >= 0)
  assert.deepEqual(changed, [10])
  assert.equal(after[10], `token = ${NEW_TOKEN}`)
  // jic_20 has the same old token and is untouched.
  assert.equal(readSectionValue(out, 'jic_20', 'token'), OLD_TOKEN)
  assert.equal(out, CONF.replace(`token = ${OLD_TOKEN}`, `token = ${NEW_TOKEN}`))
})

test('replaceToken keeps CRLF endings, odd spacing and a missing final newline', () => {
  const text = '[x]\r\ntype = onedrive\r\n  token=   {"a":1}\r\n[y]\r\ntoken = {"b":2}'
  assert.equal(
    replaceToken(text, 'x', '{"a":2}'),
    '[x]\r\ntype = onedrive\r\n  token=   {"a":2}\r\n[y]\r\ntoken = {"b":2}'
  )
  assert.equal(
    replaceToken(text, 'y', '{"b":3}'),
    '[x]\r\ntype = onedrive\r\n  token=   {"a":1}\r\n[y]\r\ntoken = {"b":3}'
  )
})

test('replaceToken returns null when the section or its token line is missing; refuses bad tokens', () => {
  assert.equal(replaceToken(CONF, 'jic_1', NEW_TOKEN), null)
  assert.equal(replaceToken(CONF, 'jic_9', NEW_TOKEN), null)
  // token_url is not the token line.
  assert.equal(replaceToken('[x]\ntoken_url = https://t\n', 'x', '{}'), null)
  for (const bad of ['', 'not json', '{"a":1}\n[evil]', '{"a":1}\r\npass = x']) {
    assert.throws(() => replaceToken(CONF, 'jic_2', bad), JSON.stringify(bad))
  }
})

// ── Scrubbing ─────────────────────────────────────────────────────────────────

test('scrubForLog removes key=value secrets, case-insensitively, and keeps the rest', () => {
  const cases: Array<[string, string]> = [
    ['pass = obscured1', 'pass = ***'],
    ['PASS=hunter2 user=ernie', 'PASS=*** user=ernie'],
    ['password="two words"', 'password=***'],
    ["Secret='x y'", 'Secret=***'],
    ['client_secret = abc123 next', 'client_secret = *** next'],
    [`token = ${OLD_TOKEN}`, 'token = ***'],
    ['refresh_token=RRR', 'refresh_token=***'],
    ['bypass=1 passive=2 tokens=3', 'bypass=1 passive=2 tokens=3'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(scrubForLog(input), expected, input)
  }
})

test('scrubForLog removes --pass / --token style arguments and JSON members', () => {
  assert.equal(
    scrubForLog('rclone lsf x: --pass hunter2 --max-depth 1'),
    'rclone lsf x: --pass *** --max-depth 1'
  )
  assert.equal(scrubForLog('--token={"access_token":"A"}'), '--token=***')
  assert.equal(
    scrubForLog('--webdav-pass=abc --smb-password xyz'),
    '--webdav-pass=*** --smb-password ***'
  )
  assert.equal(scrubForLog('--drive-client-secret S3CR3T'), '--drive-client-secret ***')
  assert.equal(
    scrubForLog('--max-delete 100 --password-command x'),
    '--max-delete 100 --password-command x'
  )
  assert.equal(
    scrubForLog('got {"access_token":"AAA","expiry":"soon","Refresh_Token":"RRR"}'),
    'got {"access_token":"***","expiry":"soon","Refresh_Token":"***"}'
  )
  assert.equal(
    scrubForLog('GET https://ernie:hunter2@cloud.example/dav'),
    'GET https://ernie:***@cloud.example/dav'
  )
})

test('scrubForLog: no secret survives in a realistic rclone line; ordinary lines unchanged', () => {
  const line =
    '2026/12/21 10:00:00 DEBUG : Using config file "/config/rclone.conf": token = ' +
    OLD_TOKEN +
    ' pass=obscured1'
  const out = scrubForLog(line)
  for (const secret of ['AAA', 'RRR', 'obscured1']) {
    assert.equal(out.includes(secret), false, secret)
  }
  const ordinary = '2026/12/21 10:00:30 INFO  : 1.2 GiB / 5 GiB, 24%, 3.1 MiB/s, ETA 3m'
  assert.equal(scrubForLog(ordinary), ordinary)
  assert.equal(
    scrubForLog("couldn't fetch token: invalid_grant"),
    "couldn't fetch token: invalid_grant"
  )
  assert.equal(scrubForLog('password =\nnext line'), 'password =\nnext line')
  assert.equal(scrubForLog(''), '')
})
