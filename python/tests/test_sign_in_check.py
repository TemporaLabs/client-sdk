"""The ready-made sign-in check, from cases/sign-in-check.json, which the TypeScript tests read too."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any, Final

import httpx
import pytest
from temporalabs_client import Ok, Result, SignedIn, create_client, sign_in, sign_in_check

from conftest import read_case

FX: Final = read_case("sign-in-check.json")
FIRST: Final = FX["cases"][0]


@pytest.mark.parametrize("c", FX["cases"], ids=lambda c: c["case"])
def test_the_shared_cases(c: dict[str, Any]) -> None:
    check = sign_in_check(**c["options"], now=lambda: c["now"])
    if c["admit"]:
        assert check(c["message"], c["nonce"]) is True
    else:
        with pytest.raises(ValueError) as e:
            check(c["message"], c["nonce"])
        assert str(e.value) == c["reason"]


@pytest.mark.parametrize("c", FX["options"], ids=lambda c: c["case"])
def test_options_it_does_not_take(c: dict[str, Any]) -> None:
    with pytest.raises((ValueError, TypeError)):
        sign_in_check(**c["options"])


@pytest.mark.parametrize("at", [float("nan"), "0", True])
def test_refuses_when_now_is_not_a_finite_number(at: Any) -> None:
    with pytest.raises(ValueError, match="now is not a finite number"):
        sign_in_check(**FIRST["options"], now=lambda: at)(FIRST["message"])


class TestSignInWithAReadyMadeCheck:
    def flow(self, nonce: str, check: Any) -> tuple[Result[SignedIn], list[str]]:
        signed: list[str] = []

        def answer(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/challenge"):
                body = {
                    "message": FIRST["message"],
                    "nonce": nonce,
                    "expiresAt": "2027-01-15T08:05:00.000Z",
                }
            else:
                body = {"token": "t", "tokenType": "Bearer", "expiresAt": "2027-01-15T20:00:00.000Z"}
            return httpx.Response(200, content=json.dumps(body))

        def sign(message: str) -> str:
            signed.append(message)
            return "0xsig"

        client = create_client(
            "https://api.example",
            client_key="ck",
            http=httpx.Client(transport=httpx.MockTransport(answer)),
        )
        r = sign_in(client, owner=FIRST["options"]["owner"], sign_message=sign, check=check)
        return r, signed

    def test_signs_in_when_the_message_is_for_this_site_owner_and_challenge(self) -> None:
        r, _ = self.flow(FIRST["nonce"], sign_in_check(**FIRST["options"], now=lambda: FIRST["now"]))
        assert r.ok

    def test_compares_the_nonce_with_the_challenges_and_says_why_it_refused(self) -> None:
        check = sign_in_check(**FIRST["options"], now=lambda: FIRST["now"])
        r, signed = self.flow("ffeeddccbbaa99887766554433221100", check)
        assert not r.ok
        assert r.error.code == "challenge_refused"
        assert "the message's nonce is not the challenge's" in r.error.message
        assert signed == []

    def test_compares_an_absent_nonce_rather_than_skipping_it(self) -> None:
        body = SimpleNamespace(message=FIRST["message"], nonce=None)
        calls = SimpleNamespace(challenge=lambda **_: Ok(200, body), verify=lambda **_: None)
        client: Any = SimpleNamespace(sign_in=calls)
        signed: list[str] = []

        def sign(message: str) -> str:
            signed.append(message)
            return "0xsig"

        check = sign_in_check(**FIRST["options"], now=lambda: FIRST["now"])
        r = sign_in(client, owner=FIRST["options"]["owner"], sign_message=sign, check=check)
        assert not r.ok
        assert r.error.code == "challenge_refused"
        assert signed == []

    def test_passes_a_callers_own_check_the_message_alone(self) -> None:
        seen: list[tuple[Any, ...]] = []

        def own(*args: Any) -> bool:
            seen.append(args)
            return True

        self.flow(FIRST["nonce"], own)
        assert seen == [(FIRST["message"],)]
