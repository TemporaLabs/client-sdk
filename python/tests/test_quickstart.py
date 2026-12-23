"""The README's first call, run as written against a stub in place of the network."""

import contextlib
import io
import json
import re
from pathlib import Path

import httpx
import pytest
import temporalabs_client

ROOT = Path(__file__).resolve().parents[2]


def test_the_readmes_python_first_call_runs_and_prints_the_product_ids(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    block = re.search(r"### Make a first call.*?```python\n(.*?)```", (ROOT / "README.md").read_text(), re.S)
    assert block, "README.md has no Python first-call example under 'Make a first call'"
    products = json.loads((ROOT / "cases" / "answers.json").read_text())["operations"]["products.list"][
        "accept"
    ][0]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/products":
            return httpx.Response(200, json=products)
        return httpx.Response(404, json={})

    real = temporalabs_client.create_client
    monkeypatch.setattr(
        temporalabs_client,
        "create_client",
        lambda base_url, **kw: real(
            base_url, http=httpx.Client(transport=httpx.MockTransport(handler)), **kw
        ),
    )
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        exec(compile(block.group(1), "README.md", "exec"), {"__name__": "quickstart"})
    printed = out.getvalue()
    assert all(p["id"] in printed for p in products["products"]), printed
