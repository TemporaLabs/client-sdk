// A read-only check of the built client against an API, the production one unless `--origin` names another, with
// no key that controls anything. Run by hand, never by CI on a push, from typescript/ after `npm run build`:
// `node --experimental-strip-types --no-warnings scripts/live-check.ts [--origin https://<host>]`.
// It has no npm script: npm keeps an option it takes for its own, and the run would go to production.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { createClient } from '../src/index'
import type { createMcpClient } from '../src/mcp'

export const ORIGIN = 'https://api.temporalabs.com'
// A bare https origin with a host name: no user, path, query or fragment, and no punycode (`xn--`) label. Which of
// those a URL library accepts differs between runtimes and versions, so none is.
const BARE_ORIGIN = /^https:\/\/(?:(?!xn--)[a-z0-9-]+\.)*(?!xn--)[a-z][a-z0-9-]*(?::[1-9][0-9]{0,4})?$/
const USAGE = 'usage: live-check [--origin https://<host>[:<port>]]'
const MCP_READS = ['products_list', 'chains_list']
const WRONG_KEY = 'not-a-real-key'
const NO_SUCH_INTERACTION = '00000000-0000-4000-8000-000000000000'

export type Check = { name: string; passed: boolean; detail: string }
type Library = { createClient: typeof createClient; createMcpClient: typeof createMcpClient }
type Answer<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: { code: string } }

// The origin the arguments name: production with no argument, and otherwise exactly `--origin <bare origin>`.
// Anything else throws, so a mistyped argument never becomes a production run.
export function originFrom(args: string[]): string {
  if (args.length === 0) return ORIGIN
  const [flag, value] = args
  const bare = (v: string) => BARE_ORIGIN.test(v) && URL.canParse(v) && new URL(v).origin === v
  if (args.length !== 2 || flag !== '--origin' || value === undefined || !bare(value)) throw new Error(USAGE)
  return value
}

// Sends only the check's own reads: a GET on the checked origin, or an MCP call of a public read tool there.
export function readsOnly(send: typeof fetch, origin: string = ORIGIN): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    if (new URL(request.url).origin === origin) {
      if (request.method === 'GET') return send(input, init)
      if (request.method === 'POST' && request.url === `${origin}/mcp`) {
        const call = (await request.json()) as { method?: string; params?: { name?: string } }
        if (call.method === 'tools/call' && MCP_READS.includes(call.params?.name ?? '')) return send(input, init)
      }
    }
    throw new Error(`the live check does not send ${request.method} ${request.url}`)
  }
}

function read<T>(name: string, r: Answer<T>, holds: (body: T) => boolean): Check {
  if (!r.ok) return { name, passed: false, detail: `status ${r.status}, ${r.error.code}` }
  const passed = holds(r.body)
  return { name, passed, detail: passed ? `status ${r.status}` : `status ${r.status}, nothing listed` }
}

// The two refusals, each with the status the API sends it under.
const NOT_PERMITTED = { status: 403, code: 'not_permitted' }
const UNAUTHENTICATED = { status: 401, code: 'unauthenticated' }

function refused(name: string, r: Answer<unknown>, expected: { status: number; code: string }): Check {
  const wanted = `expected ${expected.status} ${expected.code}`
  if (r.ok) return { name, passed: false, detail: `status ${r.status}, admitted; ${wanted}` }
  const passed = r.status === expected.status && r.error.code === expected.code
  return { name, passed, detail: `status ${r.status}, ${r.error.code}; ${wanted}` }
}

export async function liveCheck(library: Library, send: typeof fetch = fetch, origin: string = ORIGIN): Promise<Check[]> {
  const options = { fetch: readsOnly(send, origin) }
  const api = library.createClient({ baseUrl: origin, ...options })
  const wrong = library.createClient({ baseUrl: origin, clientKey: WRONG_KEY, ...options })
  const mcp = library.createMcpClient({ url: `${origin}/mcp`, ...options })

  const chains = read('chains', await api.chains.list({}), (b) => b.chains.length > 0)
  const listed = await api.products.list({})
  const products = read('products', listed, (b) => b.products.length > 0)
  const id = listed.ok ? listed.body.products[0]?.id : undefined
  const product = id === undefined
    ? { name: 'product', passed: false, detail: 'no product to read' }
    : read('product', await api.products.get({ path: { id } }), (b) => b.id === id)
  return [
    chains,
    products,
    product,
    refused('agent_skills, no key', await api.agent.skills.list({}), NOT_PERMITTED),
    refused('agent_interaction_status, no key', await api.agent.interactions.get({ path: { interactionId: NO_SUCH_INTERACTION } }), NOT_PERMITTED),
    refused('agent_skills, wrong key', await wrong.agent.skills.list({}), UNAUTHENTICATED),
    read('mcp products', await mcp.products.list({}), (b) => b.products.length > 0),
    read('mcp chains', await mcp.chains.list({}), (b) => b.chains.length > 0),
  ]
}

export type Run = { origin: string; client: string; api: string; commit: string; at: Date }

// The line that says what a run proves: where it went, with which build, and when.
export function summary(checks: Check[], run: Run): string {
  const passed = checks.filter((c) => c.passed).length
  const at = run.at.toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `${passed}/${checks.length} passed against ${run.origin}; client ${run.client} (spec ${run.api}), commit ${run.commit}, ${at}`
}

type Built = Library & { API_VERSION: string }
type World = { load: () => Promise<Built>; print: (line: string) => void; send?: typeof fetch }

// Runs the check for the arguments given and returns the exit code: 0 all passed, 1 a check failed, 2 the
// arguments were refused, before anything was loaded or sent.
export async function command(args: string[], world: World): Promise<number> {
  let origin: string
  try {
    origin = originFrom(args)
  } catch (e) {
    world.print((e as Error).message)
    return 2
  }
  const at = new Date()
  const library = await world.load()
  const checks = await liveCheck(library, world.send, origin)
  for (const c of checks) world.print(`${c.passed ? 'PASS' : 'FAIL'}  ${c.name}  ${c.detail}`)
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  world.print(summary(checks, { origin, client: version, api: library.API_VERSION, commit: commit(), at }))
  return checks.every((c) => c.passed) ? 0 : 1
}

// This checkout's commit, marked when it has uncommitted changes.
function commit(): string {
  try {
    const cwd = fileURLToPath(new URL('.', import.meta.url))
    return execFileSync('git', ['describe', '--always', '--dirty', '--abbrev=40', '--exclude=*'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return 'unknown'
  }
}

// True when node was started on this file, by whatever path, a linked one included.
export function startedDirectly(script: string | undefined, url: string): boolean {
  if (script === undefined) return false
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}

if (startedDirectly(process.argv[1], import.meta.url)) {
  // The built package, as it ships.
  const built = (file: string) => import(new URL(`../build/${file}`, import.meta.url).href)
  const load = async () => ({ ...(await built('index.js')), ...(await built('mcp.js')) }) as Built
  void command(process.argv.slice(2), { load, print: (line) => console.log(line) }).then((code) => {
    process.exitCode = code
  })
}
