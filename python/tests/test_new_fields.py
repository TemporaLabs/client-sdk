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


# The fields the API added in 0.2.8. typescript/tests/newFields.test.ts says the same.
EARLIER = "req_0123456789abcdef"
CODE = "aZ09-_" * 3
ASKS = {**ACCEPTED, "result": {**ACCEPTED["result"], "confirmationCode": CODE}}


def test_a_confirmation_code_is_read_from_a_reply_and_sent_back_unchanged() -> None:
    interactions, sent = client(json.dumps(ASKS))
    r = interactions.get(path={"interactionId": ASKS["interactionId"]})
    assert r.ok and r.body.result.confirmationCode == CODE
    body: Any = {**BODY, "conversationId": "00000000-0000-4000-8000-000000000000", "confirmationCode": CODE}
    assert interactions.create(body=body).ok
    assert sent == [body]


def test_a_confirmation_code_is_read_from_a_streams_last_event() -> None:
    data = json.dumps({"interaction": ASKS})
    interactions, _ = client(
        f"id: {ASKS['interactionId']}.1\nevent: done\ndata: {data}\n\n", "text/event-stream"
    )
    [item] = interactions.stream(body=BODY)
    assert isinstance(item, StreamEvent) and item.event == "done"
    assert item.data.interaction.result.confirmationCode == CODE


def test_acknowledged_request_ids_are_sent_only_when_the_caller_gives_them() -> None:
    satisfy = {
        "kind": "acknowledge",
        "field": "acknowledgedRequestIds",
        "requestIds": [EARLIER],
        "more": True,
    }
    refusal = {
        "code": "gate_failed",
        "message": "x.",
        "outcome": "refused",
        "gates": [{"id": "stand-aside", "satisfy": satisfy}],
    }
    sent: list[Any] = []

    def answer(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(409, json={"error": refusal})

    http = httpx.Client(transport=httpx.MockTransport(answer))
    api = create_client("https://api.example.com", client_key="k", owner_token="t", http=http)
    body: Any = {"product": "example-product"}
    bodies: list[Any] = [body, body, {**body, "acknowledgedRequestIds": [EARLIER]}]
    for given in bodies:
        r = api.deposits.prepare(body=given)
        assert not r.ok and r.error.gates
        read = r.error.gates[0].satisfy
        assert read is not None and read.model_dump(exclude_none=True) == satisfy
    assert sent == bodies
