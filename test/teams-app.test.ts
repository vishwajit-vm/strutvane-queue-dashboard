/**
 * A teams app (queue-dashboard#10). With tenancy on, the framework's ORM refuses hand-written SQL
 * on a table that has neither the tenant column nor `{ global: true }`, and, with no tenant active,
 * on any such table unless the work says it has none on purpose (`runWithoutTenant`). The
 * acceptance run saw `api/jobs`, `api/failed` and `api/workers` answer 500 for a platform operator.
 *
 * These tests register the schema a real app has after `node strut queue:table` and the
 * dashboard's own migration (replayed in the framework sandbox), then turn tenancy on.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  configureOrm,
  registerSchema,
  replayInSandbox,
  runWithTenant,
  type SchemaSnapshot,
  sql,
} from '@strutvane/framework/database'
import { queueTablesMigration } from '@strutvane/framework/queue'
import { afterEach, describe, expect, it } from 'vitest'
import { platformGate } from '../src/access.ts'
import { MIGRATION_FILE_NAME, MIGRATION_SOURCE } from '../src/install/stubs.ts'
import {
  ACTORS,
  ChargeCard,
  dashboardApp,
  permissionsFor,
  SendMail,
  TENANT_A,
} from './helpers/app.ts'

const BASE = '/_strutvane/queues'
const ALL = ['queueDashboard.view', 'queueDashboard.manage', 'queueDashboard.payloads']

/** The runtime schema `node strut migrate` writes for these migrations. */
async function snapshotOf(dashboardMigration: string): Promise<SchemaSnapshot> {
  const repo = resolve(import.meta.dirname, '..')
  mkdirSync(join(repo, '.vitest'), { recursive: true })
  const dir = mkdtempSync(join(repo, '.vitest', 'teams-'))
  try {
    writeFileSync(join(dir, '2026_01_01_000000_create_queue_tables.ts'), queueTablesMigration())
    writeFileSync(join(dir, MIGRATION_FILE_NAME), dashboardMigration)
    const replay = await replayInSandbox(dir)
    return {
      version: 1,
      tables: Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A booted dashboard app with jobs from a team, then the teams app's schema and tenancy. */
async function teamsApp(dashboardMigration = MIGRATION_SOURCE) {
  const fixture = await dashboardApp({
    gate: platformGate(),
    permissions: permissionsFor({ 'ops-1': ALL }),
  })
  // Jobs from a team, before tenancy is on (the queue's own tables are a framework concern).
  await fixture.dispatch(ChargeCard.with({ orderId: 'f1', email: 'a@a.test' }), TENANT_A)
  await fixture.work()
  await fixture.dispatch(SendMail.with({ to: 'a@a.test', subject: 'hi' }), TENANT_A)
  registerSchema(await snapshotOf(dashboardMigration))
  configureOrm({ tenancy: { column: 'tenant_id' } })
  return fixture
}

afterEach(() => {
  configureOrm({ tenancy: false })
  registerSchema({ version: 1, tables: {} })
})

describe('teams app', () => {
  it('a platform operator lists jobs, failed jobs and workers (200, not 500)', async () => {
    const fixture = await teamsApp()
    for (const path of ['jobs', 'failed', 'workers', 'overview']) {
      const response = await fixture.call(`${BASE}/api/${path}`, { actor: ACTORS.platformAdmin })
      expect(response.status, path).toBe(200)
    }
    const jobs = (await (
      await fixture.call(`${BASE}/api/jobs`, { actor: ACTORS.platformAdmin })
    ).json()) as { items: unknown[] }
    expect(jobs.items).toHaveLength(1)
    const failed = (await (
      await fixture.call(`${BASE}/api/failed`, { actor: ACTORS.platformAdmin })
    ).json()) as { items: unknown[] }
    expect(failed.items).toHaveLength(1)
  })

  it('the dashboard tables are global, so a team job may write its metrics row', async () => {
    const fixture = await teamsApp()
    const id = '0190a3c4-0000-7000-8000-00000000000a'
    await runWithTenant(TENANT_A, () =>
      fixture.connection.run(
        sql`INSERT INTO queue_dashboard_workers (id, host, pid, connection, queues, status, started_at, last_seen_at) VALUES (${id}, 'h', 1, 'database', 'default', 'idle', 1, 1)`,
      ),
    )
  })
})
