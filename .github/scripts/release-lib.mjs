// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/release-lib.mjs). Do not edit in package
// repos.
//
// Shared helpers for the release-hygiene and supply-chain scripts (check-changeset,
// check-version, check-metadata, check-package, check-lockfile-age, check-dist-tags,
// check-release-environment, github-release): semver precedence and caret ranges, CHANGELOG
// sections, changeset front matter, registry reads, "what changed" git ranges and GitHub
// annotations.
//
// Why a shared module and not a dependency: the synced scripts run BEFORE `npm ci` (or without
// it, in the release jobs), so they may only use Node built-ins, and one module keeps the version
// and changelog rules identical in every script. `publish-if-new.mjs` keeps its own copy of the
// precedence rules on purpose: it runs in the job that can mint the OIDC token and should import
// as little as possible (a tooling test keeps both copies in agreement).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/**
 * Run git in `cwd`; trimmed stdout, or `undefined` when git fails.
 * @param {string[]} args
 * @param {string} cwd
 */
export function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? (r.stdout ?? '').trim() : undefined
}

/**
 * The commit to compare HEAD with, or a reason to skip. Exported for tests.
 * - `--base <ref>` (local runs) wins;
 * - workflow_dispatch / schedule: skip, there is no change to judge;
 * - an empty or all-zero base (a new branch, a repo's first push): the parent commit
 *   (`base: undefined`).
 * @param {{ event: string, base: string, argBase: string | undefined }} input
 * @returns {{ skip: string } | { base: string | undefined }}
 */
export function chooseBase({ event, base, argBase }) {
  if (argBase) return { base: argBase }
  if (event === 'workflow_dispatch' || event === 'schedule') {
    return { skip: `a ${event} run has no change to check` }
  }
  if (base === '' || /^0+$/.test(base)) return { base: undefined }
  return { base }
}

/**
 * Resolve the commit a change is measured from: the merge-base of the chosen base and HEAD.
 * Reads `CHANGE_EVENT` / `CHANGE_BASE` (set by ci.yml from the event) and `--base <ref>`.
 * A base missing from a shallow clone is fetched once; if it is still missing the call throws
 * with the fix (fetch-depth: 0), so a change that can't be seen never passes.
 * @param {string} cwd
 * @returns {{ skip: string } | { first: true } | { mergeBase: string, note?: string }}
 */
export function changeBase(cwd) {
  const argAt = process.argv.indexOf('--base')
  const choice = chooseBase({
    event: process.env['CHANGE_EVENT'] ?? '',
    base: (process.env['CHANGE_BASE'] ?? '').trim(),
    argBase: argAt === -1 ? undefined : process.argv[argAt + 1],
  })
  if ('skip' in choice) return choice
  let base = choice.base
  let note
  if (base === undefined) {
    const parent = git(['rev-parse', '--verify', '--quiet', 'HEAD^'], cwd)
    if (!parent) return { first: true }
    note = 'no base commit given (new branch); checking the last commit'
    base = parent
  }
  if (git(['cat-file', '-e', `${base}^{commit}`], cwd) === undefined) {
    // A shallow checkout may simply not have it yet; fetch it once (public repos need no token).
    git(['fetch', '--no-tags', '--quiet', 'origin', base], cwd)
  }
  if (git(['cat-file', '-e', `${base}^{commit}`], cwd) === undefined) {
    const shallow = git(['rev-parse', '--is-shallow-repository'], cwd) === 'true'
    throw new Error(
      `base commit ${base} is not in this checkout${shallow ? ' (shallow clone)' : ''}. ` +
        'Check out the full history (actions/checkout with fetch-depth: 0), or pass --base <ref>.',
    )
  }
  const mergeBase = git(['merge-base', base, 'HEAD'], cwd)
  if (!mergeBase) throw new Error(`${base} and HEAD share no history; cannot tell what changed`)
  return note ? { mergeBase, note } : { mergeBase }
}

/** Semver 2.0.0, with the pre-release and build parts captured. */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * @typedef {{ major: number, minor: number, patch: number, pre: string[], raw: string }} Version
 */

/**
 * Parse a semver version, or return `undefined` when it is not one.
 * @param {string} version
 * @returns {Version | undefined}
 */
export function parseVersion(version) {
  const m = SEMVER.exec(version)
  if (!m) return undefined
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split('.'),
    raw: version,
  }
}

/**
 * Parse a version the caller has already validated; throws with the value when it is not semver.
 * @param {string} version
 * @returns {Version}
 */
function mustParse(version) {
  const v = parseVersion(version)
  if (!v) throw new Error(`not a valid semver version: "${version}"`)
  return v
}

/**
 * Compare two versions by semver precedence, pre-releases included; build metadata is ignored.
 * `0.2.0-next.2` > `0.2.0-next.1` > `0.1.0`, and `0.2.0` > `0.2.0-next.9`.
 * @param {string} a
 * @param {string} b
 * @returns {number} negative if a < b, 0 if equal, positive if a > b
 */
export function comparePrecedence(a, b) {
  const va = mustParse(a)
  const vb = mustParse(b)
  const core = va.major - vb.major || va.minor - vb.minor || va.patch - vb.patch
  if (core !== 0) return core
  if (va.pre.length === 0 || vb.pre.length === 0) return vb.pre.length - va.pre.length
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const ia = va.pre[i]
    const ib = vb.pre[i]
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
 * Parse a caret range (`^0.2.0-next.0`, `^1.4.2`) into its floor version. Strutvane peers and
 * `strutvane.compat` use only this form (versioning policy), so anything else is `undefined`.
 * @param {unknown} range
 * @returns {Version | undefined}
 */
export function parseCaret(range) {
  if (typeof range !== 'string') return undefined
  const m = /^\^(\S+)$/.exec(range.trim())
  return m?.[1] ? parseVersion(m[1]) : undefined
}

/**
 * Does `version` satisfy the caret range, with npm's rules?
 * - `^1.2.3` is `>=1.2.3 <2.0.0`; `^0.2.3` is `>=0.2.3 <0.3.0`; `^0.0.3` is `>=0.0.3 <0.0.4`.
 * - A pre-release version only satisfies the range when the floor is a pre-release of the SAME
 *   `major.minor.patch` (so `^0.2.0-next.0` accepts `0.2.0-next.4` and `0.2.0`, but not
 *   `0.2.1-next.0`). This is why a train moves its peers to `^0.N.0-next.0` and not further.
 * @param {string} version
 * @param {string} range
 */
export function satisfiesCaret(version, range) {
  const floor = parseCaret(range)
  const v = parseVersion(version)
  if (!floor || !v) return false
  if (comparePrecedence(version, floor.raw) < 0) return false
  if (floor.major > 0) {
    if (v.major !== floor.major) return false
  } else if (floor.minor > 0) {
    if (v.major !== 0 || v.minor !== floor.minor) return false
  } else if (v.major !== 0 || v.minor !== 0 || v.patch !== floor.patch) {
    return false
  }
  if (v.pre.length === 0) return true
  return (
    floor.pre.length > 0 &&
    v.major === floor.major &&
    v.minor === floor.minor &&
    v.patch === floor.patch
  )
}

/**
 * The heading line of a CHANGELOG section for `version`, in the forms Changesets and Keep a
 * Changelog write: `## 0.2.0`, `## v0.2.0`, `## [0.2.0]`, `## [0.2.0](link) - 2026-11-20`.
 * @param {string} line
 * @returns {string | undefined} the version the heading names
 */
export function headingVersion(line) {
  const m = /^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\(.*?\))?(?:\s.*)?$/.exec(
    line.trimEnd(),
  )
  return m?.[1]
}

/**
 * Every version that has a `## <version>` section in a CHANGELOG, in file order.
 * @param {string} text
 * @returns {string[]}
 */
export function changelogVersions(text) {
  /** @type {string[]} */
  const found = []
  for (const line of text.split(/\r?\n/)) {
    const v = headingVersion(line)
    if (v) found.push(v)
  }
  return found
}

/**
 * The body of the CHANGELOG section for `version` (between its `##` heading and the next `##`
 * heading), trimmed, or `undefined` when there is no such section. An empty section is `''`.
 * @param {string} text
 * @param {string} version
 * @returns {string | undefined}
 */
export function changelogSection(text, version) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => headingVersion(l) === version)
  if (start === -1) return undefined
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i] ?? '')) {
      end = i
      break
    }
  }
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim()
}

/** @typedef {'major' | 'minor' | 'patch'} Bump */

/**
 * Parse a changeset file (`.changeset/<id>.md`): YAML front matter mapping package names to a
 * bump type, then the summary. Only the flat `"name": bump` form Changesets writes is accepted;
 * an empty front matter (`npx changeset --empty`) is valid and releases nothing.
 * @param {string} text
 * @returns {{ releases: Record<string, Bump>, summary: string } | { error: string }}
 */
export function parseChangeset(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n?---\r?\n?([\s\S]*)$/.exec(text.replace(/^﻿/, ''))
  if (!m) return { error: 'no front matter (it must start with a --- block)' }
  /** @type {Record<string, Bump>} */
  const releases = {}
  for (const raw of (m[1] ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const entry = /^(?:"([^"]+)"|'([^']+)'|([^\s:'"]+)):\s*(major|minor|patch)\s*$/.exec(line)
    if (!entry) return { error: `front matter line is not "<package>": <bump>: ${line}` }
    const name = entry[1] ?? entry[2] ?? entry[3] ?? ''
    releases[name] = /** @type {Bump} */ (entry[4])
  }
  return { releases, summary: (m[2] ?? '').trim() }
}

/**
 * Read a JSON object file, with the file path in any error.
 * @param {string} file
 * @returns {Record<string, unknown>}
 */
export function readJsonObject(file) {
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

/** The public registry, or `NPM_REGISTRY_URL` (tests point it at a local server). */
export function registryUrl() {
  return (process.env['NPM_REGISTRY_URL'] || 'https://registry.npmjs.org').replace(/\/+$/, '')
}

/**
 * Read a package's document (packument) from the registry, or `undefined` when the name was never
 * published (404). `full: false` asks for the small install document (versions and dist-tags);
 * `full: true` for the whole one, which also has `time` (publish dates). A GET is safe to repeat:
 * up to 3 attempts for network errors and 5xx (a registry or runner hiccup must not fail a gate),
 * then it throws with the last reason, so callers fail closed instead of mistaking an outage for
 * "nothing published".
 * @param {string} name
 * @param {{ full?: boolean }} [options]
 * @returns {Promise<Record<string, unknown> | undefined>}
 */
export async function fetchPackument(name, { full = false } = {}) {
  const url = `${registryUrl()}/${name.replace('/', '%2f')}`
  let reason = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: full ? 'application/json' : 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(60_000),
      })
      if (res.status === 404) return undefined
      if (res.ok) {
        const body = await res.json()
        if (body && typeof body === 'object' && !Array.isArray(body)) return body
        reason = 'the registry sent something that is not a package document'
        break
      }
      reason = `the registry answered ${res.status}`
      if (res.status < 500) break
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 250 * 2 ** attempt))
  }
  throw new Error(`could not read ${name} from the npm registry (${reason})`)
}

/**
 * Every version of `name` that is LIVE on npm (published and approved; a staged version is not
 * in the packument until a maintainer approves it, ADR-0018), or `[]` when the name was never
 * published. Fails closed like `fetchPackument`.
 * @param {string} name
 * @returns {Promise<string[]>}
 */
export async function liveVersions(name) {
  const doc = await fetchPackument(name)
  const versions = doc?.['versions']
  return versions && typeof versions === 'object' ? Object.keys(versions) : []
}

/**
 * The dist-tags of `name` (`{}` when never published). Fails closed like `fetchPackument`.
 * @param {string} name
 * @returns {Promise<Record<string, string>>}
 */
export async function distTags(name) {
  const tags = (await fetchPackument(name))?.['dist-tags']
  /** @type {Record<string, string>} */
  const out = {}
  if (tags && typeof tags === 'object') {
    for (const [k, v] of Object.entries(tags)) if (typeof v === 'string') out[k] = v
  }
  return out
}

/**
 * Is `name@version` live on npm? One registry read; fails closed like `liveVersions`.
 * @param {string} name
 * @param {string} version
 */
export async function isLive(name, version) {
  return (await liveVersions(name)).includes(version)
}

/**
 * True for the placeholder versions that hold an unreleased name (`0.0.0-reserved.0`,
 * `0.0.0-stage`): they are live on npm but are not releases.
 * @param {string} version
 */
export function isPlaceholder(version) {
  return /^0\.0\.0-/.test(version)
}

/**
 * Print a warning: as a GitHub annotation in Actions (it then shows on the run summary), plain
 * otherwise. Warnings never fail a check; they list what a package should fix when it can.
 * @param {string} message
 */
export function warn(message) {
  const line =
    process.env['GITHUB_ACTIONS'] === 'true' ? `::warning::${message}` : `warning: ${message}`
  process.stdout.write(`${line}\n`)
}

/**
 * Print problems under a title and set exit code 1, or print the OK line.
 * @param {string} title
 * @param {readonly string[]} problems
 * @param {string} ok
 */
export function report(title, problems, ok) {
  if (problems.length > 0) {
    process.stderr.write(`${title}:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`)
    process.exitCode = 1
    return
  }
  process.stdout.write(`${ok}\n`)
}

/** A changeset file name inside `.changeset/` (not the README Changesets writes there). */
export const CHANGESET_FILE_NAME = /^(?!README\.md$)[^/\\]+\.md$/
