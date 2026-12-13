/**
 * Runtime histograms: how long jobs take, kept as counts in fixed buckets.
 *
 * **Why buckets and not samples?** One row per processed job would grow with throughput (a busy
 * app runs millions of jobs a week). Counts per bucket are a fixed number of integer columns per
 * minute, connection, queue and job, which every engine can add to in one upsert. Percentiles are
 * then estimated from the buckets (linear inside the bucket), which is accurate to the bucket's
 * width: plenty for "p95 went from 200 ms to 4 s".
 *
 * @module
 */

/** Upper bounds of the buckets, in milliseconds; the last bucket is everything above. */
export const BUCKET_BOUNDS_MS: readonly number[] = Object.freeze([
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000,
])

/** The number of buckets (one more than the bounds: the overflow bucket). */
export const BUCKET_COUNT: number = BUCKET_BOUNDS_MS.length + 1

/**
 * The bucket index for a duration.
 *
 * @example
 * bucketOf(42) // 3 (≤ 50 ms)
 */
export function bucketOf(durationMs: number): number {
  const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  for (let index = 0; index < BUCKET_BOUNDS_MS.length; index++) {
    const bound = BUCKET_BOUNDS_MS[index]
    if (bound !== undefined && ms <= bound) return index
  }
  return BUCKET_BOUNDS_MS.length
}

/**
 * An empty histogram.
 *
 * @example
 * const counts = emptyHistogram() // 16 zeros
 */
export function emptyHistogram(): number[] {
  return Array.from({ length: BUCKET_COUNT }, () => 0)
}

/**
 * Add `other` into `into` (same length).
 *
 * @example
 * addHistogram(total, row)
 */
export function addHistogram(into: number[], other: readonly number[]): void {
  for (let index = 0; index < into.length; index++)
    into[index] = (into[index] ?? 0) + (other[index] ?? 0)
}

/**
 * Estimate the `p`-th percentile (0 < p ≤ 100) from bucket counts, interpolating linearly inside
 * the bucket. The overflow bucket is capped at `maxMs` (the largest duration seen). `undefined`
 * when the histogram is empty.
 *
 * @example
 * percentile(counts, 95, 1200) // e.g. 980
 */
export function percentile(
  counts: readonly number[],
  p: number,
  maxMs: number,
): number | undefined {
  const total = counts.reduce((sum, count) => sum + count, 0)
  if (total <= 0) return undefined
  const rank = (Math.min(100, Math.max(0, p)) / 100) * total
  let seen = 0
  for (let index = 0; index < counts.length; index++) {
    const count = counts[index] ?? 0
    if (count === 0) continue
    if (seen + count >= rank) {
      const lower = index === 0 ? 0 : (BUCKET_BOUNDS_MS[index - 1] ?? 0)
      const bound = BUCKET_BOUNDS_MS[index]
      const upper =
        bound === undefined ? Math.max(maxMs, lower) : Math.min(bound, Math.max(maxMs, lower))
      const within = (rank - seen) / count
      return Math.round(lower + (upper - lower) * within)
    }
    seen += count
  }
  return Math.round(maxMs)
}
