/**
 * Reading the queue's own state for the dashboard: waiting and reserved jobs, failed jobs and
 * batches, from the tables the framework's `queue:table` migration creates (`jobs`,
 * `failed_jobs`, `job_batches`, `job_batch_jobs`; names from `config/queue.ts`), plus the
 * `QueueManager` for what has an API (`failed`, `findBatch`).
 *
 * **Every envelope is verified** with the framework's `EnvelopeSigner` before anything from it is
 * shown: a row edited in the database is reported as `unverified`, with no job data and no
 * tenant, and is never shown to a tenant actor.
 *
 * **Tenancy:** the queue tables have no tenant column; the tenant lives in the signed envelope. So
 * a tenant-scoped list decodes rows and keeps those whose verified envelope names the tenant,
 * scanning at most {@link MAX_SCAN} rows per request and returning a cursor to go on.
 *
 * Drivers other than `database` (such as Redis) keep their jobs outside the database: for those
 * connections the dashboard shows queue sizes (`QueueDriver.size`) but can't list jobs.
 *
 * @module
 */
import type { Connection, SqlFragment } from '@strutvane/framework/database'
import { sql } from '@strutvane/framework/database'
import {
  type BatchStatus,
  DEFAULT_QUEUE_TABLES,
  type Envelope,
  type EnvelopeSigner,
  type FailedJob,
  type FailedJobError,
  type QueueManager,
} from '@strutvane/framework/queue'
import { QueueDashboardError } from '../errors.ts'
import type { ListPosition } from '../metrics/store.ts'

/** The most rows a tenant-scoped or name-filtered list reads per request. */
export const MAX_SCAN = 2000

/** Rows read per round trip while scanning. */
const CHUNK = 200

/** The states of a job still in its queue. */
export type QueuedState = 'pending' | 'delayed' | 'reserved'

/** The states a list can ask for. */
export const QUEUED_STATES: readonly QueuedState[] = Object.freeze([
  'pending',
  'delayed',
  'reserved',
])

/**
 * One configured queue connection.
 *
 * @example
 * const info: ConnectionInfo = { name: 'database', driver: 'database', defaultQueue: 'default', table: 'jobs' }
 */
export interface ConnectionInfo {
  readonly name: string
  readonly driver: string
  readonly defaultQueue: string
  /** The jobs table (database driver only): its jobs can be listed. */
  readonly table?: string
}

/**
 * Live counts of one queue.
 *
 * @example
 * const snapshot: QueueSnapshot = { connection: 'database', queue: 'default', pending: 3, delayed: 1, reserved: 2, oldestPendingAt: 1700000000000 }
 */
export interface QueueSnapshot {
  readonly connection: string
  readonly queue: string
  /** Jobs that can run now (for drivers without a table: the queue's size). */
  readonly pending: number
  /** Jobs waiting for a delay (database driver only). */
  readonly delayed?: number
  /** Jobs a worker holds (database driver only). */
  readonly reserved?: number
  /** When the longest-waiting runnable job became available (database driver only). */
  readonly oldestPendingAt?: number
}

/** A verified envelope, or why it couldn't be read. */
export type Decoded =
  | { readonly verified: true; readonly envelope: Envelope }
  | { readonly verified: false; readonly reason: string }

/**
 * A job row as the source read it, with its envelope decoded.
 *
 * @example
 * if (row.decoded.verified) row.decoded.envelope.tenantId
 */
export interface QueuedRow {
  readonly kind: 'queued'
  readonly id: string
  readonly connection: string
  readonly queue: string
  readonly state: QueuedState
  readonly attempts: number
  readonly availableAt: number
  readonly reservedUntil: number | undefined
  readonly createdAt: number
  readonly decoded: Decoded
}

/**
 * A failed job as the source read it.
 *
 * @example
 * row.error.code // 'smtp_refused'
 */
export interface FailedRow {
  readonly kind: 'failed'
  readonly id: string
  readonly connection: string
  readonly queue: string
  readonly job: string
  readonly failedAt: number
  readonly error: FailedJobError
  readonly decoded: Decoded
}

/**
 * A page of rows and where the next page starts.
 *
 * @example
 * const page: Page<QueuedRow> = { items: [], next: undefined, scanned: 0 }
 */
export interface Page<TItem> {
  readonly items: readonly TItem[]
  /** Where to continue; `undefined` when nothing is left. */
  readonly next: ListPosition | undefined
  /** Rows read to fill the page (a scoped list may read many to find a few). */
  readonly scanned: number
}

/**
 * A batch in the list.
 *
 * @example
 * const batch: BatchRow = { id, name: 'import', total: 10, pending: 2, failed: 1, progress: 80, createdAt, cancelledAt: undefined, finishedAt: undefined }
 */
export interface BatchRow {
  readonly id: string
  readonly name: string
  readonly total: number
  readonly pending: number
  readonly failed: number
  readonly progress: number
  readonly createdAt: number
  readonly cancelledAt: number | undefined
  readonly finishedAt: number | undefined
}

/**
 * A batch with its members' states.
 *
 * @example
 * detail.members.failed // 1
 */
export interface BatchDetail {
  readonly status: BatchStatus
  readonly members: {
    readonly pending: number
    readonly done: number
    readonly failed: number
    /** The first members (at most 100), by job id. */
    readonly sample: readonly { readonly jobId: string; readonly state: string }[]
  }
}

/** What the source needs. */
export interface QueueSourceOptions {
  readonly manager: QueueManager
  /** The app's database connection, or `undefined` when the app has none. */
  readonly connection: () => Connection | undefined
  readonly signer: EnvelopeSigner
  /** `config('queue')`, or `undefined` without `config/queue.ts`. */
  readonly queueConfig: unknown
  readonly now: () => number
}

/** Who a list is for: `undefined` for a platform caller, else the tenant it is confined to. */
export type Scope = string | undefined

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {}
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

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

/** Escape `%`, `_` and the escape character itself for `LIKE … ESCAPE '!'`. */
function likeEscape(value: string): string {
  return value.replace(/[!%_]/g, (char) => `!${char}`)
}

/**
 * Is a row visible to `scope`? Platform callers see everything; a tenant sees only rows whose
 * **verified** envelope names it.
 *
 * @example
 * visibleTo(row.decoded, 'acme')
 */
export function visibleTo(decoded: Decoded, scope: Scope): boolean {
  if (scope === undefined) return true
  return decoded.verified && decoded.envelope.tenantId === scope
}

/**
 * The dashboard's read access to the queue (see the module docs).
 *
 * @example
 * const source = new QueueSource({ manager, connection, signer, queueConfig, now })
 */
export class QueueSource {
  readonly #options: QueueSourceOptions
  readonly #config: Readonly<Record<string, unknown>>

  constructor(options: QueueSourceOptions) {
    this.#options = options
    this.#config = record(options.queueConfig)
  }

  /** The manager this source reads. */
  get manager(): QueueManager {
    return this.#options.manager
  }

  /** Decode and verify an envelope; never throws. */
  decode(payload: string): Decoded {
    try {
      return { verified: true, envelope: this.#options.signer.decode(payload) }
    } catch (error) {
      const code =
        error !== null && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      return { verified: false, reason: typeof code === 'string' ? code : 'queue_payload_tampered' }
    }
  }

  /**
   * Every configured connection, as the framework builds them (`sync` and `database` always
   * exist; `config/queue.ts` adds or overrides).
   */
  connections(): readonly ConnectionInfo[] {
    const configured = record(this.#config['connections'])
    return this.manager.connectionNames.map((name) => {
      const entry = record(configured[name])
      const connection = this.manager.connection(name)
      const driver = text(
        entry['driver'],
        name === 'sync' ? 'sync' : name === 'database' ? 'database' : 'unknown',
      )
      return {
        name,
        driver,
        defaultQueue: connection.defaultQueue,
        ...(driver === 'database'
          ? { table: text(entry['table'], DEFAULT_QUEUE_TABLES.jobs) }
          : {}),
      }
    })
  }

  #db(): Connection {
    const db = this.#options.connection()
    if (db === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        'The app has no database connection, so queue tables cannot be read.',
      )
    return db
  }

  /**
   * The connection `name`, if its jobs can be listed. A tenant caller gets one generic not-found
   * for an unknown connection and for one whose driver keeps jobs elsewhere alike: names, drivers
   * and the difference between "missing" and "not listable" describe the whole deployment.
   */
  #listable(name: string, scope: Scope): ConnectionInfo & { readonly table: string } {
    const info = this.connections().find((candidate) => candidate.name === name)
    if (scope !== undefined && info?.table === undefined)
      throw new QueueDashboardError('queue_dashboard_not_found')
    if (info === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_invalid_query',
        `no queue connection is called "${name}"`,
      )
    if (info.table === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        `The "${name}" connection's driver (${info.driver}) keeps its jobs outside the database, so they can't be listed.`,
        'Use a database connection to list jobs; sizes are still on the overview.',
      )
    return { ...info, table: info.table }
  }

  #stateCondition(state: QueuedState, now: number): SqlFragment {
    const free = sql`(reserved_until IS NULL OR reserved_until <= ${now})`
    if (state === 'reserved') return sql`(reserved_until IS NOT NULL AND reserved_until > ${now})`
    if (state === 'delayed') return sql`${free} AND available_at > ${now}`
    return sql`${free} AND available_at <= ${now}`
  }

  /**
   * Live counts per queue for every connection: from the jobs table for database connections,
   * from `QueueDriver.size` for the default queue (and `extraQueues`) of other drivers.
   */
  async snapshot(
    extraQueues: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  ): Promise<readonly QueueSnapshot[]> {
    const now = this.#options.now()
    const out: QueueSnapshot[] = []
    for (const info of this.connections()) {
      if (info.driver === 'sync') continue
      if (info.table !== undefined) {
        const db = this.#options.connection()
        if (db === undefined) continue
        const free = sql`(reserved_until IS NULL OR reserved_until <= ${now})`
        const result = await db.run(sql`SELECT queue,
          SUM(CASE WHEN reserved_until IS NOT NULL AND reserved_until > ${now} THEN 1 ELSE 0 END) AS n_reserved,
          SUM(CASE WHEN ${free} AND available_at > ${now} THEN 1 ELSE 0 END) AS n_delayed,
          SUM(CASE WHEN ${free} AND available_at <= ${now} THEN 1 ELSE 0 END) AS n_pending,
          MIN(CASE WHEN ${free} AND available_at <= ${now} THEN available_at ELSE NULL END) AS oldest_at
          FROM ${sql.id(info.table)} GROUP BY queue ORDER BY queue LIMIT 500`)
        for (const row of result.rows) {
          const oldest = row['oldest_at']
          out.push({
            connection: info.name,
            queue: str(row['queue']),
            pending: num(row['n_pending']),
            delayed: num(row['n_delayed']),
            reserved: num(row['n_reserved']),
            ...(oldest === null || oldest === undefined ? {} : { oldestPendingAt: num(oldest) }),
          })
        }
        // A queue that is empty right now has no rows: report it as idle, not unknown.
        const seen = new Set(result.rows.map((row) => str(row['queue'])))
        for (const queue of new Set([info.defaultQueue, ...(extraQueues.get(info.name) ?? [])]))
          if (!seen.has(queue))
            out.push({ connection: info.name, queue, pending: 0, delayed: 0, reserved: 0 })
        continue
      }
      const driver = this.manager.connection(info.name).driver
      if (driver === undefined) continue
      const queues = new Set([info.defaultQueue, ...(extraQueues.get(info.name) ?? [])])
      for (const queue of [...queues].sort().slice(0, 50)) {
        try {
          out.push({ connection: info.name, queue, pending: await driver.size(queue) })
        } catch {
          // A driver that can't be reached right now: leave the queue out of this snapshot.
        }
      }
    }
    return out
  }

  /**
   * Jobs in a queue, oldest available first.
   *
   * @example
   * await source.listJobs({ connection: 'database', state: 'pending', limit: 25 }, undefined)
   */
  async listJobs(
    filter: {
      readonly connection: string
      readonly state: QueuedState
      readonly queue?: string
      readonly job?: string
      readonly after?: ListPosition
      readonly limit: number
    },
    scope: Scope,
  ): Promise<Page<QueuedRow>> {
    const info = this.#listable(filter.connection, scope)
    const db = this.#db()
    const now = this.#options.now()
    const filtered = scope !== undefined || filter.job !== undefined
    const items: QueuedRow[] = []
    let position = filter.after
    let scanned = 0
    for (;;) {
      const chunk = filtered ? Math.min(CHUNK, MAX_SCAN - scanned) : filter.limit - items.length
      const parts: SqlFragment[] = [this.#stateCondition(filter.state, now)]
      if (filter.queue !== undefined) parts.push(sql`queue = ${filter.queue}`)
      if (filter.job !== undefined)
        parts.push(
          sql`payload LIKE ${`%"job":${likeEscape(JSON.stringify(filter.job))}%`} ESCAPE '!'`,
        )
      if (position !== undefined)
        parts.push(
          sql`(available_at > ${position.t} OR (available_at = ${position.t} AND id > ${position.id}))`,
        )
      const result =
        await db.run(sql`SELECT id, queue, payload, attempts, available_at, reserved_until, created_at
        FROM ${sql.id(info.table)} WHERE ${sql.join(parts, ' AND ')}
        ORDER BY available_at, id LIMIT ${chunk}`)
      for (const row of result.rows) {
        scanned++
        const id = str(row['id'])
        const availableAt = num(row['available_at'])
        position = { t: availableAt, id }
        const decoded = this.decode(str(row['payload']))
        if (!visibleTo(decoded, scope)) continue
        // The LIKE prefilter also matches chain steps of that name: check the job itself.
        if (filter.job !== undefined && (!decoded.verified || decoded.envelope.job !== filter.job))
          continue
        const reserved = row['reserved_until']
        items.push({
          kind: 'queued',
          id,
          connection: info.name,
          queue: str(row['queue']),
          state: filter.state,
          attempts: num(row['attempts']),
          availableAt,
          reservedUntil: reserved === null || reserved === undefined ? undefined : num(reserved),
          createdAt: num(row['created_at']),
          decoded,
        })
        if (items.length >= filter.limit) return { items, next: position, scanned }
      }
      if (result.rows.length < chunk) return { items, next: undefined, scanned }
      if (scanned >= MAX_SCAN) return { items, next: position, scanned }
    }
  }

  #failedTable(): string | undefined {
    const failed = record(this.#config['failed'])
    const driver = text(
      failed['driver'],
      this.manager.defaultConnection === 'sync' ? 'memory' : 'database',
    )
    if (driver !== 'database' || this.#options.connection() === undefined) return undefined
    return text(failed['table'], DEFAULT_QUEUE_TABLES.failed)
  }

  #failedRow(job: FailedJob): FailedRow {
    return {
      kind: 'failed',
      id: job.id,
      connection: job.connection,
      queue: job.queue,
      job: job.job,
      failedAt: job.failedAt,
      error: job.error,
      decoded: this.decode(job.payload),
    }
  }

  /**
   * Failed jobs, newest first.
   *
   * @example
   * await source.listFailed({ limit: 25 }, 'acme')
   */
  async listFailed(
    filter: {
      readonly connection?: string
      readonly queue?: string
      readonly job?: string
      readonly after?: ListPosition
      readonly limit: number
    },
    scope: Scope,
  ): Promise<Page<FailedRow>> {
    const table = this.#failedTable()
    const keep = (job: FailedJob): boolean =>
      (filter.connection === undefined || job.connection === filter.connection) &&
      (filter.queue === undefined || job.queue === filter.queue) &&
      (filter.job === undefined || job.job === filter.job)
    if (table === undefined) {
      // A memory failed store (sync apps): it is small and in this process; filter in memory.
      const all = (await this.manager.failed.all(10_000)).filter(keep)
      const after = filter.after
      const items: FailedRow[] = []
      let scanned = 0
      for (const job of all) {
        if (
          after !== undefined &&
          !(job.failedAt < after.t || (job.failedAt === after.t && job.id < after.id))
        )
          continue
        scanned++
        const row = this.#failedRow(job)
        if (!visibleTo(row.decoded, scope)) continue
        items.push(row)
        if (items.length >= filter.limit)
          return { items, next: { t: job.failedAt, id: job.id }, scanned }
      }
      return { items, next: undefined, scanned }
    }
    const db = this.#db()
    const items: FailedRow[] = []
    let position = filter.after
    let scanned = 0
    for (;;) {
      const chunk =
        scope !== undefined ? Math.min(CHUNK, MAX_SCAN - scanned) : filter.limit - items.length
      const parts: SqlFragment[] = []
      if (filter.connection !== undefined) parts.push(sql`connection = ${filter.connection}`)
      if (filter.queue !== undefined) parts.push(sql`queue = ${filter.queue}`)
      if (filter.job !== undefined) parts.push(sql`job = ${filter.job}`)
      if (position !== undefined)
        parts.push(
          sql`(failed_at < ${position.t} OR (failed_at = ${position.t} AND id < ${position.id}))`,
        )
      const where = parts.length === 0 ? sql`` : sql`WHERE ${sql.join(parts, ' AND ')}`
      const result =
        await db.run(sql`SELECT id, connection, queue, job, payload, exception, failed_at
        FROM ${sql.id(table)} ${where} ORDER BY failed_at DESC, id DESC LIMIT ${chunk}`)
      for (const raw of result.rows) {
        scanned++
        const row = this.#failedRow(toFailedJob(raw))
        position = { t: row.failedAt, id: row.id }
        if (!visibleTo(row.decoded, scope)) continue
        items.push(row)
        if (items.length >= filter.limit) return { items, next: position, scanned }
      }
      if (result.rows.length < chunk) return { items, next: undefined, scanned }
      if (scanned >= MAX_SCAN) return { items, next: position, scanned }
    }
  }

  /**
   * A job by id: from a jobs table (pending, delayed, reserved) or the failed store.
   * `undefined` when it is in neither (it may have finished: see the recent list).
   */
  async findJob(id: string): Promise<QueuedRow | FailedRow | undefined> {
    const now = this.#options.now()
    const db = this.#options.connection()
    if (db !== undefined) {
      for (const info of this.connections()) {
        if (info.table === undefined) continue
        let rows: readonly Readonly<Record<string, unknown>>[]
        try {
          rows = (
            await db.run(sql`SELECT id, queue, payload, attempts, available_at, reserved_until, created_at
              FROM ${sql.id(info.table)} WHERE id = ${id}`)
          ).rows
        } catch {
          // The table doesn't exist (yet) for this connection: nothing to find there.
          continue
        }
        const row = rows[0]
        if (row === undefined) continue
        const reserved = row['reserved_until']
        const reservedUntil =
          reserved === null || reserved === undefined ? undefined : num(reserved)
        const availableAt = num(row['available_at'])
        return {
          kind: 'queued',
          id: str(row['id']),
          connection: info.name,
          queue: str(row['queue']),
          state:
            reservedUntil !== undefined && reservedUntil > now
              ? 'reserved'
              : availableAt > now
                ? 'delayed'
                : 'pending',
          attempts: num(row['attempts']),
          availableAt,
          reservedUntil,
          createdAt: num(row['created_at']),
          decoded: this.decode(str(row['payload'])),
        }
      }
    }
    const failed = await this.manager.failed.find(id)
    return failed === undefined ? undefined : this.#failedRow(failed)
  }

  /**
   * Remove failed jobs: all of them for a platform caller (one statement), or only the tenant's
   * own (at most `MAX_SCAN` rows read per call; `more` says whether to call again).
   */
  async flushFailed(scope: Scope): Promise<{ readonly removed: number; readonly more: boolean }> {
    if (scope === undefined) return { removed: await this.manager.failed.flush(), more: false }
    const page = await this.listFailed({ limit: 500 }, scope)
    let removed = 0
    for (const row of page.items) if (await this.manager.failed.forget(row.id)) removed++
    return { removed, more: page.next !== undefined }
  }

  #batchTables(): { readonly batches: string; readonly members: string } | undefined {
    if (this.manager.defaultConnection === 'sync' || this.#options.connection() === undefined)
      return undefined
    const batching = record(this.#config['batching'])
    return {
      batches: text(batching['table'], DEFAULT_QUEUE_TABLES.batches),
      members: text(batching['jobsTable'], DEFAULT_QUEUE_TABLES.batchJobs),
    }
  }

  /**
   * Batches, newest first.
   *
   * @example
   * await source.listBatches({ limit: 25 })
   */
  async listBatches(filter: {
    readonly after?: ListPosition
    readonly limit: number
  }): Promise<Page<BatchRow>> {
    const tables = this.#batchTables()
    if (tables === undefined)
      throw new QueueDashboardError(
        'queue_dashboard_unavailable',
        'Batches are kept in memory under the sync connection, so they cannot be listed.',
      )
    const after = filter.after
    const where =
      after === undefined
        ? sql``
        : sql`WHERE (created_at < ${after.t} OR (created_at = ${after.t} AND id < ${after.id}))`
    const result = await this.#db().run(sql`SELECT id, name, total_jobs, pending_jobs, failed_jobs,
      created_at, cancelled_at, finished_at FROM ${sql.id(tables.batches)} ${where}
      ORDER BY created_at DESC, id DESC LIMIT ${filter.limit + 1}`)
    const items: BatchRow[] = result.rows.slice(0, filter.limit).map((row) => {
      const total = num(row['total_jobs'])
      const pending = num(row['pending_jobs'])
      const cancelled = row['cancelled_at']
      const finished = row['finished_at']
      return {
        id: str(row['id']),
        name: str(row['name']),
        total,
        pending,
        failed: num(row['failed_jobs']),
        progress: total === 0 ? 100 : Math.floor(((total - pending) / total) * 100),
        createdAt: num(row['created_at']),
        cancelledAt: cancelled === null || cancelled === undefined ? undefined : num(cancelled),
        finishedAt: finished === null || finished === undefined ? undefined : num(finished),
      }
    })
    const last = items.at(-1)
    return {
      items,
      next:
        result.rows.length > filter.limit && last !== undefined
          ? { t: last.createdAt, id: last.id }
          : undefined,
      scanned: result.rows.length,
    }
  }

  /** A batch with its members' states, or `undefined`. */
  async findBatch(id: string): Promise<BatchDetail | undefined> {
    let status: BatchStatus | undefined
    try {
      status = await this.manager.findBatch(id)
    } catch {
      throw new QueueDashboardError('queue_dashboard_unavailable', 'This app has no batch store.')
    }
    if (status === undefined) return undefined
    const tables = this.#batchTables()
    if (tables === undefined)
      return {
        status,
        members: {
          pending: status.pending,
          done: status.total - status.pending - status.failed,
          failed: status.failed,
          sample: [],
        },
      }
    const db = this.#db()
    const counts = await db.run(sql`SELECT state, COUNT(*) AS n FROM ${sql.id(tables.members)}
      WHERE batch_id = ${id} GROUP BY state`)
    const byState = new Map(counts.rows.map((row) => [str(row['state']), num(row['n'])]))
    const sample = await db.run(sql`SELECT job_id, state FROM ${sql.id(tables.members)}
      WHERE batch_id = ${id} ORDER BY job_id LIMIT 100`)
    return {
      status,
      members: {
        pending: byState.get('pending') ?? 0,
        done: byState.get('done') ?? 0,
        failed: byState.get('failed') ?? 0,
        sample: sample.rows.map((row) => ({ jobId: str(row['job_id']), state: str(row['state']) })),
      },
    }
  }
}

/** A `failed_jobs` row as a {@link FailedJob} (the framework's own shape). */
function toFailedJob(row: Readonly<Record<string, unknown>>): FailedJob {
  let error: FailedJobError = { name: 'Error', message: str(row['exception']) }
  try {
    const parsed: unknown = JSON.parse(str(row['exception']))
    const fields = record(parsed)
    if (typeof fields['message'] === 'string')
      error = {
        name: text(fields['name'], 'Error'),
        message: fields['message'],
        ...(typeof fields['code'] === 'string' ? { code: fields['code'] } : {}),
        ...(typeof fields['stack'] === 'string' ? { stack: fields['stack'] } : {}),
      }
  } catch {
    // An exception column written by something else: keep its text as the message.
  }
  return {
    id: str(row['id']),
    connection: str(row['connection']),
    queue: str(row['queue']),
    job: str(row['job']),
    payload: str(row['payload']),
    error,
    failedAt: num(row['failed_at']),
  }
}
