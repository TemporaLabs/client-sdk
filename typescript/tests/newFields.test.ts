// A later API version may add an optional field to an answer or to a request. This client keeps one it does not know in
// an answer, and sends one it is given. python/tests/test_new_fields.py says the same.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transformSync } from '@swc/core'
import { createClient } from '../src'
import type { ApiError, Client } from '../src'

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

// The fields the API added in 0.2.8. python/tests/test_new_fields.py says the same.
const EARLIER = 'req_0123456789abcdef'
const CODE = 'aZ09-_'.repeat(3)
const errorOf = (satisfy: object): ApiError => ({ code: 'gate_failed', message: 'x.', outcome: 'refused', gates: [{ id: 'stand-aside', satisfy }] }) as ApiError
const listed = (more: object = {}) => errorOf({ kind: 'acknowledge', field: 'acknowledgedRequestIds', requestIds: [EARLIER], ...more })

function deposits(status: number, body: unknown) {
  const sent: unknown[] = []
  const fetch = async (_: unknown, init?: RequestInit) => (sent.push(init?.body && JSON.parse(init.body as string)), new Response(JSON.stringify(body), { status }))
  return { sent, client: createClient({ baseUrl: 'https://api.example.com', clientKey: 'k', ownerToken: 't', fetch: fetch as typeof globalThis.fetch }) }
}

describe('confirmationCode', () => {
  const asks = { ...accepted, result: { ...accepted.result, confirmationCode: CODE } }
  it('is read from a reply and sent back unchanged', async () => {
    const c = client(JSON.stringify(asks))
    const r = await c.interactions.get({ path: { interactionId: asks.interactionId } })
    if (!r.ok) throw new Error(r.error.message)
    const confirmationCode: string | undefined = r.body.result?.confirmationCode
    expect(confirmationCode).toBe(CODE)
    const body = { ...BODY, conversationId: '00000000-0000-4000-8000-000000000000', confirmationCode: CODE }
    await c.interactions.create({ body })
    expect(c.sent).toEqual([body])
  })
  it("is read from a stream's last event", async () => {
    const c = client(`id: ${asks.interactionId}.1\nevent: done\ndata: ${JSON.stringify({ interaction: asks })}\n\n`, 'text/event-stream')
    const items: unknown[] = []
    for await (const item of c.interactions.stream({ body: BODY })) items.push(item)
    expect(items).toMatchObject([{ ok: true, event: 'done', data: { interaction: { result: { confirmationCode: CODE } } } }])
  })
})

describe('acknowledgedRequestIds', () => {
  const body = { product: 'example-product' }
  it('is sent only when the caller gives it, even after a refusal that asks for it', async () => {
    const { sent, client: c } = deposits(409, { error: listed() })
    for (const b of [body, body, { ...body, acknowledgedRequestIds: [EARLIER] }]) {
      expect(await c.deposits.prepare({ body: b })).toMatchObject({ ok: false, error: { gates: [{ satisfy: { kind: 'acknowledge', requestIds: [EARLIER] } }] } })
    }
    expect(sent).toEqual([body, body, { ...body, acknowledgedRequestIds: [EARLIER] }])
  })
})

describe('the example for an earlier request, in docs/requests-and-steps.md', () => {
  const page = readFileSync(join(__dirname, '..', '..', 'docs', 'requests-and-steps.md'), 'utf8')
  const block = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes('function afterTelling'))!
  const js = transformSync(block.replace(/^import .*$/gm, '').replace('export async', 'async'), { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }).code
  type Ask = (earlier: unknown[], olderOnesToo: boolean) => Promise<boolean>
  const afterTelling = (ask: Ask) => new Function('askOwner', `${js}\nreturn afterTelling`)(ask) as (c: Client, body: object, e: ApiError) => Promise<unknown>
  const amount = { kind: 'usd', value: '250' }
  const cases = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'answers.json'), 'utf8')) as { schemas: { Request: { accept: object[] } } }
  const reads = () => deposits(200, { ...cases.schemas.Request.accept[0], requestId: EARLIER, chose: { product: 'example-product', amount } }).client
  const body = { product: 'example-product', amount }

  it.each([[true, {}], [true, { more: true }], [false, {}]])('asks the owner, who says %s, and tells them of older ones %j', async (answer, more) => {
    const asked: unknown[] = []
    const next = await afterTelling(async (...a) => (asked.push(a), answer))(reads(), body, listed(more))
    expect(asked).toEqual([[[{ requestId: EARLIER, amount }], 'more' in more]])
    expect(next).toEqual(answer ? { ...body, acknowledgedRequestIds: [EARLIER] } : undefined)
  })
  it('sends nothing when an earlier request cannot be read, or the refusal is another one', async () => {
    const ask = async () => { throw new Error('asked') }
    expect(await afterTelling(ask)(deposits(404, { error: { code: 'not_found', message: 'x.', outcome: 'refused' } }).client, body, listed())).toBeUndefined()
    expect(await afterTelling(ask)(reads(), body, errorOf({ kind: 'wait' }))).toBeUndefined()
  })
  it('leaves the field out when none is left', async () => {
    const none = errorOf({ kind: 'acknowledge', field: 'acknowledgedRequestIds', requestIds: [] })
    expect(await afterTelling(async () => false)(reads(), { ...body, acknowledgedRequestIds: [EARLIER] }, none)).toEqual(body)
  })
})
