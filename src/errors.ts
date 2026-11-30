/**
 * The dashboard's error codes and its error class.
 *
 * Every problem the dashboard answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code` and a hint that says how to fix it, so a client (or a person reading a log)
 * never has to parse an English message. Messages here are fixed strings: they never echo request
 * input or internal details (paths, SQL, stack traces).
 *
 * @module
 */

/**
 * The stable problem codes.
 *
 * @example
 * const code: QueueDashboardErrorCode = 'queue_dashboard_invalid_query'
 */
export type QueueDashboardErrorCode =
  | 'queue_dashboard_invalid_config'
  | 'queue_dashboard_invalid_query'
  | 'queue_dashboard_invalid_body'
  | 'queue_dashboard_confirmation_required'
  | 'queue_dashboard_csrf_mismatch'
  | 'queue_dashboard_forbidden'
  | 'queue_dashboard_tenant_scope'
  | 'queue_dashboard_not_found'
  | 'queue_dashboard_method_not_allowed'
  | 'queue_dashboard_payload_too_large'
  | 'queue_dashboard_unsupported_media_type'
  | 'queue_dashboard_action_failed'
  | 'queue_dashboard_unavailable'
  | 'queue_dashboard_internal_error'

/** The HTTP status, title and fix for each code. */
export const PROBLEMS: Readonly<
  Record<
    QueueDashboardErrorCode,
    { readonly status: number; readonly title: string; readonly hint: string }
  >
> = Object.freeze({
  queue_dashboard_invalid_config: {
    status: 500,
    title: 'The queue dashboard is misconfigured',
    hint: 'Fix the setting named in the message in config/queue-dashboard.ts.',
  },
  queue_dashboard_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters (connection, queue, job, status, cursor, limit, window) with valid values.',
  },
  queue_dashboard_invalid_body: {
    status: 400,
    title: 'Invalid request body',
    hint: 'Send a JSON object with the documented fields, for example {"id": "…", "confirm": "…"}.',
  },
  queue_dashboard_confirmation_required: {
    status: 422,
    title: 'Confirmation required',
    hint: 'Repeat the job id in "confirm" (or the phrase "flush failed jobs" to flush) to confirm the action.',
  },
  queue_dashboard_csrf_mismatch: {
    status: 403,
    title: 'The request did not come from the dashboard',
    hint: 'Reload the dashboard page: actions need its X-Queue-Dashboard-Csrf header and a same-origin request.',
  },
  queue_dashboard_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: 'Ask an administrator for the queueDashboard.manage permission to change queue state.',
  },
  queue_dashboard_tenant_scope: {
    status: 403,
    title: 'Not available inside a tenant',
    hint: 'This view covers every tenant; only platform operators can open it.',
  },
  queue_dashboard_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'The job or batch does not exist (any more), or is not visible to you.',
  },
  queue_dashboard_method_not_allowed: {
    status: 405,
    title: 'Method not allowed',
    hint: 'Read with GET; change state with POST.',
  },
  queue_dashboard_payload_too_large: {
    status: 413,
    title: 'Request body too large',
    hint: 'Action bodies are a few fields; send at most 4 KiB.',
  },
  queue_dashboard_unsupported_media_type: {
    status: 415,
    title: 'Unsupported media type',
    hint: 'Send actions as application/json.',
  },
  queue_dashboard_action_failed: {
    status: 409,
    title: 'The queue refused the action',
    hint: 'The detail names the queue error: a job whose signature no longer verifies (APP_KEY changed) or whose name is no longer registered cannot be retried; forget it instead.',
  },
  queue_dashboard_unavailable: {
    status: 503,
    title: 'Queue data is not available',
    hint: 'Run node strut queue:table and node strut migrate (the queue tables), and use a database queue connection.',
  },
  queue_dashboard_internal_error: {
    status: 500,
    title: 'The dashboard failed',
    hint: 'The app log has the details (queue-dashboard).',
  },
})

/**
 * An error the dashboard raises on purpose: a code, a fixed message and a hint.
 *
 * @example
 * throw new QueueDashboardError('queue_dashboard_invalid_query', 'limit must be 1 to 100')
 */
export class QueueDashboardError extends Error {
  /** The stable, lowercase code. */
  readonly code: QueueDashboardErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number

  constructor(code: QueueDashboardErrorCode, message?: string, hint?: string) {
    const known = PROBLEMS[code]
    super(message ?? known.title)
    this.name = 'QueueDashboardError'
    this.code = code
    this.hint = hint ?? known.hint
    this.status = known.status
  }
}

/**
 * Is `value` a {@link QueueDashboardError}?
 *
 * @example
 * if (isQueueDashboardError(error)) return problem(error)
 */
export function isQueueDashboardError(value: unknown): value is QueueDashboardError {
  return value instanceof QueueDashboardError
}
