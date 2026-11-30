#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/github-release.mjs). Do not edit in
// package repos.
//
// Creates the GitHub Release for every version of this repo's package that is LIVE on npm and has
// no release yet. Run by the `github-release` job of release.yml on every push to main, daily, and
// on demand, so it is idempotent: a version that already has its release is skipped, and a race
// with another run (GitHub answers 422 "already_exists") is a skip too.
//
// Why only live versions: CI only STAGES a version (ADR-0018); it becomes live when a maintainer
// approves it on npmjs.com with 2FA, which can be hours later and triggers no workflow. A release
// for a staged version could announce something users can't install (or that is never approved).
// The daily run picks the version up after approval; a push or a manual run does it sooner.
//
// Each release:
//   - tag `v<version>` on the commit that first set that version in package.json (the
//     `chore(release)` commit), not on main's tip, so the tag names the code that was released.
//     Why `v<version>` and not `<name>@<version>`: every repo publishes exactly one package, so
//     the name adds nothing; it is what Changesets itself tags in a single-package repo
//     (`changeset tag`), and the `vX.Y.Z` form ADR-0020 (proposed) uses for train releases;
//   - title `<name>@<version>`, so release lists across repos still read clearly;
//   - body: that version's CHANGELOG section as of the release commit, plus the install line and
//     npm link;
//   - `prerelease: true` for any `-pre` version (`0.2.0-next.3`), whatever its npm dist-tag
//     (decision #131 puts `next` on `latest`; GitHub still marks it as a pre-release);
//   - `make_latest` only for the highest live stable version, so back-filling an old version never
//     takes "Latest" from a newer one.
// Placeholders that only hold a name on npm (`0.0.0-reserved.0`, `0.0.0-stage`) never get a
// release. A live version whose commit or CHANGELOG section can't be found is reported as a
// warning and skipped (a release without notes, or on the wrong commit, is worse than none); the
// run then fails only for real errors (GitHub API failures), after trying every version.
//
// Needs: full history (actions/checkout fetch-depth: 0), `GITHUB_TOKEN` with contents: write,
// `GITHUB_REPOSITORY`. `--dry-run` prints the plan and writes nothing (no token needed).
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  changelogSection,
  comparePrecedence,
  isPlaceholder,
  liveVersions,
  parseVersion,
  readJsonObject,
  warn,
} from './release-lib.mjs'

/** @param {string} version */
export const tagFor = (version) => `v${version}`

/**
 * @typedef {{
 *   tag_name: string,
 *   target_commitish: string,
 *   name: string,
 *   body: string,
 *   prerelease: boolean,
 *   make_latest: 'true' | 'false',
 * }} ReleasePayload
 */

/**
 * The release body for a version. Pure. Exported for tests.
 * @param {{ name: string, version: string, notes: string }} input
 */
export function releaseBody({ name, version, notes }) {
  return [
    notes.trim() === '' ? '_No user-facing changes in this version._' : notes.trim(),
    '',
    '---',
    '',
    `Install: \`npm install ${name}@${version}\``,
    '',
    `npm: https://www.npmjs.com/package/${name}/v/${version}`,
    '',
  ].join('\n')
}

/**
 * Plan the releases to create. Pure: the live versions, the existing tags' releases, each
 * version's release commit and changelog are inputs. Exported for tests.
 * @param {{
 *   name: string,
 *   live: readonly string[],
 *   hasRelease: (tag: string) => boolean,
 *   commitFor: (version: string) => string | undefined,
 *   notesFor: (version: string, commit: string) => string | undefined,
 * }} input
 * @returns {{ create: ReleasePayload[], skipped: string[], warnings: string[] }}
 */
export function planReleases({ name, live, hasRelease, commitFor, notesFor }) {
  /** @type {ReleasePayload[]} */
  const create = []
  /** @type {string[]} */
  const skipped = []
  /** @type {string[]} */
  const warnings = []
  const versions = live.filter((v) => parseVersion(v) && !isPlaceholder(v)).sort(comparePrecedence)
  const stable = versions.filter((v) => parseVersion(v)?.pre.length === 0)
  const highestStable = stable.at(-1)
  for (const version of versions) {
    const tag = tagFor(version)
    if (hasRelease(tag)) {
      skipped.push(`${tag}: release exists`)
      continue
    }
    const commit = commitFor(version)
    if (!commit) {
      warnings.push(
        `${name}@${version} is live but no commit in this repo's history sets that version; no release created`,
      )
      continue
    }
    const notes = notesFor(version, commit)
    if (notes === undefined) {
      warnings.push(
        `${name}@${version} is live but CHANGELOG.md has no "## ${version}" section; add it, and the next run creates the release`,
      )
      continue
    }
    const pre = (parseVersion(version)?.pre.length ?? 0) > 0
    create.push({
      tag_name: tag,
      target_commitish: commit,
      name: `${name}@${version}`,
      body: releaseBody({ name, version, notes }),
      prerelease: pre,
      make_latest: !pre && version === highestStable ? 'true' : 'false',
    })
  }
  return { create, skipped, warnings }
}

/**
 * Run git; stdout, or undefined when it fails.
 * @param {string[]} args
 * @param {string} cwd
 */
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? (r.stdout ?? '') : undefined
}

/**
 * For each version package.json ever had, the OLDEST commit that has it: the commit that set it.
 * One pass over the commits that touched package.json, oldest first.
 * @param {string} cwd
 * @returns {Map<string, string>}
 */
export function versionCommits(cwd) {
  /** @type {Map<string, string>} */
  const found = new Map()
  const log = git(['log', '--reverse', '--format=%H', '--', 'package.json'], cwd)
  for (const sha of (log ?? '').split('\n').filter(Boolean)) {
    const text = git(['show', `${sha}:package.json`], cwd)
    if (text === undefined) continue
    try {
      const version = JSON.parse(text).version
      if (typeof version === 'string' && !found.has(version)) found.set(version, sha)
    } catch {
      // A commit with a broken package.json sets no version.
    }
  }
  return found
}

/**
 * A minimal GitHub REST client (fetch; no dependency). Returns status and parsed JSON.
 * @param {{ api: string, token: string | undefined }} ctx
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
async function github(ctx, method, path, body) {
  const res = await fetch(`${ctx.api}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'strutvane-release',
      ...(ctx.token ? { authorization: `Bearer ${ctx.token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  /** @type {unknown} */
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  return { status: res.status, json }
}

/**
 * True when a 422 from "create a release" says the tag's release already exists.
 * @param {unknown} json
 */
export function isAlreadyExists(json) {
  return JSON.stringify(json ?? '').includes('already_exists')
}

async function main() {
  const cwd = process.cwd()
  const dryRun = process.argv.includes('--dry-run')
  const pkg = readJsonObject(join(cwd, 'package.json'))
  if (pkg['private']) {
    process.stdout.write(`${String(pkg['name'])} is private, nothing is released; skipped.\n`)
    return
  }
  const name = String(pkg['name'])
  const repo = process.env['GITHUB_REPOSITORY']
  const token = process.env['GITHUB_TOKEN']
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('GITHUB_REPOSITORY (owner/repo) is not set')
  }
  if (!dryRun && !token) throw new Error('GITHUB_TOKEN is not set (the job needs contents: write)')
  if (git(['rev-parse', '--is-shallow-repository'], cwd)?.trim() === 'true') {
    throw new Error(
      'this is a shallow clone; release commits need the full history (actions/checkout fetch-depth: 0)',
    )
  }
  const ctx = {
    api: (process.env['GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, ''),
    token,
  }

  const live = await liveVersions(name)
  const commits = versionCommits(cwd)
  /** @type {Set<string>} */
  const existing = new Set()
  for (const version of live.filter((v) => !isPlaceholder(v))) {
    const tag = `v${version}`
    const r = await github(ctx, 'GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
    if (r.status === 200) existing.add(tag)
    else if (r.status !== 404) throw new Error(`GitHub answered ${r.status} reading release ${tag}`)
  }
  const plan = planReleases({
    name,
    live,
    hasRelease: (tag) => existing.has(tag),
    commitFor: (version) => commits.get(version),
    notesFor: (version, commit) => {
      const atRelease = git(['show', `${commit}:CHANGELOG.md`], cwd)
      const atHead = git(['show', 'HEAD:CHANGELOG.md'], cwd)
      return (
        (atRelease === undefined ? undefined : changelogSection(atRelease, version)) ??
        (atHead === undefined ? undefined : changelogSection(atHead, version))
      )
    },
  })
  for (const s of plan.skipped) process.stdout.write(`skip: ${s}\n`)
  for (const w of plan.warnings) warn(w)
  let failed = 0
  for (const payload of plan.create) {
    const what = `${payload.tag_name} (${payload.name}) on ${payload.target_commitish.slice(0, 12)}`
    if (dryRun) {
      process.stdout.write(`would create ${what}${payload.prerelease ? ', pre-release' : ''}\n`)
      continue
    }
    const r = await github(ctx, 'POST', `/repos/${repo}/releases`, payload)
    if (r.status === 201) process.stdout.write(`created ${what}\n`)
    else if (r.status === 422 && isAlreadyExists(r.json)) {
      process.stdout.write(`skip: ${payload.tag_name}: created by another run\n`)
    } else {
      failed++
      process.stderr.write(`failed to create ${what}: GitHub answered ${r.status}\n`)
    }
  }
  if (failed > 0) process.exitCode = 1
  else
    process.stdout.write(
      `GitHub releases OK: ${plan.create.length} to create, ${live.length} live version(s).\n`,
    )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `github-release failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
