#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-version.mjs). Do not edit in
// package repos.
//
// The versioning policy (tooling README "Versioning policy"; decisions #128 and #131; ADR-0020
// proposed), checked on every change so a wrong version is caught in review, not on npm:
//   1. `version` is valid semver.
//   2. Before 1.0 the version is `0.MINOR.PATCH-next.N`, made in Changesets pre mode `next`
//      (`.changeset/pre.json` with tag `next`; mode `exit` is allowed while leaving pre mode).
//      From 1.0, pre-release ids are lowercase words (`next`, `rc`, `canary`) because the release
//      script derives the npm dist-tag from them.
//   3. No pending changeset is `major` before 1.0 (a breaking change rides a minor bump, #128).
//   4. A peer on `@strutvane/framework` is a caret range (`^0.2.0-next.0`) that accepts at least
//      one version LIVE on npm; otherwise nobody can install the package (ERESOLVE). The
//      devDependency pin (what the tests ran against) must satisfy it. A floor that was never
//      published is a warning: raise it to the oldest live version the package is tested with.
//   5. `strutvane.compat` (what the CLI checks before loading the package's commands) equals the
//      framework peer range, or, for a package without that peer, is a caret range that accepts a
//      live framework version. The framework's own compat must accept its own version.
// Needs the npm registry for 4 and 5 (`NPM_REGISTRY_URL` overrides it). If the registry can't be
// reached the check fails, with the reason, rather than passing unchecked; `--offline` skips only
// those registry checks, for local runs.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CHANGESET_FILE_NAME,
  liveVersions,
  parseCaret,
  parseChangeset,
  parseVersion,
  readJsonObject,
  report,
  satisfiesCaret,
  warn,
} from './release-lib.mjs'

export const FRAMEWORK = '@strutvane/framework'

/**
 * @typedef {{
 *   pkg: Record<string, unknown>,
 *   pre: Record<string, unknown> | undefined,
 *   changesets: ReadonlyMap<string, string>,
 *   frameworkLive: readonly string[] | undefined,
 * }} VersionInput `frameworkLive: undefined` = registry not consulted (--offline)
 */

/**
 * Check the version policy. Pure. Exported for tests.
 * @param {VersionInput} input
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function checkVersionPolicy({ pkg, pre, changesets, frameworkLive }) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const warnings = []
  const name = String(pkg['name'] ?? '')
  const raw = String(pkg['version'] ?? '')
  const v = parseVersion(raw)
  if (!v) {
    return { problems: [`version "${raw}" is not valid semver`], warnings }
  }
  const mode = pre?.['mode']
  const tag = pre?.['tag']
  if (v.major === 0) {
    const next = v.pre.length === 2 && v.pre[0] === 'next' && /^\d+$/.test(v.pre[1] ?? '')
    if (!next) {
      problems.push(
        `version ${raw}: before 1.0 every release is 0.MINOR.PATCH-next.N (decisions #128, #131). ` +
          'Enter pre mode (`npx changeset pre enter next`) and run `npx changeset version`.',
      )
    }
    if (!pre || (mode !== 'pre' && mode !== 'exit')) {
      problems.push(
        'Changesets is not in pre mode (.changeset/pre.json missing or invalid). Run `npx changeset pre enter next`.',
      )
    } else if (tag !== 'next') {
      problems.push(`.changeset/pre.json tag is "${String(tag)}"; before 1.0 it must be "next".`)
    }
  } else {
    const id = v.pre[0]
    if (id !== undefined && !/^[a-z][a-z0-9-]*$/.test(id)) {
      problems.push(
        `version ${raw}: the pre-release id must be a lowercase word (next, rc, canary)`,
      )
    }
    if (pre && mode === 'pre' && id !== tag) {
      problems.push(
        `version ${raw} does not carry the pre mode tag "${String(tag)}" from .changeset/pre.json`,
      )
    }
  }

  for (const [path, text] of changesets) {
    const parsed = parseChangeset(text)
    if ('error' in parsed) continue // check-changeset reports broken files with the fix
    if (v.major === 0 && parsed.releases[name] === 'major') {
      problems.push(`${path} is a major bump; before 1.0 a breaking change is "minor" (#128).`)
    }
  }

  const strut = pkg['strutvane']
  const compat =
    strut && typeof strut === 'object'
      ? /** @type {Record<string, unknown>} */ (strut)['compat']
      : undefined
  const peers = /** @type {Record<string, unknown> | undefined} */ (pkg['peerDependencies'])
  const devs = /** @type {Record<string, unknown> | undefined} */ (pkg['devDependencies'])
  const peer = peers?.[FRAMEWORK]

  /**
   * A framework range: caret form, and accepted by a live version.
   * @param {string} where
   * @param {unknown} range
   */
  const checkRange = (where, range) => {
    const floor = parseCaret(range)
    if (!floor) {
      problems.push(
        `${where} is ${JSON.stringify(range)}; use a caret range on a published version, like "^0.2.0-next.1".`,
      )
      return
    }
    if (!frameworkLive) return
    const ok = frameworkLive.filter((x) => satisfiesCaret(x, String(range)))
    if (ok.length === 0) {
      problems.push(
        `${where} "${String(range)}" accepts no ${FRAMEWORK} version that is live on npm, so the package cannot be installed. ` +
          'Release the framework first, or lower the range.',
      )
    } else if (!frameworkLive.includes(floor.raw)) {
      warnings.push(
        `${where} "${String(range)}": ${floor.raw} was never published; raise the floor to the oldest live version you test with (e.g. "^${ok[0]}").`,
      )
    }
  }

  if (name === FRAMEWORK) {
    if (compat !== undefined && !satisfiesCaret(raw, String(compat))) {
      problems.push(
        `strutvane.compat "${String(compat)}" does not accept the framework's own version ${raw}; the CLI would refuse its own commands.`,
      )
    }
  } else if (peer !== undefined) {
    checkRange(`peerDependencies["${FRAMEWORK}"]`, peer)
    const pin = devs?.[FRAMEWORK]
    if (typeof pin !== 'string') {
      problems.push(
        `devDependencies["${FRAMEWORK}"] is missing; pin the exact version the tests run against (peer + dev, ECOSYSTEM.md §4).`,
      )
    } else if (!satisfiesCaret(pin, String(peer))) {
      problems.push(
        `devDependencies["${FRAMEWORK}"] ${pin} is outside the peer range ${String(peer)}; the tests run against a version users can't install with this package.`,
      )
    }
    if (compat !== undefined && compat !== peer) {
      problems.push(
        `strutvane.compat "${String(compat)}" differs from the framework peer range "${String(peer)}"; make them equal.`,
      )
    }
  } else if (compat !== undefined) {
    checkRange('strutvane.compat', compat)
  }
  return { problems, warnings }
}

/**
 * Pending changeset files in `.changeset/`, path → text.
 * @param {string} root
 */
export function readChangesets(root) {
  /** @type {Map<string, string>} */
  const found = new Map()
  const dir = join(root, '.changeset')
  if (!existsSync(dir)) return found
  for (const file of readdirSync(dir).sort()) {
    if (CHANGESET_FILE_NAME.test(file)) {
      found.set(`.changeset/${file}`, readFileSync(join(dir, file), 'utf8'))
    }
  }
  return found
}

async function main() {
  const root = process.cwd()
  const pkg = readJsonObject(join(root, 'package.json'))
  if (pkg['private']) {
    process.stdout.write(`${String(pkg['name'])} is private, nothing is published; skipped.\n`)
    return
  }
  const preFile = join(root, '.changeset', 'pre.json')
  const pre = existsSync(preFile) ? readJsonObject(preFile) : undefined
  const offline = process.argv.includes('--offline')
  const needsRegistry = pkg['name'] !== FRAMEWORK
  const frameworkLive = offline || !needsRegistry ? undefined : await liveVersions(FRAMEWORK)
  if (offline) warn('--offline: the framework range was not checked against the npm registry')
  const { problems, warnings } = checkVersionPolicy({
    pkg,
    pre,
    changesets: readChangesets(root),
    frameworkLive,
  })
  for (const w of warnings) warn(w)
  report(
    'Versioning policy (tooling README "Versioning policy")',
    problems,
    `Versioning policy OK: ${String(pkg['name'])}@${String(pkg['version'])}.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `check-version failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
