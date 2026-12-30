/**
 * Sites (JustInCase fork): request validation for /api/system/sites/*.
 *
 * vine checks types, enums and lengths only. The slug, folder, user name and
 * password rules run again in SitesService (resolveSiteInput), whoever the
 * caller is: the same split as syncVault.ts.
 *
 * Passwords are write-only and never trimmed. A blank password (the body
 * parser turns '' into null) keeps the stored hash on edit. Non-ASCII is
 * refused because browsers encode Basic credentials inconsistently.
 */
import vine from '@vinejs/vine'

export const SITE_ROOT_VALUES = ['sites', 'vault'] as const

/** Basic-auth user name: no `:`. */
export const AUTH_USER_RE = /^[A-Za-z0-9._-]{1,32}$/
/** Blank, or 4 to 128 printable ASCII characters. */
export const PASSWORD_INPUT_RE = /^(?:[\x20-\x7e]{4,128})?$/

const PATH_MAX = 1024

/** POST /api/system/sites */
export const createSiteValidator = vine.compile(
  vine.object({
    title: vine.string().trim().minLength(1).maxLength(80),
    slug: vine.string().trim().minLength(1).maxLength(48),
    root: vine.enum(SITE_ROOT_VALUES),
    folder: vine.string().minLength(1).maxLength(PATH_MAX),
    password_enabled: vine.boolean().optional(),
    auth_user: vine.string().trim().regex(AUTH_USER_RE).nullable().optional(),
    password: vine.string().maxLength(128).regex(PASSWORD_INPUT_RE).nullable().optional(),
    show_on_home: vine.boolean().optional(),
    enabled: vine.boolean().optional(),
  })
)

/** PUT /api/system/sites/:id (omitted fields keep their value; a blank password keeps the hash). */
export const updateSiteValidator = vine.compile(
  vine.object({
    title: vine.string().trim().minLength(1).maxLength(80).optional(),
    slug: vine.string().trim().minLength(1).maxLength(48).optional(),
    root: vine.enum(SITE_ROOT_VALUES).optional(),
    folder: vine.string().minLength(1).maxLength(PATH_MAX).optional(),
    password_enabled: vine.boolean().optional(),
    auth_user: vine.string().trim().regex(AUTH_USER_RE).nullable().optional(),
    password: vine.string().maxLength(128).regex(PASSWORD_INPUT_RE).nullable().optional(),
    show_on_home: vine.boolean().optional(),
    enabled: vine.boolean().optional(),
  })
)

/** GET /api/system/sites/folders?root=sites|vault&path= */
export const siteFoldersQueryValidator = vine.compile(
  vine.object({
    root: vine.enum(SITE_ROOT_VALUES),
    path: vine.string().maxLength(PATH_MAX).nullable().optional(),
  })
)

/** `:id` on the Sites routes. */
export const siteIdParamsValidator = vine.compile(
  vine.object({
    id: vine.number().withoutDecimals().min(1),
  })
)
