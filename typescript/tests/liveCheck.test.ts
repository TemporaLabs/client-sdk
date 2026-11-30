import { readFileSync } from 'node:fs'
import * as path from 'node:path'

import { liveCheck, ORIGIN, readsOnly } from '../scripts/live-check'
import { createClient } from '../src/index'
import { createMcpClient } from '../src/mcp'

const repo = path.resolve(__dirname, '..', '..')
const read = (...p: string[]): string => readFileSync(path.join(repo, ...p), 'utf8')
const CHECKS = (JSON.parse(read('cases', 'live-check.json')) as { checks: string[] }).checks
const ANSWERS = JSON.parse(read('cases', 'answers.json')) as { operations: Record<string, { accept: unknown[] }> }
const [CHAINS, PRODUCTS, PRODUCT] = ['chains', 'products', 'product'].map((op) => ANSWERS.operations[op]!.accept[0])
const library = { createClient, createMcpClient }

type Reply = [status: number, body: unknown]
const refusal = (status: number, code: string): Reply => [status, { error: { code, message: 'x.', outcome: 'refused' } }]
// The production API as the check expects it. A test replaces one reply to break one check.
function api(replace: Record<string, Reply> = {}) {
  const seen: Request[] = []
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    seen.push(request.clone())
    const { pathname } = new URL(request.url)
    const keyed = request.headers.has('tempora-client-key')
    if (pathname === '/mcp') {
      const { params } = (await request.json()) as { params: { name: string } }
      const [status, value] = replace[`mcp ${params.name}`] ?? [200, params.name === 'products' ? PRODUCTS : CHAINS]
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }, { status })
    }
    const routes: Record<string, Reply> = {
      '/v1/chains': [200, CHAINS],
      '/v1/products': [200, PRODUCTS],
      '/v1/products/example-product': [200, PRODUCT],
      '/v1/agent/skills': keyed ? refusal(401, 'unauthenticated') : refusal(403, 'not_permitted'),
      '/v1/agent/runs/00000000-0000-4000-8000-000000000000': refusal(403, 'not_permitted'),
    }
    const key = keyed ? `${pathname} keyed` : pathname
    const [status, body] = replace[key] ?? routes[pathname] ?? refusal(404, 'not_found')
    return Response.json(body, { status })
  }
  return { send, seen }
}
const failed = async (replace: Record<string, Reply>) => (await liveCheck(library, api(replace).send)).filter((c) => !c.passed).map((c) => c.name)

describe('the live check', () => {
  it('passes every check, in the shared order, against an API that answers as expected', async () => {
    const checks = await liveCheck(library, api().send)
    expect(checks.map((c) => c.name)).toEqual(CHECKS)
    expect(checks.filter((c) => !c.passed)).toEqual([])
  })

  it('reads the production origin only, writes nothing over HTTP and sends no credential', async () => {
    const { send, seen } = api()
    await liveCheck(library, send)
    expect(seen).toHaveLength(CHECKS.length)
    for (const request of seen) {
      const url = new URL(request.url)
      expect(url.origin).toBe('https://api.temporalabs.com')
      expect(request.method).toBe(url.pathname === '/mcp' ? 'POST' : 'GET')
      expect(request.headers.has('authorization')).toBe(false)
      expect([null, 'not-a-real-key']).toContain(request.headers.get('tempora-client-key'))
    }
  })

  it('gives every client it makes only the guarded sender', async () => {
    const given: Array<typeof fetch> = []
    const { send, seen } = api()
    await liveCheck({
      createClient: (o) => (given.push(o.fetch!), createClient(o)),
      createMcpClient: (o) => (given.push(o.fetch!), createMcpClient(o)),
    }, send)
    expect(given).toHaveLength(3)
    for (const guarded of given) await expect(guarded(`${ORIGIN}/v1/agent/runs`, { method: 'POST', body: '{}' })).rejects.toThrow('the live check does not send')
    expect(seen).toHaveLength(CHECKS.length)
  })

  it.each([
    ['chains', { '/v1/chains': [200, { chains: [] }] as Reply }, ['chains']],
    ['an empty catalogue', { '/v1/products': [200, { products: [] }] as Reply }, ['products', 'product']],
    ['a product', { '/v1/products/example-product': refusal(404, 'not_found') }, ['product']],
    ['skills open without a key', { '/v1/agent/skills': refusal(404, 'not_found') }, ['agent_skills, no key']],
    ['a run read with another refusal', { '/v1/agent/runs/00000000-0000-4000-8000-000000000000': refusal(404, 'not_found') }, ['agent_run_status, no key']],
    ['a wrong key read as no key', { '/v1/agent/skills keyed': refusal(403, 'not_permitted') }, ['agent_skills, wrong key']],
    ['another product than the one listed', { '/v1/products/example-product': [200, { ...(PRODUCT as object), id: 'other-product' }] as Reply }, ['product']],
    ['skills answered without a key', { '/v1/agent/skills': [200, ANSWERS.operations.agent_skills!.accept[0]] as Reply }, ['agent_skills, no key']],
    ['mcp products', { 'mcp products': [200, { products: [] }] as Reply }, ['mcp products']],
    ['mcp chains', { 'mcp chains': [200, { chains: [] }] as Reply }, ['mcp chains']],
  ])('fails on %s', async (_, replace, names) => {
    expect(await failed(replace)).toEqual(names)
  })

  it.each([
    ['another origin', 'https://api.example.com/v1/chains', undefined],
    ['plain http', 'http://api.temporalabs.com/v1/chains', undefined],
    ['a write', `${ORIGIN}/v1/agent/runs`, { method: 'POST', body: '{}' }],
    ['another MCP tool', `${ORIGIN}/mcp`, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'withdraw' } }) }],
    ['another MCP method', `${ORIGIN}/mcp`, { method: 'POST', body: JSON.stringify({ method: 'resources/read', params: { name: 'products' } }) }],
    ['an MCP call sent elsewhere', `${ORIGIN}/v1/chains`, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'chains' } }) }],
    ['another method', `${ORIGIN}/v1/chains`, { method: 'DELETE' }],
  ])('refuses to send %s', async (_, url, init) => {
    const send = jest.fn()
    await expect(readsOnly(send as unknown as typeof fetch)(url, init)).rejects.toThrow('the live check does not send')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('the live check workflow', () => {
  const workflow = read('.github', 'workflows', 'live-check.yml')
  const code = workflow.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')

  it('is only ever started by hand', () => {
    expect(code).toMatch(/\non:\n {2}workflow_dispatch:\n(?=\n|[a-z])/)
  })

  it('has no secret, no extra permission and no credential left in the checkout', () => {
    expect(code).not.toMatch(/secrets|env:|id-token|environment:/)
    expect(code.match(/permissions:/g)).toHaveLength(1)
    expect(code).toMatch(/\npermissions:\n {2}contents: read\n(?=\n|[a-z])/)
    expect(code.match(/uses: actions\/checkout@/g)).toHaveLength(2)
    expect(code.match(/persist-credentials: false/g)).toHaveLength(2)
  })

  it('runs both clients', () => {
    expect(code).toMatch(/npm run build\n/)
    expect(code).toMatch(/npm run check:live\n/)
    expect(code).toMatch(/python scripts\/live_check\.py\n/)
  })
})
