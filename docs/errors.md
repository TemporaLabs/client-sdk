# Errors

A call that does not succeed resolves to `{ ok: false, status, error, traceId? }`. It never throws for an
API or network problem. Every `error` has:

| Field | What it holds |
|---|---|
| `code` | What went wrong, as a string. The known codes are listed below; a newer API may send others. |
| `newCode` | Only on a code whose name is changing: the name that replaces `code`. The older names leave in the API's version 0.2.9. |
| `message` | A human-readable explanation. |
| `outcome` | `refused`, `failed` or `unknown`: whether anything happened. |
| optional | `traceId`, `gates` (see [Gates](requests-and-steps.md#gates)), `requestId`, `submissionId`. |

`status` is the HTTP status of the answer, or `0` when the client sent nothing, got no answer, or got a
redirect.

## The outcome decides what you do next

| `outcome` | What happened | What to do |
|---|---|---|
| `refused` | Nothing happened. The API said no to this call as it was. | Do not send it again unchanged. Read `code`, `message` and any `gates`, and change the input or meet the gate first. The exceptions are `rate_limited` and `account_updating` (both below): the same call may succeed after a wait. |
| `failed` | The call did not do what it asked. A transaction the owner's wallet already sent still stands. | It is safe to send the same call again later. If the owner's wallet already sent a transaction, report that same one again: do not start a new request. For an agent interaction, follow the `message`: some failures need a new interaction, with a new idempotency key. |
| `unknown` | It may have happened: a write may have gone through. | **Do not send the write again**, except `agent.interactions.create`, which is safe to repeat with the same `idempotencyKey` and the same body. For a request's write, read its state with `requests.get` or `requests.lookup` and continue from there. If it does not show a transaction the owner's wallet already sent, report that same one again: do not start a new request. If there is no request to read (a sign-in call, or a `deposits.prepare` that returned no `requestId`), see below. |

Branch on `outcome` first, and on the code for detail. Read `newCode ?? code` (in Python, `error.newCode or error.code`),
so that your code keeps working when a name changes. A code you do not know still comes with an outcome
you can act on.

```ts
import { createClient } from '@temporalabs/client'

// Reads an environment variable and fails when it is unset (defined in Getting started).
declare function requireEnv(name: string): string
declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

const r = await client.withdrawals.prepare({ body: { product: 'example-product', amount: { kind: 'all' } } })
if (!r.ok) {
  switch (r.error.outcome) {
    case 'refused':
      console.error('refused:', r.error.code, r.error.message, r.error.gates)
      break
    case 'failed':
      console.error('not done; the same call can be sent again later:', r.error.code)
      break
    case 'unknown':
      // Do not send the withdrawal again. Find out what happened first.
      if (r.error.requestId) {
        const s = await client.requests.get({ path: { requestId: r.error.requestId } })
        if (s.ok) console.log('the request is', s.body.state)
      }
      break
  }
}
```

## Codes that are always `unknown`

`upstream_in_progress`, `upstream_unavailable`, `upstream_timeout` and `upstream_unreadable`, and the names
`still_in_progress`, `no_answer`, `timed_out` and `answer_unreadable`, may hide a request that moved, so the API always sends them with outcome `unknown`. The API document lists them in
`x-unknown-codes`. If an answer pairs one of them with any other outcome, the client does not pass it on:
it reports `unreadable_answer` instead.

## The client's own codes

Some errors come from the client, not the API:

| `code` | When | `outcome` | `status` |
|---|---|---|---|
| `network_error` | No answer arrived: the network failed, the call timed out (`timeoutMs`; a timeout after the answer has started arriving reads as `unreadable_answer`), your `signal` aborted it, or the API answered with a redirect, which the client never follows. The message says when the connection was refused (nothing is listening at `baseUrl`, or the MCP client's `url`) and when the client's timeout ran out, so the two can be told apart. A `signal` of your own that times out is not the client's timeout. For a host with several addresses, the TypeScript client says refused only when every attempt was refused; the Python client reports what the last attempt said. A call's own `ownerToken` that is not a valid header value (a line break, a control character) is not sent at all, and that call is `failed` whatever its method. | `unknown` on a write (`POST`), `failed` on a read (`GET`) | `0` |
| `unreadable_answer` | An answer arrived but did not match the API document's schema, or an error body could not be read. Either client keeps the answer's `traceId`, and, on an error status, its `retryAfter`, so the wait in a gateway's raw 429 or 503 is kept too. | `unknown` on a write, `failed` on a read | the answer's status |
| `wrong_origin` | The call's URL would have left `baseUrl`'s origin. Nothing was sent. | `failed` | `0` |
| `invalid_path_value` | A path value was missing, empty, not a string, `.` or `..`, or could not be written into a URL. Nothing was sent. | `failed` | `0` |
| `options_in_input` | TypeScript only: `ownerToken` was given in a call's first argument, its input. It goes in the second one, the call's options. Nothing was sent. A call that reports what the wallet already did (`requests.steps.submit`, or `deposits.prepare` with `sent`) is not refused for it: it is sent, and the token in the first argument is ignored. | `failed` | `0` |
| `stream_needs_stream_call` | `agent.interactions.create` was given `stream: true`. That call reads a whole JSON answer; to stream, call `agent.interactions.stream` with the same input. Nothing was sent. | `failed` | `0` |
| `challenge_refused` | `signIn`'s `check` refused the challenge. Nothing was signed. | `failed` | `0` |
| `signing_failed` | The owner did not sign the challenge. Nothing was verified. | `failed` | `0` |
| `unsupported_token_type` | The API issued a token that is not a Bearer token, the only kind the client sends. | `failed` | `0` |
| `callback_failed` | A function given to `withOwnerRetry` threw. | `unknown` when the call itself threw (it may have been sent), `failed` otherwise | `0` |
| `unsupported_protocol` | The MCP endpoint no longer serves this client's protocol revision. Upgrade the package. | `failed` | the answer's status |

`wrong_origin`, `invalid_path_value` and `options_in_input` will happen again with the same input: fix the configuration,
the value or the call rather than retrying.

The writes are `deposits.prepare`, `withdrawals.prepare`, `requests.steps.submit`, `requests.cancel`, `signIn.challenge`, `signIn.verify`,
`signIn.revoke`, `agent.interactions.create` (and its stream) and `agent.interactions.cancel`. `quotes.create` is sent as a `POST`, so a lost answer reads as `unknown`, but it moves nothing: ask again.
Every other call is a read.

## Rate limits

For `rate_limited`, wait before trying again. When the API says how long, the result carries `retryAfter`,
in whole seconds (at most one day), read from its `Retry-After` header. The error itself may also carry
`retryAfterMs`, the wait the API asks for in milliseconds. If the error's `gates` carry a `satisfy` of kind `wait` with
an `until`, wait until then.

## `account_updating`

Something else was changing the same account or request, so this call recorded nothing. Read the `message`, then:

- **A new deposit or withdrawal**: wait a few seconds and send the same call again. For a withdrawal the money may still be
  moving between chains, and the `message` says so: ask again once it has arrived.
- **`requests.steps.submit`**: read the request with `requests.get`. If it does not show what you submitted, submit the same
  thing again.
- **A transaction the owner's wallet already sent** (`requests.steps.submit` with a `txHash` or a `bundle`, or
  `deposits.prepare` with `sent`): report that same one again until it is recorded. Do not send it again from the wallet,
  and do not start a new request.

## What is safe to try again

- **A read** (`products.list`, `products.get`, `products.figures.get`, `products.route`, `accounts.get`, `accounts.performance.get`,
  `positions.list`, `requests.get`, `requests.lookup`): reading changes nothing, so it is safe to call again.
- **A write with outcome `failed`**: send the same call again later. When the call reports a transaction the owner's
  wallet already sent (`requests.steps.submit` with a `txHash`, or `deposits.prepare` with `sent`), report that same
  one again: do not send it again from the wallet, and do not start a new request.
- **A write with outcome `refused`**: change something first. The same call will be refused again, except after
  [`rate_limited`](#rate-limits) and [`account_updating`](#account_updating).
- **`agent.interactions.create` with outcome `unknown`**: send it again with the same `idempotencyKey` and the same
  body. It answers the same interaction, never a second one. A new key would start another interaction.
- **`agent.interactions.cancel` with outcome `unknown`**: read the interaction with `agent.interactions.get`. It has
  stopped once its `state` is `cancelled`.
- **Any other write with outcome `unknown`**: do not send it again. Read the request with `requests.get` (by
  `requestId`, which the error may carry) or `requests.lookup` (by `nonce`, `txHash` or `operationId`). When the
  client itself lost or could not read the answer, `message` ends by saying it may have gone through (`quotes.create`,
  `signIn.challenge`, `signIn.verify` and `signIn.revoke` move nothing, so their messages do not).
  - For a sign-in call, start sign-in again from a new challenge. A challenge is used once, so nothing is
    repeated.
  - For a `deposits.prepare` that returned no `requestId` and carried no `sent`, nothing has moved. Funds move only
    when your wallet sends a step and you submit it, so you can start the deposit again.
  - A `deposits.prepare` that carried `sent` reports a transfer your wallet already made. Look it up with
    `requests.lookup` by that `txHash`. If none is found, the report was not recorded: send the same `deposits.prepare`
    again, with the same `sent`. A deposit started without it would ask your wallet for a second transfer.
  - A `requests.steps.submit` that carried a `txHash` reports a transaction your wallet already sent. Read the request,
    and if the step does not show it, submit the same `txHash` again.

## Every code in the API document

`invalid_input`, `invalid_wallet_view`, `invalid_nonce`, `file_uri_unsupported`, `file_invalid`,
`data_reserved_key`, `last_event_id_invalid`, `unauthenticated`, `wallet_proof_required`, `challenge_invalid`,
`challenge_other_site`, `signed_by_other_wallet`, `signature_not_owner`, `unknown_origin`, `not_permitted`,
`gate_failed`, `not_invited`, `unknown_product`, `not_found`, `no_account`, `already_enrolled`, `account_updating`,
`agent_interaction_in_progress`, `idempotency_key_reused`, `transfer_claimed`, `upstream_refused`,
`authorization_rejected`, `authorization_other_account`, `pays_someone_else`, `transfer_mismatch`,
`nothing_to_withdraw`, `request_expired`, `file_too_large`, `body_too_large`, `text_too_long`,
`file_type_unsupported`, `part_kind_unsupported`, `rate_limited`, `agent_busy`, `enrolment_check_failed`,
`internal_error`, `upstream_in_progress`, `upstream_unavailable`, `upstream_unreadable`, `unexpected_answer`,
`unknown_agent`, `live_key_missing`, `upstream_not_sent`, `reasoning_unreadable`, `upstream_timeout`,
`too_large`, `unavailable`.

The document does not describe each code or say which calls return it. Three need a note:

- `upstream_not_sent` means nothing was sent, so try again (outcome `failed`).
- `transfer_mismatch` means the transfer did not land as confirmed (outcome `refused`, and the request is
  kept).
- A `not_found` for an `operationId` means none was found just now, not that the withdrawal is gone.

The agent calls (`agent.interactions.create`, `agent.interactions.stream`, `agent.interactions.get`, `agent.interactions.cancel`,
`agent.skills.list`) need a client key with the agent scope. Without one, each is refused with `not_permitted` (a client key
that does not authenticate is refused with `unauthenticated`). A stream that ends early says so in its last item: an
`error` event (`stream_lost`, `stream_timeout` or `replay_gap`, always outcome `unknown`), or, when the connection
drops and one resume does not finish it, the client's own `network_error`, outcome `unknown`. Either way, read the
interaction by its `interactionId` for how it ended.
