/**
 * Sites settings page (JustInCase fork). Talks to /api/system/sites/*.
 * Errors and results show in the banner at the top of the page (no toasts).
 */
import { Head, Link } from '@inertiajs/react'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { IconLock, IconLockOpen, IconPencil, IconTrash } from '@tabler/icons-react'
import SettingsLayout from '~/layouts/SettingsLayout'
import StyledButton from '~/components/StyledButton'
import StyledModal from '~/components/StyledModal'
import StyledSectionHeader from '~/components/StyledSectionHeader'
import Alert from '~/components/Alert'
import Switch from '~/components/inputs/Switch'
import ServerStateBanner from '~/components/sites/ServerStateBanner'
import SiteForm from '~/components/sites/SiteForm'
import SiteStatusBadge from '~/components/sites/SiteStatusBadge'
import { useSitesOverview } from '~/hooks/useSites'
import { sitesApi, SITES_OVERVIEW_QUERY_KEY } from '~/lib/sites_api'
import { ROOT_DIRS, problemFromError, siteStatusWords, siteUrl } from '~/lib/sites_ui'
import type { SiteInput, SiteView } from '../../../types/sites'

type PageNotice = { tone: 'error' | 'success'; title: string; message?: string }

export default function SitesSettingsPage() {
  const queryClient = useQueryClient()
  const { data: overview, isError, isLoading } = useSitesOverview()
  const refresh = () => queryClient.invalidateQueries({ queryKey: SITES_OVERVIEW_QUERY_KEY })

  const [notice, setNotice] = useState<PageNotice | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<SiteView | null>(null)
  const [removeTarget, setRemoveTarget] = useState<SiteView | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const sites = overview?.sites ?? []
  const port = overview?.server.port ?? null
  const hostname = window.location.hostname

  const fail = (title: string, err: unknown, fallback: string) =>
    setNotice({ tone: 'error', title, message: problemFromError(err, fallback).message })

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return
    setBusy(key)
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }

  const openAdd = () => {
    setEditing(null)
    setFormOpen(true)
  }

  const openEdit = (site: SiteView) => {
    setEditing(site)
    setFormOpen(true)
  }

  const onSaved = (site: SiteView, created: boolean) => {
    setFormOpen(false)
    setNotice({ tone: 'success', title: created ? `Added ${site.title}.` : `Saved ${site.title}.` })
    refresh()
  }

  const quickUpdate = (site: SiteView, input: SiteInput, what: string) =>
    run(`update-${site.id}`, async () => {
      try {
        await sitesApi.update(site.id, input)
        setNotice(null)
      } catch (err) {
        fail(`Could not change ${what} for ${site.title}`, err, 'The change was not saved.')
      }
      await refresh()
    })

  const confirmRemove = () => {
    const site = removeTarget
    if (!site) return
    return run(`remove-${site.id}`, async () => {
      try {
        await sitesApi.remove(site.id)
        setNotice({ tone: 'success', title: `Removed ${site.title}.`, message: 'Its files were kept.' })
        setRemoveTarget(null)
      } catch (err) {
        setRemoveTarget(null)
        fail(`Could not remove ${site.title}`, err, 'The site was not removed.')
      }
      await refresh()
    })
  }

  const turnOn = () =>
    run('turn-on', async () => {
      try {
        await sitesApi.turnOn()
        setNotice(null)
      } catch (err) {
        fail('Could not turn on the Sites server', err, 'The server did not start.')
      }
      await refresh()
    })

  const renderSites = () => {
    if (!overview) return null
    if (sites.length === 0) {
      return (
        <div className="text-center py-6">
          <p className="text-text-secondary mb-4">
            No sites yet. Copy a website folder into {ROOT_DIRS.sites} on this device, or use a Sync
            Vault copy, then add it here.
          </p>
          <StyledButton variant="primary" icon="IconPlus" onClick={openAdd}>
            Add a site
          </StyledButton>
        </div>
      )
    }
    return (
      <>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="border-b border-border-subtle text-left text-text-muted">
                <th scope="col" className="py-2 pr-4 font-medium">Site</th>
                <th scope="col" className="py-2 pr-4 font-medium">Folder</th>
                <th scope="col" className="py-2 pr-4 font-medium">Link</th>
                <th scope="col" className="py-2 pr-4 font-medium">Password</th>
                <th scope="col" className="py-2 pr-4 font-medium">Enabled</th>
                <th scope="col" className="py-2 pr-4 font-medium">On home</th>
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {sites.map((site) => {
                const url = siteUrl(hostname, port, site.slug)
                const words = siteStatusWords(site.status)
                const rowBusy = busy === `update-${site.id}` || busy === `remove-${site.id}`
                return (
                  <tr key={site.id} className="align-top">
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-text-primary">{site.title}</span>
                        <SiteStatusBadge status={site.status} />
                      </div>
                      {words.detail && <p className="mt-1 text-xs text-text-muted">{words.detail}</p>}
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-text-secondary break-all">
                      {ROOT_DIRS[site.root]}/{site.folder}
                    </td>
                    <td className="py-3 pr-4">
                      {url && site.enabled ? (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-xs text-desert-green hover:underline break-all"
                        >
                          {site.path}
                        </a>
                      ) : (
                        <span className="font-mono text-xs text-text-muted break-all">{site.path}</span>
                      )}
                    </td>
                    <td className="py-3 pr-4">
                      {site.has_password ? (
                        <span className="inline-flex items-center gap-1 text-text-primary" title={`User name: ${site.auth_user ?? ''}`}>
                          <IconLock size={16} aria-hidden="true" /> On
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-text-muted">
                          <IconLockOpen size={16} aria-hidden="true" /> Off
                        </span>
                      )}
                    </td>
                    <td className="py-1 pr-4">
                      <Switch
                        id={`site-enabled-${site.id}`}
                        checked={site.enabled}
                        disabled={!!busy}
                        onChange={(v) => quickUpdate(site, { enabled: v }, 'Enabled')}
                      />
                    </td>
                    <td className="py-1 pr-4">
                      <Switch
                        id={`site-home-${site.id}`}
                        checked={site.show_on_home}
                        disabled={!!busy}
                        onChange={(v) => quickUpdate(site, { show_on_home: v }, 'Show on home')}
                      />
                    </td>
                    <td className="py-3 whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => openEdit(site)}
                          disabled={rowBusy}
                          title={`Edit ${site.title}`}
                          aria-label={`Edit ${site.title}`}
                          className="rounded p-1.5 text-text-muted hover:bg-surface-secondary hover:text-text-primary disabled:opacity-50"
                        >
                          <IconPencil size={18} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRemoveTarget(site)}
                          disabled={rowBusy}
                          title={`Remove ${site.title}`}
                          aria-label={`Remove ${site.title}`}
                          className="rounded p-1.5 text-text-muted hover:bg-surface-secondary hover:text-desert-red disabled:opacity-50"
                        >
                          <IconTrash size={18} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-4">
          <StyledButton variant="primary" icon="IconPlus" onClick={openAdd}>
            Add a site
          </StyledButton>
        </div>
      </>
    )
  }

  return (
    <SettingsLayout>
      <Head title="Sites" />
      <div className="xl:pl-72 w-full">
        <main className="px-6 lg:px-12 py-6 lg:py-8">
          <div className="mb-8">
            <h1 className="text-4xl font-bold text-desert-green mb-2">Sites</h1>
            <p className="text-text-secondary">
              Serve your own static websites to every device on your network. Each site is a folder
              on this device with an index.html in it. Every enabled site is listed on the{' '}
              <Link href="/sites" className="text-desert-green hover:underline">
                Sites page
              </Link>
              .
            </p>
          </div>

          {notice && (
            <div className="mb-6">
              <Alert
                type={notice.tone}
                variant="bordered"
                title={notice.title}
                message={notice.message}
                dismissible
                onDismiss={() => setNotice(null)}
              />
            </div>
          )}

          {isLoading && <p className="text-sm text-text-muted mb-6">Loading…</p>}
          {isError && !overview && (
            <div className="mb-6">
              <Alert
                type="error"
                variant="bordered"
                title="Sites status is unavailable right now"
                buttonProps={{ variant: 'outline', children: 'Try again', onClick: () => refresh() }}
              />
            </div>
          )}

          {overview && (
            <div className="mb-8">
              <ServerStateBanner
                server={overview.server}
                siteCount={sites.length}
                onTurnOn={turnOn}
                turningOn={busy === 'turn-on'}
              />
            </div>
          )}

          <StyledSectionHeader title="Your sites" className="mb-4" />
          <section
            aria-label="Your sites"
            className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 mb-8"
          >
            {overview ? renderSites() : <p className="text-sm text-text-muted">Waiting for the site list.</p>}
          </section>

          <SiteForm
            open={formOpen}
            site={editing}
            port={port}
            onClose={() => setFormOpen(false)}
            onSaved={onSaved}
          />

          <StyledModal
            open={removeTarget !== null}
            title={removeTarget ? `Remove ${removeTarget.title}?` : 'Remove site?'}
            onClose={() => setRemoveTarget(null)}
            onCancel={() => setRemoveTarget(null)}
            onConfirm={confirmRemove}
            confirmText="Remove site"
            confirmVariant="danger"
            confirmLoading={!!removeTarget && busy === `remove-${removeTarget.id}`}
          >
            <p className="text-left text-sm text-text-secondary">
              The site stops being served and its link stops working. No files are removed: the
              folder{' '}
              <span className="font-mono break-all">
                {removeTarget ? `${ROOT_DIRS[removeTarget.root]}/${removeTarget.folder}` : ''}
              </span>{' '}
              stays as it is.
            </p>
          </StyledModal>
        </main>
      </div>
    </SettingsLayout>
  )
}
