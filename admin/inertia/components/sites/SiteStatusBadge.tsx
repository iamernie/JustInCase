/**
 * Sites (JustInCase fork): a site's folder status in plain words, from
 * siteStatusWords (lib/sites_ui.ts).
 */
import { siteStatusWords } from '~/lib/sites_ui'
import type { SiteStatus } from '../../../types/sites'

const TONE_CLASSES = {
  green: 'border-desert-green text-desert-green',
  amber: 'border-desert-orange text-desert-orange',
  red: 'border-desert-red text-desert-red',
} as const

export default function SiteStatusBadge({ status }: { status: SiteStatus }) {
  const words = siteStatusWords(status)
  return (
    <span
      title={words.detail ?? undefined}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE_CLASSES[words.tone]}`}
    >
      {words.label}
    </span>
  )
}
