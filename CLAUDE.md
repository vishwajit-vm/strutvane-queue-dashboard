# CLAUDE.md: Strutvane Queue Dashboard (`@strutvane/queue-dashboard`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

A queue dashboard for Strutvane apps (Laravel Horizon): metrics per queue (throughput, wait, runtime percentiles, failure rate), jobs by state, job detail with redacted payloads, retry/forget/flush failed jobs, batches, workers, schedule. An **add-on**: depends only on `@strutvane/framework` (peer + dev) through its public subpaths (`/`, `/core`, `/contracts`, `/database`, `/queue`, `/devkit`), never on another add-on.

## Status

- Version `0.1.0` (first release, plain 0.x per decision #137; not in changesets pre mode). Not on npm yet: the release PR waits for the lead. See `NEXT.md` and `RELEASE-READINESS.md`.
- Built and tested against the published `@strutvane/framework` 0.8.0 (`./queue` arrived in 0.3.0); peer, `strutvane.framework` and `strutvane.compat` are `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`, so it works with framework 0.4, 0.5, 0.6, 0.7 or 0.8 (the 0.4 CLI refuses add-ons that declare `^0.3.0`). Never commit a `file:`/`link:` spec.

## Code map

| Path | What |
|---|---|
| `src/access.ts` | Deny-by-default access, `platformGate()`, local mode on loopback, IP allow-list, abilities (view, manage, payloads) |
| `src/csrf.ts` | The dashboard's CSRF token (keyring subkey, bound to actor + expiry) and same-origin check |
| `src/redact.ts` | Payload and error redaction (framework key matcher + app keys), size bounds |
| `src/data/source.ts` | Reads `jobs`, `failed_jobs`, batch tables; verifies envelopes; tenant scoping with bounded scans |
| `src/data/present.ts` | The one place that decides what leaves the server about a job |
| `src/data/overview.ts` | Throughput, failure rate, percentiles, wait, series |
| `src/metrics/*` | Recorder (queue events → buffered writes), stores (database, memory), histograms, DDL |
| `src/http/*` | Handler (routes, actions, audit), query/cursor parsing, responses |
| `src/ui/*` | The page (no inline script/style) and its assets (`textContent` only) |
| `src/provider.ts` | Service provider: recorder, `http.onRequest` (`queueDashboard.serve`), tokens |
| `src/installer.ts`, `src/install/*` | `node strut install:queue-dashboard` |
| `test/` | Unit, attack-style, fuzz, app-level, real-engine (SQLite, PGlite, MySQL, MariaDB, PostgreSQL) |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. Real MySQL/MariaDB/PostgreSQL start in Docker (`test/helpers/db-servers.ts`, containers `strutvane-qd-test-*`, removed after); `STRUTVANE_TEST_DOCKER=off` skips them.

## Gotchas

- Events carry no tenant: anything built from them (overview, completed, workers) is platform-only. Tenant callers see only jobs whose **verified** envelope names their tenant.
- Never render API data with `innerHTML`; `test/ui.test.ts` checks the script source.
- Never log error messages from the database or the queue (they can quote data): names and codes only.
- Permission names must be `<resource>.<action>` (declare them with `permissionName()`); the test `permissionsFor` provider denies any other shape, like `@strutvane/auth`. A hidden dashboard returns `undefined` from `handler.serve` so the app's own 404 answers.

## Boundaries (non-negotiable)

- Connections used: hooks (`http.onRequest`), container tokens (`QueueManagerToken`, `KeyringToken`, `DatabaseConnectionToken`, `LoggerToken`, `ClockToken`, `HooksToken`, `PermissionProviderToken`), installer, HTTP.
- The queue tables are read through the schema the framework's `queue:table` migration defines (public, documented). If it changes, this package follows.
