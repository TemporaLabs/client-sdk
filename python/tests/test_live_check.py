"""The live check, ported from typescript/tests/liveCheck.test.ts, run here against a stand-in API."""

from __future__ import annotations

import importlib.util
import json
import sys
from types import ModuleType
from typing import Any

import httpx
import pytest

from conftest import PACKAGE, Seen, answer, read_case, transport


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("live_check", PACKAGE / "scripts" / "live_check.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


live = _load()
CHECKS: list[str] = read_case("live-check.json")["checks"]
ACCEPT = read_case("answers.json")["operations"]
CHAINS, PRODUCTS, PRODUCT = (ACCEPT[op]["accept"][0] for op in ("chains", "products", "product"))
NO_RUN = "/v1/agent/runs/00000000-0000-4000-8000-000000000000"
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
            name = json.loads(request.content)["params"]["name"]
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
        http.post(f"{live.ORIGIN}/v1/agent/runs", content=b"{}")
    assert len(seen) == len(CHECKS)


@pytest.mark.parametrize(
    ("replace", "names"),
    [
        ({"/v1/chains": (200, {"chains": []})}, ["chains"]),
        ({"/v1/products": (200, {"products": []})}, ["products", "product"]),
        ({"/v1/products/example-product": refusal(404, "not_found")}, ["product"]),
        ({"/v1/agent/skills": refusal(404, "not_found")}, ["agent_skills, no key"]),
        ({NO_RUN: refusal(404, "not_found")}, ["agent_run_status, no key"]),
        ({"/v1/agent/skills keyed": refusal(403, "not_permitted")}, ["agent_skills, wrong key"]),
        ({"/v1/products/example-product": (200, {**PRODUCT, "id": "other-product"})}, ["product"]),
        ({"/v1/agent/skills": (200, ACCEPT["agent_skills"]["accept"][0])}, ["agent_skills, no key"]),
        ({"mcp products": (200, {"products": []})}, ["mcp products"]),
        ({"mcp chains": (200, {"chains": []})}, ["mcp chains"]),
    ],
)
def test_fails_the_check_that_broke(replace: dict[str, Reply], names: list[str]) -> None:
    assert [c.name for c in live.live_check(api(replace)[0]) if not c.passed] == names


def call(method: str, name: str) -> bytes:
    return json.dumps({"method": method, "params": {"name": name}}).encode()


@pytest.mark.parametrize(
    ("method", "url", "content"),
    [
        ("GET", "https://api.example.com/v1/chains", None),
        ("GET", "http://api.temporalabs.com/v1/chains", None),
        ("POST", f"{live.ORIGIN}/v1/agent/runs", b"{}"),
        ("POST", f"{live.ORIGIN}/mcp", call("tools/call", "withdraw")),
        ("POST", f"{live.ORIGIN}/mcp", call("resources/read", "products")),
        ("POST", f"{live.ORIGIN}/v1/chains", call("tools/call", "chains")),
        ("DELETE", f"{live.ORIGIN}/v1/chains", None),
    ],
)
def test_refuses_to_send_anything_but_its_reads(method: str, url: str, content: bytes | None) -> None:
    with pytest.raises(httpx.RequestError, match="the live check does not send"):
        live.reads_only(httpx.Request(method, url, content=content))
