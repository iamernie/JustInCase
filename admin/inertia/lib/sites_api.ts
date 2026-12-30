/**
 * Sites (JustInCase fork): the client for /api/system/sites/*. A separate
 * file, with the same axios settings as the client in api.ts (which is
 * private), so api.ts stays untouched.
 *
 * Every call returns the response's `data` or throws the axios error; the
 * pages turn errors into banner text with problemFromError (sites_ui.ts).
 * No timeout is set: a save can wait up to 15 s for another change before
 * the server answers 'busy', and the first install pulls an image.
 */
import axios from 'axios'
import type {
  FolderEntry,
  SiteInput,
  SiteRoot,
  SiteView,
  SitesOverview,
  SitesServerView,
} from '../../types/sites'

const client = axios.create({
  baseURL: '/api',
  headers: {
    'Content-Type': 'application/json',
  },
})

type Envelope<T> = { success: boolean; message?: string; data: T }

const BASE = '/system/sites'

export const SITES_OVERVIEW_QUERY_KEY = ['sites-overview'] as const

export const sitesApi = {
  async overview(): Promise<SitesOverview> {
    const res = await client.get<Envelope<SitesOverview>>(`${BASE}/overview`)
    return res.data.data
  },

  async create(input: SiteInput): Promise<SiteView> {
    const res = await client.post<Envelope<SiteView>>(BASE, input)
    return res.data.data
  },

  async update(id: number, input: SiteInput): Promise<SiteView> {
    const res = await client.put<Envelope<SiteView>>(`${BASE}/${id}`, input)
    return res.data.data
  },

  async remove(id: number): Promise<{ id: number }> {
    const res = await client.delete<Envelope<{ id: number }>>(`${BASE}/${id}`)
    return res.data.data
  },

  async folders(root: SiteRoot, path: string): Promise<FolderEntry[]> {
    const res = await client.get<Envelope<FolderEntry[]>>(`${BASE}/folders`, {
      params: path === '' ? { root } : { root, path },
    })
    return res.data.data
  },

  async turnOn(): Promise<SitesServerView> {
    const res = await client.post<Envelope<SitesServerView>>(`${BASE}/server/turn-on`)
    return res.data.data
  },
}
