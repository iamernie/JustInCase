/**
 * Sites (JustInCase fork): choose a site's folder under storage/sites or
 * storage/vault. One level per request, at most four levels deep. The server
 * hides dot folders and the Sync Vault system folders, and checks every path
 * again on list and on save. Links are shown greyed and cannot be opened or
 * chosen (nginx does not serve them).
 */
import { useEffect, useRef, useState } from 'react'
import {
  IconAlertTriangle,
  IconChevronRight,
  IconFolder,
  IconLink,
  IconLoader2,
} from '@tabler/icons-react'
import classNames from 'classnames'
import { sitesApi } from '~/lib/sites_api'
import {
  FOLDER_PICKER_MAX_DEPTH,
  ROOT_DIRS,
  ROOT_LABELS,
  canChooseFolder,
  canOpenFolder,
  folderCrumbs,
  folderDepth,
  parentFolder,
  problemFromError,
} from '~/lib/sites_ui'
import type { FolderEntry, SiteRoot } from '../../../types/sites'

const ROOTS: SiteRoot[] = ['sites', 'vault']

/** Where to start browsing: the chosen folder's parent, when the picker can list it. */
function startPath(folder: string): string {
  if (folder === '') return ''
  const parent = parentFolder(folder)
  return folderDepth(parent) < FOLDER_PICKER_MAX_DEPTH ? parent : ''
}

export default function FolderPicker({
  root,
  folder,
  invalid,
  onRootChange,
  onChoose,
}: {
  root: SiteRoot
  folder: string
  /** Highlight the picker (the save failed on the folder). */
  invalid?: boolean
  onRootChange: (root: SiteRoot) => void
  onChoose: (folder: string) => void
}) {
  const [path, setPath] = useState(() => startPath(folder))
  const [entries, setEntries] = useState<FolderEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)

  useEffect(() => {
    const id = ++request.current
    setLoading(true)
    setError(null)
    sitesApi
      .folders(root, path)
      .then((list) => {
        if (id !== request.current) return
        setEntries(list)
      })
      .catch((err) => {
        if (id !== request.current) return
        setEntries(null)
        setError(problemFromError(err, 'Could not list the folders.').message)
      })
      .finally(() => {
        if (id === request.current) setLoading(false)
      })
  }, [root, path])

  const switchRoot = (next: SiteRoot) => {
    if (next === root) return
    setPath('')
    setEntries(null)
    onRootChange(next)
  }

  const crumbs = folderCrumbs(root, path)

  return (
    <div
      className={classNames(
        'rounded-md border bg-surface-primary',
        invalid ? 'border-red-500' : 'border-border-default'
      )}
    >
      <div role="tablist" aria-label="Where the folder is" className="flex border-b border-border-subtle">
        {ROOTS.map((r) => (
          <button
            key={r}
            type="button"
            role="tab"
            aria-selected={r === root}
            onClick={() => switchRoot(r)}
            className={classNames(
              'flex-1 px-3 py-2 text-sm font-medium',
              r === root
                ? 'border-b-2 border-desert-green text-text-primary'
                : 'text-text-muted hover:text-text-primary'
            )}
          >
            {ROOT_LABELS[r]}
          </button>
        ))}
      </div>

      <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1 px-3 py-2 text-sm">
        {crumbs.map((c, i) => (
          <span key={c.path} className="flex items-center gap-1">
            {i > 0 && <IconChevronRight size={14} className="text-text-muted" />}
            {i === crumbs.length - 1 ? (
              <span className="font-medium text-text-primary">{c.label}</span>
            ) : (
              <button
                type="button"
                onClick={() => setPath(c.path)}
                className="text-desert-green hover:underline"
              >
                {c.label}
              </button>
            )}
          </span>
        ))}
        {path !== '' && (
          <button
            type="button"
            onClick={() => onChoose(path)}
            className="ml-auto rounded border border-desert-green px-2 py-0.5 text-xs font-medium text-desert-green hover:bg-desert-green hover:text-white"
          >
            Use this folder
          </button>
        )}
      </nav>

      <div className="max-h-64 overflow-y-auto border-t border-border-subtle">
        {loading && (
          <p className="flex items-center gap-2 px-3 py-3 text-sm text-text-muted">
            <IconLoader2 size={16} className="animate-spin" /> Loading…
          </p>
        )}
        {!loading && error && <p className="px-3 py-3 text-sm text-desert-red">{error}</p>}
        {!loading && !error && entries && entries.length === 0 && (
          <p className="px-3 py-3 text-sm text-text-muted">
            {path === '' && root === 'sites'
              ? `No folders yet. Copy a website folder into ${ROOT_DIRS.sites} on this device.`
              : path === '' && root === 'vault'
                ? 'No Sync Vault copies yet.'
                : 'No folders inside this one.'}
          </p>
        )}
        {!loading && !error && entries && entries.length > 0 && (
          <ul className="divide-y divide-border-subtle">
            {entries.map((entry) => {
              const isLink = entry.kind === 'link'
              const chosen = entry.path === folder
              const openable = canOpenFolder(entry)
              return (
                <li
                  key={entry.path}
                  className={classNames(
                    'flex items-center gap-2 px-3 py-2 text-sm',
                    chosen && 'bg-surface-secondary',
                    isLink && 'opacity-60'
                  )}
                >
                  {isLink ? (
                    <IconLink size={16} className="shrink-0 text-text-muted" />
                  ) : (
                    <IconFolder size={16} className="shrink-0 text-desert-green" />
                  )}
                  {openable ? (
                    <button
                      type="button"
                      onClick={() => setPath(entry.path)}
                      className="min-w-0 truncate text-left text-text-primary hover:underline"
                      title="Open this folder"
                    >
                      {entry.name}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate text-text-primary">{entry.name}</span>
                  )}
                  {isLink && <span className="text-xs text-text-muted">link, not served</span>}
                  {!isLink && entry.has_index && (
                    <span
                      className="inline-block h-2 w-2 shrink-0 rounded-full bg-desert-green"
                      title="Has index.html"
                      aria-label="Has index.html"
                    />
                  )}
                  {!isLink && !entry.nginx_readable && (
                    <span title="nginx can't read this folder (fix: chmod -R o+rX)">
                      <IconAlertTriangle
                        size={16}
                        className="shrink-0 text-desert-orange"
                        aria-label="nginx can't read this folder"
                      />
                    </span>
                  )}
                  {canChooseFolder(entry) && (
                    <button
                      type="button"
                      onClick={() => onChoose(entry.path)}
                      aria-pressed={chosen}
                      className={classNames(
                        'ml-auto shrink-0 rounded px-2 py-0.5 text-xs font-medium',
                        chosen
                          ? 'bg-desert-green text-white'
                          : 'border border-border-default text-text-secondary hover:bg-surface-secondary'
                      )}
                    >
                      {chosen ? 'Chosen' : 'Choose'}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <p className="border-t border-border-subtle px-3 py-2 text-sm text-text-secondary">
        {folder === '' ? (
          'No folder chosen yet.'
        ) : (
          <>
            Folder: <span className="font-mono break-all">{`${ROOT_DIRS[root]}/${folder}`}</span>
          </>
        )}
      </p>
    </div>
  )
}
