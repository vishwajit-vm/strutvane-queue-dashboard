/**
 * The overview: live queue sizes plus metrics over a window, per queue and per job, and a
 * throughput series for the chart.
 *
 * - **Throughput** is jobs finished (processed + failed) per minute over the window.
 * - **Failure rate** is failed / (processed + failed): attempts that failed for good, not
 *   retried attempts (those count as `released`).
 * - **Runtime** percentiles come from the histograms (`histogram.ts`), the average from the sums.
 * - **Wait time** is live: how long the longest-waiting runnable job has been available
 *   (database connections). Queue events don't carry a job's wait yet (see NEXT.md: a proposed
 *   RFC-0006 §12 amendment adds `waitMs` to `queue.job.processing`).
 *
 * @module
 */
import { addHistogram, emptyHistogram, percentile } from '../metrics/histogram.ts'
import type { MetricsTotals, SeriesPoint } from '../metrics/store.ts'
import type { QueueSnapshot } from './source.ts'

/**
 * Runtime statistics, in milliseconds.
 *
 * @example
 * const runtime: RuntimeStats = { avg: 12, p50: 10, p95: 40, p99: 90, max: 120 }
 */
export interface RuntimeStats {
  readonly avg: number | undefined
  readonly p50: number | undefined
  readonly p95: number | undefined
  readonly p99: number | undefined
  readonly max: number | undefined
}

/**
 * Counts and rates over the window.
 *
 * @example
 * const counts: WindowCounts = { queued: 3, processed: 2, failed: 1, released: 0, throughputPerMinute: 0.2, failureRate: 0.33, runtime }
 */
export interface WindowCounts {
  readonly queued: number
  readonly processed: number
  readonly failed: number
  readonly released: number
  readonly throughputPerMinute: number
  /** 0 to 1; `undefined` when nothing finished. */
  readonly failureRate: number | undefined
  readonly runtime: RuntimeStats
}

/** One queue's row on the overview. */
export interface QueueOverview extends WindowCounts {
  readonly connection: string
  readonly queue: string
  readonly pending: number | undefined
  readonly delayed: number | undefined
  readonly reserved: number | undefined
  /** How long the longest-waiting runnable job has waited, ms (database connections). */
  readonly waitMs: number | undefined
}

/** One job's row on the overview. */
export interface JobOverview extends WindowCounts {
  readonly connection: string
  readonly queue: string
  readonly job: string
}

/** The overview. */
export interface Overview {
  readonly since: number
  readonly now: number
  readonly totals: WindowCounts
  readonly queues: readonly QueueOverview[]
  readonly jobs: readonly JobOverview[]
  readonly series: readonly SeriesPoint[]
}

function counts(rows: readonly MetricsTotals[], minutes: number): WindowCounts {
  const histogram = emptyHistogram()
  let queued = 0
  let processed = 0
  let failed = 0
  let released = 0
  let runtimeTotal = 0
  let runtimeMax = 0
  for (const row of rows) {
    queued += row.queued
    processed += row.processed
    failed += row.failed
    released += row.released
    runtimeTotal += row.runtimeTotal
    runtimeMax = Math.max(runtimeMax, row.runtimeMax)
    addHistogram(histogram, row.histogram)
  }
  const finished = processed + failed
  return {
    queued,
    processed,
    failed,
    released,
    throughputPerMinute: round(finished / Math.max(1, minutes)),
    failureRate: finished === 0 ? undefined : round(failed / finished, 4),
    runtime: {
      avg: processed === 0 ? undefined : Math.round(runtimeTotal / processed),
      p50: percentile(histogram, 50, runtimeMax),
      p95: percentile(histogram, 95, runtimeMax),
      p99: percentile(histogram, 99, runtimeMax),
      max: processed === 0 ? undefined : runtimeMax,
    },
  }
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Down-sample a per-minute series to at most `points` points (sums per slot), with empty slots
 * filled with zeros so the chart's x-axis is even.
 *
 * @example
 * resample(series, since, now, 60)
 */
export function resample(
  series: readonly SeriesPoint[],
  since: number,
  now: number,
  points: number,
): readonly SeriesPoint[] {
  const span = Math.max(1, now - since)
  const slot = Math.max(60_000, Math.ceil(span / points / 60_000) * 60_000)
  const start = Math.floor(since / slot) * slot
  const count = Math.min(points + 1, Math.ceil((now - start) / slot) + 1)
  const out = Array.from({ length: Math.max(1, count) }, (_unused, index) => ({
    bucketAt: start + index * slot,
    queued: 0,
    processed: 0,
    failed: 0,
  }))
  for (const point of series) {
    const index = Math.floor((point.bucketAt - start) / slot)
    const target = out[index]
    if (target === undefined) continue
    target.queued += point.queued
    target.processed += point.processed
    target.failed += point.failed
  }
  return out
}

/**
 * Build the overview.
 *
 * @example
 * buildOverview({ since, now, snapshot, totals, series })
 */
export function buildOverview(input: {
  readonly since: number
  readonly now: number
  readonly snapshot: readonly QueueSnapshot[]
  readonly totals: readonly MetricsTotals[]
  readonly series: readonly SeriesPoint[]
}): Overview {
  const minutes = Math.max(1, (input.now - input.since) / 60_000)
  const key = (connection: string, queue: string): string => `${connection}\u0000${queue}`
  const byQueue = new Map<string, MetricsTotals[]>()
  for (const row of input.totals) {
    const list = byQueue.get(key(row.connection, row.queue)) ?? []
    list.push(row)
    byQueue.set(key(row.connection, row.queue), list)
  }
  const snapshots = new Map(input.snapshot.map((s) => [key(s.connection, s.queue), s]))
  const names = new Set([...byQueue.keys(), ...snapshots.keys()])
  const queues: QueueOverview[] = [...names].sort().map((name) => {
    const snapshot = snapshots.get(name)
    const rows = byQueue.get(name) ?? []
    const [connection = '', queue = ''] = name.split('\u0000')
    return {
      connection,
      queue,
      pending: snapshot?.pending,
      delayed: snapshot?.delayed,
      reserved: snapshot?.reserved,
      waitMs:
        snapshot?.oldestPendingAt === undefined
          ? undefined
          : Math.max(0, input.now - snapshot.oldestPendingAt),
      ...counts(rows, minutes),
    }
  })
  const jobs: JobOverview[] = input.totals
    .map((row) => ({
      connection: row.connection,
      queue: row.queue,
      job: row.job,
      ...counts([row], minutes),
    }))
    .sort((a, b) => b.processed + b.failed - (a.processed + a.failed) || a.job.localeCompare(b.job))
    .slice(0, 50)
  return {
    since: input.since,
    now: input.now,
    totals: counts(input.totals, minutes),
    queues,
    jobs,
    series: resample(input.series, input.since, input.now, 60),
  }
}
