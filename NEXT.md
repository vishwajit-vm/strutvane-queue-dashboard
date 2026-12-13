# 2026-12-12 ~23:55 IST (coordinator): two fixes before 0.1.0
- The installer's migration stub now creates `queue_dashboard_metrics`, `_jobs` and `_workers` with `{ internal: true }`: bookkeeping tables, never app resources (no CRUD API or admin page). Test in `test/installer.test.ts` (fails without the fix).
- Recorder race: a worker that stopped while a heartbeat write was in flight was dropped after that write, so its final "stopped" beat was never written and the dashboard showed it as running. Only workers already final at snapshot time are dropped now. Test in `test/recorder.test.ts` (fails without the fix); found by the MySQL end-to-end test under load.
- Coordinator gate: `npm run ci` 3x, 230 passed each.

# NEXT: `@strutvane/queue-dashboard`, 2026-12-12

## 2026-12-13: framework 0.4 or 0.5 (`release/0.1.0`, PR #1)

- Framework 0.5.0 is on npm `latest`, so the package now accepts both lines: peer,
  `strutvane.framework` and `strutvane.compat` `^0.4.0 || ^0.5.0`, dev `@strutvane/framework` `0.5.0`
  (tests run on the newest line). CHANGELOG 0.1.0, README and CLAUDE.md say so. Version stays
  `0.1.0`, no changeset.
- No source or test change was needed. 0.5.0's CSRF Origin check on API writes sits in front of the
  dashboard's own same-origin check and CSRF token; the action tests (same-origin requests through
  the framework app) pass unchanged. The queue API, hooks and devkit the package uses are unchanged.
- README: install leads with `node strut add queue-dashboard`; `node strut install:queue-dashboard`
  is mentioned for a package installed by hand (framework 0.5 or later).
- Lockfile resolves only from the npm registry; `npm audit --omit=dev --audit-level=high`: 0.
- `npm ci` then `npm run ci` 3x in a row, all exit 0, with Docker on (real MySQL, MariaDB and
  PostgreSQL in throwaway `strutvane-qd-test-*` containers, none left after): 17 files, 230 tests,
  0 skipped, coverage 97.16 / 90.49–90.57 / 98.16 / 97.81.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-12: framework 0.4 support for the 0.1.0 release (`release/0.1.0`, PR #1)

- `@strutvane/framework`: peer, `strutvane.framework` and `strutvane.compat` `^0.4.0` (the 0.4 CLI
  refuses add-ons that declare `^0.3.0`: `incompatible_package`, exit 7), dev dependency exactly
  `0.4.2` (npm `latest`). Lockfile regenerated with `npm install`. README, CLAUDE.md and the 0.1.0
  CHANGELOG entry say the same.
- No code change was needed: `/queue`, `/database`, `/core`, `/contracts`, `/devkit`, `/schema` and
  the root entry still export everything used, and `tsc` and the tests pass unchanged on 0.4.2.
- Three fake credentials in `test/redact.test.ts` (a `password` value, a URL with `user:pw@`, a
  JWT-shaped string) now carry `// trufflehog:ignore` on their own line.
- Synced files from strutvane-tooling `main` b6aff20 (`sync.mjs --repo queue-dashboard`, now a
  permanent manifest target): `.github/workflows/ci.yml` (the `integration` job; no
  `test:integration` here, so it passes without running anything), then `release.yml` and
  `publish-if-new.mjs` (tooling#10: never stage a 0.0.0 placeholder or a main with pending
  changesets). The script's own functions give this repo: version 0.1.0, no pending changesets, tag
  `latest`, so a release run stages 0.1.0.
- Version: **0.1.0** in package.json with its CHANGELOG entry; no pending changeset.
- **Gate 2026-12-12** (Windows, Node 24, npm 11.19), `npm ci` then `npm run ci`, 3 in a row:
  First series (Docker Desktop was down when it started): all exit 0, 17 files each; runs 1-2
  196 passed + 33 real-server tests skipped (coverage 96.18/89.39/97.41/96.86), run 3 229 passed
  (Docker had come up; 97.09/90.39/98.15/97.81). Docker was not started by this session. Second
  series on the final tree (release files synced), Docker up: **229 passed / 0 skipped, 3x**, all
  exit 0, coverage 97.09/90.39/98.15/97.81 each (MySQL 8.4, MariaDB 11.4, PostgreSQL 18 in
  throwaway strutvane-qd-test-* containers, removed after; none left). check-code-rules,
  check-deps, check-package OK; publint/attw left to CI.
- **Found, not fixed (outside the upgrade's scope; worth doing before 0.1.0 ships):** the installer's
  migration stub (`src/install/stubs.ts`) creates `queue_dashboard_metrics`, `_jobs` and `_workers`
  without `{ internal: true }`. The framework lists such tables under `resources` in
  `.strutvane/resources.json` instead of `internal`; with a model for one of them, `migrate` would
  also generate a CRUD route and sidebar entry. `@strutvane/import-export` marks its tables
  internal. Once released, installed apps keep the stub, so fix it (with a test) before the merge.
- Left: the lead sets up the npm trusted publisher and `RELEASE_ENABLED`, then merges PR #1. L8 and
  the security re-review (below) are still open.

## 2026-12-05: first release prepared (0.1.0, framework 0.3.0)

- Framework 0.3.0 (with `./queue`) is on npm: dev dependency `0.3.0`, peer and
  `strutvane.framework` / `strutvane.compat` `^0.3.0`. Plain `npm ci && npm run ci` now works (no
  local framework tarball). No code change was needed.
- Plain 0.x (decision #137): left changesets pre mode (`pre.json` removed), version set to 0.0.0
  and `changeset version` made it **0.1.0** (CHANGELOG entry from `initial-queue-dashboard.md`).
- Shared tooling re-synced from strutvane-tooling `main` (temporary `queue-dashboard` target): the
  first scaffold had copied the unmerged `feat/release-hygiene` tooling (`npm-release` environment,
  split build/stage jobs). The 10 scripts only that version used were removed, so the release
  workflow matches every released add-on. Tooling still needs a permanent `queue-dashboard` target.
- Two example URLs with credentials in tests carry `// trufflehog:ignore`. Older commits (0c176a8,
  9cdb878) hold them unmarked, so the PR goes from a single-commit branch.
- **Results 2026-12-05** (Windows, Node 24, npm 11.19, Docker on, machine shared with other
  gates; *agent-reported*): `npm ci` then `npm run ci` green 4× in a row (1 run before the two
  test-comment markers, then 3× on the final code): 17 files, **229 passed / 0 skipped** (Docker
  suites ran: MySQL 8.4, MariaDB 11.4, PostgreSQL 18, plus SQLite and PGlite), coverage 97.09 stmts /
  90.39 branches / 98.15 funcs / 97.81 lines, build OK. `check-code-rules.mjs`, `check-deps.mjs`,
  `check-package.mjs` (21 files) and publint OK; `npm audit --omit=dev` 0. A local TruffleHog
  3.99.9 scan of the tree finds nothing unmarked. attw is left to CI.
- **CI fix (PR #1, first run red on 5 of 6 OS jobs and the repeat job):** `test/integration.test.ts`
  ran the real `Worker` with its default memory guard (stop between jobs once RSS > 512 MB). On
  the GitHub runners the test process is above that once PGlite and coverage are loaded, so the
  worker stopped after one job with reason `memory` (processed 1, failed 0, batch at 50%). SQLite
  ran first and passed; Windows Node 24 happened to stay below. Fix: `runWorker` reads a fixed RSS
  (`memoryUsage: () => 0`) and asserts the stop reason is `empty`. Proved locally by a temporary
  640 MB buffer in the test process: before the fix the same 4 failures as CI, after it green.
- **Open:** L8 (rate limits, overview caching) stays open (THREAT-MODEL §5). A
  `security-reviewer` re-review of the 2026-11-30 fixes has still not run. Skeleton
  `wildcardExclude` item below. Hub items (Next 6).

## 2026-11-30: second security review fixed (committed as 9cdb878)

Branch `v2/queue-dashboard`, on top of 0c176a8 (the 29 Nov build). The fixes below were later
committed and pushed as 9cdb878.

**Fixed, each with tests:**

- **M1** permission names: `queueDashboard.view`, `queueDashboard.manage`,
  `queueDashboard.payloads` (were `system.queues*`, which `@strutvane/auth` can never grant or, for
  the view name, which a `*` role covers). `platformGate()` now asks on resource
  `{ type: 'queueDashboard' }` (auth denies a resource type that differs from the permission's).
  Names are declared with `permissionName()` (`ResourceActionPermission<P>`: 3-part names fail to
  compile; characters checked at load). The test `permissionsFor` provider now denies like auth
  (invalid shape, resource mismatch), so every suite catches the class. README: permissions table
  and the `wildcardExclude: [..., 'queueDashboard']` instruction; THREAT-MODEL T2/T4/T7.
- **L2** local mode is read-only by default; actions need `localManage: true` (new setting, also in
  the config stub). README and THREAT-MODEL T14 / §5 reworded.
- **L3** a hidden dashboard falls through to the app's own 404: `handler.serve()` returns
  `undefined` and the hook neither answers nor stops the chain (`handler.fetch()` keeps a plain 404
  for adapters). Tests compare each hidden path with an unknown path's answer.
- **L4** object keys go through the text redactor, capped at 128 characters (`MAX_KEY_LENGTH`).
- **L5** schedule `name`, `description`, `expression` are redacted (`sanitizeTasks(tasks, redactor)`).
- **L6** audit event `view_payload` (target id, no data) when a job detail is sent with payloads
  visible; the default logger hook writes it at `info`.
- **L7** tenant callers get one generic `queue_dashboard_not_found` for any connection they can't
  list (unknown or non-listable alike), also when no connection is listable.
- Changeset: the existing unreleased `initial-queue-dashboard.md` was updated (new names, local
  mode, audit) instead of adding a second one, because this version has never been released.

**Results (this session, `STRUTVANE_TEST_DOCKER=off`, Windows; *agent-reported*):**
`npx vitest run --coverage`: 17 files, 196 passed / 33 skipped (the Docker engine suites), type
tests clean; coverage 96.18 stmts / 89.39 branches / 97.41 funcs / 96.86 lines. `npx tsc --noEmit`
and `npx biome check .` clean; `check-code-rules.mjs` OK. The full gate with Docker and the 3×
runs were NOT done (another heavy gate was running on the machine).

**Open:**

- **L8** (low): no rate limits and no overview caching; listed in THREAT-MODEL §5.
- **Release blocker:** before publishing, the `@strutvane/framework` peer range, dev dependency
  and `strutvane.compat` must move to the framework 0.3 range: framework 0.2 has no `./queue`
  subpath. Not changed now (0.3 isn't published).
- **Skeleton (other repo):** add `'queueDashboard'` to `wildcardExclude` in the skeleton's
  `config/auth.ts`, and grant `queueDashboard.view` / `.manage` / `.payloads` to platform roles as
  wanted. Not done here.
- The old "Next" item 5 below (auth to ship `system.queues*`) is replaced by the skeleton item
  above: no auth change is needed.
- Full gate with Docker 3×, then a `security-reviewer` re-review of these fixes.

## 2026-11-29 notes (the first build, now committed as 0c176a8)

First build of the package, from the placeholder repo (README + LICENSE). **Stopped by the
coordinator at the usage cap (12:24 IST) while the final 3× gate was in its first run.**
**Everything is UNCOMMITTED on purpose** (the project lead's instruction: no commit, no push, no
publish; the office git identity was active). Commit with the personal identity once the hub's
`node scripts/identity-check.mjs` prints `OK`. No test run or container of this package is left
running (containers `strutvane-qd-test-*` removed).

## Done (committed as 0c176a8)

- **Scaffold** like the newest add-ons (health): package.json with the `strutvane` block,
  tsconfig, biome, vitest (`maxWorkers: 4`, Docker global setup), tsdown; the canonical library
  files copied from `packages/tooling/canonical` (not synced): `.github/` workflows and scripts,
  `.claude/`, `.npmrc`, `.gitignore`, `.editorconfig`, `.gitattributes`, `tsconfig.base.json`,
  `biome.base.json`, `vitest.shared.ts`, `vitest.perf.config.ts`, SECURITY.md,
  RELEASE-READINESS.md (header filled), THREAT-MODEL.md (filled). LICENSE
  `Copyright (c) 2026 Vishwajit Mall`, author `Vishwajit Mall`, TRADEMARKS.md from the hub
  (#136). `.changeset/` pre mode `next`, one minor changeset `initial-queue-dashboard.md`
  (0.2.0 → 0.3.0-next.0). CHANGELOG.md (title only), CLAUDE.md, README.md, package-lock.json
  (from the registry; `check-deps.mjs` OK).
- **THREAT-MODEL.md first** (T1–T14, each with its proving test), updated after the review.
- **Server** (`src/`): access (deny by default, `platformGate()` with `system.queues` /
  `.manage` / `.payloads`, local mode, IP allow-list), CSRF (keyring HMAC bound to the actor,
  JSON subject), redaction (framework key matcher + `redact` keys; linear pair scan; JWT, Bearer,
  URL credentials, `(key)=(value)`), queue reads with verified envelopes and bounded tenant
  scans (`data/source.ts`, idle queues reported as 0), presenter (payloads and error
  message/stack only with the payloads ability), overview maths, recorder + database/memory
  stores + histograms + DDL (`metrics/`), handler (JSON API, actions with typed confirmation,
  audit incl. refusals, sealed caller-bound cursors, no `scanned` for tenants, trimmed tenant
  session), page + assets (no inline script/style, nonce CSP, `textContent` only), provider
  (`http.onRequest` `queueDashboard.serve`, tokens: gate, schedule, audit, recorder), installer.
- **UI decision: a self-contained page, not `@strutvane/ui` screens**: every package must work
  alone (ECOSYSTEM rule 3); `@strutvane/ui` has no manifest field for add-on screens yet; it
  matches the sibling operations tool (log-viewer). The JSON API is complete, so a `./react`
  screen can follow without server changes.
- **Security review** (`security-reviewer` agent, read-only): 0 critical, 0 high, 3 medium,
  6 low. Fixed with tests the same session: M1 (error text behind payloads), M2 (sealed cursors,
  no `scanned` for tenants), M3 (local mode refuses proxy headers and unknown peers; payloads off
  unless `localPayloads: true`), L1 (linear redaction), L2 (CSRF subject), L3 (tenant session),
  L4 (refusals audited), L5 (docs). L6 (retry under `sync` runs in the request) documented.
- **Recorder fix:** a `flush()` during an in-flight write now schedules one follow-up write
  (a worker's final "stopped" beat was lost on PostgreSQL under load).
- **Tests** (`test/`, 17 files incl. `types.test-d.ts`): access, CSRF, redaction (property and
  timing), query/cursor fuzzing and sealed cursors, histograms/overview, settings/problems, UI
  source rules, recorder, database store on every engine, handler access/jobs/actions on a real
  app, source edge cases, tenant matrix on every engine, end-to-end with a real `Worker` on every
  engine, installer.

## Results (this session, Windows, Node 24.21, npm 11.19; Docker on)

- **Gate (`npm ci` + overlay, then `npm run ci`) green once, BEFORE the review fixes**: 16 files,
  204 tests, coverage 94.86 stmts / 85.25 branches / 96.52 funcs / 95.63 lines, build OK.
  Real MySQL 8.4, MariaDB 11.4, PostgreSQL 18, SQLite, PGlite.
- After the fixes: non-Docker run 16 files, 181 passed / 33 skipped (Docker suites); tsc and
  biome clean; `check-code-rules.mjs` and `check-deps.mjs` OK; `npm audit --omit=dev` 0.
- **Last gate attempt with Docker** (before the redaction/flush fixes): 207/209; failures were
  the redaction timing test (fixed: linear algorithm, 4 ms) and the PostgreSQL worker-stopped
  race (fixed: flush follow-up). The rerun after those fixes was **stopped mid run 1** by the
  coordinator: **the final code has not had a full green gate, and 3× green is NOT done.**

## Failures / caveats

- On this loaded machine vitest forks sometimes time out at start ("Timeout waiting for worker
  to respond"); `maxWorkers: 4` was added for that, not yet proven by a full gate.
- **Wait time** is live (oldest runnable job, database connections); events carry no wait.
  Proposed RFC-0006 §12 amendment: `waitMs` on `queue.job.processing`.
- **Events carry no tenant**: metrics, completed, workers, batches, schedule are platform-only.
  Proposed amendment: `tenantId` on job events.
- Reads the framework's documented queue tables (`queue:table`) with SQL: follow if they change.
- Not run: publint, attw, `check-package.mjs`, `strutvane-ecosystem-guardian`, a re-review after
  the fixes, an installer e2e in a real skeleton app.

## How to verify

```bash
cd C:personal_projectsstrutvanepackagesqueue-dashboard
npm ci
npm run ci        # 3× in a row; Docker on (containers strutvane-qd-test-*, removed after)
```

## Next

1. The lead: release setup (npm trusted publisher, `RELEASE_ENABLED`), then merge the release PR;
   CI stages 0.1.0 and the lead approves it on npmjs.com.
2. A `security-reviewer` re-review of the 2026-11-30 fixes; add the row to THREAT-MODEL.md.
3. L8: per-actor rate limit and short overview cache (decide the design first).
4. Skeleton (other repo): `'queueDashboard'` in `wildcardExclude`; grants for platform roles.
5. Hub: integration-map row (hooks, container tokens, installer, HTTP), tooling manifest target
   `queue-dashboard`, the two RFC-0006 amendments, docs page, catalogue entry.
6. Later: `./react` screen for `@strutvane/ui`; optional `queue-dashboard:prune` command.
