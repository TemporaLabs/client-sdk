import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

const root = path.resolve(__dirname, '..', '..')
const gate = path.join(root, '.github', 'scripts', 'ready-gate.mjs')
const workflow = (name: string) => readFileSync(path.join(root, '.github', 'workflows', name), 'utf8')
const heavy: Record<string, string[]> = JSON.parse(
  spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(gate)}); console.log(JSON.stringify(m.HEAVY))`], { encoding: 'utf8' }).stdout,
)

// A job's block in a workflow file: from `  <name>:` to the next job.
const job = (text: string, name: string): string => {
  const start = text.indexOf(`\n  ${name}:\n`)
  expect(start).toBeGreaterThan(-1)
  const next = text.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/)
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next)
}
const jobIds = (text: string): string[] => [...text.slice(text.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z][\w-]*):\n/g)].map((m) => m[1] ?? '')
const matrix = (block: string, key: string): string[] => {
  const m = block.match(new RegExp(`\\n {8}${key}: \\[([^\\]]*)\\]`))
  expect(m).not.toBeNull()
  return (m?.[1] ?? '').split(',').map((v) => v.trim().replace(/^'|'$/g, ''))
}
const DRAFT_SKIP = "\n    if: github.event_name != 'pull_request' || github.event.pull_request.draft == false\n"
const TYPES = '\n    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]\n'

describe('the heavy workflows', () => {
  it('the gate expects exactly the jobs, and matrix entries, the heavy workflows run', () => {
    const python = workflow('ci-python.yml')
    const ts = workflow('ci-typescript.yml')
    expect(jobIds(python)).toEqual(['python'])
    expect(jobIds(ts)).toEqual(['typescript', 'runtimes'])
    expect(heavy).toEqual({
      '.github/workflows/ci-python.yml': matrix(job(python, 'python'), 'python-version').map((v) => `python (${v})`),
      '.github/workflows/ci-typescript.yml': ['typescript', ...matrix(job(ts, 'runtimes'), 'node-version').map((v) => `runtimes (${v})`)],
    })
  })

  it.each(['ci-python.yml', 'ci-typescript.yml'])('%s skips every job on a draft, at job level, and reruns when it is ready', (name) => {
    const text = workflow(name)
    for (const id of jobIds(text)) expect(job(text, id)).toContain(DRAFT_SKIP)
    expect(text.slice(0, text.indexOf('\njobs:\n'))).not.toMatch(/\n\s*if:|pull_request\.draft/)
    expect(text).toContain(TYPES)
  })

  it.each(['ci-python.yml', 'ci-typescript.yml'])('%s cancels a superseded pull request run, never a push run', (name) => {
    expect(workflow(name)).toMatch(
      /\nconcurrency:\n {2}group: [\w-]+-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/,
    )
  })

  it.each(['ci-repo.yml', 'dco.yml'])('the quick checks in %s still run on a draft', (name) => {
    expect(workflow(name)).not.toMatch(/draft/)
  })
})

describe('the ready-gate workflow', () => {
  const text = workflow('ready-gate.yml')
  it('runs on the same pull requests and events as the heavy workflows', () => {
    const on = (t: string) => t.slice(t.indexOf('\n  pull_request:\n'), t.indexOf('\n', t.indexOf(TYPES.trim()) + 1))
    expect(on(text)).toBe(on(workflow('ci-python.yml')))
    expect(text).not.toMatch(/\n {2}(push|workflow_dispatch):/)
  })
  it('reads the script from the base commit, falling back to the pull request only when the base has none', () => {
    const steps = job(text, 'ready-gate').split(/\n(?= {6}- )/).slice(1)
    expect(steps[0]).toMatch(/\n {10}ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n/)
    expect(steps[1]).toMatch(/\n {8}if: hashFiles\('base\/\.github\/scripts\/ready-gate\.mjs'\) == ''\n/)
    for (const s of steps.slice(0, 2)) {
      expect(s).toMatch(/\n {10}path: base\n/)
      expect(s).toMatch(/\n {10}persist-credentials: false\n/)
      expect(s).toMatch(/\n {10}sparse-checkout: \.github\/scripts\/ready-gate\.mjs\n/)
    }
    expect(steps[steps.length - 1]).toMatch(/\n {10}node base\/\.github\/scripts\/ready-gate\.mjs\n/)
    expect(text).toMatch(/\npermissions:\n {2}actions: read\n {2}contents: read\n {2}pull-requests: read\n\n/)
  })
})

// A local stand-in for the REST API: `runs` is read on every request, so a test can change it while the gate waits.
type Job = { name: string; status: string; conclusion: string | null }
type Run = { id: number; path: string; created_at: string; status: string; conclusion: string | null; jobs: Job[] }
const T0 = Date.parse('2026-12-03T10:00:00Z')
const at = (offsetS: number) => new Date(T0 + offsetS * 1000).toISOString()
const ok = (name: string): Job => ({ name, status: 'completed', conclusion: 'success' })
const all = (offsetS: number, f: (n: string) => Job = ok): Run[] =>
  Object.entries(heavy).map(([wf, names], i) => ({ id: 100_000 + offsetS * 10 + i, path: wf, created_at: at(offsetS), status: 'completed', conclusion: 'success', jobs: names.map(f) }))

let server: Server
let base: string
let state: { runs: Run[]; calls: number; fail?: boolean; live?: unknown }
beforeAll(async () => {
  server = createServer((req, res) => {
    state.calls++
    const url = new URL(req.url!, 'http://x')
    const send = (body: unknown, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (state.fail) return send({}, 502)
    if (url.pathname === '/repos/o/r/pulls/7') return send({ draft: state.live })
    if (url.pathname === '/repos/o/r/actions/runs/1') return send({ id: 1, created_at: at(0) })
    if (url.pathname === '/repos/o/r/actions/runs') {
      expect(url.searchParams.get('head_sha')).toBe('abc')
      expect(url.searchParams.get('event')).toBe('pull_request')
      return send({ workflow_runs: state.runs.map(({ jobs: _, ...r }) => r) })
    }
    const m = url.pathname.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/)
    if (m) return send({ jobs: state.runs.find((r) => r.id === Number(m[1]))!.jobs })
    send({}, 404)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const runGate = (draft: boolean, during?: () => void): Promise<{ code: number | null; out: string }> => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gate-'))
  const event = path.join(dir, 'event.json')
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7, draft, head: { sha: 'abc' } } }))
  const child = spawn(process.execPath, [gate], {
    env: { PATH: process.env.PATH, GITHUB_API_URL: base, GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_TOKEN: 't', READY_GATE_POLL_MS: '20', READY_GATE_DEADLINE_MS: '400' },
  })
  let out = ''
  child.stdout.on('data', (d) => {
    out += d
    if (during && out.includes('wait:')) during()
  })
  return new Promise((resolve) => child.on('close', (code) => (rmSync(dir, { recursive: true, force: true }), resolve({ code, out }))))
}

describe('the ready gate', () => {
  beforeEach(() => (state = { runs: [], calls: 0 }))

  it('passes a draft at once, reading only the pull request', async () => {
    state.live = true
    const r = await runGate(true)
    expect(r.code).toBe(0)
    expect(state.calls).toBe(1)
  })

  // A push just before "ready for review" can leave a run whose event still says draft as the last one at the head.
  it.each([
    ['is ready', { live: false }],
    ['does not say', { live: undefined }],
    ['cannot be read', { live: true, fail: true }],
  ])('fails a run whose event says draft when the pull request %s', async (_, live) => {
    Object.assign(state, live)
    const r = await runGate(true)
    expect(r.out).toContain('fail:')
    expect(r.code).toBe(1)
  })

  it('passes a ready pull request when every heavy job passed at its head', async () => {
    state.runs = all(5)
    const r = await runGate(false)
    expect(r.out).toContain('pass: every heavy job')
    expect(r.code).toBe(0)
  })

  it('fails when one heavy job failed', async () => {
    state.runs = all(5, (n) => (n === 'runtimes (22)' ? { ...ok(n), conclusion: 'failure' } : ok(n)))
    const r = await runGate(false)
    expect(r.out).toContain('fail: runtimes (22): failure')
    expect(r.code).toBe(1)
  })

  it('waits for jobs still running, then passes when they pass', async () => {
    state.runs = all(5, (n) => ({ name: n, status: 'in_progress', conclusion: null }))
    const r = await runGate(false, () => (state.runs = all(5)))
    expect(r.out).toMatch(/wait: [^\n]*in_progress/)
    expect(r.code).toBe(0)
  })

  it.each(['skipped', 'cancelled'])('never counts a %s job as a pass, and fails at the deadline', async (c) => {
    state.runs = all(5, (n) => ({ ...ok(n), conclusion: c }))
    const r = await runGate(false)
    expect(r.out).toContain('did not finish in time')
    expect(r.code).toBe(1)
  })

  it('fails at the deadline when a matrix entry never ran', async () => {
    state.runs = all(5).map((run) => ({ ...run, jobs: run.jobs.filter((j) => j.name !== 'python (3.14)') }))
    const r = await runGate(false)
    expect(r.out).toContain('python (3.14): not started')
    expect(r.code).toBe(1)
  })

  it('ignores a run from before the ready event, even a green one', async () => {
    state.runs = all(-600)
    const r = await runGate(false)
    expect(r.out).toContain('did not finish in time')
    expect(r.code).toBe(1)
  })

  it.each(['cancelled', 'skipped'])('two runs in one second: the %s one gives way to the one that ran', async (c) => {
    // The dead runs hold the higher ids, so only the preference for the run that ran can pass this.
    const dead = all(5, (n) => ({ ...ok(n), conclusion: c })).map((r) => ({ ...r, id: r.id + 1000, conclusion: c }))
    const ran = all(5)
    for (const runs of [[...dead, ...ran], [...ran, ...dead]]) {
      state.runs = runs
      const r = await runGate(false)
      expect(r.out).toContain('pass: every heavy job')
      expect(r.code).toBe(0)
    }
  })

  it('never passes when every run tied in one second is cancelled or skipped', async () => {
    const tied = (c: string, shift: number) => all(5, (n) => ({ ...ok(n), conclusion: c })).map((r) => ({ ...r, id: r.id + shift, conclusion: c }))
    state.runs = [...all(4), ...tied('cancelled', 0), ...tied('skipped', 1000)]
    const r = await runGate(false)
    expect(r.out).toContain('did not finish in time')
    expect(r.code).toBe(1)
  })

  it('reads the newest run of each workflow: a draft run skipped earlier at the same head does not count against it', async () => {
    state.runs = [...all(-30, (n) => ({ ...ok(n), conclusion: 'skipped' })), ...all(5)]
    const r = await runGate(false)
    expect(r.code).toBe(0)
  })

  it('fails when the API cannot be read', async () => {
    state.fail = true
    const r = await runGate(false)
    expect(r.out).toMatch(/fail: GET .*: 502/)
    expect(r.code).toBe(1)
  })
})
