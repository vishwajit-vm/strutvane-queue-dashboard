/**
 * Histograms, percentiles and the overview's arithmetic: throughput, failure rate, runtime
 * statistics, live wait, merging snapshots with metrics, and the series resampling.
 */
import { describe, expect, it } from 'vitest'
import { buildOverview, resample } from '../src/data/overview.ts'
import {
  addHistogram,
  BUCKET_BOUNDS_MS,
  BUCKET_COUNT,
  bucketOf,
  emptyHistogram,
  percentile,
} from '../src/metrics/histogram.ts'
import type { MetricsTotals } from '../src/metrics/store.ts'

function totals(
  partial: Partial<MetricsTotals> & { durations?: readonly number[] },
): MetricsTotals {
  const histogram = emptyHistogram()
  let runtimeTotal = 0
  let runtimeMax = 0
  for (const ms of partial.durations ?? []) {
    histogram[bucketOf(ms)] = (histogram[bucketOf(ms)] ?? 0) + 1
    runtimeTotal += ms
    runtimeMax = Math.max(runtimeMax, ms)
  }
  return {
    connection: 'database',
    queue: 'default',
    job: 'send-mail',
    queued: 0,
    processed: partial.durations?.length ?? 0,
    failed: 0,
    released: 0,
    runtimeTotal,
    runtimeMax,
    histogram,
    ...partial,
  }
}

describe('histogram', () => {
  it('puts durations in the right bucket, bad values in the first', () => {
    expect(BUCKET_COUNT).toBe(BUCKET_BOUNDS_MS.length + 1)
    expect(bucketOf(0)).toBe(0)
    expect(bucketOf(-5)).toBe(0)
    expect(bucketOf(Number.NaN)).toBe(0)
    expect(bucketOf(5)).toBe(0)
    expect(bucketOf(6)).toBe(1)
    expect(bucketOf(42)).toBe(3)
    expect(bucketOf(1_000_000)).toBe(BUCKET_COUNT - 1)
  })

  it('adds histograms', () => {
    const a = emptyHistogram()
    a[2] = 3
    const b = emptyHistogram()
    b[2] = 1
    b[5] = 2
    addHistogram(a, b)
    expect(a[2]).toBe(4)
    expect(a[5]).toBe(2)
  })

  it('estimates percentiles within the bucket width, capped by the max', () => {
    const counts = emptyHistogram()
    // 100 jobs: 90 around 20 ms (bucket ≤ 25), 10 around 900 ms (bucket ≤ 1000).
    counts[bucketOf(20)] = 90
    counts[bucketOf(900)] = 10
    const p50 = percentile(counts, 50, 950)
    const p95 = percentile(counts, 95, 950)
    expect(p50).toBeGreaterThan(10)
    expect(p50).toBeLessThanOrEqual(25)
    expect(p95).toBeGreaterThan(500)
    expect(p95).toBeLessThanOrEqual(950)
    expect(percentile(emptyHistogram(), 95, 0)).toBeUndefined()
    const overflow = emptyHistogram()
    overflow[BUCKET_COUNT - 1] = 1
    expect(percentile(overflow, 99, 400_000)).toBeLessThanOrEqual(400_000)
    expect(percentile(counts, 150, 950)).toBeLessThanOrEqual(950)
  })
})

describe('buildOverview', () => {
  const now = 1_800_000_000_000
  const since = now - 3_600_000

  it('computes throughput, failure rate and runtime per queue, job and in total', () => {
    const overview = buildOverview({
      since,
      now,
      snapshot: [
        {
          connection: 'database',
          queue: 'default',
          pending: 4,
          delayed: 1,
          reserved: 2,
          oldestPendingAt: now - 30_000,
        },
      ],
      totals: [
        totals({ durations: [10, 20, 30, 40], failed: 1, queued: 6 }),
        totals({ job: 'charge-card', durations: [], failed: 3 }),
        totals({ queue: 'mail', job: 'digest', durations: [200] }),
      ],
      series: [{ bucketAt: since + 60_000, queued: 6, processed: 5, failed: 4 }],
    })
    expect(overview.totals.processed).toBe(5)
    expect(overview.totals.failed).toBe(4)
    expect(overview.totals.failureRate).toBeCloseTo(4 / 9, 3)
    expect(overview.totals.throughputPerMinute).toBeCloseTo(9 / 60, 2)
    expect(overview.totals.runtime.max).toBe(200)
    expect(overview.totals.runtime.avg).toBe(60)
    const queue = overview.queues.find((q) => q.queue === 'default')
    expect(queue).toMatchObject({
      pending: 4,
      delayed: 1,
      reserved: 2,
      waitMs: 30_000,
      processed: 4,
      failed: 4,
    })
    const mail = overview.queues.find((q) => q.queue === 'mail')
    expect(mail?.pending).toBeUndefined()
    expect(overview.jobs[0]?.job).toBe('send-mail')
    expect(overview.jobs.find((j) => j.job === 'charge-card')?.runtime.avg).toBeUndefined()
    expect(overview.series.length).toBeGreaterThan(1)
  })

  it('reports queues with only a live snapshot and an empty window', () => {
    const overview = buildOverview({
      since,
      now,
      snapshot: [{ connection: 'redis', queue: 'default', pending: 7 }],
      totals: [],
      series: [],
    })
    expect(overview.queues).toEqual([
      expect.objectContaining({
        connection: 'redis',
        pending: 7,
        waitMs: undefined,
        failureRate: undefined,
      }),
    ])
    expect(overview.totals.runtime).toEqual({
      avg: undefined,
      p50: undefined,
      p95: undefined,
      p99: undefined,
      max: undefined,
    })
  })

  it('resamples a series into even slots with zeros where nothing happened', () => {
    const points = resample(
      [
        { bucketAt: since, queued: 1, processed: 1, failed: 0 },
        { bucketAt: since + 59 * 60_000, queued: 2, processed: 2, failed: 1 },
        { bucketAt: since - 10 * 3_600_000, queued: 9, processed: 9, failed: 9 },
      ],
      since,
      now,
      30,
    )
    expect(points.length).toBeLessThanOrEqual(31)
    expect(points.reduce((sum, p) => sum + p.processed, 0)).toBe(3)
    expect(points.some((p) => p.processed === 0)).toBe(true)
    expect(resample([], now, now, 60).length).toBeGreaterThanOrEqual(1)
  })
})
