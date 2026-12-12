/**
 * The metrics recorder: counts per minute, queue and job; recent outcomes; worker heartbeats; and
 * the failure rules (it never throws into the queue, a failed write keeps the data within bounds,
 * warnings are throttled, timers don't keep the process alive, pruning by retention).
 */
import type { QueueEvent } from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import { bucketOf } from '../src/metrics/histogram.ts'
import { MetricsRecorder } from '../src/metrics/recorder.ts'
import {
  MemoryMetricsStore,
  type MetricsDelta,
  type MetricsStore,
  type RecentJob,
  type WorkerBeat,
} from '../src/metrics/store.ts'
import { MemoryLogger, StepClock } from './helpers/app.ts'

const T0 = Date.UTC(2026, 10, 29, 10, 0, 0)

function event(type: QueueEvent['type'], extra: Partial<QueueEvent> = {}): QueueEvent {
  return {
    type,
    at: T0,
    connection: 'database',
    queue: 'default',
    job: 'send-mail',
    jobId: 'j1',
    ...extra,
  }
}

function setup(
  store: MetricsStore = new MemoryMetricsStore(),
  options: Partial<ConstructorParameters<typeof MetricsRecorder>[0]> = {},
) {
  const clock = new StepClock(T0)
  const logger = new MemoryLogger()
  const recorder = new MetricsRecorder({
    store,
    logger,
    now: () => clock.now(),
    host: 'test-host',
    pid: 42,
    ...options,
  })
  return { recorder, store, clock, logger }
}

/** A store that records writes and can be told to fail. */
class FlakyStore extends MemoryMetricsStore {
  failing = true
  writes = 0
  prunes = 0
  override async write(batch: {
    metrics: readonly MetricsDelta[]
    jobs: readonly RecentJob[]
    workers: readonly WorkerBeat[]
  }): Promise<void> {
    this.writes++
    if (this.failing)
      throw Object.assign(new Error('no such table: queue_dashboard_metrics password=x'), {
        code: 'SQLITE_ERROR',
      })
    await super.write(batch)
  }
  override async prune(before: { metrics: number; jobs: number; workers: number }) {
    this.prunes++
    return super.prune(before)
  }
}

describe('MetricsRecorder', () => {
  it('counts queued, processed, failed and released per minute, queue and job', async () => {
    const { recorder, store } = setup()
    recorder.listener(event('queue.job.queued'))
    recorder.listener(event('queue.job.queued', { jobId: 'j2' }))
    recorder.listener(event('queue.job.processing', { attempt: 1 }))
    recorder.listener(event('queue.job.processed', { attempt: 1, durationMs: 42 }))
    recorder.listener(
      event('queue.job.released', {
        jobId: 'j2',
        attempt: 1,
        delaySeconds: 10,
        errorCode: 'smtp_busy',
      }),
    )
    recorder.listener(
      event('queue.job.failed', { jobId: 'j2', attempt: 2, errorCode: 'smtp_refused' }),
    )
    recorder.listener(event('queue.job.processed', { at: T0 + 61_000, durationMs: 2_000 }))
    recorder.listener(event('queue.job.queued', { queue: 'mail', job: 'digest' }))
    await recorder.flush()
    const totals = await store.totals({ since: 0 })
    const mail = totals.find((row) => row.job === 'send-mail')
    expect(mail).toMatchObject({
      queued: 2,
      processed: 2,
      failed: 1,
      released: 1,
      runtimeTotal: 2042,
      runtimeMax: 2000,
    })
    expect(mail?.histogram[bucketOf(42)]).toBe(1)
    expect(totals.find((row) => row.job === 'digest')?.queued).toBe(1)
    const series = await store.series({ since: 0, queue: 'default' })
    expect(series.map((p) => p.bucketAt)).toEqual([T0, T0 + 60_000])
  })

  it('keeps recent outcomes with ids, names, timings and codes only', async () => {
    const { recorder, store } = setup()
    recorder.listener(event('queue.job.processed', { durationMs: 7, attempt: 1 }))
    recorder.listener(event('queue.job.failed', { errorCode: 'boom', attempt: 3 }))
    recorder.listener(event('queue.job.skipped', { reason: 'already completed' }))
    const { jobId: _noId, ...lockHeld } = event('queue.job.skipped', { reason: 'unique lock held' })
    recorder.listener(lockHeld)
    await recorder.flush()
    const recent = await store.recent({ limit: 10 })
    expect(recent.map((r) => r.status).sort()).toEqual(['failed', 'processed', 'skipped'])
    expect(recent.find((r) => r.status === 'failed')).toMatchObject({
      jobId: 'j1',
      errorCode: 'boom',
      attempt: 3,
    })
    expect((await store.history('j1')).length).toBe(3)
    expect(Object.keys(recent[0] ?? {}).sort()).not.toContain('data')
  })

  it('can skip recent outcomes', async () => {
    const { recorder, store } = setup(new MemoryMetricsStore(), { recordRecent: false })
    recorder.listener(event('queue.job.processed', { durationMs: 7 }))
    await recorder.flush()
    expect(await store.recent({ limit: 10 })).toEqual([])
  })

  it('beats for each worker of the process and writes the final state once', async () => {
    const { recorder, store, clock } = setup()
    recorder.listener(event('queue.worker.started', { reason: 'default,mail' }))
    recorder.listener(event('queue.job.processing'))
    recorder.listener(event('queue.job.processed', { durationMs: 5 }))
    recorder.listener(event('queue.job.failed', { errorCode: 'x_failed' }))
    recorder.listener(event('queue.worker.error', { errorCode: 'db_down' }))
    recorder.listener(event('queue.worker.idle'))
    await recorder.flush()
    let beats = await store.workers(0)
    expect(beats).toEqual([
      expect.objectContaining({
        host: 'test-host',
        pid: 42,
        queues: 'default,mail',
        status: 'idle',
        processed: 1,
        failed: 1,
        lastError: 'db_down',
        lastSeenAt: T0,
      }),
    ])
    clock.advance(5_000)
    recorder.listener(event('queue.worker.stopping', { reason: 'stopped' }))
    await recorder.flush()
    beats = await store.workers(0)
    expect(beats[0]).toMatchObject({ status: 'stopped', lastSeenAt: T0 + 5_000 })
    clock.advance(5_000)
    await recorder.flush()
    // The stopped worker is no longer beating.
    expect((await store.workers(0))[0]?.lastSeenAt).toBe(T0 + 5_000)
    // Events for a connection with no worker in this process are ignored for heartbeats.
    recorder.listener(event('queue.worker.idle', { connection: 'other' }))
    recorder.listener(event('queue.job.processed', { connection: 'other', durationMs: 1 }))
    recorder.listener(event('queue.batch.finished', { batchId: 'b1', reason: 'succeeded' }))
    await recorder.flush()
    expect(await store.workers(0)).toHaveLength(1)
  })

  it('writes the stopped beat of a worker that stops while a write is in flight', async () => {
    // A store whose first write waits until the test releases it.
    let release: () => void = () => undefined
    class SlowStore extends MemoryMetricsStore {
      #first = true
      override async write(batch: {
        metrics: readonly MetricsDelta[]
        jobs: readonly RecentJob[]
        workers: readonly WorkerBeat[]
      }): Promise<void> {
        if (this.#first) {
          this.#first = false
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        await super.write(batch)
      }
    }
    const { recorder, store } = setup(new SlowStore())
    recorder.listener(event('queue.worker.started', { reason: 'default' }))
    recorder.listener(event('queue.job.processed', { durationMs: 5 }))
    const inFlight = recorder.flush() // snapshot: running, processed 1
    recorder.listener(event('queue.job.processed', { durationMs: 5 }))
    recorder.listener(event('queue.worker.stopping', { reason: 'stopped' }))
    const followUp = recorder.flush() // must write the final state after the first write
    release()
    await Promise.all([inFlight, followUp])
    expect((await store.workers(0))[0]).toMatchObject({ status: 'stopped', processed: 2 })
  })

  it('never throws into the queue, even on a malformed event', () => {
    const { recorder, logger } = setup()
    expect(() => recorder.listener(null as unknown as QueueEvent)).not.toThrow()
    expect(logger.entries.some((e) => e.level === 'warn')).toBe(true)
    // Events without queue or job still count, under "(unknown)".
    recorder.listener({ type: 'queue.job.queued', at: T0, connection: 'database' })
  })

  it('keeps data through a failed write, retries it, and warns at most once a minute without the message', async () => {
    const store = new FlakyStore()
    const { recorder, logger, clock } = setup(store)
    recorder.listener(event('queue.job.processed', { durationMs: 10 }))
    await recorder.flush()
    recorder.listener(event('queue.job.processed', { durationMs: 20 }))
    await recorder.flush()
    const warnings = logger.entries.filter((e) => e.level === 'warn')
    expect(warnings).toHaveLength(1)
    expect(logger.dump()).not.toContain('password')
    expect(logger.dump()).toContain('SQLITE_ERROR')
    store.failing = false
    clock.advance(1000)
    await recorder.flush()
    const [row] = await store.totals({ since: 0 })
    expect(row).toMatchObject({ processed: 2, runtimeTotal: 30, runtimeMax: 20 })
    expect((await store.recent({ limit: 10 })).length).toBe(2)
  })

  it('bounds its buffers and says how much it dropped', async () => {
    const store = new FlakyStore()
    const { recorder, logger } = setup(store, { maxKeys: 3, maxRecent: 2 })
    for (let i = 0; i < 5; i++)
      recorder.listener(
        event('queue.job.processed', { job: `job-${i}`, jobId: `j${i}`, durationMs: 1 }),
      )
    await recorder.flush()
    for (let i = 5; i < 8; i++)
      recorder.listener(
        event('queue.job.processed', { job: `job-${i}`, jobId: `j${i}`, durationMs: 1 }),
      )
    store.failing = false
    await recorder.flush()
    expect((await store.totals({ since: 0 })).length).toBeLessThanOrEqual(3)
    expect((await store.recent({ limit: 10 })).length).toBeLessThanOrEqual(2)
    expect(logger.entries.some((e) => e.message.includes('dropped'))).toBe(true)
  })

  it('coalesces concurrent flushes into one follow-up write, prunes by retention at most hourly', async () => {
    const store = new FlakyStore()
    store.failing = false
    const { recorder, clock } = setup(store, {
      metricsRetentionMs: 60_000,
      jobsRetentionMs: 60_000,
    })
    recorder.listener(event('queue.job.processed', { durationMs: 1 }))
    const first = recorder.flush()
    // Recorded while the first write is in flight: a later flush must still write it.
    recorder.listener(event('queue.worker.started', { reason: 'default' }))
    await Promise.all([first, recorder.flush(), recorder.flush()])
    expect(store.writes).toBe(2)
    expect(await store.workers(0)).toHaveLength(1)
    expect(store.prunes).toBe(1)
    clock.advance(10 * 60_000)
    await recorder.flush()
    expect(store.prunes).toBe(1)
    clock.advance(3_600_000)
    await recorder.flush()
    expect(store.prunes).toBe(2)
    expect(await store.totals({ since: 0 })).toEqual([])
    expect(await store.recent({ limit: 10 })).toEqual([])
  })

  it('logs a failed prune and goes on', async () => {
    class BadPrune extends MemoryMetricsStore {
      override async prune(): Promise<never> {
        throw new Error('locked')
      }
    }
    const { recorder, logger } = setup(new BadPrune())
    await recorder.flush()
    expect(logger.entries.some((e) => e.message.includes('pruned'))).toBe(true)
  })

  it("starts an unref'd timer once and writes what is left on stop", async () => {
    const { recorder, store } = setup(new MemoryMetricsStore(), { flushMs: 60_000 })
    recorder.start()
    recorder.start()
    recorder.listener(event('queue.job.queued'))
    await recorder.stop()
    expect((await store.totals({ since: 0 }))[0]?.queued).toBe(1)
    await recorder.stop()
  })

  it('writes on its timer', async () => {
    const { recorder, store } = setup(new MemoryMetricsStore(), { flushMs: 20 })
    recorder.start()
    recorder.listener(event('queue.job.queued'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    await recorder.stop()
    expect((await store.totals({ since: 0 }))[0]?.queued).toBe(1)
  })
})

describe('MemoryMetricsStore', () => {
  it('filters, orders and pages recent jobs newest first', async () => {
    const store = new MemoryMetricsStore({ maxJobs: 3 })
    const job = (id: string, at: number, status: RecentJob['status'] = 'processed'): RecentJob => ({
      id,
      jobId: id,
      connection: 'database',
      queue: 'default',
      job: 'send-mail',
      status,
      recordedAt: at,
    })
    await store.write({
      metrics: [],
      jobs: [job('a', 1), job('b', 2), job('c', 2, 'failed'), job('d', 3)],
      workers: [],
    })
    expect((await store.recent({ limit: 10 })).map((r) => r.id)).toEqual(['d', 'c', 'b'])
    expect((await store.recent({ limit: 10, status: 'failed' })).map((r) => r.id)).toEqual(['c'])
    expect((await store.recent({ limit: 10, after: { t: 2, id: 'c' } })).map((r) => r.id)).toEqual([
      'b',
    ])
    expect(await store.recent({ limit: 10, connection: 'x' })).toEqual([])
    expect(await store.recent({ limit: 10, queue: 'x' })).toEqual([])
    expect(await store.recent({ limit: 10, job: 'x' })).toEqual([])
    const pruned = await store.prune({ metrics: 0, jobs: 3, workers: 0 })
    expect(pruned.jobs).toBe(2)
  })
})
