/**
 * Sites (JustInCase fork): the Sites server state at the top of the Sites
 * pages, with the Turn on button. The wording comes from serverBanner
 * (lib/sites_ui.ts).
 */
import { IconLoader2 } from '@tabler/icons-react'
import Alert from '~/components/Alert'
import StyledButton from '~/components/StyledButton'
import { serverBanner } from '~/lib/sites_ui'
import type { SitesServerView } from '../../../types/sites'

const ALERT_TYPE = {
  success: 'success',
  info: 'info',
  warning: 'warning',
  error: 'error',
} as const

export default function ServerStateBanner({
  server,
  siteCount,
  onTurnOn,
  turningOn,
}: {
  server: SitesServerView
  siteCount: number
  onTurnOn: () => void
  turningOn: boolean
}) {
  const banner = serverBanner(server, siteCount, window.location.hostname)

  if (banner.installing) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-start gap-3 rounded-lg border-2 border-desert-stone bg-desert-white p-4 shadow-md"
      >
        <IconLoader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-desert-stone" />
        <div>
          <p className="text-sm font-semibold text-text-primary">{banner.title}</p>
          <p className="text-sm text-text-secondary">{banner.message}</p>
        </div>
      </div>
    )
  }

  return (
    <div aria-live="polite">
      <Alert
        type={ALERT_TYPE[banner.tone]}
        variant="bordered"
        title={banner.title}
        message={banner.message}
        buttonProps={
          banner.turnOn
            ? {
                variant: 'primary',
                loading: turningOn,
                onClick: onTurnOn,
                children: 'Turn on',
              }
            : undefined
        }
      >
        {banner.detail && (
          <p className="text-sm text-desert-red break-words">Last problem: {banner.detail}</p>
        )}
      </Alert>
    </div>
  )
}
