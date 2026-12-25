import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkPortfolioWithdrawal } from '../src/checkPortfolio'

// A withdrawal signed in turns, from cases/withdrawal-in-turns.json, which the Python tests read too.
type Case = { case: string; steps: any; intent: Record<string, unknown>; admit: boolean; reason?: string; without?: string; pending?: number[] }
const fx = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'withdrawal-in-turns.json'), 'utf8')) as { intent: any; cases: Case[] }

describe('a withdrawal signed in turns: the shared cases (cases/withdrawal-in-turns.json)', () => {
  it.each(fx.cases.map((c) => [c.case, c] as const))('%s', (_name, c) => {
    const r = checkPortfolioWithdrawal(c.steps, { ...fx.intent, ...c.intent })
    if (c.admit) expect(r).toMatchObject({ ok: true, pending: c.pending })
    else expect(r).toMatchObject({ ok: false, reason: expect.stringContaining(c.reason!) })
    if (c.without !== undefined) expect(r).toMatchObject({ reason: expect.not.stringContaining(c.without) })
  })
})

it('without signed, a withdrawal checked whole is read as before', () => {
  const { signed, ...intent } = fx.intent
  void signed
  expect(checkPortfolioWithdrawal(fx.cases[0]!.steps, intent)).toEqual(checkPortfolioWithdrawal(fx.cases[0]!.steps, fx.intent))
})
