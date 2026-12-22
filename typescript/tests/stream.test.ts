import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createClient } from '../src/index'

type Answer = { status: number; contentType: string; body: string; retryAfter?: string }
type Item = { event: string; id?: string } | { failure: { status: number; code: string; outcome: string; retryAfter?: number } }
type Case = { name: string; answers: Answer[]; items: Item[]; sent: (string | null)[]; lastEventId?: string }
const cases = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'stream.json'), 'utf8')) as { cases: Case[] }).cases

const WARNED = ' It may have gone through: check before you send it again.'
const BODY = { parts: [{ kind: 'text' as const, text: 'Hello?' }], idempotencyKey: 'k-1' }
type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A stub API answering each request with the next answer, its body sent in small pieces. */
function stub(answers: Answer[]) {
  const seen: Seen[] = []
  const fetch = async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), method: String(init?.method), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) })
    const a = answers[seen.length - 1]
    if (!a) throw new TypeError('no answer')
    const bytes = new TextEncoder().encode(a.body)
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (at >= bytes.length) return c.close()
        c.enqueue(bytes.slice(at, at + 7))
        at += 7
      },
    })
    return new Response(body, { status: a.status, headers: { 'content-type': a.contentType, 'x-trace-id': 't-1', ...(a.retryAfter ? { 'retry-after': a.retryAfter } : {}) } })
  }
  return { seen, fetch: fetch as unknown as typeof globalThis.fetch }
}

const collect = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = []
  for await (const x of it) out.push(x)
  return out
}

describe('agent_interaction_stream: the shared cases (cases/stream.json)', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    const s = stub(c.answers)
    const client = createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', fetch: s.fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }, c.lastEventId !== undefined ? { lastEventId: c.lastEventId } : {}))
    expect(
      items.map((i) =>
        i.ok
          ? { event: i.event, ...(i.id !== undefined ? { id: i.id } : {}) }
          : { failure: { status: i.status, code: i.error.code, outcome: i.error.outcome, ...(i.retryAfter !== undefined ? { retryAfter: i.retryAfter } : {}) } },
      ),
    ).toEqual(c.items)
    expect(s.seen.map((x) => x.headers['last-event-id'] ?? null)).toEqual(c.sent)
    for (const x of s.seen) {
      expect(x).toMatchObject({ url: 'https://api.example.com/v1/agent/interactions', method: 'POST', body: { ...BODY, stream: true } })
      expect(x.headers).toMatchObject({ accept: 'text/event-stream', 'content-type': 'application/json', 'Tempora-Client-Key': 'k' })
    }
  })
})

describe('agent_interaction_stream', () => {
  it("does not report the caller's own timeout as the client's", async () => {
    const hangs = (async (_: unknown, init: RequestInit) => new Promise<Response>((_ok, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))) as unknown as typeof fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: hangs })
    const items: unknown[] = []
    for await (const item of client.agent.interactions.stream({ body: BODY }, { signal: AbortSignal.timeout(5) })) items.push(item)
    expect(items).toMatchObject([{ ok: false, status: 0, error: { code: 'network_error', message: `The agent.interactions.create call got no answer.${WARNED}` } }])
  })

  it.each([
    [502, 'text/html', '<html>bad gateway</html>', 'The agent.interactions.create error answer was not readable.'],
    [200, 'application/json', '{}', 'The agent.interactions.create answer was not an event stream.'],
    [200, 'text/event-stream', 'event: accepted\ndata: {}\n\n', 'A agent.interactions.create accepted event did not match its schema.'],
  ])('a write left unknown says it may have gone through (%i %s)', async (status, contentType, body, said) => {
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: stub([{ status, contentType, body }]).fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    expect(items).toMatchObject([{ ok: false, error: { code: 'unreadable_answer', outcome: 'unknown', message: said + WARNED } }])
  })

  it('yields each event\'s data, checked against its schema', async () => {
    const c = cases[0]!
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: stub(c.answers).fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    const deltas = items.flatMap((i) => (i.ok && i.event === 'delta' ? [i.data.text] : []))
    expect(deltas.join('')).toBe('Hello there')
    const done = items.at(-1)
    expect(done?.ok && done.event === 'done' && done.data.interaction.result?.text?.value).toBe('Hello there')
  })

  it('a stream whose events keep coming is not cut when it runs past timeoutMs', async () => {
    const events = cases[0]!.answers[0]!.body.split('\n\n').filter((e) => e !== '')
    const fetch = (async (_url: string | URL, init?: RequestInit) => {
      const enc = new TextEncoder()
      let at = 0
      // Like the real fetch: the request's signal ends the body as well as the wait for the headers.
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (at >= events.length) return c.close()
          await new Promise((r) => setTimeout(r, 40))
          if (init?.signal?.aborted) return c.error(init.signal.reason)
          c.enqueue(enc.encode(`${events[at++]}\n\n`))
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: 100 })
    const started = Date.now()
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    expect(Date.now() - started).toBeGreaterThan(100)
    expect(items.every((i) => i.ok)).toBe(true)
    const last = items.at(-1)
    expect(last?.ok && last.event).toBe('done')
  })

  it('an error answer whose body never ends is bounded by timeoutMs', async () => {
    // A given fetch that ignores the signal, answering headers and half a body.
    const fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{'))
        },
      })
      return new Response(body, { status: 503, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: 50 })
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    expect(items.map((i) => (i.ok ? i.event : [i.status, i.error.code, i.error.outcome]))).toEqual([[503, 'unreadable_answer', 'unknown']])
  }, 2000)

  it('a stream that says nothing for longer than timeoutMs has dropped, and is resumed after its last id', async () => {
    const seen: (string | undefined)[] = []
    const fetch = (async (_url: string | URL, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)['last-event-id'])
      const enc = new TextEncoder()
      const first = seen.length === 1
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`id: i-1.0\nevent: accepted\ndata: ${JSON.stringify({ interactionId: 'i-1', conversationId: 'c-1', clientRef: 'r-1', expiresAt: '2026-12-05T00:00:00Z' })}\n\n`))
          if (!first) {
            c.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ code: 'stream_timeout', message: 'x', outcome: 'unknown' })}\n\n`))
            c.close()
          }
          // The first stream then says nothing, and never closes.
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: 50 })
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    expect(items.map((i) => (i.ok ? i.event : i.error.code))).toEqual(['accepted', 'error'])
    expect(seen).toEqual([undefined, 'i-1.0'])
  })

  it('a caller who stops it gets one failure, outcome unknown, and nothing is sent again', async () => {
    const stop = new AbortController()
    let sent = 0
    const fetch = (async () => {
      sent++
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(`id: i-1.0\nevent: accepted\ndata: ${JSON.stringify({ interactionId: 'i-1', conversationId: 'c-1', clientRef: 'r-1', expiresAt: '2026-12-05T00:00:00Z' })}\n\n`))
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: 5_000 })
    const items: unknown[] = []
    for await (const i of client.agent.interactions.stream({ body: BODY }, { signal: stop.signal })) {
      items.push(i.ok ? i.event : { code: i.error.code, outcome: i.error.outcome })
      if (i.ok) stop.abort()
    }
    expect(items).toEqual(['accepted', { code: 'network_error', outcome: 'unknown' }])
    expect(sent).toBe(1)
  })

  it('no answer at all is a network_error, outcome unknown: the key repeats the call', async () => {
    const fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }))
    expect(items).toEqual([{ ok: false, status: 0, error: expect.objectContaining({ code: 'network_error', outcome: 'unknown' }) }])
  })

  it('the whole call never asks for a stream: stream: true is refused, and nothing is sent', async () => {
    let sent = 0
    const fetch = (async () => {
      sent++
      return new Response('{}', { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch })
    const r = await client.agent.interactions.create({ body: { ...BODY, stream: true } })
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'stream_needs_stream_call', outcome: 'failed' } })
    expect(sent).toBe(0)
  })
})
