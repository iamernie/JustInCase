import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  APR1_ALPHABET,
  APR1_HASH_PATTERN,
  apr1,
  randomApr1Salt,
  verifyApr1,
} from '../../app/utils/sites_apr1.js'
import { createSiteValidator } from '../../app/validators/sites.js'
import { validateSitePassword } from '../../app/utils/sites_paths.js'

// Generated with `openssl passwd -apr1 -salt <salt> <password>` (authoritative).
const VECTORS: Array<[string, string, string]> = [
  ['myPassword', 'r31.....', '$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/'],
  ['a', 'abcdefgh', '$apr1$abcdefgh$G8IsPsylW5ROvIKsQMRG61'],
  ['x'.repeat(128), 'saltsalt', '$apr1$saltsalt$SLUhfdFpeC4d6cPKxECkp1'],
  ['pass word!', '.Ab3dEf9', '$apr1$.Ab3dEf9$Do.BnN5fsJLTKftcg4kPZ/'],
]

test('apr1 matches the pinned openssl vectors', () => {
  for (const [pw, salt, want] of VECTORS) {
    assert.equal(apr1(pw, salt), want, `${pw.slice(0, 12)} / ${salt}`)
  }
})

test('apr1 output fits the column and the hash pattern', () => {
  for (const [pw, salt] of VECTORS) {
    const h = apr1(pw, salt)
    assert.match(h, APR1_HASH_PATTERN)
    assert.ok(h.length <= 64)
  }
})

test('random salts are 8 characters of ./0-9A-Za-z', () => {
  for (let i = 0; i < 200; i++) {
    const salt = randomApr1Salt()
    assert.equal(salt.length, 8)
    for (const ch of salt) assert.ok(APR1_ALPHABET.includes(ch), ch)
  }
  const h = apr1('secret')
  assert.match(h, /^\$apr1\$[./0-9A-Za-z]{8}\$[./0-9A-Za-z]{22}$/)
  assert.notEqual(apr1('secret'), h, 'two random salts should differ')
})

test('apr1 refuses salts outside the alphabet or longer than 8', () => {
  for (const salt of ['', 'abc$', 'toolongsalt', 'sp ace', 'ümlaut']) {
    assert.throws(() => apr1('pw', salt), RangeError, JSON.stringify(salt))
  }
})

test('verifyApr1 round-trips and rejects wrong passwords and junk', () => {
  for (const [pw, salt, want] of VECTORS) {
    assert.equal(verifyApr1(pw, want), true)
    assert.equal(verifyApr1(pw + 'x', want), false)
    assert.equal(verifyApr1(pw, apr1(pw, salt)), true)
  }
  const h = apr1('hunter22')
  assert.equal(verifyApr1('hunter22', h), true)
  assert.equal(verifyApr1('hunter23', h), false)
  assert.equal(verifyApr1('x', '$1$abc$def'), false)
  assert.equal(verifyApr1('x', 'plain'), false)
})

test('non-ASCII passwords are refused at the validator and by the service rule', async () => {
  const base = { title: 'T', slug: 't', root: 'sites', folder: 'f', password_enabled: true }
  await assert.rejects(createSiteValidator.validate({ ...base, password: 'pässword' }))
  await assert.rejects(createSiteValidator.validate({ ...base, password: 'tab\there' }))
  await assert.rejects(createSiteValidator.validate({ ...base, password: 'abc' }))
  await assert.rejects(createSiteValidator.validate({ ...base, password: 'x'.repeat(129) }))
  const ok = await createSiteValidator.validate({ ...base, password: 'pass word!' })
  assert.equal(ok.password, 'pass word!')
  assert.notEqual(validateSitePassword('pässword'), null)
  assert.notEqual(validateSitePassword('abc'), null)
  assert.equal(validateSitePassword('abcd'), null)
  assert.equal(validateSitePassword(' ~!@'), null)
})
