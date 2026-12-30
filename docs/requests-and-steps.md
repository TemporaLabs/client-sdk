# Requests and steps

A deposit or a withdrawal is a **request**. The API answers `deposits.prepare` and `withdrawals.prepare` with a `Request`
that lists the **steps** the owner's wallet has to sign or send. Your code has the owner's wallet sign
or send each step, then hands the result back with `requests.steps.submit`. Every request call needs an owner token
([Sign-in](sign-in.md)).

## The request

`deposits.prepare`, `withdrawals.prepare`, `requests.steps.submit`, `requests.get`, `requests.lookup` and `requests.cancel` all answer with a `Request`:

| Field | What it holds |
|---|---|
| `requestId` | `req_` followed by 10 to 40 letters and digits. |
| `action` | `deposit` or `withdraw`. |
| `state` | `requires_action`, `processing`, `held`, `completed`, `partial`, `failed` or `cancelled`. |
| `chose` | What the request is for: `product`, and when set, `chain`, `token` and `amount`. |
| `expiresAt` | A time. |
| `steps` | The steps, in order (below). |
| optional | `quote` (`raw`, `source`, `at`), `warning`, `split` (`fromIdleUsd`, `fromSaleUsd`, `remainingInvestedUsd`), `leftBehind` (each entry with a `reason`; the document does not define it further), `smartAccount`, `operation` (below), and `endedRequestId` ([below](#an-earlier-request-that-may-still-go-through)). |

`state` and the step states are open lists: a newer API may send a value not listed here, and the client
passes it through as a string. Handle values you do not know.

**Always show `warning` to the owner before they sign**, whole and as it came: it may hold more than one sentence. On a
withdrawal it can say that something may stay in the account.

The API document lists these states but does not define each one.

## Start a request

```ts
import { createClient } from '@temporalabs/client'

// Reads an environment variable and fails when it is unset (defined in Getting started).
declare function requireEnv(name: string): string
declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

// Ask for a deposit in `assets`: the API takes no other kind for one, and a vault deposit is checked against
// that raw amount. A vault deposit also carries `vaultTerms`, the `version` and `sha256` of the vault
// terms the owner was shown and accepted; the API refuses one without them.
const deposit = await client.deposits.prepare({
  body: {
    product: 'example-product',
    amount: { kind: 'assets', assetId: 'eip155:8453/erc20:0x0000000000000000000000000000000000000001', raw: '2000000' },
    vaultTerms: { version: '1', sha256: '0x0000000000000000000000000000000000000000000000000000000000000000' },
  },
})

const withdrawal = await client.withdrawals.prepare({
  body: { product: 'example-product', amount: { kind: 'all' } },
})

if (deposit.ok) console.log(deposit.body.requestId, deposit.body.state, deposit.body.steps.length)
if (!withdrawal.ok) console.error(withdrawal.error.code, withdrawal.error.outcome, withdrawal.error.gates)
```

`deposits.prepare` takes `product`, and optionally `amount`, `chain`, `token`, `sent`, `gas` and `acknowledgedRequestIds`
([below](#an-earlier-request-that-may-still-go-through)). `withdrawals.prepare` takes
`product` and `amount`, and optionally `gas`. Send `gas: 'self'` when the owner's wallet pays its own gas: the
API then refuses the request at the `gas-funds` gate if the wallet's native balance cannot pay every step. Leave
it out for a sponsored or smart-account wallet. It changes nothing the wallet signs.

Starting another one from the same application for the same owner, product and action cancels the earlier request if none of
its steps was submitted. If one was, the new one is refused at the `stand-aside` gate until the earlier request
settles: read that request first. A portfolio deposit sent without an `amount` can return the earlier request instead. For a read-only estimate of a
deposit or withdrawal on a vault, use `quotes.create`. It quotes vaults only, not portfolios.

### An earlier request that may still go through

A transaction the owner's wallet may already have sent can still land after its request has ended. The API says so in two
places. In both, tell the owner before they sign anything new.

**On a refused deposit:** a gate whose `satisfy` has the kind `acknowledge`, with the `requestIds` of the earlier deposits.

1. Read each one with `requests.get`, and tell the owner about every one: its amount (`chose.amount`), that it may still go
   through, and that both deposits would then move their money.
2. When `more` is `true`, there are older ones that are not listed: tell the owner to check their wallet for those too.
3. Only then, if the owner still wants the new deposit, send it again with those ids in `acknowledgedRequestIds` (at most
   20). That is your statement that the owner was told.

The list can name a request that is already `completed`: another transaction of it may still land. Ask the owner as you
would for any other.

An empty `requestIds` means that none is left: send the deposit again without `acknowledgedRequestIds`.

The client never fills in `acknowledgedRequestIds`, and your code should not copy the ids across by itself: wait for the
owner's answer.

```ts
import type { ApiError, Client } from '@temporalabs/client'

// Your own screen: shows the owner each earlier deposit, and answers `true` only when they still want the new one.
declare function askOwner(earlier: { requestId: string; amount: unknown }[], olderOnesToo: boolean): Promise<boolean>

/** The body to send again once the owner has been told, or `undefined` when there is nothing to send. */
export async function afterTelling<B extends object>(client: Client, body: B, error: ApiError) {
  for (const { satisfy } of error.gates ?? []) {
    if (satisfy?.kind !== 'acknowledge' || !('requestIds' in satisfy)) continue
    const { requestIds, more } = satisfy as { requestIds: string[]; more?: true }
    const { acknowledgedRequestIds: _, ...without } = body as B & { acknowledgedRequestIds?: string[] }
    if (requestIds.length === 0) return without
    const earlier = []
    for (const requestId of requestIds) {
      const r = await client.requests.get({ path: { requestId } })
      if (!r.ok) return undefined // The owner cannot be told what you could not read.
      earlier.push({ requestId, amount: r.body.chose.amount })
    }
    return (await askOwner(earlier, more === true)) ? { ...without, acknowledgedRequestIds: requestIds } : undefined
  }
  return undefined
}
```

**On a vault request you were given:** `endedRequestId`, the id of an earlier request of the owner's on the same vault. Before
the owner signs the new one, read that request, show its amount (`chose.amount`), and say that it may still go through and
that both would then move their money: for a deposit, they would have deposited twice. If you cannot read it, do not offer
the new request as if nothing else were on its way. When there are several, it names the newest.

An amount is one of the kinds below. A product takes only the kinds it lists in `amountForms`, and refuses the others:

| `kind` | Other fields |
|---|---|
| `usd` | `value`: dollars, up to two decimals, more than zero (`'250'`, `'99.50'`). |
| `fraction` | `value`: more than 0 and at most 1: `'1'`, or `0.` followed by 6 to 18 decimal places (`'0.500000'` is half; `'0.5'` is refused). |
| `all` | none |
| `assets` | `assetId` (CAIP-19) and `raw` (a positive integer in base units). |
| `shares` | `raw` (a positive integer). |

A product lists the forms it accepts for each action in `amountForms`, and its minimum in `minimum`
(`firstDepositUsd`, and `topUpUsd` when set). Read them with `products.get` before you build the amount. A `minimum` that is
null does not mean there is no minimum: on a vault it means the vault's own terms set it, and they are checked when a
deposit is quoted (the `vault-terms` gate).

## Steps

Each step has a `stepId` (`s` and up to three digits), a `kind`, a `state`, a `chainId` (CAIP-2) and a
list of `checks` (`what`, and optionally `equals` and `note`). It may carry `after` (another step's id)
and `handoff` (a URL). When it has something to sign or send, it carries a `payload` with a `generation`
(from 1) and its own `expiresAt`.

| `kind` | `payload` | What the owner's wallet does |
|---|---|---|
| `sign_message` | `bytes` (hex) | `personal_sign` of the raw bytes, never of their text: with viem, `signMessage({ message: { raw: bytes } })`. The step also has a `purpose`. |
| `sign_typed_data` | `typedData` (`domain`, `types`, `primaryType`, `message`) | Signs the EIP-712 typed data. The step also has `manifest` (`index` of `of`), `plan` (`liquidate`, `assets`) and optionally `operationId`. |
| `send_transaction` | `to`, `data`, `value` | Sends the transaction. The step may carry an `attemptId` and a `verification` (below). |
| `send_solana_transaction` | `transaction` (standard Base64) | Sends the Solana transaction. The step may carry an `attemptId`. |

A newer API may send a step kind not in this table. The client keeps it, with its `stepId`, `kind`,
`state` and any other fields; your code should leave such a step alone rather than guess at it.

Step states are `waiting`, `ready`, `sending`, `confirming`, `queued`, `landed`, `replaced`, `reverted`,
`mismatch`, `running`, `completed`, `failed` and `cancelled`. As with request states, the document lists
them without defining each.

A `send_transaction` step may carry `verification`, what the API's last look at the chain found. Its
fields are `hash`, `alsoMoved`, `nonce`, `head`, `message` and `lastLook` (`'unreadable'` when the latest
look could not read the chain); the document lists them without defining each.

A `send_transaction` step may also carry `fee`, the API's gas and fee estimate for it (`gasLimit`, `fees`,
`maxCost`, `nativeAsset` and more), marked `advisory: true`. It is for display. It sits beside the
`payload`, not in it, so the checks below do not read it and it is never handed to the wallet: the wallet
prices the transaction itself.

## Check a vault's steps before the owner signs

A product's `kind` says which check applies: `vault` takes `checkSteps` (below), and `portfolio` takes
`checkPortfolioWithdrawal` and `checkPortfolioDeposit` ([further down](#check-a-portfolios-steps-before-the-owner-signs)).

`checkSteps(steps, intent)` (and `checkStep` for one step) decodes each `send_transaction` step's own
calldata and refuses it unless it is exactly what the owner asked for. It never trusts what a step says
about itself (`purpose`, `checks`). A step whose `payload` has any field beyond the API's own (`to`, `data` and
`value`, with `generation` and `expiresAt`) is refused too, because a wallet would act on a field such as `gas`
or `authorizationList` that no check reads. A `generation` or `expiresAt` that is there must have the form the API's
document gives it. Give the time as `now` in the `intent` (milliseconds since the epoch) and a step whose `expiresAt` is `now` or
earlier is refused; so is one with a payload and no `expiresAt`, and any `now` that is not a finite number or is too low to be in milliseconds. Without `now`, no time is
compared. `now` is your own clock's time, so still read the request again just before you ask the wallet, and send only when `next` says
`send` for that step. Pass `request.steps` as the client returns it. The `intent` comes from what you know independently of the request:
the vault's record (`chain`, `vaultAddress`, `assetAddress`), the owner's own address, and the amount they
asked for, in raw units. Only those fields are enforced: any other field you add to the `intent` is ignored.

**Never looser than the API.** The checks may refuse what the API would allow, never the reverse. A vault or
portfolio must be on an EVM chain the API serves (`SERVED_CHAINS`, the chains `chains.list` lists at the API version this
client is built from); a chain the API adds later is refused until a client release adds it. Calldata must be
lower-case hex. Every address must be all lower case, all upper case, or mixed case with a correct
[EIP-55](https://eips.ethereum.org/EIPS/eip-55) checksum; a mixed-case address whose checksum is wrong is most likely
mistyped, and is refused.

**Which vault record.** If you hold your own record of the vault (a pinned configuration), pass that one,
and refuse a product whose `vault` differs from it before you ask for steps. Passing the `vault` read with
`products.get` from the same API that builds the steps checks the steps against that API's own record: it
catches a wrong step, never a wrong record.

```ts
import { checkSteps } from '@temporalabs/client'

const product = await client.products.get({ path: { id } })
if (!product.ok || !product.body.vault) throw new Error('not a vault')
const intent = { action: 'deposit' as const, vault: product.body.vault, owner, assets: '2000000' }
// Right before the wallet is asked, with the time as it is then.
const verdict = checkSteps(request.steps, { ...intent, now: Date.now() })
if (!verdict.ok) throw new Error(`not signing step ${verdict.step}: ${verdict.reason}`)
```

It admits only these calls, each on the vault's chain with no value and in its exact canonical encoding:

| Call | Sent to | Must be |
|---|---|---|
| `approve(spender, n)` | the vault's asset | spender = the vault; `n` = exactly the deposit's amount, and never 2^128 or more, whatever was asked |
| `deposit(assets, receiver)` | the vault | `assets` = the amount asked; receiver = the owner |
| `withdraw(assets, receiver, owner)` | the vault | asked in `assets`, for exactly that amount; receiver = owner = the owner |
| `redeem(shares, receiver, owner)` | the vault | asked in `shares` (exactly those) or `all`; receiver = owner = the owner. For `all` the share count is not checked, only the receiver, owner and direction: if you know the owner's balance, ask for those shares instead |

A request is `[approve, deposit]`, `[deposit]` or a single withdrawal, in that order. An amount of zero is
refused. A step with nothing to sign yet (the deposit waiting on its approval) is checked by its kind and
chain, and listed in the result's `pending`. Once it has its payload, run `checkSteps` over the whole set
again. Or check that step alone with `checkStep`, passing `expected`, the call its position takes (`approve`
for the first of a deposit's two steps). Without `expected`, a step does not know where it stands, so a
second deposit in the approval's place would pass. Check again before each signature. Nothing here calls the
network or signs.

Only amounts given in `assets` or `shares`, or `all`, can be checked exactly. A withdrawal asked as a
`fraction` or in `usd` has no exact amount to compare against, so it is not an intent this check takes.

## Check a vault deposit's bundle before the wallet batches it

A vault deposit with an approval may also carry `bundle`: its steps as one EIP-5792 `wallet_sendCalls` batch,
so the owner confirms once. It is an option. A request without one, or a wallet that cannot batch, sends the
steps one at a time.

`checkBundle(request, intent)` (`check_bundle` in Python) admits the bundle only when it is exactly the checked
steps. The steps must pass `checkSteps` with nothing pending. Then:

- `stepIds` lists every step's `stepId`, in order;
- `sendCalls.calls` has one call per step, each with that step's `to` and `data` byte for byte, and `value`
  `0x0`;
- `sendCalls.from` is the owner, `chainId` is the vault's chain as lower-case hex, `atomicRequired` is `true`
  (all or nothing: an approval never lands without its deposit), and `version` is `2.0.0`;
- no object carries a field beyond these (`capabilities`, for example), because `sendCalls` goes to the wallet as
  it is.

```ts
import { checkBundle } from '@temporalabs/client'

declare const provider: { request(args: { method: string; params: unknown[] }): Promise<any> }

const verdict = checkBundle(request, { ...intent, now: Date.now() })
if (verdict.ok && request.bundle) {
  const path = { requestId: request.requestId, stepId: request.bundle.stepIds[0]! }
  // Report the attempt on the first step before the wallet is asked (Submit a step, below).
  const attemptId = crypto.randomUUID()
  const told = await client.requests.steps.submit({ path, body: { kind: 'attempt', attemptId, broadcast: 'unknown' } })
  const first = told.ok ? (told.body.steps.find((s) => s.stepId === path.stepId) as { state: string; attemptId?: string; payload?: object } | undefined) : undefined
  if (told.ok && (told.body.state !== 'requires_action' || first?.state !== 'ready' || first.attemptId !== attemptId || !first.payload)) {
    // Taken elsewhere: the wallet is not asked.
    await client.requests.steps.submit({ path, body: { kind: 'attempt', attemptId, broadcast: 'declined' } })
  } else if (told.ok) {
    const { id } = await provider.request({ method: 'wallet_sendCalls', params: [request.bundle.sendCalls] })
    const status = await provider.request({ method: 'wallet_getCallsStatus', params: [id] })
    const handed = await client.requests.steps.submit({ path, body: { kind: 'bundle', id, status } })
    // The batch id now stands for the attempt: end your own only once the batch is accepted.
    if (handed.ok) await client.requests.steps.submit({ path, body: { kind: 'attempt', attemptId, broadcast: 'declined' } })
    // Then poll wallet_getCallsStatus and hand each new answer back the same way.
  }
}
```

Keep that order. The batch id replaces your own `attemptId`: the last report says that your own is no longer in use, not
that the owner declined. If a message is lost on the way, the API then counts one attempt too many as possibly sent, never
one too few. If the owner refuses the batch in the wallet, report your own `attemptId` as `declined`; on a timeout or any
other error, leave it `unknown`.

## Check a portfolio's steps before the owner signs

`checkPortfolioWithdrawal(steps, intent)` and `checkPortfolioDeposit(steps, intent)` do for a portfolio what
`checkSteps` does for a vault. They read each step's own bytes and compare them with what you know, and never
trust what a step says about itself. Nothing here calls the network or signs.

A portfolio holds the owner's funds in a smart account: a contract wallet on the portfolio's chain that the
provider opens for the owner when they enrol. A deposit pays into it, and a withdrawal authorizes payments out of it
to the owner's own wallet. The request names it as `smartAccount`.

**A withdrawal** is one or more `sign_typed_data` steps, each the provider's EIP-712 `Withdrawal` authorization.
The intent (`PortfolioWithdrawalIntent`) is:
- `owner`: the owner's wallet address;
- `smartAccount`: the request's `smartAccount`;
- `portfolioId`: the portfolio id;
- `chain`: the chain, as `eip155:<reference>`;
- `settlementAssetId`: the settlement asset, as a CAIP-19 id;
- `amount`: `{ kind: 'all' }` or `{ kind: 'fraction', value }`;
- `holdings`: what the smart account holds before the first signature, as raw units by asset id: the `balances` of its row in `positions.list`, plus,
  before the first rebalance, the idle USDT read from the chain. The withdrawal check refuses an asset the account is not
  given as holding. A funded account that has not rebalanced yet lists its idle USDT in `idleUsd` only, with
  `balances: []`, so holdings built from `balances` alone are empty and the check refuses with "does not hold".
  `idleUsd` is a USD figure (1 USDT taken as 1 USD), not raw units: read the exact USDT balance of the smart account from
  the chain, put that in `holdings`, and check that it agrees with `idleUsd` to the cent. When `idleUsd` is null the API
  could not read the account, so its holdings are unknown: do not build a withdrawal on them.
  Name each asset once: two entries for one address, even in different letter case, are refused. Give each amount as a
  string; a number counts as nothing held;
  Read them once, before the first signature, and pass the same ones for the whole request;
- `signed`: the typed data the owner has already signed for this request, each as it was signed, and an empty list before
  the first signature. Everything in it counts toward the totals, expired or not. **If the result's `pending` is not
  empty, or you read the request again between signatures, you are signing in turns and must pass it.** Left out, the
  check sees only the steps you give it;
- `now`: the current time in milliseconds since the epoch, required;
- `maxLifetimeSeconds`: optional, one hour when left out.

Admitted, and nothing else:
- the struct exactly, with its domain version (`1` for a transfer, `2` for a sale) and its field lists in order;
- debiting the smart account and paying the owner, on the chain, for the portfolio;
- a sale settling in the settlement asset, and a plain transfer moving only that asset;
- whole amounts above zero, each asset once;
- expiring in the future, within `maxLifetimeSeconds` (one hour unless you give one; the provider gives ten minutes);
- each batch exactly the `plan` on its step;
- a payload of only `typedData` (with `generation` and `expiresAt`), and typed data of only `domain`, `types`,
  `primaryType` and `message`;
- each asset's total over every batch at most the fraction asked of what the account holds.

**Hand the wallet typed data that declares its domain.** If a withdrawal's `typedData.types` has no
`EIP712Domain`, add it before signing: the domain's fields in EIP-712 order (`name`, `version`, `chainId`,
`verifyingContract`). Some wallet libraries derive it themselves; others sign a missing domain type as an empty
struct, and that signature then covers neither the chain nor the smart account. The check accepts the type
absent or exactly those four.

A step with nothing to sign yet is listed in the result's `pending`, and its plan still counts toward each asset's
total. A request whose every step is pending is not admitted. Once a step has its payload, run
`checkPortfolioWithdrawal` over every batch again, not over that batch alone, with `signed` in the intent: the bound on
each asset's total holds only across the whole set.

A nonce stands for one authorization. Two that share a nonce and say the same count once; if they differ, the withdrawal is
refused. A batch the API issues again after the owner signed it counts as well as the signed one, so it is usually
refused. Before you start a new withdrawal, wait until every one of those signatures has expired, check what has already
moved, and ask only for what is left: a fraction asked again is a fraction of what the account holds then.

The result's `expiresAt` is the earliest expiry among the batches still to sign. With none left to sign, it is the
earliest among the signed ones shown, which may be past.

Every chain, account and asset id is read by one strict parser, with the chain and address rules above. Asset ids are ERC-20 (`eip155:<reference>/erc20:<address>`),
so a withdrawal that names a holding in any other form is refused as a whole. A batch with no `plan` is refused too: the
API attaches one to every batch.

**A deposit** is `[enrol, transfer]`, or `[transfer]` once enrolled, or `[enrol]` alone when no amount was asked.
The intent (`PortfolioDepositIntent`) is `chain`, `tokenAddress` (the deposit token's contract), `smartAccount`
(the request's), and `amount`, in the token's raw units (left out for an enrol-only request). The transfer must
be exactly `transfer(smartAccount, amount)` on the token, with no value, in its canonical encoding. Each payload holds
only the API's own fields: `bytes` for the enrol signature, `to`, `data` and `value` for the transfer, each with
`generation` and `expiresAt`. The enrol step may also name its agent in `agentAccountId`, the account the signature lets act on the owner's smart
account, as a CAIP-10 id (`eip155:<chain>:<address>`). It sits on the step, outside the payload, and the checks before
signing do not read it: if you keep a list of the agents you trust, compare it before the wallet opens.

The check pays whatever `smartAccount` you pass it. It comes from the API's answer, and the check cannot vouch
for it: like the vault check, it catches a wrong step, never a wrong record. If you hold your own record of the
owner's smart account, pass that one.

**The enrol signature is blind.** It is a 32-byte hash the provider builds, and the provider does not publish how. The
check confirms its kind, purpose, chain and length, but nothing about what it commits to. `personal_sign`'s prefix
means it cannot be replayed as a transaction. It can still count as an off-chain approval: many smart accounts
accept a `personal_sign` over a 32-byte hash as their signature (ERC-1271), so a blind hash could approve more
than enrolment. The API guards what it enrols. Before the hash is offered for signing,
it refuses an enrolment whose agent it does not recognise. Tell the owner it is a hash they cannot read,
signed to enrol in the portfolio they chose.

## Submit a step

`requests.steps.submit({ path: { requestId, stepId }, body })` hands a step's result back. The answer is the request as
it now stands. The body is one of:

| `kind` | Fields | For |
|---|---|---|
| `signature` | `signature` | A `sign_message` or `sign_typed_data` step. |
| `transaction` | `txHash`, `wallet` (`{ nonce, from, blockNumber }` or `null`; below) | A `send_transaction` step that was sent. |
| `attempt` | `attemptId`, `broadcast`: `unknown` or `declined` | A `send_transaction` step the wallet is about to be asked for (`unknown`), or one it sent nothing for (`declined`). `attemptId` is your own name for one time the wallet is asked. |
| `refresh` | `expectedGeneration` | A step's payload, by the `generation` you hold. |
| `bundle` | `id`, `status` | A bundle sent with `wallet_sendCalls`: `id` is the batch id the wallet answered, `status` its raw `wallet_getCallsStatus` answer. Submitted on the bundle's first step. |

`wallet` is what the wallet itself returns for that transaction hash. Pass on its `nonce`, `from` and `blockNumber` as given.
`blockNumber` is `null` until the wallet has the transaction in a block, then the block it was mined in. If the wallet has
no answer for the hash, send `wallet: null`.

If your wallet sends the approval and the deposit together, report the batch id. Hand a `bundle` back while the batch is pending too. Until its status names a transaction for every step, the batch counts
as an attempt that may have been sent, whose `attemptId` is the batch id: keep polling and submit again. If the wallet says
it sent nothing, report that `attemptId` as `declined` on the same step. The API still checks each step on its own node.

The "For" column is guidance from the field names: the API document lists the body shapes but
not which step takes which. It does not say which body a `send_solana_transaction` step takes, nor
exactly what `refresh` returns beyond the request.

```ts
import { createClient } from '@temporalabs/client'
import type { Request, Step } from '@temporalabs/client'

// Your own wallet code, run by the owner.
declare const wallet: {
  switchChain(chainId: string): Promise<void>
  // `personal_sign` of the raw bytes (viem: `signMessage({ message: { raw: bytes } })`); never a signature over the
  // bytes as a bare digest.
  personalSignRaw(bytes: string): Promise<string>
  signTypedData(typedData: unknown): Promise<string>
  sendTransaction(tx: { to: string; data: string; value: string }): Promise<string>
}
// True only for the wallet's explicit refusal by the owner (EIP-1193 code 4001, wherever your wallet library puts it).
// Never for a timeout, a lost connection or any other error.
declare function ownerRefused(error: unknown): boolean
declare const token: string
declare let request: Request

const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

type Known = 'sign_message' | 'sign_typed_data' | 'send_transaction'
const is = <K extends Known>(s: Step, kind: K): s is Extract<Step, { kind: K }> => s.kind === kind

// Check the steps before anything is signed (above), with the time as `now`: checkSteps for a vault, the two
// portfolio checks for a portfolio. A portfolio withdrawal's check takes `signed`, the typed data signed so far, in its intent.
declare function checkBeforeSigning(steps: Request['steps'], signed: readonly unknown[]): { ok: true } | { ok: false; reason: string }

/** The step the API asks for now, by `next`: only `send`, `sign` and `sign_again` ask the wallet for anything. */
function stepToDo({ next, steps }: Request): Step | undefined {
  const id = next.kind === 'send' || next.kind === 'sign_again' ? next.stepId : next.kind === 'sign' ? (next.stepIds as string[])[0] : undefined
  const step = steps.find((s) => s.stepId === id)
  // A `send` is for a transaction and the other two for a signature: anything else is left alone.
  return step && (next.kind === 'send') === is(step, 'send_transaction') ? step : undefined
}

const signed: unknown[] = []
const done = new Set<string>()
for (let step = stepToDo(request); step; step = stepToDo(request)) {
  if (!('payload' in step) || !step.payload || typeof step.chainId !== 'string') break
  const { generation, expiresAt } = step.payload as { generation: number; expiresAt: string }
  // Each goes to the wallet once. A transaction is known by its chain, contract and function, whatever its step is called
  // and whatever its amount. A withdrawal's signature is asked for again only with a new
  // `generation`, and the enrolment is signed once.
  const once = is(step, 'send_transaction') && step.payload
    ? `${step.chainId} ${step.payload.to} ${step.payload.data.slice(0, 10)}`.toLowerCase()
    : is(step, 'sign_message') ? 'enrolment' : `${step.stepId}.${generation}`
  if (done.has(once) || Date.parse(expiresAt) <= Date.now()) break
  // `request` is replaced by each answer: check its current copy before every signature.
  const verdict = checkBeforeSigning(request.steps, signed)
  if (!verdict.ok) throw new Error(`not signing: ${verdict.reason}`)
  const path = { requestId: request.requestId, stepId: step.stepId }
  await wallet.switchChain(step.chainId)
  let r
  let txHash: string | undefined
  if (is(step, 'sign_message') && step.payload) {
    done.add(once)
    r = await client.requests.steps.submit({ path, body: { kind: 'signature', signature: await wallet.personalSignRaw(step.payload.bytes) } })
  } else if (is(step, 'sign_typed_data') && step.payload) {
    done.add(once)
    const signature = await wallet.signTypedData(step.payload.typedData)
    signed.push(step.payload.typedData)
    r = await client.requests.steps.submit({ path, body: { kind: 'signature', signature } })
  } else if (is(step, 'send_transaction') && step.payload) {
    // Report the attempt before the wallet is asked, and ask it only once the API shows that report on the step.
    const attemptId = crypto.randomUUID()
    const report = (broadcast: 'unknown' | 'declined') => client.requests.steps.submit({ path, body: { kind: 'attempt', attemptId, broadcast } })
    let told = await report('unknown')
    // A report that got no clear answer is repeated under the same `attemptId`.
    if (!told.ok && told.error.outcome !== 'refused') told = await report('unknown')
    if (!told.ok) {
      console.error(told.error.outcome, told.error.code, told.error.message, attemptId)
      break
    }
    request = told.body
    const shown = request.steps.find((s) => s.stepId === step.stepId) as { state: string; attemptId?: string; broadcast?: string; payload?: { generation: number } } | undefined
    if (request.state !== 'requires_action' || shown?.state !== 'ready' || shown.attemptId !== attemptId || shown.broadcast !== 'unknown' || shown.payload?.generation !== generation) {
      // The step was taken elsewhere, so the wallet is not asked: take this attempt back.
      const ended = await report('declined')
      if (!ended.ok) console.error(ended.error.outcome, ended.error.code, ended.error.message, attemptId)
      break
    }
    done.add(once)
    // Hand the wallet only the checked fields, never the whole payload.
    const { to, data, value } = step.payload
    try {
      txHash = await wallet.sendTransaction({ to, data, value })
    } catch (error) {
      // Anything but the owner's refusal leaves the attempt `unknown`: the transaction may have gone out.
      if (ownerRefused(error)) {
        done.delete(once)
        const ended = await report('declined')
        if (ended.ok) request = ended.body
        else console.error(ended.error.outcome, ended.error.code, ended.error.message)
      }
      break
    }
    r = await client.requests.steps.submit({ path, body: { kind: 'transaction', txHash, wallet: null } })
  } else {
    break // a kind this code does not handle
  }
  if (!r.ok) {
    // Stop, and keep the hash: a transaction the wallet sent still stands, whatever the outcome of reporting it.
    console.error(r.error.outcome, r.error.code, r.error.message, txHash)
    break
  }
  request = r.body
}
```

**Follow `next`, not a step's `state`.** A step can be `ready` when its transaction may already have gone out. When the
loop ends, `next` says why:

| `next.kind` | What to do |
|---|---|
| `send`, `sign`, `sign_again` | The owner refused in the wallet, the payload ran out, or the check or this code did not go on. Read the request again with `requests.get`. |
| `hand_back` | The wallet may have sent the step's transaction. **Never send it again.** Find its hash in the wallet and submit it as a `transaction`. |
| `wait` | Read the request again after `retryAfterMs`. |
| `done`, `failed`, `cancelled`, `expired` | Nothing more to sign or send. |

Keep `signed` and `done` with the request for as long as it is open: a loop that starts again without them has forgotten
what the wallet already did.

**Report an attempt before the wallet is asked.** Submit an `attempt` with a new `attemptId` and `broadcast:
'unknown'`, and open the wallet only once the API accepts it and its answer has the request still `requires_action`,
and the step still `ready` with your `attemptId` and the same `payload` (by its `generation`) on it. If the report gets no clear answer, repeat it with the same `attemptId`. Until it
is accepted, do not hand the step to the wallet and do not report it `declined`: of two reports, the one that arrives
last counts. If an accepted report's answer does not show that, a hash or another attempt got there first: keep the
wallet closed, report your `attemptId` as `declined`, read the request again and follow its `next`. If your code then
stops at any point, the API still knows that the transaction may have gone out. Afterwards:

- **The wallet gave a hash:** submit it as a `transaction`.
- **You know nothing was signed:** submit the same `attemptId` with `broadcast: 'declined'`. You know it only when you never
  opened the wallet, or the wallet answered with the owner's explicit refusal. If that report fails, submit it again.
- **Anything else,** such as a wallet that does not answer, a timeout or another error: leave it `unknown`, and never send
  the step again. Find the transaction's hash in the wallet and submit it.

The loop also stops at a second step that calls the same function of the same contract, such as a token approval set to 0
and then to an amount, and at a second enrolment signature. It leaves such a step for you to read and decide on. Before
you sign an enrolment again, ask the owner.

`requests.steps.submit` is a write. If its outcome is `unknown`, the API may have taken the step: never submit it again
blind. Read the request with `requests.get` first ([Errors](errors.md)). If the step does not show a transaction the
owner's wallet already sent, submit the same `txHash` again.

If its outcome is `failed`, submit the same body again later.

Either way, a transaction the owner's wallet already sent still stands. Keep its `txHash` until the step shows it. Do not
run the loop above again for that step, which would send a second one, and do not start a new request.

## Follow a request

`requests.get({ path: { requestId } })` reads a request by its id. When you do not have the id,
`requests.lookup` finds it by exactly one of `nonce`, `txHash` (both 32-byte hex) or `operationId`. The
types allow only one key per call.

```ts
import { createClient } from '@temporalabs/client'

declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

const byId = await client.requests.get({ path: { requestId: 'req_0123456789abcdef' } })
const byHash = await client.requests.lookup({
  query: { txHash: '0x0000000000000000000000000000000000000000000000000000000000000000' },
})
const byOperation = await client.requests.lookup({ query: { operationId: 'op-123' } })

if (byId.ok) console.log(byId.body.state)
if (byHash.ok) console.log(byHash.body.requestId)
if (!byOperation.ok && byOperation.error.code === 'not_found') {
  // None found just now. That does not mean the withdrawal is gone: try again later.
}
```

### A withdrawal found by its operationId

A withdrawal request can be looked up by its `operationId` (a `sign_typed_data` step carries one), with
`requests.lookup`. The answer may carry `operation: { id, state }`, where `state` is `running`, `completed`,
`failed` or `cancelled` (or a newer value), and no steps: `steps` is empty and its `expiresAt` bounds nothing,
since nothing is left to sign. Follow it by `operation.state`.

A `not_found` answer for an `operationId` means none was found for this owner just now, never that the
withdrawal is gone: an operation that has only just been accepted may not be listed yet.

## Cancel

`requests.cancel({ path: { requestId } })` asks the API to cancel the request and answers with the request. Steps
not yet submitted are stopped; a step already submitted is not taken back. It is
a write: on an `unknown` outcome, read the request with `requests.get` rather than sending it again.

```ts
import { createClient } from '@temporalabs/client'

declare const token: string
const client = createClient({ baseUrl: 'https://<api origin>', clientKey: requireEnv('TEMPORALABS_CLIENT_KEY'), ownerToken: token })

const r = await client.requests.cancel({ path: { requestId: 'req_0123456789abcdef' } })
if (r.ok) console.log(r.body.state)
```

## Gates

A gate is a condition an owner or a request has to meet. Gate ids include `allowlist`, `wallet-check`,
`minimum`, `product-status`, `token`, `chain`, `enrolled`, `market-hours`, `stand-aside`, `holdings`,
`sizing`, `vault-live`, `vault-terms`, `allowance`, `rate-limit` and `gas-funds`, and a newer API may add more.
A request refused at `gas-funds` has `error.code` `gate_failed`. Its entry in `error.gates` has the code
`insufficient_gas_funds` and carries `funds`: the chain, the address, the native balance and the amount `needed`.

Gates appear in three places:

- `product.gates`: the gate ids that apply to the product.
- `account.gates`: each gate's `status` for this owner (`pass`, `fail` or `pending`), with an optional
  `code`, `reason` and `satisfy`.
- `error.gates` on a refusal (for example `gate_failed`): the gates that stopped it, each with an `id`
  and an optional `code`, `reason` and `satisfy`.

Some names are changing: the older ones leave in the API's version 0.2.9. A gate whose name is changing carries `newId` beside its `id`, and `newCode`
beside its `code`: read `newId ?? id` and `newCode ?? code`. A failed interaction can carry `newReason` beside its
`reason` in the same way.

Three of them, in words: `allowlist` means the owner's wallet must be on the product's list, which is the joining
condition of an invite-only product; `minimum` means the amount must reach the product's minimum; `vault-terms` means
the amount must meet the terms of the vault itself, checked when a deposit is quoted.

`satisfy`, when present, says what would meet the gate:

| `kind` | Fields | What to do |
|---|---|---|
| `handoff` | `url` | Send the owner to the URL, if it is an `https` URL. Refuse any other scheme. |
| `wait` | `until` (optional) | Try again later; after `until`, when given. A `market-hours` gate that does not pass carries `wait` with `until`. |
| `adjust` | `field`, optional `min` and `max` | Change the named input, within `min` and `max` when given. |
| `acknowledge` | `field`, `requestIds`, optional `more` | Tell the owner about every earlier request listed, then send the call again with those ids in the named `field`. See [An earlier request that may still go through](#an-earlier-request-that-may-still-go-through). |

Other kinds may come; each has at least a `kind`. When a gate carries no `satisfy`, its `reason` is the
explanation.

```ts
import type { ApiError } from '@temporalabs/client'

export function explain(error: ApiError): string[] {
  return (error.gates ?? []).map((g) => {
    const s = g.satisfy
    if (s?.kind === 'handoff' && 'url' in s) return `${g.id}: continue at ${String(s.url)}`
    if (s?.kind === 'wait') return `${g.id}: wait${'until' in s && s.until ? ` until ${String(s.until)}` : ''}`
    if (s?.kind === 'adjust' && 'field' in s) return `${g.id}: change ${String(s.field)}`
    if (s?.kind === 'acknowledge') return `${g.id}: an earlier request may still go through`
    return `${g.id}: ${g.reason ?? 'not met'}`
  })
}
```
