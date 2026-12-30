import * as assert from 'node:assert/strict'
import { test } from 'node:test'

import { JIC_SITES_SERVER_ROW, JIC_SITES_STORAGE_ROOT } from '../../database/seeders/jic_sites_catalog.js'
import { SERVICE_NAMES } from '../../constants/service_names.js'
import { SITES_DEFAULT_PORT, portFromConfig } from '../../app/services/sites_server.js'
import {
  CONTAINER_CONF_DIR,
  CONTAINER_HTPASSWD_DIR,
  CONTAINER_ROOTS,
  NGINX_IMAGE,
} from '../../app/utils/sites_nginx_conf.js'
import { SITES_SERVER_DIR_NAME } from '../../app/utils/sites_paths.js'

const row = JIC_SITES_SERVER_ROW
const config = JSON.parse(row.container_config as string)
const host = config.HostConfig

test('catalog row: identity, link and install state', () => {
  assert.equal(row.service_name, SERVICE_NAMES.SITES_SERVER)
  assert.equal(row.service_name, 'justincase_sites_server')
  assert.equal(row.friendly_name, 'Sites')
  assert.equal(row.powered_by, 'nginx')
  assert.equal(row.icon, 'IconWorldWww')
  assert.equal(row.category, 'utility')
  assert.equal(row.display_order, 29)
  assert.equal(row.installed, false)
  assert.equal(row.installation_status, 'idle')
  assert.equal(row.is_custom, false)
  assert.equal(row.is_dependency_service, false)
  assert.equal(row.depends_on, null)
  assert.equal(row.container_command, null)
  assert.equal(row.ui_location, '/sites')
  assert.ok(row.description && row.description.length > 0)
  assert.ok(row.source_repo && /^https:\/\//.test(row.source_repo))
  assert.deepEqual(JSON.parse(row.metadata as string), { minMemoryMB: 64, minDiskMB: 64 })
  assert.ok(Object.isFrozen(row), 'the exported row is frozen')
})

test('catalog row: the image is pinned and matches the check container image', () => {
  assert.equal(row.container_image, 'nginx:1.29-alpine')
  assert.equal(row.container_image, NGINX_IMAGE)
  assert.ok(!/:latest$/.test(row.container_image))
  assert.match(row.container_image, /:\d+\.\d+-alpine$/, 'a version tag, not a floating one')
})

test('catalog row: port 8510 published for nginx on 80', () => {
  assert.deepEqual(host.PortBindings, { '80/tcp': [{ HostPort: '8510' }] })
  assert.deepEqual(config.ExposedPorts, { '80/tcp': {} })
  assert.equal(portFromConfig(row.container_config), SITES_DEFAULT_PORT)
  assert.equal(SITES_DEFAULT_PORT, 8510)
  assert.equal(row.ui_location, '/sites')
})

test('catalog row: restart policy and hardening', () => {
  assert.deepEqual(host.RestartPolicy, { Name: 'unless-stopped' })
  assert.deepEqual(host.CapDrop, ['ALL'])
  assert.deepEqual(
    [...host.CapAdd].sort(),
    ['CAP_CHOWN', 'CAP_NET_BIND_SERVICE', 'CAP_SETGID', 'CAP_SETUID'],
    'nothing in CapAdd beyond the four nginx needs'
  )
  assert.deepEqual(host.SecurityOpt, ['no-new-privileges'])
  assert.equal(host.Privileged, undefined)
  assert.equal(host.NetworkMode, undefined)
  assert.equal(host.Devices, undefined)
  assert.equal(config.User, undefined)
  assert.equal(config.Entrypoint, undefined)
})

test('catalog row: binds are exactly the allowed set, all read-only', () => {
  const s = JIC_SITES_STORAGE_ROOT
  assert.deepEqual(host.Binds, [
    `${s}/sites:${CONTAINER_ROOTS.sites}:ro`,
    `${s}/vault:${CONTAINER_ROOTS.vault}:ro`,
    `${s}/${SITES_SERVER_DIR_NAME}/conf.d:${CONTAINER_CONF_DIR}:ro`,
    `${s}/${SITES_SERVER_DIR_NAME}/htpasswd:${CONTAINER_HTPASSWD_DIR}:ro`,
  ])
  for (const bind of host.Binds as string[]) {
    assert.ok(bind.endsWith(':ro'), `${bind} is read-only`)
    const src = bind.split(':')[0]
    assert.ok(src.startsWith(`${s}/`), `${bind} stays under the storage root`)
    assert.ok(!/candidate|last-good|state\.json|\.db$|rclone/.test(src), `${bind} is not a private file`)
  }
  assert.equal(host.Mounts, undefined, 'no extra mounts beside the binds')
  assert.equal(host.Tmpfs, undefined)
})

test('catalog row: the storage root follows the seeder rule', () => {
  assert.equal(JIC_SITES_STORAGE_ROOT, process.env.NOMAD_STORAGE_PATH || '/opt/justincase/storage')
})
