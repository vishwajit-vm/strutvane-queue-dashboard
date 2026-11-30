#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/pack-release.mjs). Do not edit in
// package repos.
//
// Last step of the release workflow's `build` job: packs the gated build into the release
// artifact. Build and stage are separate jobs so that installing dependencies, running the build
// and running tests all happen in a job that has NO OIDC token; the `stage` job (the only one that
// can mint a token) then stages exactly this tarball without installing or running anything
// (publish-if-new.mjs).
//
// `node .github/scripts/pack-release.mjs --out <empty folder>`:
//   1. `npm pack --ignore-scripts` into the folder (the build already ran in `npm run ci`; no
//      lifecycle script may change the tarball after the gate);
//   2. checks the folder now holds exactly the file `npm pack` names for this name and version;
//   3. writes `<file>.tgz.sha512` (the npm integrity form, `sha512-<base64>`) next to it, after
//      checking it against the integrity npm itself reports;
//   4. writes `tarball=` and `integrity=` to $GITHUB_OUTPUT, so the integrity reaches the stage
//      job as a job output, separately from the artifact, and the two are compared there.
// A private root packs nothing and writes an empty `tarball=`, which skips the upload and staging.
// Failure scenarios: a non-empty output folder (a stale tarball could be staged), `npm pack`
// failing or naming another file, and npm reporting a different integrity; each stops the job.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checksumFileName,
  declaresWorkspaces,
  integrityOf,
  packFileName,
  releaseTarget,
} from './publish-if-new.mjs'
import { readJsonObject } from './release-lib.mjs'

/**
 * The problem with what `npm pack` left in the output folder, or undefined. Pure. Exported for
 * tests.
 * @param {{ target: { name: string, version: string }, files: readonly string[] }} input
 * @returns {string | undefined}
 */
export function packedProblem({ target, files }) {
  const want = packFileName(target)
  if (files.length === 1 && files[0] === want) return undefined
  return `npm pack should leave exactly "${want}" in the output folder, found: ${files.join(', ') || 'nothing'}`
}

/**
 * The integrity `npm pack --json` reports for the tarball, if it reports one. Pure. Exported for
 * tests. Unparsable output yields undefined: the sha512 is computed from the file either way, and
 * this is only a cross-check.
 * @param {string} stdout
 * @returns {string | undefined}
 */
export function reportedIntegrity(stdout) {
  try {
    const data = JSON.parse(stdout)
    const first = Array.isArray(data) ? data[0] : undefined
    const value = first && typeof first === 'object' ? first.integrity : undefined
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The lines this step appends to $GITHUB_OUTPUT. Pure. Exported for tests.
 * @param {{ tarball: string, integrity: string }} out
 */
export function outputLines({ tarball, integrity }) {
  return `tarball=${tarball}\nintegrity=${integrity}\n`
}

/** @param {string} text */
function writeOutput(text) {
  const file = process.env['GITHUB_OUTPUT']
  if (file) appendFileSync(file, text)
}

/** @param {string} flag */
function argValue(flag) {
  const at = process.argv.indexOf(flag)
  return at === -1 ? undefined : process.argv[at + 1]
}

function main() {
  const cwd = process.cwd()
  const out = argValue('--out')
  if (!out) throw new Error('pass --out <folder>: an empty folder to pack the release tarball into')
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new Error(`${out} is not empty; pack into an empty folder so no stale tarball is staged`)
  }
  const root = readJsonObject(join(cwd, 'package.json'))
  const target = releaseTarget(root, { hasWorkspaces: declaresWorkspaces(cwd, root) })
  if (!target) {
    process.stdout.write(`${String(root['name'])} is private, nothing to pack.\n`)
    writeOutput(outputLines({ tarball: '', integrity: '' }))
    return
  }
  mkdirSync(out, { recursive: true })
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const r = spawnSync(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', out], {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  process.stderr.write(r.stderr ?? '')
  if (r.status !== 0) throw new Error(`npm pack exited with code ${r.status ?? 'unknown'}`)
  const problem = packedProblem({ target, files: readdirSync(out).sort() })
  if (problem) throw new Error(problem)
  const tarball = packFileName(target)
  const integrity = integrityOf(readFileSync(join(out, tarball)))
  const reported = reportedIntegrity(r.stdout ?? '')
  if (reported !== undefined && reported !== integrity) {
    throw new Error(`npm pack reported ${reported}, but ${tarball} hashes to ${integrity}`)
  }
  writeFileSync(join(out, checksumFileName(tarball)), `${integrity}\n`)
  writeOutput(outputLines({ tarball, integrity }))
  process.stdout.write(`packed ${target.name}@${target.version}: ${tarball} ${integrity}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`pack failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
