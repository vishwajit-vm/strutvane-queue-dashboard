/**
 * The dashboard's own CSRF token, on top of the framework's check.
 *
 * The framework already refuses cross-site POSTs that carry the session cookie (it runs its CSRF
 * check before the `http.onRequest` hook for paths no route matches). The dashboard adds its own
 * layer because its actions are destructive and must hold even where the framework's check is
 * off (tests with `withoutCsrf`, a custom session setup):
 *
 * - The token is an HMAC, under a keyring subkey (`keyring.derive('queue-dashboard-csrf')`, so it
 *   works across every web server of the app and survives restarts), of **who** it was issued to
 *   and **until when**. A token issued to one actor is refused for another.
 * - The page receives it in a `<meta>` tag and sends it in the `X-Queue-Dashboard-Csrf` header. A
 *   custom header can't be set by a cross-site form, and makes a cross-origin `fetch` need a CORS
 *   preflight the dashboard never grants.
 * - Keys from `APP_PREVIOUS_KEYS` still verify, so `key:rotate` doesn't break an open page.
 *
 * @module
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Actor } from '@strutvane/framework/contracts'

/** The header actions carry the token in. */
export const CSRF_HEADER = 'x-queue-dashboard-csrf'

/** How long a page's token stays valid. */
export const CSRF_TTL_MS: number = 8 * 60 * 60 * 1000

/** The keyring purpose the signing key is derived for. */
export const CSRF_PURPOSE = 'queue-dashboard-csrf'

/**
 * Who a token belongs to: the actor (type, id, tenant), or `local` for an anonymous local-mode
 * developer.
 *
 * @example
 * csrfSubject({ id: 'u1', type: 'user', roles: [], attrs: {} }) // '["user","u1",null]'
 */
export function csrfSubject(actor: Actor | null): string {
  if (actor === null) return 'local'
  const tenant: unknown = actor.tenantId
  // JSON, not a joined string: ids that contain a separator must never collide with another
  // actor's (`a:b` without a tenant vs `a` in tenant `b`).
  return JSON.stringify([
    actor.type,
    actor.id,
    tenant === undefined || tenant === null ? null : String(tenant),
  ])
}

function mac(key: Uint8Array, subject: string, expires: number): string {
  return createHmac('sha256', key)
    .update(`strutvane-queue-dashboard:${subject}:${expires}`)
    .digest('base64url')
}

/**
 * Issue a token for `subject`, valid for {@link CSRF_TTL_MS}.
 *
 * @example
 * const token = issueCsrfToken(keys[0], csrfSubject(actor), Date.now())
 */
export function issueCsrfToken(key: Uint8Array, subject: string, now: number): string {
  const expires = now + CSRF_TTL_MS
  return `${expires}.${mac(key, subject, expires)}`
}

/**
 * Is `token` a valid, unexpired token for `subject` under any of `keys`?
 *
 * @example
 * verifyCsrfToken(keys, csrfSubject(actor), request.headers.get(CSRF_HEADER), Date.now())
 */
export function verifyCsrfToken(
  keys: readonly Uint8Array[],
  subject: string,
  token: string | null | undefined,
  now: number,
): boolean {
  if (typeof token !== 'string' || token.length > 200) return false
  const dot = token.indexOf('.')
  if (dot <= 0) return false
  const expiresText = token.slice(0, dot)
  if (!/^\d{1,16}$/.test(expiresText)) return false
  const expires = Number(expiresText)
  if (expires <= now || expires > now + CSRF_TTL_MS) return false
  const given = Buffer.from(token.slice(dot + 1), 'utf8')
  return keys.some((key) => {
    const expected = Buffer.from(mac(key, subject, expires), 'utf8')
    return expected.length === given.length && timingSafeEqual(expected, given)
  })
}

/**
 * Why a state-changing request is refused as cross-origin, or `undefined` when it is fine: the
 * `Origin` header (when sent) must be the request's own origin, and `Sec-Fetch-Site` (when sent)
 * must be `same-origin`. `null` origins never pass.
 *
 * @example
 * crossOriginReason(request) // 'cross-origin request' for a form posted from another site
 */
export function crossOriginReason(request: Request): string | undefined {
  let own: string
  try {
    own = new URL(request.url).origin
  } catch {
    return 'invalid request URL'
  }
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== own) return 'cross-origin request'
  const site = request.headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin') return 'cross-site request'
  return undefined
}
