#!/usr/bin/env node
// @ts-check
// Managed by strutvane-tooling (canonical/.github/scripts/check-release-environment.mjs). Do not
// edit in package repos.
//
// First step of the release workflow's `stage` job. The job runs in the GitHub environment
// `npm-release`, and that environment must only be usable from `main`. GitHub creates a missing
// environment silently, WITHOUT any protection, the first time a workflow names it; this check
// turns that silent state into a failure with the setup steps, so staging fails closed until a
// maintainer has configured the environment:
//   - it exists;
//   - its deployment branch policy is "selected branches" (custom), and the only branch rule is
//     `main` (protected-branches-only is not accepted: it would also admit any other branch that
//     gets protected later).
// Reads the public REST API with the job's GITHUB_TOKEN (read-only); `GITHUB_API_URL` and
// `GITHUB_REPOSITORY` come from Actions. Any API failure fails the check.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { report } from './release-lib.mjs'

export const ENVIRONMENT = 'npm-release'

export const SETUP = [
  `GitHub → this repo → Settings → Environments → New environment "${ENVIRONMENT}"`,
  'Deployment branches and tags → "Selected branches and tags" → add the rule: main (nothing else)',
  `npmjs.com → the package → Settings → Trusted publishing → edit the GitHub Actions publisher → Environment: ${ENVIRONMENT}`,
]

/**
 * Judge the environment from the two API answers. Pure. Exported for tests.
 * @param {{ status: number, json: unknown }} env GET /repos/{repo}/environments/{name}
 * @param {{ status: number, json: unknown } | undefined} policies GET …/deployment-branch-policies
 * @returns {string[]}
 */
export function judgeEnvironment(env, policies) {
  const fix = `Set it up once:\n${SETUP.map((s, i) => `      ${i + 1}. ${s}`).join('\n')}`
  if (env.status === 404) return [`the "${ENVIRONMENT}" environment does not exist. ${fix}`]
  if (env.status !== 200)
    return [`reading the "${ENVIRONMENT}" environment failed (HTTP ${env.status})`]
  const rec = /** @type {Record<string, unknown>} */ (env.json ?? {})
  const policy = /** @type {Record<string, unknown> | null | undefined} */ (
    rec['deployment_branch_policy']
  )
  if (!policy) {
    return [
      `the "${ENVIRONMENT}" environment can be used from ANY branch (no deployment branch policy). ${fix}`,
    ]
  }
  if (policy['custom_branch_policies'] !== true || policy['protected_branches'] === true) {
    return [
      `the "${ENVIRONMENT}" environment must use "Selected branches and tags" with only main. ${fix}`,
    ]
  }
  if (policies?.status !== 200) {
    return [`reading the "${ENVIRONMENT}" branch rules failed (HTTP ${policies?.status ?? 'none'})`]
  }
  const list =
    /** @type {{ branch_policies?: { name?: unknown, type?: unknown }[] }} */ policies.json
      ?.branch_policies
  const rules = (list ?? []).map((p) => `${String(p.type ?? 'branch')}:${String(p.name)}`)
  if (rules.length !== 1 || rules[0] !== 'branch:main') {
    return [
      `the "${ENVIRONMENT}" environment allows [${rules.join(', ') || 'nothing'}]; it must allow exactly the branch main. ${fix}`,
    ]
  }
  return []
}

/**
 * GET a GitHub API path.
 * @param {string} path
 */
async function get(path) {
  const api = (process.env['GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, '')
  const token = process.env['GITHUB_TOKEN']
  const res = await fetch(`${api}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'strutvane-release',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}

async function main() {
  const repo = process.env['GITHUB_REPOSITORY']
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPOSITORY is not set')
  const base = `/repos/${repo}/environments/${ENVIRONMENT}`
  const env = await get(base)
  const policies = env.status === 200 ? await get(`${base}/deployment-branch-policies`) : undefined
  report(
    `Release environment "${ENVIRONMENT}" (staging stays off until it is set up)`,
    judgeEnvironment(env, policies),
    `Release environment OK: "${ENVIRONMENT}" is limited to main.`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `check-release-environment failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
