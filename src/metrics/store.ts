/**
 * Where the recorder keeps what it learned from queue events, and how the dashboard reads it
 * back: a database store (the three `queue_dashboard_*` tables) for real apps, and a memory store
 * for apps without a database and for tests.
 *
 * Both stores implement {@link MetricsStore}, so the recorder and the HTTP handler never know
 * which one they talk to.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { type Connection, type SqlFragment, sql } from '@strutvane/framework/database'
import { addHistogram, BUCKET_COUNT, emptyHistogram } from './histogram.ts'
import { DASHBOARD_TABLES, HISTOGRAM_COLUMNS, onMysql } from './tables.ts'

/**
 * Counts to add to one minute of one job on one queue.
 *
 * @example
 * const delta: MetricsDelta = { bucketAt, connection: 'database', queue: 'default', job: 'send-mail', queued: 1, processed: 0, failed: 0, released: 0, runtimeTotal: 0, runtimeMax: 0, histogram: emptyHistogram() }
 */
export interface MetricsDelta {
  /** The minute (epoch ms, floored). */
  readonly bucketAt: number
  readonly connection: string
  readonly queue: string
  readonly job: string
  readonly queued: number
  readonly processed: number
  readonly failed: number
  readonly released: number
  /** Sum of processed jobs' runtimes, ms. */
  readonly runtimeTotal: number
  /** Longest processed job's runtime, ms. */
  readonly runtimeMax: number
  /** Processed jobs per runtime bucket (`BUCKET_BOUNDS_MS`). */
  readonly histogram: readonly number[]
}

/** What happened to a job, as the recent-jobs list records it. */
export type RecentStatus = 'processed' | 'failed' | 'released' | 'skipped'

/**
 * One recent job outcome (ids, names, timings, codes: never job data).
 *
 * @example
 * const recent: RecentJob = { id, jobId, connection: 'database', queue: 'default', job: 'send-mail', status: 'processed', recordedAt }
 */
export interface RecentJob {
  /** This record's id. */
  readonly id: string
  readonly jobId: string
  readonly connection: string
  readonly queue: string
  readonly job: string
  readonly status: RecentStatus
  readonly attempt?: number
  readonly durationMs?: number
  readonly errorCode?: string
  readonly recordedAt: number
}

/**
 * One worker process's heartbeat.
 *
 * @example
 * const beat: WorkerBeat = { id, host: 'web-1', pid: 4242, connection: 'database', queues: 'default', status: 'running', startedAt, lastSeenAt, processed: 10, failed: 1 }
 */
export interface WorkerBeat {
  readonly id: string
  readonly host: string
  readonly pid: number
  readonly connection: string
  readonly queues: string
  readonly status: 'running' | 'idle' | 'stopped'
  readonly startedAt: number
  readonly lastSeenAt: number
  readonly processed: number
  readonly failed: number
  readonly lastError?: string
}

/**
 * Totals for one connection, queue and job over a window.
 *
 * @example
 * const row: MetricsTotals = { connection, queue, job, queued: 3, processed: 2, failed: 1, released: 0, runtimeTotal: 40, runtimeMax: 30, histogram }
 */
export interface MetricsTotals {
  readonly connection: string
  readonly queue: string
  readonly job: string
  readonly queued: number
  readonly processed: number
  readonly failed: number
  readonly released: number
  readonly runtimeTotal: number
  readonly runtimeMax: number
  readonly histogram: readonly number[]
}

/**
 * Totals of one minute (all jobs that match the filter).
 *
 * @example
 * const point: SeriesPoint = { bucketAt, queued: 3, processed: 2, failed: 1 }
 */
export interface SeriesPoint {
  readonly bucketAt: number
  readonly queued: number
  readonly processed: number
  readonly failed: number
}

/** A position in a newest-first list: the time and id of the last item seen. */
export interface ListPosition {
  readonly t: number
  readonly id: string
}

/** A filter for metrics queries. */
export interface MetricsFilter {
  /** Window start (inclusive), epoch ms. */
  readonly since: number
  readonly connection?: string
  readonly queue?: string
}

/** A filter for the recent-jobs list. */
export interface RecentFilter {
  readonly status?: RecentStatus
  readonly connection?: string
  readonly queue?: string
  readonly job?: string
  /** Continue after this position (newest first). */
  readonly after?: ListPosition
  readonly limit: number
}

/** What a prune removes: everything older than each time (epoch ms). */
export interface PruneBefore {
  readonly metrics: number
  readonly jobs: number
  readonly workers: number
}

/**
 * The recorder's store.
 *
 * @example
 * await store.write({ metrics: [delta], jobs: [], workers: [] })
 */
export interface MetricsStore {
  /** Add metrics deltas, insert recent jobs and replace worker heartbeats, all at once. */
  write(batch: {
    readonly metrics: readonly MetricsDelta[]
    readonly jobs: readonly RecentJob[]
    readonly workers: readonly WorkerBeat[]
  }): Promise<void>
  /** Totals per connection, queue and job since `filter.since`. */
  totals(filter: MetricsFilter): Promise<readonly MetricsTotals[]>
  /** Totals per minute since `filter.since`, oldest first. */
  series(filter: MetricsFilter): Promise<readonly SeriesPoint[]>
  /** Recent job outcomes, newest first. */
  recent(filter: RecentFilter): Promise<readonly RecentJob[]>
  /** Every recorded outcome of one job id, newest first (at most 50). */
  history(jobId: string): Promise<readonly RecentJob[]>
  /** Worker heartbeats seen since `since`, newest first. */
  workers(since: number): Promise<readonly WorkerBeat[]>
  /** Remove old rows; returns how many went per table. */
  prune(before: PruneBefore): Promise<{ metrics: number; jobs: number; workers: number }>
}

/**
 * The primary key of a metrics row: a hash of minute, connection, queue and job, so it always fits
 * 64 characters whatever the names.
 *
 * @example
 * metricsKey(delta) // '9f86d0…'
 */
export function metricsKey(
  delta: Pick<MetricsDelta, 'bucketAt' | 'connection' | 'queue' | 'job'>,
): string {
  return createHash('sha256')
    .update(`${delta.bucketAt}\u0000${delta.connection}\u0000${delta.queue}\u0000${delta.job}`)
    .digest('hex')
}

/** Is `item` after `position` in a newest-first list ordered by (time, id) descending? */
function afterPosition(t: number, id: string, position: ListPosition | undefined): boolean {
  if (position === undefined) return true
  return t < position.t || (t === position.t && id < position.id)
}

/**
 * The store in memory: one process only, bounded (oldest dropped first). For apps without a
 * database and for tests.
 *
 * @example
 * const store = new MemoryMetricsStore()
 */
export class MemoryMetricsStore implements MetricsStore {
  readonly #metrics = new Map<string, MetricsTotals & { bucketAt: number }>()
  #jobs: RecentJob[] = []
  readonly #workers = new Map<string, WorkerBeat>()
  readonly #maxJobs: number

  constructor(options: { readonly maxJobs?: number } = {}) {
    this.#maxJobs = options.maxJobs ?? 10_000
  }

  async write(batch: {
    readonly metrics: readonly MetricsDelta[]
    readonly jobs: readonly RecentJob[]
    readonly workers: readonly WorkerBeat[]
  }): Promise<void> {
    for (const delta of batch.metrics) {
      const key = metricsKey(delta)
      const old = this.#metrics.get(key)
      const histogram = emptyHistogram()
      if (old !== undefined) addHistogram(histogram, old.histogram)
      addHistogram(histogram, delta.histogram)
      this.#metrics.set(key, {
        bucketAt: delta.bucketAt,
        connection: delta.connection,
        queue: delta.queue,
        job: delta.job,
        queued: (old?.queued ?? 0) + delta.queued,
        processed: (old?.processed ?? 0) + delta.processed,
        failed: (old?.failed ?? 0) + delta.failed,
        released: (old?.released ?? 0) + delta.released,
        runtimeTotal: (old?.runtimeTotal ?? 0) + delta.runtimeTotal,
        runtimeMax: Math.max(old?.runtimeMax ?? 0, delta.runtimeMax),
        histogram,
      })
    }
    this.#jobs.push(...batch.jobs)
    if (this.#jobs.length > this.#maxJobs) this.#jobs = this.#jobs.slice(-this.#maxJobs)
    for (const beat of batch.workers) this.#workers.set(beat.id, beat)
  }

  #matching(filter: MetricsFilter): (MetricsTotals & { bucketAt: number })[] {
    return [...this.#metrics.values()].filter(
      (row) =>
        row.bucketAt >= filter.since &&
        (filter.connection === undefined || row.connection === filter.connection) &&
        (filter.queue === undefined || row.queue === filter.queue),
    )
  }

  async totals(filter: MetricsFilter): Promise<readonly MetricsTotals[]> {
    const grouped = new Map<string, MetricsTotals>()
    for (const row of this.#matching(filter)) {
      const key = `${row.connection}\u0000${row.queue}\u0000${row.job}`
      const old = grouped.get(key)
      const histogram = emptyHistogram()
      if (old !== undefined) addHistogram(histogram, old.histogram)
      addHistogram(histogram, row.histogram)
      grouped.set(key, {
        connection: row.connection,
        queue: row.queue,
        job: row.job,
        queued: (old?.queued ?? 0) + row.queued,
        processed: (old?.processed ?? 0) + row.processed,
        failed: (old?.failed ?? 0) + row.failed,
        released: (old?.released ?? 0) + row.released,
        runtimeTotal: (old?.runtimeTotal ?? 0) + row.runtimeTotal,
        runtimeMax: Math.max(old?.runtimeMax ?? 0, row.runtimeMax),
        histogram,
      })
    }
    return [...grouped.values()]
  }

  async series(filter: MetricsFilter): Promise<readonly SeriesPoint[]> {
    const points = new Map<number, { queued: number; processed: number; failed: number }>()
    for (const row of this.#matching(filter)) {
      const point = points.get(row.bucketAt) ?? { queued: 0, processed: 0, failed: 0 }
      point.queued += row.queued
      point.processed += row.processed
      point.failed += row.failed
      points.set(row.bucketAt, point)
    }
    return [...points.entries()]
      .sort(([a], [b]) => a - b)
      .map(([bucketAt, point]) => ({ bucketAt, ...point }))
  }

  async recent(filter: RecentFilter): Promise<readonly RecentJob[]> {
    return [...this.#jobs]
      .filter(
        (job) =>
          (filter.status === undefined || job.status === filter.status) &&
          (filter.connection === undefined || job.connection === filter.connection) &&
          (filter.queue === undefined || job.queue === filter.queue) &&
          (filter.job === undefined || job.job === filter.job) &&
          afterPosition(job.recordedAt, job.id, filter.after),
      )
      .sort((a, b) => b.recordedAt - a.recordedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
      .slice(0, filter.limit)
  }

  async history(jobId: string): Promise<readonly RecentJob[]> {
    return this.#jobs
      .filter((job) => job.jobId === jobId)
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(0, 50)
  }

  async workers(since: number): Promise<readonly WorkerBeat[]> {
    return [...this.#workers.values()]
      .filter((beat) => beat.lastSeenAt >= since)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  }

  async prune(before: PruneBefore): Promise<{ metrics: number; jobs: number; workers: number }> {
    let metrics = 0
    for (const [key, row] of this.#metrics) {
      if (row.bucketAt < before.metrics) {
        this.#metrics.delete(key)
        metrics++
      }
    }
    const kept = this.#jobs.filter((job) => job.recordedAt >= before.jobs)
    const jobs = this.#jobs.length - kept.length
    this.#jobs = kept
    let workers = 0
    for (const [id, beat] of this.#workers) {
      if (beat.lastSeenAt < before.workers) {
        this.#workers.delete(id)
        workers++
      }
    }
    return { metrics, jobs, workers }
  }
}

/** A row value as a number (drivers return BIGINT and SUM as strings on some engines). */
function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function str(value: unknown): string {
  return typeof value === 'string'
    ? value
    : value === null || value === undefined
      ? ''
      : String(value)
}

function optionalNum(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : num(value)
}

function optionalStr(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : str(value)
}

const RECENT_STATUSES: ReadonlySet<string> = new Set(['processed', 'failed', 'released', 'skipped'])
const WORKER_STATUSES: ReadonlySet<string> = new Set(['running', 'idle', 'stopped'])

function toRecent(row: Readonly<Record<string, unknown>>): RecentJob {
  const status = str(row['status'])
  const attempt = optionalNum(row['attempt'])
  const durationMs = optionalNum(row['duration_ms'])
  const errorCode = optionalStr(row['error_code'])
  return {
    id: str(row['id']),
    jobId: str(row['job_id']),
    connection: str(row['connection']),
    queue: str(row['queue']),
    job: str(row['job']),
    status: (RECENT_STATUSES.has(status) ? status : 'skipped') as RecentStatus,
    ...(attempt === undefined ? {} : { attempt }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(errorCode === undefined ? {} : { errorCode }),
    recordedAt: num(row['recorded_at']),
  }
}

function toBeat(row: Readonly<Record<string, unknown>>): WorkerBeat {
  const status = str(row['status'])
  const lastError = optionalStr(row['last_error'])
  return {
    id: str(row['id']),
    host: str(row['host']),
    pid: num(row['pid']),
    connection: str(row['connection']),
    queues: str(row['queues']),
    status: (WORKER_STATUSES.has(status) ? status : 'stopped') as WorkerBeat['status'],
    startedAt: num(row['started_at']),
    lastSeenAt: num(row['last_seen_at']),
    processed: num(row['processed']),
    failed: num(row['failed']),
    ...(lastError === undefined ? {} : { lastError }),
  }
}

/**
 * The store on the database: the `queue_dashboard_*` tables (see `tables.ts`).
 *
 * @example
 * const store = new DatabaseMetricsStore(() => app.make(DatabaseConnectionToken))
 */
export class DatabaseMetricsStore implements MetricsStore {
  readonly #connection: () => Connection

  /**
   * @param connection - resolved on every call, so the store can be built before the app opens
   *   its connection (lazily, on the first query).
   */
  constructor(connection: () => Connection) {
    this.#connection = connection
  }

  async write(batch: {
    readonly metrics: readonly MetricsDelta[]
    readonly jobs: readonly RecentJob[]
    readonly workers: readonly WorkerBeat[]
  }): Promise<void> {
    if (batch.metrics.length === 0 && batch.jobs.length === 0 && batch.workers.length === 0) return
    const db = this.#connection()
    // One transaction: a flush lands whole or not at all, so a retry never counts twice.
    await db.transaction(async () => {
      for (const delta of batch.metrics) await db.run(this.#upsertMetrics(db, delta))
      for (const job of batch.jobs)
        await db.run(sql`INSERT INTO ${sql.id(DASHBOARD_TABLES.jobs)}
          (id, job_id, connection, queue, job, status, attempt, duration_ms, error_code, recorded_at)
          VALUES (${job.id}, ${job.jobId.slice(0, 64)}, ${job.connection.slice(0, 64)}, ${job.queue.slice(0, 64)},
          ${job.job.slice(0, 128)}, ${job.status}, ${job.attempt ?? null}, ${job.durationMs ?? null},
          ${job.errorCode?.slice(0, 128) ?? null}, ${job.recordedAt})`)
      for (const beat of batch.workers) await db.run(this.#upsertWorker(db, beat))
    })
  }

  #upsertMetrics(db: Connection, delta: MetricsDelta): SqlFragment {
    const table = sql.id(DASHBOARD_TABLES.metrics)
    const counters = [
      'queued',
      'processed',
      'failed',
      'released',
      'runtime_total',
      ...HISTOGRAM_COLUMNS,
    ]
    const values: Record<string, number> = {
      queued: delta.queued,
      processed: delta.processed,
      failed: delta.failed,
      released: delta.released,
      runtime_total: Math.round(delta.runtimeTotal),
    }
    HISTOGRAM_COLUMNS.forEach((column, index) => {
      values[column] = delta.histogram[index] ?? 0
    })
    const columns = sql.join(
      ['id', 'bucket_at', 'connection', 'queue', 'job', 'runtime_max', ...counters].map((c) =>
        sql.id(c),
      ),
      ', ',
    )
    const params = sql.join(
      [
        sql`${metricsKey(delta)}`,
        sql`${delta.bucketAt}`,
        sql`${delta.connection.slice(0, 64)}`,
        sql`${delta.queue.slice(0, 64)}`,
        sql`${delta.job.slice(0, 128)}`,
        sql`${Math.round(delta.runtimeMax)}`,
        ...counters.map((column) => sql`${values[column] ?? 0}`),
      ],
      ', ',
    )
    if (onMysql(db)) {
      const adds = sql.join(
        counters.map((c) => sql`${sql.id(c)} = ${sql.id(c)} + VALUES(${sql.id(c)})`),
        ', ',
      )
      return sql`INSERT INTO ${table} (${columns}) VALUES (${params}) ON DUPLICATE KEY UPDATE ${adds},
        runtime_max = CASE WHEN VALUES(runtime_max) > runtime_max THEN VALUES(runtime_max) ELSE runtime_max END`
    }
    const adds = sql.join(
      counters.map((c) => sql`${sql.id(c)} = ${table}.${sql.id(c)} + excluded.${sql.id(c)}`),
      ', ',
    )
    return sql`INSERT INTO ${table} (${columns}) VALUES (${params}) ON CONFLICT (id) DO UPDATE SET ${adds},
      runtime_max = CASE WHEN excluded.runtime_max > ${table}.runtime_max THEN excluded.runtime_max ELSE ${table}.runtime_max END`
  }

  #upsertWorker(db: Connection, beat: WorkerBeat): SqlFragment {
    const table = sql.id(DASHBOARD_TABLES.workers)
    const insert = sql`INSERT INTO ${table}
      (id, host, pid, connection, queues, status, started_at, last_seen_at, processed, failed, last_error)
      VALUES (${beat.id}, ${beat.host.slice(0, 255)}, ${beat.pid}, ${beat.connection.slice(0, 64)},
      ${beat.queues.slice(0, 255)}, ${beat.status}, ${beat.startedAt}, ${beat.lastSeenAt}, ${beat.processed},
      ${beat.failed}, ${beat.lastError?.slice(0, 128) ?? null})`
    const replaced = ['status', 'last_seen_at', 'processed', 'failed', 'last_error', 'queues']
    if (onMysql(db))
      return sql`${insert} ON DUPLICATE KEY UPDATE ${sql.join(
        replaced.map((c) => sql`${sql.id(c)} = VALUES(${sql.id(c)})`),
        ', ',
      )}`
    return sql`${insert} ON CONFLICT (id) DO UPDATE SET ${sql.join(
      replaced.map((c) => sql`${sql.id(c)} = excluded.${sql.id(c)}`),
      ', ',
    )}`
  }

  #where(filter: MetricsFilter): SqlFragment {
    const parts = [sql`bucket_at >= ${Math.floor(filter.since)}`]
    if (filter.connection !== undefined) parts.push(sql`connection = ${filter.connection}`)
    if (filter.queue !== undefined) parts.push(sql`queue = ${filter.queue}`)
    return sql.join(parts, ' AND ')
  }

  async totals(filter: MetricsFilter): Promise<readonly MetricsTotals[]> {
    const sums = sql.join(
      ['queued', 'processed', 'failed', 'released', 'runtime_total', ...HISTOGRAM_COLUMNS].map(
        (c) => sql`SUM(${sql.id(c)}) AS ${sql.id(c)}`,
      ),
      ', ',
    )
    const result = await this.#connection().run(
      sql`SELECT connection, queue, job, ${sums}, MAX(runtime_max) AS runtime_max
        FROM ${sql.id(DASHBOARD_TABLES.metrics)} WHERE ${this.#where(filter)}
        GROUP BY connection, queue, job`,
    )
    return result.rows.map((row) => ({
      connection: str(row['connection']),
      queue: str(row['queue']),
      job: str(row['job']),
      queued: num(row['queued']),
      processed: num(row['processed']),
      failed: num(row['failed']),
      released: num(row['released']),
      runtimeTotal: num(row['runtime_total']),
      runtimeMax: num(row['runtime_max']),
      histogram: Array.from({ length: BUCKET_COUNT }, (_unused, index) => num(row[`h${index}`])),
    }))
  }

  async series(filter: MetricsFilter): Promise<readonly SeriesPoint[]> {
    const result = await this.#connection().run(
      sql`SELECT bucket_at, SUM(queued) AS queued, SUM(processed) AS processed, SUM(failed) AS failed
        FROM ${sql.id(DASHBOARD_TABLES.metrics)} WHERE ${this.#where(filter)}
        GROUP BY bucket_at ORDER BY bucket_at`,
    )
    return result.rows.map((row) => ({
      bucketAt: num(row['bucket_at']),
      queued: num(row['queued']),
      processed: num(row['processed']),
      failed: num(row['failed']),
    }))
  }

  async recent(filter: RecentFilter): Promise<readonly RecentJob[]> {
    const parts: SqlFragment[] = []
    if (filter.status !== undefined) parts.push(sql`status = ${filter.status}`)
    if (filter.connection !== undefined) parts.push(sql`connection = ${filter.connection}`)
    if (filter.queue !== undefined) parts.push(sql`queue = ${filter.queue}`)
    if (filter.job !== undefined) parts.push(sql`job = ${filter.job}`)
    const after = filter.after
    if (after !== undefined)
      parts.push(sql`(recorded_at < ${after.t} OR (recorded_at = ${after.t} AND id < ${after.id}))`)
    const where = parts.length === 0 ? sql`` : sql`WHERE ${sql.join(parts, ' AND ')}`
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit)))
    const result = await this.#connection().run(
      sql`SELECT * FROM ${sql.id(DASHBOARD_TABLES.jobs)} ${where}
        ORDER BY recorded_at DESC, id DESC LIMIT ${limit}`,
    )
    return result.rows.map(toRecent)
  }

  async history(jobId: string): Promise<readonly RecentJob[]> {
    const result = await this.#connection().run(
      sql`SELECT * FROM ${sql.id(DASHBOARD_TABLES.jobs)} WHERE job_id = ${jobId}
        ORDER BY recorded_at DESC, id DESC LIMIT 50`,
    )
    return result.rows.map(toRecent)
  }

  async workers(since: number): Promise<readonly WorkerBeat[]> {
    const result = await this.#connection().run(
      sql`SELECT * FROM ${sql.id(DASHBOARD_TABLES.workers)} WHERE last_seen_at >= ${Math.floor(since)}
        ORDER BY last_seen_at DESC, id DESC LIMIT 500`,
    )
    return result.rows.map(toBeat)
  }

  async prune(before: PruneBefore): Promise<{ metrics: number; jobs: number; workers: number }> {
    const db = this.#connection()
    const metrics = await db.run(
      sql`DELETE FROM ${sql.id(DASHBOARD_TABLES.metrics)} WHERE bucket_at < ${Math.floor(before.metrics)}`,
    )
    const jobs = await db.run(
      sql`DELETE FROM ${sql.id(DASHBOARD_TABLES.jobs)} WHERE recorded_at < ${Math.floor(before.jobs)}`,
    )
    const workers = await db.run(
      sql`DELETE FROM ${sql.id(DASHBOARD_TABLES.workers)} WHERE last_seen_at < ${Math.floor(before.workers)}`,
    )
    return {
      metrics: metrics.rowsAffected,
      jobs: jobs.rowsAffected,
      workers: workers.rowsAffected,
    }
  }
}
