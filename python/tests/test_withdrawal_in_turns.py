"""A withdrawal signed in turns, from cases/withdrawal-in-turns.json, which the TypeScript tests read too."""

from __future__ import annotations

from typing import Any, Final

import pytest
from temporalabs_client import check_portfolio_withdrawal

from conftest import read_case

FX: Final = read_case("withdrawal-in-turns.json")


@pytest.mark.parametrize("c", FX["cases"], ids=lambda c: c["case"])
def test_the_shared_cases(c: dict[str, Any]) -> None:
    r = check_portfolio_withdrawal(c["steps"], {**FX["intent"], **c["intent"]})
    assert r.ok is c["admit"], r.reason
    if c["admit"]:
        assert list(r.pending) == c["pending"]
        if "expiresAt" in c:
            assert r.expires_at is not None and r.expires_at.timestamp() == c["expiresAt"]
    else:
        assert c["reason"] in (r.reason or "")


def test_without_signed_a_withdrawal_checked_whole_is_read_as_before() -> None:
    steps = FX["cases"][0]["steps"]
    intent = {k: v for k, v in FX["intent"].items() if k != "signed"}
    assert check_portfolio_withdrawal(steps, intent) == check_portfolio_withdrawal(steps, FX["intent"])
