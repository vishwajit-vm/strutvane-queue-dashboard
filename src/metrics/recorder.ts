/**
 * The metrics recorder: turns the queue's observability events (RFC-0006 §12) into the
 * dashboard's metrics, recent-job list and worker heartbeats.
 *
 * It runs in every process that boots the app: web servers record `queued`, workers record
 * `processing`, `processed`, `failed`, `released` and their own heartbeat. Events carry ids,
 * names, timings and error codes, never job data, so nothing the recorder writes holds a payload.
 *
 * **It must never hurt the queue.** So:
 * - `record()` only updates memory (a few map operations) and never throws.
 * - A timer (unref'd: it never keeps a process alive) writes everything every `flushMs` in one
 *   transaction. A write that fails puts the data back (bounded) and logs at most once a minute;
 *   the queue goes on.
 * - Buffers are bounded: past `maxKeys` metrics rows or `maxRecent` recent jobs the oldest are
 *   dropped, with a warning.
 * - `stop()` (the provider calls it on shutdown) writes what is left.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { Logger } from '@strutvane/framework/contracts'
import type { QueueEvent } from '@strutvane/framework/queue'
import { bucketOf, emptyHistogram } from './histogram.ts'
import type { MetricsDelta, MetricsStore, RecentJob, WorkerBeat } from './store.ts'

/** Recorder options. */
export interface RecorderOptions {
  readonly store: MetricsStore
  readonly logger: Logger
  /** The app clock (epoch ms). */
  readonly now: () => number
  /** How often buffered data is written. Default 5 s. */
  readonly flushMs?: number
  /** Metrics are counted per bucket of this size. Default 60 s. */
  readonly bucketMs?: number
  /** Keep metrics this long. Default 7 days. */
  readonly metricsRetentionMs?: number
  /** Keep recent jobs this long. Default 24 hours. */
  readonly jobsRetentionMs?: number
  /** Keep the heartbeat of a worker that stopped this long. Default 24 hours. */
  readonly workersRetentionMs?: number
  /** Prune at most this often per process. Default 1 hour. */
  readonly pruneEveryMs?: number
  /** Most metrics rows held in memory between writes. Default 5,000. */
  readonly maxKeys?: number
  /** Most recent jobs held in memory between writes. Default 5,000. */
  readonly maxRecent?: number
  /** Record recent job outcomes (the "completed" list). Default true. */
  readonly recordRecent?: boolean
  /** Host and pid shown for this process's workers. Default: the machine's. */
  readonly host?: string
  readonly pid?: number
}

interface MutableDelta {
  bucketAt: number
  connection: string
  queue: string
  job: string
  queued: number
  processed: number
  failed: number
  released: number
  runtimeTotal: number
  runtimeMax: number
  histogram: number[]
}

interface WorkerState {
  id: string
  connection: string
  queues: string
  status: WorkerBeat['status']
  startedAt: number
  processed: number
  failed: number
  lastError: string | undefined
  /** Written once more after it stopped, then dropped. */
  final: boolean
}

const MINUTE = 60_000
const HOUR: number = 60 * MINUTE
const DAY: number = 24 * HOUR

/** What a field read from an event becomes when the event lacks it. */
const UNKNOWN = '(unknown)'

/**
 * The recorder (see the module docs).
 *
 * @example
 * const recorder = new MetricsRecorder({ store, logger, now: () => clock.now() })
 * const stop = manager.listen(recorder.listener)
 * recorder.start()
 */
export class MetricsRecorder {
  readonly #store: MetricsStore
  readonly #logger: Logger
  readonly #now: () => number
  readonly #flushMs: number
  readonly #bucketMs: number
  readonly #retention: { metrics: number; jobs: number; workers: number }
  readonly #pruneEveryMs: number
  readonly #maxKeys: number
  readonly #maxRecent: number
  readonly #recordRecent: boolean
  readonly #host: string
  readonly #pid: number
  #metrics = new Map<string, MutableDelta>()
  #recent: RecentJob[] = []
  readonly #workers: WorkerState[] = []
  #timer: ReturnType<typeof setInterval> | undefined
  #flushing: Promise<void> | undefined
  #followUp: Promise<void> | undefined
  #lastPrune = Number.NEGATIVE_INFINITY
  #lastWarn = Number.NEGATIVE_INFINITY
  #dropped = 0

  /** The listener to hand to `QueueManager.listen`. */
  readonly listener: (event: QueueEvent) => void

  constructor(options: RecorderOptions) {
    this.#store = options.store
    this.#logger = options.logger
    this.#now = options.now
    this.#flushMs = options.flushMs ?? 5_000
    this.#bucketMs = options.bucketMs ?? MINUTE
    this.#retention = {
      metrics: options.metricsRetentionMs ?? 7 * DAY,
      jobs: options.jobsRetentionMs ?? DAY,
      workers: options.workersRetentionMs ?? DAY,
    }
    this.#pruneEveryMs = options.pruneEveryMs ?? HOUR
    this.#maxKeys = options.maxKeys ?? 5_000
    this.#maxRecent = options.maxRecent ?? 5_000
    this.#recordRecent = options.recordRecent ?? true
    this.#host = options.host ?? hostname()
    this.#pid = options.pid ?? process.pid
    this.listener = (event) => {
      try {
        this.record(event)
      } catch (error) {
        this.#warn('queue dashboard: an event could not be recorded', error)
      }
    }
  }

  /** Start the flush timer (unref'd). Calling it twice is harmless. */
  start(): void {
    if (this.#timer !== undefined) return
    this.#timer = setInterval(() => {
      void this.flush()
    }, this.#flushMs)
    this.#timer.unref()
  }

  /** Stop the timer and write what is left. */
  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
    await this.flush()
  }

  /**
   * Count one event (memory only).
   *
   * @example
   * recorder.record({ type: 'queue.job.processed', at, connection: 'database', queue: 'default', jobId, job: 'send-mail', durationMs: 12 })
   */
  record(event: QueueEvent): void {
    switch (event.type) {
      case 'queue.job.queued':
        this.#delta(event).queued++
        return
      case 'queue.job.processed': {
        const delta = this.#delta(event)
        const ms = Math.max(0, event.durationMs ?? 0)
        delta.processed++
        delta.runtimeTotal += ms
        delta.runtimeMax = Math.max(delta.runtimeMax, ms)
        const bucket = bucketOf(ms)
        delta.histogram[bucket] = (delta.histogram[bucket] ?? 0) + 1
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) {
          worker.processed++
          worker.status = 'running'
        }
        this.#remember(event, 'processed')
        return
      }
      case 'queue.job.failed': {
        this.#delta(event).failed++
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) {
          worker.failed++
          worker.lastError = event.errorCode
        }
        this.#remember(event, 'failed')
        return
      }
      case 'queue.job.released':
        this.#delta(event).released++
        this.#remember(event, 'released')
        return
      case 'queue.job.skipped':
        if (event.jobId !== undefined) this.#remember(event, 'skipped')
        return
      case 'queue.job.processing': {
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) worker.status = 'running'
        return
      }
      case 'queue.worker.started':
        this.#workers.push({
          id: randomUUID(),
          connection: event.connection,
          queues: event.reason ?? '',
          status: 'running',
          startedAt: event.at,
          processed: 0,
          failed: 0,
          lastError: undefined,
          final: false,
        })
        return
      case 'queue.worker.idle': {
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) worker.status = 'idle'
        return
      }
      case 'queue.worker.error': {
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) worker.lastError = event.errorCode
        return
      }
      case 'queue.worker.stopping': {
        const worker = this.#workerFor(event.connection)
        if (worker !== undefined) {
          worker.status = 'stopped'
          worker.final = true
        }
        return
      }
      default:
        // queue.batch.finished: batches are read from the batch tables.
        return
    }
  }

  /** The newest worker of this process on `connection` that is still running. */
  #workerFor(connection: string): WorkerState | undefined {
    for (let index = this.#workers.length - 1; index >= 0; index--) {
      const worker = this.#workers[index]
      if (worker !== undefined && worker.connection === connection && !worker.final) return worker
    }
    return undefined
  }

  #delta(event: QueueEvent): MutableDelta {
    const bucketAt = Math.floor(event.at / this.#bucketMs) * this.#bucketMs
    const queue = event.queue ?? UNKNOWN
    const job = event.job ?? UNKNOWN
    const key = `${bucketAt}\u0000${event.connection}\u0000${queue}\u0000${job}`
    let delta = this.#metrics.get(key)
    if (delta === undefined) {
      if (this.#metrics.size >= this.#maxKeys) {
        // Drop the oldest key (Map keeps insertion order) rather than grow without bound.
        const oldest = this.#metrics.keys().next().value
        if (oldest !== undefined) this.#metrics.delete(oldest)
        this.#dropped++
      }
      delta = {
        bucketAt,
        connection: event.connection,
        queue,
        job,
        queued: 0,
        processed: 0,
        failed: 0,
        released: 0,
        runtimeTotal: 0,
        runtimeMax: 0,
        histogram: emptyHistogram(),
      }
      this.#metrics.set(key, delta)
    }
    return delta
  }

  #remember(event: QueueEvent, status: RecentJob['status']): void {
    if (!this.#recordRecent || event.jobId === undefined) return
    if (this.#recent.length >= this.#maxRecent) {
      this.#recent.shift()
      this.#dropped++
    }
    this.#recent.push({
      id: randomUUID(),
      jobId: event.jobId,
      connection: event.connection,
      queue: event.queue ?? UNKNOWN,
      job: event.job ?? UNKNOWN,
      status,
      ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
      ...(event.durationMs === undefined ? {} : { durationMs: Math.max(0, event.durationMs) }),
      ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
      recordedAt: event.at,
    })
  }

  /**
   * Write everything buffered (and the heartbeats of this process's workers) now. Concurrent
   * calls share one write. Never throws.
   *
   * @example
   * await recorder.flush()
   */
  flush(): Promise<void> {
    const running = this.#flushing
    if (running === undefined) {
      const write = this.#write().finally(() => {
        this.#flushing = undefined
      })
      this.#flushing = write
      return write
    }
    // A write is in flight, but it took its snapshot before this call: what was recorded since
    // (a worker that just stopped, say) needs one more write. Callers during the same flight
    // share that follow-up, so a burst of flushes costs at most two writes.
    this.#followUp ??= running.then(() => {
      this.#followUp = undefined
      return this.flush()
    })
    return this.#followUp
  }

  async #write(): Promise<void> {
    const now = this.#now()
    if (this.#dropped > 0) {
      this.#logger.warn('queue dashboard: buffers were full; the oldest metrics were dropped', {
        dropped: this.#dropped,
      })
      this.#dropped = 0
    }
    const metrics = this.#metrics
    const recent = this.#recent
    this.#metrics = new Map()
    this.#recent = []
    // Only workers that were already final when this snapshot was taken have had their last
    // heartbeat in it. A worker that stops while this write is in flight is final by the time it
    // returns, but its "stopped" beat is not in this batch: it stays for the follow-up write.
    const finalInSnapshot = new Set(this.#workers.filter((worker) => worker.final))
    const beats: WorkerBeat[] = this.#workers.map((worker) => ({
      id: worker.id,
      host: this.#host,
      pid: this.#pid,
      connection: worker.connection,
      queues: worker.queues,
      status: worker.status,
      startedAt: worker.startedAt,
      lastSeenAt: now,
      processed: worker.processed,
      failed: worker.failed,
      ...(worker.lastError === undefined ? {} : { lastError: worker.lastError }),
    }))
    const deltas: MetricsDelta[] = [...metrics.values()]
    try {
      await this.#store.write({ metrics: deltas, jobs: recent, workers: beats })
      // A worker that stopped has had its last heartbeat written: forget it.
      for (let index = this.#workers.length - 1; index >= 0; index--) {
        const worker = this.#workers[index]
        if (worker !== undefined && finalInSnapshot.has(worker)) this.#workers.splice(index, 1)
      }
    } catch (error) {
      this.#restore(metrics, recent)
      this.#warn('queue dashboard: metrics could not be written; they are kept and retried', error)
      return
    }
    if (now - this.#lastPrune >= this.#pruneEveryMs) {
      this.#lastPrune = now
      try {
        await this.#store.prune({
          metrics: now - this.#retention.metrics,
          jobs: now - this.#retention.jobs,
          workers: now - this.#retention.workers,
        })
      } catch (error) {
        this.#warn('queue dashboard: old metrics could not be pruned', error)
      }
    }
  }

  /** Put back what a failed write took (merged with what arrived since), within the bounds. */
  #restore(metrics: Map<string, MutableDelta>, recent: RecentJob[]): void {
    for (const [key, delta] of metrics) {
      const newer = this.#metrics.get(key)
      if (newer === undefined) {
        if (this.#metrics.size < this.#maxKeys) this.#metrics.set(key, delta)
        else this.#dropped++
        continue
      }
      newer.queued += delta.queued
      newer.processed += delta.processed
      newer.failed += delta.failed
      newer.released += delta.released
      newer.runtimeTotal += delta.runtimeTotal
      newer.runtimeMax = Math.max(newer.runtimeMax, delta.runtimeMax)
      delta.histogram.forEach((count, index) => {
        newer.histogram[index] = (newer.histogram[index] ?? 0) + count
      })
    }
    const room = Math.max(0, this.#maxRecent - this.#recent.length)
    this.#dropped += Math.max(0, recent.length - room)
    this.#recent = [...recent.slice(Math.max(0, recent.length - room)), ...this.#recent]
  }

  /** Warn at most once a minute: a missing table must not flood the log. */
  #warn(message: string, error: unknown): void {
    const now = this.#now()
    if (now - this.#lastWarn < MINUTE) return
    this.#lastWarn = now
    this.#logger.warn(message, {
      error: error instanceof Error ? error.name : 'Error',
      code: errorCodeOf(error),
    })
  }
}

/** A thrown value's `code`, when it has a string one (never its message: it may quote data). */
function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code.slice(0, 128) : undefined
}
