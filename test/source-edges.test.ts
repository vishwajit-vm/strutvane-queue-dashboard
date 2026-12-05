/**
 * The less common paths of reading the queue: job details with chains, batch callbacks, unique
 * locks and delays (payload shown and hidden); the memory failed store under the sync connection
 * (filters, paging, tenant scope); drivers that keep jobs outside the database; a connection whose
 * table is missing; and a source without a database or batch store.
 */

import { randomBytes } from 'node:crypto'
import { createLogger } from '@strutvane/framework/core'
import {
  defineJob,
  EnvelopeSigner,
  type JobDefinition,
  JobRegistry,
  MemoryFailedJobStore,
  MemoryQueueDriver,
  MemoryQueueLockStore,
  QueueManager,
} from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import { presentDetail } from '../src/data/present.ts'
import { QueueSource } from '../src/data/source.ts'
import { createDashboardHandler } from '../src/http/handler.ts'
import { createRedactor } from '../src/redact.ts'
import { resolveSettings } from '../src/settings.ts'
import {
  ACTORS,
  ChargeCard,
  type DashboardApp,
  dashboardApp,
  MemoryLogger,
  permissionsFor,
  SendMail,
  TENANT_A,
} from './helpers/app.ts'

const BASE = '/_strutvane/queues'
const ALL = ['queueDashboard.view', 'queueDashboard.manage', 'queueDashboard.payloads']

/** A unique job with a deadline. */
const ImportFile: JobDefinition<{ fileId: string; email: string }> = defineJob({
  name: 'import-file',
  tries: 3,
  retryUntil: 3600,
  unique: { key: (data: { fileId: string }) => data.fileId, for: 600 },
  async handle() {},
})

async function detail(fixture: DashboardApp, id: string | undefined, actor = ACTORS.platformAdmin) {
  const response = await fixture.call(`${BASE}/api/job?id=${id ?? ''}`, { actor })
  expect(response.status).toBe(200)
  return ((await response.json()) as { job: Record<string, unknown> }).job
}

describe('job details', () => {
  it('shows chains, batch callbacks, unique locks, delays and deadlines; step data only with payloads', async () => {
    const fixture = await dashboardApp({
      gate: platformGate(),
      permissions: permissionsFor({ 'ops-1': ALL, 'ops-2': ['queueDashboard.view'] }),
      settings: { redact: ['email'] },
    })
    fixture.manager.jobs.register(ImportFile)
    const chainHead = await fixture.manager
      .chain([
        SendMail.with({ to: 'a@example.test', subject: 'first' }),
        ChargeCard.with({ orderId: 'o1', email: 'x@example.test' }).onQueue('billing').delay(30),
      ])
      .onFailure(SendMail.with({ to: 'ops@example.test', subject: 'failed' }))
      .dispatch()
    const chain = await detail(fixture, chainHead)
    expect(chain['chain']).toEqual([
      {
        job: 'charge-card',
        queue: 'billing',
        delaySeconds: 30,
        data: { orderId: 'o1', email: '[REDACTED]' },
      },
    ])
    expect(chain['chainCatch']).toMatchObject({ job: 'send-mail', data: { subject: 'failed' } })
    const hidden = await detail(fixture, chainHead, ACTORS.platformViewer)
    expect(hidden['chain']).toEqual([{ job: 'charge-card', queue: 'billing', delaySeconds: 30 }])
    expect(hidden['payload']).toBe('hidden')

    const batchId = await fixture.manager
      .batch([SendMail.with({ to: 'b@example.test', subject: 'member' })])
      .onSuccess(SendMail.with({ to: 'c@example.test', subject: 'ok' }))
      .onFailure(SendMail.with({ to: 'd@example.test', subject: 'ko' }))
      .onFinish(SendMail.with({ to: 'e@example.test', subject: 'done' }))
      .dispatch()
    const member = (
      (await (
        await fixture.call(`${BASE}/api/jobs?limit=100`, { actor: ACTORS.platformAdmin })
      ).json()) as {
        items: { id: string; batchId?: string }[]
      }
    ).items.find((item) => item.batchId === batchId)
    const batch = (await detail(fixture, member?.id))['batch'] as Record<string, unknown>
    expect(batch).toMatchObject({ id: batchId, allowFailures: false })
    expect(Object.keys(batch).sort()).toEqual([
      'allowFailures',
      'id',
      'onFailure',
      'onFinish',
      'onSuccess',
    ])

    const unique = await fixture.dispatch(
      ImportFile.with({ fileId: 'f1', email: 'f@example.test' }).delay(60),
    )
    const lock = await detail(fixture, unique)
    expect(lock['unique']).toEqual({ until: 'processing' })
    expect(JSON.stringify(lock)).not.toMatch(/owner|queue:unique/)
    expect(lock['notBefore']).toBe(fixture.clock.now() + 60_000)
    expect(lock['retryUntil']).toEqual(expect.any(Number))
    expect(lock['state']).toBe('delayed')
    expect(lock['data']).toEqual({ fileId: 'f1', email: '[REDACTED]' })
  })

  it('presents an unverified failed row without anything from its envelope', () => {
    const view = { payloads: true, platform: true, redactor: createRedactor() }
    const out = presentDetail(
      {
        kind: 'failed',
        id: 'x',
        connection: 'database',
        queue: 'default',
        job: 'claims-to-be-this',
        failedAt: 1,
        error: { name: 'Error', message: 'password=hunter2' },
        decoded: { verified: false, reason: 'queue_payload_tampered' },
      },
      view,
    )
    expect(out).toMatchObject({ job: '(unverified)', verified: false, payload: 'unverified' })
    expect(JSON.stringify(out)).not.toContain('hunter2')
    expect(JSON.stringify(out)).not.toContain('claims-to-be-this')
  })
})

describe('the sync connection (memory failed store)', () => {
  it('lists, filters, pages and scopes failed jobs kept in memory, and flushes per tenant', async () => {
    const fixture = await dashboardApp({
      gate: { authorize: (_r, { actor }) => actor !== null, can: () => true },
      env: { QUEUE_CONNECTION: 'sync' },
    })
    const fail = async (orderId: string, tenant?: string) => {
      // Sync runs never store failures (like Laravel): fail it on the database connection; the
      // failed store follows the default connection, so it lands in memory.
      await fixture.dispatch(
        ChargeCard.with({ orderId, email: 'x@example.test' }).onConnection('database'),
        tenant,
      )
      await fixture.manager.processNext('database', ['default'])
      fixture.clock.advance(1000)
    }
    await fail('a1', TENANT_A)
    await fail('n1')
    await fail('a2', TENANT_A)
    const list = async (query: string, actor = ACTORS.platformAdmin) =>
      (await (await fixture.call(`${BASE}/api/failed${query}`, { actor })).json()) as {
        items: { id: string; job: string }[]
        next: string | null
      }
    const page = await list('?limit=2')
    expect(page.items).toHaveLength(2)
    expect(page.next).not.toBeNull()
    expect((await list(`?limit=2&cursor=${page.next}`)).items).toHaveLength(1)
    expect((await list('?job=send-mail')).items).toEqual([])
    expect((await list('?connection=database&queue=default')).items).toHaveLength(3)
    expect((await list('', ACTORS.tenantAAdmin)).items).toHaveLength(2)
    expect((await list('?limit=1', ACTORS.tenantAAdmin)).items).toHaveLength(1)
    const session = (await (
      await fixture.call(`${BASE}/api/session`, { actor: ACTORS.tenantAAdmin })
    ).json()) as { csrf: string }
    const flushed = await fixture.call(`${BASE}/api/failed/flush`, {
      method: 'POST',
      actor: ACTORS.tenantAAdmin,
      headers: { 'content-type': 'application/json', 'x-queue-dashboard-csrf': session.csrf },
      body: JSON.stringify({ confirm: 'flush failed jobs' }),
    })
    expect(await flushed.json()).toEqual({ removed: 2, more: false })
    expect((await list('')).items).toHaveLength(1)
    // Batches live in memory under sync: no list, but a detail without member rows.
    const batchId = await fixture.manager
      .batch([SendMail.with({ to: 'a@example.test', subject: 's' })])
      .dispatch()
    const batch = await fixture.call(`${BASE}/api/batch?id=${batchId}`, {
      actor: ACTORS.platformAdmin,
    })
    expect(
      ((await batch.json()) as { batch: { members: Record<string, unknown> } }).batch.members,
    ).toMatchObject({ sample: [] })
  })
})

describe('connections and stores the dashboard cannot read in full', () => {
  it('finds nothing in a connection whose table is missing, and lists the others', async () => {
    const fixture = await dashboardApp({
      gate: platformGate(),
      queue: { connections: { archive: { driver: 'database', table: 'archived_jobs' } } },
    })
    const id = await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 's' }))
    const found = await fixture.call(`${BASE}/api/job?id=${id}`, { actor: ACTORS.platformAdmin })
    expect(found.status).toBe(200)
    const missing = await fixture.call(`${BASE}/api/job?id=nope`, { actor: ACTORS.platformAdmin })
    expect(missing.status).toBe(404)
  })

  it('reads sizes from drivers that keep jobs elsewhere, and refuses what needs a database', async () => {
    const clock = { now: () => 1_800_000_000_000 }
    const driver = new MemoryQueueDriver({ clock, retryAfter: 90 })
    const broken = new MemoryQueueDriver({ clock, retryAfter: 90 })
    broken.size = async () => {
      throw new Error('unreachable')
    }
    const manager = new QueueManager({
      connections: [
        { name: 'redis', driver, defaultQueue: 'default', retryAfter: 90, afterCommit: false },
        {
          name: 'flaky',
          driver: broken,
          defaultQueue: 'default',
          retryAfter: 90,
          afterCommit: false,
        },
        {
          name: 'sync',
          driver: undefined,
          defaultQueue: 'default',
          retryAfter: 90,
          afterCommit: false,
        },
      ],
      defaultConnection: 'redis',
      signer: new EnvelopeSigner([new Uint8Array(32).fill(7)]),
      jobs: new JobRegistry(),
      failed: new MemoryFailedJobStore(),
      locks: new MemoryQueueLockStore(),
      logger: createLogger({ level: 'error', sink: () => undefined }),
      clock,
    })
    await driver.push('default', 'x')
    await driver.push('mail', 'y')
    const source = new QueueSource({
      manager,
      connection: () => undefined,
      signer: new EnvelopeSigner([new Uint8Array(32).fill(7)]),
      queueConfig: { connections: { redis: { driver: 'redis' }, flaky: { driver: 'redis' } } },
      now: clock.now,
    })
    expect(await source.snapshot(new Map([['redis', new Set(['mail'])]]))).toEqual([
      { connection: 'redis', queue: 'default', pending: 1 },
      { connection: 'redis', queue: 'mail', pending: 1 },
    ])
    expect(source.connections().map((c) => [c.name, c.driver, c.table])).toEqual([
      ['redis', 'redis', undefined],
      ['flaky', 'redis', undefined],
      ['sync', 'sync', undefined],
    ])
    await expect(
      source.listJobs({ connection: 'redis', state: 'pending', limit: 5 }, undefined),
    ).rejects.toMatchObject({
      code: 'queue_dashboard_unavailable',
    })
    await expect(
      source.listJobs({ connection: 'nope', state: 'pending', limit: 5 }, undefined),
    ).rejects.toMatchObject({
      code: 'queue_dashboard_invalid_query',
    })
    // A tenant caller can't tell an unknown connection from one that isn't listable (or learn its
    // driver): one generic not-found for both, with the catalogue's own message.
    const refusals = await Promise.all(
      ['nope', 'redis', 'sync'].map((connection) =>
        source.listJobs({ connection, state: 'pending', limit: 5 }, TENANT_A).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    )
    for (const error of refusals)
      expect(error).toMatchObject({ code: 'queue_dashboard_not_found', status: 404 })
    expect(new Set(refusals.map((error) => (error as Error).message)).size).toBe(1)
    expect((refusals[1] as Error).message).not.toMatch(/redis|driver/)
    // The same through the handler, where no connection can be listed at all.
    const handler = createDashboardHandler({
      settings: resolveSettings(undefined),
      source: () => source,
      metrics: () => undefined,
      gate: () => ({ authorize: () => true }),
      csrfKeys: [randomBytes(32)],
      appEnv: 'production',
      now: clock.now,
      logger: new MemoryLogger(),
      redactor: createRedactor(),
    })
    const asTenant = await handler.fetch(new Request(`http://localhost${BASE}/api/jobs`), {
      actor: ACTORS.tenantAAdmin,
    })
    expect(asTenant.status).toBe(404)
    expect(await asTenant.json()).toMatchObject({ code: 'queue_dashboard_not_found' })
    const named = await handler.fetch(
      new Request(`http://localhost${BASE}/api/jobs?connection=redis`),
      { actor: ACTORS.tenantAAdmin },
    )
    expect(named.status).toBe(404)
    const asPlatform = await handler.fetch(new Request(`http://localhost${BASE}/api/jobs`), {
      actor: ACTORS.platformAdmin,
    })
    expect(asPlatform.status).toBe(503)
    await expect(source.listBatches({ limit: 5 })).rejects.toMatchObject({
      code: 'queue_dashboard_unavailable',
    })
    await expect(source.findBatch('b')).rejects.toMatchObject({
      code: 'queue_dashboard_unavailable',
    })
    expect(await source.findJob('missing')).toBeUndefined()
    expect(source.decode('not json')).toEqual({ verified: false, reason: 'queue_payload_tampered' })
  })

  it('needs a database for database connections', async () => {
    const clock = { now: () => 0 }
    const manager = new QueueManager({
      connections: [
        {
          name: 'database',
          driver: new MemoryQueueDriver({ clock }),
          defaultQueue: 'default',
          retryAfter: 90,
          afterCommit: false,
        },
      ],
      defaultConnection: 'database',
      signer: new EnvelopeSigner([new Uint8Array(32).fill(1)]),
      jobs: new JobRegistry(),
      failed: new MemoryFailedJobStore(),
      locks: new MemoryQueueLockStore(),
      logger: createLogger({ level: 'error', sink: () => undefined }),
      clock,
    })
    const source = new QueueSource({
      manager,
      connection: () => undefined,
      signer: new EnvelopeSigner([new Uint8Array(32).fill(1)]),
      queueConfig: undefined,
      now: clock.now,
    })
    expect(await source.snapshot()).toEqual([])
    await expect(
      source.listJobs({ connection: 'database', state: 'pending', limit: 5 }, undefined),
    ).rejects.toMatchObject({
      code: 'queue_dashboard_unavailable',
    })
    expect((await source.listFailed({ limit: 5 }, undefined)).items).toEqual([])
  })
})
