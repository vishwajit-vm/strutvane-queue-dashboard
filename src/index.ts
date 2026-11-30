/**
 * `@strutvane/queue-dashboard`: a queue dashboard for Strutvane apps, in the spirit of Laravel
 * Horizon. Most apps only need the provider (`@strutvane/queue-dashboard/provider`, listed by the
 * installer) and a gate; this entry exposes the building blocks for custom setups and tests:
 * the HTTP handler, the access rules, the metrics recorder and stores, and the redactor.
 *
 * ```ts
 * import { platformGate, QueueDashboardGateToken } from '@strutvane/queue-dashboard/provider'
 * app.container.value(QueueDashboardGateToken, platformGate())
 * ```
 *
 * @module
 */
export {
  type AccessDecision,
  type AccessPolicy,
  actorTenant,
  addressedToLoopback,
  buildAllowList,
  type DashboardAbility,
  type DashboardAuthContext,
  type DashboardGate,
  type DashboardPermissions,
  decideAccess,
  ipAllowed,
  isLoopbackAddress,
  isLoopbackHost,
  isPlatformActor,
  PERMISSION_SHAPE,
  type PlatformGateOptions,
  permissionName,
  platformGate,
  QUEUE_DASHBOARD_PERMISSION,
  QUEUE_DASHBOARD_RESOURCE,
  QUEUE_MANAGE_PERMISSION,
  QUEUE_PAYLOADS_PERMISSION,
  type QueueDashboardPermission,
  type ResourceActionPermission,
} from './access.ts'
export {
  CSRF_HEADER,
  CSRF_TTL_MS,
  crossOriginReason,
  csrfSubject,
  issueCsrfToken,
  verifyCsrfToken,
} from './csrf.ts'
export {
  buildOverview,
  type JobOverview,
  type Overview,
  type QueueOverview,
  type RuntimeStats,
  type WindowCounts,
} from './data/overview.ts'
export { presentDetail, presentFailed, presentQueued, type Visibility } from './data/present.ts'
export {
  type BatchDetail,
  type BatchRow,
  type ConnectionInfo,
  type Decoded,
  type FailedRow,
  MAX_SCAN,
  type Page,
  QUEUED_STATES,
  type QueuedRow,
  type QueuedState,
  type QueueSnapshot,
  QueueSource,
  type QueueSourceOptions,
  type Scope,
  visibleTo,
} from './data/source.ts'
export {
  isQueueDashboardError,
  PROBLEMS,
  QueueDashboardError,
  type QueueDashboardErrorCode,
} from './errors.ts'
export {
  type AuditEvent,
  createDashboardHandler,
  type DashboardHandler,
  type DashboardHandlerOptions,
  type DashboardRequestInfo,
  FLUSH_PHRASE,
} from './http/handler.ts'
export { decodeCursor, encodeCursor } from './http/query.ts'
export { BUCKET_BOUNDS_MS, bucketOf, percentile } from './metrics/histogram.ts'
export { MetricsRecorder, type RecorderOptions } from './metrics/recorder.ts'
export {
  DatabaseMetricsStore,
  type ListPosition,
  MemoryMetricsStore,
  type MetricsDelta,
  type MetricsStore,
  type MetricsTotals,
  type RecentJob,
  type RecentStatus,
  type SeriesPoint,
  type WorkerBeat,
} from './metrics/store.ts'
export { createDashboardTables, DASHBOARD_TABLES, type DashboardTables } from './metrics/tables.ts'
export { createRedactor, ELIDED, type RedactOptions, type Redactor } from './redact.ts'
export { type ScheduledTaskView, type ScheduleSource, sanitizeTasks } from './schedule.ts'
export {
  CONFIG_KEY,
  type DashboardSettings,
  DEFAULT_PATH,
  type QueueDashboardConfig,
  resolveSettings,
} from './settings.ts'
