---
'@strutvane/queue-dashboard': patch
---

Teams apps (#10): jobs, failed jobs and workers no longer answer `500` for a platform operator.

- The migration creates the dashboard's tables `{ internal: true, global: true }`. In a teams app the ORM refuses every statement on a table that has neither the tenant column nor `global` (`tenant_scope_missing`). The tables hold no tenant data, and every team's jobs write them. If you installed 0.1.0 in a teams app, add a migration that drops `queue_dashboard_metrics`, `queue_dashboard_jobs` and `queue_dashboard_workers` and creates them again with `{ internal: true, global: true }`. They only hold metrics, which the dashboard rebuilds.
- A platform operator's request runs in `runWithoutTenant('queue dashboard: …')`, so the queue's own tables can be read on framework 0.5.x. The framework marks them global only from 0.6.x (framework#119). The scope is reported to the app's `onUnsafeTenancy` audit hook. A tenant actor's job list in a teams app needs that framework release.
