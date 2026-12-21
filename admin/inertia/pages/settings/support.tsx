import { Head } from '@inertiajs/react'
import SettingsLayout from '~/layouts/SettingsLayout'

export default function SupportPage() {
  return (
    <SettingsLayout>
      <Head title="About JustInCase" />
      <div className="xl:pl-72 w-full">
        <main className="px-12 py-6 max-w-4xl">
          <h1 className="text-4xl font-semibold mb-4">About JustInCase</h1>
          <p className="text-text-muted mb-4 text-lg">
            JustInCase is a personal fork of{' '}
            <a
              href="https://github.com/Crosstalk-Solutions/project-nomad"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline"
            >
              Project NOMAD
            </a>{' '}
            by Crosstalk Solutions, free and open source under the Apache 2.0 license.
          </p>
          <p className="text-text-muted mb-4">
            Not affiliated with or supported by Crosstalk Solutions; please do not report
            JustInCase problems to the upstream issue tracker.
          </p>
          <p className="text-text-muted mb-10">
            Source code and issues for this fork:{' '}
            <a
              href="https://github.com/iamernie/JustInCase"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline"
            >
              github.com/iamernie/JustInCase
            </a>
          </p>
        </main>
      </div>
    </SettingsLayout>
  )
}
