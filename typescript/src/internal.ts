/** What both entry points share: the call and result types, the answer checks, and the option checks. Not a package entry point. */
import { z } from 'zod'

import { DEFS, ERROR_BODY, UNKNOWN_CODES } from './generated/spec.js'
import type { ApiError, Operations } from './generated/types.js'

export type Name = keyof Operations
type Part<K extends string, T> = [T] extends [never] ? unknown : { [P in K]: T }
type BodyPart<O extends { body: unknown; bodyRequired: boolean }> = [O['body']] extends [never] ? unknown : O['bodyRequired'] extends true ? { body: O['body'] } : { body?: O['body'] }
// Exactly one lookup key per call.
type OneOf<T> = { [K in keyof T]-?: { [P in K]-?: NonNullable<T[K]> } & { [P in Exclude<keyof T, K>]?: never } }[keyof T]
/** The input of a call that takes none: `{}`. Without it the type would be `unknown`, which accepts anything, the call's options included. */
type NoInput = { path?: never; query?: never; body?: never }
type OrNoInput<T> = unknown extends T ? NoInput : T
/** A call's input: its path, query and body, each present only when the call takes it; `{}` for a call that takes none. requests.lookup takes one key. */
export type InputOf<N extends Name> = N extends 'requests.lookup'
  ? { query: OneOf<Operations[N]['query']> }
  : OrNoInput<Part<'path', Operations[N]['path']> & Part<'query', Operations[N]['query']> & BodyPart<Operations[N]>>
export type OutputOf<N extends Name> = Operations[N]['output']

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never
type NestOne<K extends string, V> = K extends `${infer H}.${infer R}` ? { [P in H]: NestOne<R, V> } : { [P in K]: V }
/** A flat map of dotted names as nested objects: `{ 'a.b.c': F }` becomes `{ a: { b: { c: F } } }`. */
export type Nest<F> = UnionToIntersection<{ [K in keyof F & string]: NestOne<K, F[K]> }[keyof F & string]>

export type Result<T> =
  | { ok: true; status: number; body: T; traceId?: string }
  | { ok: false; status: number; error: ApiError; traceId?: string; /** Seconds to wait before trying again, when the API says. */ retryAfter?: number }

export type CallOptions = { ownerToken?: string; signal?: AbortSignal }

export type Op = { id?: string; stream?: string; method: string; path: string; auth: 'owner' | 'client' | 'none'; response: unknown; outputs?: Record<string, unknown>; events?: Record<string, unknown> }
/** The options both clients share beside their address. */
export type SharedOptions = { clientKey?: string; ownerToken?: string; timeoutMs?: number; fetch?: typeof fetch }

const DEFAULT_TIMEOUT_MS = 30_000
export const TRACE_HEADER = 'x-trace-id'
export const RETRY_AFTER_HEADER = 'retry-after'
/**
 * The authorization header an owner token is sent in. A space or tab at the token's edge is not part of it. A blank token
 * gives a value the header check refuses, so the call is not sent.
 */
export const bearer = (token: string) => {
  const t = String(token).replace(/^[ \t]+|[ \t]+$/g, '')
  return t === '' ? '\0' : `Bearer ${t}`
}

const validators = new Map<unknown, z.ZodType>()
const validator = (schema: unknown): z.ZodType => {
  let v = validators.get(schema)
  if (!v) {
    v = z.fromJSONSchema({ ...(schema as object), $defs: DEFS } as unknown as Parameters<typeof z.fromJSONSchema>[0])
    validators.set(schema, v)
  }
  return v
}

// A domain host is judged as the answer wrote it, before any URL parser maps it: it is refused when, once
// percent-decoded, it holds a character outside ASCII or a label in the internationalised form (`xn--`). URL parsers
// and the Python client map such hosts by different tables and disagree on which are valid; no API answer holds one,
// so both clients refuse them all, and neither maps anything. The host is found as the Python client finds it.
// The schemes whose host the URL parser treats as a domain; the host of any other is opaque and is not read as one.
const DOMAIN_SCHEMES = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'file'])
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
/** The host as written in a URL the URL parser has accepted, or undefined when it has none to judge: a scheme that is
 * not a domain one, an empty or drive-letter file host, or a bracketed IPv6 address. */
const writtenHost = (value: string): string | undefined => {
  // As a URL parser reads it: no leading or trailing control characters or spaces, and no tab or line break.
  const s = value.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '')
  const m = SCHEME.exec(s)
  if (!m) return undefined
  const scheme = m[0].slice(0, -1).toLowerCase()
  if (!DOMAIN_SCHEMES.has(scheme)) return undefined
  const rest = s.slice(m[0].length)
  let host: string
  if (scheme === 'file') {
    const r = rest.replace(/\\/g, '/')
    if (!r.startsWith('//')) return undefined
    host = r.slice(2).split(/[/?#]/)[0]!
    if (host === '' || /^[A-Za-z][:|]$/.test(host)) return undefined
  } else {
    const authority = rest.replace(/^[/\\]+/, '').split(/[/\\?#]/)[0]!
    const hostPort = authority.slice(authority.lastIndexOf('@') + 1)
    host = hostPort.split(':')[0]!
  }
  return host.startsWith('[') ? undefined : host
}
// Percent-decodes `host` to its bytes and reads them as UTF-8; undefined when they are not UTF-8.
const percentDecoded = (host: string): string | undefined => {
  const bytes: number[] = []
  const raw = new TextEncoder().encode(host)
  for (let i = 0; i < raw.length; i++) {
    const hex = raw[i] === 0x25 && i + 2 < raw.length ? String.fromCharCode(raw[i + 1]!, raw[i + 2]!) : ''
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16))
      i += 2
    } else bytes.push(raw[i]!)
  }
  try {
    // ignoreBOM keeps a leading byte order mark in the text, as Python's decoder does; dropped, it would hide a host's first character.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes))
  } catch {
    return undefined
  }
}
const hostOk = (value: string): boolean => {
  const host = writtenHost(value)
  if (host === undefined) return true
  const text = percentDecoded(host)
  return text !== undefined && /^[\x00-\x7f]*$/.test(text) && !text.toLowerCase().split('.').some((label) => label.startsWith('xn--'))
}
type Node = Record<string, unknown>
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v)
/** Whether every `uri` string in `data` that `schema` places has a host `hostOk` accepts. It only narrows what zod accepted. A union passes when a branch the data fits does.
 * Each schema node and value is judged once per check: branches of a union that overlap reach the same nodes again, and without the memo that work doubles with every level of nesting. */
const uriHostsOk = (schema: unknown, data: unknown, seen: Map<unknown, Map<unknown, boolean>> = new Map()): boolean => {
  if (!isNode(schema)) return true
  let bySchema = seen.get(schema)
  const known = bySchema?.get(data)
  if (known !== undefined) return known
  const result = walk(schema, data, seen)
  if (!bySchema) seen.set(schema, (bySchema = new Map()))
  bySchema.set(data, result)
  return result
}
const walk = (schema: Node, data: unknown, seen: Map<unknown, Map<unknown, boolean>>): boolean => {
  const ref = schema.$ref
  if (typeof ref === 'string') return uriHostsOk((DEFS as Record<string, unknown>)[ref.slice('#/$defs/'.length)], data, seen)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = schema[key]
    if (Array.isArray(branches) && !branches.some((b) => validator(b).safeParse(data).success && uriHostsOk(b, data, seen))) return false
  }
  if (Array.isArray(schema.allOf) && !schema.allOf.every((b) => uriHostsOk(b, data, seen))) return false
  if (typeof data === 'string') return schema.format !== 'uri' || hostOk(data)
  if (Array.isArray(data)) return !isNode(schema.items) || data.every((d) => uriHostsOk(schema.items, d, seen))
  if (isNode(data)) {
    const props = isNode(schema.properties) ? schema.properties : {}
    return Object.entries(data).every(([k, v]) => uriHostsOk(Object.hasOwn(props, k) ? props[k] : schema.additionalProperties, v, seen))
  }
  return true
}

// A schema that cannot be turned into a validator leaves the answer unread, never a thrown call.
export const check = (schema: unknown, json: unknown): { success: true; data: unknown } | { success: false } => {
  try {
    const parsed = validator(schema).safeParse(json)
    return parsed.success && !uriHostsOk(schema, parsed.data) ? { success: false } : parsed
  } catch {
    return { success: false }
  }
}
// What fetch accepts as a header value: visible ASCII, spaces and tabs.
const headerSafe = (v: string) => /^[\t\x20-\x7e]*$/.test(v)
// The largest delay a timer accepts.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

// A write whose answer was lost may have gone through, so it is `unknown`; a lost read changed nothing.
export const local = (method: string, code: 'network_error' | 'unreadable_answer', message: string): ApiError => ({
  code,
  message,
  outcome: method === 'POST' ? 'unknown' : 'failed',
})
/** Said after a message that would otherwise read as if a write never happened. */
export const MAY_HAVE_GONE_THROUGH = ' It may have gone through: check before you send it again.'
/** Calls sent as a POST that move nothing, so there is nothing to check before sending one again. */
const MOVES_NOTHING = ['quotes.create', 'signIn.challenge', 'signIn.verify', 'signIn.revoke']
/** `local`, saying so when a write is left `unknown`. */
export const lost = (method: string, name: string, code: 'network_error' | 'unreadable_answer', message: string): ApiError =>
  local(method, code, method === 'POST' && !MOVES_NOTHING.includes(name) ? message + MAY_HAVE_GONE_THROUGH : message)
export const offOrigin = (name: string): ApiError => ({ code: 'wrong_origin', message: `The ${name} call would leave the configured origin; nothing was sent.`, outcome: 'failed' })
/**
 * Whether a call reports what a wallet has already done. The client never refuses such a report on its own account: losing it
 * is the worse fault, and the API judges whose report it is. Only a call that makes such a report belongs here.
 */
const isReport = (name: string, input: unknown): boolean => {
  if (name === 'requests.steps.submit') return true
  try {
    return name === 'deposits.prepare' && typeof (input as { body?: { sent?: { txHash?: unknown } } }).body?.sent?.txHash === 'string'
  } catch {
    return false
  }
}
/**
 * The refusal of an input that holds `ownerToken`, or undefined: the call would go out with no token, or with the client's own.
 * A report (`isReport`) is not refused for it: it goes out as if the token were not there.
 * The message never holds the token.
 */
export const tokenInInput = (name: string, input: unknown): ApiError | undefined => {
  try {
    if ((input as { ownerToken?: unknown } | null | undefined)?.ownerToken === undefined) return undefined
  } catch {
    // An `ownerToken` that cannot be read is still one.
  }
  if (isReport(name, input)) return undefined
  return { code: 'options_in_input', message: `The ${name} call was not sent: ownerToken goes in the second argument, the call's options, not in its input.`, outcome: 'failed' }
}
export const headersSafe = (headers: Record<string, string>) => Object.values(headers).every(headerSafe)
export const unwritableBody = (name: string): ApiError => ({ code: 'network_error', message: `The ${name} call was not sent: its body cannot be written as JSON.`, outcome: 'failed' })
/** The longest wait the client passes on as `retryAfter`, in seconds: one day. A longer one is left out. */
export const MAX_RETRY_AFTER_S = 86_400
export const unsentHeader = (name: string): ApiError => ({ code: 'network_error', message: `The ${name} call was not sent: a key or token is not a valid header value.`, outcome: 'failed' })
export const schemaMismatch = (method: string, name: string): ApiError => lost(method, name, 'unreadable_answer', `The ${name} answer did not match its schema.`)
/** Whether a failed fetch was a refused connection: Node puts the socket's code on the error's cause, or on each attempt of an AggregateError. */
const refused = (e: unknown, depth = 0): boolean => {
  if (depth > 4 || typeof e !== 'object' || e === null) return false
  const v = e as { code?: unknown; cause?: unknown; errors?: unknown }
  if (v.code === 'ECONNREFUSED') return true
  if (Array.isArray(v.errors) && v.errors.length > 0 && v.errors.every((x) => refused(x, depth + 1))) return true
  return refused(v.cause, depth + 1)
}
/** A call that got no answer. A refused connection and the client's timeout say so, so a caller can tell nothing listening from no answer in time. Its outcome follows the method (see `local`) either way. */
export const noAnswer = (method: string, name: string, cause?: unknown, caller?: AbortSignal): ApiError => {
  // A caller's own `AbortSignal.timeout` also rejects with a TimeoutError, which is not the client's timeout.
  const theirs = caller?.aborted === true && caller.reason === cause
  if (!theirs && typeof cause === 'object' && cause !== null && (cause as { name?: unknown }).name === 'TimeoutError') return lost(method, name, 'network_error', `The ${name} call got no answer before the timeout.`)
  if (refused(cause)) return local(method, 'network_error', `The ${name} call could not connect: the connection was refused.`)
  return lost(method, name, 'network_error', `The ${name} call got no answer.`)
}
/** Retry-After in whole seconds, up to a day; a date, or anything longer or not a whole number, is left out. */
export const retryAfterSeconds = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN
  return n >= 0 && n <= MAX_RETRY_AFTER_S ? n : undefined
}

// One answer shape per read (x-outputs), looked up as an own key, so `constructor` is not a read.
export function answerSchema(op: Op, path: Record<string, unknown> | undefined): unknown {
  const read = String(path?.read)
  return op.outputs ? (Object.hasOwn(op.outputs, read) ? op.outputs[read] : undefined) : op.response
}

/** The API error in an error body, when the document allows it. A code that may hide a moved request must say `unknown`; any other pairing is unreadable. */
export function apiErrorIn(body: unknown): ApiError | undefined {
  const parsed = check(ERROR_BODY, body)
  if (!parsed.success) return undefined
  const error = (parsed.data as { error: ApiError }).error
  return !UNKNOWN_CODES.includes(error.code) || error.outcome === 'unknown' ? error : undefined
}

/** The parts of an answer the clients read. Its body is read under the same timeout and signal as the request. */
export type Answer = { readonly status: number; readonly ok: boolean; readonly headers: { get(name: string): string | null }; json(): Promise<unknown> }

/** What a given fetch resolved to, when it is a response the client can read; anything else is no answer, so the call fails as one. */
function response(r: unknown): Response {
  const v = r as Partial<Response> | null | undefined
  if (typeof v?.status !== 'number' || typeof v.ok !== 'boolean' || typeof v.headers?.get !== 'function' || typeof v.json !== 'function') throw new TypeError('the fetch resolved to something that is not a response')
  return v as Response
}
/** One request, with the client's timeout and the caller's signal. Redirects are refused: a followed redirect would carry the credentials to wherever it points. */
export function send(opts: SharedOptions, url: string | URL, method: string, headers: Record<string, string>, body: string | undefined, signal: AbortSignal | undefined): Promise<Answer> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  const sent = (opts.fetch ?? fetch)(url, { method, headers, redirect: 'error', ...(body !== undefined ? { body } : {}), signal: stop }).then(response)
  // Raced against the signal too, so the timeout holds even for a given fetch that ignores it, through the body's last byte.
  const stopped = new Promise<never>((_, reject) => {
    if (stop.aborted) reject(stop.reason)
    else stop.addEventListener('abort', () => reject(stop.reason), { once: true })
  })
  return Promise.race([sent, stopped]).then((res) => ({
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    json: () => Promise.race([res.json() as Promise<unknown>, stopped]),
  }))
}

/** The options both clients take, checked the same way: a bad one is a TypeError when the client is made, so a call never throws for them. */
export function checkOptions(urlName: string, url: string, opts: SharedOptions): void {
  checkUrl(urlName, url)
  checkTimeout(opts.timeoutMs)
  checkClientKey(opts.clientKey)
  if (opts.ownerToken !== undefined && String(opts.ownerToken).trim() === '') throw new TypeError('ownerToken is empty: leave it out for a caller with no token, or give the token')
  checkHeaderValue('ownerToken', opts.ownerToken)
}
function checkUrl(name: string, value: string): URL {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw new TypeError(`${name} must be an absolute URL, such as https://api.example.com; got ${JSON.stringify(value)}`)
  }
  if (u.username !== '' || u.password !== '') throw new TypeError(`${name} must not carry a user name or password; got ${u.host}`)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new TypeError(`${name} must use https or http; got ${u.protocol}`)
  // A key or token sent over plain http can be read on the way, so http is only for this machine.
  if (u.protocol === 'http:' && !LOCAL_HOSTS.includes(u.hostname)) throw new TypeError(`${name} must use https unless it is this machine (localhost, 127.0.0.1 or [::1]); got ${u.host}`)
  return u
}
function checkTimeout(t: number | undefined): void {
  if (t !== undefined && !(Number.isInteger(t) && t > 0 && t <= MAX_TIMEOUT_MS)) throw new TypeError(`timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}; got ${t}`)
}
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** A client key, when given: a header-safe value with something in it. A blank one would be sent as no key at all. */
function checkClientKey(v: string | undefined): void {
  if (v !== undefined && v.trim() === '') throw new TypeError('clientKey is empty: leave it out for a caller with no key, or give the key')
  checkHeaderValue('clientKey', v)
}
function checkHeaderValue(name: string, v: string | undefined): void {
  if (v !== undefined && !headerSafe(v)) throw new TypeError(`${name} is not a valid header value (it has a line break or a control character)`)
}
