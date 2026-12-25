"""The caller's own input to the checks before signing, from cases/check-inputs.json, which the TypeScript
tests read too."""

from __future__ import annotations

import copy
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, Final

import pytest
from temporalabs_client import (
    check_bundle,
    check_portfolio_deposit,
    check_portfolio_withdrawal,
    check_step,
    check_steps,
)

from conftest import read_case

FX: Final = read_case("check-inputs.json")
CHECKS: Final[dict[str, Callable[[Any, Any, Any], Any]]] = {
    "checkStep": lambda _b, steps, intent: check_step(steps[0], intent),
    "checkSteps": lambda _b, steps, intent: check_steps(steps, intent),
    "checkBundle": lambda b, _s, intent: check_bundle(b["request"], intent),
    "checkPortfolioDeposit": lambda _b, steps, intent: check_portfolio_deposit(steps, intent),
    "checkPortfolioWithdrawal": lambda _b, steps, intent: check_portfolio_withdrawal(steps, intent),
}


def _base_of(c: dict[str, Any]) -> dict[str, Any]:
    """The base with the case's `step`, `payload` and `dropPayload` put on its first step."""
    base: dict[str, Any] = copy.deepcopy(FX["bases"][c["base"]])
    if not any(k in c for k in ("step", "payload", "dropPayload")):
        return base
    first = base.get("request", base)["steps"][0]
    first.update(c.get("step", {}))
    first["payload"].update(c.get("payload", {}))
    for k in c.get("dropPayload", []):
        del first["payload"][k]
    return base


@pytest.mark.parametrize("c", FX["cases"], ids=lambda c: c["case"])
def test_the_shared_cases(c: dict[str, Any]) -> None:
    base = _base_of(c)
    intent: Any = None if c.get("intent", {}) is None else {**base["intent"], **c.get("intent", {})}
    for k in c.get("drop", []):
        del intent[k]
    r = CHECKS[c["check"]](base, c["steps"] if "steps" in c else base.get("steps"), intent)
    assert (r.ok, r.reason or None) == (c["admit"], c.get("reason"))


@pytest.mark.parametrize("now", [float("nan"), float("inf"), datetime(2026, 1, 1, tzinfo=UTC)])
def test_check_step_refuses_a_now_that_is_not_a_finite_number(now: Any) -> None:
    b = FX["bases"]["vaultDeposit"]
    r = check_step(b["steps"][0], {**b["intent"], "now": now})
    assert (r.ok, r.reason) == (False, "now is not a finite number of milliseconds")


def test_check_bundle_refuses_a_null_request() -> None:
    r = check_bundle(None, FX["bases"]["vaultBundle"]["intent"])
    assert (r.ok, r.reason) == (False, "the request has no steps")


@pytest.mark.parametrize(
    ("check", "base"),
    [
        ("checkSteps", "vaultDeposit"),
        ("checkPortfolioWithdrawal", "portfolioWithdrawal"),
        ("checkPortfolioDeposit", "portfolioDeposit"),
    ],
)
def test_names_the_step_it_refuses_for_a_chain_too_long_to_name(check: str, base: str) -> None:
    b = FX["bases"][base]
    first, *rest = b["steps"]
    # A step with nothing to sign yet: each check names its chain itself.
    first = {k: v for k, v in first.items() if k != "payload"}
    r = CHECKS[check](b, [{**first, "chainId": "x" * 1200}, *rest], b["intent"])
    assert (r.ok, r.step, r.reason) == (False, 0, "what was given cannot be read")


class _Raises:
    def __getattribute__(self, name: str) -> Any:
        raise RuntimeError("read")


def _nest(as_list: bool) -> Any:
    v: Any = "x"
    for _ in range(100_000):
        v = [v] if as_list else {"a": v}
    return v


# A value put in place of each part of a check's input, one part at a time.
UNREADABLE: Final[dict[str, Any]] = {
    "objects nested deeply": _nest(False),
    "lists nested deeply": _nest(True),
    "an object that raises when read": _Raises(),
    "a list with a null": [None],
    "a whole number too long to read": "9" * 100_000,
    "bytes": b"x",
}
CHECKS_OF: Final = {
    "vaultDeposit": ("checkStep", "checkSteps"),
    "vaultBundle": ("checkBundle",),
    "portfolioWithdrawal": ("checkPortfolioWithdrawal",),
    "portfolioDeposit": ("checkPortfolioDeposit",),
}


def _paths(v: Any, at: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    items = v.items() if isinstance(v, dict) else enumerate(v) if isinstance(v, list) else ()
    return [at, *(p for k, x in items for p in _paths(x, (*at, k)))]


def _put(v: Any, path: tuple[Any, ...], x: Any) -> Any:
    if not path:
        return x
    copy = v.copy()
    copy[path[0]] = _put(v[path[0]], path[1:], x)
    return copy


@pytest.mark.parametrize("what", UNREADABLE)
@pytest.mark.parametrize(("base", "check"), [(b, c) for b, cs in CHECKS_OF.items() for c in cs])
def test_a_check_never_raises(base: str, check: str, what: str) -> None:
    whole = {k: FX["bases"][base].get(k) for k in ("request", "steps", "intent")}
    paths = [p for p in _paths(whole) if len(p) > 1 or p in (("steps",), ("intent",))]
    assert len(paths) > 10
    for p in paths:
        x = _put(whole, p, UNREADABLE[what])
        if check == "checkStep" and type(x["steps"]) is not list:
            continue
        r = CHECKS[check](x, x["steps"], x["intent"])
        assert isinstance(r.ok, bool)
        assert r.ok or 0 < len(r.reason) <= 1000


class _RaisingDict(dict[str, Any]):
    def get(self, *_: Any) -> Any:
        raise RuntimeError("read")


@pytest.mark.parametrize(("base", "check"), [(b, c) for b, cs in CHECKS_OF.items() for c in cs])
def test_a_check_refuses_what_raises_when_read(base: str, check: str) -> None:
    b = FX["bases"][base]
    r = CHECKS[check]({"request": _RaisingDict()}, [_RaisingDict()] * len(b.get("steps") or [0]), b["intent"])
    assert (r.ok, r.reason) == (False, "what was given cannot be read")


def test_a_wrong_call_still_raises() -> None:
    for check in (check_step, check_steps, check_bundle, check_portfolio_withdrawal, check_portfolio_deposit):
        with pytest.raises(TypeError, match="intent"):
            check([])  # type: ignore[call-arg]
        with pytest.raises(TypeError, match="nope"):
            check([], {}, nope=1)  # type: ignore[call-arg]
