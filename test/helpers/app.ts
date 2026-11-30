/**
 * Shared test setup: a memory logger, a stepping clock, and a real booted Application with the
 * queue (database connection, real tables) and the dashboard provider, plus helpers to dispatch
 * and work jobs and to call the dashboard as a given actor.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Application, DatabaseConnectionToken, defineConfig } from '@strutvane/framework'
import type {
  Actor,
  LogFields,
  Logger,
  LogLevel,
  PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  type Clock,
  ClockToken,
  LoggerToken,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import {
  type Connection,
  runWithTenant,
  Connection as SqlConnection,
  sqliteDriver,
} from '@strutvane/framework/database'
import {
  createQueueTables,
  defineJob,
  type JobDefinition,
  type QueueManager,
  QueueManagerToken,
} from '@strutvane/framework/queue'
import { afterEach } from 'vitest'
import type { DashboardGate } from '../../src/access.ts'
import { createDashboardTables } from '../../src/metrics/tables.ts'
import {
  QueueDashboardGateToken,
  QueueDashboardRecorderToken,
  QueueDashboardServiceProvider,
} from '../../src/provider.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Every message and field, as one string (for "no secret anywhere" assertions). */
  dump(): string {
    return JSON.stringify(this.entries)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 10, 29, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'queue-dashboard-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** A real in-memory SQLite connection, closed after the test. */
export function sqliteConnection(): Connection {
  const connection = new SqlConnection(sqliteDriver(':memory:'))
  cleanups.push(() => connection.close())
  return connection
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** Actors for the access matrix. */
export const ACTORS: {
  readonly platformAdmin: Actor
  readonly platformViewer: Actor
  readonly tenantAAdmin: Actor
  readonly tenantBAdmin: Actor
  readonly emptyTenantAdmin: Actor
} = {
  platformAdmin: { id: 'ops-1', type: 'user', roles: ['admin'], attrs: {} },
  platformViewer: { id: 'ops-2', type: 'user', roles: ['support'], attrs: {} },
  tenantAAdmin: { id: 'a-1', type: 'user', roles: ['admin'], tenantId: TENANT_A, attrs: {} },
  tenantBAdmin: { id: 'b-1', type: 'user', roles: ['admin'], tenantId: TENANT_B, attrs: {} },
  emptyTenantAdmin: { id: 'e-1', type: 'user', roles: ['admin'], tenantId: '', attrs: {} },
}

/** A PermissionProvider granting each actor id exactly the listed permissions. */
export function permissionsFor(
  grants: Readonly<Record<string, readonly string[]>>,
): PermissionProvider {
  return {
    async can(actor, permission) {
      const allowed = actor !== null && (grants[actor.id] ?? []).includes(permission)
      return allowed
        ? { allowed: true, reason: 'allow:test' }
        : { allowed: false, reason: 'default-deny' }
    },
    async filterFor() {
      throw new Error('not used by the dashboard')
    },
  }
}

/** A job that always succeeds. */
export const SendMail: JobDefinition<{ to: string; subject: string }> = defineJob({
  name: 'send-mail',
  tries: 1,
  async handle(_data: { to: string; subject: string }) {},
})

/** A job that always fails, with secrets in its error message (redaction tests). */
export const ChargeCard: JobDefinition<{ orderId: string; email: string }> = defineJob({
  name: 'charge-card',
  tries: 1,
  async handle(_data: { orderId: string; email: string }) {
    const error = new Error('card declined: Bearer abcdefghijklmnop password=hunter2')
    Object.assign(error, { code: 'card_declined' })
    throw error
  },
})

/** What {@link dashboardApp} returns. */
export interface DashboardApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly manager: QueueManager
  /** Call the dashboard as `actor` (default: anonymous) from `ip`. */
  call(
    path: string,
    init?: RequestInit & { actor?: Actor | null; ip?: string; host?: string },
  ): Promise<Response>
  /** Write the recorder's buffer now. */
  flush(): Promise<void>
  /** Dispatch a job, optionally inside a tenant. */
  dispatch(
    call: Parameters<QueueManager['dispatch']>[0],
    tenant?: string,
  ): Promise<string | undefined>
  /** Work every available job on the default connection. */
  work(): Promise<number>
}

/** Options for {@link dashboardApp}. */
export interface DashboardAppOptions {
  readonly settings?: Readonly<Record<string, unknown>>
  readonly queue?: Readonly<Record<string, unknown>>
  readonly env?: Readonly<Record<string, string>>
  readonly gate?: DashboardGate
  readonly permissions?: PermissionProvider
  /** Use this connection instead of a fresh SQLite one (real-engine suites). */
  readonly connection?: Connection
  /** Create the queue and dashboard tables (default true). */
  readonly tables?: boolean
}

/**
 * A real Application with the queue on a database connection (SQLite by default) and the
 * dashboard provider, booted, with the queue and dashboard tables created.
 */
export async function dashboardApp(options: DashboardAppOptions = {}): Promise<DashboardApp> {
  const basePath = tempDir('queue-dashboard-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const env = {
    APP_NAME: 'Queue Dashboard Test',
    APP_ENV: 'testing',
    APP_DEBUG: 'false',
    APP_URL: 'http://localhost',
    APP_KEY,
    QUEUE_CONNECTION: 'database',
    ...options.env,
  }
  const queueSettings = options.queue
  const dashboardSettings = options.settings ?? {}
  const app = Application.configure({ basePath, env })
    .withConfig({
      app: defineConfig((reader) => ({
        name: reader.string('APP_NAME', 'app'),
        env: reader.string('APP_ENV', 'production'),
        debug: reader.boolean('APP_DEBUG', false),
        url: reader.string('APP_URL', 'http://localhost'),
        key: reader.string('APP_KEY', ''),
      })),
      queueDashboard: defineConfig(() => dashboardSettings),
      ...(queueSettings === undefined ? {} : { queue: defineConfig(() => queueSettings) }),
    })
    .withProviders([QueueDashboardServiceProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  const connection = options.connection ?? sqliteConnection()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  if (options.gate !== undefined) app.container.value(QueueDashboardGateToken, options.gate)
  if (options.permissions !== undefined)
    app.container.value(PermissionProviderToken, options.permissions)
  await app.boot()
  if (options.tables !== false) {
    await createQueueTables(connection)
    await createDashboardTables(connection)
  }
  const manager = app.make(QueueManagerToken)
  manager.jobs.register(SendMail, ChargeCard)
  cleanups.push(async () => {
    await app.shutdown()
  })
  return {
    app,
    logger,
    clock,
    connection,
    manager,
    call(path, init = {}) {
      const { actor = null, ip = '127.0.0.1', host, ...rest } = init
      const url = `http://${host ?? 'localhost'}${path}`
      return app.handle(new Request(url, rest), {
        ip,
        testing: { ...(actor === null ? {} : { actor }) },
      })
    },
    async flush() {
      await app.make(QueueDashboardRecorderToken).flush()
    },
    dispatch(call, tenant) {
      return tenant === undefined
        ? manager.dispatch(call)
        : runWithTenant(tenant, () => manager.dispatch(call))
    },
    async work() {
      let count = 0
      for (;;) {
        const result = await manager.processNext(manager.defaultConnection, [
          'default',
          'mail',
          'billing',
        ])
        if (result === undefined) return count
        count++
      }
    },
  }
}
