/**
 * The database metrics store on every engine (no mocks for SQL): upserts that add up across
 * flushes and processes, histogram sums, the max, filters, newest-first paging, worker heartbeats
 * replaced in place, pruning, and the shipped migration creating the same tables.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayInSandbox, runMigrations } from '@strutvane/framework/database'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MIGRATION_FILE_NAME, MIGRATION_SOURCE } from '../src/install/stubs.ts'
import { bucketOf, emptyHistogram } from '../src/metrics/histogram.ts'
import {
  DatabaseMetricsStore,
  type MetricsDelta,
  metricsKey,
  type RecentJob,
} from '../src/metrics/store.ts'
import { createDashboardTables, DASHBOARD_TABLES } from '../src/metrics/tables.ts'
import { tempDir } from './helpers/app.ts'
import { ENGINES, engineTitle, type OpenDatabase } from './helpers/engines.ts'

const T0 = Date.UTC(2026, 10, 29, 10, 0, 0)

function delta(
  partial: Partial<MetricsDelta> & { durations?: readonly number[] } = {},
): MetricsDelta {
  const histogram = emptyHistogram()
  let runtimeTotal = 0
  let runtimeMax = 0
  for (const ms of partial.durations ?? []) {
    histogram[bucketOf(ms)] = (histogram[bucketOf(ms)] ?? 0) + 1
    runtimeTotal += ms
    runtimeMax = Math.max(runtimeMax, ms)
  }
  return {
    bucketAt: T0,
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

const recent = (id: string, at: number, status: RecentJob['status'] = 'processed'): RecentJob => ({
  id,
  jobId: `job-${id}`,
  connection: 'database',
  queue: 'default',
  job: 'send-mail',
  status,
  attempt: 1,
  durationMs: 12,
  ...(status === 'failed' ? { errorCode: 'boom' } : {}),
  recordedAt: at,
})

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `DatabaseMetricsStore on ${engineTitle(engine)}`,
    () => {
      let db: OpenDatabase
      let store: DatabaseMetricsStore
      beforeEach(async () => {
        db = await engine.open()
        await createDashboardTables(db.connection)
        // Twice is harmless (apps without migrations call it at start-up).
        await createDashboardTables(db.connection)
        store = new DatabaseMetricsStore(() => db.connection)
      })
      afterEach(async () => {
        await db.close()
      })

      it('adds deltas for the same minute together and keeps the max', async () => {
        await store.write({
          metrics: [delta({ durations: [10, 20], queued: 3 })],
          jobs: [],
          workers: [],
        })
        await store.write({
          metrics: [delta({ durations: [500], failed: 1, released: 2 })],
          jobs: [],
          workers: [],
        })
        await store.write({
          metrics: [
            delta({ bucketAt: T0 + 60_000, durations: [5] }),
            delta({ queue: 'mail', job: 'digest', queued: 1 }),
          ],
          jobs: [],
          workers: [],
        })
        const totals = await store.totals({ since: T0 })
        const mail = totals.find((row) => row.job === 'send-mail')
        expect(mail).toMatchObject({
          queued: 3,
          processed: 4,
          failed: 1,
          released: 2,
          runtimeTotal: 535,
          runtimeMax: 500,
        })
        expect(mail?.histogram[bucketOf(10)]).toBe(1)
        expect(mail?.histogram[bucketOf(500)]).toBe(1)
        expect(mail?.histogram[bucketOf(5)]).toBe(1)
        expect(await store.totals({ since: T0, queue: 'mail' })).toHaveLength(1)
        expect(await store.totals({ since: T0, connection: 'redis' })).toEqual([])
        expect(await store.totals({ since: T0 + 120_000 })).toEqual([])
        const series = await store.series({ since: T0, queue: 'default' })
        expect(series).toEqual([
          { bucketAt: T0, queued: 3, processed: 3, failed: 1 },
          { bucketAt: T0 + 60_000, queued: 0, processed: 1, failed: 0 },
        ])
      })

      it('is all-or-nothing per flush', async () => {
        await expect(
          store.write({
            metrics: [delta({ durations: [1] })],
            jobs: [recent('dup', T0), recent('dup', T0 + 1)],
            workers: [],
          }),
        ).rejects.toThrow()
        expect(await store.totals({ since: 0 })).toEqual([])
        expect(await store.recent({ limit: 10 })).toEqual([])
        // An empty write touches nothing.
        await store.write({ metrics: [], jobs: [], workers: [] })
      })

      it("pages recent jobs newest first with filters, and finds a job's history", async () => {
        await store.write({
          metrics: [],
          jobs: [
            recent('a', T0),
            recent('b', T0 + 1),
            recent('c', T0 + 1, 'failed'),
            recent('d', T0 + 2),
          ],
          workers: [],
        })
        const first = await store.recent({ limit: 2 })
        expect(first.map((r) => r.id)).toEqual(['d', 'c'])
        const last = first.at(-1)
        const second = await store.recent({
          limit: 5,
          ...(last === undefined ? {} : { after: { t: last.recordedAt, id: last.id } }),
        })
        expect(second.map((r) => r.id)).toEqual(['b', 'a'])
        expect((await store.recent({ limit: 5, status: 'failed' }))[0]).toMatchObject({
          id: 'c',
          errorCode: 'boom',
          attempt: 1,
          durationMs: 12,
        })
        expect(await store.recent({ limit: 5, connection: 'x', queue: 'y', job: 'z' })).toEqual([])
        expect((await store.history('job-a')).map((r) => r.id)).toEqual(['a'])
      })

      it('replaces worker heartbeats in place and lists recent ones', async () => {
        const beat = {
          id: 'w1',
          host: 'h',
          pid: 1,
          connection: 'database',
          queues: 'default',
          status: 'running' as const,
          startedAt: T0,
          lastSeenAt: T0,
          processed: 1,
          failed: 0,
        }
        await store.write({ metrics: [], jobs: [], workers: [beat] })
        await store.write({
          metrics: [],
          jobs: [],
          workers: [
            { ...beat, status: 'idle', lastSeenAt: T0 + 5_000, processed: 9, lastError: 'e' },
          ],
        })
        expect(await store.workers(T0)).toEqual([
          { ...beat, status: 'idle', lastSeenAt: T0 + 5_000, processed: 9, lastError: 'e' },
        ])
        expect(await store.workers(T0 + 10_000)).toEqual([])
      })

      it('prunes each table by its own cut-off', async () => {
        await store.write({
          metrics: [delta({ durations: [1] }), delta({ bucketAt: T0 + 120_000, durations: [1] })],
          jobs: [recent('old', T0), recent('new', T0 + 120_000)],
          workers: [
            {
              id: 'w',
              host: 'h',
              pid: 1,
              connection: 'c',
              queues: 'q',
              status: 'stopped',
              startedAt: T0,
              lastSeenAt: T0,
              processed: 0,
              failed: 0,
            },
          ],
        })
        expect(
          await store.prune({ metrics: T0 + 60_000, jobs: T0 + 60_000, workers: T0 + 1 }),
        ).toEqual({ metrics: 1, jobs: 1, workers: 1 })
        expect((await store.totals({ since: 0 })).map((r) => r.processed)).toEqual([1])
      })

      it('hashes the metrics key so long names always fit', async () => {
        const long = delta({
          connection: 'c'.repeat(64),
          queue: 'q'.repeat(64),
          job: 'j'.repeat(128),
          durations: [1],
        })
        expect(metricsKey(long)).toHaveLength(64)
        await store.write({ metrics: [long, long], jobs: [], workers: [] })
        expect((await store.totals({ since: 0 }))[0]?.processed).toBe(2)
      })
    },
  )
}

describe('the shipped migration', () => {
  it('creates the same tables through the real migrator (SQLite)', async () => {
    const engine = ENGINES[0]
    if (engine === undefined) throw new Error('no engine')
    const db = await engine.open()
    try {
      const root = tempDir('qd-mig-')
      const dir = join(root, 'database', 'migrations')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, MIGRATION_FILE_NAME), MIGRATION_SOURCE)
      const replay = await replayInSandbox(dir, { timeoutMs: 120_000 })
      await runMigrations(db.connection, replay)
      const store = new DatabaseMetricsStore(() => db.connection)
      await store.write({
        metrics: [delta({ durations: [3] })],
        jobs: [recent('m', T0)],
        workers: [],
      })
      expect((await store.totals({ since: 0 }))[0]?.processed).toBe(1)
      // The DDL helper is a no-op on top of the migration.
      await createDashboardTables(db.connection)
      expect(Object.values(DASHBOARD_TABLES)).toHaveLength(3)
    } finally {
      await db.close()
    }
  })
})
