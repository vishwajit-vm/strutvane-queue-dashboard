#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/publish-if-new.mjs). Do not edit in
// package repos. See ADR-0016 ("version on main, CI publishes what's new") and ADR-0018 (staged
// publishing).
//
// STAGES this repo's package on npm (`npm stage publish`) only if its exact version is neither
// published nor already staged. A maintainer then approves the staged version on npmjs.com with
// 2FA, so a CI run alone can never make a version live. Safe to re-run (idempotent). Uses npm
// trusted publishing (OIDC) with provenance; no tokens.
//
// One package per repo, published from the repo root (v2 layout, hub docs/18 §3.2). The CLI repo
// was the only multi-package publisher and it was absorbed into the framework, so the pnpm
// workspace mode (and workspace-packages.mjs) is retired. A repo that declares workspaces fails
// closed here instead of silently publishing only its root.
//
// "409 = skip" (hub docs/18 §8, refining ADR-0018): if `npm stage publish` is refused because the
// version already exists (a re-run racing an earlier one, or a staged version `npm stage list`
// could not show), that is not a failure. But a 409 must never hide a tarball that CI did not
// build (hub security review F-21), so:
//   - if the version is PUBLISHED, its registry integrity must equal this build's `npm pack`
//     integrity, otherwise the run fails;
//   - if it is only STAGED (not visible yet), the run skips and prints this build's integrity, so
//     the maintainer can compare it with the staged tarball before approving;
//   - if the published integrity can't be read (anything but "not found"), the run FAILS: a 409
//     never turns into a skip on an error.
//
// Build and stage are separate jobs (release.yml). The `build` job (no OIDC token) installs, gates
// and packs with pack-release.mjs, which writes `<file>.tgz` and `<file>.tgz.sha512` and passes the
// integrity on as a job output. This script runs in the `stage` job, the only job that can mint an
// OIDC token, and stages ONLY that tarball: pass the downloaded artifact folder with
// `--dir <folder>` and the build job's integrity in EXPECTED_INTEGRITY. Before any npm call it
// checks that the folder holds exactly the tarball `npm pack` makes for this name and version plus
// its checksum file, and that the tarball's sha512, the checksum file and the build job's output
// all agree. It then runs `npm stage publish <file>.tgz --ignore-scripts`, so no dependency, build
// tool or lifecycle script ever runs where the token can be minted. The only npm commands this
// script runs are `view`, `stage list` and `stage publish`.
//
// Order of approvals: if ANOTHER version of the package is staged and not yet approved, staging
// is refused until it is approved or rejected on npmjs.com. Two versions waiting at once can be
// approved in the wrong order, and the older one would then become the newest live release.
// `npm stage list` exposes staged versions; when it can't be read (it may need more than the OIDC
// token, *unverified*), the run warns and continues, and the "never below latest" rule plus the
// maintainer's review on npmjs.com remain the guard.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * Decide the npm dist-tag for a version. Exported for tests.
 * `1.2.3` → `latest`; `0.1.0-next.4` → `latest`; `0.1.0-canary.20261114` → `canary`.
 *
 * Why `next` goes to `latest`: the project lead decided (2026-11-19, consistency decision #131)
 * that before 1.0 every approved release is the default, so `npm install <pkg>` and the npm page
 * show the newest version. Other pre-release ids (`canary`, `rc`, …) keep their own tag, so an
 * experiment never becomes the default by accident.
 * @param {string} version
 * @returns {string}
 */
export function distTagFor(version) {
  const m = SEMVER.exec(version)
  if (!m) throw new Error(`not a valid semver version: "${version}"`)
  const pre = m[4]
  if (!pre) return 'latest'
  const id = pre.split('.')[0] ?? ''
  if (!/^[a-z][a-z0-9-]*$/.test(id) || id === 'latest') {
    throw new Error(`pre-release id "${id}" must be lowercase letters (e.g. next, canary)`)
  }
  return id === 'next' ? 'latest' : id
}

/**
 * Compare two versions by semver precedence, pre-releases included. Exported for tests.
 * `0.2.0-next.2` > `0.2.0-next.1` > `0.1.0`; `0.2.0` > `0.2.0-next.9`. Build metadata is ignored.
 * @returns {number} negative if a < b, 0 if equal, positive if a > b
 */
export function comparePrecedence(/** @type {string} */ a, /** @type {string} */ b) {
  const ma = SEMVER.exec(a)
  const mb = SEMVER.exec(b)
  if (!ma || !mb) throw new Error(`not a valid semver version: "${ma ? b : a}"`)
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i])
    if (d !== 0) return d
  }
  const pa = ma[4]
  const pb = mb[4]
  if (pa === undefined && pb === undefined) return 0
  if (pa === undefined) return 1
  if (pb === undefined) return -1
  const xa = pa.split('.')
  const xb = pb.split('.')
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const ia = xa[i]
    const ib = xb[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) {
      const d = Number(ia) - Number(ib)
      if (d !== 0) return d
    } else if (na !== nb) {
      return na ? -1 : 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

/**
 * Compare two stable semver versions numerically. Exported for tests.
 * @returns {number} negative if a < b, 0 if equal, positive if a > b
 */
export function compareStable(/** @type {string} */ a, /** @type {string} */ b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * Decide what to do. Pure: takes the registry state as input. Exported for tests.
 * @param {{ version: string, published: readonly string[], latest: string | undefined, staged?: readonly string[] }} input
 * @returns {{ action: 'skip', reason: string } | { action: 'stage', tag: string }}
 */
export function decide({ version, published, latest, staged = [] }) {
  const tag = distTagFor(version)
  if (published.includes(version)) return { action: 'skip', reason: `${version} is already on npm` }
  if (staged.includes(version)) {
    return { action: 'skip', reason: `${version} is already staged and waiting for approval` }
  }
  const waiting = staged.filter((v) => v !== version && !published.includes(v))
  if (waiting.length > 0) {
    throw new Error(
      `refusing to stage ${version}: ${waiting.join(', ')} ${waiting.length === 1 ? 'is' : 'are'} staged and waiting for approval. ` +
        'Approve or reject it on npmjs.com first (one waiting version at a time keeps approvals in order), then re-run this workflow.',
    )
  }
  // Never move `latest` backwards (pre-releases included, since `next` releases now go there).
  // The `0.0.0-reserved.N` placeholders that hold unreleased names are always lower.
  if (tag === 'latest' && latest && comparePrecedence(version, latest) < 0) {
    throw new Error(`refusing to publish ${version} as latest: a higher latest (${latest}) exists`)
  }
  return { action: 'stage', tag }
}

/**
 * Collect the versions of `name` found in `npm stage list --json` output. The exact JSON shape is
 * not part of a documented contract yet, so this walks any nesting and keeps every object that has
 * a string `version` (and, when present, a matching `name`). Exported for tests.
 * @param {unknown} data
 * @param {string} name
 * @returns {string[]}
 */
export function stagedVersions(data, name) {
  /** @type {string[]} */
  const found = []
  const walk = (/** @type {unknown} */ node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node === null || typeof node !== 'object') return
    const rec = /** @type {Record<string, unknown>} */ (node)
    const recName = rec['name'] ?? rec['package']
    if (typeof rec['version'] === 'string' && (recName === undefined || recName === name)) {
      found.push(rec['version'])
    }
    for (const value of Object.values(rec)) if (value && typeof value === 'object') walk(value)
  }
  walk(data)
  return [...new Set(found)]
}

/**
 * True if npm's output says the registry refused the version because it already exists (HTTP
 * 409). npm prints `code E409` and `409 Conflict`; the registry's wording ("cannot publish over
 * the previously published versions") is matched too. The exact text for a STAGED duplicate is not
 * documented *(unverified)*, so all three forms are accepted. Exported for tests.
 * @param {string} output npm's stdout and stderr
 */
export function isPublishConflict(output) {
  return /\bE409\b|\b409 Conflict\b|cannot publish over|previously published/i.test(output)
}

/** @typedef {{ status: 'staged' | 'skipped', detail: string } | { status: 'failed', detail: string, code: number }} StageOutcome */

/**
 * What a 409 means, given this build's tarball integrity and the published one. Pure. Exported
 * for tests.
 * - Not published (only staged): skip, and name the integrity the maintainer must see on approval.
 * - Published with the same integrity: skip (an earlier run of this build already got through).
 * - Published with another integrity, or ours unknown: fail. A tarball CI did not build must
 *   never be passed over silently (security review F-21).
 * @param {{ version: string, localIntegrity: string | undefined, publishedIntegrity: string | undefined }} input
 * @returns {StageOutcome}
 */
export function resolveConflict({ version, localIntegrity, publishedIntegrity }) {
  const ours = localIntegrity ?? 'unknown (npm pack failed)'
  if (publishedIntegrity === undefined) {
    return {
      status: 'skipped',
      detail: `${version} is already staged (npm 409). Before approving it on npmjs.com, check its integrity is ${ours}`,
    }
  }
  if (localIntegrity === undefined) {
    return {
      status: 'failed',
      detail: `${version} is already published (npm 409) and this build's integrity could not be computed to verify it`,
      code: 1,
    }
  }
  if (publishedIntegrity !== localIntegrity) {
    return {
      status: 'failed',
      detail: `${version} is already published (npm 409) with integrity ${publishedIntegrity}, but this build is ${localIntegrity}. Investigate before releasing again`,
      code: 1,
    }
  }
  return { status: 'skipped', detail: `${version} is already published with this exact tarball` }
}

/** @typedef {{ name: string, version: string }} ReleaseTarget */

/**
 * The reminder the staging step prints for the approver: the per-version "Security review" row
 * of RELEASE-READINESS.md (hub docs/19 R3). It never blocks: a review is a judgement call, made by
 * people and the security-reviewer agent, so CI shows it and the approver acts on it. Pure.
 * Exported for tests.
 * @param {string | undefined} readiness RELEASE-READINESS.md text, or undefined when missing
 * @param {ReleaseTarget} target
 * @returns {string}
 */
export function securityReminder(readiness, { name, version }) {
  const head =
    `reminder: before approving ${name}@${version} on npmjs.com, confirm the security review of ` +
    "this version's new surface is done (THREAT-MODEL.md review log, 0 open critical/high)."
  const row = (readiness ?? '').split(/\r?\n/).find((l) => /^\|\s*Security review\s*\|/i.test(l))
  if (!row) {
    return (
      `${head}\n  RELEASE-READINESS.md has no "Security review" row; add it from ` +
      'strutvane-tooling canonical/RELEASE-READINESS.md.\n'
    )
  }
  const cells = row.split('|').map((c) => c.trim())
  const status = cells[4] || 'not checked'
  const evidence = cells[5] || 'none'
  const date = cells[6] || 'never'
  return `${head}\n  RELEASE-READINESS.md "Security review": ${status} (evidence: ${evidence}; date: ${date}).\n`
}

/**
 * The package to stage, or `undefined` when the root is private. Pure. Exported for tests.
 * Throws when the repo declares workspaces (npm `workspaces` or a pnpm `packages:` list): v2 has
 * one package per repo, and staging only the root of a multi-package repo would be a silent
 * partial release.
 * @param {Record<string, unknown>} root parsed root package.json
 * @param {{ hasWorkspaces: boolean }} layout
 * @returns {ReleaseTarget | undefined}
 */
export function releaseTarget(root, { hasWorkspaces }) {
  if (hasWorkspaces) {
    throw new Error(
      'this repo declares workspaces; Strutvane repos publish exactly one package from the root ' +
        '(hub docs/18 §3.2), and multi-package publishing was retired with workspace-packages.mjs',
    )
  }
  if (root['private']) return undefined
  const name = root['name']
  const version = root['version']
  if (typeof name !== 'string' || name === '') throw new Error('package.json needs a "name"')
  if (typeof version !== 'string' || version === '') {
    throw new Error('package.json needs a "version"')
  }
  return { name, version }
}

/**
 * True if the repo at `root` declares workspaces: a `workspaces` field in package.json, or a
 * `packages:` key in a leftover pnpm-workspace.yaml. Exported for tests.
 * @param {string} root
 * @param {Record<string, unknown>} manifest parsed root package.json
 */
export function declaresWorkspaces(root, manifest) {
  if (manifest['workspaces'] !== undefined) return true
  const pnpm = join(root, 'pnpm-workspace.yaml')
  return existsSync(pnpm) && /^packages\s*:/m.test(readFileSync(pnpm, 'utf8'))
}

/**
 * Read a JSON object file, with the file path in any error.
 * @param {string} file
 * @returns {Record<string, unknown>}
 */
function readJsonObject(file) {
  let value
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: must contain a JSON object`)
  }
  return value
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/**
 * Run npm in `cwd` and capture its output.
 * @param {string[]} args
 * @param {string} cwd
 */
function runNpm(args, cwd) {
  return spawnSync(npm, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' })
}

/**
 * Versions of `name` already staged. If the list can't be read (e.g. the registry needs a login
 * for it), return `[]` with a warning: staging then either succeeds, hits a 409 (handled), or
 * fails loudly, and never makes anything live, because approval on npmjs.com is still required.
 */
function stagedState(/** @type {string} */ name, /** @type {string} */ cwd) {
  const r = runNpm(['stage', 'list', name, '--json'], cwd)
  if (r.status !== 0) {
    process.stderr.write(`warning: could not list staged versions: ${(r.stderr ?? '').trim()}\n`)
    return []
  }
  try {
    return stagedVersions(JSON.parse(r.stdout || '[]'), name)
  } catch {
    process.stderr.write('warning: could not parse `npm stage list --json` output\n')
    return []
  }
}

/** Read registry state for a package. A package that was never published yields empty state. */
function registryState(/** @type {string} */ name, /** @type {string} */ cwd) {
  const r = runNpm(['view', name, 'versions', 'dist-tags', '--json'], cwd)
  if (r.status !== 0) {
    if (/E404|404 Not Found/.test(r.stderr ?? '')) return { published: [], latest: undefined }
    throw new Error(`npm view failed: ${(r.stderr ?? '').trim()}`)
  }
  const data = JSON.parse(r.stdout || '{}')
  const versions = Array.isArray(data.versions)
    ? data.versions
    : data.versions
      ? [data.versions]
      : []
  return { published: versions, latest: data['dist-tags']?.latest }
}

/**
 * The file name `npm pack` gives `name@version`: `@strutvane/redis` 0.2.0 →
 * `strutvane-redis-0.2.0.tgz`. Exported for tests.
 * @param {ReleaseTarget} target
 */
export function packFileName({ name, version }) {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`
}

/**
 * The npm integrity string (`sha512-<base64>`) of a tarball's bytes. Exported for tests.
 * @param {Buffer} bytes
 */
export function integrityOf(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

/**
 * The checksum file pack-release.mjs writes next to a tarball. Exported for tests.
 * @param {string} tarball file name of the tarball
 */
export function checksumFileName(tarball) {
  return `${tarball}.sha512`
}

/**
 * Check the artifact handed over by the build job before anything is staged. Pure. Exported for
 * tests. The artifact folder must hold exactly two files: the tarball `npm pack` makes for this
 * name and version, and its `.sha512` checksum file. The tarball's sha512 must equal both the
 * checksum file and the integrity the build job passed as a job output (EXPECTED_INTEGRITY).
 * Failure scenarios it names: a missing or renamed tarball (the version in package.json moved),
 * extra files (a different or tampered artifact), a missing checksum, a missing job output, and
 * any disagreement between the three integrity values.
 * @param {{
 *   target: ReleaseTarget,
 *   files: readonly string[],
 *   integrity: string | undefined,
 *   recorded: string | undefined,
 *   expected: string | undefined,
 * }} input `integrity` is the tarball's own sha512 (undefined when it is missing), `recorded`
 *   the checksum file's content
 * @returns {string | undefined} the problem, or undefined when the tarball is the build's
 */
export function verifyRelease({ target, files, integrity, recorded, expected }) {
  const want = packFileName(target)
  const sum = checksumFileName(want)
  if (!files.includes(want)) {
    return `the build artifact has no "${want}" (it holds: ${files.join(', ') || 'nothing'}); ${target.name}@${target.version} packs as "${want}"`
  }
  const extra = files.filter((f) => f !== want && f !== sum)
  if (extra.length > 0) {
    return `the build artifact holds unexpected files (${extra.join(', ')}); it must hold only "${want}" and "${sum}"`
  }
  if (!files.includes(sum) || !recorded) {
    return `the build artifact has no checksum "${sum}"; refusing to stage an unverified file`
  }
  if (!expected) {
    return 'the build job did not pass the tarball sha512 (EXPECTED_INTEGRITY); refusing to stage an unverified file'
  }
  if (recorded !== expected) {
    return `"${sum}" says ${recorded}, but the build job recorded ${expected}; refusing to stage it`
  }
  if (integrity !== expected) {
    return `tarball integrity ${integrity ?? 'unknown'} differs from the build job's ${expected}; refusing to stage it`
  }
  return undefined
}

/**
 * What `npm view <name>@<version> dist.integrity --json` says. Pure. Exported for tests.
 * - exit 0 with a value: published, with that integrity;
 * - exit 0 with no output, or E404: not published;
 * - anything else (network, auth, registry error): unknown, which callers must treat as a failure.
 * @param {{ status: number | null, stdout: string, stderr: string }} r
 * @returns {{ state: 'found', integrity: string } | { state: 'absent' } | { state: 'error', detail: string }}
 */
export function readPublishedIntegrity(r) {
  if (r.status === 0) {
    const text = r.stdout.trim()
    if (text === '') return { state: 'absent' }
    try {
      const value = JSON.parse(text)
      if (typeof value === 'string' && value !== '') return { state: 'found', integrity: value }
    } catch {
      // fall through: unparsable output is an error, not "absent"
    }
    return { state: 'error', detail: `unexpected npm view output: ${text.slice(0, 200)}` }
  }
  if (/\bE404\b|404 Not Found/.test(r.stderr)) return { state: 'absent' }
  return { state: 'error', detail: r.stderr.trim().slice(0, 500) || `exit code ${r.status}` }
}

/**
 * Stage the build's tarball unless the version is already published or staged; a 409 goes
 * through resolveConflict. Only `npm stage publish <tarball> --ignore-scripts` is run with the
 * OIDC token: no install, no lifecycle script, nothing from the repo's dependencies.
 * @param {ReleaseTarget} target
 * @param {{ tarball: string, integrity: string }} build
 * @param {string} cwd
 * @returns {StageOutcome}
 */
function stageOne(target, build, cwd) {
  const { name, version } = target
  const decision = decide({
    version,
    ...registryState(name, cwd),
    staged: stagedState(name, cwd),
  })
  if (decision.action === 'skip') return { status: 'skipped', detail: decision.reason }
  process.stdout.write(
    `staging ${name}@${version} with tag "${decision.tag}" from ${build.tarball}\n`,
  )
  const r = runNpm(
    [
      'stage',
      'publish',
      build.tarball,
      '--ignore-scripts',
      '--access',
      'public',
      '--provenance',
      '--tag',
      decision.tag,
    ],
    cwd,
  )
  process.stdout.write(r.stdout ?? '')
  process.stderr.write(r.stderr ?? '')
  if (r.status === 0) {
    return { status: 'staged', detail: 'staged. Approve it on npmjs.com to make it live.' }
  }
  if (isPublishConflict(`${r.stdout ?? ''}\n${r.stderr ?? ''}`)) {
    const view = runNpm(['view', `${name}@${version}`, 'dist.integrity', '--json'], cwd)
    const published = readPublishedIntegrity({
      status: view.status,
      stdout: view.stdout ?? '',
      stderr: view.stderr ?? '',
    })
    if (published.state === 'error') {
      return {
        status: 'failed',
        detail: `npm answered 409 for ${version}, and reading the published integrity failed (${published.detail}); not assuming anything. Re-run the workflow`,
        code: 1,
      }
    }
    return resolveConflict({
      version,
      localIntegrity: build.integrity,
      publishedIntegrity: published.state === 'found' ? published.integrity : undefined,
    })
  }
  const code = r.status ?? 1
  return { status: 'failed', detail: `npm stage publish exited with code ${code}`, code }
}

/**
 * The value after `--flag` in argv, or undefined.
 * @param {string} flag
 */
function argValue(flag) {
  const at = process.argv.indexOf(flag)
  return at === -1 ? undefined : process.argv[at + 1]
}

function main() {
  const repoRoot = process.cwd()
  const root = readJsonObject(join(repoRoot, 'package.json'))
  const target = releaseTarget(root, { hasWorkspaces: declaresWorkspaces(repoRoot, root) })
  if (!target) {
    process.stdout.write(`${String(root['name'])} is private, nothing to publish.\n`)
    return
  }
  const dir = argValue('--dir')
  if (!dir) {
    throw new Error(
      'pass --dir <folder>: the artifact the build job packed with pack-release.mjs (release.yml). This script stages only that prebuilt tarball and never builds or installs anything itself',
    )
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    throw new Error(`artifact folder ${dir} not found`)
  const files = readdirSync(dir).sort()
  const name = packFileName(target)
  const tarball = join(dir, name)
  const sum = join(dir, checksumFileName(name))
  const isFile = (/** @type {string} */ f) => existsSync(f) && statSync(f).isFile()
  const integrity = isFile(tarball) ? integrityOf(readFileSync(tarball)) : undefined
  const recorded = isFile(sum) ? readFileSync(sum, 'utf8').trim() : undefined
  const problem = verifyRelease({
    target,
    files,
    integrity,
    recorded,
    expected: process.env['EXPECTED_INTEGRITY']?.trim() || undefined,
  })
  if (problem || !integrity) throw new Error(problem ?? 'tarball could not be read')
  process.stdout.write(`tarball ${name} verified: ${integrity}
`)
  const outcome = stageOne(target, { tarball: resolve(tarball), integrity }, repoRoot)
  const label = outcome.status === 'skipped' ? 'skip' : outcome.status
  process.stdout.write(`${label}: ${target.name}@${target.version}: ${outcome.detail}\n`)
  if (outcome.status === 'failed') {
    process.exitCode = outcome.code
    return
  }
  // A version waiting for approval (just staged, or staged by an earlier run): remind the
  // approver of the per-version security review. Never blocks.
  if (outcome.status === 'staged' || /\bstaged\b/.test(outcome.detail)) {
    const file = join(repoRoot, 'RELEASE-READINESS.md')
    const text = existsSync(file) ? readFileSync(file, 'utf8') : undefined
    process.stdout.write(securityReminder(text, target))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(
      `publish failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}
