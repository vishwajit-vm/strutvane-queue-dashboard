/**
 * Tenant isolation, on every engine: a gate that admits everyone signed in (worst case: the app's
 * gate is too generous) must still confine tenant actors to their own tenant's jobs, refuse every
 * view that spans tenants, and never let them act on another tenant's jobs or flush globally.
 * With `platformGate()`, tenant actors never see the dashboard at all.
 */
import type { Actor } from '@strutvane/framework/contracts'
import { sql } from '@strutvane/framework/database'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type DashboardGate, platformGate } from '../src/access.ts'
import {
  ACTORS,
  ChargeCard,
  type DashboardApp,
  dashboardApp,
  expectSameAsUnknownPath,
  SendMail,
  TENANT_A,
  TENANT_B,
} from './helpers/app.ts'
import { ENGINES, engineTitle, type OpenDatabase } from './helpers/engines.ts'

const BASE = '/_strutvane/queues'

/** Admits anyone signed in, with every ability: the handler alone must keep tenants apart. */
const generous: DashboardGate = {
  authorize: (_request, { actor }) => actor !== null,
  can: () => true,
}

async function json(
  fixture: DashboardApp,
  path: string,
  actor: Actor,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fixture.call(`${BASE}${path}`, { actor })
  const text = await response.text()
  return {
    status: response.status,
    body: text === 'Not Found' ? {} : (JSON.parse(text) as Record<string, unknown>),
  }
}

async function post(
  fixture: DashboardApp,
  path: string,
  body: unknown,
  actor: Actor,
): Promise<Response> {
  const session = (await (await fixture.call(`${BASE}/api/session`, { actor })).json()) as {
    csrf: string
  }
  return fixture.call(`${BASE}/api/${path}`, {
    method: 'POST',
    actor,
    headers: { 'content-type': 'application/json', 'x-queue-dashboard-csrf': session.csrf },
    body: JSON.stringify(body),
  })
}

interface Seeded {
  readonly pending: Record<'a' | 'b' | 'none', string>
  readonly failed: Record<'a' | 'b' | 'none', string>
}

async function seed(fixture: DashboardApp): Promise<Seeded> {
  const failed = {
    a: await fixture.dispatch(ChargeCard.with({ orderId: 'fa', email: 'a@a.test' }), TENANT_A),
    b: await fixture.dispatch(ChargeCard.with({ orderId: 'fb', email: 'b@b.test' }), TENANT_B),
    none: await fixture.dispatch(ChargeCard.with({ orderId: 'fn', email: 'n@n.test' })),
  }
  await fixture.work()
  const pending = {
    a: await fixture.dispatch(SendMail.with({ to: 'a@a.test', subject: 'a' }), TENANT_A),
    b: await fixture.dispatch(SendMail.with({ to: 'b@b.test', subject: 'b' }), TENANT_B),
    none: await fixture.dispatch(SendMail.with({ to: 'n@n.test', subject: 'n' })),
  }
  const ids = (record: Record<string, string | undefined>) => {
    for (const value of Object.values(record))
      if (value === undefined) throw new Error('not dispatched')
    return record as Record<'a' | 'b' | 'none', string>
  }
  return { pending: ids(pending), failed: ids(failed) }
}

function ids(body: Record<string, unknown>): string[] {
  return ((body['items'] ?? []) as { id: string }[]).map((item) => item.id).sort()
}

for (const engine of ENGINES) {
  describe.skipIf(engine.skipped !== undefined)(
    `tenant isolation on ${engineTitle(engine)}`,
    () => {
      let db: OpenDatabase
      beforeEach(async () => {
        db = await engine.open()
      })
      afterEach(async () => {
        await db.close()
      })

      it('confines tenant actors to their own jobs in every list and detail', async () => {
        const fixture = await dashboardApp({ gate: generous, connection: db.connection })
        const data = await seed(fixture)
        const all = (record: Record<string, string>) => Object.values(record).sort()

        expect(ids((await json(fixture, '/api/jobs', ACTORS.platformAdmin)).body)).toEqual(
          all(data.pending),
        )
        expect(ids((await json(fixture, '/api/failed', ACTORS.platformAdmin)).body)).toEqual(
          all(data.failed),
        )
        expect(ids((await json(fixture, '/api/jobs', ACTORS.tenantAAdmin)).body)).toEqual([
          data.pending.a,
        ])
        expect(ids((await json(fixture, '/api/failed', ACTORS.tenantAAdmin)).body)).toEqual([
          data.failed.a,
        ])
        expect(ids((await json(fixture, '/api/jobs', ACTORS.tenantBAdmin)).body)).toEqual([
          data.pending.b,
        ])
        expect(ids((await json(fixture, '/api/jobs?limit=1', ACTORS.tenantBAdmin)).body)).toEqual([
          data.pending.b,
        ])
        // Tenant callers get no scan count (it would count other tenants' rows), and their cursors
        // are sealed for them: another caller can't use one, and it reveals no row.
        const pageA = (await json(fixture, '/api/jobs?limit=1', ACTORS.tenantAAdmin)).body
        expect(pageA).not.toHaveProperty('scanned')
        expect(
          (await json(fixture, '/api/jobs?limit=1', ACTORS.platformAdmin)).body,
        ).toHaveProperty('scanned')
        const failedA = (await json(fixture, '/api/failed?limit=1', ACTORS.tenantAAdmin)).body
        expect(failedA).not.toHaveProperty('scanned')
        const platformPage = (await json(fixture, '/api/jobs?limit=1', ACTORS.platformAdmin)).body
        const stolen = await json(
          fixture,
          `/api/jobs?limit=1&cursor=${String(platformPage['next'])}`,
          ACTORS.tenantAAdmin,
        )
        expect(stolen.status).toBe(400)
        // A tenant sees only its own connections that can be listed, by name.
        const session = (await json(fixture, '/api/session', ACTORS.tenantAAdmin)).body
        expect(session['connections']).toEqual([{ name: 'database', listable: true }])
        // An unknown connection and one that can't be listed look the same to a tenant.
        const unknown = await json(fixture, '/api/jobs?connection=nope', ACTORS.tenantAAdmin)
        const notListable = await json(fixture, '/api/jobs?connection=sync', ACTORS.tenantAAdmin)
        expect(unknown.status).toBe(404)
        expect(unknown.body['code']).toBe('queue_dashboard_not_found')
        expect(notListable).toEqual(unknown)
        // An empty tenant id is still a tenant: it matches nothing.
        expect(ids((await json(fixture, '/api/jobs', ACTORS.emptyTenantAdmin)).body)).toEqual([])
        expect(ids((await json(fixture, '/api/failed', ACTORS.emptyTenantAdmin)).body)).toEqual([])

        // Platform callers see tenant ids; tenant callers never get the field.
        const platformRow = (
          (await json(fixture, '/api/jobs', ACTORS.platformAdmin)).body['items'] as Record<
            string,
            unknown
          >[]
        ).find((j) => j['id'] === data.pending.a)
        expect(platformRow?.['tenantId']).toBe(TENANT_A)
        const tenantRow = (
          (await json(fixture, '/api/jobs', ACTORS.tenantAAdmin)).body['items'] as Record<
            string,
            unknown
          >[]
        )[0]
        expect(tenantRow).not.toHaveProperty('tenantId')

        // Detail: own job yes; another tenant's or a platform job answers like an unknown id.
        expect(
          (await json(fixture, `/api/job?id=${data.pending.a}`, ACTORS.tenantAAdmin)).status,
        ).toBe(200)
        expect(
          (await json(fixture, `/api/job?id=${data.failed.a}`, ACTORS.tenantAAdmin)).status,
        ).toBe(200)
        for (const id of [
          data.pending.b,
          data.pending.none,
          data.failed.b,
          data.failed.none,
          'no-such-id',
        ]) {
          const { status, body } = await json(fixture, `/api/job?id=${id}`, ACTORS.tenantAAdmin)
          expect(status, id).toBe(404)
          expect(body['code']).toBe('queue_dashboard_not_found')
        }

        // A row edited in the database never reaches a tenant, even if it claims the tenant.
        await fixture.connection.run(
          sql`UPDATE jobs SET payload = REPLACE(payload, '"subject":"a"', '"subject":"z"') WHERE id = ${data.pending.a}`,
        )
        expect(ids((await json(fixture, '/api/jobs', ACTORS.tenantAAdmin)).body)).toEqual([])
        expect(
          (await json(fixture, `/api/job?id=${data.pending.a}`, ACTORS.tenantAAdmin)).status,
        ).toBe(404)
      })

      it('refuses every cross-tenant view and action to tenant actors', async () => {
        const fixture = await dashboardApp({ gate: generous, connection: db.connection })
        const data = await seed(fixture)
        const batchId = await fixture.manager
          .batch([SendMail.with({ to: 'x@x.test', subject: 'x' })])
          .dispatch()
        for (const path of [
          '/api/overview',
          '/api/completed',
          '/api/batches',
          `/api/batch?id=${batchId}`,
          '/api/workers',
          '/api/schedule',
        ]) {
          const { status, body } = await json(fixture, path, ACTORS.tenantAAdmin)
          expect(status, path).toBe(403)
          expect(body['code']).toBe('queue_dashboard_tenant_scope')
        }
        const session = (await json(fixture, '/api/session', ACTORS.tenantAAdmin)).body
        expect(session['tenant']).toBe(true)
        expect(
          (
            await post(
              fixture,
              'batches/cancel',
              { id: batchId, confirm: batchId },
              ACTORS.tenantAAdmin,
            )
          ).status,
        ).toBe(403)

        // Another tenant's (or a platform) failed job: not found, nothing changed.
        for (const id of [data.failed.b, data.failed.none]) {
          expect(
            (await post(fixture, 'failed/retry', { id, confirm: id }, ACTORS.tenantAAdmin)).status,
          ).toBe(404)
          expect(
            (await post(fixture, 'failed/forget', { id, confirm: id }, ACTORS.tenantAAdmin)).status,
          ).toBe(404)
        }
        expect((await fixture.manager.failed.all()).length).toBe(3)

        // Its own: allowed.
        expect(
          (
            await post(
              fixture,
              'failed/retry',
              { id: data.failed.a, confirm: data.failed.a },
              ACTORS.tenantAAdmin,
            )
          ).status,
        ).toBe(200)
        expect(await fixture.manager.failed.find(data.failed.a)).toBeUndefined()

        // Flush by a tenant removes only its own records; B's and the platform's stay.
        await fixture.dispatch(ChargeCard.with({ orderId: 'fa2', email: 'a@a.test' }), TENANT_A)
        await fixture.work()
        const flushed = (await (
          await post(fixture, 'failed/flush', { confirm: 'flush failed jobs' }, ACTORS.tenantAAdmin)
        ).json()) as Record<string, unknown>
        // The retried job failed again (still tenant A), plus the new one.
        expect(flushed).toEqual({ removed: 2, more: false })
        expect((await fixture.manager.failed.all()).map((f) => f.id).sort()).toEqual(
          [data.failed.b, data.failed.none].sort(),
        )
        const audit = fixture.logger.entries.find(
          (e) => e.message === 'queue dashboard: failed jobs flushed',
        )
        expect(audit?.fields).toMatchObject({ tenantId: TENANT_A, count: 2 })
      })

      it('hides the dashboard from tenant actors entirely under platformGate()', async () => {
        const fixture = await dashboardApp({ gate: platformGate(), connection: db.connection })
        await seed(fixture)
        for (const actor of [ACTORS.tenantAAdmin, ACTORS.tenantBAdmin, ACTORS.emptyTenantAdmin])
          for (const path of ['', '/api/jobs', '/api/failed', '/api/overview'])
            await expectSameAsUnknownPath(fixture, `${BASE}${path}`, { actor })
        expect(
          (await fixture.call(`${BASE}/api/jobs`, { actor: ACTORS.platformAdmin })).status,
        ).toBe(200)
      })
    },
  )
}
