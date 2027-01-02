import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createClient } from '../src/index'
import { MAX_EVENT_CHARS, readEvents } from '../src/stream'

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
    ['an id that cannot be a header', 'i-1\n7', 0],
    ['no answer', 'i-1.7', 1],
  ])('a resume the caller starts that fails before any answer is unknown: %s', async (_, lastEventId, sent) => {
    const s = stub([])
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: s.fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }, { lastEventId }))
    expect(items).toMatchObject([{ ok: false, status: 0, error: { outcome: 'unknown', message: expect.stringMatching(/^The interaction had already started: read it by its id/) } }])
    expect(s.seen).toHaveLength(sent)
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

  it('reading a long stream keeps at most one listener on the caller\'s signal, and none once it ends', async () => {
    const signal = new AbortController().signal
    let left = 200
    let most = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        most = Math.max(most, getEventListeners(signal, 'abort').length)
        if (left-- === 0) return c.close()
        c.enqueue(new TextEncoder().encode(`data: ${left}\n\n`))
      },
    })
    expect(await collect(readEvents(body, 5_000, signal))).toHaveLength(200)
    expect(most).toBeLessThanOrEqual(1)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('a stream left early, or one that drops, leaves no listener on the caller\'s signal', async () => {
    const signal = new AbortController().signal
    const one = () => new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('data: 1\n\n')) })
    for await (const _ of readEvents(one(), 5_000, signal)) break
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    await expect(collect(readEvents(one(), 20, signal))).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('a caller who stops it while it waits for the next event is answered at once', async () => {
    const stop = new AbortController()
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('data: 1\n\n')) })
    const it = readEvents(body, 60_000, stop.signal)
    expect((await it.next()).value).toMatchObject({ data: '1' })
    const next = it.next()
    setTimeout(() => stop.abort(new Error('enough')), 5)
    await expect(next).rejects.toThrow('enough')
  })

  it.each(['the timeout', 'the caller'])('an error answer whose body never ends is cancelled when %s stops the wait', async (who) => {
    const stop = new AbortController()
    let cancelled = 0
    let sentWith: AbortSignal | undefined
    // A given fetch that ignores the signal, so only the client can let the body go.
    const fetch = (async (_: unknown, init: RequestInit) => {
      sentWith = init.signal!
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode('{"error":')),
        cancel: () => void cancelled++,
      })
      if (who === 'the caller') setTimeout(() => stop.abort(), 5)
      return new Response(body, { status: 503, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: who === 'the caller' ? 5_000 : 30 })
    const items = await collect(client.agent.interactions.stream({ body: BODY }, { signal: stop.signal }))
    expect(items).toMatchObject([{ ok: false, status: 503, error: { code: 'unreadable_answer', outcome: 'unknown' } }])
    expect(cancelled).toBe(1)
    expect(getEventListeners(sentWith!, 'abort')).toHaveLength(0)
  })

  it('an error answer is read whole, however its bytes are cut, and leaves no listener', async () => {
    let sentWith: AbortSignal | undefined
    const bytes = new TextEncoder().encode(JSON.stringify({ error: { code: 'rate_limited', message: 'trop de requêtes 😀', outcome: 'failed' } }))
    const fetch = (async (_: unknown, init: RequestInit) => {
      sentWith = init.signal!
      let at = 0
      const body = new ReadableStream<Uint8Array>({
        pull: (c) => (at < bytes.length ? c.enqueue(bytes.slice(at, ++at)) : c.close()),
      })
      return new Response(body, { status: 429, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch })
    const items = await collect(client.agent.interactions.stream({ body: BODY }, { signal: new AbortController().signal }))
    expect(items).toMatchObject([{ ok: false, status: 429, error: { code: 'rate_limited', message: 'trop de requêtes 😀' } }])
    expect(getEventListeners(sentWith!, 'abort')).toHaveLength(0)
  })

  it.each([
    ['no body', undefined],
    ['a body that is not a web stream', { pipe: () => {} }],
  ])('an error answer from a given fetch with json() and %s is still read', async (_, body) => {
    const error = { code: 'rate_limited', message: 'x', outcome: 'failed' }
    const fetch = (async () => ({ ok: false, status: 429, headers: new Headers(), body, json: async () => ({ error }) })) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch })
    expect(await collect(client.agent.interactions.stream({ body: BODY }))).toMatchObject([{ ok: false, status: 429, error }])
  })

  it.each([
    ['its body is already being read', () => {
      const res = new Response('{}', { status: 429, headers: { 'retry-after': '7' } })
      res.body!.getReader()
      return res
    }],
    ['its json() throws at once', () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '7' }), json: () => { throw new Error('no body') } })],
  ])('an error answer from a given fetch keeps its status when %s', async (_, answer) => {
    const client = createClient({ baseUrl: 'https://api.example.com', fetch: (async () => answer()) as unknown as typeof globalThis.fetch })
    expect(await collect(client.agent.interactions.stream({ body: BODY }))).toMatchObject([
      { ok: false, status: 429, retryAfter: 7, error: { code: 'unreadable_answer', outcome: 'unknown' } },
    ])
  })

  it('an error answer whose json() never settles is bounded by timeoutMs', async () => {
    const fetch = (async () => ({ ok: false, status: 503, headers: new Headers(), json: () => new Promise(() => {}) })) as unknown as typeof globalThis.fetch
    const client = createClient({ baseUrl: 'https://api.example.com', fetch, timeoutMs: 30 })
    expect(await collect(client.agent.interactions.stream({ body: BODY }))).toMatchObject([{ ok: false, status: 503, error: { code: 'unreadable_answer', outcome: 'unknown' } }])
  })
})

describe('the longest event a stream may carry', () => {
  const ACCEPTED = 'id: i-1.0\nevent: accepted\ndata: {"interactionId": "i-1", "conversationId": "c-1", "clientRef": "r-1", "expiresAt": "2026-12-05T00:00:00Z"}\n\n'
  const MIB = 1024 * 1024
  /** A client whose one answer is `head`, then `piece` over and over, `count` times, then `tail`; and how many pieces were read. */
  const long = (status: number, head: string, piece: string, count: number, tail = '') => {
    const seen = { calls: 0, pieces: 0 }
    const [h, p, t] = [head, piece, tail].map((x) => new TextEncoder().encode(x)) as [Uint8Array, Uint8Array, Uint8Array]
    const fetch = (async () => {
      seen.calls++
      let at = -1
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          at++
          if (at === 0) return c.enqueue(h)
          if (at <= count) return (seen.pieces++, c.enqueue(p))
          c.enqueue(t)
          c.close()
        },
      })
      return new Response(body, { status, headers: { 'content-type': status === 200 ? 'text/event-stream' : 'application/json' } })
    }) as unknown as typeof globalThis.fetch
    return { seen, client: createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', fetch }) }
  }
  const tooLong = { ok: false, status: 200, error: { code: 'unreadable_answer', outcome: 'unknown', message: expect.stringContaining('longer than this client reads') } }

  it.each<[string, string, string, number?]>([
    ['one line that never ends', 'event: delta\ndata: ', 'x'.repeat(MIB)],
    ['data lines with no blank line after them', 'event: delta\n', `data: ${'x'.repeat(MIB)}\n`],
    ['a data line and an open line, each under it alone', `event: delta\ndata: ${'x'.repeat(10 * MIB)}\ndata: `, 'x'.repeat(MIB), 10],
    ['an event that arrives in one piece', '', `event: delta\ndata: {"message": 0, "text": "${'x'.repeat(MAX_EVENT_CHARS)}"}\n\n`],
  ])('stops at %s, and does not ask again', async (_, head, piece, count = 20) => {
    const s = long(200, ACCEPTED + head, piece, count)
    expect(await collect(s.client.agent.interactions.stream({ body: BODY }))).toMatchObject([{ ok: true, event: 'accepted' }, tooLong])
    expect(s.seen.calls).toBe(1)
    expect(s.seen.pieces).toBeLessThan(MAX_EVENT_CHARS / MIB + 4)
  })

  it('reads an event just under it, and any number of shorter ones', async () => {
    const text = 'x'.repeat(MIB)
    const under = long(200, `${ACCEPTED}event: delta\ndata: {"message": 0, "text": "`, text, MAX_EVENT_CHARS / MIB - 1, '"}\n\n')
    expect((await collect(under.client.agent.interactions.stream({ body: BODY })))[1]).toMatchObject({ ok: true, event: 'delta' })
    // Each piece ends inside a line.
    const open = 'event: delta\ndata: {"message": 0, "text": "'
    const many = long(200, `${ACCEPTED}: ${text}\n${open}`, `${text}"}\n\n: ${text}\n${open}${text}`, 19, '"}\n\n')
    expect((await collect(many.client.agent.interactions.stream({ body: BODY }))).filter((e) => e.ok && e.event === 'delta')).toHaveLength(40)
  })

  it('is the length the docs give', () => expect(MAX_EVENT_CHARS).toBe(16_777_216))

  // An event's length is its lines', without their line breaks.
  it.each([['in one piece', 1], ['in two', 2]])('reads an event of exactly it, and stops at one character more: %s', async (_, parts) => {
    const start = 'data: {"message": 0, "text": "'
    const name = 'event: delta'
    const left = MAX_EVENT_CHARS - name.length - start.length - 2
    for (const [more, second] of [[0, { ok: true, event: 'delta' }], [1, tooLong]] as const) {
      const whole = `${name}\n${start}${'x'.repeat(left + more)}"}\n\n`
      // In two, the first piece holds the whole line and not its line break.
      const at = parts === 1 ? whole.length : whole.length - 2
      const s = long(200, ACCEPTED, whole.slice(0, at), 1, whole.slice(at))
      expect((await collect(s.client.agent.interactions.stream({ body: BODY })))[1]).toMatchObject(second)
    }
  })

  it('stops reading an error answer longer than it', async () => {
    const s = long(503, '{"error": {"code": "agent_busy", "outcome": "refused", "message": "', 'x'.repeat(MIB), 20, '"}}')
    expect(await collect(s.client.agent.interactions.stream({ body: BODY }))).toMatchObject([{ ok: false, status: 503, error: { code: 'unreadable_answer', outcome: 'unknown' } }])
    expect(s.seen.pieces).toBeLessThan(MAX_EVENT_CHARS / MIB + 4)
  })
})

it('takes a null lastEventId as none', async () => {
  const s = stub([{ status: 409, contentType: 'application/json', body: '{"error": {"code": "agent_interaction_in_progress", "message": "x", "outcome": "refused"}}' }])
  const client = createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', fetch: s.fetch })
  expect(await collect(client.agent.interactions.stream({ body: BODY }, { lastEventId: null }))).toMatchObject([{ ok: false, error: { outcome: 'refused', message: 'x' } }])
  expect(s.seen[0]!.headers).not.toHaveProperty('last-event-id')
})
