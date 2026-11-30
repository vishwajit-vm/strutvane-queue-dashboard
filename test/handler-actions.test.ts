/**
 * Actions (attack-style): CSRF (missing, forged, another actor's, cross-origin, cross-site), the
 * manage ability, media type, size, malformed bodies, typed confirmation; then retry, forget,
 * flush and cancel on a real app, each audited.
 */
import type { Actor } from '@strutvane/framework/contracts'
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import type { AuditEvent } from '../src/http/handler.ts'
import { QueueDashboardAuditToken } from '../src/provider.ts'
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

async function app() {
  return dashboardApp({
    gate: platformGate(),
    permissions: permissionsFor({ 'ops-1': ALL, 'ops-2': ['queueDashboard.view'] }),
  })
}

async function csrfFor(fixture: DashboardApp, actor: Actor): Promise<string> {
  const session = (await (await fixture.call(`${BASE}/api/session`, { actor })).json()) as {
    csrf: string
  }
  return session.csrf
}

async function post(
  fixture: DashboardApp,
  path: string,
  body: unknown,
  options: {
    actor?: Actor
    csrf?: string | null
    headers?: Record<string, string>
    raw?: string
  } = {},
): Promise<Response> {
  const actor = options.actor ?? ACTORS.platformAdmin
  const csrf = options.csrf === undefined ? await csrfFor(fixture, actor) : options.csrf
  return fixture.call(`${BASE}/api/${path}`, {
    method: 'POST',
    actor,
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
      'sec-fetch-site': 'same-origin',
      ...(csrf === null ? {} : { 'x-queue-dashboard-csrf': csrf }),
      ...options.headers,
    },
    body: options.raw ?? JSON.stringify(body),
  })
}

async function failedJob(fixture: DashboardApp): Promise<string> {
  const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'x@example.test' }))
  await fixture.work()
  if (id === undefined) throw new Error('not dispatched')
  return id
}

async function code(response: Response): Promise<string> {
  return ((await response.json()) as { code: string }).code
}

describe('request checks', () => {
  it("refuses a missing, garbled or another actor's CSRF token", async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    for (const csrf of [null, '', 'garbage', await csrfFor(fixture, ACTORS.platformViewer)]) {
      const response = await post(fixture, 'failed/retry', { id, confirm: id }, { csrf })
      expect(response.status).toBe(403)
      expect(await code(response)).toBe('queue_dashboard_csrf_mismatch')
    }
    expect(await fixture.manager.failed.find(id)).toBeDefined()
    expect(
      fixture.logger.entries.filter(
        (e) => e.fields?.['errorCode'] === 'queue_dashboard_csrf_mismatch',
      ).length,
    ).toBe(4)
  })

  it('refuses cross-origin and cross-site requests even with a valid token', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    for (const headers of [
      { origin: 'http://evil.test' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const response = await post(fixture, 'failed/retry', { id, confirm: id }, { headers })
      expect(await code(response)).toBe('queue_dashboard_csrf_mismatch')
    }
  })

  it('needs the manage ability', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    const response = await post(
      fixture,
      'failed/forget',
      { id, confirm: id },
      { actor: ACTORS.platformViewer },
    )
    expect(response.status).toBe(403)
    expect(await code(response)).toBe('queue_dashboard_forbidden')
    // Refusals are audited too.
    const refused = fixture.logger.entries.find((e) => e.fields?.['outcome'] === 'refused')
    expect(refused?.fields).toMatchObject({
      action: 'forget',
      actorId: 'ops-2',
      errorCode: 'queue_dashboard_forbidden',
    })
  })

  it('needs JSON, a small body, an object, a valid id and the typed confirmation', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    expect(
      await code(
        await post(fixture, 'failed/retry', null, {
          headers: { 'content-type': 'text/plain' },
          raw: 'x',
        }),
      ),
    ).toBe('queue_dashboard_unsupported_media_type')
    expect(
      await code(
        await post(fixture, 'failed/retry', null, {
          raw: JSON.stringify({ id, confirm: id, pad: 'x'.repeat(5000) }),
        }),
      ),
    ).toBe('queue_dashboard_payload_too_large')
    expect(await code(await post(fixture, 'failed/retry', null, { raw: '{"id":' }))).toBe(
      'queue_dashboard_invalid_body',
    )
    expect(await code(await post(fixture, 'failed/retry', [id]))).toBe(
      'queue_dashboard_invalid_body',
    )
    expect(
      await code(await post(fixture, 'failed/retry', { id: "x' OR 1=1", confirm: "x' OR 1=1" })),
    ).toBe('queue_dashboard_invalid_body')
    const unconfirmed = await post(fixture, 'failed/retry', { id })
    expect(unconfirmed.status).toBe(422)
    expect(await code(unconfirmed)).toBe('queue_dashboard_confirmation_required')
    expect(await code(await post(fixture, 'failed/forget', { id, confirm: 'yes' }))).toBe(
      'queue_dashboard_confirmation_required',
    )
    expect(await code(await post(fixture, 'failed/flush', { confirm: 'yes' }))).toBe(
      'queue_dashboard_confirmation_required',
    )
    expect(await fixture.manager.failed.find(id)).toBeDefined()
  })
})

describe('actions', () => {
  it('retries a failed job as a new job and audits it', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    const response = await post(fixture, 'failed/retry', { id, confirm: id })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ retried: id })
    expect(await fixture.manager.failed.find(id)).toBeUndefined()
    const pending = (await (
      await fixture.call(`${BASE}/api/jobs`, { actor: ACTORS.platformAdmin })
    ).json()) as { items: { job: string }[] }
    expect(pending.items.map((j) => j.job)).toEqual(['charge-card'])
    const audit = fixture.logger.entries.find(
      (e) => e.message === 'queue dashboard: failed job retried',
    )
    expect(audit?.level).toBe('info')
    expect(audit?.fields).toMatchObject({
      action: 'retry',
      target: id,
      actorId: 'ops-1',
      tenantId: null,
      mode: 'gate',
      outcome: 'ok',
    })
    // Already retried: gone.
    expect(await code(await post(fixture, 'failed/retry', { id, confirm: id }))).toBe(
      'queue_dashboard_not_found',
    )
  })

  it('refuses to retry a failed record whose signature no longer verifies', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    await fixture.connection.run(
      sql`UPDATE failed_jobs SET payload = REPLACE(payload, '"o1"', '"o9"') WHERE id = ${id}`,
    )
    const response = await post(fixture, 'failed/retry', { id, confirm: id })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'queue_dashboard_action_failed' })
    const audit = fixture.logger.entries.find((e) => e.fields?.['outcome'] === 'refused')
    expect(audit?.fields).toMatchObject({ action: 'retry', errorCode: 'queue_payload_tampered' })
  })

  it('forgets a failed job (warn audit), then answers 404', async () => {
    const fixture = await app()
    const id = await failedJob(fixture)
    expect((await post(fixture, 'failed/forget', { id, confirm: id })).status).toBe(200)
    expect(await fixture.manager.failed.find(id)).toBeUndefined()
    expect(
      fixture.logger.entries.find((e) => e.message === 'queue dashboard: failed job forgotten')
        ?.level,
    ).toBe('warn')
    expect(await code(await post(fixture, 'failed/forget', { id, confirm: id }))).toBe(
      'queue_dashboard_not_found',
    )
  })

  it('flushes every failed job with the typed phrase', async () => {
    const fixture = await app()
    await failedJob(fixture)
    await failedJob(fixture)
    const response = await post(fixture, 'failed/flush', { confirm: 'flush failed jobs' })
    expect(await response.json()).toEqual({ removed: 2, more: false })
    expect(await fixture.manager.failed.all()).toEqual([])
    expect(
      fixture.logger.entries.find((e) => e.message === 'queue dashboard: failed jobs flushed')
        ?.fields,
    ).toMatchObject({ count: 2 })
  })

  it('cancels a running batch once', async () => {
    const fixture = await app()
    const batchId = await fixture.manager
      .batch([SendMail.with({ to: 'a@example.test', subject: '1' })])
      .name('b')
      .dispatch()
    expect((await post(fixture, 'batches/cancel', { id: batchId, confirm: batchId })).status).toBe(
      200,
    )
    expect((await fixture.manager.findBatch(batchId))?.cancelled).toBe(true)
    expect(
      fixture.logger.entries.find((e) => e.message === 'queue dashboard: batch cancelled')?.fields,
    ).toMatchObject({ target: batchId })
    expect(await code(await post(fixture, 'batches/cancel', { id: 'nope', confirm: 'nope' }))).toBe(
      'queue_dashboard_not_found',
    )
  })

  it("hands audit events to the app's own hook instead of the logger; a throwing hook is ignored", async () => {
    const fixture = await app()
    const events: AuditEvent[] = []
    fixture.app.container.value(QueueDashboardAuditToken, (event) => {
      events.push(event)
      throw new Error('audit sink down')
    })
    const id = await failedJob(fixture)
    expect((await post(fixture, 'failed/forget', { id, confirm: id })).status).toBe(200)
    expect(events).toEqual([
      expect.objectContaining({
        action: 'forget',
        target: id,
        outcome: 'ok',
        actorType: 'user',
        at: fixture.clock.now(),
      }),
    ])
    expect(
      fixture.logger.entries.some((e) => e.message === 'queue dashboard: failed job forgotten'),
    ).toBe(false)
  })

  it('refuses actions in local mode unless localManage is on (read-only by default)', async () => {
    const fixture = await dashboardApp({ env: { APP_ENV: 'local' } })
    const id = await failedJob(fixture)
    const session = (await (await fixture.call(`${BASE}/api/session`)).json()) as { csrf: string }
    const response = await fixture.call(`${BASE}/api/failed/forget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-queue-dashboard-csrf': session.csrf },
      body: JSON.stringify({ id, confirm: id }),
    })
    expect(response.status).toBe(403)
    expect(((await response.json()) as { code: string }).code).toBe('queue_dashboard_forbidden')
    expect(await fixture.manager.failed.find(id)).toBeDefined()
  })

  it("works in local mode with localManage and the anonymous developer's token", async () => {
    const fixture = await dashboardApp({
      env: { APP_ENV: 'local' },
      settings: { localManage: true },
    })
    const id = await failedJob(fixture)
    const session = (await (await fixture.call(`${BASE}/api/session`)).json()) as { csrf: string }
    const response = await fixture.call(`${BASE}/api/failed/forget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-queue-dashboard-csrf': session.csrf },
      body: JSON.stringify({ id, confirm: id }),
    })
    expect(response.status).toBe(200)
    const audit = fixture.logger.entries.find(
      (e) => e.message === 'queue dashboard: failed job forgotten',
    )
    expect(audit?.fields).toMatchObject({ actorId: null, mode: 'local' })
  })
})
