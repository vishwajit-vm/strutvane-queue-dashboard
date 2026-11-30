#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-metadata.mjs). Do not edit in
// package repos.
//
// What every published Strutvane package carries besides its code, so its npm page, issue link,
// provenance and security contact are never an afterthought. Two levels:
//
// ERRORS (every released package meets them today, so they can be required now):
//   - `description`, a non-empty `keywords` list, `license: "MIT"` (D-decision: MIT everywhere);
//   - `repository` on github.com/vishwajit-vm, and, in Actions, the repo running the build:
//     npm provenance links the tarball to `repository.url`, and a mismatch makes the published
//     provenance point at the wrong source (or fail verification);
//   - `homepage` and `bugs`, so the npm page links back to docs and issues;
//   - `publishConfig` `{ access: "public", provenance: true }`: a scoped package is private by
//     default, and provenance is the supply-chain promise of ADR-0018;
//   - README.md and LICENSE in the repo (check-package proves they are also in the tarball).
// WARNINGS (some released packages miss them; they turn into errors once all packages have them):
//   - SECURITY.md (where to report a vulnerability privately);
//   - a README install line (`npm install <name>`, `npm create …`, `npx <name>`);
//   - npm version and CI status badges in the README;
//   - "strutvane" among the keywords (npm search).
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonObject, report, warn } from './release-lib.mjs'

export const ORG = 'vishwajit-vm'

/**
 * `owner/repo` from a package.json `repository` (string or object), or `undefined`.
 * Accepts `git+https://github.com/o/r.git`, `https://github.com/o/r`, `github:o/r` and `o/r`.
 * @param {unknown} repository
 * @returns {string | undefined}
 */
export function githubSlug(repository) {
  const url =
    typeof repository === 'string'
      ? repository
      : repository && typeof repository === 'object'
        ? /** @type {Record<string, unknown>} */ (repository)['url']
        : undefined
  if (typeof url !== 'string') return undefined
  const m =
    /^(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      url,
    ) ??
    /^(?:github:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i.exec(url) ??
    /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i.exec(url)
  return m ? `${m[1]}/${m[2]}` : undefined
}

/**
 * The lines a README needs, as markdown, for the hints.
 * @param {string} name
 * @param {string | undefined} slug
 */
export function badgeHint(name, slug) {
  const repo = slug ?? `${ORG}/<repo>`
  return (
    `[![npm](https://img.shields.io/npm/v/${name}.svg)](https://www.npmjs.com/package/${name}) ` +
    `[![CI](https://github.com/${repo}/actions/workflows/ci.yml/badge.svg)](https://github.com/${repo}/actions/workflows/ci.yml)`
  )
}

/**
 * Does the README tell users how to install the package?
 * @param {string} readme
 * @param {string} name
 */
export function hasInstallLine(readme, name) {
  const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const create = /^create-(.+)$/.exec(name)?.[1]
  const forms = [
    `npm (?:install|i|add)\\b[^\\n]*\\s${esc(name)}(?:@\\S*)?(?:\\s|$|\`)`,
    `npx\\s+(?:--yes\\s+)?${esc(name)}(?:@\\S*)?\\b`,
    ...(create ? [`npm (?:create|init)\\s+${esc(create)}(?:@\\S*)?\\b`] : []),
  ]
  return forms.some((f) => new RegExp(f, 'm').test(readme))
}

/**
 * @typedef {{
 *   pkg: Record<string, unknown>,
 *   files: { readme: string | undefined, license: boolean, security: boolean },
 *   githubRepository: string | undefined,
 * }} MetadataInput `readme`: README.md text, or undefined when missing
 */

/**
 * Check package metadata. Pure. Exported for tests.
 * @param {MetadataInput} input
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function checkMetadata({ pkg, files, githubRepository }) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const warnings = []
  const name = String(pkg['name'] ?? '')
  const str = (/** @type {unknown} */ v) => typeof v === 'string' && v.trim() !== ''

  if (!str(pkg['description']))
    problems.push('package.json "description" is missing (it is the npm search summary)')
  const keywords = pkg['keywords']
  if (!Array.isArray(keywords) || keywords.length === 0 || !keywords.every(str)) {
    problems.push('package.json "keywords" must be a non-empty list of words (npm search)')
  } else if (!keywords.includes('strutvane')) {
    warnings.push('package.json "keywords" should include "strutvane"')
  }
  if (pkg['license'] !== 'MIT') {
    problems.push(
      `package.json "license" is ${JSON.stringify(pkg['license'])}; every Strutvane package is "MIT"`,
    )
  }

  const slug = githubSlug(pkg['repository'])
  if (!slug) {
    problems.push(
      `package.json "repository" must be { "type": "git", "url": "git+https://github.com/${ORG}/<repo>.git" }`,
    )
  } else {
    if (slug.split('/')[0]?.toLowerCase() !== ORG) {
      problems.push(
        `package.json "repository" points at ${slug}; Strutvane repos live in the ${ORG} org`,
      )
    }
    if (githubRepository && slug.toLowerCase() !== githubRepository.toLowerCase()) {
      problems.push(
        `package.json "repository" is ${slug} but this build runs in ${githubRepository}; npm provenance would name the wrong source. Fix "repository.url".`,
      )
    }
  }
  if (!str(pkg['homepage']))
    problems.push('package.json "homepage" is missing (e.g. the repo README)')
  const bugs = pkg['bugs']
  const bugsUrl =
    typeof bugs === 'string'
      ? bugs
      : bugs && typeof bugs === 'object'
        ? /** @type {Record<string, unknown>} */ (bugs)['url']
        : undefined
  if (!str(bugsUrl)) problems.push('package.json "bugs.url" is missing (the issues page)')

  const pc = pkg['publishConfig']
  const publish = pc && typeof pc === 'object' ? /** @type {Record<string, unknown>} */ (pc) : {}
  if (publish['access'] !== 'public' || publish['provenance'] !== true) {
    problems.push(
      'package.json "publishConfig" must be { "access": "public", "provenance": true } (ADR-0018)',
    )
  }

  if (files.readme === undefined) problems.push('README.md is missing')
  if (!files.license) problems.push('LICENSE is missing')
  if (!files.security) {
    warnings.push(
      'SECURITY.md is missing: say how to report a vulnerability privately (copy it from strutvane-framework)',
    )
  }
  if (files.readme !== undefined) {
    if (!hasInstallLine(files.readme, name)) {
      warnings.push(`README.md has no install line (e.g. \`npm install ${name}\`)`)
    }
    const npmBadge = /img\.shields\.io\/npm\/v\/|badge\.fury\.io\/js\//.test(files.readme)
    const ciBadge = /actions\/workflows\/[\w.-]+\.ya?ml\/badge\.svg/.test(files.readme)
    if (!npmBadge || !ciBadge) {
      warnings.push(
        `README.md lacks ${[!npmBadge && 'an npm version badge', !ciBadge && 'a CI badge'].filter(Boolean).join(' and ')}: ${badgeHint(name, slug)}`,
      )
    }
  }
  return { problems, warnings }
}

function main() {
  const root = process.cwd()
  const pkg = readJsonObject(join(root, 'package.json'))
  if (pkg['private']) {
    process.stdout.write(`${String(pkg['name'])} is private, nothing is published; skipped.\n`)
    return
  }
  const readmePath = join(root, 'README.md')
  const { problems, warnings } = checkMetadata({
    pkg,
    files: {
      readme: existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : undefined,
      license: existsSync(join(root, 'LICENSE')) || existsSync(join(root, 'LICENSE.md')),
      security: existsSync(join(root, 'SECURITY.md')),
    },
    githubRepository:
      process.env['GITHUB_ACTIONS'] === 'true' ? process.env['GITHUB_REPOSITORY'] : undefined,
  })
  for (const w of warnings) warn(w)
  report(
    'Package metadata (tooling README "Release hygiene")',
    problems,
    `Package metadata OK: ${String(pkg['name'])}${warnings.length ? ` (${warnings.length} warning(s))` : ''}.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(
      `check-metadata failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}
