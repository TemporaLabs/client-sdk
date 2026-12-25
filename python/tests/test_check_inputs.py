"""The caller's own input to the checks before signing, from cases/check-inputs.json, which the TypeScript
tests read too."""

from __future__ import annotations

from collections.abc import Callable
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


@pytest.mark.parametrize("c", FX["cases"], ids=lambda c: c["case"])
def test_the_shared_cases(c: dict[str, Any]) -> None:
    base = FX["bases"][c["base"]]
    intent: Any = None if c.get("intent", {}) is None else {**base["intent"], **c.get("intent", {})}
    for k in c.get("drop", []):
        del intent[k]
    r = CHECKS[c["check"]](base, c["steps"] if "steps" in c else base.get("steps"), intent)
    assert (r.ok, r.reason or None) == (c["admit"], c.get("reason"))


def test_check_bundle_refuses_a_null_request() -> None:
    r = check_bundle(None, FX["bases"]["vaultBundle"]["intent"])
    assert (r.ok, r.reason) == (False, "the request has no steps")
