/**
 * End to end on every engine, with the local queue build: a real `Worker` works dispatched jobs
 * (some fail), the provider's recorder writes metrics to the real tables, and the dashboard shows
 * them; a retry from the dashboard runs the job again and the numbers follow. Also: the shipped
 * migration on a real app, and the recorder flushing on shutdown.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Actor } from '@strutvane/framework/contracts'
import { replayInSandbox, runMigrations } from '@strutvane/framework/database'
import { createQueueTables, Worker } from '@strutvane/framework/queue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import { MIGRATION_FILE_NAME, MIGRATION_SOURCE } from '../src/install/stubs.ts'
import { DatabaseMetricsStore } from '../src/metrics/store.ts'
import {
  ACTORS,
  ChargeCard,
  type DashboardApp,
  dashboardApp,
  permissionsFor,
  SendMail,
  TENANT_A,
  tempDir,
} from './helpers/app.ts'
import { ENGINES, engineTitle, type OpenDatabase } from './helpers/engines.ts'

const BASE = '/_strutvane/queues'
const ALL = ['queueDashboard.view', 'queueDashboard.manage', 'queueDashboard.payloads']

async function get(fixture: DashboardApp, path: string): Promise<Record<string, unknown>> {
  const response = await fixture.call(`${BASE}${path}`, { actor: ACTORS.platformAdmin })
  const body = (await response.json()) as Record<string, unknown>
  if (response.status !== 200)
    throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
  return body
}

async function act(
  fixture: DashboardApp,
  path: string,
  body: unknown,
  actor: Actor = ACTORS.platformAdmin,
): Promise<Response> {
  const session = (await (await fixture.call(`${BASE}/api/session`, { actor })).json()) as {
    csrf: string
  }
  return fixture.call(`${BASE}/api/${path}`, {
    method: 'POST',
    actor,
    headers: {
      'content-type': 'application/json',
      'x-queue-dashboard-csrf': session.csrf,
      origin: 'http://localhost',
    },
    body: JSON.stringify(body),
  })
}

/**
 * Works every queued job, then returns. The worker must stop because the queues are empty, never
 * for another reason: its memory guard (default 512 MB of resident set) stops it between jobs, and
 * a test process that has loaded PGlite and coverage can be above that on a CI runner, which made
 * it stop after one job there (and only there). The guard is the framework's production behaviour,
 * not what this suite tests, so it reads a fixed size here; the reason check makes any other early
 * stop fail with its cause instead of a wrong count later.
 */
async function runWorker(fixture: DashboardApp): Promise<void> {
  const worker = new Worker(fixture.manager, {
    connection: 'database',
    queues: ['default', 'mail'],
    stopWhenEmpty: true,
    memoryUsage: () => 0,
  })
  expect((await worker.run()).reason).toBe('empty')
}

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(`end to end on ${engineTitle(engine)}`, () => {
    let db: OpenDatabase
    beforeEach(async () => {
      db = await engine.open()
    })
    afterEach(async () => {
      await db.close()
    })

    it('dispatches, works, fails, records, shows and retries', async () => {
      const fixture = await dashboardApp({
        gate: platformGate(),
        permissions: permissionsFor({ 'ops-1': ALL }),
        connection: db.connection,
        settings: { redact: ['email'] },
      })
      for (let i = 0; i < 5; i++)
        await fixture.dispatch(SendMail.with({ to: `u${i}@example.test`, subject: `${i}` }))
      await fixture.dispatch(
        SendMail.with({ to: 'm@example.test', subject: 'mail' }).onQueue('mail'),
      )
      const failing = await fixture.dispatch(
        ChargeCard.with({ orderId: 'o1', email: 'ada@example.test' }),
        TENANT_A,
      )
      await fixture.dispatch(ChargeCard.with({ orderId: 'o2', email: 'bob@example.test' }))
      const before = (await get(fixture, '/api/overview'))['queues'] as Record<string, unknown>[]
      expect(before.find((q) => q['queue'] === 'default')).toMatchObject({ pending: 7 })

      await runWorker(fixture)
      await fixture.flush()

      const overview = await get(fixture, '/api/overview?window=1h')
      expect(overview['totals']).toMatchObject({ queued: 8, processed: 6, failed: 2 })
      expect((overview['totals'] as Record<string, number>)['failureRate']).toBeCloseTo(0.25, 3)
      const queues = overview['queues'] as Record<string, unknown>[]
      expect(queues.find((q) => q['queue'] === 'default')).toMatchObject({
        pending: 0,
        processed: 5,
        failed: 2,
      })
      expect(queues.find((q) => q['queue'] === 'mail')).toMatchObject({ processed: 1 })
      const runtime = (overview['totals'] as Record<string, Record<string, unknown>>)['runtime']
      expect(runtime?.['p95']).toEqual(expect.any(Number))

      // The worker reported in and stopped when the queues were empty.
      const workers = (await get(fixture, '/api/workers'))['workers'] as Record<string, unknown>[]
      expect(workers[0]).toMatchObject({
        connection: 'database',
        queues: 'default,mail',
        status: 'stopped',
        processed: 6,
        failed: 2,
      })

      // Completed and failed lists.
      const completed = (await get(fixture, '/api/completed?status=processed&limit=100'))[
        'items'
      ] as unknown[]
      expect(completed).toHaveLength(6)
      const failed = (await get(fixture, '/api/failed'))['items'] as Record<string, unknown>[]
      expect(failed.map((f) => f['job'])).toEqual(['charge-card', 'charge-card'])
      const detail = (await get(fixture, `/api/job?id=${failing}`))['job'] as Record<
        string,
        unknown
      >
      expect(detail).toMatchObject({
        state: 'failed',
        tenantId: TENANT_A,
        data: { orderId: 'o1', email: '[REDACTED]' },
      })

      // Retry from the dashboard: the job runs again (and fails again), the numbers follow.
      expect((await act(fixture, 'failed/retry', { id: failing, confirm: failing })).status).toBe(
        200,
      )
      const pending = (await get(fixture, '/api/jobs'))['items'] as Record<string, unknown>[]
      expect(pending).toEqual([
        expect.objectContaining({ job: 'charge-card', tenantId: TENANT_A, attempts: 0 }),
      ])
      await runWorker(fixture)
      await fixture.flush()
      expect((await get(fixture, '/api/overview'))['totals']).toMatchObject({
        queued: 9,
        processed: 6,
        failed: 3,
      })
      expect(((await get(fixture, '/api/failed'))['items'] as unknown[]).length).toBe(2)

      // Flush everything.
      const flushed = await act(fixture, 'failed/flush', { confirm: 'flush failed jobs' })
      expect(await flushed.json()).toEqual({ removed: 2, more: false })
      expect(((await get(fixture, '/api/failed'))['items'] as unknown[]).length).toBe(0)
    })

    it('shows a finished batch with its members', async () => {
      const fixture = await dashboardApp({ gate: platformGate(), connection: db.connection })
      const batchId = await fixture.manager
        .batch([
          SendMail.with({ to: 'a@example.test', subject: '1' }),
          SendMail.with({ to: 'b@example.test', subject: '2' }),
        ])
        .name('welcome')
        .dispatch()
      await runWorker(fixture)
      const list = (await get(fixture, '/api/batches'))['items'] as Record<string, unknown>[]
      expect(list[0]).toMatchObject({
        id: batchId,
        name: 'welcome',
        total: 2,
        pending: 0,
        progress: 100,
      })
      const batch = (await get(fixture, `/api/batch?id=${batchId}`))['batch'] as {
        members: Record<string, unknown>
      }
      expect(batch.members).toMatchObject({ done: 2, failed: 0, pending: 0 })
    })
  })
}

describe('the provider on an app migrated with the shipped migration', () => {
  it('writes metrics into the migrated tables and flushes on shutdown', async () => {
    const fixture = await dashboardApp({ gate: platformGate(), tables: false })
    await createQueueTables(fixture.connection)
    const root = tempDir('qd-app-mig-')
    const dir = join(root, 'database', 'migrations')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, MIGRATION_FILE_NAME), MIGRATION_SOURCE)
    await runMigrations(fixture.connection, await replayInSandbox(dir, { timeoutMs: 120_000 }))
    await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 's' }))
    await fixture.work()
    // No explicit flush: shutting the app down writes what the recorder holds.
    await fixture.app.shutdown()
    const store = new DatabaseMetricsStore(() => fixture.connection)
    const [row] = await store.totals({ since: 0 })
    expect(row).toMatchObject({ queued: 1, processed: 1 })
  })
})
