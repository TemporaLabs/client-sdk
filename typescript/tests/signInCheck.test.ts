import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient, signIn, signInCheck, type SignInCheckOptions } from '../src/index'

// The ready-made sign-in check, from cases/sign-in-check.json, which the Python tests read too.
type Case = { case: string; options: SignInCheckOptions; nonce: string | null; now: number; message: string; admit: boolean; reason?: string }
const fx = JSON.parse(readFileSync(join(__dirname, '..', '..', 'cases', 'sign-in-check.json'), 'utf8')) as { cases: Case[]; options: { case: string; options: SignInCheckOptions }[] }

describe('signInCheck: the shared cases (cases/sign-in-check.json)', () => {
  it.each(fx.cases.map((c) => [c.case, c] as const))('%s', (_n, c) => {
    const check = signInCheck({ ...c.options, now: () => c.now })
    const run = () => check(c.message, c.nonce ?? undefined)
    if (c.admit) expect(run()).toBe(true)
    else expect(run).toThrow(new Error(c.reason))
  })
  it.each(fx.options.map((c) => [c.case, c] as const))('takes no options with %s', (_n, c) => expect(() => signInCheck(c.options)).toThrow(TypeError))
  it.each([['NaN', NaN], ['text', '0']])('refuses when now is %s', (_n, at) => {
    const c = fx.cases[0]!
    expect(() => signInCheck({ ...c.options, now: () => at as number })(c.message)).toThrow(/now is not a finite number/)
  })
})

describe('signIn with a ready-made check', () => {
  const c = fx.cases[0]!
  const OWNER = c.options.owner
  const flow = async (nonce: string, message = c.message) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
    const fetch = (async (url: URL) => (String(url).endsWith('/challenge') ? answer({ message, nonce, expiresAt: '2027-01-15T08:05:00.000Z' }) : answer({ token: 't', tokenType: 'Bearer', expiresAt: '2027-01-15T20:00:00.000Z' }))) as unknown as typeof globalThis.fetch
    const signMessage = jest.fn(async () => '0xsig')
    const r = await signIn(createClient({ baseUrl: 'https://api.example', clientKey: 'ck', fetch }), { owner: OWNER, signMessage, check: signInCheck({ ...c.options, now: () => c.now }) })
    return { r, signMessage }
  }
  it('signs in when the message is for this site, owner and challenge', async () => expect((await flow(c.nonce!)).r.ok).toBe(true))
  it("compares the message's nonce with the challenge's, and says why it refused", async () => {
    const { r, signMessage } = await flow('ffeeddccbbaa99887766554433221100')
    expect(r).toMatchObject({ ok: false, error: { code: 'challenge_refused', message: "The sign-in challenge was refused before signing: the message's nonce is not the challenge's. Nothing was signed." } })
    expect(signMessage).not.toHaveBeenCalled()
  })
  it('refuses a challenge that came with no nonce', async () => expect((await flow(null as unknown as string)).r).toMatchObject({ ok: false }))
  it.each([['null', { nonce: null }], ['left out', {}]])('compares an absent nonce (%s), rather than skipping it, when the client does not check answers', async (_n, body) => {
    const signMessage = jest.fn(async () => '0xsig')
    const client = { signIn: { challenge: async () => ({ ok: true, status: 200, body: { message: c.message, ...body } }), verify: jest.fn() } } as unknown as Parameters<typeof signIn>[0]
    const r = await signIn(client, { owner: OWNER, signMessage, check: signInCheck({ ...c.options, now: () => c.now }) })
    expect(r).toMatchObject({ ok: false, error: { code: 'challenge_refused' } })
    expect(signMessage).not.toHaveBeenCalled()
  })
  it("passes a caller's own check the message alone, as before", async () => {
    const check = jest.fn((..._args: unknown[]) => true)
    const fetch = (async () => new Response(JSON.stringify({ message: 'x', nonce: 'n', expiresAt: '2027-01-15T08:05:00.000Z' }), { status: 200 })) as unknown as typeof globalThis.fetch
    await signIn(createClient({ baseUrl: 'https://api.example', fetch }), { owner: OWNER, signMessage: async () => '0xsig', check })
    expect(check.mock.calls).toEqual([['x']])
  })
})
