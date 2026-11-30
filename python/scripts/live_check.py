"""A read-only check of the installed client against the production API, with no key that controls anything.

Run by hand, never by CI on a push: `python scripts/live_check.py`.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx
from temporalabs_client import Err, Ok, create_client
from temporalabs_client.mcp import create_mcp_client

ORIGIN = "https://api.temporalabs.com"
MCP_URL = f"{ORIGIN}/mcp"
MCP_READS = ("products", "chains")
WRONG_KEY = "not-a-real-key"
NO_SUCH_RUN = "00000000-0000-4000-8000-000000000000"


@dataclass(frozen=True)
class Check:
    name: str
    passed: bool
    detail: str


def reads_only(request: httpx.Request) -> None:
    """Refuses to send anything but the check's own reads: a GET on the production origin, or an MCP call
    of a public read tool."""
    url = request.url
    if (url.scheme, url.netloc) == ("https", httpx.URL(ORIGIN).netloc):
        if request.method == "GET":
            return
        if request.method == "POST" and url == httpx.URL(MCP_URL):
            call = json.loads(request.read())
            if call.get("method") == "tools/call" and call.get("params", {}).get("name") in MCP_READS:
                return
    raise httpx.RequestError(f"the live check does not send {request.method} {url}", request=request)


def _read(name: str, r: Ok[Any] | Err, holds: Callable[[Any], object]) -> Check:
    if isinstance(r, Err):
        return Check(name, False, f"status {r.status}, {r.error.code}")
    passed = bool(holds(r.body))
    return Check(name, passed, f"status {r.status}" if passed else f"status {r.status}, nothing listed")


def _refused(name: str, r: Ok[Any] | Err, code: str) -> Check:
    if isinstance(r, Ok):
        return Check(name, False, f"status {r.status}, admitted; expected {code}")
    return Check(name, r.error.code == code, f"status {r.status}, {r.error.code}; expected {code}")


def live_check(http: httpx.Client) -> list[Check]:
    """Runs every check through `http`, which from here on sends only what `reads_only` admits."""
    http.event_hooks = {"request": [reads_only]}
    api = create_client(ORIGIN, http=http)
    wrong = create_client(ORIGIN, client_key=WRONG_KEY, http=http)
    mcp = create_mcp_client(MCP_URL, http=http)

    chains = _read("chains", api.chains(), lambda b: b.chains)
    listed = api.products()
    products = _read("products", listed, lambda b: b.products)
    if isinstance(listed, Ok) and listed.body.products:
        pid = listed.body.products[0].id
        product = _read("product", api.product(path={"id": pid}), lambda b: b.id == pid)
    else:
        product = Check("product", False, "no product to read")
    return [
        chains,
        products,
        product,
        _refused("agent_skills, no key", api.agent_skills(), "not_permitted"),
        _refused(
            "agent_run_status, no key",
            api.agent_run_status(path={"runId": NO_SUCH_RUN}),
            "not_permitted",
        ),
        _refused("agent_skills, wrong key", wrong.agent_skills(), "unauthenticated"),
        _read("mcp products", mcp.products(), lambda b: b.products),
        _read("mcp chains", mcp.chains(), lambda b: b.chains),
    ]


def main() -> int:
    with httpx.Client() as http:
        checks = live_check(http)
    for c in checks:
        print(f"{'PASS' if c.passed else 'FAIL'}  {c.name}  {c.detail}")
    passed = sum(c.passed for c in checks)
    print(f"{passed}/{len(checks)} passed against {ORIGIN}")
    return 0 if passed == len(checks) else 1


if __name__ == "__main__":
    sys.exit(main())
