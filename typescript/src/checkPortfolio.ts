/**
 * The checks before signing for a portfolio's steps: what this client puts in front of the owner's wallet for a
 * portfolio withdrawal or deposit. Like `checkStep` for a vault, each one reads the step's own bytes and compares them with
 * what the caller knows; nothing a step says about itself is trusted. Nothing here calls the network or signs.
 *
 * **A withdrawal** is one or more EIP-712 authorizations, the provider's `Withdrawal` struct. Admitted, and nothing else:
 *   - the struct exactly: its domain name and version (`1` for a plain transfer, `2` for a sale), its field lists IN
 *     ORDER (a reordered struct hashes differently), no field shown that is not signed and none signed that is not read;
 *   - on the portfolio's chain, debiting the owner's smart account (`verifyingContract`), paying the owner's own wallet
 *     (`recipientAccountId`), for the named portfolio;
 *   - a sale settles in the settlement asset; a plain transfer moves only that asset;
 *   - each amount a whole number of units above zero, each asset named once, each entry exactly `{ assetId, amountRaw }`;
 *   - expiring in the future, and no later than `maxLifetimeSeconds` from now (the provider gives ten minutes); `now`
 *     and the lifetime must be finite numbers, the lifetime above zero, or nothing is admitted;
 *   - each batch exactly the plan the API attached to its step (same kind, every asset at exactly its amount, every
 *     signed asset planned, none planned twice);
 *   - each asset's total over every batch at most the asked fraction (or all) of what the caller says the smart account
 *     holds, which the caller reads from the API's `positions`. An asset not held is refused, and so are holdings that
 *     name one asset twice, in whatever letter case;
 *   - `signed`, what the owner has already signed for this request, counts toward those totals, expired or not. Each entry
 *     passes the same checks as a step, its expiry aside, and a nonce stands for one authorization only.
 * Every chain, account and asset id is read with one strict parser: `eip155:<reference>` with no leading zero, and a
 * 20-byte address compared in any letter case, refused when mixed case with a wrong EIP-55 checksum. The portfolio's
 * chain must be an EVM chain the API serves (`SERVED_CHAINS`).
 *
 * **A deposit** is the enrol signature (only when not yet enrolled), then the transfer of the deposit token to the
 * smart account the API names for this owner. Admitted: `[enrol, transfer]`, `[transfer]`, or `[enrol]` when no amount
 * was asked. The transfer is exactly `transfer(smartAccount, amount)` on the token, on the portfolio's chain, with no
 * value, in its canonical encoding.
 *
 * ⚠️ **The enrol signature is blind.** Its payload is a 32-byte hash the provider builds, and the provider does not publish
 * how. This check confirms its kind, purpose, chain and length, and nothing about what it commits to. `personal_sign`'s
 * prefix means the signature cannot be replayed as a transaction, but many smart accounts accept a `personal_sign` over a
 * 32-byte hash as an ERC-1271 signature, so a blind hash may still count as an off-chain approval. What the hash enrols
 * is guarded only by the API, which refuses an enrolment whose agent is not on its allow list before the hash is offered
 * for signing.
 */
import { decodeCall } from './abi/calldata.js'
import { CHAIN, UINT256_DIGITS, isAddress, same, servedChain } from './evm.js'
import { NOT_A_LIST, PAYLOAD_FIELDS, UNREADABLE, isPlainList, orEmpty, ownFieldsOnly, payloadOf, refusing } from './check.js'

/** What the owner asked to withdraw from a portfolio, and what the caller knows independently of the steps. */
export type PortfolioWithdrawalIntent = {
  /** The connected wallet: the only recipient there is. */
  owner: string
  /** The smart account the API names for this owner's portfolio (the request's `smartAccount`). */
  smartAccount: string
  /** The portfolio the owner chose. */
  portfolioId: string
  /** The portfolio's chain, as `eip155:<reference>`. */
  chain: string
  /** The asset a sale settles in, and the only one a plain transfer may move. */
  settlementAssetId: string
  /** All of each holding, or a fraction of each, as a decimal above 0 and at most 1 with up to 18 places. */
  amount: { kind: 'all' } | { kind: 'fraction'; value: string }
  /**
   * What the smart account holds, raw units by asset id, as the caller read it from `positions` before the first
   * signature. Keep the same holdings for the whole request: `signed` still counts a batch that has since moved them.
   */
  holdings: Readonly<Record<string, string>>
  /**
   * The typed data the owner has already signed for this request, each as it was signed: an empty list before the first
   * signature. Always pass it when you sign in turns (the result's `pending` is not empty, or you check again between
   * signatures): left out, the check sees only the steps it is given.
   */
  signed?: readonly unknown[]
  /** Now, in milliseconds since the epoch. */
  now: number
  /** The longest an authorization may stay valid from now. One hour when left out. */
  maxLifetimeSeconds?: number
}

/** What the owner asked to deposit into a portfolio. */
export type PortfolioDepositIntent = {
  /** The portfolio's chain, as `eip155:<reference>`. */
  chain: string
  /** The deposit token's contract on that chain. */
  tokenAddress: string
  /** The smart account the API names for this owner (the request's `smartAccount`). */
  smartAccount: string
  /** The raw amount asked for. Left out for an enrol-only request. */
  amount?: string
}

/**
 * The parts of a step these checks read. Any release's step type fits it, including the client's own `Step`, so
 * `request.steps` is passed as it is; a step of a kind a check does not take is refused when it runs.
 */
export type PortfolioStepToCheck = {
  readonly kind: string
  readonly chainId?: unknown
  readonly purpose?: unknown
  readonly plan?: unknown
  readonly payload?: unknown
}
const TYPED_DATA_FIELDS = ['domain', 'types', 'primaryType', 'message'] as const
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `expiresAt` is the earliest expiry among the batches still to sign; with none to sign, among the signed ones shown. */
export type PortfolioWithdrawalCheck =
  | { ok: true; kinds: ('transfer' | 'sale')[]; totals: { assetId: string; amount: string; held: string }[]; expiresAt: Date; pending: number[] }
  | { ok: false; step: number | null; reason: string }
export type PortfolioDepositCheck = { ok: true; pending: number[] } | { ok: false; step: number | null; reason: string }

const DOMAIN_NAME = 'Glider Withdrawal Authorization'
const FIELDS = {
  transfer: [
    ['portfolioId', 'string'],
    ['recipientAccountId', 'string'],
    ['assets', 'WithdrawalAsset[]'],
    ['nonce', 'bytes32'],
    ['expiresAt', 'uint256'],
  ],
  sale: [
    ['portfolioId', 'string'],
    ['recipientAccountId', 'string'],
    ['assets', 'WithdrawalAsset[]'],
    ['nonce', 'bytes32'],
    ['expiresAt', 'uint256'],
    ['liquidate', 'bool'],
    ['settlementAssetId', 'string'],
  ],
} as const
const ASSET_FIELDS = [
  ['assetId', 'string'],
  ['amountRaw', 'string'],
] as const
// EIP-712's own order for the domain fields it uses.
const DOMAIN_FIELDS = [
  ['name', 'string'],
  ['version', 'string'],
  ['chainId', 'uint256'],
  ['verifyingContract', 'address'],
] as const
const DEFAULT_LIFETIME_S = 3_600
const MS_PER_S = 1_000
/** The last second of the year 9999: the latest time a date shows in both languages. */
const LAST_SECOND = 253_402_300_799
const FRACTION_PLACES = 18

// A raw amount is a uint256: at most 78 digits. Anything longer can never match a chain value, so it is refused
// as malformed, and no client spends unbounded time converting it.
const RAW_POSITIVE = new RegExp(`^[1-9][0-9]{0,${UINT256_DIGITS - 1}}$`)
const DIGITS = new RegExp(`^[0-9]{1,${UINT256_DIGITS}}$`)
const BYTES32 = /^0x[0-9a-fA-F]{64}$/
const ACCOUNT = /^eip155:([1-9][0-9]*):(0x[0-9a-fA-F]{40})$/
const ASSET = /^eip155:([1-9][0-9]*)\/erc20:(0x[0-9a-fA-F]{40})$/

/** `eip155:<ref>/erc20:<address>` as one comparable string, or null. One parser for every asset id. */
const assetKey = (v: unknown): string | null => {
  const m = typeof v === 'string' ? ASSET.exec(v) : null
  return m && isAddress(m[2]) ? `eip155:${m[1]}/erc20:${m[2]!.toLowerCase()}` : null
}
const chainRef = (v: unknown): string | null => (typeof v === 'string' ? (CHAIN.exec(v)?.[1] ?? null) : null)
const keysAre = (o: object, want: readonly string[]) => {
  const k = Object.keys(o)
  return ownFieldsOnly(o) && k.length === want.length && want.every((w) => k.includes(w))
}
/** The struct's fields exactly as listed, in order, or false. */
const fieldsAre = (list: unknown, want: readonly (readonly [string, string])[]) =>
  isPlainList(list) &&
  list.length === want.length &&
  list.every((x, i) => {
    const f = x as { name?: unknown; type?: unknown } | null
    return f !== null && typeof f === 'object' && keysAre(f, ['name', 'type']) && f.name === want[i]![0] && f.type === want[i]![1]
  })

/** `all`, or the fraction as `num / den`; null for anything else. */
function fractionOf(amount: PortfolioWithdrawalIntent['amount']): { num: bigint; den: bigint } | null {
  // Read as unknown: plain JavaScript and JSON reach this check without the types.
  const a = amount as { kind?: unknown; value?: unknown } | null | undefined
  if (a?.kind === 'all') return { num: 1n, den: 1n }
  if (a?.kind !== 'fraction' || typeof a.value !== 'string') return null
  const m = new RegExp(`^(0|1)(?:\\.(\\d{1,${FRACTION_PLACES}}))?$`).exec(a.value)
  if (!m) return null
  const den = 10n ** BigInt(FRACTION_PLACES)
  const num = BigInt(m[1]!) * den + BigInt((m[2] ?? '').padEnd(FRACTION_PLACES, '0'))
  return num === 0n || num > den ? null : { num, den }
}

const NONCE_REUSED = 'it has the nonce of another authorization that says something else'
const NOT_THE_FORM = "it is not in the form the provider's withdrawal authorization takes"
/** What the intent fixes for every batch, read once before any step. */
type Terms = { ref: string; settlement: string; held: ReadonlyMap<string, bigint>; fraction: { num: bigint; den: bigint }; nowS: number; lifetimeS: number }
/** An authorization that passed its checks: its kind, its expiry, what it moves, its nonce, and all it says as one string. */
type Batch = { shape: 'transfer' | 'sale'; expiry: number; signed: Amounts; nonce: string; content: string }

/** The intent's terms, or the reason the whole withdrawal is refused. */
function withdrawalTerms(steps: readonly PortfolioStepToCheck[], intent: PortfolioWithdrawalIntent): Terms | string {
  if (!isAddress(intent.owner)) return 'the owner is not an address'
  if (!isAddress(intent.smartAccount)) return 'the smart account is not an address'
  const ref = servedChain(intent.chain)
  if (!ref) return `the chain ${JSON.stringify(intent.chain)} is not an EVM chain the API serves`
  const settlement = assetKey(intent.settlementAssetId)
  if (!settlement) return 'the settlement asset is not an asset id'
  const fraction = fractionOf(intent.amount)
  if (!fraction) return 'the fraction asked for is not a decimal above 0 and at most 1'
  if (!Array.isArray(steps)) return NOT_A_LIST
  if (steps.length === 0) return 'a withdrawal with no steps has nothing to check'
  // Every comparison with NaN is false, so a clock or a lifetime that is not a finite number would admit any expiry.
  if (typeof intent.now !== 'number' || !Number.isFinite(intent.now)) return 'now is not a finite number of milliseconds'
  const lifetimeS = intent.maxLifetimeSeconds ?? DEFAULT_LIFETIME_S
  if (typeof lifetimeS !== 'number' || !Number.isFinite(lifetimeS) || lifetimeS <= 0) return 'the longest lifetime is not a finite number of seconds above zero'
  const held = readHoldings(intent.holdings)
  if (typeof held === 'string') return held
  return { ref, settlement, held, fraction, nowS: intent.now / MS_PER_S, lifetimeS }
}

/**
 * What the caller says the smart account holds, by asset. An entry that is not an asset id with a raw amount, a string
 * of digits, counts as nothing held. Holdings that name one asset twice say two things about it, so they are refused.
 */
function readHoldings(holdings: unknown): ReadonlyMap<string, bigint> | string {
  if (!isRecord(holdings)) return 'the holdings are not a mapping of asset ids to raw amounts'
  const held = new Map<string, bigint>()
  for (const [id, raw] of Object.entries(holdings)) {
    const k = assetKey(id)
    if (k === null) continue
    if (held.has(k)) return 'the holdings name the same asset twice'
    held.set(k, typeof raw === 'string' && DIGITS.test(raw) ? BigInt(raw) : 0n)
  }
  return held
}

/**
 * An authorization's typed data: its form, who it debits and pays, for which portfolio, when it expires, and what it
 * moves. The batch, or the reason it is refused. Whether it is still valid is asked apart (`validNow`).
 */
function readAuthorization(typedData: unknown, terms: Terms, intent: PortfolioWithdrawalIntent): Batch | string {
  const { ref } = terms
  // Exactly the four EIP-712 fields: anything else beside them would reach the wallet unread.
  if (!isRecord(typedData) || !keysAre(typedData, TYPED_DATA_FIELDS)) return NOT_THE_FORM
  const a = typedData as { domain?: Record<string, unknown>; types?: Record<string, unknown>; primaryType?: unknown; message?: Record<string, unknown> }
  const domain = a.domain ?? {}
  const types = a.types ?? {}
  const m = a.message ?? {}
  const sale = m['liquidate'] === true
  const shape = sale ? 'sale' : 'transfer'

  if (a.primaryType !== 'Withdrawal' || domain['name'] !== DOMAIN_NAME || domain['version'] !== (sale ? '2' : '1')) return NOT_THE_FORM
  if (!keysAre(domain, DOMAIN_FIELDS.map((f) => f[0]))) return NOT_THE_FORM
  if (Object.keys(types).some((t) => t !== 'Withdrawal' && t !== 'WithdrawalAsset' && t !== 'EIP712Domain') || !ownFieldsOnly(types)) return NOT_THE_FORM
  // A domain type, if present, replaces the one the signature uses: the standard four, in EIP-712's order.
  if (types['EIP712Domain'] !== undefined && !fieldsAre(types['EIP712Domain'], DOMAIN_FIELDS)) return NOT_THE_FORM
  if (!fieldsAre(types['Withdrawal'], FIELDS[shape]) || !fieldsAre(types['WithdrawalAsset'], ASSET_FIELDS)) return NOT_THE_FORM
  if (!keysAre(m, FIELDS[shape].map((f) => f[0]))) return NOT_THE_FORM

  if (typeof domain['chainId'] !== 'number' || String(domain['chainId']) !== ref) return `it is for chain ${String(domain['chainId'])}, not ${intent.chain}`
  if (typeof domain['verifyingContract'] !== 'string' || !isAddress(domain['verifyingContract']) || !same(domain['verifyingContract'], intent.smartAccount)) {
    return `it would take funds from ${String(domain['verifyingContract'])}, not the smart account ${intent.smartAccount}`
  }
  if (m['portfolioId'] !== intent.portfolioId) return 'it is for another portfolio'
  const to = typeof m['recipientAccountId'] === 'string' ? ACCOUNT.exec(m['recipientAccountId']) : null
  if (!to || to[1] !== ref || !isAddress(to[2]) || !same(to[2]!, intent.owner)) return `it would pay ${String(m['recipientAccountId'])}, not the owner ${intent.owner} on ${intent.chain}`
  if (sale && assetKey(m['settlementAssetId']) !== terms.settlement) return `it settles in ${String(m['settlementAssetId'])}, not ${intent.settlementAssetId}`
  if (typeof m['nonce'] !== 'string' || !BYTES32.test(m['nonce'])) return NOT_THE_FORM

  const raw = m['expiresAt']
  const expiry = typeof raw === 'number' ? raw : typeof raw === 'string' && DIGITS.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(expiry) || expiry <= 0) return NOT_THE_FORM

  const signed = signedAssets(m, sale, terms, intent)
  if (typeof signed === 'string') return signed
  const nonce = m['nonce'].toLowerCase()
  // The form is fixed above, so these are all that two authorizations can differ in. A string is compared as it is
  // written, since it is signed that way.
  const assets = (m['assets'] as { assetId: string; amountRaw: string }[]).map((x) => [x.assetId, x.amountRaw])
  const content = JSON.stringify([shape, m['recipientAccountId'], assets, nonce, expiry, sale ? m['settlementAssetId'] : null])
  return { shape, expiry, signed, nonce, content }
}

/** The reason an authorization is not one to sign now, or null. */
function validNow(expiry: number, terms: Terms): string | null {
  if (expiry <= terms.nowS) return 'it has expired'
  if (expiry > terms.nowS + terms.lifetimeS) return `it stays valid for more than ${terms.lifetimeS} seconds`
  return null
}

/** The reason a step's batch is not the plan the API attached to it, or null. */
function notThePlan(s: PortfolioStepToCheck, { shape, signed }: Batch): string | null {
  const sale = shape === 'sale'
  // The API's own plan for this batch: what it asked the provider for. The signed batch must be exactly that, both ways:
  // every planned asset signed at its amount, every signed asset planned, and no asset planned twice. A batch with no
  // plan is refused (the API attaches one to every batch; without it only the holdings bound would be left).
  const plan = readPlan(s.plan)
  const matches =
    isRecord(s.plan) &&
    s.plan.liquidate === sale &&
    plan !== null &&
    plan.size === signed.size &&
    [...plan].every(([k, p]) => signed.get(k)?.amount === p.amount) &&
    [...signed.keys()].every((k) => plan.has(k))
  return matches ? null : "it is not the plan the API attached to this step: another kind, another amount, an asset added or left out, or one named twice"
}

/** What the owner has already signed for this request, by nonce, or the reason the whole withdrawal is refused. */
function readSigned(given: unknown, terms: Terms, intent: PortfolioWithdrawalIntent): Map<string, Batch> | string {
  const out = new Map<string, Batch>()
  if (given === undefined) return out
  if (!isPlainList(given)) return 'signed is not a list of the typed data already signed'
  for (const [i, typedData] of given.entries()) {
    const batch = readAuthorization(typedData, terms, intent)
    if (typeof batch === 'string') return `entry ${i} of signed cannot be counted: ${batch}`
    const had = out.get(batch.nonce)
    if (had && had.content !== batch.content) return `entry ${i} of signed cannot be counted: ${NONCE_REUSED}`
    out.set(batch.nonce, batch)
  }
  return out
}

/**
 * What a batch moves: each asset once, a token on the portfolio's chain, a whole amount above zero, and only the
 * settlement asset unless it is a sale. The amounts, or the reason the batch is refused.
 */
function signedAssets(m: Record<string, unknown>, sale: boolean, terms: Terms, intent: PortfolioWithdrawalIntent): Amounts | string {
  const assets = Array.isArray(m['assets']) ? (m['assets'] as unknown[]) : []
  if (assets.length === 0) return 'it names no asset'
  if (!isPlainList(assets)) return NOT_THE_FORM
  const signed: Amounts = new Map()
  for (const x of assets) {
    if (!isRecord(x)) return NOT_THE_FORM
    const e = x as { assetId?: unknown; amountRaw?: unknown }
    const key = assetKey(e.assetId)
    if (!key || terms.ref !== key.split(/[:/]/)[1] || typeof e.amountRaw !== 'string' || !RAW_POSITIVE.test(e.amountRaw)) {
      return `it names an asset that is not a token on ${intent.chain}, or an amount that is not a whole number of units above zero`
    }
    if (!keysAre(e, ASSET_FIELDS.map((f) => f[0]))) return NOT_THE_FORM
    if (signed.has(key)) return 'it names the same asset twice'
    if (!sale && key !== terms.settlement) return 'it would move a holding other than the settlement asset without selling it'
    signed.set(key, { assetId: e.assetId as string, amount: BigInt(e.amountRaw) })
  }
  return signed
}

/**
 * Each asset's total over every batch, against what the caller says the smart account holds. The totals, or the reason
 * the whole withdrawal is refused.
 */
function checkBound(totals: Amounts, intent: PortfolioWithdrawalIntent, terms: Terms): { assetId: string; amount: string; held: string }[] | string {
  const out: { assetId: string; amount: string; held: string }[] = []
  for (const [k, t] of totals) {
    const h = terms.held.get(k) ?? 0n
    if (h === 0n) return `the withdrawal names ${t.assetId}, which the smart account does not hold`
    const allowed = (h * terms.fraction.num) / terms.fraction.den
    if (t.amount > allowed) return `the withdrawal asks for ${t.amount} units of ${t.assetId}, more than ${intent.amount.kind === 'all' ? 'the account holds' : 'the fraction asked of what it holds'} (${allowed} of ${h})`
    out.push({ assetId: t.assetId, amount: t.amount.toString(), held: h.toString() })
  }
  return out
}

/** Every step of a portfolio withdrawal, together: each batch's authorization, then the totals against the holdings. */
export function checkPortfolioWithdrawal(steps: readonly PortfolioStepToCheck[], asked: PortfolioWithdrawalIntent): PortfolioWithdrawalCheck {
  return refusing(() => readPortfolioWithdrawal(steps, asked), { ok: false, step: null, reason: UNREADABLE })
}

function readPortfolioWithdrawal(steps: readonly PortfolioStepToCheck[], asked: PortfolioWithdrawalIntent): PortfolioWithdrawalCheck {
  const intent = orEmpty(asked)
  const whole = (reason: string) => ({ ok: false as const, step: null, reason })
  const terms = withdrawalTerms(steps, intent)
  if (typeof terms === 'string') return whole(terms)

  const kinds: ('transfer' | 'sale')[] = []
  const pending: number[] = []
  const signed = readSigned(intent.signed, terms, intent)
  if (typeof signed === 'string') return whole(signed)
  const totals: Amounts = new Map()
  let earliest = Infinity
  let earliestSigned = Infinity
  // Each authorization once, by its nonce: those already signed, then those the steps bring.
  const seen = new Map(signed)
  const plans: Amounts[] = []
  // Signed batches no step has shown yet: a step that no longer carries its payload may be one of them.
  const unmatched = new Map(signed)
  for (const b of signed.values()) addTo(totals, b.signed)

  for (const [i, given] of steps.entries()) {
    const s = orEmpty(given)
    const refuse = (reason: string) => ({ ok: false as const, step: i, reason })
    if (s.kind !== 'sign_typed_data') return refuse(`a step of kind ${s.kind} is not a withdrawal authorization`)
    if (chainRef(s.chainId) !== terms.ref) return refuse(`the step is on chain ${String(s.chainId)}, not ${intent.chain}`)
    if (s.payload === undefined) {
      // A batch with nothing to sign yet still counts its plan toward the totals, so checking a request in turns, as its
      // batches arrive, cannot admit more than checking it whole.
      if (s.plan !== undefined) {
        const plan = readPlan(s.plan)
        if (!plan) return refuse('its plan cannot be read')
        plans.push(plan)
      }
      pending.push(i)
      continue
    }
    const payload = payloadOf(s.payload, 'sign_typed_data')
    if (!payload) return refuse(`its payload is not an object of only ${PAYLOAD_FIELDS.sign_typed_data.join(', ')}`)
    const batch = readAuthorization(payload.typedData, terms, intent)
    if (typeof batch === 'string') return refuse(batch)
    const had = seen.get(batch.nonce)
    if (had && had.content !== batch.content) return refuse(NONCE_REUSED)
    // One already signed is not signed again, so it may have expired since.
    const reason = (signed.has(batch.nonce) ? null : validNow(batch.expiry, terms)) ?? notThePlan(s, batch)
    if (reason !== null) return refuse(reason)
    kinds.push(batch.shape)
    unmatched.delete(batch.nonce)
    if (signed.has(batch.nonce)) earliestSigned = Math.min(earliestSigned, batch.expiry)
    else earliest = Math.min(earliest, batch.expiry)
    if (had) continue
    seen.set(batch.nonce, batch)
    addTo(totals, batch.signed)
  }
  for (const plan of plans) {
    // A signed step whose payload is gone is counted already. A plan authorizes nothing: once a step brings a payload with
    // a nonce of its own, that counts.
    const match = [...unmatched].find(([, b]) => sameAmounts(b.signed, plan))
    if (match) unmatched.delete(match[0])
    else addTo(totals, plan)
  }
  if (pending.length === steps.length) return whole('none of the withdrawal steps has anything to sign yet')

  const out = checkBound(totals, intent, terms)
  if (typeof out === 'string') return whole(signed.size > 0 ? `${out}. ${SIGNED_COUNTS}` : out)
  return { ok: true, kinds, totals: out, expiresAt: new Date(Math.min(earliest === Infinity ? earliestSigned : earliest, LAST_SECOND) * MS_PER_S), pending }
}

// True whatever took the total past the bound: a signature already given may still move something, or have moved it.
const SIGNED_COUNTS =
  'What the owner has already signed for this request counts, expired or not, against the holdings read before the first signature. Before starting a new withdrawal, wait until every one of those signatures has expired, check what has already moved, and ask only for what is left'
const TRANSFER_SELECTOR = '0xa9059cbb' // transfer(address,uint256)
const TRANSFER = { [TRANSFER_SELECTOR]: ['address', 'uint'] } as const
const ENROL_PURPOSE = 'enrol'

type Amounts = Map<string, { assetId: string; amount: bigint }>
const addTo = (totals: Amounts, more: Amounts) => {
  for (const [k, v] of more) totals.set(k, { assetId: totals.get(k)?.assetId ?? v.assetId, amount: (totals.get(k)?.amount ?? 0n) + v.amount })
}
const sameAmounts = (a: Amounts, b: Amounts) => a.size === b.size && [...a].every(([k, v]) => b.get(k)?.amount === v.amount)
/** A batch's plan as each asset's amount, or null when it is not a list of distinct assets with whole-unit amounts. */
function readPlan(plan: unknown): Amounts | null {
  if (!isRecord(plan) || !Array.isArray(plan.assets)) return null
  const out: Amounts = new Map()
  for (const p of plan.assets as { assetId?: unknown; amountRaw?: unknown }[]) {
    const k = assetKey(p?.assetId)
    if (k === null || out.has(k) || typeof p.amountRaw !== 'string' || !DIGITS.test(p.amountRaw)) return null
    out.set(k, { assetId: p.assetId as string, amount: BigInt(p.amountRaw) })
  }
  return out
}

/** A portfolio deposit's steps: the enrol signature when there is one, then the transfer. */
export function checkPortfolioDeposit(steps: readonly PortfolioStepToCheck[], asked: PortfolioDepositIntent): PortfolioDepositCheck {
  return refusing(() => readPortfolioDeposit(steps, asked), { ok: false, step: null, reason: UNREADABLE })
}

function readPortfolioDeposit(steps: readonly PortfolioStepToCheck[], asked: PortfolioDepositIntent): PortfolioDepositCheck {
  const intent = orEmpty(asked)
  const whole = (reason: string) => ({ ok: false as const, step: null, reason })
  const ref = servedChain(intent.chain)
  if (!ref) return whole(`the chain ${JSON.stringify(intent.chain)} is not an EVM chain the API serves`)
  if (!isAddress(intent.smartAccount)) return whole('the smart account is not an address')
  if (!isAddress(intent.tokenAddress)) return whole('the token is not an address')
  if (intent.amount !== undefined && (typeof intent.amount !== 'string' || !RAW_POSITIVE.test(intent.amount))) return whole('the amount asked for is zero or not a raw amount')

  if (!Array.isArray(steps)) return whole(NOT_A_LIST)
  const want: ('enrol' | 'transfer')[][] = intent.amount === undefined ? [['enrol']] : [['enrol', 'transfer'], ['transfer']]
  if (!want.some((w) => w.length === steps.length)) return whole(`a portfolio deposit${intent.amount === undefined ? ' with no amount' : ''} with ${steps.length} steps is not a shape this client admits`)
  const shape = want.find((w) => w.length === steps.length)!
  const pending: number[] = []

  for (const [i, given] of (steps as readonly PortfolioStepToCheck[]).entries()) {
    const s = orEmpty(given)
    const refuse = (reason: string) => ({ ok: false as const, step: i, reason })
    const role = shape[i]!
    const isEnrol = s.kind === 'sign_message'
    if ((role === 'enrol') !== isEnrol) return refuse('the steps are not in the order a portfolio deposit takes: the enrol signature, then the transfer')
    if (chainRef(s.chainId) !== ref) return refuse(`the step is on chain ${String(s.chainId)}, not ${intent.chain}`)
    if (role === 'enrol') {
      if (s.purpose !== ENROL_PURPOSE) return refuse(`a signature with purpose ${String(s.purpose)} is not the enrol signature`)
      if (s.payload === undefined) {
        pending.push(i)
        continue
      }
      const enrol = payloadOf(s.payload, 'sign_message')
      if (!enrol) return refuse(`the enrol signature's payload is not an object of only ${PAYLOAD_FIELDS.sign_message.join(', ')}`)
      if (typeof enrol.bytes !== 'string' || !BYTES32.test(enrol.bytes)) return refuse('the enrol signature is not exactly 32 bytes')
      continue
    }
    if (s.kind !== 'send_transaction') return refuse(`a step of kind ${s.kind} is not the deposit transfer`)
    if (s.payload === undefined) {
      pending.push(i)
      continue
    }
    const p = payloadOf(s.payload, 'send_transaction')
    if (!p) return refuse(`the transfer's payload is not an object of only ${PAYLOAD_FIELDS.send_transaction.join(', ')}`)
    if (typeof p.to !== 'string' || typeof p.data !== 'string' || typeof p.value !== 'string') return refuse('the transfer has nothing to send')
    if (p.value !== '0') return refuse('the transfer sends value; a token transfer carries none')
    if (!isAddress(p.to) || !same(p.to, intent.tokenAddress)) return refuse("the transfer is not sent to the deposit token's contract")
    const d = decodeCall(p.data, TRANSFER)
    if (!d.ok && d.refused !== 'canonical') return refuse('the transfer is not a call to transfer(address,uint256)')
    if (!d.ok) return refuse('the calldata is not the canonical encoding of transfer')
    const [recipient, amount] = d.words as [string, bigint]
    if (!same(recipient, intent.smartAccount)) return refuse(`the transfer pays ${recipient}, not the smart account ${intent.smartAccount}`)
    if (intent.amount === undefined || amount !== BigInt(intent.amount)) return refuse("the transfer's amount is not exactly the one asked for")
  }
  return { ok: true, pending }
}
