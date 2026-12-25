import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkBundle, checkStep, checkSteps } from '../src/check'
import { checkPortfolioDeposit, checkPortfolioWithdrawal } from '../src/checkPortfolio'

// The caller's own input to the checks before signing, from cases/check-inputs.json, which the Python tests read too.
// Plain JavaScript and JSON reach these checks without the types, so the input is `any` here on purpose.
type Json = Record<string, any>
type Case = { case: string; check: string; base: string; admit: boolean; reason?: string; intent?: Json | null; drop?: string[]; steps?: unknown; step?: Json; payload?: Json; dropPayload?: string[] }
const fx = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'check-inputs.json'), 'utf8')) as { bases: Record<string, Json>; cases: Case[] }

const CHECKS: Record<string, (base: Json, steps: any, intent: any) => { ok: boolean; reason?: string }> = {
  checkStep: (_b, steps, intent) => checkStep(steps[0], intent),
  checkSteps: (_b, steps, intent) => checkSteps(steps, intent),
  checkBundle: (b, _s, intent) => checkBundle(b['request'], intent),
  checkPortfolioDeposit: (_b, steps, intent) => checkPortfolioDeposit(steps, intent),
  checkPortfolioWithdrawal: (_b, steps, intent) => checkPortfolioWithdrawal(steps, intent),
}

/** The base with the case's `step`, `payload` and `dropPayload` put on its first step. */
function baseOf(c: Case): Json {
  const base = JSON.parse(JSON.stringify(fx.bases[c.base]!)) as Json
  if (!c.step && !c.payload && !c.dropPayload) return base
  const first = (base['request']?.steps ?? base['steps'])[0] as Json
  Object.assign(first, c.step)
  Object.assign(first['payload'], c.payload)
  for (const k of c.dropPayload ?? []) delete first['payload'][k]
  return base
}

describe("the caller's own input: the shared cases (cases/check-inputs.json)", () => {
  it.each(fx.cases.map((c) => [c.case, c] as const))('%s', (_name, c) => {
    const base = baseOf(c)
    const intent = c.intent === null ? null : Object.fromEntries(Object.entries({ ...base['intent'], ...c.intent }).filter(([k]) => !c.drop?.includes(k)))
    const r = CHECKS[c.check]!(base, 'steps' in c ? c.steps : base['steps'], intent)
    expect({ ok: r.ok, reason: r.reason }).toEqual({ ok: c.admit, reason: c.reason })
  })
})

it.each([NaN, Infinity, undefined, BigInt(0), new Date(0)])('checkStep refuses a now of %s', (now) => {
  const { steps, intent } = fx.bases['vaultDeposit']!
  expect(checkStep(steps[0], { ...intent, now } as never)).toEqual({ ok: false, reason: 'now is not a finite number of milliseconds' })
})

it('checkBundle refuses a null request', () => expect(checkBundle(null as never, fx.bases['vaultBundle']!['intent'])).toEqual({ ok: false, reason: 'the request has no steps' }))

// JavaScript only: a list that goes to the wallet holds its entries and nothing else.
describe('a list with a field of its own or an inherited one, or with a gap', () => {
  const vault = fx.bases['vaultBundle']!
  const portfolio = fx.bases['portfolioWithdrawal']!
  const copy = (x: Json): Json => JSON.parse(JSON.stringify(x))
  const own = (l: unknown[]) => Object.assign([...l], { extra: '0x1' })
  const inherited = (l: unknown[]) => Object.setPrototypeOf([...l], Object.assign(Object.create(Array.prototype), { extra: '0x1' })) as unknown[]
  // A gap reads through to the prototype, so the entry is there to every check but is not the list's own.
  const gap = (l: unknown[]) => {
    const g = new Array(l.length) as unknown[]
    return Object.setPrototypeOf(g, Object.defineProperties(Object.create(Array.prototype), Object.fromEntries(l.map((v, i) => [i, { value: v }])))) as unknown[]
  }
  // As many fields as entries: one entry deleted, and one other field in its place.
  const swapped = (at: number) => (l: unknown[]) => {
    const g = own(l)
    delete g[at < 0 ? l.length + at : at]
    return g
  }
  const KINDS = [['its own field', own], ['an inherited field', inherited], ['a gap', gap], ['its first entry swapped for a field', swapped(0)], ['its last entry swapped for a field', swapped(-1)]] as const

  it.each(KINDS)("is refused as the bundle's stepIds and calls: %s", (_n, put) => {
    const request = copy(vault['request'])
    expect(checkBundle(request as never, vault['intent']).ok).toBe(true)
    expect(checkBundle({ ...request, bundle: { ...request['bundle'], stepIds: put(request['bundle'].stepIds) } } as never, vault['intent'])).toMatchObject({ ok: false, reason: expect.stringMatching(/stepIds/) })
    const sendCalls = { ...request['bundle'].sendCalls, calls: put(request['bundle'].sendCalls.calls) }
    expect(checkBundle({ ...request, bundle: { ...request['bundle'], sendCalls } } as never, vault['intent'])).toMatchObject({ ok: false, reason: expect.stringMatching(/one call per step/) })
  })
  it.each(KINDS)("is refused in a withdrawal's types and assets: %s", (_n, put) => {
    const at = (change: (typed: Json) => void) => {
      const steps = copy(portfolio['steps']) as Json[]
      change(steps[0]!['payload'].typedData)
      return checkPortfolioWithdrawal(steps as never, portfolio['intent'])
    }
    expect(at(() => {}).ok).toBe(true)
    expect(at((t) => (t['types'].Withdrawal = put(t['types'].Withdrawal)))).toMatchObject({ ok: false, step: 0, reason: expect.stringMatching(/not in the form/) })
    expect(at((t) => (t['types'].WithdrawalAsset = put(t['types'].WithdrawalAsset)))).toMatchObject({ ok: false, step: 0, reason: expect.stringMatching(/not in the form/) })
    expect(at((t) => (t['message'].assets = put(t['message'].assets)))).toMatchObject({ ok: false, step: 0, reason: expect.stringMatching(/not in the form/) })
  })
})

// JavaScript only: an inherited field is treated like an own `__proto__` key and any other unknown field.
describe('an inherited field', () => {
  const inherit = (o: Json) => Object.assign({}, JSON.parse(JSON.stringify(o).replace('{', '{"__proto__":{"extra":"0x1"},')))
  const own = (o: Json) => JSON.parse(JSON.stringify(o).replace('{', '{"__proto__":{"extra":"0x1"},'))
  const vault = fx.bases['vaultBundle']!
  const portfolio = fx.bases['portfolioWithdrawal']!
  const copy = (x: Json): Json => JSON.parse(JSON.stringify(x))

  it.each([['inherited', inherit], ['an own __proto__ key', own]])('is refused in a payload: %s', (_n, poison) => {
    const [step] = copy(vault['request'].steps) as Json[]
    expect(checkStep({ ...step, payload: poison(step!['payload']) } as never, vault['intent'])).toMatchObject({ ok: false, reason: expect.stringMatching(/payload/) })
    const steps = copy(portfolio['steps']) as Json[]
    steps[0]!['payload'] = poison(steps[0]!['payload'])
    expect(checkPortfolioWithdrawal(steps as never, portfolio['intent'])).toMatchObject({ ok: false, step: 0, reason: expect.stringMatching(/payload/) })
  })
  it.each([
    ['the bundle', (b: Json, p: (o: Json) => Json) => p(b)],
    ['its sendCalls', (b: Json, p: (o: Json) => Json) => ({ ...b, sendCalls: p(b['sendCalls']) })],
    ['a call', (b: Json, p: (o: Json) => Json) => ({ ...b, sendCalls: { ...b['sendCalls'], calls: b['sendCalls'].calls.map((c: Json, i: number) => (i ? c : p(c))) } })],
  ])('is refused in %s', (_n, put) => {
    for (const poison of [inherit, own]) {
      const request = copy(vault['request'])
      expect(checkBundle({ ...request, bundle: put(request['bundle'], poison) } as never, vault['intent']).ok).toBe(false)
    }
  })
  it.each(['typedData', 'domain', 'types', 'message'])("is refused in a withdrawal's %s", (where) => {
    for (const poison of [inherit, own]) {
      const steps = copy(portfolio['steps']) as Json[]
      const p = steps[0]!['payload']
      if (where === 'typedData') p.typedData = poison(p.typedData)
      else p.typedData[where] = poison(p.typedData[where])
      expect(checkPortfolioWithdrawal(steps as never, portfolio['intent'])).toMatchObject({ ok: false, step: 0 })
    }
  })
})

it.each([
  ['checkSteps', 'vaultDeposit'],
  ['checkPortfolioWithdrawal', 'portfolioWithdrawal'],
  ['checkPortfolioDeposit', 'portfolioDeposit'],
])('%s names the step it refuses for a chain too long to name', (check, base) => {
  const b = fx.bases[base]!
  // A step with nothing to sign yet: each check names its chain itself.
  const steps = b['steps'].map((s: Json, i: number) => (i === 0 ? { ...s, chainId: 'x'.repeat(1200), payload: undefined } : s))
  expect(CHECKS[check]!(b, steps, b['intent'])).toEqual({ ok: false, step: 0, reason: 'what was given cannot be read' })
})

describe('a check never throws', () => {
  // Read by every check, and nothing can be read from it.
  const throws = new Proxy([], { get: () => { throw new Error('read') } })
  it.each([
    ['checkStep', checkStep(throws as never, fx.bases['vaultDeposit']!['intent'])],
    ['checkSteps', checkSteps(throws as never, fx.bases['vaultDeposit']!['intent'])],
    ['checkBundle', checkBundle(throws as never, fx.bases['vaultBundle']!['intent'])],
    ['checkPortfolioWithdrawal', checkPortfolioWithdrawal(throws as never, fx.bases['portfolioWithdrawal']!['intent'])],
    ['checkPortfolioDeposit', checkPortfolioDeposit(throws as never, fx.bases['portfolioDeposit']!['intent'])],
  ])('%s refuses what throws when read', (_, r) => {
    expect(r).toMatchObject({ ok: false, reason: 'what was given cannot be read' })
  })

  // A value put in place of each part of a check's input, one part at a time.
  const nest = (list: boolean) => {
    let v: unknown = 'x'
    for (let i = 0; i < 100_000; i++) v = list ? [v] : { a: v }
    return v
  }
  const unreadable: [string, unknown][] = [
    ['objects nested deeply', nest(false)],
    ['lists nested deeply', nest(true)],
    ['an object with no text form', { toString: 1, valueOf: 1 }],
    ['a symbol', Symbol('x')],
    ['an object that throws when read', new Proxy({}, { get: () => { throw new Error('read') }, ownKeys: () => { throw new Error('keys') } })],
    ['a list with a null', [null]],
    ['a whole number too long to read', '9'.repeat(100_000)],
  ]
  const paths = (v: unknown, at: (string | number)[] = []): (string | number)[][] => [at, ...(typeof v === 'object' && v !== null ? Object.entries(v).flatMap(([k, x]) => paths(x, [...at, Array.isArray(v) ? Number(k) : k])) : [])]
  const put = (v: any, [k, ...rest]: (string | number)[], x: unknown): any => {
    if (k === undefined) return x
    const copy = Array.isArray(v) ? [...v] : { ...v }
    copy[k] = put(v[k], rest, x)
    return copy
  }
  const input = (b: Json) => ({ request: b['request'], steps: b['steps'], intent: b['intent'] })
  const NAMES: Record<string, string[]> = { vaultDeposit: ['checkStep', 'checkSteps'], vaultBundle: ['checkBundle'], portfolioWithdrawal: ['checkPortfolioWithdrawal'], portfolioDeposit: ['checkPortfolioDeposit'] }

  it.each(Object.entries(NAMES).flatMap(([b, checks]) => checks.flatMap((c) => unreadable.map(([n, v]) => [c, n, b, v] as const))))('%s: %s', (c, _n, b, v) => {
    const whole = input(fx.bases[b]!)
    const all = paths(whole).filter((p) => p.length > 1 || (p.length === 1 && p[0] !== 'request'))
    expect(all.length).toBeGreaterThan(10)
    for (const p of all) {
      const x = put(whole, p, v)
      if (c === 'checkStep' && !Array.isArray(x.steps)) continue
      const r = CHECKS[c]!(x, x.steps, x.intent)
      expect(typeof r.ok).toBe('boolean')
      if (!r.ok) expect(r.reason!.length).toBeLessThanOrEqual(1000)
    }
  })
})
