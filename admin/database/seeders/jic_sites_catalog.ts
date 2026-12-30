/**
 * Sites (JustInCase fork): the Supply Depot catalog row for the Sites server, a
 * stock nginx that serves the owner's static folders under /sites/<slug>/.
 *
 * ServiceSeeder spreads this row into DEFAULT_SERVICES. The field list below is
 * the same one the seeder's own (private) ServiceSeedRecord type requires, so a
 * missing or mistyped field fails typecheck at the spread.
 *
 * Hardening (locked defaults): every capability dropped except the four nginx
 * needs (chown its cache folders, switch the workers to uid/gid 101, bind 80),
 * plus no-new-privileges. No ReadonlyRootfs: nginx writes /var/cache/nginx and
 * /run.
 *
 * Binds, all read-only: the two content roots (storage/sites, storage/vault) and
 * the server's own config and password folders. They are bound as directories
 * because SitesServer promotes by renaming files inside them. Nothing else
 * (databases, rclone.conf, backups) is reachable from the container.
 * DockerService._applyHostStorageRoot rewrites the host side to the real storage
 * root at install time.
 *
 * Keep these values in step with app/utils/sites_nginx_conf.ts (NGINX_IMAGE and
 * the container paths), app/utils/sites_paths.ts (SITES_SERVER_DIR_NAME) and
 * app/services/sites_server.ts (SITES_DEFAULT_PORT); tests/unit/sites_catalog.spec.ts
 * checks that they match.
 *
 * Only type imports from the app, so the spec loads this file without Adonis.
 */
import type { ModelAttributes } from '@adonisjs/lucid/types/model'
import type Service from '../../app/models/service.js'
import { SERVICE_NAMES } from '../../constants/service_names.js'

/** The fields ServiceSeeder's DEFAULT_SERVICES rows carry. */
export type JicCatalogRow = Readonly<
  Pick<
    ModelAttributes<Service>,
    | 'service_name'
    | 'friendly_name'
    | 'powered_by'
    | 'display_order'
    | 'description'
    | 'icon'
    | 'container_image'
    | 'source_repo'
    | 'container_command'
    | 'container_config'
    | 'ui_location'
    | 'installed'
    | 'installation_status'
    | 'is_dependency_service'
    | 'is_custom'
    | 'category'
    | 'depends_on'
  > & { metadata: string | null }
>

/** The seeder's storage root, read the same way it reads it (env value, else the production default). */
export const JIC_SITES_STORAGE_ROOT: string =
  process.env.NOMAD_STORAGE_PATH || '/opt/justincase/storage'

const storage = JIC_SITES_STORAGE_ROOT

export const JIC_SITES_SERVER_ROW: JicCatalogRow = Object.freeze({
  service_name: SERVICE_NAMES.SITES_SERVER,
  friendly_name: 'Sites',
  powered_by: 'nginx',
  display_order: 29,
  description:
    'Serve your own static websites, from your sites folder or a Sync Vault copy, to every device on your network',
  icon: 'IconWorldWww',
  container_image: 'nginx:1.29-alpine',
  source_repo: 'https://github.com/nginx/nginx',
  container_command: null,
  container_config: JSON.stringify({
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      PortBindings: { '80/tcp': [{ HostPort: '8510' }] },
      Binds: [
        `${storage}/sites:/srv/sites:ro`,
        `${storage}/vault:/srv/vault:ro`,
        `${storage}/sites-server/conf.d:/etc/nginx/conf.d:ro`,
        `${storage}/sites-server/htpasswd:/etc/nginx/htpasswd:ro`,
      ],
      CapDrop: ['ALL'],
      CapAdd: ['CAP_CHOWN', 'CAP_SETUID', 'CAP_SETGID', 'CAP_NET_BIND_SERVICE'],
      SecurityOpt: ['no-new-privileges'],
    },
    ExposedPorts: { '80/tcp': {} },
  }),
  ui_location: '/sites', // admin page: the home tile and Open link go to /sites (design section 5); the server itself is on 8510
  installed: false,
  installation_status: 'idle',
  is_dependency_service: false,
  is_custom: false,
  category: 'utility',
  depends_on: null,
  metadata: JSON.stringify({ minMemoryMB: 64, minDiskMB: 64 }),
})
