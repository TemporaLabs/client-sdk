"""Type-checker fixtures: `requests.lookup` takes exactly one of `nonce`, `txHash` or `operationId`.

This file is checked by mypy with the rest of `tests/` and is never run by pytest.
Every `type: ignore` below marks a call the checker must reject; with `warn_unused_ignores`
in strict mode, a call that starts to pass fails the check.
"""

from temporalabs_client.generated.operations import Client, McpClient

HASH = "0x" + "a" * 64


def http(client: Client) -> None:
    client.requests.lookup(query={"nonce": HASH})
    client.requests.lookup(query={"txHash": HASH})
    client.requests.lookup(query={"operationId": "op-1"})
    client.requests.lookup()  # type: ignore[call-arg]
    client.requests.lookup(query={})  # type: ignore[arg-type]
    client.requests.lookup(query={"operationId": "op-1", "nonce": HASH})  # type: ignore[arg-type]


def mcp(client: McpClient) -> None:
    client.requests.lookup(query={"nonce": HASH})
    client.requests.lookup(query={"txHash": HASH})
    client.requests.lookup(query={"operationId": "op-1"})
    client.requests.lookup()  # type: ignore[call-arg]
    client.requests.lookup(query={})  # type: ignore[arg-type]
    client.requests.lookup(query={"operationId": "op-1", "nonce": HASH})  # type: ignore[arg-type]
