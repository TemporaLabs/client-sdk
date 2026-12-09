"""What the stream reader and the streaming call hold for every input, not only the shared cases: the inputs
are made from a seed, so a failure names the seed that made it. The TypeScript suite holds the same
properties."""

from __future__ import annotations

import json
import random
from collections.abc import Callable, Iterator
from itertools import pairwise
from typing import Any

import httpx
from temporalabs_client import create_client
from temporalabs_client._stream import StreamEvent, read_events

SEEDS = 300
CUT_SEEDS = 40
BOM = "\ufeff"
# Characters the format treats specially, characters of two to four bytes, and ones that only look like line
# breaks.
CHARS = ["a", "Z", "0", " ", ":", "{", '"', "é", "中", "😀", "\u2028", "\x85", BOM, "\t"]

type Event = tuple[str, str | None, str]  # name, id, data


def word(r: random.Random, most: int) -> str:
    return "".join(r.choice(CHARS) for _ in range(r.randrange(most)))


def made(seed: int) -> tuple[str, list[Event]]:
    """A stream in the event-stream format, and the events a reader must find in it."""
    r = random.Random(seed)
    events: list[Event] = []
    text = BOM if r.random() < 0.2 else ""
    ended = ""

    def line(s: str) -> None:
        nonlocal text, ended
        # A lone CR followed by an empty line ended by LF would read as one CRLF, and lose that line.
        ended = r.choice(["\r", "\r\n"] if s == "" and ended == "\r" else ["\n", "\r\n", "\r"])
        text += s + ended

    def field(name: str, value: str) -> None:
        line(f"{name}: {value}" if value.startswith(" ") or r.random() < 0.7 else f"{name}:{value}")

    def noise() -> None:
        while r.random() < 0.2:
            line(r.choice([":", f": {word(r, 5)}", "retry: 100", "unknown", f"other: {word(r, 5)}"]))

    last_id: str | None = None
    for _ in range(r.randrange(5) + 1):
        noise()
        name = r.choice(["", "delta", "done", "a b", "é"])
        if name:
            field("event", name)
        if r.random() < 0.5:
            last_id = word(r, 4)
            field("id", last_id)
        data = [word(r, 6) for _ in range(r.randrange(3) + 1)]
        for d in data:
            noise()
            field("data", d)
        noise()
        line("")
        events.append((name or "message", last_id, "\n".join(data)))
    return text, events


def read(data: bytes, cuts: list[int] | None = None) -> list[Event]:
    """The events read from `data` delivered in the pieces that `cuts` makes."""
    at = [0, *(cuts or []), len(data)]
    pieces = iter([data[a:b] for a, b in pairwise(at)])
    return [(e.event, e.id, e.data) for e in read_events(pieces)]


def test_reads_every_event_as_it_was_written() -> None:
    for seed in range(1, SEEDS + 1):
        text, events = made(seed)
        assert (seed, read(text.encode())) == (seed, events)


def test_reads_the_same_events_however_the_bytes_are_cut() -> None:
    for seed in range(1, CUT_SEEDS + 1):
        data = made(seed)[0].encode()
        whole = read(data)
        every_byte = list(range(1, len(data)))
        assert (seed, read(data, every_byte)) == (seed, whole)
        for cut in every_byte:
            assert (seed, cut, read(data, [cut, cut])) == (seed, cut, whole)


def test_a_body_that_ends_anywhere_yields_only_whole_events() -> None:
    for seed in range(1, CUT_SEEDS + 1):
        text, events = made(seed)
        data = text.encode()
        for end in range(len(data)):
            got = read(data[:end])
            assert (seed, end, got) == (seed, end, events[: len(got)])


STARTED = {
    "interactionId": "i-1",
    "conversationId": "c-1",
    "clientRef": "r-1",
    "expiresAt": "2026-12-05T00:00:00Z",
}
RESULT = {"text": {"value": "ab", "verified": False}, "data": {}}
# One interaction, each event with an id of its own, so that a resume can name where it stopped.
EVENTS: list[tuple[str, dict[str, Any]]] = [
    ("accepted", STARTED),
    ("delta", {"text": "a", "message": 0}),
    ("step", {"step": "tool_started", "stepId": "0123456789abcdef", "label": "Working é"}),
    ("delta", {"text": "b", "message": 0}),
    ("done", {"interaction": {**STARTED, "state": "succeeded", "policyRevision": None, "result": RESULT}}),
]
WIRE = [
    f"id: i-1.{n}\nevent: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode()
    for n, (event, data) in enumerate(EVENTS)
]
NAMES = [event for event, _ in EVENTS]
BODY = {"parts": [{"kind": "text", "text": "Hello?"}], "idempotencyKey": "k-1"}


def call(body_for: Callable[[int, str | None], bytes]) -> tuple[list[str], list[str | None]]:
    """The items and requests of one call against these bodies, one per request."""
    sent: list[str | None] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers.get("last-event-id"))

        def body() -> Iterator[bytes]:
            yield body_for(len(sent), sent[-1])

        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body())

    with httpx.Client(transport=httpx.MockTransport(handle)) as http:
        client = create_client("https://api.example.com", http=http)
        items = [
            i.event if isinstance(i, StreamEvent) else i.error.code
            for i in client.agent_interaction_stream(body=BODY)
        ]
    return items, sent


def test_resumed_after_the_last_id_the_caller_sees_each_event_once() -> None:
    data = b"".join(WIRE)
    for end in range(len(data) + 1):
        # The events wholly inside the first `end` bytes.
        whole = sum(1 for n in range(len(WIRE)) if len(b"".join(WIRE[: n + 1])) <= end)

        def body_for(request: int, last_event_id: str | None, end: int = end) -> bytes:
            if request == 1:
                return data[:end]
            # The API opens a resumed stream with `accepted` again, then sends what follows the id.
            assert last_event_id is not None
            after = int(last_event_id.rsplit(".", 1)[1]) + 1
            return b"".join([WIRE[0], *WIRE[max(after, 1) :]])

        if whole == 0:
            expected: tuple[list[str], list[str | None]] = (["network_error"], [None])
        elif whole == len(WIRE):
            expected = (NAMES, [None])
        else:
            expected = (NAMES, [None, f"i-1.{whole - 1}"])
        assert (end, call(body_for)) == (end, expected)


def test_whatever_arrives_it_ends_with_one_last_item_and_resumes_at_most_once() -> None:
    for seed in range(1, SEEDS + 1):
        r = random.Random(seed)

        def junk(request: int, last_event_id: str | None, r: random.Random = r) -> bytes:
            odd = [b"\n\n", b"data: {\n\n", b"event: delta\ndata: 1\n\n", b"id: x\nevent: done\n", b"\r"]
            parts = [
                r.choice(WIRE) if r.random() < 0.6 else r.choice([word(r, 12).encode(), *odd])
                for _ in range(r.randrange(8))
            ]
            everything = b"".join(parts)
            return everything[: r.randrange(len(everything) + 1)] if r.random() < 0.3 else everything

        items, sent = call(junk)
        failures = [n for n, x in enumerate(items) if x in ("network_error", "unreadable_answer")]
        assert (seed, all(n == len(items) - 1 for n in failures)) == (seed, True)
        assert (seed, bool(items) and (items[-1] in ("done", "error") or len(failures) == 1)) == (seed, True)
        assert (seed, items.count("done") <= 1, items.count("accepted") <= 1) == (seed, True, True)
        assert (seed, len(sent) <= 2) == (seed, True)
