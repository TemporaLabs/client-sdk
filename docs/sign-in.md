# Sign-in

Owner calls act for one wallet owner. They need an owner token, which the owner gets by signing a
challenge with their own wallet. Your server runs the two sign-in calls with its client key. An owner's own
application runs them with no key ([below](#without-a-client-key)). Only the signature comes from the owner's
wallet. The owner's private key never reaches your server or the API.

**Always pass a `check`.** A `signIn` with no `check` asks the owner to sign whatever text the API returns.
[`signInCheck`](#the-ready-made-check) makes one from what you already know: the owner, and your site or the API's host.

## The short way

`signIn` runs the three steps below for you. You give it the owner and a function that has the owner sign the
message; it returns the token. A refusal at any step is an error result, as for every call. The one throw, in both languages, is a `TypeError` for a client built without `signIn.challenge` or `signIn.verify`.

```ts
import { createClient, signIn, signInCheck, withOwnerRetry } from '@temporalabs/client'

// Your own code that has the owner sign a message in their wallet, and returns the signature.
declare function askOwnerToSign(owner: string, message: string): Promise<string>
// Reads an environment variable and fails when it is unset (defined in Getting started).
declare function requireEnv(name: string): string

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY') })
const owner = '0x1111111111111111111111111111111111111111'
const SITE = 'https://app.example.com'
const options = {
  owner,
  origin: SITE,
  signMessage: (message: string) => askOwnerToSign(owner, message),
  // Refuses a challenge that is not for this site, this owner and the next few minutes, before anything is signed.
  check: signInCheck({ owner, origin: SITE }),
}

const signedIn = await signIn(client, options)
if (!signedIn.ok) throw new Error(`${signedIn.error.code}: ${signedIn.error.message}`)
let token = signedIn.body.token

// An owner call that signs in once more, and repeats once, when the token is refused with `wallet_proof_required`.
const positions = await withOwnerRetry(
  { token, signIn: () => signIn(client, options), onSignIn: (s) => { token = s.token } },
  (t) => client.positions.list({}, { ownerToken: t }),
)
```

- `signIn` returns a `Result` whose `body` is `{ token, tokenType, expiresAt }`. A token whose type is not `Bearer` is refused, because the client
  only sends Bearer tokens.
- The errors it adds itself are `challenge_refused` (your `check` said no; nothing was signed), `signing_failed` (the
  owner did not sign; nothing was verified) and `unsupported_token_type`. An error from the API comes back unchanged.
- `withOwnerRetry` repeats a call only for `wallet_proof_required`, and only once. It never repeats a call whose
  outcome is `unknown`, and a call refused with a token it has just obtained is not repeated. With no token it signs in
  first.
  The repeat relies on the API's word that `wallet_proof_required` means the call was not run.
- `wallet_proof_required` is what the API answers for a missing token, or one that is unknown, expired, signed out or not
  this caller's. The call was not run, so one repeat cannot do a write twice. A malformed `Authorization` header, or a
  client key that is sent but wrong, is answered `unauthenticated`. Signing in again does not fix that, so it is not
  retried.
- The three errors added here, and `callback_failed` from `withOwnerRetry`, carry `status: 0`. That is not an HTTP
  status; it means the call never reached the API.
- `withOwnerRetry` does not throw for what your functions do: a throw from `signIn`, `onSignIn` or the call comes back as
  `callback_failed`, which is `unknown` when the call itself threw.
- Two calls that meet `wallet_proof_required` at the same moment each sign in, so the owner may be asked to sign twice.
  Share one sign-in between them yourself if that matters.
- Both functions need the client's two sign-in calls, made with a client key or [without one](#without-a-client-key).
- Neither stores the token: `onSignIn` is where you keep it.

## The ready-made check

`signInCheck` (Python: `sign_in_check`) makes the function `signIn` takes as `check`. Tell it which message to expect:

| You sign in | Pass | The message it expects |
|---|---|---|
| for a site, with a client key | `signInCheck({ owner, origin })`, with the exact `origin` you give `signIn`, or your key's one site if you leave that out | the "Sign-In with Ethereum" message (EIP-4361), eleven lines |
| with no site, from an owner's own application | `signInCheck({ owner, host })`, with [the API's host](#without-a-client-key) | the plain message, six lines |

It refuses the challenge, with nothing signed, unless all of these hold:

- the message has exactly the lines of that form, in order, with none added, missing or repeated;
- it names your site (the host and the origin) or the API's host;
- it names this owner, checksummed;
- its nonce is the one the API sent beside it (`signIn` passes that in);
- it has not expired, lasts at most 10 minutes, and expires at most 10 minutes from now;
- no line is longer than 200 characters;
- in the plain message, the `Client:` label is one short label: 1 to 64 letters, digits and dashes.

The refusal is `challenge_refused`, and its message says which one failed. The API gives a challenge five minutes, so a
clock that is wrong by more than that refuses a good one; `now` lets you supply the time. An address, origin or host that
cannot be compared, such as an origin with a path or with its scheme's default port, throws a `TypeError` (Python: a `ValueError`) when you make the check.

The statement's wording, the `Client:` label and the chain id are not compared with fixed values; the label only has to
be in that form, and the chain one the API serves. The check knows today's two messages, so a client may need an update if the API adds another.

You can still pass a function of your own. It gets the message, and only a return of `true` goes on. Compare the message
with what you know, never with values read from the message itself. If your function calls a ready-made check, it has only
the message to pass on, so the nonce is then not compared with the API's.

```python
from temporalabs_client import sign_in, sign_in_check

signed_in = sign_in(
    client,
    owner=owner,
    origin="https://app.example.com",
    sign_message=sign_message,
    check=sign_in_check(owner=owner, origin="https://app.example.com"),
)
```

## Without a client key

This needs Tempora API 0.1.2 or later; an API 0.1.1 server refuses a sign-in with no key as `unauthenticated`.

A wallet owner using their own application, such as a command-line tool on their own machine, can sign in with no
client key. Make the client without `clientKey`, call `signIn` without an `origin`, and use the token on a client made
the same way.

The challenge text is six plain lines:

1. the fixed first line `Tempora sign-in`;
2. `Host: <the API's host>`;
3. `Client: ...`;
4. `Owner: <the owner, checksummed>`;
5. `Nonce: ...`;
6. one line with `Issued:` and `Expires:` times.

`signInCheck({ owner, host })` checks all six before anything is signed.

Sign-ins without a key are limited per network address. Past the limit, `signIn` returns `rate_limited` with
`retryAfter` in seconds.

A token from this sign-in works only on calls made without a client key. A token from a sign-in with a key works
only with that key. Sent the other way, either is refused with `wallet_proof_required`.

```ts
const API_HOST = 'api.temporalabs.com' // a constant in your application, never read from the challenge
const own = createClient({ baseUrl: `https://${API_HOST}` })
const signedIn = await signIn(own, {
  owner,
  signMessage: (message: string) => askOwnerToSign(owner, message),
  check: signInCheck({ owner, host: API_HOST }),
})
```

`host` is the name the API gives itself, in lower case and with no scheme: `api.temporalabs.com` for the API at
`https://api.temporalabs.com`. It is not read from `baseUrl`, because the two differ when you reach the API through a
proxy or another domain. The `Client:` line is a fixed label, not proof of which application is asking.

## The flow

1. **Ask for a challenge.** `signIn.challenge({ body: { owner, origin? } })`. `owner` is the wallet
   address; `origin` is your site ([which one to send](#the-origin-to-send)). The answer
   is `{ message, nonce, expiresAt }`.
2. **Check `message`, then the owner signs it in their own wallet**, before `expiresAt`. The signature is `0x` followed by
   at least 65 bytes of hex.
3. **Verify.** `signIn.verify({ body: { owner, nonce, signature } })`, with the same `owner` and the
   `nonce` from step 1. The answer is `{ token, tokenType, expiresAt }`. The document types `tokenType` as `"Bearer"` or
   another string; the client always sends the token as `Bearer <token>`.
4. **Use the token** as `ownerToken`, on the client or per call, until its `expiresAt`. Then sign in again.

```ts
import { createClient, signInCheck } from '@temporalabs/client'

// Your own code that has the owner sign a message in their wallet, and returns the signature.
declare function askOwnerToSign(owner: string, message: string): Promise<string>

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY') })
const owner = '0x1111111111111111111111111111111111111111'

const challenge = await client.signIn.challenge({ body: { owner, origin: 'https://app.example.com' } })
if (!challenge.ok) throw new Error(`${challenge.error.code}: ${challenge.error.message}`)
// Throws, saying why, when the message is not the one expected.
signInCheck({ owner, origin: 'https://app.example.com' })(challenge.body.message, challenge.body.nonce)

const signature = await askOwnerToSign(owner, challenge.body.message)

const verified = await client.signIn.verify({ body: { owner, nonce: challenge.body.nonce, signature } })
if (!verified.ok) throw new Error(`${verified.error.code}: ${verified.error.message}`)

const { token, expiresAt } = verified.body
console.log('signed in until', expiresAt)

// Per call:
const positions = await client.positions.list({}, { ownerToken: token })
// Or on a client of its own for this owner:
const asOwner = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })
const account = await asOwner.accounts.get({ path: { product: 'example-product' } })
if (positions.ok && account.ok) console.log(positions.body.positions.length, account.body.standing.state)
```

The token is sent as `Authorization: Bearer <token>`, and only on calls that take one: the owner calls,
and `products.list`, `products.get` and `products.figures.get`, which also work without it. No other call carries it, the
two sign-in calls included. A token passed to a call is used instead of the client's. The client sends an owner call
even when it has no token; the call then goes without an `Authorization` header.

An owner call refuses a token that has expired. The three product reads do not: they answer as they would with no token.
See [a portfolio's holdings](getting-started.md#a-portfolios-holdings).

Treat the owner token like the client key: it acts for the owner until it expires or is revoked. Keep it
on your server.

## The origin to send

- **With a client key, pass `origin`:** your site's exact https origin, such as `https://app.example.com`, with no path
  and no trailing slash. It must be one of the sites registered for your key; Tempora Labs registers them when it issues
  or updates the key. You can leave it out only when your key has exactly one site.
- **Without a client key, leave it out.**

Anything else is refused with `unknown_origin`, including a key with several sites and no `origin`.

## Calls that need the token

`accounts.get`, `accounts.performance.get`, `positions.list`, `quotes.create`, `signIn.revoke`, and the request calls in
[Requests and steps](requests-and-steps.md): `deposits.prepare`, `withdrawals.prepare`, `requests.steps.submit`, `requests.get`, `requests.lookup`
and `requests.cancel`.

```ts
import { createClient } from '@temporalabs/client'

declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

const account = await client.accounts.get({ path: { product: 'example-product' } })
if (account.ok) {
  // enrolled is null when the portfolio could not be read, which is not the same as "not enrolled".
  console.log(account.body.account.enrolled)
  for (const g of account.body.gates) if (g.status !== 'pass') console.log(g.id, g.status, g.reason, g.satisfy)
}

const performance = await client.accounts.performance.get({ path: { product: 'example-product' } })
// The body itself may be null.
if (performance.ok && performance.body !== null) console.log(performance.body.days.length)
```

`accounts.performance.get` serves portfolios only. A vault's id is answered with `unknown_product`.

## A token for the MCP endpoint

A token works only on the endpoints it was made for. `signIn` takes `audience`:

| `audience` | the token works on |
|---|---|
| left out, or `'http'` | the HTTP API only |
| `'mcp'` | the API's MCP endpoint only (`createMcpClient`) |
| `'both'` | both, for one process that calls both |

A token sent to an endpoint it was not made for is refused as `wallet_proof_required`, the same code as an expired
one, so `withOwnerRetry` signs in again. Give that sign-in the right `audience`, or it repeats the refusal.

Signing in is not an MCP tool, and no call that returns a token is. So even a program that only calls the MCP
endpoint signs in through `createClient`, keyless or with its key, and hands the token to `createMcpClient`:

```ts
const check = signInCheck({ owner, origin: SITE }) // or { owner, host } without a client key
const signedIn = await signIn(client, { owner, origin: SITE, signMessage, check, audience: 'mcp' })
if (signedIn.ok) {
  const tempora = createMcpClient({ url: 'https://<mcp origin>/mcp', ownerToken: signedIn.body.token })
}
```

**An MCP host lists tools once, when it connects.** The endpoint lists the owner tools only to a connection that carries
an owner token it accepts, and announces no later change. A host that signs in after connecting keeps seeing the
public tools until it reconnects. Connect with the token already in the `Authorization` header (`ownerToken`
above), or reconnect after signing in.

## Sign out

`signIn.revoke({})` revokes the owner token it is sent with. The answer is `{ revoked: true }`.

```ts
import { createClient } from '@temporalabs/client'

declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY') })

const out = await client.signIn.revoke({}, { ownerToken: token })
if (out.ok) console.log('revoked', out.body.revoked)
```

## When sign-in is refused

The API document's error codes include these, whose names point at sign-in and the owner token:
`unauthenticated`, `wallet_proof_required`, `challenge_invalid`, `challenge_other_site`,
`signed_by_other_wallet`, `signature_not_owner` and `unknown_origin`. Each comes with a `message` and an
`outcome`; see [Errors](errors.md).

The API document lists these codes but does not describe when each one is returned. From the API itself,
`wallet_proof_required` is a missing, unknown, expired or signed-out token, and `unauthenticated` is a malformed
`Authorization` header or a missing or wrong client key. The document does not say how long a challenge or a token
lasts: read `expiresAt` on each answer rather than assuming a duration.
