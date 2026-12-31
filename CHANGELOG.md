# @strutvane/queue-dashboard

## 0.1.2

### Patch Changes

- c26b308: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- 75f9cf9: Teams apps (#10): jobs, failed jobs and workers no longer answer `500` for a platform operator.
  
  - The migration creates the dashboard's tables `{ internal: true, global: true }`. In a teams app the ORM refuses every statement on a table that has neither the tenant column nor `global` (`tenant_scope_missing`). The tables hold no tenant data, and every team's jobs write them. If you installed 0.1.0 in a teams app, add a migration that drops `queue_dashboard_metrics`, `queue_dashboard_jobs` and `queue_dashboard_workers` and creates them again with `{ internal: true, global: true }`. They only hold metrics, which the dashboard rebuilds.
  - A platform operator's request runs in `runWithoutTenant('queue dashboard: …')`, so the queue's own tables can be read on framework 0.5.x. The framework marks them global only from 0.6.x (framework#119). The scope is reported to the app's `onUnsafeTenancy` audit hook. A tenant actor's job list in a teams app needs that framework release.

## 0.1.0

### Minor Changes

- First release of `@strutvane/queue-dashboard`, a queue dashboard in the spirit of Laravel Horizon, for the queue in `@strutvane/framework` (RFC-0006, since 0.3). Plain 0.x versioning (no `-next` tag); `@strutvane/framework` is a peer at `^0.4.0 || ^0.5.0` (the 0.4 and 0.5 release lines; `strutvane.compat` is the same, so the 0.4 and 0.5 CLIs accept the package), built and tested against 0.5.0.
  
  - **Overview:** throughput, failure rate and p50/p95/p99 runtime per queue and per job over 15 minutes to 7 days, live pending/delayed/reserved counts and the oldest runnable job's wait, active workers and a throughput chart. Metrics come from the queue's observability events (ids, names, timings and error codes only), buffered and written to the dashboard's own tables with retention.
  - **Jobs:** pending, delayed and reserved jobs (database connections), recent outcomes, failed jobs, cursor paging and filters; job detail with chain, batch, error, stack and history. Payloads are hidden unless the caller has `queueDashboard.payloads`, always redacted (secret-looking keys, the app's own keys, secrets in strings and in object keys), and every detail shown with its payload is audited (`view_payload`). Rows whose signature no longer verifies are shown as unverified.
  - **Actions:** retry, forget and flush failed jobs, cancel batches: same-origin, CSRF token, JSON, typed confirmation, `queueDashboard.manage`, audited to the framework logger or the app's hook.
  - **Batches, workers (heartbeats) and the schedule** (through an optional source the app binds).
  - **Access is closed by default:** `platformGate()` (platform actors with `queueDashboard.view`; add `queueDashboard` to auth's `wildcardExclude`), or read-only on loopback while `APP_ENV=local` (`localManage` / `localPayloads` to opt in). A hidden dashboard answers like any path the app doesn't have. Tenant actors only ever see their own tenant's jobs and never a cross-tenant view, whatever the gate allows.
  - **Installer:** `node strut install:queue-dashboard` writes `config/queue-dashboard.ts`, a migration and `QUEUE_DASHBOARD_ENABLED`, and registers the provider; idempotent and reversible.
