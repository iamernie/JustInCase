/**
 * The Sites page (JustInCase fork): the household's list of sites. One card
 * per enabled site, linking to it on the Sites server port. Sites with a
 * password say so. The catalog row's Open link and home tile land here.
 */
import { Head, Link } from '@inertiajs/react'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { IconExternalLink, IconLoader2, IconLock, IconWorldWww } from '@tabler/icons-react'
import AppLayout from '~/layouts/AppLayout'
import Alert from '~/components/Alert'
import { useSitesOverview } from '~/hooks/useSites'
import { sitesApi, SITES_OVERVIEW_QUERY_KEY } from '~/lib/sites_api'
import { problemFromError, serverServing, siteCards } from '~/lib/sites_ui'

export default function SitesPage() {
  const queryClient = useQueryClient()
  const { data: overview, isError, isLoading } = useSitesOverview()
  const [turningOn, setTurningOn] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const refresh = () => queryClient.invalidateQueries({ queryKey: SITES_OVERVIEW_QUERY_KEY })

  const turnOn = async () => {
    if (turningOn) return
    setTurningOn(true)
    setProblem(null)
    try {
      await sitesApi.turnOn()
    } catch (err) {
      setProblem(problemFromError(err, 'The Sites server did not start.').message)
    } finally {
      setTurningOn(false)
      refresh()
    }
  }

  const cards = overview ? siteCards(overview, window.location.hostname) : []
  const state = overview?.server.state
  const serving = serverServing(overview?.server)

  return (
    <AppLayout>
      <Head title="Sites" />
      <div className="mx-auto max-w-5xl px-4 py-8">
        <h2 className="mb-6 text-3xl font-bold text-desert-green">Sites</h2>

        {problem && (
          <div className="mb-6">
            <Alert type="error" variant="bordered" title="Could not turn on the Sites server" message={problem} />
          </div>
        )}

        {isLoading && <p className="text-sm text-text-muted">Loading…</p>}
        {isError && !overview && (
          <Alert type="error" variant="bordered" title="The list of sites is unavailable right now" />
        )}

        {overview && state === 'installing' && (
          <p role="status" className="mb-6 flex items-center gap-2 text-sm text-text-secondary">
            <IconLoader2 size={18} className="animate-spin" /> The Sites server is starting. This can
            take a minute.
          </p>
        )}

        {overview && !serving && state !== 'installing' && cards.length > 0 && (
          <div className="mb-6">
            <Alert
              type={state === 'error' ? 'error' : 'warning'}
              variant="bordered"
              title="Sites server is off"
              message="The sites below open once it is on."
              buttonProps={{ variant: 'primary', loading: turningOn, onClick: turnOn, children: 'Turn on' }}
            />
          </div>
        )}

        {overview && cards.length === 0 && (
          <p className="text-text-secondary">
            No sites yet. Add one in{' '}
            <Link href="/settings/sites" className="text-desert-green hover:underline">
              Settings, Sites
            </Link>
            .
          </p>
        )}

        {cards.length > 0 && (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {cards.map((card) => {
              const body = (
                <>
                  <div className="flex items-center gap-2">
                    <IconWorldWww size={24} className="shrink-0 text-desert-green" aria-hidden="true" />
                    <h3 className="min-w-0 truncate text-xl font-bold text-text-primary">{card.title}</h3>
                    {card.url && serving && (
                      <IconExternalLink size={16} className="ml-auto shrink-0 text-text-muted" aria-hidden="true" />
                    )}
                  </div>
                  {card.linkText && (
                    <p className="mt-2 font-mono text-sm text-text-secondary break-all">{card.linkText}</p>
                  )}
                  {card.locked && (
                    <p className="mt-2 flex items-center gap-1 text-sm text-text-secondary">
                      <IconLock size={16} aria-hidden="true" /> Asks for a user name and password.
                    </p>
                  )}
                </>
              )
              return (
                <li key={card.id}>
                  {card.url && serving ? (
                    <a
                      href={card.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block h-full rounded-lg border-2 border-desert-green bg-surface-primary p-5 shadow-sm transition-colors hover:bg-surface-secondary"
                    >
                      {body}
                    </a>
                  ) : (
                    <div className="h-full rounded-lg border-2 border-border-subtle bg-surface-primary p-5 opacity-70">
                      {body}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </AppLayout>
  )
}
