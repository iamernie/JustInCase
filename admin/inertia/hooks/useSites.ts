/**
 * Sites (JustInCase fork): the overview query shared by the Sites pages and
 * the home page, and the per-site home tiles.
 */
import { createElement } from 'react'
import { useQuery } from '@tanstack/react-query'
import { IconWorldWww } from '@tabler/icons-react'
import { sitesApi, SITES_OVERVIEW_QUERY_KEY } from '~/lib/sites_api'
import { siteHomeTiles, INSTALL_POLL_MS } from '~/lib/sites_ui'
import type { SitesOverview } from '../../types/sites'

/**
 * The Sites overview. Polls every 3 s while the server is installing. The
 * overview scans each site's folder, so it is not refetched on window focus.
 */
export function useSitesOverview(options: { enabled?: boolean } = {}) {
  return useQuery<SitesOverview>({
    queryKey: SITES_OVERVIEW_QUERY_KEY,
    queryFn: () => sitesApi.overview(),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: 1,
    refetchInterval: (query) =>
      query.state.data?.server.state === 'installing' ? INSTALL_POLL_MS : false,
  })
}

/**
 * Home tiles for enabled sites with "Show on home", shaped like home.tsx's
 * DashboardItem. Empty while loading or when the overview fails: the home page
 * never shows an error for Sites.
 */
export function useSiteHomeTiles() {
  const { data } = useSitesOverview()
  const hostname = typeof window === 'undefined' ? '' : window.location.hostname
  return siteHomeTiles(data, hostname).map((tile) => ({
    ...tile,
    icon: createElement(IconWorldWww, { size: 48 }),
  }))
}
