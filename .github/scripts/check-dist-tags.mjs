#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-dist-tags.mjs). Do not edit in
// package repos.
//
// Runs in the release workflow's `build` job, before anything is staged. Fails when a dist-tag
// other than `latest` and `reserved` points at a version LOWER than `latest`: such a tag sends
// `npm install <pkg>@<tag>` to an older release than the default (e.g. `next` left on
// 0.1.0-next.0 after decision #131 moved every pre-1.0 release to `latest`), and an old tag is a
// common way to keep a superseded release installable by accident.
//
// The workflow never moves tags (the trusted publisher may only stage, ADR-0018), so this check
// prints the exact `npm dist-tag` commands for a maintainer to run with 2FA, then stops the
// release until the tags are tidy. `reserved` is skipped: it holds the 0.0.0 placeholder that
// reserved the name. A tag on a non-semver value is reported too.
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  comparePrecedence,
  distTags,
  parseVersion,
  readJsonObject,
  report,
} from './release-lib.mjs'

/** Tags this check never judges. */
export const IGNORED_TAGS = new Set(['latest', 'reserved'])

/**
 * Dist-tags that point below `latest`, with the commands that fix each. Pure. Exported for
 * tests.
 * @param {string} name
 * @param {Readonly<Record<string, string>>} tags
 * @returns {string[]}
 */
export function staleTags(name, tags) {
  const latest = tags['latest']
  if (!latest || !parseVersion(latest)) return []
  /** @type {string[]} */
  const problems = []
  for (const [tag, version] of Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (IGNORED_TAGS.has(tag)) continue
    if (!parseVersion(version)) {
      problems.push(
        `dist-tag "${tag}" points at "${version}", which is not a version. Fix: npm dist-tag rm ${name} ${tag}`,
      )
      continue
    }
    if (comparePrecedence(version, latest) < 0) {
      problems.push(
        `dist-tag "${tag}" points at ${version}, below latest ${latest}. Fix (a maintainer, with 2FA), either:\n` +
          `      npm dist-tag add ${name}@${latest} ${tag}\n` +
          `      npm dist-tag rm ${name} ${tag}`,
      )
    }
  }
  return problems
}

async function main() {
  const pkg = readJsonObject(join(process.cwd(), 'package.json'))
  if (pkg['private']) {
    process.stdout.write(`${String(pkg['name'])} is private, nothing is published; skipped.\n`)
    return
  }
  const name = String(pkg['name'])
  const tags = await distTags(name)
  report(
    `Dist-tags of ${name} (the release workflow never moves tags; run these yourself)`,
    staleTags(name, tags),
    `Dist-tags OK: ${
      Object.entries(tags)
        .map(([t, v]) => `${t}=${v}`)
        .join(', ') || 'none yet'
    }.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `check-dist-tags failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
