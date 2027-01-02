import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transformSync } from '@swc/core'
import { createClient } from '../src/index'
import { checkPortfolioWithdrawal } from '../src/checkPortfolio'

// The loop in docs/requests-and-steps.md, run as it is written there: its imports are dropped and what it declares is given.
const page = readFileSync(join(__dirname, '..', '..', 'docs', 'requests-and-steps.md'), 'utf8')
const block = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes('function stepToDo'))!
const plain = block.replace(/^import .*$/gm, '').replace('https://<api origin>', 'https://api.example')
// Wrapped in a function, since the loop awaits.
const js = transformSync(`async function page() {\n${plain}\n}`, { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } }).code
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<void>
const loop = new AsyncFunction('createClient', 'requireEnv', 'token', 'wallet', 'ownerRefused', 'checkBeforeSigning', 'request', 'console', `${js}\nreturn page()`)

const FEE = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'answers.json'), 'utf8')).schemas.GasFee.accept[0]
const LATER = new Date(Date.now() + 600_000).toISOString()
const PAST = '2020-01-01T00:00:00.000Z'
const HASH = `0x${'ab'.repeat(32)}`
const transaction = (over: object = {}) => ({ stepId: 's1', kind: 'send_transaction', state: 'ready', chainId: 'eip155:8453', checks: [], payload: { generation: 1, expiresAt: LATER, to: `0x${'ab'.repeat(20)}`, data: '0x6e553f6501', value: '0' }, ...over })
const request = (steps: object[], next: object) => ({ requestId: 'req_0123456789abcdef', action: 'deposit', state: 'requires_action', chose: { product: 'p-x' }, expiresAt: LATER, steps, next })
const wait = { kind: 'wait', retryAfterMs: 1000, until: LATER }
const send = { kind: 'send', stepId: 's1', generation: 1 }
const handBack = (stepId: string) => ({ kind: 'hand_back', stepId, reason: 'It may have gone out.' })

type Report = { stepId: string; attemptId: string; broadcast: string }
type Options = {
  check?: (steps: any, signed: readonly unknown[]) => unknown
  /** What the API answers to a report; by default the request with the report on its step. */
  report?: (r: Report, shown: any) => { status: number; body: unknown } | 'lost'
  /** What the wallet fails with when asked to send. */
  fails?: unknown
}

/** `did` is what the wallet did; `all` has the reports to the API too, in order. */
async function run(first: any, answers: unknown[], { check = () => ({ ok: true }), report, fails }: Options = {}) {
  const did: string[] = []
  const sent: unknown[] = []
  const all: string[] = []
  const wallets = (what: string) => (did.push(what), all.push(what))
  const attemptIds: string[] = []
  let now = first
  const fetch = (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body)
    if (body.kind !== 'attempt') {
      if (body.kind === 'transaction') all.push('hash')
      now = answers.length > 1 ? answers.shift() : answers[0]
      return new Response(JSON.stringify(now), { status: 200 })
    }
    const stepId = String(url).split('/').pop()!
    all.push(body.broadcast)
    attemptIds.push(body.attemptId)
    const shown = { ...now, steps: now.steps.map((s: any) => (s.stepId === stepId ? { ...s, attemptId: body.attemptId, broadcast: body.broadcast } : s)), next: body.broadcast === 'unknown' ? handBack(stepId) : now.next }
    const answer = report?.({ stepId, ...body }, shown) ?? { status: 200, body: shown }
    if (answer === 'lost') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(answer.body), { status: answer.status })
  }) as unknown as typeof globalThis.fetch
  const wallet = {
    switchChain: async () => {},
    personalSignRaw: async () => (wallets('sign'), '0x00'),
    signTypedData: async (t: any) => (wallets(`sign ${t.message.assets[0].amountRaw}`), `0x${'00'.repeat(65)}`),
    sendTransaction: async (tx: unknown) => {
      wallets('send')
      sent.push(tx)
      if (fails !== undefined) throw fails
      return HASH
    },
  }
  let refused: string | undefined
  await loop((o: object) => createClient({ ...o, fetch } as never), () => 'ck', 't', wallet, (e: any) => e?.code === 4001, check, first, { error: () => {} }).catch((e: Error) => (refused = e.message))
  return { did, sent, all, attemptIds, refused }
}

describe('the loop in docs/requests-and-steps.md', () => {
  it('sends a transaction the API asks to send, once', async () => {
    expect((await run(request([transaction()], send), [request([transaction({ state: 'confirming' })], wait)])).did).toEqual(['send'])
  })

  it('gives the wallet the to, data and value alone, whatever else the step carries', async () => {
    const { to, data, value } = transaction().payload
    const step = transaction({ later: { gas: '0x1' }, fee: FEE })
    expect((await run(request([step], send), [request([transaction({ state: 'confirming' })], wait)])).sent).toEqual([{ to, data, value }])
  })

  it('sends an approval, then the deposit', async () => {
    const approve = transaction({ payload: { ...transaction().payload, to: `0x${'33'.repeat(20)}`, data: '0x095ea7b301' } })
    const landed = { ...approve, state: 'landed' }
    const second = request([landed, transaction({ stepId: 's2' })], { ...send, stepId: 's2' })
    expect((await run(request([approve, transaction({ stepId: 's2', state: 'waiting' })], send), [second, request([landed, transaction({ stepId: 's2', state: 'confirming' })], wait)])).did).toEqual(['send', 'send'])
  })

  it.each([
    ['the wallet may have sent it: ready, and next is hand_back', request([transaction({ broadcast: 'unknown' })], { kind: 'hand_back', stepId: 's1', reason: 'It may have gone out.' })],
    ['its hash is held and not read yet: ready, and next is wait', request([transaction({ verification: { lastLook: 'unreadable' } })], wait)],
    ['its payload ran out', request([transaction({ payload: { ...transaction().payload, expiresAt: PAST } })], send)],
    ['next is a kind this code does not know', request([transaction()], { kind: 'later_kind', stepId: 's1' })],
    ['next asks to sign what is a transaction', request([transaction()], { kind: 'sign', stepIds: ['s1'] })],
  ])('sends nothing when %s', async (_n, first) => {
    expect((await run(first, [first])).did).toEqual([])
  })

  it.each([
    ['hand_back', request([transaction({ broadcast: 'unknown' })], { kind: 'hand_back', stepId: 's1', reason: 'It may have gone out.' })],
    ['wait, its hash not read yet', request([transaction({ verification: { lastLook: 'unreadable' } })], wait)],
    ['send again', request([transaction()], send)],
    ['send again, with a new generation', request([transaction({ payload: { ...transaction().payload, generation: 2 } })], { ...send, generation: 2 })],
    ['send, the same transaction as another step', request([transaction({ stepId: 's2' })], { ...send, stepId: 's2' })],
    ['send, another amount to the same function as another step', request([transaction({ stepId: 's2', payload: { ...transaction().payload, data: '0x6e553f6502' } })], { ...send, stepId: 's2' })],
    ['send, its address in another letter case', request([transaction({ stepId: 's2', payload: { ...transaction().payload, to: `0x${'AB'.repeat(20)}` } })], { ...send, stepId: 's2' })],
  ])('never sends a second time when the answer to a send is ready with next: %s', async (_n, answer) => {
    expect((await run(request([transaction()], send), [answer])).did).toEqual(['send'])
  })

  const confirming = request([transaction({ state: 'confirming' })], wait)
  const error = (status: number, outcome: string, code: string) => ({ status, body: { error: { code, message: 'No.', outcome } } })

  it('reports the attempt, then sends, then hands back the hash', async () => {
    const r = await run(request([transaction()], send), [confirming])
    expect(r.all).toEqual(['unknown', 'send', 'hash'])
  })

  it.each([
    ['is refused', () => error(400, 'refused', 'invalid_input'), ['unknown']],
    ['fails twice', () => error(503, 'failed', 'unavailable'), ['unknown', 'unknown']],
    ['gets no answer twice', () => 'lost' as const, ['unknown', 'unknown']],
    ['is answered without it on the step', () => ({ status: 200, body: request([transaction()], send) }), ['unknown', 'declined']],
    ['is answered with the request no longer asking for action', (shown: any) => ({ status: 200, body: { ...shown, state: 'processing' } }), ['unknown', 'declined']],
    ['is answered with the step already sending', (shown: any) => ({ status: 200, body: { ...shown, steps: shown.steps.map((s: any) => ({ ...s, state: 'sending' })) } }), ['unknown', 'declined']],
    ['is answered with the step but nothing to send', (shown: any) => ({ status: 200, body: { ...shown, steps: shown.steps.map(({ payload: _p, ...s }: any) => s) } }), ['unknown', 'declined']],
    ['is answered with another payload on the step', (shown: any) => ({ status: 200, body: { ...shown, steps: shown.steps.map((s: any) => ({ ...s, payload: { ...s.payload, generation: s.payload.generation + 1 } })) } }), ['unknown', 'declined']],
    ['is answered with another attempt on the step', () => ({ status: 200, body: request([transaction({ attemptId: 'other', broadcast: 'unknown' })], handBack('s1')) }), ['unknown', 'declined']],
  ])('never opens the wallet when the report %s', async (_n, report, all) => {
    const r = await run(request([transaction()], send), [confirming], { report: (_r, shown) => report(shown) })
    expect(r.all).toEqual(all)
    expect(new Set(r.attemptIds).size).toBe(1)
  })

  it('repeats a report that got no answer, under the same attemptId, then sends', async () => {
    let lost = 0
    const r = await run(request([transaction()], send), [confirming], { report: (_r, shown) => (lost++ === 0 ? 'lost' : { status: 200, body: shown }) })
    expect(r.all).toEqual(['unknown', 'unknown', 'send', 'hash'])
    expect(new Set(r.attemptIds).size).toBe(1)
  })

  it("takes its own attempt back when the owner refuses, and doesn't ask again by itself", async () => {
    const r = await run(request([transaction()], send), [confirming], { fails: { code: 4001 } })
    expect(r.all).toEqual(['unknown', 'send', 'declined'])
    expect(new Set(r.attemptIds).size).toBe(1)
  })

  it.each([['a timeout', new Error('timed out')], ['another code', { code: -32000 }], ['nothing', null]])('leaves the attempt unknown when the wallet fails with %s', async (_n, fails) => {
    expect((await run(request([transaction()], send), [confirming], { fails })).all).toEqual(['unknown', 'send'])
  })

  it('names each attempt anew', async () => {
    const approve = transaction({ payload: { ...transaction().payload, to: `0x${'33'.repeat(20)}`, data: '0x095ea7b301' } })
    const second = request([{ ...approve, state: 'landed' }, transaction({ stepId: 's2' })], { ...send, stepId: 's2' })
    const r = await run(request([approve], send), [second, confirming])
    expect(r.all).toEqual(['unknown', 'send', 'hash', 'unknown', 'send', 'hash'])
    expect(new Set(r.attemptIds).size).toBe(2)
  })

  it('signs one enrolment, whatever step or generation asks for another', async () => {
    const enrol = (over: object, generation: number) => ({ stepId: 's1', kind: 'sign_message', purpose: 'enrol', state: 'ready', chainId: 'eip155:8453', checks: [], payload: { generation, expiresAt: LATER, bytes: `0x${'cd'.repeat(32)}` }, ...over })
    const again = request([enrol({}, 2)], { kind: 'sign_again', stepId: 's1', generation: 2, reason: 'It ran out.' })
    const other = request([enrol({ stepId: 's2' }, 1)], { kind: 'sign', stepIds: ['s2'] })
    for (const answer of [again, other]) expect((await run(request([enrol({}, 1)], { kind: 'sign', stepIds: ['s1'] }), [answer])).did).toEqual(['sign'])
  })

  // A portfolio withdrawal, with the check the page names and the intent it describes.
  const fx = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'withdrawal-in-turns.json'), 'utf8')) as { intent: any; cases: { case: string; steps: any[] }[] }
  const soon = Math.floor(Date.now() / 1000) + 600
  const shown = (part: string, state: string[]) =>
    fx.cases.find((c) => c.case.includes(part))!.steps.map((s: any, i: number) => {
      const t = s.payload && structuredClone(s.payload.typedData)
      if (t) t.message.expiresAt = soon
      return { stepId: `s${i + 1}`, state: state[i], checks: [], manifest: { index: i, of: state.length }, ...s, ...(t ? { payload: { generation: 1, expiresAt: LATER, typedData: t } } : {}) }
    })
  const withdrawal = (part: string, state: string[], next: object) => ({ ...request(shown(part, state), next), action: 'withdraw' })
  const check = (steps: any, signed: readonly unknown[]) => checkPortfolioWithdrawal(steps, { ...fx.intent, now: Date.now(), signed })
  const sign = (id: string) => ({ kind: 'sign', stepIds: [id] })

  it('signs three batches in turns', async () => {
    const first = withdrawal('before the first signature', ['ready', 'waiting', 'waiting'], sign('s1'))
    const second = withdrawal('before the second', ['running', 'ready', 'waiting'], sign('s2'))
    const third = withdrawal('before the last', ['completed', 'completed', 'ready'], sign('s3'))
    expect(await run(first, [second, third, { ...third, next: wait }], { check })).toMatchObject({ did: ['sign 40', 'sign 30', 'sign 30'], sent: [], refused: undefined })
  })

  it('refuses, before a second signature, a new batch in place of the signed one', async () => {
    const whole = shown('one authorization in two steps', ['ready', 'ready']).slice(0, 1)
    const first = { ...withdrawal('in place of a signed one', ['ready'], sign('s1')), steps: whole }
    const other = withdrawal('shown smaller with no payload', ['completed', 'ready'], sign('s2'))
    const r = await run(first, [other], { check })
    expect(r.did).toEqual(['sign 100'])
    expect(r.refused).toMatch(/already signed for this request counts/)
  })
})
