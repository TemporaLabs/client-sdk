import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkBundle, checkStep, checkSteps } from '../src/check'
import { checkPortfolioDeposit, checkPortfolioWithdrawal } from '../src/checkPortfolio'

// The caller's own input to the checks before signing, from cases/check-inputs.json, which the Python tests read too.
// Plain JavaScript and JSON reach these checks without the types, so the input is `any` here on purpose.
type Json = Record<string, any>
type Case = { case: string; check: string; base: string; admit: boolean; reason?: string; intent?: Json; drop?: string[]; steps?: unknown }
const fx = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'check-inputs.json'), 'utf8')) as { bases: Record<string, Json>; cases: Case[] }

const CHECKS: Record<string, (base: Json, steps: any, intent: any) => { ok: boolean; reason?: string }> = {
  checkStep: (_b, steps, intent) => checkStep(steps[0], intent),
  checkSteps: (_b, steps, intent) => checkSteps(steps, intent),
  checkBundle: (b, _s, intent) => checkBundle(b['request'], intent),
  checkPortfolioDeposit: (_b, steps, intent) => checkPortfolioDeposit(steps, intent),
  checkPortfolioWithdrawal: (_b, steps, intent) => checkPortfolioWithdrawal(steps, intent),
}

describe("the caller's own input: the shared cases (cases/check-inputs.json)", () => {
  it.each(fx.cases.map((c) => [c.case, c] as const))('%s', (_name, c) => {
    const base = fx.bases[c.base]!
    const intent = Object.fromEntries(Object.entries({ ...base['intent'], ...c.intent }).filter(([k]) => !c.drop?.includes(k)))
    const r = CHECKS[c.check]!(base, 'steps' in c ? c.steps : base['steps'], intent)
    expect({ ok: r.ok, reason: r.reason }).toEqual({ ok: c.admit, reason: c.reason })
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
