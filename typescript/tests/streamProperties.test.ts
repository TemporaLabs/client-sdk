/**
 * What the stream reader and the streaming call hold for every input, not only the shared cases: the inputs are made
 * from a seed, so a failure names the seed that made it. The Python suite holds the same properties.
 */
import { createClient } from '../src/index'
import { readEvents } from '../src/stream'

const SEEDS = 300
const CUT_SEEDS = 40
const BOM = '\u{feff}'

/** A small seeded generator (mulberry32): the same seed makes the same stream. */
function random(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n: number) => Math.floor(next() * n)
  return { below, chance: (p: number) => next() < p, pick: <T>(xs: readonly T[]) => xs[below(xs.length)]! }
}
type Random = ReturnType<typeof random>

type Event = { event: string; id?: string; data: string }

// Characters the format treats specially, characters of two to four bytes, and ones that only look like line breaks.
const CHARS = ['a', 'Z', '0', ' ', ':', '{', '"', 'é', '中', '😀', '\u{2028}', '\u{85}', BOM, '\t'] as const
const word = (r: Random, max: number) => Array.from({ length: r.below(max) }, () => r.pick(CHARS)).join('')

/** A stream in the event-stream format, and the events a reader must find in it. */
function made(seed: number): { text: string; events: Event[] } {
  const r = random(seed)
  const events: Event[] = []
  let text = r.chance(0.2) ? BOM : ''
  let ended = ''
  const line = (s: string) => {
    // A lone CR followed by an empty line ended by LF would read as one CRLF, and lose that line.
    const end = r.pick(s === '' && ended === '\r' ? ['\r', '\r\n'] : ['\n', '\r\n', '\r'])
    text += s + end
    ended = end
  }
  const field = (name: string, value: string) => line(value.startsWith(' ') || r.chance(0.7) ? `${name}: ${value}` : `${name}:${value}`)
  const noise = () => {
    while (r.chance(0.2)) line(r.pick([':', `: ${word(r, 5)}`, 'retry: 100', 'unknown', `other: ${word(r, 5)}`]))
  }
  let id: string | undefined
  for (let n = r.below(5) + 1; n > 0; n--) {
    noise()
    const name = r.pick(['', 'delta', 'done', 'a b', 'é'])
    if (name !== '') field('event', name)
    if (r.chance(0.5)) field('id', (id = word(r, 4)))
    const data = Array.from({ length: r.below(3) + 1 }, () => word(r, 6))
    for (const d of data) {
      noise()
      field('data', d)
    }
    noise()
    line('')
    events.push({ event: name === '' ? 'message' : name, ...(id !== undefined ? { id } : {}), data: data.join('\n') })
  }
  return { text, events }
}

const bytesOf = (text: string) => new TextEncoder().encode(text)

/** The events read from `bytes` delivered in the pieces that `cuts` makes. */
async function read(bytes: Uint8Array, cuts: number[] = []): Promise<Event[]> {
  const at = [0, ...cuts, bytes.length]
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i + 1 < at.length; i++) c.enqueue(bytes.slice(at[i], at[i + 1]))
      c.close()
    },
  })
  const out: Event[] = []
  for await (const e of readEvents(body, 5_000, undefined)) out.push(e)
  return out
}

const seeds = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

describe('readEvents, for streams made from a seed', () => {
  it('reads every event as it was written, whatever the line endings, comments and unknown fields', async () => {
    for (const seed of seeds(SEEDS)) {
      const { text, events } = made(seed)
      expect({ seed, events: await read(bytesOf(text)) }).toEqual({ seed, events })
    }
  })

  it('reads the same events however the bytes are cut, mid-character and mid-line-ending included', async () => {
    for (const seed of seeds(CUT_SEEDS)) {
      const bytes = bytesOf(made(seed).text)
      const whole = await read(bytes)
      const everyByte = Array.from({ length: bytes.length - 1 }, (_, i) => i + 1)
      expect({ seed, events: await read(bytes, everyByte) }).toEqual({ seed, events: whole })
      for (const cut of everyByte) expect({ seed, cut, events: await read(bytes, [cut, cut]) }).toEqual({ seed, cut, events: whole })
    }
  })

  it('a body that ends anywhere yields only whole events: a prefix of those written', async () => {
    for (const seed of seeds(CUT_SEEDS)) {
      const { text, events } = made(seed)
      const bytes = bytesOf(text)
      for (let end = 0; end < bytes.length; end++) {
        const got = await read(bytes.slice(0, end))
        expect({ seed, end, events: got }).toEqual({ seed, end, events: events.slice(0, got.length) })
      }
    }
  })
})

const STARTED = { interactionId: 'i-1', conversationId: 'c-1', clientRef: 'r-1', expiresAt: '2026-12-05T00:00:00Z' }
const RESULT = { text: { value: 'ab', verified: false }, data: {} }
// One interaction, each event with an id of its own, so that a resume can name where it stopped.
const WIRE = [
  ['accepted', STARTED],
  ['delta', { text: 'a', message: 0 }],
  ['step', { step: 'tool_started', stepId: '0123456789abcdef', label: 'Working é' }],
  ['delta', { text: 'b', message: 0 }],
  ['done', { interaction: { ...STARTED, state: 'succeeded', policyRevision: null, result: RESULT } }],
].map(([event, data], n) => ({ id: `i-1.${n}`, event: event as string, text: `id: i-1.${n}\nevent: ${event as string}\ndata: ${JSON.stringify(data)}\n\n` }))

const BODY = { parts: [{ kind: 'text' as const, text: 'Hello?' }], idempotencyKey: 'k-1' }

/** The items and requests of one call against these bodies, one per request. */
async function call(bodyFor: (request: number, lastEventId: string | undefined) => Uint8Array) {
  const sent: (string | undefined)[] = []
  const fetch = (async (_url: string | URL, init?: RequestInit) => {
    sent.push((init?.headers as Record<string, string>)['last-event-id'])
    return new Response(new Uint8Array(bodyFor(sent.length, sent.at(-1))), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof globalThis.fetch
  const client = createClient({ baseUrl: 'https://api.example.com', fetch })
  const items: string[] = []
  for await (const i of client.agent_interaction_stream({ body: BODY })) items.push(i.ok ? i.event : i.error.code)
  return { items, sent }
}

describe('agent_interaction_stream, for every place a stream can break', () => {
  const bytes = bytesOf(WIRE.map((e) => e.text).join(''))
  const names = WIRE.map((e) => e.event)

  it('resumed after the last id it read, the caller sees each event once; with no id yet, one failure and no resend', async () => {
    for (let end = 0; end <= bytes.length; end++) {
      // The events wholly inside the first `end` bytes.
      let whole = 0
      for (let size = 0; whole < WIRE.length && (size += bytesOf(WIRE[whole]!.text).length) <= end; ) whole++
      const got = await call((request, lastEventId) => {
        if (request === 1) return bytes.slice(0, end)
        // The API opens a resumed stream with `accepted` again, then sends what follows the id.
        const from = WIRE.findIndex((e) => e.id === lastEventId) + 1
        return bytesOf([WIRE[0]!, ...WIRE.slice(Math.max(from, 1))].map((e) => e.text).join(''))
      })
      const expected =
        whole === 0 ? { items: ['network_error'], sent: [undefined] } : whole === WIRE.length ? { items: names, sent: [undefined] } : { items: names, sent: [undefined, WIRE[whole - 1]!.id] }
      expect({ end, ...got }).toEqual({ end, ...expected })
    }
  })

  it('whatever arrives, it ends with one last item and sends at most one resume', async () => {
    for (const seed of seeds(SEEDS)) {
      const r = random(seed)
      const junk = () => {
        const parts = Array.from({ length: r.below(8) }, () =>
          r.chance(0.6) ? r.pick(WIRE).text : r.pick([word(r, 12), '\n\n', 'data: {\n\n', 'event: delta\ndata: 1\n\n', 'id: x\nevent: done\n', '\r']),
        )
        const all = bytesOf(parts.join(''))
        return r.chance(0.3) ? all.slice(0, r.below(all.length + 1)) : all
      }
      const { items, sent } = await call(junk)
      const failures = items.flatMap((x, n) => (x === 'network_error' || x === 'unreadable_answer' ? [n] : []))
      const last = items.at(-1)
      expect({ seed, failures: failures.every((n) => n === items.length - 1) }).toEqual({ seed, failures: true })
      expect({ seed, ended: last === 'done' || last === 'error' || failures.length === 1 }).toEqual({ seed, ended: true })
      expect({ seed, dones: items.filter((x) => x === 'done').length <= 1, opens: items.filter((x) => x === 'accepted').length <= 1 }).toEqual({ seed, dones: true, opens: true })
      expect({ seed, requests: sent.length <= 2 }).toEqual({ seed, requests: true })
    }
  })
})
