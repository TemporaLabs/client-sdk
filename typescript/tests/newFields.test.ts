// A later API version may add an optional field to an answer or to a request. This client keeps one it does not know in
// an answer, and sends one it is given. python/tests/test_new_fields.py says the same.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '../src'

type Interaction = { interactionId: string; state: string; result?: Record<string, unknown> }
const accepted = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'answers.json'), 'utf8')) as {
  schemas: { AgentInteraction: { accept: Interaction[] } }
}).schemas.AgentInteraction.accept.find((i) => i.state === 'succeeded')!
const NEW = 'aZ09-_'.repeat(20)
const answer = { ...accepted, newField: NEW, result: { ...accepted.result, newField: NEW } }
const BODY = { parts: [{ kind: 'text' as const, text: 'hi' }], idempotencyKey: 'k-1', newField: NEW }

function client(text: string, type = 'application/json') {
  const sent: unknown[] = []
  const fetch = async (_: unknown, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(init.body as string))
    return new Response(text, { status: 200, headers: { 'content-type': type } })
  }
  return { sent, interactions: createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', fetch: fetch as typeof globalThis.fetch }).agent.interactions }
}

describe('a field this client does not know', () => {
  it('is kept in an answer', async () => {
    const r = await client(JSON.stringify(answer)).interactions.get({ path: { interactionId: answer.interactionId } })
    expect(r).toMatchObject({ ok: true, body: { newField: NEW, result: { newField: NEW } } })
  })
  it('is kept in the last event of a stream', async () => {
    const c = client(`id: ${answer.interactionId}.1\nevent: done\ndata: ${JSON.stringify({ interaction: answer })}\n\n`, 'text/event-stream')
    const items: unknown[] = []
    for await (const item of c.interactions.stream({ body: BODY })) items.push(item)
    expect(items).toMatchObject([{ ok: true, event: 'done', data: { interaction: { newField: NEW, result: { newField: NEW } } } }])
    expect(c.sent).toEqual([{ ...BODY, stream: true }])
  })
  it('is sent as given in a request', async () => {
    const c = client(JSON.stringify(answer))
    expect((await c.interactions.create({ body: BODY })).ok).toBe(true)
    expect(c.sent).toEqual([BODY])
  })
})
