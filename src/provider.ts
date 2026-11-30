/**
 * `@strutvane/queue-dashboard/provider`: wires the dashboard into an app. The installer lists
 * {@link QueueDashboardServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map: container
 * tokens and hooks), never its internals:
 *
 * - **`QueueManagerToken`** (`@strutvane/framework/queue`): the recorder subscribes to the queue's
 *   observability events (`manager.listen`, RFC-0006 §12) in every process (web and
 *   `queue:work`); the handler reads `failed`, `retryFailed`, `findBatch`, `cancelBatch`.
 * - **`KeyringToken`**: the queue's signing keys (`deriveAll('queue')`) to verify envelopes, and a
 *   subkey for the dashboard's CSRF tokens.
 * - **`DatabaseConnectionToken`**: the queue tables and the dashboard's own tables.
 * - **`http.onRequest`** (handler `queueDashboard.serve`, after `auth.identity`): requests under
 *   the dashboard path are answered with the actor `@strutvane/auth` resolved; every other request,
 *   and every dashboard request from a caller who may not open it, passes through untouched (the
 *   app's own 404 answers it, so a hidden dashboard can't be told from a missing path). The
 *   framework's CSRF check runs before this hook.
 * - **`PermissionProviderToken`** (when bound) is handed to the gate, so {@link platformGate} can
 *   ask for `queueDashboard.view`, `queueDashboard.manage` and `queueDashboard.payloads`.
 * - **`LoggerToken`**: warnings, and every action as an audit record unless the app sets its own.
 *
 * **Access is closed by default:** bind a gate in your own provider (or open the dashboard on
 * loopback while `APP_ENV=local`):
 *
 * ```ts
 * import { platformGate, QueueDashboardGateToken } from '@strutvane/queue-dashboard/provider'
 * app.container.value(QueueDashboardGateToken, platformGate())
 * ```
 *
 * Failure scenarios:
 * - **An invalid `config/queue-dashboard.ts`:** the boot fails naming the setting.
 * - **No `APP_KEY`:** the framework already refuses to boot.
 * - **The dashboard tables are missing** (migration not run): the recorder warns at most once a
 *   minute and keeps its counters (bounded); the overview shows queue sizes without metrics.
 * - **A gate that throws:** the request falls through to the app's 404 (fail closed).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import {
  type Application,
  DatabaseConnectionToken,
  KeyringToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type Logger,
} from '@strutvane/framework/contracts'
import {
  ClockToken,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Token,
  token,
} from '@strutvane/framework/core'
import type { Connection } from '@strutvane/framework/database'
import { EnvelopeSigner, QueueManagerToken } from '@strutvane/framework/queue'
import type { DashboardGate } from './access.ts'
import { CSRF_PURPOSE } from './csrf.ts'
import { QueueSource } from './data/source.ts'
import { type AuditEvent, createDashboardHandler, type DashboardHandler } from './http/handler.ts'
import { MetricsRecorder } from './metrics/recorder.ts'
import { DatabaseMetricsStore, MemoryMetricsStore, type MetricsStore } from './metrics/store.ts'
import { createRedactor } from './redact.ts'
import type { ScheduleSource } from './schedule.ts'
import { CONFIG_KEY, type DashboardSettings, resolveSettings } from './settings.ts'
import { SCRIPT, STYLE } from './ui/assets.ts'

export {
  type DashboardGate,
  type PlatformGateOptions,
  platformGate,
  QUEUE_DASHBOARD_PERMISSION,
  QUEUE_DASHBOARD_RESOURCE,
  QUEUE_MANAGE_PERMISSION,
  QUEUE_PAYLOADS_PERMISSION,
  type QueueDashboardPermission,
} from './access.ts'
export type { AuditEvent } from './http/handler.ts'
export type { ScheduledTaskView, ScheduleSource } from './schedule.ts'

/**
 * The gate the app grants: bind it in your service provider to decide who may open the
 * dashboard (and who may act and see payloads).
 *
 * @example
 * app.container.value(QueueDashboardGateToken, platformGate())
 */
export const QueueDashboardGateToken: Token<DashboardGate> = token<DashboardGate>(
  'strutvane.queue-dashboard.gate',
)

/**
 * The optional schedule source behind the Schedule tab.
 *
 * @example
 * app.container.value(QueueDashboardScheduleToken, { tasks: () => [] })
 */
export const QueueDashboardScheduleToken: Token<ScheduleSource> = token<ScheduleSource>(
  'strutvane.queue-dashboard.schedule',
)

/**
 * Where actions are audited. Unbound: the framework logger (`warn` for forget, flush and cancel,
 * `info` for retry).
 *
 * @example
 * app.container.value(QueueDashboardAuditToken, (event) => auditLog.write(event))
 */
export const QueueDashboardAuditToken: Token<(event: AuditEvent) => void> = token<
  (event: AuditEvent) => void
>('strutvane.queue-dashboard.audit')

/**
 * The metrics recorder this process runs (bound at boot when metrics are on). Tests and scripts
 * call `flush()` on it to write buffered metrics now.
 *
 * @example
 * await app.make(QueueDashboardRecorderToken).flush()
 */
export const QueueDashboardRecorderToken: Token<MetricsRecorder> = token<MetricsRecorder>(
  'strutvane.queue-dashboard.recorder',
)

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const HOOK_NAME = 'queueDashboard.serve'

/** The asset version: a hash of the script and stylesheet, so browsers never mix versions. */
const ASSET_VERSION: string = createHash('sha256')
  .update(SCRIPT)
  .update(STYLE)
  .digest('hex')
  .slice(0, 12)

/**
 * The default audit hook: one log record per action through the framework logger (redacted like
 * every log record). Destructive actions are logged at `warn`.
 *
 * @example
 * const audit = auditToLogger(app.make(LoggerToken))
 */
export function auditToLogger(logger: Logger): (event: AuditEvent) => void {
  const log = logger.child({ module: 'queue-dashboard', audit: true })
  return (event) => {
    const fields = { ...event }
    if (event.action === 'retry') log.info('queue dashboard: failed job retried', fields)
    else if (event.action === 'forget') log.warn('queue dashboard: failed job forgotten', fields)
    else if (event.action === 'flush') log.warn('queue dashboard: failed jobs flushed', fields)
    else if (event.action === 'view_payload')
      log.info('queue dashboard: job payload viewed', fields)
    else log.warn('queue dashboard: batch cancelled', fields)
  }
}

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, QueueDashboardServiceProvider]
 */
export class QueueDashboardServiceProvider extends ServiceProvider {
  #settings: DashboardSettings | undefined
  #recorder: MetricsRecorder | undefined
  #unlisten: (() => void) | undefined
  #handler: DashboardHandler | undefined

  /** The handler this provider mounted (tests and adapters). */
  get handler(): DashboardHandler | undefined {
    return this.#handler
  }

  /** The recorder this provider started (tests; `flush()` writes now). */
  get recorder(): MetricsRecorder | undefined {
    return this.#recorder
  }

  override register(app: Application): void {
    const repository = app.configRepository
    // Checked here so a bad setting stops the boot before anything is served.
    this.#settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    if (!settings.enabled) return
    const container = app.container
    const logger = container.make(LoggerToken)
    const clock = container.make(ClockToken)
    const manager = container.make(QueueManagerToken)
    const keyring = container.make(KeyringToken)
    const connection = (): Connection | undefined =>
      container.has(DatabaseConnectionToken) ? container.make(DatabaseConnectionToken) : undefined
    // Under the sync connection jobs run in the process that dispatched them: metrics in memory
    // are complete there, and an app without a database never tries to write.
    const store: MetricsStore | undefined = !settings.metrics.enabled
      ? undefined
      : manager.defaultConnection === 'sync' || !container.has(DatabaseConnectionToken)
        ? new MemoryMetricsStore()
        : new DatabaseMetricsStore(() => container.make(DatabaseConnectionToken))
    if (store !== undefined) {
      const recorder = new MetricsRecorder({
        store,
        logger,
        now: () => clock.now(),
        flushMs: settings.metrics.flushSeconds * 1000,
        metricsRetentionMs: settings.metrics.retentionDays * 24 * 3_600_000,
        jobsRetentionMs: settings.metrics.recentHours * 3_600_000,
      })
      this.#unlisten = manager.listen(recorder.listener)
      recorder.start()
      this.#recorder = recorder
      container.value(QueueDashboardRecorderToken, recorder)
    }
    const source = new QueueSource({
      manager,
      connection,
      signer: new EnvelopeSigner(keyring.deriveAll('queue')),
      queueConfig: app.configRepository.has('queue')
        ? app.configRepository.get('queue')
        : undefined,
      now: () => clock.now(),
    })
    const handler = createDashboardHandler({
      settings,
      source: () => source,
      metrics: () => store,
      gate: () =>
        container.has(QueueDashboardGateToken)
          ? container.make(QueueDashboardGateToken)
          : undefined,
      csrfKeys: keyring.deriveAll(CSRF_PURPOSE),
      appEnv: app.environment,
      now: () => clock.now(),
      logger,
      redactor: createRedactor({ extraKeys: settings.redact }),
      onAudit: (event) => {
        const hook = container.has(QueueDashboardAuditToken)
          ? container.make(QueueDashboardAuditToken)
          : auditToLogger(logger)
        hook(event)
      },
      schedule: () =>
        container.has(QueueDashboardScheduleToken)
          ? container.make(QueueDashboardScheduleToken)
          : undefined,
      assetVersion: ASSET_VERSION,
      staleAfterMs: Math.max(60_000, settings.metrics.flushSeconds * 3000),
    })
    this.#handler = handler
    container.make(HooksToken).on(
      HTTP_HOOKS.request,
      async (payload, control) => {
        const p = payload as HttpRequestHookPayload
        if (!handler.matches(p.request)) return undefined
        // Resolved per request, so a PermissionProvider bound late (or rebound in tests) is used.
        const permissions = container.has(PermissionProviderToken)
          ? container.make(PermissionProviderToken)
          : undefined
        const response = await handler.serve(p.request, {
          actor: p.actor,
          ...(p.clientAddress === undefined ? {} : { ip: p.clientAddress }),
          ...(permissions === undefined ? {} : { permissions }),
        })
        // Hidden: don't answer and don't stop the chain, so the app's router gives its normal 404
        // (its own body, content type and CSP), the same as for any path that doesn't exist.
        if (response === undefined) return undefined
        control.stop()
        const answered: HttpRequestHookPayload = { ...p, response }
        return answered
      },
      { name: HOOK_NAME, after: ['auth.identity'] },
    )
  }

  override async shutdown(): Promise<void> {
    this.#unlisten?.()
    this.#unlisten = undefined
    await this.#recorder?.stop()
  }
}

export default QueueDashboardServiceProvider
