/**
 * Sites (JustInCase fork). Shapes shared by the Sites helpers
 * (app/utils/sites_*.ts), the server and service, the controller and the UI.
 *
 * Key names follow the `sites` columns one to one, which is why they are
 * snake_case. This file has no imports so the pure helpers and their unit tests
 * can use it without loading Lucid.
 */

export type SiteRoot = 'sites' | 'vault'

export type SiteFolderState = 'ok' | 'missing' | 'not_a_folder' | 'link' | 'unreadable'

export type SitesServerState = 'not_installed' | 'installing' | 'stopped' | 'running' | 'error'

/** A site as stored, without timestamps. `password_hash` never leaves the server. */
export interface SiteRow {
  id: number
  title: string
  slug: string
  root: SiteRoot
  /** Relative to the root, never empty. See validateSiteFolder. */
  folder: string
  /** Null means no password. */
  auth_user: string | null
  /** `$apr1$…`, set if and only if auth_user is set. */
  password_hash: string | null
  show_on_home: boolean
  enabled: boolean
}

/** What the folder checker found for one site. */
export interface SiteStatus {
  folder: SiteFolderState
  /** index.html is a regular file at the top of the folder. */
  has_index: boolean
  /** Entries nginx (uid/gid 101) cannot read, from a sampled scan. */
  unreadable_count: number
  /** Symbolic links nginx will refuse to serve (disable_symlinks on). */
  link_count: number
  /** Newest mtime seen by the scan, ISO string. */
  last_change: string | null
}

/** A site as the API returns it. Never carries a hash or a password. */
export interface SiteView {
  id: number
  title: string
  slug: string
  root: SiteRoot
  folder: string
  has_password: boolean
  auth_user: string | null
  show_on_home: boolean
  enabled: boolean
  /** Always `/sites/<slug>/`, relative to the Sites server port. */
  path: string
  status: SiteStatus
}

export interface SitesServerView {
  state: SitesServerState
  /** The published host port, or null when the catalog has no Sites row. */
  port: number | null
  /** ISO string of the last successful promote. */
  last_applied_at: string | null
  last_error: string | null
}

export interface SitesOverview {
  server: SitesServerView
  sites: SiteView[]
}

/** One child folder in the folder picker. */
export interface FolderEntry {
  name: string
  /** Relative to the root. */
  path: string
  kind: 'dir' | 'link'
  has_index: boolean
  nginx_readable: boolean
}

/** Create or edit a site. On edit, omitted fields keep their value; a blank password keeps the stored hash. */
export interface SiteInput {
  title?: string
  slug?: string
  root?: SiteRoot
  folder?: string
  password_enabled?: boolean
  auth_user?: string | null
  password?: string | null
  show_on_home?: boolean
  enabled?: boolean
}
