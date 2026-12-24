/**
 * A ready-made check of the sign-in challenge, for `signIn`'s `check`: the text the owner's wallet is asked to sign must
 * be one of the two messages the API issues, exactly, for this site or API host, this owner and this challenge.
 *
 *   - **For a site** (`origin`), the EIP-4361 message: eleven lines, naming the site's host and its origin.
 *   - **For an owner's own application** (`host`), the plain message: six lines, naming the API's host.
 *
 * Every line is read by its place, so a line that is missing, added, repeated or out of order refuses the message. The
 * statement's wording and the client label are not compared, and the chain id may be any EVM chain the API serves: none
 * of the three changes what the signature is good for. Nothing here calls the network or signs.
 */
import { SERVED_CHAINS, isAddress, toChecksum } from './evm.js'

/** What the caller knows, never a value read from the challenge: the owner, and either its own site or the API's host. */
export type SignInCheckOptions = {
  /** The wallet address that signs in: the `owner` given to `signIn`. */
  owner: string
  /** Now, in milliseconds since the epoch. The system clock when left out. */
  now?: () => number
} & (
  | {
      /** The site's exact origin, such as `https://app.example.com`: the `origin` given to `signIn`, or the key's one site. */
      origin: string
      host?: undefined
    }
  | {
      /** The API's host, such as `api.example.com`, for a sign-in that names no site. */
      host: string
      origin?: undefined
    }
)

/** Returns `true`, or throws an `Error` whose message says why the challenge is refused. `signIn` passes it the nonce. */
export type SignInCheck = (message: string, nonce?: string) => true

const ORIGIN = /^(https?):\/\/([a-z0-9.-]+(?::([1-9][0-9]{0,4}))?)$/
const HOST = /^[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/
/** The port each scheme leaves out of an origin: the API writes none, so an origin that names it would match no message. */
const DEFAULT_PORT: Record<string, string> = { http: '80', https: '443' }
const PRINTABLE = /^[\x20-\x7e\n]*$/
/** What a `Client:` line may hold: one short label of letters, digits and dashes. */
const LABEL = /^[A-Za-z0-9-]{1,64}$/
const NONCE = /^[A-Za-z0-9]{8,}$/
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/
const SITE_HEADER = ' wants you to sign in with your Ethereum account:'
const PLAIN_HEADING = 'Tempora sign-in'
/** The longest a challenge may last, and the furthest ahead its expiry may be. The API gives five minutes. */
const MAX_LIFETIME_MS = 10 * 60_000
/** The longest line, so that a line whose words are not compared cannot fill the wallet's screen. */
const MAX_LINE = 200

/** What a message says, read line by line; or null when it is not in the form. */
type Fields = { place: string; owner: string; uri?: string; chainId?: string; client?: string; nonce: string; issued: string; expires: string }

/** Each line's text after the prefix its place takes, or null when the lines are not exactly those. */
function linesOf(message: string, prefixes: readonly string[]): string[] | null {
  const lines = message.split('\n')
  if (lines.length !== prefixes.length || !lines.every((l, i) => l.startsWith(prefixes[i]!))) return null
  return lines.map((l, i) => l.slice(prefixes[i]!.length))
}

function siteFields(message: string): Fields | null {
  const l = linesOf(message, ['', '', '', '', '', 'URI: ', 'Version: ', 'Chain ID: ', 'Nonce: ', 'Issued At: ', 'Expiration Time: '])
  if (!l || !l[0]!.endsWith(SITE_HEADER) || l[2] !== '' || l[3] === '' || l[4] !== '' || l[6] !== '1') return null
  return { place: l[0]!.slice(0, -SITE_HEADER.length), owner: l[1]!, uri: l[5]!, chainId: l[7]!, nonce: l[8]!, issued: l[9]!, expires: l[10]! }
}

function plainFields(message: string): Fields | null {
  const l = linesOf(message, ['', 'Host: ', 'Client: ', 'Owner: ', 'Nonce: ', 'Issued: '])
  const times = l?.[5]!.split('   Expires: ')
  if (!l || l[0] !== PLAIN_HEADING || l[2] === '' || times?.length !== 2) return null
  return { place: l[1]!, client: l[2]!, owner: l[3]!, nonce: l[4]!, issued: times[0]!, expires: times[1]! }
}

/** A UTC time in the one form the messages carry, in milliseconds, or null; a date that does not exist, or the year 0, is null. */
function timeOf(v: string): number | null {
  const ms = TIME.test(v) && !v.startsWith('0000') ? Date.parse(v) : NaN
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : null
}

/** The host an origin names, or undefined when it is not an origin as a browser writes it. */
function placeOf(origin: unknown): string | undefined {
  const m = typeof origin === 'string' ? ORIGIN.exec(origin) : null
  return m && m[3] !== DEFAULT_PORT[m[1]!] ? m[2] : undefined
}

/**
 * A check for `signIn`'s `check`. Make it from what you know: `signInCheck({ owner, origin })` for a site, or
 * `signInCheck({ owner, host })` for an owner's own application. It throws a `TypeError` at once for an owner, origin or
 * host it cannot compare with.
 */
export function signInCheck(options: SignInCheckOptions): SignInCheck {
  const { owner, now = Date.now } = options
  // Null is read as left out, as Python reads None.
  const origin = options.origin ?? undefined
  const host = options.host ?? undefined
  if (!isAddress(owner)) throw new TypeError('signInCheck needs owner, a wallet address')
  if ((origin === undefined) === (host === undefined)) throw new TypeError('signInCheck needs either origin or host, and not both')
  const place = origin === undefined ? (typeof host === 'string' && HOST.test(host) ? host : undefined) : placeOf(origin)
  if (place === undefined) throw new TypeError(origin === undefined ? 'signInCheck needs host as a lower-case host, with no scheme and no path' : 'signInCheck needs origin as a lower-case origin, such as https://app.example.com, with no path and no default port')
  const checksummed = toChecksum(owner.slice(2))

  const refusal = (message: unknown, nonce: unknown): string | null => {
    if (typeof message !== 'string' || !PRINTABLE.test(message)) return 'the message is not plain text'
    const f = origin === undefined ? plainFields(message) : siteFields(message)
    if (!f) return 'the message is not in the form of a sign-in'
    if (message.split('\n').some((l) => l.length > MAX_LINE)) return 'the message has a line of more than 200 characters'
    if (f.client !== undefined && !LABEL.test(f.client)) return "the message's client is not a short label"
    if (f.place !== place || (origin !== undefined && f.uri !== origin)) return `the message is not for ${origin ?? place}`
    if (f.owner !== checksummed) return 'the message is for another owner'
    if (f.chainId !== undefined && !SERVED_CHAINS.includes(f.chainId)) return 'the message names a chain the API does not serve'
    if (!NONCE.test(f.nonce) || (nonce !== undefined && f.nonce !== nonce)) return "the message's nonce is not the challenge's"
    const issued = timeOf(f.issued)
    const expires = timeOf(f.expires)
    if (issued === null || expires === null || expires <= issued) return "the message's times cannot be read"
    const at = now()
    if (typeof at !== 'number' || !Number.isFinite(at)) return 'now is not a finite number of milliseconds'
    // An issue time ahead of `at` is allowed: the last rule here already keeps the expiry within 10 minutes of it.
    if (expires <= at) return "the message has expired; check this machine's clock if it was just issued"
    if (expires - issued > MAX_LIFETIME_MS) return 'the message is valid for more than 10 minutes'
    if (expires - at > MAX_LIFETIME_MS) return "the message expires more than 10 minutes from now; check this machine's clock"
    return null
  }
  const check: SignInCheck = (message, nonce) => {
    const why = refusal(message, nonce)
    if (why !== null) throw new Error(why)
    return true
  }
  ready.add(check)
  return check
}

const ready = new WeakSet<object>()
/** Whether `check` was made by `signInCheck`, and so takes the challenge's nonce beside its message. */
export const takesNonce = (check: unknown): check is SignInCheck => typeof check === 'function' && ready.has(check)
