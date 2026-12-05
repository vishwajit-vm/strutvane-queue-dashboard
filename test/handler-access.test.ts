/**
 * The dashboard on a real booted Application (the framework's kernel and `http.onRequest` hook):
 * closed by default (every path answers exactly like a path the app doesn't have), local mode only
 * on loopback and read-only unless asked, the gate,
 * defensive headers, methods, unknown routes, internal errors that reveal nothing, and the
 * provider's boot rules.
 */
import { randomBytes } from 'node:crypto'
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import { createDashboardHandler } from '../src/http/handler.ts'
import { createRedactor } from '../src/redact.ts'
import { resolveSettings } from '../src/settings.ts'
import {
  ACTORS,
  dashboardApp,
  expectSameAsUnknownPath,
  MemoryLogger,
  SendMail,
} from './helpers/app.ts'

const BASE = '/_strutvane/queues'

describe('closed by default', () => {
  it("answers the page, the assets and the API exactly like the app's own 404 without a gate", async () => {
    const fixture = await dashboardApp()
    for (const path of [
      '',
      '/',
      '/assets/app.js',
      '/assets/app.css',
      '/api/session',
      '/api/overview',
      '/api/nope',
    ])
      await expectSameAsUnknownPath(fixture, `${BASE}${path}`, { actor: ACTORS.platformAdmin })
    await expectSameAsUnknownPath(fixture, `${BASE}/api/failed/flush`, {
      method: 'POST',
      actor: ACTORS.platformAdmin,
    })
    // The dashboard's own CSP and text/plain body never reach a caller who may not open it.
    const response = await fixture.call(`${BASE}/api/session`, { actor: ACTORS.platformAdmin })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-security-policy') ?? '').not.toContain(
      "default-src 'none'",
    )
    expect(response.headers.get('content-type')).not.toContain('text/plain')
  })

  it("the handler's own fetch still answers a plain 404 for adapters without a fallback", async () => {
    const handler = createDashboardHandler({
      settings: resolveSettings(undefined),
      source: () => {
        throw new Error('a hidden request must not read the queue')
      },
      metrics: () => undefined,
      gate: () => undefined,
      csrfKeys: [randomBytes(32)],
      appEnv: 'production',
      now: () => 0,
      logger: new MemoryLogger(),
      redactor: createRedactor(),
    })
    const hidden = await handler.fetch(new Request(`http://localhost${BASE}`), { actor: null })
    expect(hidden.status).toBe(404)
    expect(await hidden.text()).toBe('Not Found')
    expect(await handler.serve(new Request(`http://localhost${BASE}`), { actor: null })).toBe(
      undefined,
    )
    expect(await handler.serve(new Request('http://localhost/elsewhere'), { actor: null })).toBe(
      undefined,
    )
  })

  it('leaves every other path to the app', async () => {
    const fixture = await dashboardApp()
    const up = await fixture.call('/up')
    expect(up.status).toBe(200)
    await expectSameAsUnknownPath(fixture, '/_strutvane/queuesX')
  })

  it('does not exist at all when disabled', async () => {
    const fixture = await dashboardApp({ settings: { enabled: false }, env: { APP_ENV: 'local' } })
    const response = await fixture.call(BASE)
    expect(response.status).toBe(404)
    expect(response.headers.get('content-security-policy') ?? '').not.toContain(
      "script-src 'nonce-",
    )
  })
})

describe('local mode', () => {
  it('opens on loopback while APP_ENV=local, read-only and without payloads by default', async () => {
    const fixture = await dashboardApp({ env: { APP_ENV: 'local' } })
    const page = await fixture.call(BASE)
    expect(page.status).toBe(200)
    const session = (await (await fixture.call(`${BASE}/api/session`)).json()) as Record<
      string,
      unknown
    >
    expect(session).toMatchObject({
      mode: 'local',
      tenant: false,
      abilities: { manage: false, payloads: false },
    })
  })

  it('allows actions in local mode only when localManage is on', async () => {
    const fixture = await dashboardApp({
      env: { APP_ENV: 'local' },
      settings: { localManage: true },
    })
    const session = (await (await fixture.call(`${BASE}/api/session`)).json()) as Record<
      string,
      unknown
    >
    expect(session['abilities']).toEqual({ manage: true, payloads: false })
  })

  it('shows payloads in local mode only when localPayloads is on', async () => {
    const fixture = await dashboardApp({
      env: { APP_ENV: 'local' },
      settings: { localPayloads: true },
    })
    const session = (await (await fixture.call(`${BASE}/api/session`)).json()) as Record<
      string,
      unknown
    >
    expect(session['abilities']).toEqual({ manage: false, payloads: true })
  })

  it('stays closed for a remote peer, a foreign host, or when switched off', async () => {
    const fixture = await dashboardApp({ env: { APP_ENV: 'local' } })
    await expectSameAsUnknownPath(fixture, BASE, { ip: '203.0.113.7' })
    await expectSameAsUnknownPath(fixture, BASE, { headers: { 'x-forwarded-for': '203.0.113.7' } })
    // A foreign host (DNS rebinding) never gets the page: the framework refuses unknown hosts
    // (400) before the hook runs, and the dashboard itself would answer 404.
    expect((await fixture.call(BASE, { host: 'evil.test' })).status).not.toBe(200)
    const off = await dashboardApp({ env: { APP_ENV: 'local' }, settings: { local: false } })
    await expectSameAsUnknownPath(off, BASE)
  })

  it('never applies outside APP_ENV=local', async () => {
    const fixture = await dashboardApp({ env: { APP_ENV: 'production' } })
    await expectSameAsUnknownPath(fixture, BASE)
  })

  it('applies the IP allow-list before local mode', async () => {
    const fixture = await dashboardApp({
      env: { APP_ENV: 'local' },
      settings: { ipAllowList: ['10.0.0.0/8'] },
    })
    await expectSameAsUnknownPath(fixture, BASE)
  })
})

describe('with platformGate()', () => {
  it('admits platform admins and nobody else', async () => {
    const fixture = await dashboardApp({ gate: platformGate() })
    expect((await fixture.call(BASE, { actor: ACTORS.platformAdmin })).status).toBe(200)
    for (const actor of [null, ACTORS.platformViewer, ACTORS.tenantAAdmin, ACTORS.emptyTenantAdmin])
      await expectSameAsUnknownPath(fixture, BASE, { actor })
  })

  it('serves the page with a nonce CSP and defensive headers, and the assets with their types', async () => {
    const fixture = await dashboardApp({ gate: platformGate() })
    const page = await fixture.call(`${BASE}/`, { actor: ACTORS.platformAdmin })
    const csp = page.headers.get('content-security-policy') ?? ''
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1]
    expect(nonce).toBeDefined()
    const html = await page.text()
    expect(html).toContain(`nonce="${nonce}"`)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    // A fresh nonce per response.
    const again = await fixture.call(BASE, { actor: ACTORS.platformAdmin })
    expect(again.headers.get('content-security-policy')).not.toBe(csp)
    const js = await fixture.call(`${BASE}/assets/app.js`, { actor: ACTORS.platformAdmin })
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const css = await fixture.call(`${BASE}/assets/app.css`, { actor: ACTORS.platformAdmin })
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
  })

  it('answers unknown routes and wrong methods with problems', async () => {
    const fixture = await dashboardApp({ gate: platformGate() })
    const unknown = await fixture.call(`${BASE}/api/secrets`, { actor: ACTORS.platformAdmin })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ code: 'queue_dashboard_not_found' })
    const post = await fixture.call(`${BASE}/api/overview`, {
      method: 'POST',
      actor: ACTORS.platformAdmin,
    })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
    const get = await fixture.call(`${BASE}/api/failed/retry`, { actor: ACTORS.platformAdmin })
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')
  })

  it('answers an internal failure with a fixed problem and logs only names and codes', async () => {
    const fixture = await dashboardApp({ gate: platformGate() })
    await fixture.connection.run(sql`DROP TABLE failed_jobs`)
    const response = await fixture.call(`${BASE}/api/failed`, { actor: ACTORS.platformAdmin })
    expect(response.status).toBe(500)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['code']).toBe('queue_dashboard_internal_error')
    expect(JSON.stringify(body)).not.toMatch(/failed_jobs|SELECT|sqlite/i)
    expect(
      fixture.logger.entries.some(
        (e) => e.level === 'error' && e.message.includes('a request failed'),
      ),
    ).toBe(true)
  })

  it('refuses invalid queries with a 400 problem', async () => {
    const fixture = await dashboardApp({ gate: platformGate() })
    for (const path of [
      '/api/jobs?evil=1',
      '/api/jobs?limit=0',
      '/api/jobs?state=all',
      '/api/jobs?cursor=x!',
      '/api/overview?window=1y',
      "/api/job?id=a'b",
      '/api/job',
    ])
      expect(
        (await fixture.call(`${BASE}${path}`, { actor: ACTORS.platformAdmin })).status,
        path,
      ).toBe(400)
  })
})

describe('provider boot', () => {
  it('stops the boot on an invalid setting, naming it', async () => {
    await expect(dashboardApp({ settings: { path: 'no-slash' } })).rejects.toThrow(
      /path must be a URL path/,
    )
    await expect(dashboardApp({ settings: { metrics: { retentionDays: 0 } } })).rejects.toThrow(
      /metrics\.retentionDays/,
    )
  })

  it('keeps metrics in memory when the default connection is sync', async () => {
    const fixture = await dashboardApp({ gate: platformGate(), env: { QUEUE_CONNECTION: 'sync' } })
    expect(fixture.manager.defaultConnection).toBe('sync')
    await fixture.dispatch(SendMail.with({ to: 'a@example.test', subject: 'now' }))
    await fixture.flush()
    const response = await fixture.call(`${BASE}/api/completed?status=processed`, {
      actor: ACTORS.platformAdmin,
    })
    const body = (await response.json()) as { items: { job: string; connection: string }[] }
    expect(body.items).toEqual([expect.objectContaining({ job: 'send-mail', connection: 'sync' })])
    // Nothing was written to the database tables.
    const rows = await fixture.connection.run(sql`SELECT COUNT(*) AS n FROM queue_dashboard_jobs`)
    expect(Number(rows.rows[0]?.['n'])).toBe(0)
    const batches = await fixture.call(`${BASE}/api/batches`, { actor: ACTORS.platformAdmin })
    expect(batches.status).toBe(503)
  })

  it('serves under a custom path', async () => {
    const fixture = await dashboardApp({ gate: platformGate(), settings: { path: '/ops/queues' } })
    expect((await fixture.call('/ops/queues', { actor: ACTORS.platformAdmin })).status).toBe(200)
    expect((await fixture.call(BASE, { actor: ACTORS.platformAdmin })).status).toBe(404)
  })
})
