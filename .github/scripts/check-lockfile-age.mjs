#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-lockfile-age.mjs). Do not edit in
// package repos.
//
// Fails when the change adds a package-lock.json entry whose version was published on npm less
// than 3 days ago. Why: a hijacked maintainer account or a poisoned release is usually found and
// pulled within hours to a few days; waiting keeps those versions out of every Strutvane repo.
// The synced .npmrc already sets `min-release-age=1` for installs and Dependabot waits 3 days
// (`cooldown`), but a lockfile can still be edited by hand or by a local `npm install` with an
// older npm; this check is the gate that sees the committed result.
//
// Which entries: only those the change ADDS (a name@version not in the base commit's lockfile),
// because an entry that was already there was already checked when it came in. The base is the
// same as for check-changeset (pull request: merge-base; push: the pushed commits; first commit:
// every entry). workflow_dispatch and schedule runs have no change and skip.
//
// Our own `@strutvane/*` packages are exempt: the core train is released in lockstep and add-ons
// must be able to test against a framework version published minutes earlier.
//
// The publish date comes from the registry document's `time` map (one read per package name,
// cached for the run). A network failure, a missing document or a version without a `time` entry
// FAILS the check with the reason: "can't tell" is never "old enough".
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { changeBase, fetchPackument, git, report } from './release-lib.mjs'

export const MIN_AGE_DAYS = 3
const DAY = 24 * 60 * 60 * 1000

/**
 * `name@version` of every installed entry in a lockfile v3 (links and the root excluded; an
 * alias contributes its real name). Pure. Exported for tests.
 * @param {unknown} lock
 * @returns {Set<string>}
 */
export function lockEntries(lock) {
  /** @type {Set<string>} */
  const out = new Set()
  const packages =
    lock && typeof lock === 'object'
      ? /** @type {Record<string, unknown>} */ (lock)['packages']
      : undefined
  if (!packages || typeof packages !== 'object') return out
  for (const [path, value] of Object.entries(packages)) {
    if (path === '' || !value || typeof value !== 'object') continue
    const entry = /** @type {Record<string, unknown>} */ (value)
    if (entry['link'] === true || entry['inBundle'] === true) continue
    const at = path.lastIndexOf('node_modules/')
    const name =
      typeof entry['name'] === 'string' ? entry['name'] : at === -1 ? '' : path.slice(at + 13)
    if (name && typeof entry['version'] === 'string') out.add(`${name}@${entry['version']}`)
  }
  return out
}

/**
 * Split `name@version` (scoped names keep their leading `@`).
 * @param {string} spec
 */
export function splitSpec(spec) {
  const at = spec.lastIndexOf('@')
  return { name: spec.slice(0, at), version: spec.slice(at + 1) }
}

/**
 * Check the age of every added entry. `timeOf` returns the publish time of `name@version`, or
 * throws (network, missing document). Exported for tests.
 * @param {{
 *   added: Iterable<string>,
 *   now: number,
 *   days?: number,
 *   timeOf: (name: string, version: string) => Promise<string | undefined>,
 * }} input
 * @returns {Promise<string[]>}
 */
export async function findTooNew({ added, now, days = MIN_AGE_DAYS, timeOf }) {
  /** @type {string[]} */
  const problems = []
  const specs = [...added].filter((s) => !splitSpec(s).name.startsWith('@strutvane/')).sort()
  // A few registry reads at a time: fast enough, and polite to the registry.
  for (let i = 0; i < specs.length; i += 8) {
    const batch = specs.slice(i, i + 8)
    const results = await Promise.all(
      batch.map(async (spec) => {
        const { name, version } = splitSpec(spec)
        try {
          const time = await timeOf(name, version)
          const when = time === undefined ? Number.NaN : Date.parse(time)
          if (Number.isNaN(when)) {
            return `${spec}: the registry has no publish time for this version; can't tell its age`
          }
          const age = (now - when) / DAY
          if (age < days) {
            return `${spec} was published ${new Date(when).toISOString()} (${age.toFixed(1)} days ago); wait until it is ${days} days old, or pin the previous version`
          }
          return undefined
        } catch (error) {
          return `${spec}: ${error instanceof Error ? error.message : String(error)} (fail closed: re-run when the registry answers)`
        }
      }),
    )
    for (const r of results) if (r) problems.push(r)
  }
  return problems
}

/** A `timeOf` that reads each package's full registry document once per run. */
function registryTimeOf() {
  /** @type {Map<string, Promise<Record<string, unknown> | undefined>>} */
  const cache = new Map()
  return async (/** @type {string} */ name, /** @type {string} */ version) => {
    let doc = cache.get(name)
    if (!doc) {
      doc = fetchPackument(name, { full: true })
      cache.set(name, doc)
    }
    const body = await doc
    if (!body) throw new Error(`${name} is not on the npm registry`)
    const time = body['time']
    const value =
      time && typeof time === 'object'
        ? /** @type {Record<string, unknown>} */ (time)[version]
        : undefined
    return typeof value === 'string' ? value : undefined
  }
}

async function main() {
  const cwd = process.cwd()
  const lockFile = join(cwd, 'package-lock.json')
  if (!existsSync(lockFile)) {
    process.stdout.write('No package-lock.json; nothing to check.\n')
    return
  }
  const head = lockEntries(JSON.parse(readFileSync(lockFile, 'utf8')))
  const range = changeBase(cwd)
  if ('skip' in range) {
    process.stdout.write(`Lockfile age check skipped: ${range.skip}.\n`)
    return
  }
  /** @type {Set<string>} */
  let before = new Set()
  if ('mergeBase' in range) {
    const text = git(['show', `${range.mergeBase}:package-lock.json`], cwd)
    if (text) {
      try {
        before = lockEntries(JSON.parse(text))
      } catch {
        before = new Set() // an unreadable old lockfile: check every entry
      }
    }
  }
  const added = [...head].filter((s) => !before.has(s))
  const problems = await findTooNew({ added, now: Date.now(), timeOf: registryTimeOf() })
  report(
    `Dependencies newer than ${MIN_AGE_DAYS} days (supply-chain cool-down)`,
    problems,
    `Lockfile age OK: ${added.length} added entr${added.length === 1 ? 'y' : 'ies'} checked.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `check-lockfile-age failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
