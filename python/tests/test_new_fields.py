"""A later API version may add an optional field to an answer or to a request. This client keeps one it does
not know in an answer, and sends one it is given. typescript/tests/newFields.test.ts says the same."""

from __future__ import annotations

import json
from typing import Any

import httpx
from temporalabs_client import StreamEvent, create_client

from conftest import read_case

ACCEPTED: dict[str, Any] = next(
    i for i in read_case("answers.json")["schemas"]["AgentInteraction"]["accept"] if i["state"] == "succeeded"
)
NEW = "aZ09-_" * 20
ANSWER = {**ACCEPTED, "newField": NEW, "result": {**ACCEPTED["result"], "newField": NEW}}
BODY: Any = {"parts": [{"kind": "text", "text": "hi"}], "idempotencyKey": "k-1", "newField": NEW}


def client(text: str, content_type: str = "application/json") -> tuple[Any, list[Any]]:
    sent: list[Any] = []

    def answer(request: httpx.Request) -> httpx.Response:
        if request.content:
            sent.append(json.loads(request.content))
        return httpx.Response(200, headers={"content-type": content_type}, content=text.encode())

    http = httpx.Client(transport=httpx.MockTransport(answer))
    return create_client("https://api.example.com", client_key="k", http=http).agent.interactions, sent


def new_fields(interaction: Any) -> tuple[Any, Any]:
    read = interaction.model_dump(by_alias=True)
    return read.get("newField"), read["result"].get("newField")


def test_an_answer_keeps_a_field_this_client_does_not_know() -> None:
    interactions, _ = client(json.dumps(ANSWER))
    r = interactions.get(path={"interactionId": ANSWER["interactionId"]})
    assert r.ok and new_fields(r.body) == (NEW, NEW)


def test_a_streams_last_event_keeps_a_field_this_client_does_not_know() -> None:
    data = json.dumps({"interaction": ANSWER})
    interactions, sent = client(
        f"id: {ANSWER['interactionId']}.1\nevent: done\ndata: {data}\n\n", "text/event-stream"
    )
    [item] = interactions.stream(body=BODY)
    assert isinstance(item, StreamEvent) and item.event == "done"
    assert new_fields(item.data.interaction) == (NEW, NEW)
    assert sent == [{**BODY, "stream": True}]


def test_a_request_sends_a_field_this_client_does_not_know() -> None:
    interactions, sent = client(json.dumps(ANSWER))
    assert interactions.create(body=BODY).ok
    assert sent == [BODY]
