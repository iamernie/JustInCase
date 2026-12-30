/**
 * Sites (JustInCase fork): add or edit a site, in a modal. The rules and the
 * request body come from lib/sites_ui.ts; the server checks everything again.
 * Errors show in the banner at the top of the form, and the field is marked.
 * The password is write-only: never prefilled, never trimmed, dropped on close.
 */
import { useEffect, useState } from 'react'
import StyledModal from '~/components/StyledModal'
import Alert from '~/components/Alert'
import Input from '~/components/inputs/Input'
import Switch from '~/components/inputs/Switch'
import FolderPicker from '~/components/sites/FolderPicker'
import { sitesApi } from '~/lib/sites_api'
import {
  PASSWORD_HELP,
  PASSWORD_MAX,
  PASSWORD_MIN,
  SLUG_MAX,
  TITLE_MAX,
  formFromSite,
  formPayload,
  formProblem,
  problemFromError,
  siteUrl,
  slugProblem,
  withAuthUser,
  withPasswordEnabled,
  withRoot,
  withSlug,
  withTitle,
  type FormProblem,
  type SiteForm as SiteFormState,
} from '~/lib/sites_ui'
import type { SiteView } from '../../../types/sites'

export default function SiteForm({
  open,
  site,
  port,
  onClose,
  onSaved,
}: {
  open: boolean
  /** The site to edit, or null to add one. */
  site: SiteView | null
  /** The Sites server port, for the address preview. */
  port: number | null
  onClose: () => void
  onSaved: (site: SiteView, created: boolean) => void
}) {
  const [form, setForm] = useState<SiteFormState>(() => formFromSite(site))
  const [problem, setProblem] = useState<FormProblem | null>(null)
  const [saving, setSaving] = useState(false)
  // Re-mount the picker when the form opens on another site.
  const [pickerKey, setPickerKey] = useState(0)

  useEffect(() => {
    if (!open) return
    setForm(formFromSite(site))
    setProblem(null)
    setSaving(false)
    setPickerKey((k) => k + 1)
  }, [open, site])

  const close = () => {
    if (saving) return
    setForm(formFromSite(null)) // drops any typed password
    setProblem(null)
    onClose()
  }

  const save = async () => {
    if (saving) return
    const local = formProblem(form)
    if (local) {
      setProblem(local)
      return
    }
    setProblem(null)
    setSaving(true)
    try {
      const payload = formPayload(form)
      const saved = site ? await sitesApi.update(site.id, payload) : await sitesApi.create(payload)
      setForm(formFromSite(null))
      onSaved(saved, !site)
    } catch (err) {
      setProblem(problemFromError(err, site ? 'Could not save the site.' : 'Could not add the site.'))
    } finally {
      setSaving(false)
    }
  }

  const fieldIs = (...fields: string[]) => !!problem?.field && fields.includes(problem.field)
  const fieldMessage = (...fields: string[]) =>
    fieldIs(...fields) ? <p className="mt-1 text-sm text-desert-red">{problem!.message}</p> : null

  const liveSlugProblem = form.slug === '' && !form.slugTouched ? null : slugProblem(form.slug)
  const preview = form.slug && !liveSlugProblem ? siteUrl(window.location.hostname, port, form.slug) : null

  return (
    <StyledModal
      open={open}
      large
      title={site ? `Edit ${site.title}` : 'Add a site'}
      onClose={close}
      onCancel={close}
      onConfirm={save}
      confirmText={site ? 'Save' : 'Add site'}
      confirmVariant="primary"
      confirmLoading={saving}
    >
      <form
        className="mx-auto max-w-2xl space-y-5 text-left"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        {problem && (
          <Alert
            type="error"
            variant="bordered"
            title={site ? 'The site was not saved' : 'The site was not added'}
            message={problem.message}
          />
        )}

        <div>
          <Input
            name="site-title"
            label="Title"
            helpText="Shown on the Sites page and the home tile."
            value={form.title}
            maxLength={TITLE_MAX}
            autoComplete="off"
            error={fieldIs('title')}
            onChange={(e) => setForm((f) => withTitle(f, e.target.value))}
          />
          {fieldMessage('title')}
        </div>

        <div>
          <Input
            name="site-slug"
            label="Web address name"
            helpText="Lowercase letters, digits and dashes. It becomes part of the link."
            value={form.slug}
            maxLength={SLUG_MAX}
            autoComplete="off"
            spellCheck={false}
            error={!!liveSlugProblem || fieldIs('slug')}
            aria-describedby="site-slug-status"
            onChange={(e) => setForm((f) => withSlug(f, e.target.value))}
          />
          <p
            id="site-slug-status"
            aria-live="polite"
            className={`mt-1 text-sm ${liveSlugProblem ? 'text-desert-red' : 'text-text-muted'}`}
          >
            {liveSlugProblem ??
              (preview ? (
                <>
                  Link: <span className="font-mono break-all">{preview}</span>
                </>
              ) : form.slug ? (
                `Link: /sites/${form.slug}/`
              ) : (
                ''
              ))}
          </p>
          {!liveSlugProblem && fieldIs('slug') && fieldMessage('slug')}
        </div>

        <div>
          <p className="block text-base/6 font-medium text-text-primary">Folder</p>
          <p className="mt-1 mb-1.5 text-sm text-text-muted">
            The folder with the website's files. Its index.html is the first page.
          </p>
          <FolderPicker
            key={pickerKey}
            root={form.root}
            folder={form.folder}
            invalid={fieldIs('folder', 'root', 'path')}
            onRootChange={(root) => setForm((f) => withRoot(f, root))}
            onChoose={(folder) => setForm((f) => ({ ...f, folder }))}
          />
          {fieldMessage('folder', 'root', 'path')}
        </div>

        <div className="space-y-1">
          <Switch
            id="site-show-on-home"
            label="Show on home"
            description="Add a tile for this site to the home page."
            checked={form.showOnHome}
            onChange={(v) => setForm((f) => ({ ...f, showOnHome: v }))}
          />
          <Switch
            id="site-enabled"
            label="Enabled"
            description="When off, the site is not served and its link shows Not Found."
            checked={form.enabled}
            onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
          />
          <Switch
            id="site-password"
            label="Password"
            description={PASSWORD_HELP}
            checked={form.passwordEnabled}
            onChange={(v) => setForm((f) => withPasswordEnabled(f, v))}
          />
        </div>

        {form.passwordEnabled && (
          <div className="space-y-4 rounded-md border border-border-subtle p-4">
            <div>
              <Input
                name="site-auth-user"
                label="User name"
                helpText="Letters, digits, dots, dashes or underscores."
                value={form.authUser}
                maxLength={32}
                autoComplete="off"
                spellCheck={false}
                error={fieldIs('auth_user')}
                onChange={(e) => setForm((f) => withAuthUser(f, e.target.value))}
              />
              {fieldMessage('auth_user')}
            </div>
            <div>
              <Input
                name="site-password-value"
                label="Password"
                type="password"
                placeholder={form.hadPassword ? 'Unchanged' : `At least ${PASSWORD_MIN} characters`}
                helpText={
                  form.hadPassword
                    ? 'Leave empty to keep the current password.'
                    : `At least ${PASSWORD_MIN} characters.`
                }
                value={form.password}
                maxLength={PASSWORD_MAX}
                autoComplete="new-password"
                error={fieldIs('password')}
                onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
              />
              {fieldMessage('password')}
            </div>
          </div>
        )}
      </form>
    </StyledModal>
  )
}
