"""A call's answer as server-sent events: the `stream` method of every call whose document names events."""

from __future__ import annotations

import codecs
import json
import queue
import re
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urljoin

import httpx

from . import _internal as internal
from ._result import Err
from .generated.models import ApiError
from .generated.spec import CLIENT_KEY_HEADER, Operation

__all__ = ["StreamEvent", "StreamItem"]

# The events after which a stream has said all it will: the answer, or why it ended early.
_LAST_EVENTS = ("done", "error")
# The event a stream opens with, sent again when a stream is resumed.
_FIRST_EVENT = "accepted"
# Said before the error of a resume that failed.
_HAD_STARTED = (
    "The interaction had already started: read it by its id before you start another. "
    "Resuming its stream failed: "
)
# How many times a dropped stream is resumed, with the id of the last event it carried.
_RESUMES = 1
_STREAM_MEDIA = "text/event-stream"
# The most characters one event may have, as `len` counts them, and the most bytes of an error answer's body.
_MAX_EVENT = 16 * 1024 * 1024
# A line ends at CRLF, LF or CR.
_LINE_END = re.compile(r"\r\n|\n|\r")


@dataclass(frozen=True)
class StreamEvent:
    """One event of a stream: its name, its id when the API gave one (a resume names it), and its data,
    checked against the event's schema."""

    event: str
    data: Any
    id: str | None = None
    ok: Literal[True] = True


# What a stream yields: events, and, when it cannot go on, one Err, which is always the last item.
type StreamItem = StreamEvent | Err


@dataclass(frozen=True)
class _Raw:
    event: str
    data: str
    id: str | None


class _Dropped(Exception):
    """The stream ended, or said nothing in time, before its last event."""


class _EventTooLarge(Exception):
    """An event longer than `_MAX_EVENT`."""


def _unknown(status: int, code: str, message: str, trace_id: str | None = None) -> Err:
    return Err(status=status, error=internal.api_error(code, message, "unknown"), trace_id=trace_id)


def read_events(chunks: Iterator[bytes]) -> Iterator[_Raw]:
    """The server-sent events in a body, one at a time (the WHATWG event-stream format): `data` lines joined
    by a line break, a comment (a heartbeat) skipped, an event dispatched at a blank line."""
    # `utf-8-sig`: one byte order mark before the first line is no part of it, as the format says.
    decoder = codecs.getincrementaldecoder("utf-8-sig")(errors="replace")
    # `partial` holds a line's start, and only new text is searched: a long line costs its length, not its
    # square.
    partial: list[str] = []
    held = ""
    event = ""
    last_id: str | None = None
    data: list[str] = []
    size = 0
    waiting = 0
    done = False
    while not done:
        try:
            chunk = next(chunks)
            text = held + decoder.decode(chunk)
        except StopIteration:
            text = held + decoder.decode(b"", final=True)
            done = True
        held = ""
        # A CR at the very end may be the first half of a CRLF still to come, so it waits, unless the body has
        # ended.
        if not done and text.endswith("\r"):
            held = "\r"
            text = text[:-1]
        at = 0
        for m in _LINE_END.finditer(text):
            partial.append(text[at : m.start()])
            line = "".join(partial)
            partial.clear()
            waiting = 0
            at = m.end()
            if line == "":
                if data:
                    yield _Raw(event=event or "message", data="\n".join(data), id=last_id)
                event = ""
                data = []
                size = 0
                continue
            if line.startswith(":"):
                continue
            size += len(line)
            if size > _MAX_EVENT:
                raise _EventTooLarge
            field, _, value = line.partition(":")
            if value.startswith(" "):
                value = value[1:]
            if field == "event":
                event = value
            elif field == "data":
                data.append(value)
            elif field == "id" and "\0" not in value:
                last_id = value
        partial.append(text[at:])
        waiting += len(text) - at
        if size + waiting > _MAX_EVENT:
            raise _EventTooLarge


def _chunks(
    opts: internal.Options, request: httpx.Request, idle_s: float
) -> tuple[httpx.Response, Callable[[float | None], Iterator[bytes]], Callable[[], None]]:
    """The response to `request`, a reader of its body's chunks, and what stops the download. The request runs
    on a thread of its own, so each wait (for the answer, then for each chunk) lasts at most `idle_s`; a wait
    that runs out raises `_Dropped`. A reader given a deadline (`time.monotonic`) also stops there, however
    often chunks come."""
    results: queue.SimpleQueue[tuple[str, Any]] = queue.SimpleQueue()
    stop = threading.Event()

    def run() -> None:
        try:
            response = opts.http.send(request, stream=True, follow_redirects=False)
        except BaseException as e:
            results.put(("error", e))
            return
        try:
            if not isinstance(response, httpx.Response):
                results.put(("error", TypeError("the transport did not give a response")))
                return
            if response.status_code in internal.REDIRECT_STATUSES:
                results.put(("error", internal.NoAnswer("a redirect, which the client never follows")))
                return
            results.put(("response", response))
            try:
                for chunk in response.iter_bytes():
                    if stop.is_set():
                        return
                    results.put(("chunk", chunk))
                results.put(("end", None))
            except BaseException as e:
                results.put(("drop", e))
        finally:
            if isinstance(response, httpx.Response):
                response.close()

    threading.Thread(target=run, name="temporalabs-client-stream", daemon=True).start()
    try:
        kind, value = results.get(timeout=idle_s)
    except queue.Empty:
        stop.set()
        raise internal.TimedOut("no answer before the timeout") from None
    if kind != "response":
        raise internal.NoAnswer("no answer") from value if isinstance(value, BaseException) else None
    response: httpx.Response = value

    def body(deadline: float | None) -> Iterator[bytes]:
        try:
            while True:
                wait = idle_s if deadline is None else min(idle_s, deadline - time.monotonic())
                if wait <= 0:
                    raise _Dropped("the body did not end in time")
                try:
                    kind, value = results.get(timeout=wait)
                except queue.Empty:
                    raise _Dropped("the stream said nothing in time") from None
                if kind == "chunk":
                    yield value
                elif kind == "end":
                    return
                else:
                    raise _Dropped("the stream broke") from value
        finally:
            stop.set()

    return response, body, stop.set


def _joined(chunks: Iterator[bytes]) -> bytes:
    """A body's chunks as one, up to `_MAX_EVENT` bytes."""
    out = bytearray()
    for chunk in chunks:
        out += chunk
        if len(out) > _MAX_EVENT:
            raise _EventTooLarge
    return bytes(out)


def _ended(error: ApiError, resuming: bool) -> ApiError:
    """The error of a stream that failed. A resume that fails, one the caller starts with
    `last_event_id` too, says nothing about the interaction, which had started: whatever the error says of
    this request, how the interaction ends is unknown."""
    if not resuming:
        return error
    return error.model_copy(update={"outcome": "unknown", "message": f"{_HAD_STARTED}{error.message}"})


def _interaction_of(event: str, data: Any) -> str | None:
    """The interaction an event names: `accepted` and `done` do, the others do not."""
    if event == _FIRST_EVENT:
        return str(data.interactionId)
    return str(data.interaction.interactionId) if event == "done" else None


def stream_call(opts: internal.Options, name: str, op: Operation) -> Any:
    """The streaming method for one call. It never raises: a failure is its last item."""
    events: Mapping[str, Any] = op.events or {}

    def call(
        *, body: Any, last_event_id: str | None = None, owner_token: str | None = None
    ) -> Iterator[StreamItem]:
        del owner_token  # A call that streams takes the client key; it is here so every method takes it.
        url = urljoin(opts.url, op.path)
        if internal.origin_of(url) != internal.origin_of(opts.url):
            yield Err(status=0, error=internal.off_origin(name))
            return
        try:
            fields = json.loads(internal.to_json(body))
            if not isinstance(fields, dict):
                raise TypeError("the body is not an object")
            text = internal.to_json({**fields, "stream": True})
        except (TypeError, ValueError, RecursionError):
            yield Err(status=0, error=internal.unwritable_body(name))
            return
        last = last_event_id
        # The interaction the first `accepted` named: a resumed stream has to be of the same one.
        interaction_id: str | None = None
        attempt = 0
        while True:
            resuming = attempt > 0 or last_event_id is not None
            headers = {"accept": _STREAM_MEDIA, "content-type": "application/json"}
            if opts.client_key is not None:
                headers[CLIENT_KEY_HEADER] = opts.client_key
            if last is not None:
                headers["last-event-id"] = last
            if not internal.headers_safe(headers):
                yield Err(status=0, error=_ended(internal.unsent_header(name), resuming))
                return
            request = opts.http.build_request(
                op.method,
                url,
                headers=internal.header_values(headers),
                content=text.encode("utf-8"),
                timeout=httpx.Timeout(opts.timeout_s),
            )
            deadline = time.monotonic() + opts.timeout_s
            try:
                response, read, stop = _chunks(opts, request, opts.timeout_s)
            except Exception as e:
                # The interaction may have started: the key repeats it, and `last_event_id` resumes it.
                yield Err(status=0, error=_ended(internal.no_answer(op.method, name, e), resuming))
                return
            trace_id = response.headers.get(internal.TRACE_HEADER)
            if not 200 <= response.status_code <= 299:
                try:
                    value = internal.parse_json(_joined(read(deadline)))
                except (_Dropped, _EventTooLarge):
                    value = internal.UNDEFINED
                found: ApiError | None = internal.api_error_in(value)
                error = found or internal.api_error(
                    "unreadable_answer",
                    f"The {name} error answer was not readable.{internal.MAY_HAVE_GONE_THROUGH}",
                    "unknown",
                )
                yield Err(
                    status=response.status_code,
                    error=_ended(error, resuming),
                    trace_id=trace_id,
                    retry_after=internal.retry_after(response.headers.get(internal.RETRY_AFTER_HEADER)),
                )
                return
            if not (response.headers.get("content-type") or "").lower().startswith(_STREAM_MEDIA):
                stop()
                yield _unknown(
                    response.status_code,
                    "unreadable_answer",
                    f"The {name} answer was not an event stream.{internal.MAY_HAVE_GONE_THROUGH}",
                    trace_id,
                )
                return
            # Every stream opens with `accepted`, a resumed one too: until it does, nothing says
            # whose text or step an event carries.
            opened = False
            try:
                for raw in read_events(read(None)):
                    # An event this client does not know is a later API's: skipped, as an
                    # answer's unknown field is kept.
                    if raw.event not in events:
                        continue
                    if raw.id is not None:
                        last = raw.id
                    ok, data = internal.check(events[raw.event], internal.parse_json_text(raw.data))
                    if not ok:
                        yield _unknown(
                            response.status_code,
                            "unreadable_answer",
                            f"A {name} {raw.event} event did not match its schema."
                            + internal.MAY_HAVE_GONE_THROUGH,
                            trace_id,
                        )
                        return
                    named = _interaction_of(raw.event, data)
                    if named is not None and interaction_id is not None and named != interaction_id:
                        yield _unknown(
                            response.status_code,
                            "unreadable_answer",
                            f"The {name} stream went on with another interaction, so it was stopped there. "
                            "Read the interaction you started by its id.",
                            trace_id,
                        )
                        return
                    if raw.event == _FIRST_EVENT:
                        opened = True
                    elif not opened and raw.event not in _LAST_EVENTS:
                        yield _unknown(
                            response.status_code,
                            "unreadable_answer",
                            f"The {name} stream did not open with accepted, so it was stopped there."
                            + internal.MAY_HAVE_GONE_THROUGH,
                            trace_id,
                        )
                        return
                    if raw.event == _FIRST_EVENT:
                        # A resumed stream opens with `accepted` again; the caller has it already.
                        if interaction_id is not None:
                            continue
                        interaction_id = named
                    yield StreamEvent(event=raw.event, data=data, id=raw.id)
                    if raw.event in _LAST_EVENTS:
                        return
            except _Dropped:
                pass
            except _EventTooLarge:
                yield _unknown(
                    response.status_code,
                    "unreadable_answer",
                    f"A {name} event was longer than this client reads.{internal.MAY_HAVE_GONE_THROUGH}",
                    trace_id,
                )
                return
            finally:
                stop()
            # The stream ended before its last event. With the id of an event it carried, it is
            # resumed; without one, the call is not sent again: the caller holds the key, and reads
            # the interaction or repeats the call.
            if last is None or attempt >= _RESUMES:
                yield _unknown(
                    0,
                    "network_error",
                    f"The {name} stream ended before its last event; how the interaction ends is unknown. "
                    "Read it, or repeat the call with last_event_id.",
                    trace_id,
                )
                return
            attempt += 1

    stream = op.stream or f"{name}.stream"
    call.__name__ = stream.rsplit(".", 1)[-1]
    call.__qualname__ = f"Client.{stream}"
    return call
