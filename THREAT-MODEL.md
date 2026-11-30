# Threat model

Package: `@strutvane/queue-dashboard` · Last reviewed: 2026-11-29 for version 0.3.0-next.0 (first
version; written before the code, then updated with the test that proves each mitigation)

## 1. What the package does and what it trusts

The dashboard runs inside the user's app. Its provider (listed in `bootstrap/providers.ts` by the
installer) does two things:

1. **Records metrics.** It subscribes to the framework queue's observability hooks
   (`QueueManager.listen`, RFC-0006 §12) in every process that boots the app (web servers and
   `node strut queue:work`). Events carry ids, names, timings and error codes, never job data. The
   recorder aggregates them in memory and writes them every few seconds to three tables of its own
   (`queue_dashboard_metrics`, `queue_dashboard_jobs`, `queue_dashboard_workers`), pruned by
   retention.
2. **Serves the dashboard** at `/_strutvane/queues` (a page, its script and stylesheet, and a JSON
   API) from the framework's `http.onRequest` hook, after `auth.identity`, so it sees the actor
   `@strutvane/auth` resolved. It reads the queue's own tables (`jobs`, `failed_jobs`,
   `job_batches`, `job_batch_jobs`, as the framework's `queue:table` migration defines them), the
   `QueueManager` (`failed` store, `retryFailed`, `findBatch`, `cancelBatch`) and the app keyring
   (`KeyringToken`) to verify job envelopes with the framework's own `EnvelopeSigner`.

It trusts: the framework (container, hooks, keyring, database connection), the actor the
identity provider resolved, the app's `PermissionProvider` and the gate the app binds. It does
**not** trust: request input (paths, query strings, bodies, headers), rows in the queue tables
(anyone with database access can edit them), or job payloads (application and end-user data).
It calls no external service.

## 2. Assets

- **Job payloads.** They hold application data, often personal data (user ids, e-mail addresses,
  names, order contents), from every tenant.
- **Failed-job errors and stacks** (may quote values, paths and internal details).
- **The ability to change queue state:** retrying runs a job again (it may send mail or charge a
  card twice), forgetting and flushing destroy the record of a failure, cancelling a batch stops
  work.
- **Cross-tenant information:** which tenants run which jobs, how many, how often.
- **Availability** of the app: the recorder runs inside every worker and web process.

## 3. Entry points and trust boundaries

| Entry point | Who controls the input | Boundary crossed |
|---|---|---|
| `GET <path>` (page), `GET <path>/assets/*` | anyone who can reach the app | network → app |
| `GET <path>/api/*` (overview, jobs, job detail, failed, batches, workers, schedule) | signed-in actor or anonymous; query strings | network → app → queue tables |
| `POST <path>/api/failed/retry`, `/forget`, `/flush`, `/api/batches/cancel` | signed-in actor; JSON body; headers | network → app → queue state |
| Rows in `jobs`, `failed_jobs`, `job_batches`, `job_batch_jobs` | anyone with database write access; job data comes from end users | database → dashboard → browser |
| Queue events (`QueueManager.listen`) | the framework (names come from code; error codes from thrown errors) | queue → recorder → dashboard tables |
| `config/queue-dashboard.ts`, `.env` | the operator | config → provider |

## 4. Threats and mitigations

| # | Threat (STRIDE) | Mitigation | Proven by (test file) |
|---|---|---|---|
| T1 | **Information disclosure:** anyone opens the dashboard in production. | Deny by default: without a gate the dashboard answers 404 everywhere except `APP_ENV=local` on a loopback `Host` and peer. Only a literal `true` from the gate allows; a gate that throws hides it (404, existence not revealed). | `test/access.test.ts`, `test/handler-access.test.ts` |
| T2 | **Elevation of privilege:** a tenant's own `admin` opens the global dashboard (tenant and platform roles can share a name). | `platformGate()` refuses every actor with a `tenantId` (an empty string counts) and, with a PermissionProvider, needs `system.queues`; without one, a platform role from an explicit list. A provider that throws refuses. | `test/access.test.ts`, `test/tenancy.test.ts` |
| T3 | **Information disclosure across tenants:** a custom gate admits a tenant actor, who then lists other tenants' jobs or totals. | The handler enforces tenancy independently of the gate: a tenant actor sees only jobs whose **verified** envelope names its tenant (unverifiable rows are never shown to it); global aggregates (overview, completed jobs, workers, batches, schedule) are refused (403 `queue_dashboard_tenant_scope`) because events don't carry a tenant; job detail of another tenant answers 404, the same as an unknown id. Cursors are sealed (AES-256-GCM, keyring subkey) and bound to the caller, because a scoped page can stop on another tenant's row; tenant callers get no `scanned` count and see only listable connection names. | `test/tenancy.test.ts` (matrix: platform, tenant A, tenant B, anonymous × every route, on SQLite and real engines) |
| T4 | **Information disclosure:** payloads expose personal data to every operator. | Payloads are hidden by default; shown only with `system.queues.payloads` (or the gate's `payloads` ability, or local mode). When shown, keys that look like secrets or are listed in `redact` are replaced, Bearer/Basic values, URL credentials and `key=value` secrets in strings are masked, long strings truncated, depth and size bounded. Error messages and stacks can quote the data that caused them (a duplicate e-mail), so they count as payload: without the payloads ability only the error name and code are sent; with it they are redacted again. `(key)=(value)` pairs (PostgreSQL) are covered. | `test/redact.test.ts` (property tests), `test/handler-jobs.test.ts`, `test/source-edges.test.ts` |
| T5 | **Tampering:** a row edited in the database makes the dashboard show forged data, or a retry run it. | Envelopes are decoded only with the framework's `EnvelopeSigner` (HMAC from `APP_KEY`); a row that doesn't verify is shown as `unverified` with no payload and no tenant (and hidden from tenant actors). Retry goes through `QueueManager.retryFailed`, which re-verifies the signature. | `test/handler-jobs.test.ts`, `test/integration.test.ts` |
| T6 | **CSRF:** a page on another site makes a signed-in operator retry, forget or flush jobs. | State-changing routes are POST only, need `Content-Type: application/json` and a custom `X-Queue-Dashboard-Csrf` header (forces a CORS preflight), whose value is an HMAC (keyring subkey) bound to the actor and an expiry; `Origin` must equal the request origin and `Sec-Fetch-Site` must be `same-origin` when sent. The framework's own CSRF check runs before the hook for cookie sessions. | `test/csrf.test.ts`, `test/handler-actions.test.ts` |
| T7 | **Repudiation / accidental mass deletion:** a click flushes every failed job, nobody knows who. | Every action needs a typed confirmation in the body (the job id, or the phrase `flush failed jobs`); actions need the `manage` ability (`system.queues.manage`), separate from viewing; every action writes an audit event (actor, tenant, action, ids, count) to the app's `onAudit` hook or the framework logger (`warn` for destructive ones). A tenant actor's flush removes only its own tenant's records, never the global store. | `test/handler-actions.test.ts`, `test/tenancy.test.ts` |
| T8 | **XSS:** a job name, queue name, error message or payload contains markup or script. | The page renders data only with `textContent` (never `innerHTML`); the page has **no inline script or style**: the script and stylesheet are same-origin files loaded with a per-response nonce, CSP `default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; connect-src 'self'; frame-ancestors 'none'`. The base path reaches the script through an escaped `data-` attribute. API answers are JSON with `nosniff`. | `test/ui.test.ts` |
| T9 | **Injection** through filters, ids and cursors. | Every query parameter is validated against a strict pattern and length (unknown parameters refused with `queue_dashboard_invalid_query`); SQL is built only with the framework's `sql` tagged template (parameters bound, identifiers quoted); cursors are base64url JSON checked for shape, never evaluated. | `test/query.test.ts` (fuzzed queries and cursors), `test/handler-actions.test.ts` (ids in bodies) |
| T10 | **Denial of service** through huge pages, deep scans or large bodies. | Page size capped at 100; a tenant-filtered scan reads at most 2,000 rows per request and returns a cursor to continue; request bodies capped at 4 KiB; a flush by a tenant is bounded per request; the recorder caps its in-memory buffers (dropping the oldest aggregates with a warning) and never throws into the queue. | `test/handler-jobs.test.ts`, `test/recorder.test.ts` |
| T11 | **Availability of the queue:** a recorder bug or a missing table breaks job processing. | Listener errors are swallowed by the framework and by the recorder itself; writes are batched (one transaction per flush); a failing flush keeps counters (bounded) and logs once; timers are `unref`'d and the provider flushes on shutdown. | `test/recorder.test.ts` |
| T12 | **Information disclosure through errors:** stack traces or SQL in API answers. | Problems are RFC 9457 JSON with a lowercase `code` and a fixed message; internal errors are logged through the framework logger and answered with `queue_dashboard_internal_error` only. | `test/handler-access.test.ts` |
| T13 | **Clickjacking / caching of sensitive pages.** | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` on every answer. | `test/ui.test.ts` |
| T14 | **Spoofed client address** opens local mode. | Local mode needs `APP_ENV=local`, a loopback `Host` header and URL host (DNS rebinding), a **known** loopback peer, and no forwarding header (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`): a tunnel (ngrok) or reverse proxy on the same machine connects from loopback and may rewrite `Host`. The dashboard never reads forwarding headers for addresses; with framework `trustProxy` the framework resolves the client address, which the allow-list then uses. | `test/access.test.ts` |

## 5. Out of scope and accepted risks

- **The gate is the app's.** An app that binds a gate returning `true` for everyone opens the
  dashboard to everyone; the tenant rules still hold. The README shows `platformGate()` only.
- **Local mode** opens the dashboard with the manage ability on the developer's own machine
  (`APP_ENV=local`, loopback only, no proxy). Payloads stay hidden there unless `localPayloads: true`
  (a local database may hold copied production data). `local: false` turns local mode off.
- **Retry under the `sync` connection** runs the job inside the POST request (the framework's
  `retryFailed`); a slow job holds that request.
- **Database administrators** can read every table directly; the dashboard does not protect data
  from them.
- **Metrics are per process and approximate:** percentiles come from fixed histogram buckets, and
  a process that crashes loses its last few seconds of counters.
- **Retrying a job runs it again.** Idempotency is the job's responsibility (RFC-0006 §7.5); the
  dashboard asks for confirmation and audits the action.

## 6. Review log

| Version | New surface in this version | Reviewed by | Date | Open critical/high |
|---|---|---|---|---|
| 0.3.0-next.0 | Everything (first version): HTTP page and API, actions, recorder, installer | `security-reviewer` agent (read-only): 0 critical, 0 high, 3 medium, 6 low; M1–M3 and L1–L5 fixed with tests the same day (error text behind payloads, sealed caller-bound cursors and no `scanned` for tenants, local mode refuses proxies and unknown peers with payloads off, linear pair redaction, JSON CSRF subject, tenant session trimmed, refusals audited, docs); L6 documented. Not yet re-reviewed. | 2026-11-29 | 0 |
