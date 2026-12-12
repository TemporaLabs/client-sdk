// The ready gate: one check that passes only when the full suite ran and passed at a pull request's head.
//
// A pull request opened as a draft runs only the quick checks (ci-repo.yml, dco.yml); the heavy jobs in ci-python.yml
// and ci-typescript.yml skip at job level until it is marked ready for review. GitHub counts a skipped check as
// passing, so the heavy jobs cannot be the required checks themselves. This gate is: on a pull request that is still a
// draft it passes at once; on a ready one it waits for every heavy job at the head and fails unless each one concluded
// `success`. A skipped or cancelled job is never a pass: it waits for the run the ready event starts, and the deadline
// fails it if that run never comes.
//
// Run by .github/workflows/ready-gate.yml from the base commit's copy, so a pull request cannot change its own gate.
// It reads the event GitHub wrote (GITHUB_EVENT_PATH) and the runs at the head through the REST API, with the job's
// read-only token. typescript/tests/readyGate.test.ts runs it against a local stand-in for the API, and pins HEAVY to
// the workflows' own jobs and matrices.

import { readFileSync } from 'node:fs'

// Workflow file -> the job names GitHub gives each heavy job at a ready head (a matrix job is named `job (value)`).
export const HEAVY = {
  '.github/workflows/ci-python.yml': ['python (3.13)', 'python (3.14)'],
  '.github/workflows/ci-typescript.yml': ['typescript', 'runtimes (22.12.0)', 'runtimes (22)', 'runtimes (24)'],
}

const POLL_MS = Number(process.env.READY_GATE_POLL_MS ?? 20_000)
const DEADLINE_MS = Number(process.env.READY_GATE_DEADLINE_MS ?? 40 * 60_000)
// A heavy run counts only if it was created no earlier than this before the gate's own run, so the skipped run an
// earlier draft event left at the same head is never read as this one.
const SLACK_MS = 90_000

// The newest of a workflow's runs. GitHub stamps `created_at` to the second, so two runs at one head can tie: among the
// tied, a cancelled or skipped run gives way to one that ran or will, then the higher run id is taken. When every tied run
// is cancelled or skipped the answer is one of them, so the gate waits and never passes.
export function newestRun(runs) {
  const at = Math.max(...runs.map((r) => Date.parse(r.created_at)))
  const tied = runs.filter((r) => Date.parse(r.created_at) === at)
  const ran = tied.filter((r) => r.conclusion !== 'skipped' && r.conclusion !== 'cancelled')
  return (ran.length ? ran : tied).sort((a, b) => b.id - a.id)[0]
}

// One look at the runs: ['pass' | 'fail' | 'wait', why]. `runs` maps a workflow file to its newest run at the head
// created since the gate started ({ status, conclusion, jobs: [{ name, status, conclusion }] }), or to nothing.
export function verdict(runs) {
  const waiting = []
  const failed = []
  for (const [workflow, names] of Object.entries(HEAVY)) {
    const run = runs[workflow]
    if (!run) {
      waiting.push(`${workflow}: not started`)
      continue
    }
    for (const name of names) {
      const job = run.jobs.find((j) => j.name === name)
      if (!job) waiting.push(`${name}: not started`)
      else if (job.status !== 'completed') waiting.push(`${name}: ${job.status}`)
      else if (job.conclusion === 'skipped' || job.conclusion === 'cancelled') waiting.push(`${name}: ${job.conclusion}, waiting for the ready run`)
      else if (job.conclusion !== 'success') failed.push(`${name}: ${job.conclusion}`)
    }
  }
  if (failed.length) return ['fail', failed.join('; ')]
  if (waiting.length) return ['wait', waiting.join('; ')]
  return ['pass', 'every heavy job ran at this head and passed']
}

async function api(path) {
  const base = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  const res = await fetch(`${base}/${path}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28' },
  })
  if (!res.ok) throw new Error(`GET ${path}: ${res.status}`)
  return res.json()
}

async function look(repo, sha, since) {
  const { workflow_runs: all } = await api(`repos/${repo}/actions/runs?head_sha=${sha}&event=pull_request&per_page=100`)
  const runs = {}
  for (const workflow of Object.keys(HEAVY)) {
    const newest = newestRun(all.filter((r) => r.path === workflow && Date.parse(r.created_at) >= since))
    if (!newest) continue
    const { jobs } = await api(`repos/${repo}/actions/runs/${newest.id}/jobs?per_page=100`)
    runs[workflow] = { status: newest.status, conclusion: newest.conclusion, jobs }
  }
  return runs
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const pr = event.pull_request
  if (!pr) throw new Error('not a pull_request event')
  const repo = process.env.GITHUB_REPOSITORY
  if (pr.draft) {
    // The event says what the pull request was when it was written. A push just before "ready for review" can leave
    // this run as the last one at the head, so a draft passes only if the pull request is still a draft now.
    const { draft } = await api(`repos/${repo}/pulls/${pr.number}`)
    if (draft !== true) {
      console.log('fail: this run started on a draft, and the pull request is not one now, so the full suite may not have run: convert it to draft and mark it ready again, or push')
      return 1
    }
    console.log('pass: a draft runs only the quick checks; mark it ready for review for the full suite')
    return 0
  }
  const me = await api(`repos/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`)
  const since = Date.parse(me.created_at) - SLACK_MS
  console.log(`waiting for: ${Object.values(HEAVY).flat().join(', ')}`)
  const end = Date.now() + DEADLINE_MS
  for (;;) {
    const [state, why] = verdict(await look(repo, pr.head.sha, since))
    console.log(`${state}: ${why}`)
    if (state !== 'wait') return state === 'pass' ? 0 : 1
    if (Date.now() > end) {
      console.log('fail: the heavy jobs did not finish in time')
      return 1
    }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.log(`fail: ${err.message}`)
      process.exit(1)
    },
  )
}
