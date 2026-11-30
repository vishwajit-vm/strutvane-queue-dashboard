#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-changeset.mjs). Do not edit in
// package repos.
//
// "Any change to a published package adds a changeset" (ECOSYSTEM.md §6; docs/19 R5). Without
// this check the rule depended on memory: a fix merged without a changeset is never released and
// never appears in the CHANGELOG, and nobody notices until a user asks where it went.
//
// It fails when the change (a pull request, or the commits of a push) touches what users install
//   - `src/`, `tsdown.config.*`, or anything shipped through package.json `files` other than the
//     README, CHANGELOG, LICENSE and `docs/*.md`;
//   - a package.json field consumers see (exports, bin, dependencies, peers, engines, files,
//     the `strutvane` block, …)
// and adds no `.changeset/*.md`. Tests, docs, CI and dev-only changes pass without one. So does a
// release commit (`npx changeset version` changed `version`), which consumes the changesets.
// Every changeset in the change must name only this package, and `major` is refused before 1.0
// (decision #128: a breaking change rides a minor bump).
//
// Which commits count:
//   - pull_request: the PR's commits (merge-base of the base branch and HEAD);
//   - push: the pushed commits (`github.event.before`); a new branch or the first push of a
//     repo (before = 0000…) checks the last commit only, and a repo's very first commit passes;
//   - workflow_dispatch / schedule: skipped, there is no change to judge;
//   - locally: `node .github/scripts/check-changeset.mjs --base origin/main`.
// CI checks out the full history (fetch-depth: 0). If the base commit is still missing (a shallow
// clone, or history rewritten by a force-push), the check fails and says how to fix it, instead
// of passing a change it could not see.
//
// No release needed (a refactor, a test-only helper in src/)? Add an empty changeset:
// `npx changeset --empty`. It records the decision in the PR and releases nothing.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  changeBase,
  git,
  parseChangeset,
  parseVersion,
  readJsonObject,
  report,
} from './release-lib.mjs'

export { chooseBase } from './release-lib.mjs'

/**
 * package.json fields that change what a consumer installs or how it resolves. `version` is not
 * here: a version change is a release commit (handled separately). Dev-only fields (scripts,
 * devDependencies, devEngines, allowScripts) and npm page text (description, keywords) are not
 * here either: changing them ships nothing that runs.
 */
export const CONSUMER_FIELDS = /** @type {const} */ ([
  'name',
  'type',
  'main',
  'module',
  'types',
  'typings',
  'exports',
  'imports',
  'bin',
  'files',
  'sideEffects',
  'engines',
  'os',
  'cpu',
  'dependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'strutvane',
])

/** A changeset file (not the README Changesets writes into `.changeset/`). */
export const CHANGESET_FILE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/

/**
 * JSON with object keys sorted, so a reordered package.json is not a change.
 * @param {unknown} value
 * @returns {string}
 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    const rec = /** @type {Record<string, unknown>} */ (value)
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

/**
 * The consumer-facing package.json fields that differ between base and head. Pure.
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} head
 * @returns {string[]}
 */
export function changedConsumerFields(base, head) {
  return CONSUMER_FIELDS.filter((f) => stable(base[f]) !== stable(head[f]))
}

/**
 * Is `path` part of what users install? Pure.
 * @param {string} path `/`-separated, relative to the repo root
 * @param {readonly unknown[]} files package.json `files` (base and head entries)
 */
export function isPublishedPath(path, files) {
  // Docs that ship in the tarball but change no behaviour.
  if (/^(?:readme|changelog|licen[cs]e)(?:\.[^/]*)?$/i.test(path)) return false
  if (/^docs\/.*\.md$/i.test(path)) return false
  if (path.startsWith('src/')) return true
  if (/^tsdown\.config\.[cm]?[jt]s$/.test(path)) return true
  for (const entry of files) {
    if (typeof entry !== 'string') continue
    const e = entry.replace(/^\.\//, '').replace(/\/+$/, '')
    if (e === '' || e.includes('*')) continue
    if (path === e || path.startsWith(`${e}/`)) return true
  }
  return false
}

/** @typedef {{ status: string, path: string }} Change */

/**
 * Decide whether the change needs (and has) a valid changeset. Pure.
 * @param {{
 *   changes: readonly Change[],
 *   basePkg: Record<string, unknown>,
 *   headPkg: Record<string, unknown>,
 *   changesets: ReadonlyMap<string, string>,
 * }} input `changesets`: path → text of every changeset file added or changed by the change
 * @returns {{ problems: string[], notes: string[] }}
 */
export function evaluate({ changes, basePkg, headPkg, changesets }) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const notes = []
  const name = String(headPkg['name'] ?? '')
  const version = parseVersion(String(headPkg['version'] ?? ''))

  for (const [path, text] of changesets) {
    const parsed = parseChangeset(text)
    if ('error' in parsed) {
      problems.push(`${path}: ${parsed.error}. Recreate it with \`npx changeset\`.`)
      continue
    }
    for (const [pkg, bump] of Object.entries(parsed.releases)) {
      if (pkg !== name) {
        problems.push(
          `${path} releases "${pkg}", but this repo publishes "${name}". Name this package (one package per repo).`,
        )
      }
      if (bump === 'major' && version && version.major === 0) {
        problems.push(
          `${path} is a major bump. Before 1.0 a breaking change is a minor bump (decision #128, ADR-0020): change "major" to "minor".`,
        )
      }
    }
    if (Object.keys(parsed.releases).length > 0 && parsed.summary === '') {
      problems.push(
        `${path} has no summary. Say what changed for users; it becomes the CHANGELOG entry.`,
      )
    }
  }

  if (String(basePkg['version'] ?? '') !== String(headPkg['version'] ?? '') && basePkg['version']) {
    notes.push(
      `release commit: version ${String(basePkg['version'])} → ${String(headPkg['version'])} (changesets consumed)`,
    )
    return { problems, notes }
  }

  const files = [
    ...(Array.isArray(basePkg['files']) ? basePkg['files'] : []),
    ...(Array.isArray(headPkg['files']) ? headPkg['files'] : []),
  ]
  const published = changes
    .filter((c) => c.path !== 'package.json' && isPublishedPath(c.path, files))
    .map((c) => c.path)
  const fields = changes.some((c) => c.path === 'package.json')
    ? changedConsumerFields(basePkg, headPkg)
    : []
  if (published.length === 0 && fields.length === 0) {
    notes.push('no published code changed; no changeset needed')
    return { problems, notes }
  }
  if (changesets.size === 0) {
    const what = [
      ...published.slice(0, 5),
      ...(published.length > 5 ? [`… and ${published.length - 5} more`] : []),
      ...fields.map((f) => `package.json "${f}"`),
    ]
    problems.push(
      `this change touches published code (${what.join(', ')}) but adds no changeset. ` +
        'Run `npx changeset`, pick the bump (patch: fix; minor: feature or, before 1.0, a breaking change), ' +
        'describe the change for users and commit the new .changeset/*.md. ' +
        'If it really needs no release, commit `npx changeset --empty`.',
    )
  } else {
    notes.push(`changeset(s): ${[...changesets.keys()].join(', ')}`)
  }
  return { problems, notes }
}

function main() {
  const cwd = process.cwd()
  const headPkg = readJsonObject(join(cwd, 'package.json'))
  if (headPkg['private']) {
    process.stdout.write(`${String(headPkg['name'])} is private, nothing is published; skipped.\n`)
    return
  }
  const range = changeBase(cwd)
  if ('skip' in range) {
    process.stdout.write(`Changeset check skipped: ${range.skip}.\n`)
    return
  }
  if ('first' in range) {
    process.stdout.write('Changeset check: this is the repo’s first commit; nothing to compare.\n')
    return
  }
  const { mergeBase } = range
  if (range.note) process.stdout.write(`Changeset check: ${range.note}.\n`)
  const diff = git(['diff', '--name-status', '--no-renames', mergeBase, 'HEAD'], cwd)
  if (diff === undefined) throw new Error(`git diff ${mergeBase} HEAD failed`)
  /** @type {Change[]} */
  const changes = diff
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status = '', ...rest] = line.split('\t')
      return { status, path: rest.join('\t') }
    })
  const baseText = git(['show', `${mergeBase}:package.json`], cwd)
  /** @type {Record<string, unknown>} */
  let basePkg = {}
  try {
    basePkg = baseText ? JSON.parse(baseText) : {}
  } catch {
    basePkg = {}
  }
  /** @type {Map<string, string>} */
  const changesets = new Map()
  for (const c of changes) {
    if (c.status === 'D' || !CHANGESET_FILE.test(c.path)) continue
    const file = join(cwd, c.path)
    if (existsSync(file)) changesets.set(c.path, readFileSync(file, 'utf8'))
  }
  const { problems, notes } = evaluate({ changes, basePkg, headPkg, changesets })
  for (const n of notes) process.stdout.write(`${n}\n`)
  report(
    'Changeset check (ECOSYSTEM.md §6, docs/19 R5)',
    problems,
    `Changeset check OK (${changes.length} changed file(s) since ${mergeBase.slice(0, 12)}).`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(
      `check-changeset failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}
