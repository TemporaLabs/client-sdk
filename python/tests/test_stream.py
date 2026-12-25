"""agent_interaction_stream: the shared cases (cases/stream.json), and what only a live stream can show."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from temporalabs_client import Err, create_client
from temporalabs_client._stream import _MAX_EVENT, StreamEvent

CASES = json.loads((Path(__file__).parents[2] / "cases" / "stream.json").read_text(encoding="utf-8"))["cases"]
BODY = {"parts": [{"kind": "text", "text": "Hello?"}], "idempotencyKey": "k-1"}
ORIGIN = "https://api.example.com"


def pieces(text: str) -> Iterator[bytes]:
    data = text.encode("utf-8")
    for at in range(0, len(data), 7):
        yield data[at : at + 7]


def stub(answers: list[dict[str, Any]]) -> tuple[list[httpx.Request], httpx.Client]:
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        a = answers[len(seen) - 1]
        headers = {"content-type": a["contentType"], "x-trace-id": "t-1"}
        if "retryAfter" in a:
            headers["retry-after"] = a["retryAfter"]
        return httpx.Response(a["status"], headers=headers, content=pieces(a["body"]))

    return seen, httpx.Client(transport=httpx.MockTransport(handle))


def shown(item: StreamEvent | Err) -> dict[str, Any]:
    if isinstance(item, StreamEvent):
        return {"event": item.event, **({"id": item.id} if item.id is not None else {})}
    failure: dict[str, Any] = {"status": item.status, "code": item.error.code, "outcome": item.error.outcome}
    if item.retry_after is not None:
        failure["retryAfter"] = item.retry_after
    return {"failure": failure}


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_shared_cases(case: dict[str, Any]) -> None:
    seen, http = stub(case["answers"])
    client = create_client(ORIGIN, client_key="k", http=http)
    items = list(client.agent.interactions.stream(body=BODY, last_event_id=case.get("lastEventId")))
    assert [shown(i) for i in items] == case["items"]
    assert [r.headers.get("last-event-id") for r in seen] == case["sent"]
    for r in seen:
        assert (str(r.url), r.method) == (f"{ORIGIN}/v1/agent/interactions", "POST")
        assert json.loads(r.content) == {**BODY, "stream": True}
        assert r.headers["accept"] == "text/event-stream"
        assert r.headers["content-type"] == "application/json"
        assert r.headers["tempora-client-key"] == "k"


@pytest.mark.parametrize(
    ("status", "content_type", "body", "said"),
    [
        (
            502,
            "text/html",
            "<html>bad gateway</html>",
            "The agent.interactions.create error answer was not readable.",
        ),
        (200, "application/json", "{}", "The agent.interactions.create answer was not an event stream."),
        (
            200,
            "text/event-stream",
            "event: accepted\ndata: {}\n\n",
            "A agent.interactions.create accepted event did not match its schema.",
        ),
    ],
)
def test_a_write_left_unknown_says_it_may_have_gone_through(
    status: int, content_type: str, body: str, said: str
) -> None:
    _, http = stub([{"status": status, "contentType": content_type, "body": body}])
    items = list(create_client(ORIGIN, http=http).agent.interactions.stream(body=BODY))
    warned = f"{said} It may have gone through: check before you send it again."
    assert [(i.error.outcome, i.error.message) for i in items if isinstance(i, Err)] == [("unknown", warned)]


@pytest.mark.parametrize(("last_event_id", "sent"), [("i-1\n7", 0), ("i-1.7", 1)])
def test_a_resume_the_caller_starts_that_fails_before_any_answer_is_unknown(
    last_event_id: str, sent: int
) -> None:
    seen: list[httpx.Request] = []

    def no_answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        raise httpx.ConnectError("no answer")

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(no_answer)))
    items = list(client.agent.interactions.stream(body=BODY, last_event_id=last_event_id))
    assert [(i.status, i.error.outcome) for i in items if isinstance(i, Err)] == [(0, "unknown")]
    assert isinstance(items[0], Err)
    assert items[0].error.message.startswith("The interaction had already started: read it by its id")
    assert len(seen) == sent


def test_yields_each_events_data_checked() -> None:
    _, http = stub(CASES[0]["answers"])
    items = list(create_client(ORIGIN, http=http).agent.interactions.stream(body=BODY))
    deltas = [i.data.text for i in items if isinstance(i, StreamEvent) and i.event == "delta"]
    assert "".join(deltas) == "Hello there"
    last = items[-1]
    assert isinstance(last, StreamEvent) and last.event == "done"
    assert last.data.interaction.result.text.value == "Hello there"


def test_a_stream_whose_events_keep_coming_is_not_cut_when_it_runs_past_the_timeout() -> None:
    events = [e for e in CASES[0]["answers"][0]["body"].split("\n\n") if e != ""]

    class Slow(httpx.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            for e in events:
                time.sleep(0.08)
                yield f"{e}\n\n".encode()

    def handle(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Slow())

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)), timeout_s=0.2)
    started = time.monotonic()
    items = list(client.agent.interactions.stream(body=BODY))
    assert time.monotonic() - started > 0.2
    assert all(isinstance(i, StreamEvent) for i in items)
    last = items[-1]
    assert isinstance(last, StreamEvent) and last.event == "done"


def test_a_silent_stream_has_dropped_and_is_resumed_after_its_last_id() -> None:
    seen: list[str | None] = []
    hold = threading.Event()
    accepted = json.dumps(
        {
            "interactionId": "i-1",
            "conversationId": "c-1",
            "clientRef": "r-1",
            "expiresAt": "2026-12-05T00:00:00Z",
        }
    )

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("last-event-id"))
        first = len(seen) == 1

        def body() -> Iterator[bytes]:
            yield f"id: i-1.0\nevent: accepted\ndata: {accepted}\n\n".encode()
            if first:
                hold.wait(5)  # says nothing more
                return
            yield b'event: error\ndata: {"code":"stream_timeout","message":"x","outcome":"unknown"}\n\n'

        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body())

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)), timeout_s=0.2)
    try:
        items = list(client.agent.interactions.stream(body=BODY))
    finally:
        hold.set()
    assert [i.event if isinstance(i, StreamEvent) else i.error.code for i in items] == ["accepted", "error"]
    assert seen == [None, "i-1.0"]


def test_an_error_body_that_comes_slowly_is_bounded_by_the_timeout() -> None:
    def body() -> Iterator[bytes]:
        for _ in range(60):
            time.sleep(0.05)
            yield b" "

    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, headers={"content-type": "application/json"}, content=body())

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)), timeout_s=0.3)
    started = time.monotonic()
    (item,) = client.agent.interactions.stream(body=BODY)
    assert time.monotonic() - started < 1.5
    assert isinstance(item, Err)
    assert (item.status, item.error.code, item.error.outcome) == (500, "unreadable_answer", "unknown")


def test_an_answer_that_is_not_a_stream_is_not_read_on_after_the_call() -> None:
    read: list[int] = []
    closed = threading.Event()

    def body() -> Iterator[bytes]:
        try:
            for n in range(500):
                read.append(n)
                time.sleep(0.01)
                yield b"x"
        finally:
            closed.set()

    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "application/json"}, content=body())

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)))
    (item,) = client.agent.interactions.stream(body=BODY)
    assert isinstance(item, Err) and item.error.code == "unreadable_answer"
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and threading.active_count() > 1 and len(read) < 100:
        time.sleep(0.05)
        if closed.is_set():
            break
    assert len(read) < 100


def test_no_answer_at_all_is_a_network_error_outcome_unknown() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)))
    items = list(client.agent.interactions.stream(body=BODY))
    assert len(items) == 1 and isinstance(items[0], Err)
    assert (items[0].status, items[0].error.code, items[0].error.outcome) == (0, "network_error", "unknown")


def test_the_whole_call_never_asks_for_a_stream() -> None:
    sent: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json={})

    client = create_client(ORIGIN, http=httpx.Client(transport=httpx.MockTransport(handle)))
    r = client.agent.interactions.create(body={**BODY, "stream": True})
    assert isinstance(r, Err)
    assert (r.status, r.error.code, r.error.outcome) == (0, "stream_needs_stream_call", "failed")
    assert sent == []


ACCEPTED = (
    'id: i-1.0\nevent: accepted\ndata: {"interactionId": "i-1", "conversationId": "c-1", "clientRef": "r-1", '
    '"expiresAt": "2026-12-05T00:00:00Z"}\n\n'
)
MIB = 1024 * 1024


def long_answer(
    status: int, head: str, piece: str, count: int, tail: str = ""
) -> tuple[dict[str, int], list[StreamEvent | Err]]:
    """What a client yields when its answer is `head`, then `piece` `count` times, then `tail`; and how many
    calls it made."""
    seen = {"calls": 0}
    kind = "text/event-stream" if status == 200 else "application/json"

    def body() -> Iterator[bytes]:
        yield head.encode()
        for _ in range(count):
            yield piece.encode()
        yield tail.encode()

    def handle(_: httpx.Request) -> httpx.Response:
        seen["calls"] += 1
        return httpx.Response(status, headers={"content-type": kind}, content=body())

    client = create_client(ORIGIN, client_key="k", http=httpx.Client(transport=httpx.MockTransport(handle)))
    return seen, list(client.agent.interactions.stream(body=BODY))


@pytest.mark.parametrize(
    ("head", "piece", "count"),
    [
        ("event: delta\ndata: ", "x" * MIB, 20),
        ("event: delta\n", f"data: {'x' * MIB}\n", 20),
        (f"event: delta\ndata: {'x' * 10 * MIB}\ndata: ", "x" * MIB, 10),
        ("", f'event: delta\ndata: {{"message": 0, "text": "{"x" * _MAX_EVENT}"}}\n\n', 1),
    ],
    ids=[
        "one line that never ends",
        "data lines with no blank line after them",
        "a data line and an open line, each under it alone",
        "an event in one piece",
    ],
)
def test_a_stream_stops_at_an_event_longer_than_the_limit(head: str, piece: str, count: int) -> None:
    seen, items = long_answer(200, ACCEPTED + head, piece, count)
    assert [shown(i) for i in items] == [
        {"event": "accepted", "id": "i-1.0"},
        {"failure": {"status": 200, "code": "unreadable_answer", "outcome": "unknown"}},
    ]
    assert isinstance(items[1], Err)
    assert "longer than this client reads" in items[1].error.message
    assert seen["calls"] == 1


def test_a_stream_reads_an_event_just_under_the_limit_and_any_number_of_shorter_ones() -> None:
    text = "x" * MIB
    head = ACCEPTED + 'event: delta\ndata: {"message": 0, "text": "'
    _, under = long_answer(200, head, text, _MAX_EVENT // MIB - 1, '"}\n\n')
    assert isinstance(under[1], StreamEvent)
    # Each piece ends inside a line.
    start = 'event: delta\ndata: {"message": 0, "text": "'
    piece = f'{text}"}}\n\n: {text}\n{start}{text}'
    _, many = long_answer(200, f"{ACCEPTED}: {text}\n{start}", piece, 19, '"}\n\n')
    # The body ends before its last event, so the stream is resumed once and carries them again.
    assert sum(isinstance(i, StreamEvent) and i.event == "delta" for i in many) == 40


def test_an_error_answer_longer_than_the_limit_is_unreadable() -> None:
    head = '{"error": {"code": "agent_busy", "outcome": "refused", "message": "'
    _, items = long_answer(503, head, "x" * MIB, 20, '"}}')
    assert [shown(i) for i in items] == [
        {"failure": {"status": 503, "code": "unreadable_answer", "outcome": "unknown"}}
    ]


@pytest.mark.parametrize("parts", [1, 2])
def test_a_stream_reads_an_event_of_exactly_the_limit_and_stops_at_one_character_more(parts: int) -> None:
    # An event's length is its lines', without their line breaks.
    name, start = "event: delta", 'data: {"message": 0, "text": "'
    left = _MAX_EVENT - len(name) - len(start) - 2
    for more in (0, 1):
        whole = f'{name}\n{start}{"x" * (left + more)}"}}\n\n'
        # In two, the first piece holds the whole line and not its line break.
        at = len(whole) if parts == 1 else len(whole) - 2
        _, items = long_answer(200, ACCEPTED, whole[:at], 1, whole[at:])
        assert isinstance(items[1], Err if more else StreamEvent)
        assert not isinstance(items[1], Err) or items[1].error.code == "unreadable_answer"


def test_the_limit_is_the_length_the_docs_give() -> None:
    assert _MAX_EVENT == 16_777_216
