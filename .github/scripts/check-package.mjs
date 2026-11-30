#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-package.mjs). Do not edit in
// package repos.
//
// Production-readiness gate R5 (hub docs/19), the content checks. Run after the build. It reads
// `npm pack --dry-run --json` (exactly what would be published) and fails on:
//   - tests, fixtures, coverage or test-type files in the tarball (they bloat installs and can
//     leak internal data);
//   - env files, keys, .npmrc (secrets);
//   - source maps whose `sourceRoot` or `sources` are absolute local paths (they leak the build
//     machine's paths and break debuggers for users);
//   - a missing README or LICENSE in the tarball;
//   - a missing CHANGELOG.md, or no `## <version>` section in it for package.json's version
//     (`npx changeset version` writes it; a version without notes gets no GitHub Release);
//   - `engines.node` below `>=24.3` (docs/19 R5).
// publint and @arethetypeswrong/cli then run on the packed tarball in the CI job.
//
// Requirements added on 2026-11-20 (release hygiene, security), ADOPTED AT THE NEXT VERSION:
//   - CHANGELOG.md in the tarball (npm 11 does not add it on its own: list it in `files`);
//   - SECURITY.md in the repo, and THREAT-MODEL.md filled in (sync creates both once from the
//     canonical templates; a THREAT-MODEL.md that still has the template marker counts as missing).
// They are ERRORS while package.json's version is not on npm yet, and WARNINGS once it is. Why: a
// version on npm can't change and the release workflow skips it, so demanding another tarball for
// it would only turn CI red until the next bump. Each package adopts them in its next
// `chore(release)` commit, the one that changes the tarball anyway. (publish-if-new.mjs compares
// tarball integrity only when `npm stage publish` answers 409 for a version npm already has; a
// NEW version with CHANGELOG.md added to `files` never meets that comparison.) The registry is
// read only when a finding exists; if it can't be read, the version counts as unreleased (fail
// closed).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { changelogSection, isLive, report, warn } from './release-lib.mjs'

/** The marker canonical/THREAT-MODEL.md carries until a repo fills it in. */
export const TEMPLATE_MARKER = '<!-- strutvane:template'

/**
 * CHANGELOG.md must exist and have a section for the version being released. Pure. Exported for
 * tests.
 * @param {string | undefined} text CHANGELOG.md, or undefined when missing
 * @param {string} version
 * @returns {string[]}
 */
export function checkChangelog(text, version) {
  if (text === undefined) {
    return ['CHANGELOG.md is missing from the repo; `npx changeset version` writes it']
  }
  if (changelogSection(text, version) === undefined) {
    return [
      `CHANGELOG.md has no "## ${version}" section; bump versions only with \`npx changeset version\`, which writes it`,
    ]
  }
  return []
}

/**
 * The requirements a package adopts at its next version (see the header). Pure. Exported for
 * tests.
 * @param {{ paths: readonly string[], security: boolean, threatModel: string | undefined }} input
 * @returns {string[]}
 */
export function adoptionFindings({ paths, security, threatModel }) {
  /** @type {string[]} */
  const found = []
  if (!paths.some((p) => /^changelog\.md$/i.test(p))) {
    found.push('CHANGELOG.md is not in the tarball: add "CHANGELOG.md" to package.json "files"')
  }
  if (!security) {
    found.push(
      'SECURITY.md is missing (how to report a vulnerability privately; tooling sync creates it)',
    )
  }
  if (threatModel === undefined) {
    found.push(
      'THREAT-MODEL.md is missing (gate R3; tooling sync creates the template, then fill it in)',
    )
  } else if (threatModel.includes(TEMPLATE_MARKER)) {
    found.push(
      'THREAT-MODEL.md is still the template: fill it in and delete the strutvane:template line',
    )
  }
  return found
}

/**
 * Adoption findings are errors for an unreleased version and warnings for a live one. Pure.
 * Exported for tests.
 * @param {readonly string[]} findings
 * @param {boolean} live
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function gateAdoption(findings, live) {
  if (!live) return { problems: [...findings], warnings: [] }
  return {
    problems: [],
    warnings: findings.map(
      (f) => `${f} (required from the next version; this one is already on npm)`,
    ),
  }
}

/** @param {string} file */
const readIfExists = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

/** Paths that must never be published, with the reason. */
const FORBIDDEN = /** @type {const} */ ([
  [
    /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|coverage)\//,
    'test, fixture or coverage folder',
  ],
  [/\.(?:test|spec|test-d)\.[cm]?[jt]sx?$/, 'test file'],
  [/(?:^|\/)\.env(?:\.(?!example$)[^/]*)?$/, 'env file'],
  [/(?:^|\/)\.npmrc$/, '.npmrc'],
  [/\.(?:pem|key|p12|pfx)$/, 'key or certificate'],
])

/** An absolute local path: Windows drive, UNC, POSIX root or file: URL. */
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|file:)/

/**
 * Problems with the list of files `npm pack` would publish. Pure. Exported for tests.
 * @param {readonly string[]} paths tarball paths, `/`-separated, relative to the package root
 * @returns {string[]}
 */
export function checkPackFiles(paths) {
  /** @type {string[]} */
  const problems = []
  for (const path of paths) {
    // One problem per path: the first rule that matches explains it.
    const hit = FORBIDDEN.find(([pattern]) => pattern.test(path))
    if (hit) problems.push(`${path}: ${hit[1]} must not be published`)
  }
  if (!paths.some((p) => /^readme(?:\.|$)/i.test(p)))
    problems.push('README is missing from the package')
  if (!paths.some((p) => /^licen[cs]e(?:\.|$)/i.test(p)))
    problems.push('LICENSE is missing from the package')
  return problems
}

/**
 * Problems with one source map's text: unparsable, or absolute local paths. Exported for tests.
 * @param {string} path
 * @param {string} text
 * @returns {string[]}
 */
export function checkSourceMap(path, text) {
  let map
  try {
    map = JSON.parse(text)
  } catch {
    return [`${path}: not valid JSON`]
  }
  const roots = [map?.sourceRoot, ...(Array.isArray(map?.sources) ? map.sources : [])]
  const local = roots.filter((s) => typeof s === 'string' && ABSOLUTE.test(s))
  return local.length > 0 ? [`${path}: source map has local absolute paths (${local[0]})`] : []
}

/**
 * `engines.node` must exist and start at Node 24.3 or later (`>=24.3`, `>=24.3.0`, `>=26`).
 * Exported for tests.
 * @param {Record<string, unknown>} pkg
 * @returns {string[]}
 */
export function checkEngines(pkg) {
  const engines = pkg['engines']
  const node =
    engines && typeof engines === 'object'
      ? /** @type {Record<string, unknown>} */ (engines)['node']
      : undefined
  const m = typeof node === 'string' ? /^>=\s*(\d+)(?:\.(\d+))?(?:\.\d+)?$/.exec(node.trim()) : null
  const major = Number(m?.[1] ?? 0)
  const minor = Number(m?.[2] ?? 0)
  if (!m || major < 24 || (major === 24 && minor < 3)) {
    return [`package.json engines.node is ${JSON.stringify(node)}; it must be ">=24.3" or higher`]
  }
  return []
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

async function main() {
  const root = process.cwd()
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (pkg.private) {
    process.stdout.write(`${String(pkg.name)} is private, nothing is published; skipped.\n`)
    return
  }
  // A fixed command string (no user input), so running it through the shell is safe; Windows
  // needs the shell to start npm.cmd at all.
  const r = spawnSync(`${npm} pack --dry-run --json --ignore-scripts`, {
    cwd: root,
    encoding: 'utf8',
    shell: true,
  })
  if (r.status !== 0) throw new Error(`npm pack --dry-run failed: ${(r.stderr ?? '').trim()}`)
  const packed = JSON.parse(r.stdout)
  const files = Array.isArray(packed) && Array.isArray(packed[0]?.files) ? packed[0].files : null
  if (!files) throw new Error('npm pack --dry-run --json returned no file list')
  /** @type {string[]} */
  const paths = files.map((/** @type {{ path: string }} */ f) => f.path.split('\\').join('/'))
  const problems = [...checkPackFiles(paths), ...checkEngines(pkg)]
  for (const path of paths.filter((p) => p.endsWith('.map'))) {
    problems.push(...checkSourceMap(path, readFileSync(join(root, path), 'utf8')))
  }
  problems.push(...checkChangelog(readIfExists(join(root, 'CHANGELOG.md')), String(pkg.version)))
  const findings = adoptionFindings({
    paths,
    security: existsSync(join(root, 'SECURITY.md')),
    threatModel: readIfExists(join(root, 'THREAT-MODEL.md')),
  })
  let live = false
  if (findings.length > 0) {
    try {
      live = await isLive(String(pkg.name), String(pkg.version))
    } catch (error) {
      warn(
        `${error instanceof Error ? error.message : String(error)}; treating ${String(pkg.version)} as unreleased (fail closed)`,
      )
    }
  }
  const gated = gateAdoption(findings, live)
  for (const w of gated.warnings) warn(w)
  report(
    'Package contents (production readiness R3/R5, hub docs/19)',
    [...problems, ...gated.problems],
    `Package contents OK: ${paths.length} file(s).`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `check-package failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
