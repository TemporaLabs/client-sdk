"""The live check, ported from typescript/tests/liveCheck.test.ts, run here against a stand-in API."""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from datetime import UTC, datetime
from types import ModuleType
from typing import Any

import httpx
import pytest
from temporalabs_client import API_VERSION

from conftest import PACKAGE, Seen, answer, read_case, transport


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("live_check", PACKAGE / "scripts" / "live_check.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


live = _load()
SHARED = read_case("live-check.json")
CHECKS: list[str] = SHARED["checks"]
OTHER = "https://api.example.com:8443"
ACCEPT = read_case("answers.json")["operations"]
CHAINS, PRODUCTS, PRODUCT = (
    ACCEPT[op]["accept"][0] for op in ("chains.list", "products.list", "products.get")
)
NO_RUN = "/v1/agent/interactions/00000000-0000-4000-8000-000000000000"
Reply = tuple[int, Any]


def refusal(status: int, code: str) -> Reply:
    return status, {"error": {"code": code, "message": "x.", "outcome": "refused"}}


def api(replace: dict[str, Reply] | None = None) -> tuple[httpx.Client, Seen]:
    """The production API as the check expects it. A test replaces one reply to break one check."""
    replaced = replace or {}

    def respond(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        keyed = "tempora-client-key" in request.headers
        if path == "/mcp":
            name = json.loads(request.content)["params"]["name"].removesuffix("_list")
            status, value = replaced.get(f"mcp {name}", (200, PRODUCTS if name == "products" else CHAINS))
            text = {"content": [{"type": "text", "text": json.dumps(value)}]}
            return answer(
                status,
                {"jsonrpc": "2.0", "id": 1, "result": text},
                {"content-type": "application/json"},
            )
        routes: dict[str, Reply] = {
            "/v1/chains": (200, CHAINS),
            "/v1/products": (200, PRODUCTS),
            "/v1/products/example-product": (200, PRODUCT),
            "/v1/agent/skills": refusal(401, "unauthenticated") if keyed else refusal(403, "not_permitted"),
            NO_RUN: refusal(403, "not_permitted"),
        }
        key = f"{path} keyed" if keyed else path
        return answer(*(replaced.get(key) or routes.get(path) or refusal(404, "not_found")))

    return transport(respond)


def test_passes_every_check_in_the_shared_order() -> None:
    checks = live.live_check(api()[0])
    assert [c.name for c in checks] == CHECKS
    assert [c for c in checks if not c.passed] == []


def test_reads_the_production_origin_only_and_sends_no_credential() -> None:
    http, seen = api()
    live.live_check(http)
    assert len(seen) == len(CHECKS)
    for request in seen.requests:
        assert (request.url.scheme, request.url.host) == ("https", "api.temporalabs.com")
        assert request.method == ("POST" if request.url.path == "/mcp" else "GET")
        assert "authorization" not in request.headers
        assert request.headers.get("tempora-client-key") in (None, "not-a-real-key")


def test_leaves_the_http_client_it_was_given_guarded() -> None:
    http, seen = api()
    live.live_check(http)
    with pytest.raises(httpx.RequestError, match="the live check does not send"):
        http.post(f"{live.ORIGIN}/v1/agent/interactions", content=b"{}")
    assert len(seen) == len(CHECKS)


@pytest.mark.parametrize(
    ("replace", "names"),
    [
        ({"/v1/chains": (200, {"chains": []})}, ["chains"]),
        ({"/v1/products": (200, {"products": []})}, ["products", "product"]),
        ({"/v1/products/example-product": refusal(404, "not_found")}, ["product"]),
        ({"/v1/agent/skills": refusal(404, "not_found")}, ["agent_skills, no key"]),
        ({NO_RUN: refusal(404, "not_found")}, ["agent_interaction_status, no key"]),
        ({"/v1/agent/skills keyed": refusal(403, "not_permitted")}, ["agent_skills, wrong key"]),
        ({"/v1/products/example-product": (200, {**PRODUCT, "id": "other-product"})}, ["product"]),
        ({"/v1/agent/skills": (200, ACCEPT["agent.skills.list"]["accept"][0])}, ["agent_skills, no key"]),
        ({"/v1/agent/skills": refusal(403, "gate_failed")}, ["agent_skills, no key"]),
        ({"/v1/agent/skills keyed": refusal(401, "wallet_proof_required")}, ["agent_skills, wrong key"]),
        ({"/v1/agent/skills": refusal(500, "not_permitted")}, ["agent_skills, no key"]),
        ({NO_RUN: refusal(401, "not_permitted")}, ["agent_interaction_status, no key"]),
        ({"/v1/agent/skills keyed": refusal(403, "unauthenticated")}, ["agent_skills, wrong key"]),
        ({"/v1/chains": (200, {})}, ["chains"]),
        ({"/v1/products": (200, {"products": "x"})}, ["products", "product"]),
        ({"mcp chains": (200, {})}, ["mcp chains"]),
        ({"mcp products": (200, {"products": []})}, ["mcp products"]),
        ({"mcp chains": (200, {"chains": []})}, ["mcp chains"]),
    ],
)
def test_fails_the_check_that_broke(replace: dict[str, Reply], names: list[str]) -> None:
    assert [c.name for c in live.live_check(api(replace)[0]) if not c.passed] == names


def test_the_record_names_the_count_origin_client_commit_and_time() -> None:
    checks = [live.Check("a", True, ""), live.Check("b", False, "")]
    at = datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=UTC)
    line = live.summary(
        checks, origin="https://api.example.com", client="9.9.9", api="8.8.8", commit="abc-dirty", at=at
    )
    assert line == (
        "1/2 passed against https://api.example.com; client 9.9.9 (spec 8.8.8), "
        "commit abc-dirty, 2026-01-02T03:04:05Z"
    )


def call(method: str, name: str) -> bytes:
    return json.dumps({"method": method, "params": {"name": name}}).encode()


@pytest.mark.parametrize(
    ("method", "url", "content"),
    [
        ("GET", "https://api.example.com/v1/chains", None),
        ("GET", "http://api.temporalabs.com/v1/chains", None),
        ("POST", f"{live.ORIGIN}/v1/agent/interactions", b"{}"),
        ("POST", f"{live.ORIGIN}/mcp", call("tools/call", "withdrawals_prepare")),
        ("POST", f"{live.ORIGIN}/mcp", call("resources/read", "products")),
        ("POST", f"{live.ORIGIN}/v1/chains", call("tools/call", "chains_list")),
        ("DELETE", f"{live.ORIGIN}/v1/chains", None),
    ],
)
def test_refuses_to_send_anything_but_its_reads(method: str, url: str, content: bytes | None) -> None:
    with pytest.raises(httpx.RequestError, match="the live check does not send"):
        live.reads_only(live.ORIGIN)(httpx.Request(method, url, content=content))


@pytest.mark.parametrize(
    ("method", "url", "content"),
    [
        ("GET", f"{live.ORIGIN}/v1/chains", None),
        ("POST", f"{live.ORIGIN}/mcp", call("tools/call", "chains_list")),
        ("GET", "https://api.example.com/v1/chains", None),
    ],
)
def test_a_chosen_origin_sends_nothing_anywhere_else(method: str, url: str, content: bytes | None) -> None:
    with pytest.raises(httpx.RequestError, match="the live check does not send"):
        live.reads_only(OTHER)(httpx.Request(method, url, content=content))


def test_is_production_when_no_argument_is_given_whatever_the_environment_says(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ORIGIN", OTHER)
    assert live.origin_from([]) == "https://api.temporalabs.com"


@pytest.mark.parametrize("origin", SHARED["origins"]["accept"])
def test_takes_a_bare_origin(origin: str) -> None:
    assert live.origin_from(["--origin", origin]) == origin


@pytest.mark.parametrize(
    "args",
    [
        *(["--origin", v] for v in SHARED["origins"]["refuse"]),
        ["--origin"],
        ["--orgin", OTHER],
        [f"--origin={OTHER}"],
        [OTHER],
        ["--help"],
        ["--origin", OTHER, "more"],
        ["--origin", OTHER, "--origin", OTHER],
    ],
)
def test_exits_2_on_a_refused_argument_sending_nothing(
    args: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    def connect() -> httpx.Client:
        raise AssertionError("connected")

    assert live.main(args, connect) == 2
    assert capsys.readouterr().out == "usage: live_check.py [--origin https://<host>[:<port>]]\n"


def test_sends_every_request_to_the_chosen_origin_and_names_it(capsys: pytest.CaptureFixture[str]) -> None:
    http, seen = api()
    assert live.main(["--origin", OTHER], lambda: http) == 0
    assert [f"{r.url.scheme}://{r.url.netloc.decode()}" for r in seen.requests] == [OTHER] * len(CHECKS)
    last = capsys.readouterr().out.splitlines()[-1]
    assert re.fullmatch(
        rf"8/8 passed against {OTHER}; client \d+\.\d+\.\d+ \(spec {API_VERSION}\), "
        r"commit [0-9a-f]{40}(-dirty)?, \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ",
        last,
    )


def test_exits_1_when_a_check_fails() -> None:
    assert live.main([], lambda: api({"/v1/chains": (200, {"chains": []})})[0]) == 1
