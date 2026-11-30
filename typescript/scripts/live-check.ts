// A read-only check of the built client against the production API, with no key that controls anything.
// Run by hand, never by CI on a push: `npm run build && npm run check:live`.
import { pathToFileURL } from 'node:url'

import type { createClient } from '../src/index'
import type { createMcpClient } from '../src/mcp'

export const ORIGIN = 'https://api.temporalabs.com'
const MCP_URL = `${ORIGIN}/mcp`
const MCP_READS = ['products', 'chains']
const WRONG_KEY = 'not-a-real-key'
const NO_SUCH_RUN = '00000000-0000-4000-8000-000000000000'

export type Check = { name: string; passed: boolean; detail: string }
type Library = { createClient: typeof createClient; createMcpClient: typeof createMcpClient }
type Answer<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: { code: string } }

// Sends only the check's own reads: a GET on the production origin, or an MCP call of a public read tool.
export function readsOnly(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    if (new URL(request.url).origin === ORIGIN) {
      if (request.method === 'GET') return send(input, init)
      if (request.method === 'POST' && request.url === MCP_URL) {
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

function refused(name: string, r: Answer<unknown>, code: string): Check {
  if (r.ok) return { name, passed: false, detail: `status ${r.status}, admitted; expected ${code}` }
  return { name, passed: r.error.code === code, detail: `status ${r.status}, ${r.error.code}; expected ${code}` }
}

export async function liveCheck(library: Library, send: typeof fetch = fetch): Promise<Check[]> {
  const options = { fetch: readsOnly(send) }
  const api = library.createClient({ baseUrl: ORIGIN, ...options })
  const wrong = library.createClient({ baseUrl: ORIGIN, clientKey: WRONG_KEY, ...options })
  const mcp = library.createMcpClient({ url: MCP_URL, ...options })

  const chains = read('chains', await api.chains({}), (b) => b.chains.length > 0)
  const listed = await api.products({})
  const products = read('products', listed, (b) => b.products.length > 0)
  const id = listed.ok ? listed.body.products[0]?.id : undefined
  const product = id === undefined
    ? { name: 'product', passed: false, detail: 'no product to read' }
    : read('product', await api.product({ path: { id } }), (b) => b.id === id)
  return [
    chains,
    products,
    product,
    refused('agent_skills, no key', await api.agent_skills({}), 'not_permitted'),
    refused('agent_run_status, no key', await api.agent_run_status({ path: { runId: NO_SUCH_RUN } }), 'not_permitted'),
    refused('agent_skills, wrong key', await wrong.agent_skills({}), 'unauthenticated'),
    read('mcp products', await mcp.products({}), (b) => b.products.length > 0),
    read('mcp chains', await mcp.chains({}), (b) => b.chains.length > 0),
  ]
}

async function main(): Promise<void> {
  // The built package, as it ships.
  const built = (file: string) => import(new URL(`../build/${file}`, import.meta.url).href)
  const library = { ...(await built('index.js')), ...(await built('mcp.js')) } as Library
  const checks = await liveCheck(library)
  for (const c of checks) console.log(`${c.passed ? 'PASS' : 'FAIL'}  ${c.name}  ${c.detail}`)
  const passed = checks.filter((c) => c.passed).length
  console.log(`${passed}/${checks.length} passed against ${ORIGIN}`)
  process.exitCode = passed === checks.length ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
