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
 * The origin the browser used to reach the app: the request URL's scheme (the framework sets it
 * from the connection, after its trusted-proxy rules) with the `Host` header the client asked for,
 * which the framework has already checked against its host allowlist. `undefined` when there is no
 * usable `Host` (missing, or not a plain `host[:port]`).
 *
 * This is the framework's own definition (`ownOrigin()` in its CSRF check), and it is the one that
 * matters behind a port mapping: the framework builds `request.url` from the address it is bound
 * to, so in the Docker dev setup a browser on `http://localhost:3000` reaches a server whose
 * request URLs say `http://127.0.0.1:3000`. Comparing `Origin` with `request.url` alone refused
 * every action from the app's own page there (queue-dashboard#23).
 *
 * @example
 * hostOrigin('http:', 'localhost:3000') // 'http://localhost:3000'
 * hostOrigin('http:', 'evil.test/x')    // undefined
 */
export function hostOrigin(protocol: string, host: string | null): string | undefined {
  if (host === null) return undefined
  const trimmed = host.trim()
  // Only an authority: userinfo, a path, a query or spaces would let the value name another host.
  if (trimmed === '' || trimmed.length > 255 || /[\s/\\?#@]/.test(trimmed)) return undefined
  if (protocol !== 'http:' && protocol !== 'https:') return undefined
  try {
    return new URL(`${protocol}//${trimmed}`).origin
  } catch {
    return undefined
  }
}

/**
 * Why a state-changing request is refused as cross-origin, or `undefined` when it is fine:
 *
 * - the `Origin` header (when sent) must be the app's own origin: the request URL's origin, or the
 *   origin the browser used ({@link hostOrigin}: the same scheme with the `Host` it asked for).
 *   Another site, another scheme or port, `null` and anything that isn't an origin never pass;
 * - `Sec-Fetch-Site` (when sent) must be `same-origin`.
 *
 * A cross-site page can't choose the `Host` header of a request its victim's browser sends (the
 * browser sets it to the target), so trusting it adds no way in; and actions still need the
 * page's own token ({@link verifyCsrfToken}) in a custom header.
 *
 * @example
 * crossOriginReason(request) // 'cross-origin request' for a form posted from another site
 */
export function crossOriginReason(request: Request): string | undefined {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return 'invalid request URL'
  }
  const origin = request.headers.get('origin')
  if (
    origin !== null &&
    origin !== url.origin &&
    origin !== hostOrigin(url.protocol, request.headers.get('host'))
  )
    return 'cross-origin request'
  const site = request.headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin') return 'cross-site request'
  return undefined
}
