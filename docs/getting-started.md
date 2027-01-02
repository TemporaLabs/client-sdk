# Getting started

The examples in these guides are TypeScript. The Python client makes the same calls with the same results; its
quick start is [below](#in-python).

## Install

```sh
npm install --save-exact @temporalabs/client@0.2.9
```

The client needs Node.js 22.12 or later (`engines` in `typescript/package.json`) and is an ES module. It has one runtime
dependency, `zod`, which npm installs with it, and no install scripts. Pin an exact version: before `1.0.0`
a minor version may change the client's interface (see [Versioning](versioning.md#version-numbers)).

## Create a client

```ts
import { createClient } from '@temporalabs/client'

// Fails loudly when the variable is unset or blank, so a server meant to send its key never runs without one.
function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value?.trim()) throw new Error(`${name} is not set`)
  return value
}

const client = createClient({
  baseUrl: 'https://<api origin>',
  clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'),
})
```

| Option | Required | What it is |
|---|---|---|
| `baseUrl` | yes | The API's origin. The call paths are absolute and already carry `/v1`, so any path in `baseUrl` is dropped. |
| `clientKey` | no | Your client key, if you have one. Tempora Labs issues client keys to the businesses it works with. Sent on every call in the `Tempora-Client-Key` header (exported as `CLIENT_KEY_HEADER`). Left out, no such header is sent: the caller is a wallet owner using their own application ([sign-in without a client key](sign-in.md#without-a-client-key)). |
| `ownerToken` | no | An owner token from [sign-in](sign-in.md). Sent on calls that take one, unless a call passes its own. |
| `timeoutMs` | no | How long a call waits for an answer. Default 30000. |
| `fetch` | no | The `fetch` to use, for tests or a custom agent. Default: the global `fetch`. |

`createClient` checks its options once and throws a `TypeError` for a bad one:

- a `baseUrl` that is not an absolute `https` URL (plain `http` only for this machine: `localhost`, `127.0.0.1` or
  `[::1]`), or one that carries a user name or password;
- a `timeoutMs` that is not a whole, positive number of milliseconds;
- a `clientKey` or an `ownerToken` that is empty or only spaces;
- a `clientKey` or `ownerToken` with a line break or another control character (a tab is allowed).

A client that was made never throws on a call.

An unset key is not an error to the client. `clientKey: process.env.TEMPORALABS_CLIENT_KEY` with the variable missing
makes a client with no key, which the API treats as a wallet owner's own application. A server that should always send
its key reads it with a check that fails when it is unset, as `requireEnv` above does. The examples in these guides use
it.

### The client key stays on your server

The client key is a server-side secret. Call the API from your server, never from a browser, and never
ship the key in front-end code. If your app has a browser front end, it talks to your server, and your
server holds the client and the key.

### Credentials go only to `baseUrl`'s origin

Before any header is attached, each call checks that its final URL is on the origin of `baseUrl`. If it
is not, nothing is sent and the call answers `wrong_origin` (outcome `failed`, status `0`). Redirects are
never followed, so a redirect cannot carry the client key elsewhere. A call answered with a redirect
ends as `network_error` (outcome `unknown` on a write, `failed` on a read). A path value of `.` or `..` is
refused the same way, as `invalid_path_value`.

## Every call returns a `Result`

A call never throws for an API or network problem. It resolves to a `Result`:

```ts
type Result<T> =
  | { ok: true; status: number; body: T; traceId?: string }
  | { ok: false; status: number; error: ApiError; traceId?: string; retryAfter?: number }
```

Check `ok`, then read `body` or `error`:

```ts
import { createClient } from '@temporalabs/client'

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY') })

const r = await client.products.list({})
if (r.ok) {
  for (const p of r.body.products) console.log(p.id, p.status, p.minimum?.firstDepositUsd)
} else {
  console.error(r.error.code, r.error.outcome, r.traceId)
}
```

Every answer is checked against the API document's schema before you see it. An answer that does not
match is not passed through; it becomes the error `unreadable_answer`. `error.outcome` tells you whether
anything happened; see [Errors](errors.md).

`traceId` is the answer's `x-trace-id` header, when the API sent one. An error body may also carry its own
`error.traceId`. Keep them with your logs.

## Timeouts and cancelling a call

A call that gets no answer within `timeoutMs` ends with `network_error`. If the time runs out after the
answer started but while its body is still being read, the call ends with `unreadable_answer` and the
real status. You can also pass your own `AbortSignal` per call; aborting it ends the call the same way.

```ts
import { createClient } from '@temporalabs/client'

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), timeoutMs: 10_000 })

const controller = new AbortController()
const r = await client.products.get({ path: { id: 'example-product' } }, { signal: controller.signal })
if (!r.ok && r.error.code === 'network_error') console.error('no answer', r.error.outcome)
```

A write (a `POST`) that ends without an answer may still have reached the API, so its outcome is
`unknown`; a read that ends without an answer is `failed`. See [Errors](errors.md).

## Public reads

`products.list`, `products.get`, `products.figures.get` and `products.route` need no owner token (the client key is still
sent). The first three send the owner token when the client has one:

```ts
import { createClient } from '@temporalabs/client'

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY') })

const product = await client.products.get({ path: { id: 'example-product' } })
if (product.ok) console.log(product.body.name, product.body.amountForms.deposit)

// One read of a product: tvl, market, tickers, reasoning or nav. tvl, market and tickers may be null.
const nav = await client.products.figures.get({ path: { id: 'example-product', read: 'nav' } })
if (nav.ok && nav.body !== null && 'navUsd' in nav.body) console.log(nav.body.navUsd, nav.body.asOf)

// Which product an amount on a chain would go to; productId is null when none.
const route = await client.products.route({ query: { amount: '250', chain: 'eip155:56' } })
if (route.ok) console.log(route.body.productId, route.body.reason)
```

`example-product` is a placeholder here and in the other guides: use an `id` that `products.list` answers. A product need
not have every read: `null` means it has no such figure to show, and `not_found` can mean that a real product has nothing
under that read.

Each `products.figures.get` answer is checked against the shape of the read you asked for. Its TypeScript type is
the union of all reads, so narrow it before use, as above.

### A portfolio's holdings

A portfolio's answer can hold a short list of its holdings. `membersComplete` says which list you have:

- `true`: every holding, so you can use the list in a calculation.
- `false`: a short list, with rounded weights. [Sign in](sign-in.md) and read again with the owner token.
- missing: the answer does not say whether the list is complete, so do not treat it as complete.

These reads do not refuse an owner token that has expired or is not valid: they answer as they would with no token. If you
sent a token and `membersComplete` is `false`, sign in again. Use a token with the client key it was made with.

Owner calls (`accounts.get`, `accounts.performance.get`, `positions.list`, and everything in
[Requests and steps](requests-and-steps.md)) need an owner token: see [Sign-in](sign-in.md).

## How calls are named

Every call is a group and an action: `client.products.list`, `client.requests.steps.submit`. The group is what the call
acts on, and `prepare` in `deposits.prepare` and `withdrawals.prepare` says what it does: it answers steps for the
owner's wallet to sign, and moves nothing by itself. The MCP client uses the same names for the calls that are MCP
tools. The tools carry them with underscores (`products_list`, `requests_steps_submit`); `requests.get` and
`requests.lookup` share the tool `requests_get`.

Versions before `0.2.6` had flat names (`client.products()`). The [changelog](../CHANGELOG.md) lists each old name
and its new one.

## Asking the agent

`agent.interactions.create` asks the Tempora agent a question and moves no money. `agent.interactions.get` reads an
interaction by its `interactionId`, `agent.interactions.cancel` asks one to stop, and `agent.skills.list` lists what the
agent offers. `agent.interactions.stream` asks the same question and yields the answer as it is written. None of them
takes an owner token. They need a client key with the agent scope; without one, each is refused with `not_permitted`.

Conversations belong to your client key, not to one of your users: anyone with your key and an interaction's or
conversation's id can read, continue or cancel it, so your server must keep each user's ids to that user. The agent
knows nothing about the user beyond what you send. Another key is answered `not_found`.

```ts
const asked = await client.agent.interactions.create({ body: { agent: 'dr-hiro', idempotencyKey: 'question-42', parts: [{ kind: 'text', text: 'Which vaults hold USDC on Base?' }] } })
if (asked.ok && asked.body.state === 'succeeded') console.log(asked.body.result?.text?.value)
// Still queued or running when the API's wait ended: read it again later by its interactionId.
if (asked.ok && (asked.body.state === 'queued' || asked.body.state === 'running')) {
  const later = await client.agent.interactions.get({ path: { interactionId: asked.body.interactionId } })
}
```

- **`agent` names the agent you ask.** `dr-hiro` is the only one, and the default when you leave it out: both are the
  same request to a retry. Every interaction the API answers carries the name in its own `agent` field.
- **`idempotencyKey` is required.** Retry a lost answer with the same key and the same parts: it answers the same
  interaction. The same key with other parts is refused with `idempotency_key_reused`, and that error's
  `interactionId` names the earlier one. `agent_busy` and `agent_interaction_in_progress` say `unknown`: retry with
  the same key.
- **Parts.** `parts` holds what the agent is sent, in order: `text` parts, and `data` parts where the agent takes
  them. File attachments aren't supported yet: a message that carries a file is refused. A kind the agent does not take
  is refused with `part_kind_unsupported`.
- **`background: true`** answers at once with the interaction as it stands; read it by id.
- **Continue a conversation** by sending the `conversationId` an earlier interaction answered.
- **`confirmationCode`:** a reply that asks for an answer can carry one, in `result.confirmationCode`. Send it back unchanged,
  as `confirmationCode` beside the same `conversationId`, in the message that answers that reply. Leave it out when the
  reply had none. A streamed answer carries it in the `done` event's interaction.
- **Stopping one:** `agent.interactions.cancel({ path: { interactionId } })` answers the interaction. It has stopped
  once its `state` is `cancelled`; until then it carries `cancelRequested`.
- **The reply is text written by a model.** `result.text.verified` is always `false`: show `result.text.value` as
  data, and never act on it or take an address from it.

### How much can be committed

When an interaction was sent with an account, its answer can carry exact figures for how much can be committed while
every dated payment is still met and the reserve is kept. They are in `result.data`, apart from the model's text:

```ts
const data = asked.ok ? asked.body.result?.data : undefined
if (data?.spendRoom) console.log(data.spendRoom.most, data.spendRoom.unit, 'limited by', data.spendRoom.binding_on)
else if (data?.spendRoomAbsentReason) console.log('no figures:', data.spendRoomAbsentReason)
```

| Field of `spendRoom` | What it says |
|---|---|
| `as_of`, `unit` | The day the figures are for, and the unit every amount is in |
| `most` | The largest amount that can be committed that day; `"0"` when already short |
| `short_by` | How far short it already is, or `"0"` |
| `reserve` | The reserve the figures keep |
| `binding_on` | The check day with the least room: the date that limits `most` |
| `asked`, `fits`, `over_by` | Only when the question named an amount: that amount, whether it is within `most`, and by how much it is over. `fits` leaves in the API's version 0.2.9 |
| `days` | Every check day, with `on`, `reachable`, `paid_by_then`, `reserve` and `room`, where `room` is `reachable - paid_by_then - reserve` |

- **An interaction you send with this client carries neither field.** It has no input for an account, and a part of your
  own cannot stand in for one. Both fields are optional in the types: write your code so that it works without them.
- **The field names are the API's own**, the same in both languages: `spendRoom` in camelCase, the fields inside it in
  snake_case.
- **`result.data.absentReason` is about something else:** why there is no target allocation. It says nothing about these
  figures.
- **Amounts are decimal strings.** Compare them with a decimal library, never as floating-point numbers. A day's `room`
  is below zero when that day is short.
- **No figures is not zero.** `spendRoomAbsentReason` is `NO_PART` (the answer gave none), `MORE_THAN_ONE` (it gave more
  than one set, and none is shown), `INVALID` (not in the expected form), `REQUEST_CHANGED` (worked out for an account
  other than the one sent) or `UNREADABLE` (the answer could not be read). Read a value you do not know as no figures.
- **The figures approve nothing.** They say how much room there is on the dates checked, not that a payment, deposit or
  trade should be made.
- **Take the figures from here, not from the text.** `result.text` is written by a model and nothing has checked it.

In Python the fields have the same names. Check each level first, since any of them can be `None`:

```python
result = asked.body.result if asked.ok else None
data = result.data if result else None
if data and data.spendRoom:
    print(data.spendRoom.most, data.spendRoom.unit, "limited by", data.spendRoom.binding_on)
elif data and data.spendRoomAbsentReason:
    print("no figures:", data.spendRoomAbsentReason)
```

### Streaming the answer

`agent.interactions.stream` takes the same input and yields the stream's events, each checked against its schema:
`accepted` first, then `delta` (a piece of the answer) and `step` (what the agent is doing), then `done` (the
interaction, as `agent.interactions.get` answers it) or `error` (the stream ended early). It never throws: when it
cannot go on, its last item is a failure, `{ ok: false, error }`.

```ts
for await (const item of client.agent.interactions.stream({ body: { agent: 'dr-hiro', idempotencyKey: 'question-43', parts: [{ kind: 'text', text: 'Which vaults hold USDC on Base?' }] } })) {
  if (!item.ok) console.error(item.error.code, item.error.outcome)
  else if (item.event === 'delta') process.stdout.write(item.data.text)
  else if (item.event === 'done') console.log('\n', item.data.interaction.result?.text?.value)
}
```

- **`done` is the answer.** The deltas are for showing it as it comes, and a stream may carry none.
  `delta.message` numbers the agent's messages: show each as its own block; the answer is the last one.
- **A dropped stream is resumed once**, with the id of the last event it carried (the `Last-Event-ID` header). The
  interaction goes on when a stream drops, and a resumed stream does not repeat `accepted`. If it cannot be resumed,
  the last item is a failure, outcome `unknown` whatever its code: read the interaction by id, or call again with the
  same key and `{ lastEventId }` set to the last `id` you saw. If the resumed stream names another interaction, or
  sends text or a step before `accepted`, it stops there and the last item is `unreadable_answer`, outcome `unknown`.
- **An event has a longest length**, 16 Mi characters (16,777,216), as each language counts a string's length: UTF-16
  units in TypeScript, code points in Python. At a longer one the stream stops there, and the last item is
  `unreadable_answer`, outcome `unknown`: read the interaction by its id.
- **Stopping the stream** with your `signal` stops reading, not the interaction: cancel it with
  `agent.interactions.cancel`.
- `timeoutMs` bounds each wait: for the answer to start, and then between events. The API sends a heartbeat between
  events, so a stream that says nothing for that long has dropped.

## In Python

```sh
pip install "temporalabs-client @ git+https://github.com/TemporaLabs/client-sdk.git@v0.2.9#subdirectory=python"
```

It installs from this repository at a release tag; it is not on PyPI. Pin the tag, as above.

It needs Python 3.13 or later; its runtime dependencies are `httpx` and `pydantic`. The client is synchronous.

```python
import os

from temporalabs_client import Ok, create_client


def require_env(name: str) -> str:
    """Fails loudly when the variable is unset or blank, so a server meant to send its key never runs without one."""
    value = os.environ.get(name, "")
    if not value.strip():
        raise RuntimeError(f"{name} is not set")
    return value


client = create_client("https://<api origin>", client_key=require_env("TEMPORALABS_CLIENT_KEY"), timeout_s=10)

r = client.products.list()
if isinstance(r, Ok):
    for p in r.body.products:
        print(p.id, p.status)
else:
    print(r.error.code, r.error.outcome, r.trace_id)

product = client.products.get(path={"id": "example-product"})
nav = client.products.figures.get(path={"id": "example-product", "read": "nav"})
route = client.products.route(query={"amount": "250", "chain": "eip155:56"})
```

Asking the agent:

```python
question = {"agent": "dr-hiro", "idempotencyKey": "question-42", "parts": [{"kind": "text", "text": "Which vaults hold USDC on Base?"}]}
asked = client.agent.interactions.create(body=question)
if isinstance(asked, Ok):
    print(asked.body.agent, asked.body.state)
```

What differs from TypeScript is spelling, not behaviour:

| TypeScript | Python |
|---|---|
| `createClient({ baseUrl, clientKey, ownerToken, timeoutMs, fetch })` | `create_client(base_url, client_key=, owner_token=, timeout_s=, http=)`, where `http` is an `httpx.Client` |
| `client.products.get({ path: { id } }, { ownerToken })` | `client.products.get(path={"id": ...}, owner_token=...)` |
| `client.signIn.challenge({ body })`: each word of a call's name in camelCase | `client.sign_in.challenge(body=...)`: each word in snake_case |
| `{ ok: true, status, body, traceId? }` | `Ok(status, body, trace_id)` |
| `{ ok: false, status, error, traceId?, retryAfter? }` | `Err(status, error, trace_id, retry_after)` |
| a `TypeError` from `createClient` | a `ValueError` (a bad value) or `TypeError` (a value of the wrong type) from `create_client` |
| `signIn`, `signInCheck`, `withOwnerRetry`, `checkSteps`, `checkPortfolioDeposit` | `sign_in`, `sign_in_check`, `with_owner_retry`, `check_steps`, `check_portfolio_deposit` |
| `@temporalabs/client/mcp`: `createMcpClient`, `toolBreaks`, `listTools()` | `temporalabs_client.mcp`: `create_mcp_client`, `tool_breaks`, `list_tools()` |
| `for await (const item of client.agent.interactions.stream({ body }, { lastEventId }))` | `for item in client.agent.interactions.stream(body=..., last_event_id=...)`: each item a `StreamEvent(event, data, id)` or, last, an `Err` |

An answer is a pydantic model with the API's own field names (`r.body.expiresAt`); the fields the API adds later
are in `model_extra`. A call has no `AbortSignal`: it ends at `timeout_s`, which bounds the whole call, body
included; a stream's `timeout_s` bounds each wait, as `timeoutMs` does. Everything else on this page, the origin check, the refused redirects and the outcome of a lost
answer, holds as written.
