import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { command, liveCheck, ORIGIN, originFrom, readsOnly, startedDirectly, summary } from '../scripts/live-check'
import { API_VERSION, createClient } from '../src/index'
import { createMcpClient } from '../src/mcp'

const repo = path.resolve(__dirname, '..', '..')
const read = (...p: string[]): string => readFileSync(path.join(repo, ...p), 'utf8')
const SHARED = JSON.parse(read('cases', 'live-check.json')) as { checks: string[]; origins: { accept: string[]; refuse: string[] } }
const CHECKS = SHARED.checks
const ANSWERS = JSON.parse(read('cases', 'answers.json')) as { operations: Record<string, { accept: unknown[] }> }
const [CHAINS, PRODUCTS, PRODUCT] = ['chains.list', 'products.list', 'products.get'].map((op) => ANSWERS.operations[op]!.accept[0])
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
      const [status, value] = replace[`mcp ${params.name.replace(/_(list|get)$/, '')}`] ?? [200, params.name === 'products_list' ? PRODUCTS : CHAINS]
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }, { status })
    }
    const routes: Record<string, Reply> = {
      '/v1/chains': [200, CHAINS],
      '/v1/products': [200, PRODUCTS],
      '/v1/products/example-product': [200, PRODUCT],
      '/v1/agent/skills': keyed ? refusal(401, 'unauthenticated') : refusal(403, 'not_permitted'),
      '/v1/agent/interactions/00000000-0000-4000-8000-000000000000': refusal(403, 'not_permitted'),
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
    for (const guarded of given) await expect(guarded(`${ORIGIN}/v1/agent/interactions`, { method: 'POST', body: '{}' })).rejects.toThrow('the live check does not send')
    expect(seen).toHaveLength(CHECKS.length)
  })

  it.each([
    ['chains', { '/v1/chains': [200, { chains: [] }] as Reply }, ['chains']],
    ['an empty catalogue', { '/v1/products': [200, { products: [] }] as Reply }, ['products', 'product']],
    ['a product', { '/v1/products/example-product': refusal(404, 'not_found') }, ['product']],
    ['skills open without a key', { '/v1/agent/skills': refusal(404, 'not_found') }, ['agent_skills, no key']],
    ['an interaction read with another refusal', { '/v1/agent/interactions/00000000-0000-4000-8000-000000000000': refusal(404, 'not_found') }, ['agent_interaction_status, no key']],
    ['a wrong key read as no key', { '/v1/agent/skills keyed': refusal(403, 'not_permitted') }, ['agent_skills, wrong key']],
    ['another product than the one listed', { '/v1/products/example-product': [200, { ...(PRODUCT as object), id: 'other-product' }] as Reply }, ['product']],
    ['skills answered without a key', { '/v1/agent/skills': [200, ANSWERS.operations['agent.skills.list']!.accept[0]] as Reply }, ['agent_skills, no key']],
    ['another code under the refusal status', { '/v1/agent/skills': refusal(403, 'gate_failed') }, ['agent_skills, no key']],
    ['a wrong key given another code', { '/v1/agent/skills keyed': refusal(401, 'wallet_proof_required') }, ['agent_skills, wrong key']],
    ['a refusal sent as a server error', { '/v1/agent/skills': refusal(500, 'not_permitted') }, ['agent_skills, no key']],
    ['an interaction read refused with the wrong status', { '/v1/agent/interactions/00000000-0000-4000-8000-000000000000': refusal(401, 'not_permitted') }, ['agent_interaction_status, no key']],
    ['a wrong key refused with the wrong status', { '/v1/agent/skills keyed': refusal(403, 'unauthenticated') }, ['agent_skills, wrong key']],
    ['chains with nothing in the answer', { '/v1/chains': [200, {}] as Reply }, ['chains']],
    ['a catalogue that is not a list', { '/v1/products': [200, { products: 'x' }] as Reply }, ['products', 'product']],
    ['an MCP answer with nothing in it', { 'mcp chains': [200, {}] as Reply }, ['mcp chains']],
    ['mcp products', { 'mcp products': [200, { products: [] }] as Reply }, ['mcp products']],
    ['mcp chains', { 'mcp chains': [200, { chains: [] }] as Reply }, ['mcp chains']],
  ])('fails on %s', async (_, replace, names) => {
    expect(await failed(replace)).toEqual(names)
  })

  it.each([
    ['another origin', 'https://api.example.com/v1/chains', undefined],
    ['plain http', 'http://api.temporalabs.com/v1/chains', undefined],
    ['a write', `${ORIGIN}/v1/agent/interactions`, { method: 'POST', body: '{}' }],
    ['another MCP tool', `${ORIGIN}/mcp`, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'withdrawals_prepare' } }) }],
    ['another MCP method', `${ORIGIN}/mcp`, { method: 'POST', body: JSON.stringify({ method: 'resources/read', params: { name: 'products' } }) }],
    ['an MCP call sent elsewhere', `${ORIGIN}/v1/chains`, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'chains_list' } }) }],
    ['another method', `${ORIGIN}/v1/chains`, { method: 'DELETE' }],
  ])('refuses to send %s', async (_, url, init) => {
    const send = jest.fn()
    await expect(readsOnly(send as unknown as typeof fetch)(url, init)).rejects.toThrow('the live check does not send')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('the origin option', () => {
  const OTHER = 'https://api.example.com:8443'
  const world = (replace: Record<string, Reply> = {}) => {
    const { send, seen } = api(replace)
    const lines: string[] = []
    const load = jest.fn(async () => ({ ...library, API_VERSION }))
    return { seen, lines, load, run: (args: string[]) => command(args, { load, send, print: (l) => lines.push(l) }) }
  }

  it('is production when no argument is given, whatever the environment says', () => {
    process.env.ORIGIN = OTHER
    process.env.npm_config_origin = OTHER
    try {
      expect(originFrom([])).toBe('https://api.temporalabs.com')
    } finally {
      delete process.env.ORIGIN
      delete process.env.npm_config_origin
    }
  })

  it.each(SHARED.origins.accept)('takes the bare origin %j', (origin) => {
    expect(originFrom(['--origin', origin])).toBe(origin)
  })

  it.each([
    ...SHARED.origins.refuse.map((v) => ['--origin', v]),
    ['--origin'],
    ['--orgin', OTHER],
    [`--origin=${OTHER}`],
    [OTHER],
    ['--help'],
    ['--origin', OTHER, 'more'],
    ['--origin', OTHER, '--origin', OTHER],
  ])('exits 2 on %j, loading and sending nothing', async (...args: string[]) => {
    const { seen, lines, load, run } = world()
    expect(await run(args)).toBe(2)
    expect(lines).toEqual(['usage: live-check [--origin https://<host>[:<port>]]'])
    expect(load).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)
  })

  it('sends every request to the chosen origin and names it at the end', async () => {
    const { seen, lines, run } = world()
    expect(await run(['--origin', OTHER])).toBe(0)
    expect(seen).toHaveLength(CHECKS.length)
    expect(seen.map((r) => new URL(r.url).origin)).toEqual(CHECKS.map(() => OTHER))
    expect(lines.at(-1)).toMatch(new RegExp(`^8/8 passed against ${OTHER}; client \\d+\\.\\d+\\.\\d+ \\(spec ${API_VERSION}\\), commit [0-9a-f]{40}(-dirty)?, \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$`))
  })

  it('exits 1 when a check fails', async () => {
    const { run } = world({ '/v1/chains': [200, { chains: [] }] })
    expect(await run([])).toBe(1)
  })

  it.each([
    ['the default origin', `${ORIGIN}/v1/chains`, undefined],
    ['an MCP read on the default origin', `${ORIGIN}/mcp`, { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'chains_list' } }) }],
    ['another port', 'https://api.example.com/v1/chains', undefined],
  ])('keeps a chosen origin from sending to %s', async (_, url, init) => {
    const send = jest.fn()
    await expect(readsOnly(send as unknown as typeof fetch, OTHER)(url, init)).rejects.toThrow('the live check does not send')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('the record of a run', () => {
  it('names the count, the origin, the client, the commit and the time', () => {
    const checks = [{ name: 'a', passed: true, detail: '' }, { name: 'b', passed: false, detail: '' }]
    const ran = { origin: 'https://api.example.com', client: '9.9.9', api: '8.8.8', commit: 'abc-dirty', at: new Date('2026-01-02T03:04:05.678Z') }
    expect(summary(checks, ran)).toBe('1/2 passed against https://api.example.com; client 9.9.9 (spec 8.8.8), commit abc-dirty, 2026-01-02T03:04:05Z')
  })

  it('is started when the script is run through a linked path, and not when it is imported', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'live-check-'))
    try {
      const real = path.join(dir, 'script.ts')
      writeFileSync(real, '')
      symlinkSync(real, path.join(dir, 'link.ts'))
      const url = pathToFileURL(real).href
      expect(startedDirectly(real, url)).toBe(true)
      expect(startedDirectly(path.join(dir, 'link.ts'), url)).toBe(true)
      expect(startedDirectly(__filename, url)).toBe(false)
      expect(startedDirectly(undefined, url)).toBe(false)
      expect(startedDirectly(path.join(dir, 'absent.ts'), url)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the live check workflow', () => {
  const workflow = read('.github', 'workflows', 'live-check.yml')
  const code = workflow.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l)).join('\n')
  // A top-level key with everything under it, up to the next top-level key.
  const block = (key: string): string | undefined => code.split(/\n(?=\S)/).find((b) => b.startsWith(`${key}:`))

  it('is only ever started by hand', () => {
    expect(block('on')).toBe('on:\n  workflow_dispatch:')
  })

  it('has no secret, no extra permission and no credential left in the checkout', () => {
    expect(code).not.toMatch(/secrets|env:|id-token|environment:/)
    expect(code.match(/permissions:/g)).toHaveLength(1)
    expect(block('permissions')).toBe('permissions:\n  contents: read')
    expect(code.match(/uses: actions\/checkout@/g)).toHaveLength(2)
    expect(code.match(/persist-credentials: false/g)).toHaveLength(2)
  })

  it('lets no job or step be skipped or fail without failing the run', () => {
    expect(code).not.toMatch(/continue-on-error|^\s*(- )?if:/m)
  })

  it('runs both clients, with no argument and no input', () => {
    // Every `run:` that has a command; `defaults.run` has none.
    expect(code.split('\n').filter((l) => /^\s*(- )?run: /.test(l)).map((l) => l.trim().replace(/^- /, ''))).toEqual([
      'run: npm ci --ignore-scripts',
      'run: npm run build',
      'run: node --experimental-strip-types --no-warnings scripts/live-check.ts',
      'run: python -m pip install .',
      'run: python scripts/live_check.py',
    ])
    expect(code).not.toMatch(/inputs|--origin/)
  })

  it('has no npm script, which could keep the option for itself and check production instead', () => {
    const { scripts } = JSON.parse(read('typescript', 'package.json')) as { scripts: Record<string, string> }
    expect(Object.values(scripts).filter((s) => s.includes('live-check'))).toEqual([])
  })
})
