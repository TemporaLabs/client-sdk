"""A read-only check of the installed client against an API, the production one unless `--origin` names
another, with no key that controls anything.

Run by hand, never by CI on a push: `python scripts/live_check.py [--origin https://<host>]`.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
from temporalabs_client import API_VERSION, Err, Ok, __version__, create_client
from temporalabs_client.mcp import create_mcp_client

ORIGIN = "https://api.temporalabs.com"
# A bare https origin with a host name: no user, path, query or fragment.
BARE_ORIGIN = re.compile(r"https://(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*(?::([1-9][0-9]{0,4}))?")
USAGE = "usage: live_check.py [--origin https://<host>[:<port>]]"
MCP_READS = ("products", "chains")
WRONG_KEY = "not-a-real-key"
NO_SUCH_INTERACTION = "00000000-0000-4000-8000-000000000000"
# The two refusals, each with the status the API sends it under.
NOT_PERMITTED = (403, "not_permitted")
UNAUTHENTICATED = (401, "unauthenticated")


@dataclass(frozen=True)
class Check:
    name: str
    passed: bool
    detail: str


def _opens(origin: str) -> bool:
    """Whether httpx can read the host, which it cannot for a label that is not valid punycode."""
    try:
        return bool(httpx.URL(origin).host)
    except (httpx.InvalidURL, UnicodeError):
        return False


def origin_from(args: list[str]) -> str:
    """The origin the arguments name: production with no argument, and otherwise exactly
    `--origin <bare origin>`. Anything else raises, so a mistyped argument never becomes a production run."""
    if not args:
        return ORIGIN
    if len(args) == 2 and args[0] == "--origin":
        found = BARE_ORIGIN.fullmatch(args[1])
        # 443 is the default, which a bare origin leaves out.
        if found and (found[1] is None or (int(found[1]) <= 65535 and found[1] != "443")) and _opens(args[1]):
            return args[1]
    raise ValueError(USAGE)


def reads_only(origin: str) -> Callable[[httpx.Request], None]:
    """A request hook that refuses to send anything but the check's own reads: a GET on `origin`, or an MCP
    call of a public read tool there."""
    allowed = httpx.URL(origin)
    mcp = httpx.URL(f"{origin}/mcp")

    def guard(request: httpx.Request) -> None:
        url = request.url
        if (url.scheme, url.netloc) == (allowed.scheme, allowed.netloc):
            if request.method == "GET":
                return
            if request.method == "POST" and url == mcp:
                call = json.loads(request.read())
                if call.get("method") == "tools/call" and call.get("params", {}).get("name") in MCP_READS:
                    return
        raise httpx.RequestError(f"the live check does not send {request.method} {url}", request=request)

    return guard


def _read(name: str, r: Ok[Any] | Err, holds: Callable[[Any], object]) -> Check:
    if isinstance(r, Err):
        return Check(name, False, f"status {r.status}, {r.error.code}")
    passed = bool(holds(r.body))
    return Check(name, passed, f"status {r.status}" if passed else f"status {r.status}, nothing listed")


def _refused(name: str, r: Ok[Any] | Err, expected: tuple[int, str]) -> Check:
    status, code = expected
    wanted = f"expected {status} {code}"
    if isinstance(r, Ok):
        return Check(name, False, f"status {r.status}, admitted; {wanted}")
    passed = (r.status, r.error.code) == expected
    return Check(name, passed, f"status {r.status}, {r.error.code}; {wanted}")


def live_check(http: httpx.Client, origin: str = ORIGIN) -> list[Check]:
    """Runs every check against `origin` through `http`, which from here on sends only what `reads_only`
    admits for it."""
    http.event_hooks = {"request": [reads_only(origin)]}
    api = create_client(origin, http=http)
    wrong = create_client(origin, client_key=WRONG_KEY, http=http)
    mcp = create_mcp_client(f"{origin}/mcp", http=http)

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
        _refused("agent_skills, no key", api.agent_skills(), NOT_PERMITTED),
        _refused(
            "agent_interaction_status, no key",
            api.agent_interaction_status(path={"interactionId": NO_SUCH_INTERACTION}),
            NOT_PERMITTED,
        ),
        _refused("agent_skills, wrong key", wrong.agent_skills(), UNAUTHENTICATED),
        _read("mcp products", mcp.products(), lambda b: b.products),
        _read("mcp chains", mcp.chains(), lambda b: b.chains),
    ]


def summary(checks: list[Check], *, origin: str, client: str, api: str, commit: str, at: datetime) -> str:
    """The line that says what a run proves: where it went, with which build, and when."""
    passed = sum(c.passed for c in checks)
    return (
        f"{passed}/{len(checks)} passed against {origin}; client {client} (spec {api}), "
        f"commit {commit}, {at.astimezone(UTC):%Y-%m-%dT%H:%M:%SZ}"
    )


def _commit() -> str:
    """This checkout's commit, marked when it has uncommitted changes."""
    command = ["git", "describe", "--always", "--dirty", "--abbrev=40", "--exclude=*"]
    try:
        here = Path(__file__).resolve().parent
        return subprocess.run(command, cwd=here, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def main(args: list[str], connect: Callable[[], httpx.Client] = httpx.Client) -> int:
    """Runs the check for the arguments given and returns the exit code: 0 all passed, 1 a check failed,
    2 the arguments were refused, before anything was sent."""
    try:
        origin = origin_from(args)
    except ValueError as e:
        print(e)
        return 2
    at = datetime.now(UTC)
    with connect() as http:
        checks = live_check(http, origin)
    for c in checks:
        print(f"{'PASS' if c.passed else 'FAIL'}  {c.name}  {c.detail}")
    print(summary(checks, origin=origin, client=__version__, api=API_VERSION, commit=_commit(), at=at))
    return 0 if all(c.passed for c in checks) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
