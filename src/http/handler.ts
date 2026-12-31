/**
 * The dashboard's HTTP surface: the page, its two assets and the JSON API, under one base path
 * (default `/_strutvane/queues`). Framework-free: it takes a `Request` and returns a `Response`,
 * so the provider can mount it on the `http.onRequest` hook and tests can call it directly.
 *
 * | Route | Method | Who |
 * |---|---|---|
 * | `/`, `/assets/app.js`, `/assets/app.css` | GET | anyone the gate admits |
 * | `/api/session` | GET | the page's bootstrap: abilities, scope, connections, CSRF token |
 * | `/api/jobs?connection&state&queue&job&cursor&limit` | GET | pending, delayed or reserved jobs (tenant: own only) |
 * | `/api/failed?connection&queue&job&cursor&limit` | GET | failed jobs (tenant: own only) |
 * | `/api/job?id` | GET | one job (tenant: own only, else 404) |
 * | `/api/overview?window`, `/api/completed`, `/api/batches`, `/api/batch?id`, `/api/workers`, `/api/schedule` | GET | platform callers only (they span tenants) |
 * | `/api/failed/retry`, `/api/failed/forget` `{ id, confirm: id }` | POST | `manage` ability (tenant: own jobs only) |
 * | `/api/failed/flush` `{ confirm: 'flush failed jobs' }` | POST | `manage` (tenant: removes only its own) |
 * | `/api/batches/cancel` `{ id, confirm: id }` | POST | `manage`, platform only |
 *
 * Every request first passes the access check (`access.ts`). For a caller who may not open the
 * dashboard, {@link DashboardHandler.serve} answers nothing (`undefined`), so the app answers the
 * request exactly as it answers any unknown path and the dashboard's existence isn't revealed;
 * {@link DashboardHandler.fetch} turns that into a plain 404 for adapters without a fallback. Every POST
 * then needs a same-origin request, the page's CSRF token (`csrf.ts`), JSON, a body of at most
 * 4 KiB and the typed confirmation, and is audited.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { Actor, Logger } from '@strutvane/framework/contracts'
import { runWithoutTenant } from '@strutvane/framework/database'
import {
  type AccessDecision,
  buildAllowList,
  type DashboardGate,
  type DashboardPermissions,
  decideAccess,
} from '../access.ts'
import {
  CSRF_HEADER,
  crossOriginReason,
  csrfSubject,
  issueCsrfToken,
  verifyCsrfToken,
} from '../csrf.ts'
import { buildOverview } from '../data/overview.ts'
import { presentDetail, presentFailed, presentQueued, type Visibility } from '../data/present.ts'
import { QUEUED_STATES, type QueueSource, visibleTo } from '../data/source.ts'
import { isQueueDashboardError, QueueDashboardError } from '../errors.ts'
import type { MetricsStore, RecentStatus } from '../metrics/store.ts'
import type { Redactor } from '../redact.ts'
import { type ScheduleSource, sanitizeTasks } from '../schedule.ts'
import type { DashboardSettings } from '../settings.ts'
import { SCRIPT, STYLE } from '../ui/assets.ts'
import { pageCsp, renderPage } from '../ui/page.ts'
import {
  type CursorCodec,
  cursorCodec,
  ID_PATTERN,
  JOB_PATTERN,
  NAME_PATTERN,
  QueryReader,
  WINDOWS,
} from './query.ts'
import { hidden, json, MAX_BODY_BYTES, problem, problemFrom, readBody, respond } from './respond.ts'

/** The phrase that confirms a flush. */
export const FLUSH_PHRASE = 'flush failed jobs'

/**
 * One audited action. `view_payload` records that a job's detail was sent with its payload (and
 * error text) visible: the target id only, never the data.
 *
 * @example
 * const event: AuditEvent = { action: 'retry', at, actorId: 'u1', actorType: 'user', tenantId: null, mode: 'gate', target: id, outcome: 'ok' }
 */
export interface AuditEvent {
  readonly action: 'retry' | 'forget' | 'flush' | 'cancel_batch' | 'view_payload'
  readonly at: number
  readonly actorId: string | null
  readonly actorType: string | null
  readonly tenantId: string | null
  readonly mode: 'gate' | 'local'
  /** The job or batch id. */
  readonly target?: string
  /** How many records a flush removed. */
  readonly count?: number
  readonly outcome: 'ok' | 'not_found' | 'refused'
  /** The queue's error code when it refused. */
  readonly errorCode?: string
}

/**
 * What the handler needs. Functions are resolved per request, so services bound late (or
 * rebound in tests) are used.
 */
export interface DashboardHandlerOptions {
  readonly settings: DashboardSettings
  readonly source: () => QueueSource
  readonly metrics: () => MetricsStore | undefined
  readonly gate: () => DashboardGate | undefined
  /** CSRF signing keys, current first. */
  readonly csrfKeys: readonly Uint8Array[]
  /** `APP_ENV`: local mode only under `local`. */
  readonly appEnv: string | undefined
  readonly now: () => number
  readonly logger: Logger
  readonly redactor: Redactor
  readonly onAudit?: (event: AuditEvent) => void
  readonly schedule?: () => ScheduleSource | undefined
  /** Part of the asset URLs, so a new version is never served from a stale cache. */
  readonly assetVersion?: string
  /** A worker that hasn't reported for this long is shown as `stale`. Default 60 s. */
  readonly staleAfterMs?: number
}

/**
 * Who is asking, as the provider resolves it per request.
 *
 * @example
 * const info: DashboardRequestInfo = { actor: payload.actor, ip: payload.clientAddress }
 */
export interface DashboardRequestInfo {
  readonly actor: Actor | null
  readonly ip?: string
  readonly permissions?: DashboardPermissions
}

/**
 * The handler.
 *
 * @example
 * if (handler.matches(request)) return handler.fetch(request, { actor })
 */
export interface DashboardHandler {
  readonly basePath: string
  /** Is this request for the dashboard (its base path or below)? */
  matches(request: Request): boolean
  /**
   * Answer a request, or `undefined` when the caller may not open the dashboard (or the request
   * isn't under its path): the caller then lets the app answer, so a hidden dashboard looks
   * exactly like a path that doesn't exist (same status, body and headers). Never throws.
   */
  serve(request: Request, info: DashboardRequestInfo): Promise<Response | undefined>
  /** {@link serve}, with a plain 404 instead of `undefined` (for adapters with no fallback). */
  fetch(request: Request, info: DashboardRequestInfo): Promise<Response>
}

type Allowed = Extract<AccessDecision, { kind: 'allow' }>

interface Context {
  readonly request: Request
  readonly url: URL
  readonly access: Allowed
  readonly view: Visibility
  /** Seals and opens this caller's cursors. */
  readonly cursors: CursorCodec
}

const READ = new Set(['GET', 'HEAD'])

/**
 * Create the handler (see the module docs).
 *
 * @example
 * const handler = createDashboardHandler({ settings, source, metrics, gate, csrfKeys, appEnv, now, logger, redactor })
 */
export function createDashboardHandler(options: DashboardHandlerOptions): DashboardHandler {
  const { settings, now, logger } = options
  const basePath = settings.path
  const allowList =
    settings.ipAllowList === undefined ? undefined : buildAllowList(settings.ipAllowList)
  const local = settings.local && (options.appEnv ?? '').trim().toLowerCase() === 'local'
  const staleAfterMs = options.staleAfterMs ?? 60_000
  const assetVersion = options.assetVersion ?? '0'
  const log = logger.child({ module: 'queue-dashboard' })
  const csrfKey = options.csrfKeys[0]
  if (csrfKey === undefined)
    throw new QueueDashboardError(
      'queue_dashboard_invalid_config',
      'The queue dashboard needs a signing key for its CSRF tokens.',
      'Set APP_KEY (node strut key:generate).',
    )

  const matches = (request: Request): boolean => {
    let path: string
    try {
      path = new URL(request.url).pathname
    } catch {
      return false
    }
    return path === basePath || path.startsWith(`${basePath}/`)
  }

  const audit = (
    context: Context,
    event: Omit<AuditEvent, 'at' | 'actorId' | 'actorType' | 'tenantId' | 'mode'>,
  ): void => {
    const actor = context.access.actor
    const full: AuditEvent = {
      at: now(),
      actorId: actor?.id ?? null,
      actorType: actor?.type ?? null,
      tenantId: context.access.tenant ?? null,
      mode: context.access.mode,
      ...event,
    }
    try {
      options.onAudit?.(full)
    } catch {
      // An audit hook must not break the action that already happened.
    }
  }

  const platformOnly = (context: Context): void => {
    if (context.access.tenant !== undefined)
      throw new QueueDashboardError('queue_dashboard_tenant_scope')
  }

  const page = (context: Context): Response => {
    const nonce = randomBytes(18).toString('base64')
    const csrf = issueCsrfToken(csrfKey, csrfSubject(context.access.actor), now())
    return respond(
      200,
      renderPage({ nonce, basePath, csrf, pollSeconds: settings.pollSeconds, assetVersion }),
      { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(nonce) },
    )
  }

  const asset = (type: string, content: string): Response =>
    respond(200, content, { 'content-type': type, 'cache-control': 'private, max-age=86400' })

  const session = (context: Context): Response => {
    const source = options.source()
    return json(200, {
      mode: context.access.mode,
      tenant: context.access.tenant !== undefined,
      abilities: { manage: context.access.manage, payloads: context.access.payloads },
      pollSeconds: settings.pollSeconds,
      csrf: issueCsrfToken(csrfKey, csrfSubject(context.access.actor), now()),
      defaultConnection: source.manager.defaultConnection,
      // A tenant caller only needs the connections whose jobs it can list, by name: drivers and
      // queues describe the whole deployment.
      connections:
        context.access.tenant === undefined
          ? source.connections().map((c) => ({
              name: c.name,
              driver: c.driver,
              defaultQueue: c.defaultQueue,
              listable: c.table !== undefined,
            }))
          : source
              .connections()
              .filter((c) => c.table !== undefined)
              .map((c) => ({ name: c.name, listable: true })),
    })
  }

  const overview = async (context: Context): Promise<Response> => {
    platformOnly(context)
    const query = new QueryReader(context.url.searchParams, ['window', 'connection'])
    const window = query.oneOf('window', Object.keys(WINDOWS)) ?? '1h'
    const connection = query.string('connection', NAME_PATTERN)
    const at = now()
    const since = at - (WINDOWS[window] ?? 3_600_000)
    const store = options.metrics()
    let metricsOk = store !== undefined
    let totals: Awaited<ReturnType<MetricsStore['totals']>> = []
    let series: Awaited<ReturnType<MetricsStore['series']>> = []
    if (store !== undefined) {
      try {
        const filter = { since, ...(connection === undefined ? {} : { connection }) }
        ;[totals, series] = await Promise.all([store.totals(filter), store.series(filter)])
      } catch (error) {
        metricsOk = false
        log.warn('queue dashboard: metrics could not be read (run node strut migrate)', {
          error: error instanceof Error ? error.name : 'Error',
        })
      }
    }
    const extra = new Map<string, Set<string>>()
    for (const row of totals) {
      const set = extra.get(row.connection) ?? new Set<string>()
      set.add(row.queue)
      extra.set(row.connection, set)
    }
    const source = options.source()
    let snapshot: Awaited<ReturnType<QueueSource['snapshot']>> = []
    let snapshotOk = true
    try {
      snapshot = (await source.snapshot(extra)).filter(
        (s) => connection === undefined || s.connection === connection,
      )
    } catch (error) {
      snapshotOk = false
      log.warn('queue dashboard: queue sizes could not be read (run node strut queue:table)', {
        error: error instanceof Error ? error.name : 'Error',
      })
    }
    let active = 0
    if (store !== undefined && metricsOk) {
      try {
        active = (await store.workers(at - staleAfterMs)).filter(
          (w) => w.status !== 'stopped',
        ).length
      } catch {
        // Counted as no workers; the metrics warning above already went out.
      }
    }
    return json(200, {
      window,
      metrics: metricsOk,
      queueSizes: snapshotOk,
      workers: { active },
      ...buildOverview({ since, now: at, snapshot, totals, series }),
    })
  }

  const jobs = async (context: Context): Promise<Response> => {
    const query = new QueryReader(context.url.searchParams, [
      'connection',
      'state',
      'queue',
      'job',
      'cursor',
      'limit',
    ])
    const source = options.source()
    const connection =
      query.string('connection', NAME_PATTERN) ??
      source
        .connections()
        .find((c) => c.name === source.manager.defaultConnection && c.table !== undefined)?.name ??
      source.connections().find((c) => c.table !== undefined)?.name
    if (connection === undefined) {
      // A tenant caller learns nothing about how the deployment's connections are set up.
      if (context.access.tenant !== undefined)
        throw new QueueDashboardError('queue_dashboard_not_found')
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        'No queue connection keeps its jobs in the database, so jobs cannot be listed.',
      )
    }
    const queue = query.string('queue', NAME_PATTERN)
    const job = query.string('job', JOB_PATTERN)
    const after = query.cursor(context.cursors.open)
    const page = await source.listJobs(
      {
        connection,
        state: query.oneOf('state', QUEUED_STATES) ?? 'pending',
        ...(queue === undefined ? {} : { queue }),
        ...(job === undefined ? {} : { job }),
        ...(after === undefined ? {} : { after }),
        limit: query.limit(),
      },
      context.access.tenant,
    )
    return json(200, {
      connection,
      items: page.items.map((row) => presentQueued(row, context.view)),
      next: page.next === undefined ? null : context.cursors.seal(page.next),
      ...scannedFor(context, page.scanned),
    })
  }

  const failed = async (context: Context): Promise<Response> => {
    const query = new QueryReader(context.url.searchParams, [
      'connection',
      'queue',
      'job',
      'cursor',
      'limit',
    ])
    const connection = query.string('connection', NAME_PATTERN)
    const queue = query.string('queue', NAME_PATTERN)
    const job = query.string('job', JOB_PATTERN)
    const after = query.cursor(context.cursors.open)
    const page = await options.source().listFailed(
      {
        ...(connection === undefined ? {} : { connection }),
        ...(queue === undefined ? {} : { queue }),
        ...(job === undefined ? {} : { job }),
        ...(after === undefined ? {} : { after }),
        limit: query.limit(),
      },
      context.access.tenant,
    )
    return json(200, {
      items: page.items.map((row) => presentFailed(row, context.view)),
      next: page.next === undefined ? null : context.cursors.seal(page.next),
      ...scannedFor(context, page.scanned),
    })
  }

  const completed = async (context: Context): Promise<Response> => {
    platformOnly(context)
    const query = new QueryReader(context.url.searchParams, [
      'status',
      'connection',
      'queue',
      'job',
      'cursor',
      'limit',
    ])
    const store = options.metrics()
    if (store === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        'Metrics are switched off (metrics.enabled).',
      )
    const status = query.oneOf<RecentStatus>('status', [
      'processed',
      'failed',
      'released',
      'skipped',
    ])
    const connection = query.string('connection', NAME_PATTERN)
    const queue = query.string('queue', NAME_PATTERN)
    const job = query.string('job', JOB_PATTERN)
    const after = query.cursor(context.cursors.open)
    const limit = query.limit()
    const items = await store.recent({
      ...(status === undefined ? {} : { status }),
      ...(connection === undefined ? {} : { connection }),
      ...(queue === undefined ? {} : { queue }),
      ...(job === undefined ? {} : { job }),
      ...(after === undefined ? {} : { after }),
      limit: limit + 1,
    })
    const shown = items.slice(0, limit)
    const last = shown.at(-1)
    return json(200, {
      items: shown,
      next:
        items.length > limit && last !== undefined
          ? context.cursors.seal({ t: last.recordedAt, id: last.id })
          : null,
      ...scannedFor(context, items.length),
    })
  }

  const job = async (context: Context): Promise<Response> => {
    const query = new QueryReader(context.url.searchParams, ['id'])
    const id = query.string('id', ID_PATTERN)
    if (id === undefined)
      throw new QueueDashboardError('queue_dashboard_invalid_query', 'id is required')
    const source = options.source()
    const row = await source.findJob(id)
    const scope = context.access.tenant
    if (row !== undefined && !visibleTo(row.decoded, scope))
      throw new QueueDashboardError('queue_dashboard_not_found')
    // A tenant may see the history of its own job only; a finished job can't be checked any more.
    if (row === undefined && scope !== undefined)
      throw new QueueDashboardError('queue_dashboard_not_found')
    let history: Awaited<ReturnType<MetricsStore['history']>> = []
    const store = options.metrics()
    if (store !== undefined) {
      try {
        history = await store.history(id)
      } catch {
        history = []
      }
    }
    if (row === undefined && history.length === 0)
      throw new QueueDashboardError('queue_dashboard_not_found')
    const detail = row === undefined ? null : presentDetail(row, context.view)
    // Reading personal data is an access worth a trace (who looked at which job), like an action.
    if (row !== undefined && context.view.payloads)
      audit(context, { action: 'view_payload', target: row.id, outcome: 'ok' })
    return json(200, { job: detail, history })
  }

  const batches = async (context: Context): Promise<Response> => {
    platformOnly(context)
    const query = new QueryReader(context.url.searchParams, ['cursor', 'limit'])
    const after = query.cursor(context.cursors.open)
    const page = await options
      .source()
      .listBatches({ ...(after === undefined ? {} : { after }), limit: query.limit() })
    return json(200, {
      items: page.items,
      next: page.next === undefined ? null : context.cursors.seal(page.next),
      ...scannedFor(context, page.scanned),
    })
  }

  const batch = async (context: Context): Promise<Response> => {
    platformOnly(context)
    const query = new QueryReader(context.url.searchParams, ['id'])
    const id = query.string('id', ID_PATTERN)
    if (id === undefined)
      throw new QueueDashboardError('queue_dashboard_invalid_query', 'id is required')
    const found = await options.source().findBatch(id)
    if (found === undefined) throw new QueueDashboardError('queue_dashboard_not_found')
    return json(200, { batch: found })
  }

  const workers = async (context: Context): Promise<Response> => {
    platformOnly(context)
    new QueryReader(context.url.searchParams, [])
    const store = options.metrics()
    if (store === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        'Metrics are switched off (metrics.enabled).',
      )
    const at = now()
    const beats = await store.workers(at - 24 * 3_600_000)
    return json(200, {
      workers: beats.map((beat) => ({
        ...beat,
        status:
          beat.status !== 'stopped' && beat.lastSeenAt < at - staleAfterMs ? 'stale' : beat.status,
      })),
    })
  }

  const schedule = async (context: Context): Promise<Response> => {
    platformOnly(context)
    new QueryReader(context.url.searchParams, [])
    const source = options.schedule?.()
    if (source === undefined) return json(200, { available: false, tasks: [] })
    const tasks = await source.tasks(now())
    return json(200, {
      available: true,
      tasks: sanitizeTasks(Array.isArray(tasks) ? tasks : [], options.redactor),
    })
  }

  /** The checks every POST passes before its own: origin, CSRF, ability, JSON, size. */
  const readAction = async (
    context: Context,
    action: AuditEvent['action'],
  ): Promise<Readonly<Record<string, unknown>>> => {
    const refused = crossOriginReason(context.request)
    const token = context.request.headers.get(CSRF_HEADER)
    if (
      refused !== undefined ||
      !verifyCsrfToken(options.csrfKeys, csrfSubject(context.access.actor), token, now())
    ) {
      // Refusals are audited too: repeated probing must leave a trace.
      audit(context, { action, outcome: 'refused', errorCode: 'queue_dashboard_csrf_mismatch' })
      throw new QueueDashboardError('queue_dashboard_csrf_mismatch')
    }
    if (!context.access.manage) {
      audit(context, { action, outcome: 'refused', errorCode: 'queue_dashboard_forbidden' })
      throw new QueueDashboardError('queue_dashboard_forbidden')
    }
    const type = (context.request.headers.get('content-type') ?? '').toLowerCase()
    if (!type.startsWith('application/json'))
      throw new QueueDashboardError('queue_dashboard_unsupported_media_type')
    const text = await readBody(context.request, MAX_BODY_BYTES)
    if (text === undefined) throw new QueueDashboardError('queue_dashboard_payload_too_large')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new QueueDashboardError('queue_dashboard_invalid_body', 'the body is not valid JSON')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new QueueDashboardError(
        'queue_dashboard_invalid_body',
        'the body must be a JSON object',
      )
    return parsed as Readonly<Record<string, unknown>>
  }

  const confirmedId = (body: Readonly<Record<string, unknown>>): string => {
    const id = body['id']
    if (typeof id !== 'string' || !ID_PATTERN.test(id))
      throw new QueueDashboardError('queue_dashboard_invalid_body', 'id must be a job or batch id')
    if (body['confirm'] !== id)
      throw new QueueDashboardError('queue_dashboard_confirmation_required')
    return id
  }

  /** The failed job `id`, if it exists and the caller's scope may see it. */
  const visibleFailed = async (context: Context, id: string): Promise<boolean> => {
    const source = options.source()
    const record = await source.manager.failed.find(id)
    if (record === undefined) return false
    return visibleTo(source.decode(record.payload), context.access.tenant)
  }

  const retry = async (context: Context): Promise<Response> => {
    const id = confirmedId(await readAction(context, 'retry'))
    if (!(await visibleFailed(context, id))) {
      audit(context, { action: 'retry', target: id, outcome: 'not_found' })
      throw new QueueDashboardError('queue_dashboard_not_found')
    }
    try {
      const done = await options.source().manager.retryFailed(id)
      if (!done) {
        audit(context, { action: 'retry', target: id, outcome: 'not_found' })
        throw new QueueDashboardError('queue_dashboard_not_found')
      }
    } catch (error) {
      if (isQueueDashboardError(error)) throw error
      const code = errorCode(error)
      audit(context, {
        action: 'retry',
        target: id,
        outcome: 'refused',
        ...(code === undefined ? {} : { errorCode: code }),
      })
      throw new QueueDashboardError(
        'queue_dashboard_action_failed',
        `The queue refused to retry the job${code === undefined ? '' : ` (${code})`}.`,
      )
    }
    audit(context, { action: 'retry', target: id, outcome: 'ok' })
    return json(200, { retried: id })
  }

  const forget = async (context: Context): Promise<Response> => {
    const id = confirmedId(await readAction(context, 'forget'))
    if (
      !(await visibleFailed(context, id)) ||
      !(await options.source().manager.failed.forget(id))
    ) {
      audit(context, { action: 'forget', target: id, outcome: 'not_found' })
      throw new QueueDashboardError('queue_dashboard_not_found')
    }
    audit(context, { action: 'forget', target: id, outcome: 'ok' })
    return json(200, { forgotten: id })
  }

  const flush = async (context: Context): Promise<Response> => {
    const body = await readAction(context, 'flush')
    if (body['confirm'] !== FLUSH_PHRASE)
      throw new QueueDashboardError(
        'queue_dashboard_confirmation_required',
        `Send {"confirm": "${FLUSH_PHRASE}"} to flush failed jobs.`,
      )
    const result = await options.source().flushFailed(context.access.tenant)
    audit(context, { action: 'flush', count: result.removed, outcome: 'ok' })
    return json(200, result)
  }

  const cancelBatch = async (context: Context): Promise<Response> => {
    const id = confirmedId(await readAction(context, 'cancel_batch'))
    platformOnly(context)
    let cancelled = false
    try {
      cancelled = await options.source().manager.cancelBatch(id)
    } catch (error) {
      const code = errorCode(error)
      audit(context, {
        action: 'cancel_batch',
        target: id,
        outcome: 'refused',
        ...(code === undefined ? {} : { errorCode: code }),
      })
      throw new QueueDashboardError('queue_dashboard_unavailable', 'This app has no batch store.')
    }
    audit(context, { action: 'cancel_batch', target: id, outcome: cancelled ? 'ok' : 'not_found' })
    if (!cancelled) throw new QueueDashboardError('queue_dashboard_not_found')
    return json(200, { cancelled: id })
  }

  const routes: Readonly<
    Record<
      string,
      {
        readonly method: 'GET' | 'POST'
        readonly run: (context: Context) => Response | Promise<Response>
      }
    >
  > = {
    '': { method: 'GET', run: page },
    '/': { method: 'GET', run: page },
    '/assets/app.js': { method: 'GET', run: () => asset('text/javascript; charset=utf-8', SCRIPT) },
    '/assets/app.css': { method: 'GET', run: () => asset('text/css; charset=utf-8', STYLE) },
    '/api/session': { method: 'GET', run: session },
    '/api/overview': { method: 'GET', run: overview },
    '/api/jobs': { method: 'GET', run: jobs },
    '/api/completed': { method: 'GET', run: completed },
    '/api/failed': { method: 'GET', run: failed },
    '/api/job': { method: 'GET', run: job },
    '/api/batches': { method: 'GET', run: batches },
    '/api/batch': { method: 'GET', run: batch },
    '/api/workers': { method: 'GET', run: workers },
    '/api/schedule': { method: 'GET', run: schedule },
    '/api/failed/retry': { method: 'POST', run: retry },
    '/api/failed/forget': { method: 'POST', run: forget },
    '/api/failed/flush': { method: 'POST', run: flush },
    '/api/batches/cancel': { method: 'POST', run: cancelBatch },
  }

  const serve = async (
    request: Request,
    info: DashboardRequestInfo,
  ): Promise<Response | undefined> => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return undefined
    }
    if (!matches(request)) return undefined
    const access = await decideAccess(
      {
        gate: options.gate(),
        local,
        localPayloads: settings.localPayloads,
        localManage: settings.localManage,
        allowList,
      },
      request,
      {
        actor: info.actor,
        ...(info.ip === undefined ? {} : { ip: info.ip }),
        ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
      },
    )
    if (access.kind !== 'allow') return undefined
    const route = routes[url.pathname.slice(basePath.length)]
    if (route === undefined) return problem('queue_dashboard_not_found')
    const method = request.method.toUpperCase()
    const allowed = route.method === 'GET' ? READ.has(method) : method === 'POST'
    if (!allowed)
      return problem('queue_dashboard_method_not_allowed', undefined, {
        allow: route.method === 'GET' ? 'GET, HEAD' : 'POST',
      })
    const context: Context = {
      request,
      url,
      access,
      view: {
        payloads: access.payloads,
        platform: access.tenant === undefined,
        redactor: options.redactor,
      },
      cursors: cursorCodec(csrfKey, csrfSubject(access.actor)),
    }
    try {
      // A platform caller reads every tenant's queue bookkeeping on purpose (tenant callers stay
      // confined by the handler). In a teams app the ORM refuses hand-written SQL on the queue's
      // tables when no tenant is active, unless the work says it has none on purpose: the
      // framework's queue tables are not marked global before framework 0.6.x (framework#119).
      // The scope is reported to the app's onUnsafeTenancy audit hook (queue-dashboard#10).
      return await (access.tenant === undefined
        ? runWithoutTenant(PLATFORM_SCOPE, () => route.run(context))
        : route.run(context))
    } catch (error) {
      if (isQueueDashboardError(error)) return problemFrom(error)
      log.error('queue dashboard: a request failed', {
        route: url.pathname.slice(basePath.length),
        error: error instanceof Error ? error.name : 'Error',
        code: errorCode(error),
      })
      return problem('queue_dashboard_internal_error')
    }
  }

  const fetch = async (request: Request, info: DashboardRequestInfo): Promise<Response> =>
    (await serve(request, info)) ?? hidden()

  return { basePath, matches, serve, fetch }
}

/** Why a platform caller's request runs without a tenant (the audit log's reason). */
const PLATFORM_SCOPE = "queue dashboard: a platform operator reads every tenant's queue bookkeeping"

/**
 * `scanned` (rows read to fill a page) for platform callers only: for a tenant caller it would
 * count other tenants' rows.
 */
function scannedFor(
  context: { readonly access: { readonly tenant: string | undefined } },
  scanned: number,
): { scanned?: number } {
  return context.access.tenant === undefined ? { scanned } : {}
}

/** A thrown value's string `code`, if any (never its message: it may quote data). */
function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code.slice(0, 128) : undefined
}
