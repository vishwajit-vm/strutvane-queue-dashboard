/**
 * The files `node strut install:queue-dashboard` writes into an app: `config/queue-dashboard.ts`
 * and the migration for the dashboard's own tables. The app owns both afterwards (the Laravel
 * way): the developer can read, keep and change them.
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy: the installer only writes it when it is missing.
 *
 * @module
 */
import { HISTOGRAM_COLUMNS } from '../metrics/tables.ts'

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/queue-dashboard.ts'

/** The migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_11_29_000000_create_queue_dashboard_tables.ts'

/** Where the installer writes the migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data read from `.env`, so it can be cached with
 * `node strut config:cache`. The gate is code and lives in a provider (see the README).
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// The queue dashboard (@strutvane/queue-dashboard). Every value has a safe default; delete what you
// don't change.
//
// The dashboard is at /_strutvane/queues and is CLOSED until your app grants access: bind a gate in
// a provider (app.container.value(QueueDashboardGateToken, platformGate())), or open it on your own
// machine with APP_ENV=local. Platform operators need queueDashboard.view to open it,
// queueDashboard.manage to retry/forget/flush, and queueDashboard.payloads to see job data
// (redacted). With @strutvane/auth, add 'queueDashboard' to wildcardExclude in config/auth.ts so a
// '*' role (admin) needs exact grants.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  /** Serve the dashboard. It still answers 404 to everyone the gate doesn't admit. */
  enabled: env.boolean('QUEUE_DASHBOARD_ENABLED', true),
  path: '/_strutvane/queues',
  /** Open on localhost, read-only, while APP_ENV=local and no gate is bound (never in production). */
  local: true,
  /** Allow retry, forget and flush in local mode. Off: a proxy or tunnel can look like localhost. */
  localManage: false,
  /** Show job payloads (redacted) in local mode. Off: a local database may hold copied real data. */
  localPayloads: false,
  /** Client IPs or CIDR ranges allowed to reach the dashboard, e.g. ['10.0.0.0/8']. Empty: any. */
  // ipAllowList: [],
  /** More payload keys to hide (personal data). Secrets (password, token, …) are always hidden. */
  redact: ['email', 'phone'],
  /** How often the page refreshes, in seconds. */
  pollSeconds: 5,
  metrics: {
    /** Record throughput, runtimes and failures from queue events (every web and worker process). */
    enabled: true,
    /** Days of per-minute metrics kept. */
    retentionDays: 7,
    /** Hours of recent job outcomes kept (the Completed tab). */
    recentHours: 24,
    /** Seconds between writes of buffered metrics. */
    flushSeconds: 5,
  },
}))
`

const histogram = HISTOGRAM_COLUMNS.map((column) => `      t.integer('${column}').default(0)`).join(
  '\n',
)

/**
 * The migration's source (the same tables as `createDashboardTables`, through the schema
 * builder, so `migrate`, rollbacks and drift checks treat them like any other table).
 *
 * @example
 * await fs.write(MIGRATION_PATH, MIGRATION_SOURCE)
 */
export const MIGRATION_SOURCE: string = `import { migration } from '@strutvane/framework/schema'

// The queue dashboard's tables (@strutvane/queue-dashboard): per-minute metrics with runtime
// histograms (h0-h15), recent job outcomes and worker heartbeats, from queue events. Ids, names,
// timings and error codes only: never job data. Times are epoch milliseconds. The dashboard prunes
// them itself (metrics.retentionDays and metrics.recentHours in config/queue-dashboard.ts).
// internal: true marks bookkeeping tables, never listed as app resources (no CRUD API or admin page),
// even if the app later adds a model for one of them. global: true makes them shared bookkeeping in a
// teams app (they hold no tenant data, and the dashboard writes them from every team's jobs); without
// it the ORM refuses every statement on them there.
export default migration({
  up(schema) {
    schema.create('queue_dashboard_metrics', (t) => {
      t.string('id', 64).primary()
      t.bigInteger('bucket_at')
      t.string('connection', 64)
      t.string('queue', 64)
      t.string('job', 128)
      t.integer('queued').default(0)
      t.integer('processed').default(0)
      t.integer('failed').default(0)
      t.integer('released').default(0)
      t.bigInteger('runtime_total').default(0)
      t.bigInteger('runtime_max').default(0)
${histogram}
      t.index(['bucket_at'])
    }, { internal: true, global: true })
    schema.create('queue_dashboard_jobs', (t) => {
      t.string('id', 64).primary()
      t.string('job_id', 64)
      t.string('connection', 64)
      t.string('queue', 64)
      t.string('job', 128)
      t.string('status', 16)
      t.integer('attempt').nullable()
      t.bigInteger('duration_ms').nullable()
      t.string('error_code', 128).nullable()
      t.bigInteger('recorded_at')
      t.index(['recorded_at'])
      t.index(['job_id'])
    }, { internal: true, global: true })
    schema.create('queue_dashboard_workers', (t) => {
      t.string('id', 64).primary()
      t.string('host', 255)
      t.integer('pid')
      t.string('connection', 64)
      t.string('queues', 255)
      t.string('status', 16)
      t.bigInteger('started_at')
      t.bigInteger('last_seen_at')
      t.bigInteger('processed').default(0)
      t.bigInteger('failed').default(0)
      t.string('last_error', 128).nullable()
      t.index(['last_seen_at'])
    }, { internal: true, global: true })
  },
  down(schema) {
    schema.dropIfExists('queue_dashboard_workers')
    schema.dropIfExists('queue_dashboard_jobs')
    schema.dropIfExists('queue_dashboard_metrics')
  },
})
`
