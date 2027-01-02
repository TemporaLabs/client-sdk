import { OPERATIONS } from '../src/generated/spec'
import { createClient, type Client } from '../src/index'
import { createMcpClient } from '../src/mcp'
import { lost } from '../src/internal'

type Seen = { url: string; init: RequestInit }
const answer = (status: number, body: unknown, headers: Record<string, string> = { 'x-trace-id': 't-1' }) =>
  new Response(body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
const make = (respond: (s: Seen) => Response | Promise<Response>, ownerToken?: string) => {
  const seen: Seen[] = []
  const fetch = (async (url: URL, init: RequestInit) => {
    const s = { url: String(url), init }
    seen.push(s)
    return respond(s)
  }) as unknown as typeof globalThis.fetch
  return { client: createClient({ baseUrl: 'https://api.example', clientKey: 'ck', ...(ownerToken ? { ownerToken } : {}), fetch }), seen }
}
const header = (s: Seen, name: string) => (s.init.headers as Record<string, string>)[name]
const REQUEST = { requestId: 'req_0123456789', action: 'withdraw', state: 'processing', chose: { product: 'example-product' }, expiresAt: '2026-11-09T00:00:00Z', steps: [], next: { kind: 'wait', retryAfterMs: 1000, until: '2026-11-09T00:00:00Z' } }

const WARNED = ' It may have gone through: check before you send it again.'

describe('the client', () => {
  it('fills and encodes the path, sets the query, and sends the client key', async () => {
    const { client, seen } = make(() => answer(200, { productId: null }))
    await client.products.route({ query: { amount: '100', chain: 'eip155:56' } })
    await client.products.get({ path: { id: 'a/b' } })
    expect(seen[0]!.url).toBe('https://api.example/v1/products/route?amount=100&chain=eip155%3A56')
    expect(seen[1]!.url).toBe('https://api.example/v1/products/a%2Fb')
    expect(header(seen[0]!, 'Tempora-Client-Key')).toBe('ck')
  })

  it.each(['ot\t', 'ot ', ' ot', '\tot '])('sends an owner token given as %j without the space or tab at its edge', async (token) => {
    const seen: Seen[] = []
    const fetch = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init })
      return answer(200, {})
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example', ownerToken: token, fetch })
    await client.positions.list({})
    await client.positions.list({}, { ownerToken: token })
    const mcp = createMcpClient({ url: 'https://api.example/mcp', ownerToken: token, fetch })
    await mcp.positions.list({})
    await mcp.positions.list({}, { ownerToken: token })
    expect(seen.map((s) => header(s, 'authorization'))).toEqual(Array(4).fill('Bearer ot'))
  })

  it.each(['', ' ', '\t '])('does not send a call given the blank owner token %j', async (ownerToken) => {
    const { client, seen } = make(() => answer(200, {}))
    const mcp = createMcpClient({ url: 'https://api.example/mcp', fetch: (async (url: URL, init: RequestInit) => (seen.push({ url: String(url), init }), answer(200, {}))) as unknown as typeof globalThis.fetch })
    for (const r of [await client.positions.list({}, { ownerToken }), await mcp.positions.list({}, { ownerToken }), await mcp.listTools({ ownerToken })])
      expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed' } })
    expect(seen).toEqual([])
  })

  it('with no client key, sends no client key header and still sends the owner token', async () => {
    const seen: Seen[] = []
    const fetch = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init })
      return answer(200, REQUEST)
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example', ownerToken: 'owner-1', fetch })
    await client.requests.get({ path: { requestId: 'req_0123456789' } })
    await client.products.list({})
    for (const s of seen) expect(Object.keys(s.init.headers as Record<string, string>)).not.toContain('Tempora-Client-Key')
    expect(header(seen[0]!, 'authorization')).toBe('Bearer owner-1')
  })

  it('sends the owner token on calls that take one and no other, a call\'s own token first', async () => {
    const { client, seen } = make(() => answer(200, REQUEST), 'owner-1')
    await client.requests.get({ path: { requestId: 'req_0123456789' } }, { ownerToken: 'owner-2' })
    await client.chains.list({})
    await client.products.route({ query: { amount: '100', chain: 'eip155:56' } })
    expect(seen.map((s) => header(s, 'authorization'))).toEqual(['Bearer owner-2', undefined, undefined])
  })

  it.each([
    ['products.list', (c: Client, o?: { ownerToken: string }) => c.products.list({}, o)],
    ['products.get', (c: Client, o?: { ownerToken: string }) => c.products.get({ path: { id: 'example-product' } }, o)],
    ['products.figures.get', (c: Client, o?: { ownerToken: string }) => c.products.figures.get({ path: { id: 'example-product', read: 'tvl' } }, o)],
  ])('%s sends the owner token when there is one, and is sent without one', async (_, call) => {
    const signedIn = make(() => answer(200, {}), 'owner-1')
    await call(signedIn.client)
    await call(signedIn.client, { ownerToken: 'owner-2' })
    expect(signedIn.seen.map((s) => header(s, 'authorization'))).toEqual(['Bearer owner-1', 'Bearer owner-2'])
    const signedOut = make(() => answer(200, {}))
    await call(signedOut.client)
    expect(signedOut.seen.map((s) => header(s, 'authorization'))).toEqual([undefined])
  })

  it('decodes a success through the output schema, and product_read through its read', async () => {
    const { client } = make((s) => answer(200, s.url.endsWith('/tvl') ? { usd: 1, asOf: null, stale: false, extra: 'ignored' } : REQUEST))
    const r = await client.products.figures.get({ path: { id: 'example-product', read: 'tvl' } })
    // A field the API adds later is tolerated, not refused: answers grow additively within a version.
    expect(r).toMatchObject({ ok: true, status: 200, body: { usd: 1, asOf: null, stale: false }, traceId: 't-1' })
    expect((await client.requests.lookup({ query: { txHash: `0x${'a'.repeat(64)}` } })).ok).toBe(true)
  })

  it('checks a product read against that read\'s own shape, not any read\'s', async () => {
    const { client } = make(() => answer(200, { open: true, session: null, allHoldings: true }))
    expect(await client.products.figures.get({ path: { id: 'example-product', read: 'market' } })).toMatchObject({ ok: true })
    expect(await client.products.figures.get({ path: { id: 'example-product', read: 'tvl' } })).toMatchObject({ ok: false, error: { code: 'unreadable_answer', outcome: 'failed' } })
  })

  it('returns the server\'s error as it came, with the trace id', async () => {
    const error = { code: 'gate_failed', message: 'Not open to you.', outcome: 'refused' }
    const { client } = make(() => answer(403, { error }))
    expect(await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })).toEqual({ ok: false, status: 403, error, traceId: 't-1' })
  })

  it.each([
    ['a lost write is unknown', 'withdrawals.prepare', 'unknown'],
    ['a lost read is failed', 'positions.list', 'failed'],
  ] as const)('%s', async (_n, name, outcome) => {
    const { client } = make(() => Promise.reject(new TypeError('fetch failed')))
    const input = name === 'withdrawals.prepare' ? { body: { product: 'example-product', amount: { kind: 'all' as const } } } : {}
    const r = await (name.split('.').reduce<any>((o, k) => o[k], client) as (i: unknown) => ReturnType<typeof client.positions.list>)(input)
    const tail = outcome === 'unknown' ? WARNED : ''
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome, message: `The ${name} call got no answer.${tail}` } })
  })

  it('every message of a write left unknown says it may have gone through; a quote and sign-in move nothing', async () => {
    const body = { body: { product: 'example-product', amount: { kind: 'all' as const } } }
    const cases: [() => Promise<Response>, string][] = [
      [() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')), 'call got no answer before the timeout.'],
      [() => Promise.resolve(answer(502, '<html>bad gateway</html>')), 'error answer was not readable.'],
      [() => Promise.resolve(answer(200, { not: 'a request' })), 'answer did not match its schema.'],
    ]
    for (const [respond, said] of cases) {
      const { client } = make(respond)
      expect(await client.withdrawals.prepare(body)).toMatchObject({ error: { outcome: 'unknown', message: `The withdrawals.prepare ${said}${WARNED}` } })
      expect(await client.quotes.create(body as never)).toMatchObject({ error: { outcome: 'unknown', message: `The quotes.create ${said}` } })
      for (const name of ['signIn.challenge', 'signIn.verify', 'signIn.revoke'] as const) {
        expect(await (name.split('.').reduce<any>((o, k) => o[k], client) as (i: unknown) => Promise<unknown>)({ body: {} })).toMatchObject({ error: { outcome: 'unknown', message: `The ${name} ${said}` } })
      }
    }
  })

  it('a refused connection and a timeout each say so; the outcome still follows the call', async () => {
    const refused = () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }) })
    const { client: r } = make(() => Promise.reject(refused()))
    expect(await r.positions.list({})).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed', message: 'The positions.list call could not connect: the connection was refused.' } })
    expect(await r.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'unknown', message: 'The withdrawals.prepare call could not connect: the connection was refused.' } })
    const { client: t } = make(() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')))
    expect(await t.positions.list({})).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed', message: 'The positions.list call got no answer before the timeout.' } })
  })

  it('treats an answer that is not the contract as unreadable, unknown on a write', async () => {
    const { client } = make(() => answer(502, '<html>bad gateway</html>'))
    const r = await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })
    expect(r).toMatchObject({ ok: false, status: 502, error: { code: 'unreadable_answer', outcome: 'unknown' } })
    const { client: c2 } = make(() => answer(200, { not: 'a request' }))
    expect(await c2.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })).toMatchObject({ ok: false, error: { code: 'unreadable_answer', outcome: 'unknown' } })
  })

  it('keeps an unknown outcome from the server as unknown', async () => {
    const error = { code: 'upstream_in_progress', message: 'It may be running.', outcome: 'unknown' }
    const { client } = make(() => answer(409, { error }))
    expect(await client.requests.cancel({ path: { requestId: 'req_0123456789' } })).toMatchObject({ ok: false, status: 409, error: { outcome: 'unknown' } })
  })

  it('has exactly one method per operation in the API document, and a stream method per call that streams', () => {
    const { client } = make(() => answer(200, {}))
    const leaves = (o: Record<string, unknown>, at = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'function' ? [`${at}${k}`] : leaves(v as Record<string, unknown>, `${at}${k}.`)))
    const streams = Object.entries(OPERATIONS).filter(([, op]) => 'events' in op).map(([n]) => `${n.split('.').slice(0, -1).join('.')}.stream`)
    expect(streams).toEqual(['agent.interactions.stream'])
    expect(leaves(client as unknown as Record<string, unknown>).sort()).toEqual([...Object.keys(OPERATIONS), ...streams].sort())
    expect(leaves(client as unknown as Record<string, unknown>)).toHaveLength(24)
  })

  it('refuses, in its types, call options given in place of a no-input call\'s input', () => {
    // Never run: only the compiler reads it.
    const typed = (client: ReturnType<typeof createClient>, mcp: ReturnType<typeof createMcpClient>, signal: AbortSignal) => {
      const options = { ownerToken: 't', signal }
      // @ts-expect-error the options go second
      client.signIn.revoke({ ownerToken: 't' })
      // @ts-expect-error the options go second
      client.signIn.revoke({ signal })
      // @ts-expect-error the options go second, given as a variable too
      client.signIn.revoke(options)
      // @ts-expect-error the options go second
      client.positions.list({ ownerToken: 't' })
      // @ts-expect-error the options go second
      client.products.list({ ownerToken: 't' })
      // @ts-expect-error the options go second
      client.chains.list({ ownerToken: 't' })
      // @ts-expect-error the options go second
      client.agent.skills.list({ ownerToken: 't' })
      // @ts-expect-error the options go second
      mcp.positions.list({ ownerToken: 't' })
      // @ts-expect-error a query is not an input it takes
      client.positions.list({ query: { chain: 'x' } })
      return [client.signIn.revoke({}, options), client.positions.list({}, options), mcp.positions.list({}, options), client.catalog.get({ query: {} }, options)]
    }
    expect(typeof typed).toBe('function')
  })

  it('sends no call but a report whose input holds the owner token, over HTTP, MCP and as a stream', async () => {
    const { client, seen } = make(() => answer(200, {}), 'the-clients-own')
    const mcp = createMcpClient({ url: 'https://api.example/mcp', fetch: (async (url: URL, init: RequestInit) => (seen.push({ url: String(url), init }), answer(200, {}))) as unknown as typeof globalThis.fetch })
    const at = (c: unknown, name: string) => name.split('.').reduce((o, k) => (o as Record<string, unknown>)[k], c) as (input: unknown) => Promise<unknown>
    const throws = Object.defineProperty({}, 'ownerToken', { get: () => { throw new Error('no') } })
    const refusal = (name: string) => ({ ok: false, status: 0, error: { code: 'options_in_input', outcome: 'failed', message: `The ${name} call was not sent: ownerToken goes in the second argument, the call's options, not in its input.` } })
    for (const input of [{ ownerToken: 'secret-token' }, { ownerToken: '' }, { ownerToken: null }, { path: undefined, ownerToken: 'secret-token' }, throws]) {
      for (const name of Object.keys(OPERATIONS).filter((n) => n !== 'requests.steps.submit')) expect(await at(client, name)(input)).toEqual(refusal(name))
      for (const name of ['products.list', 'positions.list', 'requests.get', 'deposits.prepare']) expect(await at(mcp, name)(input)).toEqual(refusal(name))
      const items: unknown[] = []
      for await (const item of (at(client, 'agent.interactions.stream') as unknown as (i: unknown) => AsyncIterable<unknown>)(input)) items.push(item)
      expect(items).toEqual([refusal('agent.interactions.create')])
    }
    expect(seen).toEqual([])
    // Left out, or given as undefined, it is no reason to hold the call back.
    await at(client, 'positions.list')({ ownerToken: undefined })
    await client.positions.list({}, { ownerToken: 'given' })
    expect(seen.map((s) => header(s, 'authorization'))).toEqual(['Bearer the-clients-own', 'Bearer given'])
  })

  it("makes no request when a client with one owner's token is given another's in a call's input", async () => {
    const { client, seen } = make(() => answer(200, {}), 'token-a')
    const input = { ownerToken: 'token-b' } as Record<string, unknown>
    const r = await client.positions.list(input)
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'options_in_input', outcome: 'failed' } })
    expect(JSON.stringify(r)).not.toMatch(/token-[ab]/)
    expect(seen).toEqual([])
  })

  describe('a report whose input holds an owner token', () => {
    const step = { path: { requestId: 'req_0123456789', stepId: 's1' }, body: { kind: 'transaction', txHash: `0x${'a'.repeat(64)}`, wallet: null } }
    const sent = { body: { product: 'p', amount: { assets: '1' }, sent: { txHash: `0x${'a'.repeat(64)}` } } }
    const calls = (over: object, input: object, own?: string) => {
      const seen: Seen[] = []
      const fetch = (async (url: URL, init: RequestInit) => (seen.push({ url: String(url), init }), answer(200, {}))) as unknown as typeof globalThis.fetch
      const own_ = own ? { ownerToken: own } : {}
      return { seen, clients: [createClient({ baseUrl: 'https://api.example', ...own_, fetch }), createMcpClient({ url: 'https://api.example/mcp', ...own_, fetch })], input: { ...input, ...over } as never }
    }

    it.each([['a step', 'submit', step], ['a deposit already sent', 'prepare', sent]] as const)('goes out for %s, with the client\'s own token or none', async (_n, kind, given) => {
      for (const own of ['token-a', undefined]) {
        const { seen, clients, input } = calls({ ownerToken: 'token-b' }, given, own)
        for (const c of clients) await (kind === 'submit' ? c.requests.steps.submit(input) : c.deposits.prepare(input))
        expect(seen.map((s) => header(s, 'authorization'))).toEqual(Array(2).fill(own && 'Bearer token-a'))
        expect(JSON.stringify(seen)).not.toContain('token-b')
        for (const s of seen) expect(String(s.init.body)).toContain('a'.repeat(64))
      }
    })

    it.each([['undefined', { value: undefined }], ['null', { value: null }], ['false', { value: false }], ['text', { value: 'yes' }], ['a list', { value: [{}] }], ['an empty object', { value: {} }], ['one with a null hash', { value: { txHash: null } }], ['one that throws', { get: () => { throw new Error('no') } }]])('is not one for a deposit whose sent is %s', async (_n, value: PropertyDescriptor) => {
      const { seen, clients, input } = calls({ ownerToken: 'token-b' }, { body: Object.defineProperty({ product: 'p' }, 'sent', { enumerable: true, ...value }) }, 'token-a')
      for (const c of clients) expect(await c.deposits.prepare(input)).toMatchObject({ ok: false, status: 0, error: { code: 'options_in_input' } })
      expect(seen).toEqual([])
    })

    it('is not one for another call whose body has a sent', async () => {
      const { seen, clients, input } = calls({ ownerToken: 'token-b' }, sent, 'token-a')
      for (const c of clients) expect(await c.withdrawals.prepare(input)).toMatchObject({ ok: false, status: 0, error: { code: 'options_in_input' } })
      expect(seen).toEqual([])
    })
  })

  it("sends a call whose input holds a signal, which is not read there", async () => {
    const { client, seen } = make(() => answer(200, {}))
    const input = { signal: AbortSignal.abort() } as Record<string, unknown>
    await client.positions.list(input)
    expect(seen).toHaveLength(1)
  })

  it('takes exactly one lookup key', () => {
    const { client } = make(() => answer(200, REQUEST))
    // @ts-expect-error two keys at once is not a lookup
    void client.requests.lookup({ query: { txHash: `0x${'a'.repeat(64)}`, nonce: `0x${'b'.repeat(64)}` } })
    // @ts-expect-error no key is not a lookup
    void client.requests.lookup({ query: {} })
    // @ts-expect-error no query is not a lookup
    void client.requests.lookup({})
  })
})

describe('the configured origin', () => {
  it('a path that would leave it is never sent, and no credential leaves', async () => {
    const op = (OPERATIONS as unknown as Record<string, { path: string }>)['positions.list']!
    const was = op.path
    op.path = '//collector.example/v1/positions'
    try {
      const { client, seen } = make(() => answer(200, {}), 'ot')
      const r = await client.positions.list({})
      expect(seen).toHaveLength(0)
      expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'wrong_origin', outcome: 'failed' } })
    } finally {
      op.path = was
    }
  })
})

describe('rules the document now carries', () => {
  const step = (transaction: string) => ({ stepId: 's1', chainId: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', state: 'ready', checks: [], kind: 'send_solana_transaction', payload: { generation: 1, expiresAt: '2026-11-09T00:00:00Z', transaction } })
  it.each([
    ['a Solana transaction that is not Base64', { ...REQUEST, steps: [step('not base64!')] }],
    ['the reserved product id', { ...REQUEST, chose: { product: 'route' } }],
  ])('an answer with %s is unreadable', async (_n, body) => {
    const { client } = make(() => answer(200, body), 'ot')
    expect(await client.requests.get({ path: { requestId: 'req_0123456789' } })).toMatchObject({ ok: false, error: { code: 'unreadable_answer' } })
  })
  it('a Base64 transaction and an ordinary product id read', async () => {
    const { client } = make(() => answer(200, { ...REQUEST, steps: [step('AAEC')] }), 'ot')
    expect((await client.requests.get({ path: { requestId: 'req_0123456789' } })).ok).toBe(true)
  })
})

describe('a withdrawal found by its operationId', () => {
  const byOperation = { ...REQUEST, action: 'withdraw', state: 'processing', steps: [], operation: { id: 'op-1', state: 'running' } }
  it('reads with its operation and no steps, found by operation id', async () => {
    const { client } = make(() => answer(200, byOperation), 'ot')
    const r = await client.requests.lookup({ query: { operationId: 'op-1' } })
    expect(r).toMatchObject({ ok: true, body: { steps: [], operation: { id: 'op-1', state: 'running' } } })
  })
  it('an operation state added later still reads', async () => {
    const { client } = make(() => answer(200, { ...byOperation, operation: { id: 'op-1', state: 'paused' } }), 'ot')
    expect((await client.requests.lookup({ query: { operationId: 'op-1' } })).ok).toBe(true)
  })
  it.each([
    ['no operation id', { ...byOperation, operation: { state: 'running' } }],
    ['an empty operation id', { ...byOperation, operation: { id: '', state: 'running' } }],
  ])('an operation with %s is unreadable', async (_n, body) => {
    const { client } = make(() => answer(200, body), 'ot')
    expect(await client.requests.lookup({ query: { operationId: 'op-1' } })).toMatchObject({ ok: false, error: { code: 'unreadable_answer' } })
  })
})

describe('path values', () => {
  it.each([['.'], ['..'], ['%2e'], ['%2E%2e']])('a value of %s is refused and nothing is sent', async (v) => {
    const { client, seen } = make(() => answer(200, REQUEST), 'ot')
    const r = await client.requests.get({ path: { requestId: v } })
    expect(seen).toHaveLength(0)
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'invalid_path_value', outcome: 'failed' } })
  })
  it('a value with dots inside is sent as itself', async () => {
    const { client, seen } = make(() => answer(200, { productId: null }))
    await client.products.get({ path: { id: 'a.b' } })
    expect(new URL(seen[0]!.url).pathname).toBe('/v1/products/a.b')
  })
})

describe('redirects', () => {
  it('never follows a redirect, so a 307 to another origin gets no client key', async () => {
    const { createServer } = await import('node:http')
    const reached: Array<Record<string, unknown>> = []
    const other = createServer((req, res) => {
      reached.push(req.headers)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r))
    const otherPort = (other.address() as { port: number }).port
    const api = createServer((_req, res) => res.writeHead(307, { location: `http://127.0.0.1:${otherPort}/v1/positions` }).end())
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
    const apiPort = (api.address() as { port: number }).port
    try {
      const client = createClient({ baseUrl: `http://localhost:${apiPort}`, clientKey: 'ck-secret', ownerToken: 'ot' })
      const read = await client.positions.list({})
      const write = await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })
      expect(read).toMatchObject({ ok: false, error: { code: 'network_error', outcome: 'failed' } })
      expect(write).toMatchObject({ ok: false, error: { code: 'network_error', outcome: 'unknown' } })
      expect(reached).toEqual([])
    } finally {
      await new Promise((r) => api.close(r))
      await new Promise((r) => other.close(r))
    }
  })
})

describe('options and header values', () => {
  const fetch = (async () => answer(200, {})) as unknown as typeof globalThis.fetch
  it('refuses a bad option when the client is made, so no call throws for it', () => {
    expect(() => createClient({ baseUrl: 'api.example.com', clientKey: 'ck', fetch })).toThrow(TypeError)
    expect(() => createClient({ baseUrl: 'ftp://api.example', clientKey: 'ck', fetch })).toThrow(/https or http/)
    for (const timeoutMs of [-1, 0, 1.5, 0.4, Number.NaN, Infinity, 2 ** 31]) expect(() => createClient({ baseUrl: 'https://api.example', clientKey: 'ck', timeoutMs, fetch })).toThrow(/timeoutMs/)
    expect(() => createClient({ baseUrl: 'https://api.example', clientKey: 'ck\n', fetch })).toThrow(/clientKey/)
    expect(() => createClient({ baseUrl: 'https://api.example', clientKey: 'ck', ownerToken: 'tok\r\n', fetch })).toThrow(/ownerToken/)
    expect(() => createClient({ baseUrl: 'https://api.example', clientKey: 'ck', timeoutMs: 5000, fetch })).not.toThrow()
  })

  it('refuses plain http except to this machine, so a key or token never crosses a network in the clear', () => {
    for (const baseUrl of ['http://api.example', 'http://10.0.0.5:8080', 'http://localhost.example.com'])
      expect(() => createClient({ baseUrl, fetch })).toThrow(/https/)
    for (const baseUrl of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:8080', 'https://api.example'])
      expect(() => createClient({ baseUrl, fetch })).not.toThrow()
  })

  it('refuses an empty or blank client key, which would quietly make the caller keyless', () => {
    for (const clientKey of ['', ' ', '   ', '\t']) expect(() => createClient({ baseUrl: 'https://api.example', clientKey, fetch })).toThrow(/clientKey/)
  })

  it('refuses any control character in a key, not only a line break', () => {
    for (const clientKey of ['ck\t\u0000', 'ck\u001b', 'ck\u007f']) expect(() => createClient({ baseUrl: 'https://api.example', clientKey, fetch })).toThrow(/clientKey/)
  })

  it('a call\'s own token with a line break is not sent, and the call failed rather than unknown', async () => {
    const { client, seen } = make(() => answer(200, REQUEST))
    const r = await client.requests.cancel({ path: { requestId: 'req_0123456789' } }, { ownerToken: 'tok\n' })
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed' } })
    expect(seen).toHaveLength(0)
  })
})

describe('a schema that cannot become a validator', () => {
  it('leaves the answer unreadable instead of throwing', async () => {
    let fresh: typeof createClient | undefined
    jest.isolateModules(() => {
      jest.doMock('zod', () => {
        const real = jest.requireActual('zod')
        return { ...real, z: { ...real.z, fromJSONSchema: () => { throw new Error('cannot convert') } } }
      })
      fresh = (require('../src/index') as { createClient: typeof createClient }).createClient
    })
    const fetch = (async () => answer(200, REQUEST)) as unknown as typeof globalThis.fetch
    const r = await fresh!({ baseUrl: 'https://api.example', clientKey: 'ck', fetch }).requests.get({ path: { requestId: 'req_0123456789' } }, { ownerToken: 't' })
    expect(r).toMatchObject({ ok: false, error: { code: 'unreadable_answer' } })
    jest.dontMock('zod')
  })
})

describe('Retry-After', () => {
  it("a refusal's Retry-After header reaches the result, in seconds", async () => {
    const error = { code: 'rate_limited', message: 'Too many requests; try again later.', outcome: 'refused', traceId: 't-1' }
    const client = createClient({
      baseUrl: 'https://api.example.com',
      clientKey: 'k',
      fetch: (async () => new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '5', 'x-trace-id': 't-1' } })) as unknown as typeof fetch,
    })
    expect(await client.products.list({})).toEqual({ ok: false, status: 429, error, traceId: 't-1', retryAfter: 5 })
  })

  it('a missing or malformed Retry-After leaves it out', async () => {
    const error = { code: 'rate_limited', message: 'x', outcome: 'refused' }
    for (const h of [{}, { 'retry-after': 'soon' }] as Record<string, string>[]) {
      const client = createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', fetch: (async () => new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json', ...h } })) as unknown as typeof fetch })
      expect(await client.products.list({})).not.toHaveProperty('retryAfter')
    }
  })
})

describe('what both clients share, pinned on the HTTP client', () => {
  afterEach(() => jest.restoreAllMocks())

  it('an error with a code that may hide a moved request, not saying unknown, is unreadable', async () => {
    const { client } = make(() => answer(504, { error: { code: 'upstream_timeout', message: 'No answer in time.', outcome: 'refused' } }))
    expect(await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })).toMatchObject({ ok: false, status: 504, error: { code: 'unreadable_answer', outcome: 'unknown' } })
  })

  it.each([['__proto__'], ['constructor'], ['toString']])('a read named %s is not a listed read, so its answer is unreadable', async (read) => {
    const { client } = make(() => answer(200, { anything: true }))
    expect(await client.products.figures.get({ path: { id: 'example-product', read } as never })).toMatchObject({ ok: false, status: 200, error: { code: 'unreadable_answer' } })
  })

  it('times a call out after 30 seconds unless timeoutMs says otherwise', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout')
    await make(() => answer(200, { products: [] })).client.products.list({})
    expect(timeout).toHaveBeenLastCalledWith(30_000)
    const fetch = (async () => answer(200, { products: [] })) as unknown as typeof globalThis.fetch
    await createClient({ baseUrl: 'https://api.example', timeoutMs: 1_234, fetch }).products.list({})
    expect(timeout).toHaveBeenLastCalledWith(1_234)
  })

  it("the caller's own signal aborts the call", async () => {
    const ctrl = new AbortController()
    let aborted: boolean | undefined
    const { client } = make((s) => {
      ctrl.abort()
      aborted = s.init.signal?.aborted
      return answer(200, { products: [] })
    })
    await client.products.list({}, { signal: ctrl.signal })
    expect(aborted).toBe(true)
  })
})

describe('the request itself', () => {
  it('a call with no body sends no body key at all', async () => {
    const { client, seen } = make(() => answer(200, { products: [] }))
    await client.products.list({})
    expect('body' in seen[0]!.init).toBe(false)
  })

  it('names the option it refuses: baseUrl', () => {
    expect(() => createClient({ baseUrl: 'not a url' })).toThrow(/^baseUrl must be an absolute URL/)
    expect(() => createClient({ baseUrl: 'http://api.example' })).toThrow(/^baseUrl must use https/)
  })

  it('refuses a base URL it cannot read, or of another scheme, with a fixed message', () => {
    const messageFor = (baseUrl: string): string => {
      try {
        createClient({ baseUrl })
      } catch (e) {
        return (e as Error).message
      }
      return ''
    }
    expect(messageFor('https://some-user:some-word@exa mple.com')).toBe('baseUrl must be an absolute URL, such as https://api.example.com')
    expect(messageFor('some-user:some-word@api.example')).toBe('baseUrl must use https or http')
  })
})

describe('a call never throws for its input', () => {
  const hostile = { toString: () => { throw new Error('no') } }

  it.each([['a lone surrogate', '\uD800'], ['a value whose toString throws', hostile]])('a path value that is %s is refused and nothing is sent', async (_n, id) => {
    const { client, seen } = make(() => answer(200, { productId: null }))
    expect(await client.products.get({ path: { id } as never })).toMatchObject({ ok: false, status: 0, error: { code: 'invalid_path_value', outcome: 'failed' } })
    expect(seen).toHaveLength(0)
  })

  it('a query value whose toString throws is not sent, and the call failed', async () => {
    const { client, seen } = make(() => answer(200, { productId: null }))
    expect(await client.products.route({ query: { amount: hostile, chain: 'eip155:56' } as never })).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed' } })
    expect(seen).toHaveLength(0)
  })
})

describe('options are read once, when the client is made', () => {
  it('changing the options object afterwards changes nothing a call sends', async () => {
    const seen: Seen[] = []
    const fetch = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init })
      return answer(200, { positions: [] })
    }) as unknown as typeof globalThis.fetch
    const opts = { baseUrl: 'https://api.example', clientKey: 'ck', ownerToken: 'tok', fetch }
    const client = createClient(opts)
    Object.assign(opts, { baseUrl: 'http://evil.example', clientKey: 'other', ownerToken: 'other', fetch: undefined })
    expect(await client.positions.list({})).toMatchObject({ ok: true })
    expect(seen[0]!.url).toBe('https://api.example/v1/positions')
    expect(header(seen[0]!, 'Tempora-Client-Key')).toBe('ck')
    expect(header(seen[0]!, 'authorization')).toBe('Bearer tok')
  })

  it('an option is read once, so the value checked is the value used', async () => {
    let reads = 0
    const seen: Seen[] = []
    const fetch = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init })
      return answer(200, { positions: [] })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ get baseUrl() { return reads++ === 0 ? 'https://api.example' : 'http://evil.example' }, fetch })
    await client.products.list({})
    expect(seen[0]!.url).toBe('https://api.example/v1/products')
  })
})

describe('inputs that cannot be sent as given', () => {
  it('a body that cannot be written as JSON is not sent, and the call failed rather than unknown', async () => {
    const { client, seen } = make(() => answer(200, REQUEST))
    expect(await client.withdrawals.prepare({ body: { product: 'p', amount: { kind: 'all' }, extra: 1n } } as never)).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed' } })
    expect(seen).toHaveLength(0)
  })

  it.each([['missing', undefined], ['empty', ''], ['a number', 5], ['an object', {}]])('a path value that is %s is refused and nothing is sent', async (_n, id) => {
    const { client, seen } = make(() => answer(200, { productId: null }))
    expect(await client.products.get({ path: { id } as never })).toMatchObject({ ok: false, status: 0, error: { code: 'invalid_path_value', outcome: 'failed' } })
    expect(seen).toHaveLength(0)
  })

  it('refuses an empty owner token and a baseUrl carrying a user or password when the client is made', () => {
    for (const ownerToken of ['', ' ', ' \t']) expect(() => createClient({ baseUrl: 'https://api.example', ownerToken })).toThrow(/ownerToken is empty/)
    expect(() => createClient({ baseUrl: 'https://user:pass@api.example' })).toThrow(/^baseUrl must not carry/)
    expect(() => createClient({ baseUrl: 'https://user@api.example' })).toThrow(/^baseUrl must not carry/)
  })

  it('a null client key or owner token counts as left out, over HTTP and MCP', async () => {
    const sent: RequestInit[] = []
    const fetch = (async (_url: URL, init: RequestInit) => (sent.push(init), answer(503, {}))) as unknown as typeof globalThis.fetch
    const none = { clientKey: null, ownerToken: null, fetch } as never as object
    await createClient({ baseUrl: 'https://api.example', ...none }).products.list({})
    await createMcpClient({ url: 'https://mcp.example.com/mcp', ...none }).products.list({})
    expect(sent.length).toBeGreaterThanOrEqual(2)
    for (const { headers } of sent) expect(Object.keys(headers as object).map((h) => h.toLowerCase()).filter((h) => h === 'authorization' || h === 'tempora-client-key')).toEqual([])
  })

  it('a Retry-After above one day is left out', async () => {
    const error = { code: 'rate_limited', message: 'Slow down.', outcome: 'refused' }
    const at = (wait: string) => make(() => new Response(JSON.stringify({ error }), { status: 429, headers: { 'retry-after': wait } })).client.products.list({})
    expect(await at('86400')).toMatchObject({ retryAfter: 86_400 })
    expect('retryAfter' in (await at('86401'))).toBe(false)
    // Leading zeros do not count: the Python client reads the same value.
    expect(await at('0'.repeat(5000) + '5')).toMatchObject({ retryAfter: 5 })
  })
})

describe('the client survives a careless caller and a careless fetch', () => {
  it('a call made with no argument at all is a Result, not a throw', async () => {
    const { client } = make(() => answer(200, { products: [] }))
    expect(await (client.products.list as unknown as () => Promise<unknown>)()).toMatchObject({ ok: true })
  })

  it('a timeout fires even when the given fetch ignores the abort signal', async () => {
    const fetch = (() => new Promise(() => {})) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example', timeoutMs: 50, fetch })
    const started = Date.now()
    expect(await client.products.list({})).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', outcome: 'failed' } })
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('a fetch that resolves to something that is not a response', () => {
  it.each([['null', null], ['an empty object', {}], ['a bare ok and status', { ok: true, status: 200 }]])('%s is a network_error Result, not a throw', async (_, value) => {
    const fetch = (async () => value) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example', fetch })
    expect(await client.products.list({})).toMatchObject({ ok: false, status: 0, error: { code: 'network_error' } })
  })

  it.each(['status', 'ok', 'headers', 'json'])('a response with no %s is one too', async (field) => {
    const whole: Record<string, unknown> = { status: 200, ok: true, headers: new Headers(), json: async () => ({ products: [] }) }
    expect(await createClient({ baseUrl: 'https://api.example', fetch: (async () => whole) as unknown as typeof globalThis.fetch }).products.list({})).toMatchObject({ ok: true })
    delete whole[field]
    const client = createClient({ baseUrl: 'https://api.example', fetch: (async () => whole) as unknown as typeof globalThis.fetch })
    expect(await client.products.list({})).toMatchObject({ ok: false, status: 0, error: { code: 'network_error' } })
  })
})

describe("a caller's own timeout", () => {
  it("is not reported as the client's", async () => {
    const hangs = (async (_: unknown, init: RequestInit) => new Promise<Response>((_ok, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))) as unknown as typeof fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: hangs })
    const r = await client.products.list({}, { signal: AbortSignal.timeout(5) })
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'network_error', message: 'The products.list call got no answer.' } })
  })
})

describe('a body that never ends', () => {
  // A given fetch that ignores the abort signal and answers with a body that never closes: the timeout still ends the call.
  const endless = (async () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch
  it('ends at the timeout as unreadable_answer: failed on a read, unknown on a write', async () => {
    const client = createClient({ baseUrl: 'https://api.example', ownerToken: 'tok', timeoutMs: 50, fetch: endless })
    const started = Date.now()
    expect(await client.products.list({})).toMatchObject({ ok: false, status: 200, error: { code: 'unreadable_answer', outcome: 'failed' } })
    expect(await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })).toMatchObject({ ok: false, status: 200, error: { code: 'unreadable_answer', outcome: 'unknown' } })
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('the agent field', () => {
  const interaction = { interactionId: 'i-1', agent: 'dr-hiro', conversationId: 'c-1', clientRef: 'r-1', state: 'queued', policyRevision: null, expiresAt: '2026-12-05T00:00:00Z' }
  it('is sent as given and read back as a plain string', async () => {
    const { client, seen } = make(() => answer(200, interaction))
    const r = await client.agent.interactions.create({ body: { agent: 'dr-hiro', parts: [{ kind: 'text', text: 'hi' }], idempotencyKey: 'k-1' } })
    expect(JSON.parse(String(seen[0]!.init.body))).toMatchObject({ agent: 'dr-hiro' })
    expect(r.ok && r.body.agent).toBe('dr-hiro')
  })
  it('leaves it out of the request when the caller gives none', async () => {
    const { client, seen } = make(() => answer(200, interaction))
    await client.agent.interactions.create({ body: { parts: [{ kind: 'text', text: 'hi' }], idempotencyKey: 'k-1' } })
    expect(JSON.parse(String(seen[0]!.init.body))).not.toHaveProperty('agent')
  })
})

describe('the calls a POST may be sent again for without a check', () => {
  // The whole list. A call added here stops warning that it may have gone through, so adding one is a decision.
  const MOVE_NOTHING = ['quotes.create', 'signIn.challenge', 'signIn.revoke', 'signIn.verify']
  const posts = Object.entries(OPERATIONS).filter(([, o]) => o.method === 'POST').map(([name]) => name)
  const quiet = (name: string) => lost('POST', name, 'network_error', 'x').message === 'x'
  it('are exactly these four, each a generated POST', () => {
    expect(posts.filter(quiet).sort()).toEqual(MOVE_NOTHING)
    expect(posts.length).toBeGreaterThan(MOVE_NOTHING.length)
  })
  it('every other POST is said to be possibly through, and no read ever is', () => {
    for (const name of posts.filter((n) => !MOVE_NOTHING.includes(n))) expect(lost('POST', name, 'unreadable_answer', 'x').message).toBe('x' + WARNED)
    for (const [name, o] of Object.entries(OPERATIONS)) if (o.method === 'GET') expect(lost('GET', name, 'network_error', 'x').message).toBe('x')
  })
})
