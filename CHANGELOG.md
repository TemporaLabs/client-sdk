# Changelog

All notable changes to `@temporalabs/client` and `temporalabs-client` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

## [v0.2.8] - 2027-01-01

### Added

- **Both clients are generated from the API 0.2.8 document.** The new fields below are all optional.
- **A deposit can be refused because an earlier one may still go through.** The gate's `satisfy` then has the kind
  `acknowledge` and lists the earlier requests. Tell the owner about each, then send the deposit again with their ids in
  `acknowledgedRequestIds`. The client never fills them in. See
  [An earlier request that may still go through](docs/requests-and-steps.md#an-earlier-request-that-may-still-go-through).
- **A vault request can carry `endedRequestId`,** an earlier request whose transaction can still land. Tell the owner before
  they sign the new one.
- **`confirmationCode` on agent interactions.** When a reply carries one in its `result`, send it back unchanged in the message
  that answers it. See [Asking the agent](docs/getting-started.md#asking-the-agent).
- **Four more codes always come with the outcome `unknown`:** `still_in_progress`, `no_answer`, `timed_out` and
  `answer_unreadable`.

### Deprecated

- **The older names beside `newCode`, `newId` and `newReason` leave in the API's version 0.2.9,** and so does `spendRoom.fits`.
  Read `newCode ?? code` now.
- **A product's `methodology.version` may be null or absent.** Do not rely on it.

### Changed

- **The docs say what to send as `wallet` with a transaction's hash:** what the wallet returns for it, with `blockNumber` as
  `null` until the transaction is in a block.
- **The TypeScript package's `llms.txt` says which key the agent calls need:** a client key that may use the agent.
- **The error guide says what to do after `account_updating`:** send the same call again after a short wait.
- **The checks before signing always answer** (both languages). A value they cannot read, such as one nested very deeply, is
  refused with the reason `what was given cannot be read`. A reason has at most 1,000 characters.
- **A stream's event has a longest length** (both languages): 16 Mi characters, as each language counts a string's
  length. A longer one ends the stream with `unreadable_answer` and the outcome `unknown`; read the interaction by its id. An
  error answer's body has the same limit, in bytes in Python.
- **In TypeScript, a null `lastEventId` counts as left out,** as `None` does in Python.
- **The docs report an attempt before the wallet is asked.** The example loop submits an `attempt` as `unknown`, hands the
  step to the wallet only once the API shows that report, and reports `declined` only when nothing was signed. A batch
  follows the same order.
- **In TypeScript, a call that takes no input accepts only `{}` as its first argument.** `ownerToken` and `signal` go in the
  second one: `client.signIn.revoke({}, { ownerToken })`. Code that gives them first no longer compiles. They were not read
  there, so such a call did not carry that token.
- **In TypeScript, a call given `ownerToken` in its first argument is not sent.** It answers with the new client code
  `options_in_input`: the token goes in the second argument. A call that reports what the wallet already did
  (`requests.steps.submit`, or `deposits.prepare` with `sent`) is still sent, and the token in the first argument is ignored.
  See [Errors](docs/errors.md#the-clients-own-codes). `signal` goes in the second argument too: in the first it is ignored.
- **`checkSteps`, `checkStep` and `checkBundle` read a payload's `generation` and `expiresAt`** (both languages). One that is
  there must have the form the API's document gives it; either may still be left out.
- **Those three checks take an optional `now` in the intent** (both languages), in milliseconds since the epoch. When it is
  given, a step whose `expiresAt` is `now` or earlier is refused, and so is one with a payload and no `expiresAt`.
- **A base URL that cannot be read, or has another scheme, is refused with a fixed message** (both languages).
- **`now` must be in milliseconds** (both languages), in those checks and in `checkPortfolioWithdrawal`: one below
  1,000,000,000,000, such as a time in seconds, is refused.

## [v0.2.7] - 2026-12-25

### Changed

- **The docs say what to do when reporting a sent transaction does not succeed.** They said of the outcome `failed` that
  nothing happened. That is about the call, not about a transaction the owner's wallet already sent. Report that same
  transaction again, and do not start a new request. See [Errors](docs/errors.md#what-is-safe-to-try-again).
- **The example that submits a request's steps follows `next`.** It sends a transaction only when `next` is `send`, and each
  one once. It stops at the first error and keeps the transaction's hash. If your code is based on the earlier example,
  update it. See [Submit a step](docs/requests-and-steps.md#submit-a-step).
- **The docs on requests are corrected.** The withdrawal example uses the kind `all`; read a product's `amountForms` for
  the kinds it takes. A new request is refused, not answered with the earlier one, while a submitted one is unsettled.
  `insufficient_gas_funds` is the code of the gate in `error.gates`; `error.code` is `gate_failed`.
- **Both clients are generated from the API 0.2.7 document.** Several descriptions in it are clearer, among them what a
  second deposit or withdrawal does while an earlier one is open.
- **The docs say that file attachments aren't supported yet:** a message that carries a file is refused. The `file` type
  stays as it is.

### Added

- **A ready-made sign-in check** (both languages): `signInCheck` in TypeScript, `sign_in_check` in Python. Pass it as
  `check` to `signIn`, and it confirms that the challenge is for your site or API host, this owner and the next few
  minutes before the owner is asked to sign. In the plain message, the `Client:` line must be one short label of letters,
  digits and dashes. See [Sign-in](docs/sign-in.md#the-ready-made-check). We recommend passing
  one: the client runs a check only when you do.
- **`checkPortfolioWithdrawal` can count what the owner has already signed** (both languages). Pass `signed`, the typed data
  signed so far for the request, in the intent, and keep the holdings you read before the first signature. Always pass it
  when you sign a withdrawal's batches in turns. A nonce now stands for one authorization: two that share one and differ are
  refused. See [Check a portfolio's steps](docs/requests-and-steps.md#check-a-portfolios-steps-before-the-owner-signs).
- **The product reads take the owner's token** (both languages, over HTTP and MCP). `products.list`, `products.get` and
  `products.figures.get` send the owner token when the client has one, and still need none. A portfolio's answer can hold
  a short list of its holdings; `membersComplete` is then `false`. Sign in to read the full list. A token that has expired
  counts as none. Upgrade to 0.2.7 to read the full list when signed in. See
  [A portfolio's holdings](docs/getting-started.md#a-portfolios-holdings).
- **New names beside the old ones.** Some codes and gate names change in a later version. Where one does, the answer already
  carries the new name in an optional field: `newCode`, `newId` or `newReason`. Read `newCode ?? code`. See
  [Errors](docs/errors.md).

### Fixed

- **The checks before signing read your own input alike in both languages.** They compare a step with what you ask for and
  hold, so an unclear value there is refused rather than interpreted:
  - `checkPortfolioWithdrawal` refuses `holdings` that name one asset twice, in whatever letter case (both languages).
  - In TypeScript, `checkStep`, `checkSteps`, `checkBundle`, `checkPortfolioDeposit` and `checkPortfolioWithdrawal`
    refuse an amount or a fraction given as a number, as Python does. A holding given as a number counts as nothing
    held, so a withdrawal that moves that asset is refused. The types already asked for a string.
  - Every check returns a refusal for a missing intent, for steps that are not a list and for a missing step, and
    `checkPortfolioWithdrawal` for missing or null `holdings`, instead of raising (both languages).
  - In TypeScript, a payload, a bundle or typed data with an inherited field is refused, as an own `__proto__` key was,
    and so is a list in them with anything but its own entries. An application that adds an enumerable field to
    `Object.prototype` or `Array.prototype` therefore has every step refused.
- **Python's `sign_in` raises a clear `TypeError`** for a client without `sign_in.challenge` or `sign_in.verify`, as
  TypeScript's `signIn` does.
- **A key or token with a space or tab at its edge is sent without it.** Such a value is often left by a copy or an
  environment file. In Python it could keep the calls that carry it from being sent, and a write then answered `unknown`,
  as if it might have gone through. In both languages an owner token with a space or tab at its start was refused as
  `unauthenticated`. An owner token that is only spaces is now refused when you make the client, as a client key is, and a
  call given one is not sent.
- **A resumed stream has to be of the interaction you started** (both languages). When `agent.interactions.stream` resumes
  a dropped stream, it now checks that the answer names the same interaction. If an event names another, the
  stream stops there: the last item is `unreadable_answer`, outcome `unknown`, and you read your interaction by its id.
- **`agent.interactions.stream` hands over text and steps only after `accepted`** (both languages). Every stream opens
  with `accepted`, a resumed one too. If text or a step comes first, the stream stops there: the last item is
  `unreadable_answer`, outcome `unknown`. The closing event, `done` or `error`, may still come first.
- **A resume that fails ends with outcome `unknown`** (both languages), whatever the error says of that one request, and
  also when you start the resume yourself with `lastEventId`: the interaction had already started. Read it by its id before you start another.
- **Python's `timeout_s` bounds a stream's error answer as a whole**, as `timeoutMs` does in TypeScript, and an answer that
  is not a stream is no longer read after the call returns.
- **A very long line in a stream is read quickly** (both languages).
- **A `null` `clientKey` or `ownerToken` counts as left out** when you make a client (TypeScript), as `None` does in
  Python.
- **A long stream no longer adds to your signal** (TypeScript). `agent.interactions.stream` added an `abort` listener to
  the `signal` you pass for every piece of the answer it read, and left them there. It now keeps at most one, and none
  once the stream ends. With a `fetch` of your own that ignores its `signal`, an error answer that stops partway is now
  closed when the wait for it ends.

## [v0.2.6] - 2026-12-23

### Added

- **`agent` on an interaction** (both languages). `agent.interactions.create` and `agent.interactions.stream` take an
  optional `agent`, whose only value is `dr-hiro`, also the default. Every interaction carries the name of the agent
  that answers it.
- **How much can be committed, as exact figures** (both languages). When an interaction was sent with an account, its
  `result.data` holds either `spendRoom` (the most that can be committed, the day that limits it, and every check day)
  or `spendRoomAbsentReason`, which says why there are no figures. The API does not yet send an account for any caller, so
  expect neither for now. See [Getting started](docs/getting-started.md#how-much-can-be-committed).

### Changed

- **Breaking: every call has a new, dotted name, and the old flat names are removed** (both languages, over HTTP and
  MCP). A name now says what the call acts on: `client.cancel(...)` is `client.requests.cancel(...)`. Inputs, answers
  and HTTP paths are unchanged, apart from `agent` above. In Python each word is snake_case: `client.sign_in.challenge(...)`.

  | Before | TypeScript | Python | MCP tool |
  |---|---|---|---|
  | `products` | `products.list` | `products.list` | `products_list` |
  | `product` | `products.get` | `products.get` | `products_get` |
  | `product_read` | `products.figures.get` | `products.figures.get` | `products_figures_get` |
  | `products_route` | `products.route` | `products.route` | `products_route` |
  | `chains` | `chains.list` | `chains.list` | `chains_list` |
  | `catalog` | `catalog.get` | `catalog.get` | none |
  | `account` | `accounts.get` | `accounts.get` | `accounts_get` |
  | `account_performance` | `accounts.performance.get` | `accounts.performance.get` | `accounts_performance_get` |
  | `positions` | `positions.list` | `positions.list` | `positions_list` |
  | `quote` | `quotes.create` | `quotes.create` | `quotes_create` |
  | `deposit` | `deposits.prepare` | `deposits.prepare` | `deposits_prepare` |
  | `withdraw` | `withdrawals.prepare` | `withdrawals.prepare` | `withdrawals_prepare` |
  | `status` | `requests.get` | `requests.get` | `requests_get` |
  | `status_lookup` | `requests.lookup` | `requests.lookup` | `requests_get` |
  | `submit` | `requests.steps.submit` | `requests.steps.submit` | `requests_steps_submit` |
  | `cancel` | `requests.cancel` | `requests.cancel` | `requests_cancel` |
  | `sign_in_challenge` | `signIn.challenge` | `sign_in.challenge` | none |
  | `sign_in_verify` | `signIn.verify` | `sign_in.verify` | none |
  | `sign_out` | `signIn.revoke` | `sign_in.revoke` | none |
  | `agent_skills` | `agent.skills.list` | `agent.skills.list` | none |
  | `agent_interaction` | `agent.interactions.create` | `agent.interactions.create` | none |
  | `agent_interaction_stream` | `agent.interactions.stream` | `agent.interactions.stream` | none |
  | `agent_interaction_status` | `agent.interactions.get` | `agent.interactions.get` | none |
  | `agent_interaction_cancel` | `agent.interactions.cancel` | `agent.interactions.cancel` | none |

  To move over:
  - Rename each call as above. TypeScript reports every old name when it compiles; Python and plain JavaScript fail
    when the call runs.
  - Pin `0.2.5` exactly until you have: `^0.2.5` and `~0.2.5` both install this version.
  - Nest your test stubs the same way: `{ products: { list } }`, not `{ products }`. A client you pass to `signIn`
    needs `signIn.challenge` and `signIn.verify` (`sign_in.challenge` and `sign_in.verify` in Python).
  - **If you use the MCP client, or call the API's MCP tools yourself, upgrade now.** The API's tools already have their
    new names, so the MCP client of 0.2.5 and earlier is answered `not_found`. Over HTTP an earlier client keeps working.

- **The error message of a write whose answer was lost or unreadable** (both languages) now ends "It may have gone
  through: check before you send it again." `outcome` was already `unknown`; the message alone read as if nothing
  had happened. A quote and the sign-in calls move nothing, so their messages are unchanged.

### Fixed

- **A file part built with the Python models is no longer refused.** The pattern for a file's `mimeType` matched nothing,
  so `models.AgentPart` and `models.AgentInteractionBody` refused every file part, `application/pdf` included. A body
  passed to a call as a plain dictionary was never checked against it, and the TypeScript client does not check it.

## [v0.2.5] - 2026-12-12

### Added

- **The `catalog` call** (both languages, over HTTP): per chain, the venues read with each one's coverage, and the
  components listed with yield, risk, notice period and the day each was observed. A gap is `null`, never `0`. It
  needs a client key that is allowed to read the catalog. The clients are generated from Tempora API 0.2.5.
- Two error codes of that API version: `too_large` and `unavailable`.

### Changed

- **A `uri` answer whose host is an internationalised domain name is refused** (both languages). The host is judged
  as written, before any mapping: a domain host that, percent-decoded, holds a character outside ASCII (`straße.de`,
  a fullwidth letter, a zero-width joiner) or a label in the `xn--` form is refused. URL parsers map such hosts by
  different tables, so the two clients, and different Node.js versions, disagreed on which were valid; no API answer
  holds one, so both clients now refuse them all and judge every host alike. The user name, path and query may still
  hold any character, and a host of a scheme whose host is not a domain (`foo://xn--abc`) is unchanged.

### Fixed

- **A stream is no longer cut while events keep coming** (TypeScript). `agent_interaction_stream` put `timeoutMs` on
  the whole request, so a stream that ran longer than it ended mid-body even though events were arriving. The timeout
  now bounds only the wait for the answer to start; once it has, a stream is dropped only when it says nothing for
  `timeoutMs`, and is then resumed as before. The Python client already behaved this way. The body of an error answer
  to a stream call is still bounded by `timeoutMs`.
- **The MCP client keeps the trace id on a tool error it cannot read** (both languages), and on an error status the
  `Retry-After` wait, as it does for any other unreadable answer.
- **A timeout from your own `signal` is no longer reported as the client's** (TypeScript). The `network_error` message
  now says only that the call got no answer.
- **A stream's last event is no longer lost when its lines end in a bare CR** (both languages). The reader waited for
  a line feed that could not come once the body had ended.
- **A byte order mark at the start of a stream no longer hides its first line** (Python), so the first event keeps its
  name. The TypeScript client already skipped it.

## [v0.2.4] - 2026-12-05

### Removed

- **The agent's run calls**, which API 0.2.4 removes: `agent_run`, `agent_run_status` and `agent_run_cancel`, with the
  `runId` on the error and the `agent_run_in_progress` code. They never answered a caller: no client key held the
  agent scope while they were in the API.

### Added

- **Generated from API 0.2.4** (`API_VERSION` is `0.2.4`). The agent is asked through one interaction:
  - `agent_interaction` asks the Tempora agent and answers the whole interaction, or at once with `background: true`.
    Its body is `parts` (`text`, `data` and `file`) and an `idempotencyKey`; the same key with the same parts answers
    the same interaction. `agent_interaction_status` reads one by its `interactionId`, and `agent_interaction_cancel`
    asks one to stop. They move no money.
  - `agent_interaction_stream` asks the same and yields the answer as server-sent events, each checked against its
    schema: `accepted`, then `delta` and `step`, then `done` or `error`. It never throws: when it cannot go on, its last
    item is a failure. A dropped stream is resumed once with the id of its last event (`Last-Event-ID`); a caller can
    resume it too, with `lastEventId` (`last_event_id` in Python).
  - The error codes the interaction can answer: `agent_interaction_in_progress`, `file_uri_unsupported`,
    `file_invalid`, `data_reserved_key`, `last_event_id_invalid`, `file_too_large`, `body_too_large`, `text_too_long`,
    `file_type_unsupported` and `part_kind_unsupported`; and `interactionId` on the error.
- **A call's events in the document.** Both generators read a 200 answer's `text/event-stream` content and its
  `x-events`, and fail on one they do not understand. A call that streams gets a `_stream` method beside its own.
- The client's own `stream_needs_stream_call`: `agent_interaction` given `stream: true` sends nothing, since it reads a
  whole answer.

## [v0.2.3] - 2026-12-05

### Added

- **Generated from API 0.2.3** (`API_VERSION` is `0.2.3`). The one addition is optional, so a client generated from
  0.2.2 works with an API 0.2.3 server:
  - `agent_run_cancel` asks a run of the Tempora agent to stop, by its `runId`, and answers the run. It has stopped
    once its `state` is `cancelled`; until then the run carries `cancelRequested`. A run that has already ended is
    answered as it stands. Like the other agent calls it moves no money and is not open yet.

### Changed

- The API's descriptions of `cancelRequested`, of the `runId` named on `agent_run_in_progress`, and of a skill's `id`
  are clearer. No shape changed.

### Known

- API 0.2.4 removes the agent run calls (`agent_run`, `agent_run_status`, `agent_run_cancel`) in favour of agent
  interactions. An API 0.2.4 server no longer serves those three calls; every other call is
  unchanged. Client 0.2.4 carries the interaction calls.

## [v0.2.2] - 2026-11-29

### Added

- **Generated from API 0.2.2** (`API_VERSION` is `0.2.2`). Every addition is optional, so a client generated from
  0.2.0 works with an API 0.2.2 server:
  - three calls to ask the Tempora agent, which move no money: `agent_run` starts a run (or answers the one its
    `idempotencyKey` already started), `agent_run_status` reads a run by its `runId`, and `agent_skills` lists what
    the agent offers. They are not open yet: they need a client key with the agent scope, which no client key has
    yet, so for now each one is refused with `not_permitted`, with or without a client key (a client key that does
    not authenticate is refused with `unauthenticated`);
  - `portfolioId` on the request view;
  - `runId` on an error, and the error codes `agent_run_in_progress` and `idempotency_key_reused`;
  - the enrol signature step may name its agent in `agentAccountId`, a CAIP-10 account, on the step and outside its
    `payload`; the checks before signing are unchanged;
  - the error code `agent_busy`;
  - `retryAfterMs` on an error, the wait the API asks for before trying again.
- **The Python client checks the string formats `uuid` and `guid`**, as the TypeScript client does: an RFC 9562 UUID
  of version 1 to 8, the nil UUID, or the max UUID in lowercase.

### Changed

- **`network_error` says why.** When the connection is refused, or the client's own timeout runs out, the message
  says so; any other failure still reads "got no answer". The code and the outcome are unchanged.
- **The MCP client keeps what the HTTP layer said.** An `unreadable_answer` from the MCP client (a gateway's raw 429
  or 503, a page instead of JSON) now carries the answer's `traceId` and, on an error status, `retryAfter`, as the
  HTTP client's results do.

### Fixed

- **Checking `uri` hosts no longer slows down with nesting.** Each part of a schema is checked once per value, so
  overlapping union branches no longer double the work at every level.

## [v0.2.1] - 2026-11-23

### Changed

- **Runs on Node.js 22.12 or later** (`engines` is `>=22.12`) **and Python 3.13 or later** (`requires-python` is
  `>=3.13`), where 0.2.0 needed Node.js 26 and Python 3.14. CI runs the tests on Node.js 22.12.0, 22, 24 and 26 and on
  Python 3.13 and 3.14, and on each Node.js version builds the package and loads both entry points with `import` and
  `require()`. The package is still built with TypeScript 7.0.2 on Node.js 26.13.1.
- **The types are checked with TypeScript 6.0 and 7.0.** The package check installs the packed package into a clean
  project and type-checks it with TypeScript 6.0.2 and 7.0.2 (`skipLibCheck: false`).

## [v0.2.0] - 2026-11-22

### Changed

- **Generated from API 0.2.0** (`API_VERSION` is `0.2.0`). The API document and its tool list are unchanged from
  0.1.6 apart from their version, so every call, shape and tool is the same, and a client generated from 0.1.6
  works with an API 0.2.0 server.
- **Needs Node.js 26 or later** (`engines` is `>=26`) and **Python 3.14 or later** (`requires-python` is `>=3.14`).
  Both packages dropped their support for earlier versions: this is why this release is 0.2.0 and not 0.1.5.
- **Toolchain.** The build and the typecheck use TypeScript 7.0.2 only, with `@types/node` 26.6.6; no earlier TypeScript is a
  dependency. CI and the publish workflow run Node 26.13.1 and its bundled npm, and the Python package is checked on
  Python 3.14 only.
- **The declarations are one file per module.** TypeScript 7's `tsc` emits them next to the two bundles, instead of a
  single bundled `index.d.ts` and `mcp.d.ts`; the package's entry points and every exported value and type are the same.
  The declarations need TypeScript 5.0 or later in a project that checks library files (`skipLibCheck: false`). The
  bundles hold the same code as before, laid out differently.

### Fixed

- **The TypeScript client refuses a `uri` answer whose host has an `xn--` label that cannot be decoded**, on every Node.js
  version. Node 26's URL parser accepts such a host (`https://xn--abc.com`), which Node 22 and 24 and the Python client
  refuse, so the two clients would have judged the same answer differently.
- **The Python client refuses a `uri` answer whose host has an `xn--` label that decodes to plain ASCII** (`xn--abc-`),
  as the TypeScript client does. A host whose scheme is not a web scheme is read as an opaque host by both.
- **The TypeScript client accepts an `xn--` label with a leading hyphen or in a non-canonical form** (`xn---4kq`,
  `xn--bank-fna`) when it decodes to a single label the URL parser accepts, as the Python client does. A label whose
  decoded text holds a full stop, so that it would re-parse as two labels, is refused by both.
- **The Python client refuses a punycode label whose text, with its compatibility forms folded, holds a character a host
  may not** (a fullwidth solidus `／`, `＃`, `＼` or `：`), as the TypeScript client and the URL parser do. Such a label
  could show a host as a path.

## [v0.1.4] - 2026-11-20

### Changed

- **Generated from API 0.1.6** (`API_VERSION` is `0.1.6`). The API document and its tool list are unchanged from
  0.1.5 apart from their version, so every call, shape and tool is the same, and a client generated from 0.1.5
  works with an API 0.1.6 server.

## [v0.1.3] - 2026-11-18

### Changed

- **Generated from API 0.1.5** (`API_VERSION` is `0.1.5`). The API document and its tool list are unchanged from
  0.1.4 apart from their version, so every call, shape and tool is the same, and a client generated from 0.1.4
  works with an API 0.1.5 server.

### Fixed

- **`check_bundle` (Python) refuses a chain id thousands of digits long** instead of raising `ValueError`. It
  compares the bundle's `chainId` with the vault's chain written as hex, and never converts it to decimal.
  `checkBundle` in TypeScript already refused it; both now run the case from `cases/vault-bundle.json`.

### Tests

- `cases/vault-bundle.json` admits a deposit in the shape the API sends: steps `s1` and `s2`, the second
  `waiting` after the first with its payload already present.

## [v0.1.2] - 2026-11-16

### Added

- **Generated from API 0.1.4** (`API_VERSION` is `0.1.4`). New in the types and the tool list:
  - `fee` on a `send_transaction` step: the API's gas and fee estimate, advisory and outside the payload;
  - `gas: 'self'` on `deposit` and `withdraw` bodies, and the `gas-funds` gate, whose refusal
    (`insufficient_gas_funds`) carries `funds`;
  - `bundle` on a vault deposit with an approval: its steps as one EIP-5792 `wallet_sendCalls` batch, and the
    submit body `{ kind: 'bundle', id, status }`;
  - `basis` and `earnedUsd` on a position.
- **`checkBundle`** (`check_bundle` in Python) checks a vault deposit's `bundle` before it goes to the wallet: the
  steps must pass `checkSteps`, and the batch must be exactly those steps, byte for byte and in order, from the owner,
  on the vault's chain, all-or-nothing, with no field beyond the API's own. `cases/vault-bundle.json` holds the cases
  both clients must admit or refuse alike, with the same reason.

### Changed

- **The step checks are never looser than the API.** `checkStep`, `checkSteps`, `checkPortfolioDeposit` and
  `checkPortfolioWithdrawal` (and the Python `check_*` functions) now refuse:
  - a vault or portfolio on a chain the API does not serve. The served chains are exported as `SERVED_CHAINS`;
  - calldata that is not lower-case hex;
  - a mixed-case address whose EIP-55 checksum is wrong. All lower case and all upper case are still admitted.
- `SERVED_CHAINS` is frozen in TypeScript, so it cannot be widened at run time, a cast included; in Python it was
  already a tuple.
- `PAYLOAD_FIELDS` is read-only in both clients (frozen in TypeScript, each list too; a read-only mapping in
  Python), and so is the MCP client's protocol metadata. Python's `served_chain` reads the served chains bound at
  import, so rebinding the module's `SERVED_CHAINS` does not widen it.
- `cases/vault-steps.json` holds one-step deposits that both clients must admit or refuse alike.
- The README's install section gives the exact pinned install for both languages, including `uv add` for Python,
  and a one-line check that the install worked.

## [v0.1.1] - 2026-11-15

### Added

- **`temporalabs-client`, the Python client** (`python/`, imported as `temporalabs_client`), generated from the same
  `spec/` as the TypeScript client by its own generator, `python/scripts/generate.py`, which refuses the same
  documents. It makes the same calls with the same results: `create_client` and, in `temporalabs_client.mcp`,
  `create_mcp_client`, `tool_breaks`, `TOOLS` and `RELEASED`; `sign_in` and `with_owner_retry`; `check_step`,
  `check_steps`, `check_portfolio_deposit` and `check_portfolio_withdrawal`. Every call returns `Ok` or `Err` and
  never raises for an API or network problem; answers are pydantic models with the API's own field names. It needs
  Python 3.13 and depends on `httpx` and `pydantic` 2.14. It installs from this repository at a
  release tag; it is not on PyPI.
- **One verdict for both clients:** `cases/answers.json` lists answers to accept and to refuse for every named shape,
  every call and every product read, and the error each error body reads as. The test suites of both clients read
  it, so the two cannot drift apart on what they accept.
- `vault.shareSymbol` on a vault product: the vault's share ticker, as the API returns it.
- `depositAssets` on a product: the tokens it takes for a deposit, each with its chain, address and decimals.
- A product can be named by its id, its share ticker, its vault address, or that address with its chain
  (`eip155:<chain>:<address>`), wherever a call takes a product (`ProductRef`), and in the MCP `product` tool.
- **`next` on every request answer** (`deposit`, `withdraw`, `status`, `status_lookup`, `submit`, `cancel`): what to
  do now, one of `send`, `sign`, `sign_again`, `hand_back`, `wait`, `done`, `failed`, `cancelled` or `expired`, each
  with its own fields. A kind a newer API adds still reads, with `kind` as a plain string.
- `broadcast` on a step: what the wallet said of an attempt handed back without a hash (`unknown` or `declined`).
- `deposit.approval` on a quote: whether the deposit would first ask the wallet to approve, and for exactly how
  much, or null when the allowance could not be read.
- **`chains`**, the call and the MCP tool (`GET /v1/chains`): every chain a product is on, with its CAIP-2 id, short
  name, display name and block explorer.
- An amount to deposit, withdraw or quote can be given as a decimal `value` in the token's units (`100.5`) instead
  of `raw` (`AmountInput`). Amounts in answers also carry `value`, the same amount as a decimal string, for display.

### Changed

- **The MCP client names itself by its own package and version.** `clientInfo` was the npm package name with the
  API version; it is now each package's own name and version (`@temporalabs/client` or `temporalabs-client`, and
  `0.1.1`).
- **An MCP call never throws for what it was given.** An input that is not an object (`null`, a string), or a `path`
  or `query` that is not one, is read as empty instead of raising, and a string is never spread into the tool's
  arguments.
- **The client needs Node.js 22 or later** (`engines.node` is `>=22`, was `>=20.3`). Node.js 20 is past its end
  of life. The built files are unchanged.
- The package is built and type-checked with TypeScript 6.0.3, and its tests with `@types/node` 22.20.5. The
  built files are byte-identical to the TypeScript 7 build.
- `spec/` is the API 0.1.3 document as released, and `API_VERSION` is `0.1.3`.
- `vault.shareSymbol`, a request's `next` and a quote's `deposit.approval` are required, as the API document says,
  so this client reads such an answer from an API older than 0.1.3 as `unreadable_answer`. Use it with an API at
  0.1.3 or later.
- The repository holds one folder per language. The npm package moved to `typescript/`; the API document
  (`spec/`) and shared test fixtures (`cases/`) stay at the root. The published files are unchanged apart from
  `package.json` (`repository.directory`, script paths) and two README links that now point into `typescript/`.

## [v0.1.0] - 2026-11-15

The first public release of `@temporalabs/client`, the typed client for the Tempora API 0.1.2. Published to npm
as `@temporalabs/client` (see [Getting started](docs/getting-started.md#install)).

### Added

- **One package, generated from the API's own documents.** Its types, its answer checks, its MCP tool list and
  `llms.txt` are generated from a copy of the Tempora API 0.1.2 OpenAPI document (`spec/openapi.json`) and its MCP
  tool list (`spec/tools.json`), whose API version and sha256 are recorded in `spec/SOURCE`. `API_VERSION` exports
  the API version it was generated from, and `CLIENT_KEY_HEADER` the client-key header's name.
- **`createClient`:** one method per call. Every call returns a `Result` and never throws for an API or network
  problem: `{ ok: true, status, body, traceId? }` or `{ ok: false, status, error, traceId? }`. `error.outcome` is
  `refused`, `failed` or `unknown`, and an error may carry `retryAfter`, in seconds.
- **`@temporalabs/client/mcp`:** `createMcpClient`, the same calls and results over the API's MCP endpoint; `TOOLS` and
  `RELEASED`, the API's published tool list; `toolBreaks`, the additions-only rule for a pinned list.
- **Every answer is checked** against the document's schema before it is returned, each error body included. An
  answer that does not match is the error `unreadable_answer`. Answers may carry fields added later: a field the
  client does not know is left on the body, and open lists (request and step states, gate ids, error codes, step
  kinds) also accept any string.
- **Credentials go only to the configured origin.** Each call checks that its final URL is on the origin of `baseUrl`
  before any header is attached; if not, nothing is sent and the call answers `wrong_origin`. Redirects are never
  followed, a path value of `.` or `..` is `invalid_path_value`, and the owner token is sent only on owner calls.
  `createClient` and `createMcpClient` throw a `TypeError` for a plain `http` address to a host other than this machine
  (`localhost`, `127.0.0.1`, `[::1]`), and for a `clientKey` that is empty or only spaces.
- **A client key is optional.** Left out, no `Tempora-Client-Key` header is sent, and the caller is a wallet owner
  using their own application ([sign-in without a client key](docs/sign-in.md#without-a-client-key)).
- **`signIn`:** the owner sign-in as one call (challenge, the owner signs, verify). An optional `check` can refuse
  the challenge before anything is signed, and an `audience` (`http`, `mcp` or `both`) names where the token works.
  **`withOwnerRetry`** signs in once more and repeats an owner call once when the answer is `wallet_proof_required`,
  and never otherwise. Neither takes a wallet library or stores a token.
- **Checks before signing.** `checkStep` and `checkSteps` decode a vault's steps. They refuse any that is not exactly an
  approval of the vault for the deposit's amount, the deposit, or the withdrawal the owner asked for, paying the owner,
  on the vault's chain, with no value. `checkPortfolioWithdrawal` and `checkPortfolioDeposit` do the same for a
  portfolio's steps. None of them calls the network or signs.
- **Timeouts and cancelling.** `timeoutMs` (30 seconds by default) bounds each call, and each call takes an optional
  `signal`. A write (every write is a `POST`) whose answer is lost or unreadable may have gone through, so its outcome
  is `unknown`; a read that ends the same way is `failed`.
- **`llms.txt`**: every call, its input and who may make it, and the error codes, generated from the document.
- **Docs:** [Getting started](docs/getting-started.md), [Sign-in](docs/sign-in.md),
  [Requests and steps](docs/requests-and-steps.md), [Errors](docs/errors.md), [Versioning](docs/versioning.md) and
  the guides to [how the client is made](docs/how-it-is-made.md) and [one call traced](docs/one-call-traced.md).
- **Checks:** `npm run check` runs the source check, the generation check, the typecheck, the tests, the public-text
  scan and the package check.
