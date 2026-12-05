/**
 * Reading the queue through the API on a real app (SQLite): jobs by state with cursor paging and
 * filters, failed jobs, job detail with payloads hidden by default and redacted when allowed,
 * tampered rows shown as unverified, recent outcomes, the overview, workers, batches and the
 * schedule.
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import type { AuditEvent } from '../src/http/handler.ts'
import {
  auditToLogger,
  QueueDashboardAuditToken,
  QueueDashboardScheduleToken,
} from '../src/provider.ts'
import {
  ACTORS,
  ChargeCard,
  type DashboardApp,
  dashboardApp,
  permissionsFor,
  SendMail,
} from './helpers/app.ts'

const BASE = '/_strutvane/queues'
const ALL = ['queueDashboard.view', 'queueDashboard.manage', 'queueDashboard.payloads']

async function get(
  fixture: DashboardApp,
  path: string,
  actor = ACTORS.platformAdmin,
): Promise<Record<string, unknown>> {
  const response = await fixture.call(`${BASE}${path}`, { actor })
  const body = (await response.json()) as Record<string, unknown>
  if (response.status !== 200)
    throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
  return body
}

function items(body: Record<string, unknown>): Record<string, unknown>[] {
  return body['items'] as Record<string, unknown>[]
}

/** Platform admin with everything; platform viewer may only look. */
async function app(settings: Readonly<Record<string, unknown>> = { redact: ['email'] }) {
  return dashboardApp({
    gate: platformGate(),
    permissions: permissionsFor({ 'ops-1': ALL, 'ops-2': ['queueDashboard.view'] }),
    settings,
  })
}

describe('jobs', () => {
  it('lists pending, delayed and reserved jobs, oldest first, with cursor paging and filters', async () => {
    const fixture = await app()
    const first = await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 'one' }))
    fixture.clock.advance(1000)
    await fixture.dispatch(SendMail.with({ to: 'b@example.test', subject: 'two' }))
    fixture.clock.advance(1000)
    await fixture.dispatch(
      SendMail.with({ to: 'c@example.test', subject: 'three' }).onQueue('mail'),
    )
    await fixture.dispatch(SendMail.with({ to: 'd@example.test', subject: 'later' }).delay(600))
    await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'e@example.test' }))
    const page1 = await get(fixture, '/api/jobs?limit=2')
    expect(page1['connection']).toBe('database')
    expect(items(page1).map((j) => j['id'])[0]).toBe(first)
    expect(items(page1)).toHaveLength(2)
    expect(typeof page1['next']).toBe('string')
    const page2 = await get(fixture, `/api/jobs?limit=2&cursor=${String(page1['next'])}`)
    const page3 =
      page2['next'] === null
        ? { items: [] }
        : await get(fixture, `/api/jobs?limit=2&cursor=${String(page2['next'])}`)
    const all = [...items(page1), ...items(page2), ...items(page3 as Record<string, unknown>)]
    expect(all).toHaveLength(4)
    expect(new Set(all.map((j) => j['id'])).size).toBe(4)
    expect(items(await get(fixture, '/api/jobs?queue=mail')).map((j) => j['queue'])).toEqual([
      'mail',
    ])
    expect(items(await get(fixture, '/api/jobs?job=charge-card')).map((j) => j['job'])).toEqual([
      'charge-card',
    ])
    expect(items(await get(fixture, '/api/jobs?job=charge_card'))).toEqual([])
    const delayed = items(await get(fixture, '/api/jobs?state=delayed'))
    expect(delayed).toHaveLength(1)
    expect(delayed[0]).toMatchObject({ state: 'delayed', job: 'send-mail', verified: true })
    // Reserve one, the way a worker does.
    const driver = fixture.manager.connection('database').driver
    await driver?.pop('default', { visibilitySeconds: 90 })
    const reserved = items(await get(fixture, '/api/jobs?state=reserved'))
    expect(reserved).toHaveLength(1)
    expect(reserved[0]?.['reservedUntil']).toBeGreaterThan(fixture.clock.now())
    // Lists never carry job data.
    expect(JSON.stringify(all)).not.toContain('example.test')
  })

  it('refuses to list a connection whose jobs are not in the database', async () => {
    const fixture = await app()
    const response = await fixture.call(`${BASE}/api/jobs?connection=sync`, {
      actor: ACTORS.platformAdmin,
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'queue_dashboard_unavailable' })
    expect(
      (await fixture.call(`${BASE}/api/jobs?connection=nope`, { actor: ACTORS.platformAdmin }))
        .status,
    ).toBe(400)
  })

  it('shows a row edited in the database as unverified, with nothing from its envelope', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(SendMail.with({ to: 'x@example.test', subject: 'hi' }))
    await fixture.connection.run(
      sql`UPDATE jobs SET payload = REPLACE(payload, 'send-mail', 'charge-card') WHERE id = ${id ?? ''}`,
    )
    const [row] = items(await get(fixture, '/api/jobs'))
    expect(row).toMatchObject({
      id,
      verified: false,
      job: '(unverified)',
      reason: 'queue_payload_tampered',
    })
    const detail = (await get(fixture, `/api/job?id=${id}`))['job'] as Record<string, unknown>
    expect(detail['payload']).toBe('unverified')
    expect(detail['data']).toBeUndefined()
    expect(JSON.stringify(detail)).not.toContain('example.test')
  })
})

describe('job detail', () => {
  it('hides the payload without queueDashboard.payloads', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'ada@example.test' }))
    const detail = (await get(fixture, `/api/job?id=${id}`, ACTORS.platformViewer))[
      'job'
    ] as Record<string, unknown>
    expect(detail).toMatchObject({
      id,
      job: 'charge-card',
      state: 'pending',
      payload: 'hidden',
      tries: 1,
      verified: true,
    })
    expect(detail['data']).toBeUndefined()
    expect(JSON.stringify(detail)).not.toContain('ada@example.test')
  })

  it('shows only the error name and code without queueDashboard.payloads (messages quote data)', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'ada@example.test' }))
    await fixture.work()
    const detail = (await get(fixture, `/api/job?id=${id}`, ACTORS.platformViewer))[
      'job'
    ] as Record<string, unknown>
    expect(detail['error']).toEqual({ name: 'Error', code: 'card_declined', details: 'hidden' })
    const list = await get(fixture, '/api/failed', ACTORS.platformViewer)
    expect(items(list)[0]?.['error']).toEqual({
      name: 'Error',
      code: 'card_declined',
      details: 'hidden',
    })
    expect(JSON.stringify(list)).not.toContain('card declined')
  })

  it('shows the payload redacted with the permission', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'ada@example.test' }))
    const detail = (await get(fixture, `/api/job?id=${id}`))['job'] as Record<string, unknown>
    expect(detail['payload']).toBe('shown')
    expect(detail['data']).toEqual({ orderId: 'o1', email: '[REDACTED]' })
  })

  it('audits every job detail sent with its payload visible (who, which job, never the data)', async () => {
    const fixture = await app()
    const events: AuditEvent[] = []
    fixture.app.container.value(QueueDashboardAuditToken, (event) => events.push(event))
    const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'ada@example.test' }))
    await get(fixture, `/api/job?id=${id}`)
    expect(events).toEqual([
      {
        action: 'view_payload',
        at: fixture.clock.now(),
        actorId: 'ops-1',
        actorType: 'user',
        tenantId: null,
        mode: 'gate',
        target: id,
        outcome: 'ok',
      },
    ])
    expect(JSON.stringify(events)).not.toContain('ada@example.test')
    // Without the payloads ability nothing is shown, so nothing is audited.
    await get(fixture, `/api/job?id=${id}`, ACTORS.platformViewer)
    expect(events).toHaveLength(1)
    // The default audit hook writes it to the framework logger at info.
    fixture.app.container.value(QueueDashboardAuditToken, auditToLogger(fixture.logger))
    await get(fixture, `/api/job?id=${id}`)
    const logged = fixture.logger.entries.find(
      (entry) => entry.message === 'queue dashboard: job payload viewed',
    )
    expect(logged?.level).toBe('info')
    expect(logged?.fields).toMatchObject({ action: 'view_payload', target: id })
  })

  it('shows a failed job with its error redacted, and its recorded history', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o2', email: 'bob@example.test' }))
    await fixture.work()
    await fixture.flush()
    const body = await get(fixture, `/api/job?id=${id}`)
    const detail = body['job'] as Record<string, unknown>
    expect(detail['state']).toBe('failed')
    const error = detail['error'] as Record<string, string>
    expect(error['code']).toBe('card_declined')
    expect(error['message']).not.toContain('abcdefghijklmnop')
    expect(error['message']).not.toContain('hunter2')
    expect(error['stack'] ?? '').not.toContain('hunter2')
    expect((body['history'] as Record<string, unknown>[]).map((h) => h['status'])).toEqual([
      'failed',
    ])
  })

  it('answers a finished job from its history, and an unknown id with 404', async () => {
    const fixture = await app()
    const id = await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 's' }))
    await fixture.work()
    await fixture.flush()
    const body = await get(fixture, `/api/job?id=${id}`)
    expect(body['job']).toBeNull()
    expect((body['history'] as Record<string, unknown>[])[0]).toMatchObject({
      status: 'processed',
      jobId: id,
    })
    const missing = await fixture.call(`${BASE}/api/job?id=nope`, { actor: ACTORS.platformAdmin })
    expect(missing.status).toBe(404)
  })
})

describe('failed and completed lists', () => {
  it('pages failed jobs newest first with filters and redacted errors', async () => {
    const fixture = await app()
    for (let i = 0; i < 3; i++) {
      await fixture.dispatch(ChargeCard.with({ orderId: `o${i}`, email: 'x@example.test' }))
      await fixture.work()
      fixture.clock.advance(1000)
    }
    const page = await get(fixture, '/api/failed?limit=2')
    expect(items(page)).toHaveLength(2)
    expect(items(page)[0]).toMatchObject({ job: 'charge-card', state: 'failed', verified: true })
    const error = items(page)[0]?.['error'] as Record<string, string>
    expect(error['message']).toContain('card declined')
    expect(error['message']).not.toContain('hunter2')
    expect(error['stack']).toBeUndefined()
    const rest = await get(fixture, `/api/failed?limit=2&cursor=${String(page['next'])}`)
    expect(items(rest)).toHaveLength(1)
    expect(rest['next']).toBeNull()
    expect(items(await get(fixture, '/api/failed?job=send-mail'))).toEqual([])
    expect(items(await get(fixture, '/api/failed?queue=default&connection=database'))).toHaveLength(
      3,
    )
  })

  it('lists recent outcomes by status with paging', async () => {
    const fixture = await app()
    for (let i = 0; i < 3; i++)
      await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: `${i}` }))
    await fixture.dispatch(ChargeCard.with({ orderId: 'o', email: 'x@example.test' }))
    await fixture.work()
    await fixture.flush()
    const processed = await get(fixture, '/api/completed?status=processed&limit=2')
    expect(items(processed)).toHaveLength(2)
    expect(items(processed)[0]).toMatchObject({ status: 'processed', job: 'send-mail' })
    const more = await get(
      fixture,
      `/api/completed?status=processed&limit=2&cursor=${String(processed['next'])}`,
    )
    expect(items(more)).toHaveLength(1)
    expect(items(await get(fixture, '/api/completed?status=failed'))[0]).toMatchObject({
      job: 'charge-card',
      errorCode: 'card_declined',
    })
    expect(
      items(await get(fixture, '/api/completed?job=charge-card&queue=default&connection=database')),
    ).toHaveLength(1)
  })
})

describe('overview, workers, batches, schedule', () => {
  it('reports throughput, failure rate, runtimes, live sizes and wait', async () => {
    const fixture = await app()
    for (let i = 0; i < 4; i++)
      await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: `${i}` }))
    await fixture.dispatch(ChargeCard.with({ orderId: 'o', email: 'x@example.test' }))
    await fixture.work()
    await fixture.dispatch(SendMail.with({ to: 'w@example.test', subject: 'waiting' }))
    fixture.clock.advance(30_000)
    await fixture.flush()
    const overview = await get(fixture, '/api/overview?window=15m')
    expect(overview).toMatchObject({ window: '15m', metrics: true, queueSizes: true })
    const totals = overview['totals'] as Record<string, unknown>
    expect(totals).toMatchObject({ queued: 6, processed: 4, failed: 1 })
    expect(totals['failureRate']).toBeCloseTo(0.2, 3)
    const queue = (overview['queues'] as Record<string, unknown>[]).find(
      (q) => q['queue'] === 'default',
    )
    expect(queue).toMatchObject({ pending: 1, delayed: 0, reserved: 0, waitMs: 30_000 })
    const jobs = overview['jobs'] as Record<string, unknown>[]
    expect(jobs.map((j) => j['job']).sort()).toEqual(['charge-card', 'send-mail'])
    expect((overview['series'] as unknown[]).length).toBeGreaterThan(1)
    expect((await get(fixture, '/api/overview?connection=database'))['window']).toBe('1h')
  })

  it('shows workers from their heartbeats, stale ones marked', async () => {
    const fixture = await app()
    fixture.manager.emit({
      type: 'queue.worker.started',
      connection: 'database',
      reason: 'default',
    })
    await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 's' }))
    await fixture.work()
    await fixture.flush()
    let workers = (await get(fixture, '/api/workers'))['workers'] as Record<string, unknown>[]
    expect(workers).toEqual([
      expect.objectContaining({
        connection: 'database',
        queues: 'default',
        status: 'running',
        processed: 1,
      }),
    ])
    expect(
      ((await get(fixture, '/api/overview'))['workers'] as Record<string, number>)['active'],
    ).toBe(1)
    fixture.clock.advance(5 * 60_000)
    workers = (await get(fixture, '/api/workers'))['workers'] as Record<string, unknown>[]
    expect(workers[0]?.['status']).toBe('stale')
  })

  it('lists batches and shows one with its members', async () => {
    const fixture = await app()
    const batchId = await fixture.manager
      .batch([
        SendMail.with({ to: 'a@example.test', subject: '1' }),
        ChargeCard.with({ orderId: 'o', email: 'x@example.test' }),
      ])
      .name('import')
      .allowFailures()
      .dispatch()
    await fixture.work()
    const list = await get(fixture, '/api/batches')
    expect(items(list)[0]).toMatchObject({
      id: batchId,
      name: 'import',
      total: 2,
      pending: 0,
      failed: 1,
      progress: 100,
    })
    const detail = (await get(fixture, `/api/batch?id=${batchId}`))['batch'] as {
      status: Record<string, unknown>
      members: Record<string, unknown>
    }
    expect(detail.status).toMatchObject({ id: batchId, finished: true })
    expect(detail.members).toMatchObject({ done: 1, failed: 1, pending: 0 })
    expect((detail.members['sample'] as unknown[]).length).toBe(2)
    expect(
      (await fixture.call(`${BASE}/api/batch?id=nope`, { actor: ACTORS.platformAdmin })).status,
    ).toBe(404)
    const paged = await get(fixture, '/api/batches?limit=1')
    expect(paged['next']).toBeNull()
  })

  it("says when the schedule is not connected, and lists a bound source's tasks sanitised", async () => {
    const fixture = await app()
    expect(await get(fixture, '/api/schedule')).toEqual({ available: false, tasks: [] })
    fixture.app.container.value(QueueDashboardScheduleToken, {
      tasks: async (now) => [
        { name: 'prune-tokens', expression: '0 3 * * *', nextRunAt: now + 1000, args: ['secret'] },
      ],
    })
    const schedule = await get(fixture, '/api/schedule')
    expect(schedule).toEqual({
      available: true,
      tasks: [
        { name: 'prune-tokens', expression: '0 3 * * *', nextRunAt: fixture.clock.now() + 1000 },
      ],
    })
  })

  it('works without metrics: the overview shows sizes only, metrics views say why', async () => {
    const fixture = await app({ metrics: { enabled: false } })
    await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 's' }))
    const overview = await get(fixture, '/api/overview')
    expect(overview['metrics']).toBe(false)
    expect((overview['queues'] as Record<string, unknown>[])[0]).toMatchObject({ pending: 1 })
    for (const path of ['/api/completed', '/api/workers'])
      expect((await fixture.call(`${BASE}${path}`, { actor: ACTORS.platformAdmin })).status).toBe(
        503,
      )
  })

  it('keeps working when the dashboard tables are missing', async () => {
    const fixture = await app()
    await fixture.connection.run(sql`DROP TABLE queue_dashboard_metrics`)
    await fixture.connection.run(sql`DROP TABLE jobs`)
    const overview = await get(fixture, '/api/overview')
    expect(overview).toMatchObject({ metrics: false, queueSizes: false })
    expect(
      fixture.logger.entries.some((e) => e.level === 'warn' && e.message.includes('migrate')),
    ).toBe(true)
  })

  it('returns the session the page needs', async () => {
    const fixture = await app()
    const session = await get(fixture, '/api/session', ACTORS.platformViewer)
    expect(session).toMatchObject({
      mode: 'gate',
      tenant: false,
      abilities: { manage: false, payloads: false },
      pollSeconds: 5,
      defaultConnection: 'database',
    })
    expect(
      (session['connections'] as Record<string, unknown>[]).map((c) => [c['name'], c['listable']]),
    ).toEqual([
      ['sync', false],
      ['database', true],
    ])
    expect(String(session['csrf'])).toMatch(/^\d+\.[\w-]+$/)
  })
})
