# @strutvane/queue-dashboard

**A queue dashboard for Strutvane apps, in the spirit of Laravel Horizon.** See throughput, wait time, runtime percentiles and failure rate per queue; browse pending, delayed, reserved, completed and failed jobs; open a job with its payload (redacted, and only if you may); retry, forget or flush failed jobs; follow batches, workers and the schedule. Closed by default, platform operators only, tenant-safe.

| | |
|---|---|
| Package | `@strutvane/queue-dashboard` 0.1.0 (first release; needs `@strutvane/framework` 0.4, 0.5 or 0.6; the queue arrived in 0.3) |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| License | MIT ([LICENSE](LICENSE)); the name is covered by [TRADEMARKS.md](TRADEMARKS.md) |

## Install

```bash
node strut add queue-dashboard   # installs the package and runs its installer
node strut queue:table           # the queue's own tables, if you haven't yet
node strut migrate               # the dashboard's tables
```

If you installed the package yourself (`npm install @strutvane/queue-dashboard`), `node strut install:queue-dashboard` runs the same installer (framework 0.5 or later). The installer writes `config/queue-dashboard.ts` and a migration, adds `QUEUE_DASHBOARD_ENABLED` to `.env` and `.env.example`, and lists `QueueDashboardServiceProvider` in `bootstrap/providers.ts`. Running it twice changes nothing; `node strut remove queue-dashboard` undoes the edits and keeps your config, migration and data.

## Open it

The dashboard lives at **`/_strutvane/queues`** and, until you grant access, answers everyone exactly like a path your app doesn't have (your app's own 404):

```ts
// app/providers/app.provider.ts
import { platformGate, QueueDashboardGateToken } from '@strutvane/queue-dashboard/provider'

export class AppServiceProvider extends ServiceProvider {
  override register(app: Application): void {
    app.container.value(QueueDashboardGateToken, platformGate())
  }
}
```

`platformGate()` admits **platform** actors only, never a tenant's own admin. With `@strutvane/auth` (or any PermissionProvider) it asks for these permissions, all on the resource `queueDashboard` (the shape `<resource>.<action>` that auth enforces):

| Permission | Allows |
|---|---|
| `queueDashboard.view` | Opening the dashboard (read-only, payloads hidden) |
| `queueDashboard.manage` | Retry, forget and flush failed jobs; cancel batches |
| `queueDashboard.payloads` | Seeing job payloads (redacted) |

**Add `queueDashboard` to `wildcardExclude` in `config/auth.ts`.** Otherwise a role granted `'*'` (an app's usual `admin`) covers all three, payloads and actions included. Excluded, the resource is reached only by exact grants:

```ts
// config/auth.ts
wildcardExclude: ['user', 'session', 'role', 'auditEvent', 'queueDashboard'],
roles: {
  admin: { scope: 'global', permissions: ['*', 'queueDashboard.view', 'queueDashboard.manage'] },
  support: { scope: 'global', permissions: ['queueDashboard.view', 'queueDashboard.payloads'] },
},
```

Without a PermissionProvider, the platform roles you pass (`platformGate({ roles: ['admin'], payloadRoles: ['support'] })`) decide; payloads stay hidden unless you name a role.

**On your own machine:** with `APP_ENV=local` and no gate, the dashboard opens **read-only** for requests to `localhost` from `localhost`: retry, forget and flush only with `localManage: true`, payloads only with `localPayloads: true`. Requests that carry proxy headers (ngrok, nginx, a dev-server proxy: anything that adds `X-Forwarded-*` or `Forwarded`) never open local mode. A proxy on the same machine that adds no such header, or a raw TCP tunnel (`ssh -R`, `socat`), can't be told apart from your own browser, which is why local mode never changes anything unless you opt in. Set `local: false` in `config/queue-dashboard.ts` to turn it off.

### Your own gate

```ts
app.container.value(QueueDashboardGateToken, {
  authorize: (request, { actor }) => actor !== null && actor.tenantId === undefined && actor.roles.includes('ops'),
  can: (ability, { actor }) => ability === 'manage' && actor?.roles.includes('ops-lead') === true,
})
```

Only a literal `true` allows; a gate that throws hides the dashboard. Whatever your gate allows, **a signed-in actor with a `tenantId` only ever sees its own tenant's jobs**: lists and details show only jobs whose signed envelope names its tenant, every view that spans tenants (overview, completed, batches, workers, schedule) answers 403, and its flush removes only its own failed jobs.

**Teams apps (ORM tenancy on).** The dashboard's own tables are shared bookkeeping (`{ internal: true, global: true }`): they hold no tenant data, and jobs of every team write them. A platform operator's requests run in `runWithoutTenant` (reported to your `onUnsafeTenancy` audit hook), because the framework marks its queue tables global only from 0.6.x (framework#119). Until then, a tenant actor's job list in a teams app needs that framework release.

## What you see

- **Overview:** jobs per minute, processed, failed, failure rate, p50/p95/p99 runtime, jobs waiting now, active workers, a throughput chart, and a table per queue (pending, delayed, reserved, how long the oldest runnable job has waited) and per job. Windows: 15 minutes to 7 days.
- **Jobs:** pending, delayed and reserved jobs of a database connection, oldest first, filtered by queue and job name, paged with a cursor.
- **Completed:** recent outcomes (processed, failed, released for a retry, skipped), with runtime and error code.
- **Failed:** failed jobs with their (redacted) error, retry and forget per job, flush all.
- **Job detail:** state, attempts, tries, timeout, backoff, chain, batch, unique lock, error and stack (redacted), recorded history, and the payload if you may see it.
- **Batches:** progress, counts, members; cancel a running batch.
- **Workers:** each `queue:work` process with its heartbeat, counters and last error; silent ones are marked stale.
- **Schedule:** your scheduled tasks, if you connect a source (below).

## Payloads and redaction

Payloads can hold personal data, so they are **hidden by default**. When shown, keys that look like secrets (the framework's list: `password`, `token`, `apiKey`, `cardNumber`, …) and the keys you list in `redact` (default config: `email`, `phone`) are replaced by `[REDACTED]` at any depth; `Bearer`/`Basic` values, URL credentials, JWTs and `key=value` secrets inside strings are masked; long strings, big arrays and deep objects are cut. Error messages and stacks can quote the data that caused the failure, so they follow the same rule: without the payloads permission you see the error name and code only; with it, the message and stack, redacted. A row edited in the database (its signature no longer matches `APP_KEY`) is shown as **unverified**, with nothing from its payload.

## Actions

Retry, forget, flush and cancel are POST requests that need the page's CSRF token (`X-Queue-Dashboard-Csrf`), the framework's own CSRF token (the page echoes the `XSRF-TOKEN` cookie in `X-XSRF-TOKEN`), a same-origin request, JSON, and a **typed confirmation**: `{ "id": "<id>", "confirm": "<id>" }`, or `{ "confirm": "flush failed jobs" }`. Every action is audited through the framework logger (`warn` for destructive ones), or through your own hook. So is every job detail sent with its payload visible (`action: 'view_payload'`, the job id, never the data):

```ts
import { QueueDashboardAuditToken } from '@strutvane/queue-dashboard/provider'
app.container.value(QueueDashboardAuditToken, (event) => auditLog.write(event)) // { action, actorId, tenantId, target, count, outcome, … }
```

Retrying runs a job again (it may send an e-mail twice): jobs should be idempotent (RFC-0006). Under the `sync` connection the retried job runs inside the request. "Same origin" means the `Origin` is the origin the browser used to reach the app, its scheme with the `Host` it asked for (the framework's own rule), so actions also work behind a port mapping such as the Docker dev setup, where the server's request URLs name its bind address (`http://127.0.0.1:3000`) while the browser is on `http://localhost:3000`. Another site, scheme or port, a sibling subdomain, `null` and `Sec-Fetch-Site: cross-site`/`same-site` are refused even with valid tokens. Refused actions (bad CSRF token, missing permission) are audited too, with `outcome: 'refused'`. List cursors are sealed and only work for the caller they were issued to.

## How metrics are collected

The provider subscribes to the queue's observability events in every process that boots the app (web servers record dispatches, `queue:work` records runs and its heartbeat). Events carry ids, names, timings and error codes, never job data. The recorder buffers in memory and writes every `flushSeconds` to `queue_dashboard_metrics` (per minute, queue and job, with a runtime histogram), `queue_dashboard_jobs` (recent outcomes) and `queue_dashboard_workers`, and prunes them by `retentionDays` and `recentHours`. If the tables are missing it warns at most once a minute and keeps going: the queue is never slowed or broken by the dashboard.

Apps whose default queue connection is `sync` keep metrics in memory (jobs run in the process that dispatched them). Connections whose driver keeps jobs outside the database (Redis) show sizes on the overview but can't list jobs.

## Connect the schedule

```ts
import { QueueDashboardScheduleToken } from '@strutvane/queue-dashboard/provider'
app.container.value(QueueDashboardScheduleToken, {
  tasks: (now) => schedule.tasks.map((task) => ({ name: task.name, expression: task.expression, nextRunAt: nextRun(task, now) })),
})
```

## Configuration (`config/queue-dashboard.ts`)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` (`QUEUE_DASHBOARD_ENABLED`) | Serve the dashboard (still closed until access is granted) |
| `path` | `/_strutvane/queues` | URL prefix |
| `local` | `true` | Open on loopback, read-only, while `APP_ENV=local` and no gate is bound |
| `localManage` | `false` | Allow retry, forget, flush and cancel in local mode |
| `localPayloads` | `false` | Show payloads (redacted) in local mode |
| `ipAllowList` | none | Client IPs or CIDR ranges allowed to reach it |
| `redact` | `[]` (installer: `['email', 'phone']`) | More payload keys to hide |
| `pollSeconds` | `5` | Page refresh interval (2–300) |
| `metrics.enabled` | `true` | Record metrics |
| `metrics.retentionDays` | `7` | Days of per-minute metrics (1–90) |
| `metrics.recentHours` | `24` | Hours of recent outcomes (1–720) |
| `metrics.flushSeconds` | `5` | Seconds between writes (1–300) |

An invalid value stops the boot and names the setting.

## API

The page is a thin client of a JSON API under the same path (GET `api/session`, `api/overview`, `api/jobs`, `api/completed`, `api/failed`, `api/job`, `api/batches`, `api/batch`, `api/workers`, `api/schedule`; POST `api/failed/retry`, `api/failed/forget`, `api/failed/flush`, `api/batches/cancel`). Errors are RFC 9457 problems with lowercase codes (`queue_dashboard_*`) and a hint. The same access rules apply to the API. Schedule task names, descriptions and expressions, and payload object keys, are redacted like payload values.

## Security

See [THREAT-MODEL.md](THREAT-MODEL.md) and [SECURITY.md](SECURITY.md). Report vulnerabilities privately (Security tab → Report a vulnerability).

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
