/**
 * Response helpers: every answer gets the same defensive headers, JSON answers are `no-store`,
 * and problems follow RFC 9457 with the dashboard's stable codes.
 *
 * @module
 */
import { PROBLEMS, type QueueDashboardError, type QueueDashboardErrorCode } from '../errors.ts'

/**
 * Headers on every answer. The CSP here is the strictest one (nothing may load); the page
 * replaces it with its nonce-based policy.
 */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
})

/**
 * A response with the base headers (and `extra` on top).
 *
 * @example
 * respond(204, null)
 */
export function respond(
  status: number,
  body: string | null,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(body, { status, headers: { ...BASE_HEADERS, ...extra } })
}

/**
 * A JSON answer.
 *
 * @example
 * json(200, { jobs: [] })
 */
export function json(
  status: number,
  value: unknown,
  extra: Readonly<Record<string, string>> = {},
): Response {
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return respond(status, JSON.stringify(value), { 'content-type': type, ...extra })
}

/**
 * An RFC 9457 problem for a code (fixed title and hint; `detail` only from our own messages).
 *
 * @example
 * problem('queue_dashboard_not_found')
 */
export function problem(
  code: QueueDashboardErrorCode,
  detail?: string,
  extra: Readonly<Record<string, string>> = {},
): Response {
  const known = PROBLEMS[code]
  return json(
    known.status,
    {
      type: 'about:blank',
      title: known.title,
      status: known.status,
      code,
      ...(detail === undefined ? {} : { detail }),
      hint: known.hint,
    },
    extra,
  )
}

/**
 * The problem for a thrown {@link QueueDashboardError} (its own message and hint).
 *
 * @example
 * problemFrom(new QueueDashboardError('queue_dashboard_invalid_query', 'limit must be 1 to 100'))
 */
export function problemFrom(error: QueueDashboardError): Response {
  const known = PROBLEMS[error.code]
  return json(error.status, {
    type: 'about:blank',
    title: known.title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
  })
}

/**
 * The "nothing here" answer of the handler's `fetch` for adapters that have no fallback.
 * Mounted in an app, the provider doesn't use it: a hidden dashboard falls through to the app's
 * own 404, so it can't be told from a path that doesn't exist.
 *
 * @example
 * if (!allowed) return hidden()
 */
export function hidden(): Response {
  return respond(404, 'Not Found', { 'content-type': 'text/plain; charset=utf-8' })
}

/** The largest action body read, in bytes. */
export const MAX_BODY_BYTES = 4096

/**
 * Read a request body up to `max` bytes; `undefined` when it is larger (declared or streamed).
 *
 * @example
 * const text = await readBody(request, MAX_BODY_BYTES)
 */
export async function readBody(request: Request, max: number): Promise<string | undefined> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > max) return undefined
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}
