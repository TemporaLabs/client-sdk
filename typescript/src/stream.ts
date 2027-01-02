/** A call's answer as server-sent events: the `_stream` method of every call whose document names events. */
import { CLIENT_KEY_HEADER } from './generated/spec.js'
import type { ApiError, Operations } from './generated/types.js'
import { RETRY_AFTER_HEADER, TRACE_HEADER, apiErrorIn, check, headersSafe, noAnswer, offOrigin, retryAfterSeconds, type CallOptions, type InputOf, type Name, type SharedOptions, tokenInInput, unsentHeader, unwritableBody, MAY_HAVE_GONE_THROUGH } from './internal.js'

/** The calls that can stream: those whose document names events. */
export type StreamName = { [N in Name]: [Operations[N]['events']] extends [never] ? never : N }[Name]
type Events<N extends StreamName> = Operations[N]['events']
/** One event of a stream: its name, its id when the API gave one (a resume names it), and its data, checked. */
export type StreamEvent<N extends StreamName> = { [E in keyof Events<N>]: { ok: true; event: E; id?: string; data: Events<N>[E] } }[keyof Events<N>]
/** What a stream yields: events, and, when it cannot go on, one failure, which is always the last item. */
export type StreamItem<N extends StreamName> = StreamEvent<N> | { ok: false; status: number; error: ApiError; traceId?: string; retryAfter?: number }
/** A streaming call's options: the call's own, and the id of the last event already seen, to resume after it. */
export type StreamOptions = CallOptions & { lastEventId?: string | null }
type WithoutLast<N extends string> = N extends `${infer H}.${infer R}` ? (R extends `${string}.${string}` ? `${H}.${WithoutLast<R>}` : H) : never
/** The name of a call's streaming method: its group and `stream` (`agent.interactions.create` streams as `agent.interactions.stream`). */
export type StreamNameOf<N extends string> = `${WithoutLast<N>}.stream`
/** Every streaming method, flat by its dotted name. */
export type StreamClient = { [N in StreamName as StreamNameOf<N>]: (input: InputOf<N>, options?: StreamOptions) => AsyncIterable<StreamItem<N>> }

/** The events after which a stream has said all it will: the answer, or why it ended early. */
const LAST_EVENTS = ['done', 'error']
/** The event a stream opens with, sent again when a stream is resumed. */
const FIRST_EVENT = 'accepted'
// Said before the error of a resume that failed.
const HAD_STARTED = 'The interaction had already started: read it by its id before you start another. Resuming its stream failed: '
/** How many times a dropped stream is resumed, with the id of the last event it carried. */
const RESUMES = 1
const DEFAULT_IDLE_MS = 30_000
const STREAM_MEDIA = 'text/event-stream'
/** The most characters one event, or an error answer's body, may have, as a string's `length` counts them. */
export const MAX_EVENT_CHARS = 16 * 1024 * 1024
/** An event longer than `MAX_EVENT_CHARS`. */
class EventTooLarge extends Error {}

type StreamOp = { method: string; path: string; events: Record<string, unknown> }
type Failure = { ok: false; status: number; error: ApiError; traceId?: string; retryAfter?: number }
type Raw = { event: string; id?: string; data: string }

const failure = (status: number, code: string, message: string, traceId?: string): Failure => ({ ok: false, status, error: { code, message, outcome: 'unknown' }, ...(traceId !== undefined ? { traceId } : {}) })

/** The first of `work` to settle, or a rejection with `stop`'s reason once it is aborted. The listener on `stop` is gone when the wait ends, so a signal that outlives it keeps nothing of it. */
async function unlessStopped<T>(work: Promise<T>[], stop: AbortSignal | undefined): Promise<T> {
  let onAbort: (() => void) | undefined
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(stop?.reason)
    if (stop?.aborted) onAbort()
    else stop?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([...work, stopped])
  } finally {
    if (onAbort) stop?.removeEventListener('abort', onAbort)
  }
}

/** The JSON in an error answer's body, or `undefined` when it is not JSON or `stop` ends the wait. The body is let go either way, even when a given fetch ignores the signal. */
async function errorBodyOf(res: Response, stop: AbortSignal): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const decoder = new TextDecoder()
  let text = ''
  try {
    // A given fetch may answer with no web stream to read, only `json()`: it reads the body itself, so no limit applies here.
    if (typeof res.body?.getReader !== 'function') return await unlessStopped([res.json() as Promise<unknown>], stop)
    // This throws when the given fetch is already reading the body.
    reader = res.body.getReader()
    for (;;) {
      const chunk = await unlessStopped([reader.read()], stop)
      if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown
      text += decoder.decode(chunk.value, { stream: true })
      if (text.length > MAX_EVENT_CHARS) return undefined
    }
  } catch {
    return undefined
  } finally {
    reader?.cancel().catch(() => {})
  }
}

/**
 * The server-sent events in `body`, one at a time (the WHATWG event-stream format): `data` lines joined by a line break,
 * a comment (a heartbeat) skipped, an event dispatched at a blank line. Each read waits at most `idleMs`: a stream that
 * says nothing for that long has dropped. Ends with `undefined` when the body ends; throws when it drops, and at an event
 * longer than `MAX_EVENT_CHARS`.
 */
export async function* readEvents(body: ReadableStream<Uint8Array>, idleMs: number, stop: AbortSignal | undefined): AsyncGenerator<Raw> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let partial = ''
  let held = ''
  let event = ''
  let id: string | undefined
  let data: string[] = []
  let size = 0
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DOMException('the stream said nothing in time', 'TimeoutError')), idleMs)
      })
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await unlessStopped([reader.read(), idle], stop)
      } finally {
        clearTimeout(timer)
      }
      // `partial` holds a line's start, and only new text is searched: a long line costs its length, not its square.
      let text = held + (chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true }))
      held = ''
      // A line ends at CRLF, LF or CR. A CR at the very end may be the first half of a CRLF still to come, so it waits,
      // unless the body has ended.
      if (!chunk.done && text.endsWith('\r')) {
        held = '\r'
        text = text.slice(0, -1)
      }
      let at = 0
      for (const m of text.matchAll(/\r\n|\n|\r/g)) {
        const line = partial + text.slice(at, m.index)
        partial = ''
        at = m.index + m[0].length
        if (line === '') {
          if (data.length > 0) yield { event: event === '' ? 'message' : event, ...(id !== undefined ? { id } : {}), data: data.join('\n') }
          event = ''
          data = []
          size = 0
          continue
        }
        if (line.startsWith(':')) continue
        size += line.length
        if (size > MAX_EVENT_CHARS) throw new EventTooLarge()
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') event = value
        else if (field === 'data') data.push(value)
        else if (field === 'id' && !value.includes('\0')) id = value
      }
      partial += text.slice(at)
      if (size + partial.length > MAX_EVENT_CHARS) throw new EventTooLarge()
      if (chunk.done) return
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

/** The interaction an event names: `accepted` and `done` do, the others do not. */
function interactionOf(event: string, data: unknown): string | undefined {
  const d = data as { interactionId?: string; interaction?: { interactionId?: string } }
  return event === FIRST_EVENT ? d.interactionId : event === 'done' ? d.interaction?.interactionId : undefined
}

/** The streaming method for one call. It never throws: a failure is its last item. */
export function streamCall<N extends StreamName>(opts: SharedOptions & { baseUrl: string }, name: N, op: StreamOp) {
  return async function* (input: InputOf<N>, o: StreamOptions = {}): AsyncGenerator<StreamItem<N>> {
    const misplaced = tokenInInput(name, input)
    if (misplaced) return yield { ok: false, status: 0, error: misplaced }
    const url = new URL(op.path, opts.baseUrl)
    if (url.origin !== new URL(opts.baseUrl).origin) return yield { ok: false, status: 0, error: offOrigin(name) }
    let body: string
    try {
      body = JSON.stringify({ ...((input as { body?: object }).body ?? {}), stream: true })
    } catch {
      return yield { ok: false, status: 0, error: unwritableBody(name) }
    }
    const from = o.lastEventId ?? undefined
    let lastId = from
    // The interaction the first `accepted` named: a resumed stream has to be of the same one.
    let interactionId: string | undefined
    for (let attempt = 0; ; attempt++) {
      // A resume that fails, one the caller starts with `lastEventId` too, says nothing about the interaction, which had started: whatever the error says of this
      // request, how the interaction ends is unknown.
      const ended = (error: ApiError): ApiError => (attempt === 0 && from === undefined ? error : { ...error, outcome: 'unknown', message: `${HAD_STARTED}${error.message}` })
      const headers: Record<string, string> = { accept: STREAM_MEDIA, 'content-type': 'application/json' }
      if (opts.clientKey !== undefined) headers[CLIENT_KEY_HEADER] = opts.clientKey
      if (lastId !== undefined) headers['last-event-id'] = lastId
      if (!headersSafe(headers)) return yield { ok: false, status: 0, error: ended(unsentHeader(name)) }
      let res: Response
      // The timeout bounds the wait for the answer's headers, and an error answer's body. For a stream it is cleared once
      // the headers arrive, and the wait between events is bounded by `readEvents`, so one that keeps sending is never cut.
      const connect = new AbortController()
      const connectTimer = setTimeout(() => connect.abort(new DOMException('no answer in time', 'TimeoutError')), opts.timeoutMs ?? DEFAULT_IDLE_MS)
      let errorBody: unknown
      try {
        const signal = o.signal ? AbortSignal.any([o.signal, connect.signal]) : connect.signal
        res = await (opts.fetch ?? fetch)(url, { method: op.method, headers, body, redirect: 'error', signal })
        if (!res.ok) errorBody = await errorBodyOf(res, signal)
      } catch (e) {
        // The interaction may have started: the key repeats it, and `lastEventId` resumes it.
        return yield { ok: false, status: 0, error: ended(noAnswer(op.method, name, e, o.signal)) }
      } finally {
        clearTimeout(connectTimer)
      }
      const traceId = res.headers.get(TRACE_HEADER) ?? undefined
      if (!res.ok) {
        const retryAfter = retryAfterSeconds(res.headers.get(RETRY_AFTER_HEADER))
        const error = apiErrorIn(errorBody) ?? { code: 'unreadable_answer', message: `The ${name} error answer was not readable.${MAY_HAVE_GONE_THROUGH}`, outcome: 'unknown' as const }
        return yield { ok: false, status: res.status, error: ended(error), ...(traceId !== undefined ? { traceId } : {}), ...(retryAfter !== undefined ? { retryAfter } : {}) }
      }
      if (!(res.headers.get('content-type') ?? '').toLowerCase().startsWith(STREAM_MEDIA) || res.body === null) {
        res.body?.cancel().catch(() => {})
        return yield failure(res.status, 'unreadable_answer', `The ${name} answer was not an event stream.${MAY_HAVE_GONE_THROUGH}`, traceId)
      }
      // Every stream opens with `accepted`, a resumed one too: until it does, nothing says whose text or step an event carries.
      let opened = false
      try {
        for await (const raw of readEvents(res.body, opts.timeoutMs ?? DEFAULT_IDLE_MS, o.signal)) {
          // An event this client does not know is a later API's: skipped, as an answer's unknown field is kept.
          if (!Object.hasOwn(op.events, raw.event)) continue
          if (raw.id !== undefined) lastId = raw.id
          let json: unknown
          try {
            json = JSON.parse(raw.data)
          } catch {
            json = undefined
          }
          const parsed = check(op.events[raw.event], json)
          if (!parsed.success) return yield failure(res.status, 'unreadable_answer', `A ${name} ${raw.event} event did not match its schema.${MAY_HAVE_GONE_THROUGH}`, traceId)
          const named = interactionOf(raw.event, parsed.data)
          if (named !== undefined && interactionId !== undefined && named !== interactionId) {
            return yield failure(res.status, 'unreadable_answer', `The ${name} stream went on with another interaction, so it was stopped there. Read the interaction you started by its id.`, traceId)
          }
          if (raw.event === FIRST_EVENT) opened = true
          else if (!opened && !LAST_EVENTS.includes(raw.event)) {
            return yield failure(res.status, 'unreadable_answer', `The ${name} stream did not open with accepted, so it was stopped there.${MAY_HAVE_GONE_THROUGH}`, traceId)
          }
          if (raw.event === FIRST_EVENT) {
            // A resumed stream opens with `accepted` again; the caller has it already.
            if (interactionId !== undefined) continue
            interactionId = named
          }
          yield { ok: true, event: raw.event, ...(raw.id !== undefined ? { id: raw.id } : {}), data: parsed.data } as StreamItem<N>
          if (LAST_EVENTS.includes(raw.event)) return
        }
      } catch (e) {
        if (o.signal?.aborted) return yield failure(0, 'network_error', `The ${name} stream was stopped by the caller; the interaction goes on.`, traceId)
        if (e instanceof EventTooLarge) return yield failure(res.status, 'unreadable_answer', `A ${name} event was longer than this client reads.${MAY_HAVE_GONE_THROUGH}`, traceId)
      }
      // The stream ended before its last event. With the id of an event it carried, it is resumed; without one, the
      // call is not sent again: the caller holds the key, and reads the interaction or repeats the call.
      if (lastId === undefined || attempt >= RESUMES) {
        return yield failure(0, 'network_error', `The ${name} stream ended before its last event; how the interaction ends is unknown. Read it, or repeat the call with lastEventId.`, traceId)
      }
    }
  }
}
