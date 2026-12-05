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
| T1 | **Information disclosure:** anyone opens the dashboard in production. | Deny by default: without a gate the dashboard doesn't answer at all except under `APP_ENV=local` on a loopback `Host` and peer. Only a literal `true` from the gate allows; a gate that throws hides it. A hidden dashboard doesn't answer the request: the hook passes it on and the app's own 404 answers it (same status, body, content type and CSP as a path that doesn't exist), so its existence isn't revealed. | `test/access.test.ts`, `test/handler-access.test.ts` (hidden paths compared with an unknown path's answer), `test/tenancy.test.ts` |
| T2 | **Elevation of privilege:** a tenant's own `admin` opens the global dashboard (tenant and platform roles can share a name); or an app's `'*'` admin role gets every dashboard ability without anyone granting it. | `platformGate()` refuses every actor with a `tenantId` (an empty string counts) and, with a PermissionProvider, needs `queueDashboard.view` on the resource `queueDashboard`; without one, a platform role from an explicit list. A provider that throws refuses. Permission names are declared with `permissionName()`, which refuses any name that isn't `<resource>.<action>` at compile time (three parts) and load time (characters), because a name a real provider denies can never be granted. The README tells apps to put `queueDashboard` in auth's `wildcardExclude`, so a `'*'` role needs exact grants. The test PermissionProvider denies like `@strutvane/auth` (invalid shape, mismatched resource type), so every suite catches the whole class. | `test/access.test.ts` (shape, resource type, property over multi-dot names), `test/types.test-d.ts`, `test/tenancy.test.ts` |
| T3 | **Information disclosure across tenants:** a custom gate admits a tenant actor, who then lists other tenants' jobs or totals. | The handler enforces tenancy independently of the gate: a tenant actor sees only jobs whose **verified** envelope names its tenant (unverifiable rows are never shown to it); global aggregates (overview, completed jobs, workers, batches, schedule) are refused (403 `queue_dashboard_tenant_scope`) because events don't carry a tenant; job detail of another tenant answers 404, the same as an unknown id. Cursors are sealed (AES-256-GCM, keyring subkey) and bound to the caller, because a scoped page can stop on another tenant's row; tenant callers get no `scanned` count, see only listable connection names, and get one generic not-found for any connection they can't list (unknown and non-listable look the same, no driver named). | `test/tenancy.test.ts` (matrix: platform, tenant A, tenant B, anonymous × every route, on SQLite and real engines) |
| T4 | **Information disclosure:** payloads expose personal data to every operator. | Payloads are hidden by default; shown only with `queueDashboard.payloads` (or the gate's `payloads` ability, or local mode with `localPayloads`), and every job detail sent with its payload visible is audited (`view_payload`, the job id only). When shown, keys that look like secrets or are listed in `redact` are replaced, Bearer/Basic values, URL credentials and `key=value` secrets in strings are masked, long strings truncated, depth and size bounded. Error messages and stacks can quote the data that caused them (a duplicate e-mail), so they count as payload: without the payloads ability only the error name and code are sent; with it they are redacted again. `(key)=(value)` pairs (PostgreSQL) are covered. Object keys are data too (a map keyed by e-mail or token): they go through the same text redactor and are cut to 128 characters. Schedule task names, descriptions and expressions (app code may build them from data, and the schedule view needs no payloads ability) are redacted the same way. | `test/redact.test.ts` (property tests, keys included), `test/handler-jobs.test.ts` (incl. the `view_payload` audit), `test/source-edges.test.ts`, `test/settings.test.ts` (schedule) |
| T5 | **Tampering:** a row edited in the database makes the dashboard show forged data, or a retry run it. | Envelopes are decoded only with the framework's `EnvelopeSigner` (HMAC from `APP_KEY`); a row that doesn't verify is shown as `unverified` with no payload and no tenant (and hidden from tenant actors). Retry goes through `QueueManager.retryFailed`, which re-verifies the signature. | `test/handler-jobs.test.ts`, `test/integration.test.ts` |
| T6 | **CSRF:** a page on another site makes a signed-in operator retry, forget or flush jobs. | State-changing routes are POST only, need `Content-Type: application/json` and a custom `X-Queue-Dashboard-Csrf` header (forces a CORS preflight), whose value is an HMAC (keyring subkey) bound to the actor and an expiry; `Origin` must equal the request origin and `Sec-Fetch-Site` must be `same-origin` when sent. The framework's own CSRF check runs before the hook for cookie sessions. | `test/csrf.test.ts`, `test/handler-actions.test.ts` |
| T7 | **Repudiation / accidental mass deletion:** a click flushes every failed job, nobody knows who. | Every action needs a typed confirmation in the body (the job id, or the phrase `flush failed jobs`); actions need the `manage` ability (`queueDashboard.manage`), separate from viewing; every action writes an audit event (actor, tenant, action, ids, count) to the app's `onAudit` hook or the framework logger (`warn` for destructive ones). A tenant actor's flush removes only its own tenant's records, never the global store. | `test/handler-actions.test.ts`, `test/tenancy.test.ts` |
| T8 | **XSS:** a job name, queue name, error message or payload contains markup or script. | The page renders data only with `textContent` (never `innerHTML`); the page has **no inline script or style**: the script and stylesheet are same-origin files loaded with a per-response nonce, CSP `default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; connect-src 'self'; frame-ancestors 'none'`. The base path reaches the script through an escaped `data-` attribute. API answers are JSON with `nosniff`. | `test/ui.test.ts` |
| T9 | **Injection** through filters, ids and cursors. | Every query parameter is validated against a strict pattern and length (unknown parameters refused with `queue_dashboard_invalid_query`); SQL is built only with the framework's `sql` tagged template (parameters bound, identifiers quoted); cursors are base64url JSON checked for shape, never evaluated. | `test/query.test.ts` (fuzzed queries and cursors), `test/handler-actions.test.ts` (ids in bodies) |
| T10 | **Denial of service** through huge pages, deep scans or large bodies. | Page size capped at 100; a tenant-filtered scan reads at most 2,000 rows per request and returns a cursor to continue; request bodies capped at 4 KiB; a flush by a tenant is bounded per request; the recorder caps its in-memory buffers (dropping the oldest aggregates with a warning) and never throws into the queue. | `test/handler-jobs.test.ts`, `test/recorder.test.ts` |
| T11 | **Availability of the queue:** a recorder bug or a missing table breaks job processing. | Listener errors are swallowed by the framework and by the recorder itself; writes are batched (one transaction per flush); a failing flush keeps counters (bounded) and logs once; timers are `unref`'d and the provider flushes on shutdown. | `test/recorder.test.ts` |
| T12 | **Information disclosure through errors:** stack traces or SQL in API answers. | Problems are RFC 9457 JSON with a lowercase `code` and a fixed message; internal errors are logged through the framework logger and answered with `queue_dashboard_internal_error` only. | `test/handler-access.test.ts` |
| T13 | **Clickjacking / caching of sensitive pages.** | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer` on every answer. | `test/ui.test.ts` |
| T14 | **Spoofed client address** opens local mode, or a remote client reaches it through something on the developer's machine. | Local mode needs `APP_ENV=local`, a loopback `Host` header and URL host (DNS rebinding), a **known** loopback peer, and no forwarding header (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`): a tunnel (ngrok) or reverse proxy on the same machine connects from loopback and may rewrite `Host`. A same-host proxy that adds **no** forwarding header, or a raw TCP tunnel (`ssh -R`, `socat`), can't be detected, so local mode is **read-only** by default: actions need `localManage: true`, payloads `localPayloads: true`. The dashboard never reads forwarding headers for addresses; with framework `trustProxy` the framework resolves the client address, which the allow-list then uses. | `test/access.test.ts`, `test/handler-access.test.ts`, `test/handler-actions.test.ts` (local forget refused without `localManage`) |

## 5. Out of scope and accepted risks

- **The gate is the app's.** An app that binds a gate returning `true` for everyone opens the
  dashboard to everyone; the tenant rules still hold. The README shows `platformGate()` only.
- **Local mode** opens the dashboard read-only on the developer's own machine (`APP_ENV=local`,
  loopback only, no proxy headers). A proxy or tunnel on that machine that adds no forwarding header
  can't be detected and gets the same read-only view (queue sizes, job names and ids, metrics).
  Actions need `localManage: true` and payloads `localPayloads: true` (a local database may hold
  copied production data); opting in accepts that risk. `local: false` turns local mode off.
- **No rate limits and no overview caching yet** (review finding L8, open): an admitted caller can
  make the overview and tenant-filtered scans run as often as it likes. Every scan is bounded
  (T10); how to add limits is not decided yet.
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
| 0.1.0 (planned as 0.3.0-next.0) | Everything (first version): HTTP page and API, actions, recorder, installer | `security-reviewer` agent (read-only): 0 critical, 0 high, 3 medium, 6 low; M1–M3 and L1–L5 fixed with tests the same day (error text behind payloads, sealed caller-bound cursors and no `scanned` for tenants, local mode refuses proxies and unknown peers with payloads off, linear pair redaction, JSON CSRF subject, tenant session trimmed, refusals audited, docs); L6 documented. | 2026-11-29 | 0 |
| 0.1.0 (planned as 0.3.0-next.0) | Second review of the same version | `security-reviewer` agent (read-only): no critical or high; findings M1 (medium) and L2–L8 (low), plus a release note (framework 0.3 peer range). Fixed with tests on 2026-11-30: M1 (permission names `queueDashboard.view/manage/payloads` in the contract shape, asked on resource `queueDashboard`; contract-enforcing test provider; `wildcardExclude` documented), L2 (local mode read-only, `localManage`), L3 (hidden falls through to the app's 404), L4 (keys redacted, 128 chars), L5 (schedule text redacted), L6 (`view_payload` audit), L7 (tenant: one generic not-found per non-listable connection). Open: L8 (rate limits, overview caching; §5). Not yet re-reviewed after these fixes. | 2026-11-30 | 0 |
