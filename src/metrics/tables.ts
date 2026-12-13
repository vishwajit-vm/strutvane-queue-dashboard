/**
 * The dashboard's own tables:
 *
 * - `queue_dashboard_metrics`: counts and runtime histograms per minute, connection, queue and
 *   job (one row each), from queue events. Primary key: a hash of those four, so every engine can
 *   add to a row with one upsert (and hosts that require a primary key on every table are happy).
 * - `queue_dashboard_jobs`: recent job outcomes (processed, failed, released, skipped), what the
 *   "completed" and "recent" lists show. Ids, names, timings and error codes only: never job data.
 * - `queue_dashboard_workers`: one row per worker process, its heartbeat and counters.
 *
 * Apps create them with the migration the installer writes; tests and scripts without
 * migrations call {@link createDashboardTables}, which runs the same DDL directly. Times are epoch
 * milliseconds in `BIGINT` columns, like the queue's own tables.
 *
 * @module
 */
import { type Connection, type SqlFragment, sql } from '@strutvane/framework/database'
import { BUCKET_COUNT } from './histogram.ts'

/**
 * The table names.
 *
 * @example
 * DASHBOARD_TABLES.metrics // 'queue_dashboard_metrics'
 */
export interface DashboardTables {
  readonly metrics: string
  readonly jobs: string
  readonly workers: string
}

/** The table names. */
export const DASHBOARD_TABLES: DashboardTables = Object.freeze({
  metrics: 'queue_dashboard_metrics',
  jobs: 'queue_dashboard_jobs',
  workers: 'queue_dashboard_workers',
})

/** The histogram columns, `h0` to `h15`. */
export const HISTOGRAM_COLUMNS: readonly string[] = Object.freeze(
  Array.from({ length: BUCKET_COUNT }, (_unused, index) => `h${index}`),
)

/** Is the connection MySQL or MariaDB (no `IF NOT EXISTS` on indexes, backtick quoting)? */
export function onMysql(connection: Connection): boolean {
  const dialect = connection.grammar.dialect
  return dialect === 'mysql' || dialect === 'mariadb'
}

/**
 * Create the dashboard tables if they don't exist (tests, scripts). Apps use the migration.
 *
 * @example
 * await createDashboardTables(connection)
 */
export async function createDashboardTables(connection: Connection): Promise<void> {
  const big = connection.grammar.dialect === 'sqlite' ? sql`INTEGER` : sql`BIGINT`
  const histogram = sql.join(
    HISTOGRAM_COLUMNS.map((column) => sql`${sql.id(column)} INTEGER NOT NULL DEFAULT 0`),
    ', ',
  )
  const t = DASHBOARD_TABLES
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(t.metrics)} (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    bucket_at ${big} NOT NULL,
    connection VARCHAR(64) NOT NULL,
    queue VARCHAR(64) NOT NULL,
    job VARCHAR(128) NOT NULL,
    queued INTEGER NOT NULL DEFAULT 0,
    processed INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    released INTEGER NOT NULL DEFAULT 0,
    runtime_total ${big} NOT NULL DEFAULT 0,
    runtime_max ${big} NOT NULL DEFAULT 0,
    ${histogram}
  )`)
  await createIndex(connection, t.metrics, `${t.metrics}_bucket_at_index`, sql`bucket_at`)
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(t.jobs)} (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    job_id VARCHAR(64) NOT NULL,
    connection VARCHAR(64) NOT NULL,
    queue VARCHAR(64) NOT NULL,
    job VARCHAR(128) NOT NULL,
    status VARCHAR(16) NOT NULL,
    attempt INTEGER NULL,
    duration_ms ${big} NULL,
    error_code VARCHAR(128) NULL,
    recorded_at ${big} NOT NULL
  )`)
  await createIndex(connection, t.jobs, `${t.jobs}_recorded_at_index`, sql`recorded_at`)
  await createIndex(connection, t.jobs, `${t.jobs}_job_id_index`, sql`job_id`)
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(t.workers)} (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    host VARCHAR(255) NOT NULL,
    pid INTEGER NOT NULL,
    connection VARCHAR(64) NOT NULL,
    queues VARCHAR(255) NOT NULL,
    status VARCHAR(16) NOT NULL,
    started_at ${big} NOT NULL,
    last_seen_at ${big} NOT NULL,
    processed ${big} NOT NULL DEFAULT 0,
    failed ${big} NOT NULL DEFAULT 0,
    last_error VARCHAR(128) NULL
  )`)
  await createIndex(connection, t.workers, `${t.workers}_last_seen_at_index`, sql`last_seen_at`)
}

/** `CREATE INDEX IF NOT EXISTS`, which MySQL and MariaDB lack. */
async function createIndex(
  connection: Connection,
  table: string,
  name: string,
  columns: SqlFragment,
): Promise<void> {
  if (onMysql(connection)) {
    const existing = await connection.run(
      sql`SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${table} AND index_name = ${name}`,
    )
    if (Number(existing.rows[0]?.['n'] ?? 0) > 0) return
    await connection.run(sql`CREATE INDEX ${sql.id(name)} ON ${sql.id(table)} (${columns})`)
    return
  }
  await connection.run(
    sql`CREATE INDEX IF NOT EXISTS ${sql.id(name)} ON ${sql.id(table)} (${columns})`,
  )
}
