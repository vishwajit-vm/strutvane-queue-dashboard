/**
 * Actions from the app's own page, through the framework's real CSRF check (queue-dashboard#23).
 *
 * Unlike `handler-actions.test.ts`, these requests carry a session cookie, as a browser does, so
 * the framework's own check runs first (it needs the `XSRF-TOKEN` cookie echoed in `X-XSRF-TOKEN`)
 * and then the dashboard's (same origin + its own token). The request URL is built the way the
 * framework's server builds it: from the address it is bound to, which behind the Docker dev port
 * mapping is `http://127.0.0.1:3000` while the browser is on `http://localhost:3000`.
 */
import { describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import {
  ACTORS,
  ChargeCard,
  type DashboardApp,
  dashboardApp,
  permissionsFor,
} from './helpers/app.ts'

const BASE = '/_strutvane/queues'
const ALL = ['queueDashboard.view', 'queueDashboard.manage', 'queueDashboard.payloads']
const SESSION = 'strutvane_session=s3ss10n-value'

async function app(): Promise<DashboardApp> {
  return dashboardApp({ gate: platformGate(), permissions: permissionsFor({ 'ops-1': ALL }) })
}

interface Browser {
  /** The address the server's request URLs use (its bind address). */
  readonly server: string
  /** The `Host` header the browser sends. */
  readonly host: string
}

function send(fixture: DashboardApp, at: Browser, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('host', at.host)
  return fixture.app.handle(new Request(`${at.server}${BASE}${path}`, { ...init, headers }), {
    ip: '127.0.0.1',
    testing: { actor: ACTORS.platformAdmin },
  })
}

/** What the page has after loading: its dashboard token and the framework's XSRF cookie. */
async function load(fixture: DashboardApp, at: Browser) {
  const response = await send(fixture, at, '/api/session', { headers: { cookie: SESSION } })
  expect(response.status).toBe(200)
  const { csrf } = (await response.json()) as { csrf: string }
  const xsrf = response.headers
    .getSetCookie()
    .map((c) => /^XSRF-TOKEN=([^;]*)/.exec(c)?.[1])
    .find((v) => v !== undefined)
  if (xsrf === undefined) throw new Error('the framework issued no XSRF-TOKEN cookie')
  return { csrf, xsrf: decodeURIComponent(xsrf) }
}

async function failedJob(fixture: DashboardApp): Promise<string> {
  const id = await fixture.dispatch(ChargeCard.with({ orderId: 'o1', email: 'x@example.test' }))
  await fixture.work()
  if (id === undefined) throw new Error('not dispatched')
  return id
}

/** A Retry click: the headers the page's script sends (see `src/ui/assets.ts`). */
async function retry(
  fixture: DashboardApp,
  at: Browser,
  id: string,
  override: Record<string, string | null> = {},
): Promise<Response> {
  const { csrf, xsrf } = await load(fixture, at)
  const headers: Record<string, string> = {}
  const base: Record<string, string | null> = {
    cookie: `${SESSION}; XSRF-TOKEN=${encodeURIComponent(xsrf)}`,
    'content-type': 'application/json',
    accept: 'application/json',
    origin: `http://${at.host}`,
    'sec-fetch-site': 'same-origin',
    'x-queue-dashboard-csrf': csrf,
    'x-xsrf-token': xsrf,
    ...override,
  }
  for (const [name, value] of Object.entries(base)) if (value !== null) headers[name] = value
  return send(fixture, at, '/api/failed/retry', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id, confirm: id }),
  })
}

const DOCKER: Browser = { server: 'http://127.0.0.1:3000', host: 'localhost:3000' }

describe('actions from the app’s own page (a real browser request)', () => {
  it.each([
    ['localhost through the Docker port mapping', DOCKER],
    [
      '127.0.0.1, the bind address itself',
      { server: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' },
    ],
    [
      'APP_URL, when the request URL already is it',
      { server: 'http://localhost', host: 'localhost' },
    ],
  ])('Retry works on %s', async (_, at) => {
    const fixture = await app()
    const id = await failedJob(fixture)
    const response = await retry(fixture, at, id)
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await fixture.manager.failed.find(id)).toBeUndefined()
  })

  it.each([
    ['another site', { origin: 'http://evil.test' }],
    ['the same host on another scheme', { origin: 'https://localhost:3000' }],
    ['the same host on another port', { origin: 'http://localhost:3001' }],
    ['a null origin', { origin: 'null' }],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    [
      'a sibling subdomain',
      { origin: 'http://admin.localhost:3000', 'sec-fetch-site': 'same-site' },
    ],
    ["no framework token (the page's old behaviour)", { 'x-xsrf-token': null }],
    ['no dashboard token', { 'x-queue-dashboard-csrf': null }],
  ])('is still refused for %s, even with every other check valid', async (_, override) => {
    const fixture = await app()
    const id = await failedJob(fixture)
    const response = await retry(fixture, DOCKER, id, override)
    // 419 from the framework's check or 403 from the dashboard's: refused either way.
    expect([403, 419]).toContain(response.status)
    expect(['csrf_token_mismatch', 'queue_dashboard_csrf_mismatch']).toContain(
      ((await response.json()) as { code: string }).code,
    )
    expect(await fixture.manager.failed.find(id)).toBeDefined()
  })
})
