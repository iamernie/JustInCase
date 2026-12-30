/**
 * Guard (JustInCase fork): `node ace db:seed` runs at every container start and
 * loads EVERY file in database/seeders/ as a seeder. A file there without a
 * default-exported BaseSeeder subclass aborts the loader ("Missing default
 * export"), and the web app never starts. Helper and constants modules belong
 * in app/utils/, not next to the seeders.
 *
 * Each file is loaded with a dynamic import(), the way the seeder loader does.
 * The seeders import #start/env, so this spec needs the start/env.ts variables
 * set (CI's unit-test step provides placeholders).
 */
import * as assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const seedersDir = fileURLToPath(new URL('../../database/seeders/', import.meta.url))
const seederFiles = readdirSync(seedersDir)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
  .sort()

test('database/seeders holds at least one seeder file', () => {
  assert.ok(seederFiles.length > 0, `no .ts files found in ${seedersDir}`)
})

for (const name of seederFiles) {
  test(`database/seeders/${name} default-exports a seeder class with run() (db:seed loads every file there)`, async () => {
    const mod = await import(pathToFileURL(seedersDir + name).href)
    assert.equal(
      typeof mod.default,
      'function',
      `${name} has no default-exported class; move non-seeder modules to app/utils/`
    )
    assert.equal(
      typeof mod.default.prototype?.run,
      'function',
      `${name}'s default export has no run() method; it must extend BaseSeeder`
    )
  })
}
