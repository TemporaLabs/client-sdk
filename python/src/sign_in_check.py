"""A ready-made check of the sign-in challenge, for `sign_in`'s `check`: the text the owner's wallet is asked
to sign must be one of the two messages the API issues, exactly, for this site or API host, this owner and
this challenge. The TypeScript client's `typescript/src/signInCheck.ts` is the same rule.

- **For a site** (`origin`), the EIP-4361 message: eleven lines, naming the site's host and its origin.
- **For an owner's own application** (`host`), the plain message: six lines, naming the API's host.

Every line is read by its place, so a line that is missing, added, repeated or out of order refuses the
message. The statement's wording and the client label are not compared, and the chain id may be any EVM chain
the API serves: none of the three changes what the signature is good for. Nothing here calls the network or
signs.
"""

from __future__ import annotations

import math
import re
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Final, Literal

from ._evm import SERVED_CHAINS, is_address, to_checksum

__all__ = ["SignInCheck", "sign_in_check"]

_ORIGIN: Final = re.compile(r"(https?)://([a-z0-9.-]+(?::([1-9][0-9]{0,4}))?)", re.ASCII)
_HOST: Final = re.compile(r"[a-z0-9.-]+(?::[1-9][0-9]{0,4})?", re.ASCII)
# The port each scheme leaves out of an origin: the API writes none, so an origin that names it would match no
# message.
_DEFAULT_PORT: Final = {"http": "80", "https": "443"}
_PRINTABLE: Final = re.compile(r"[\x20-\x7e\n]*", re.ASCII)
# What a `Client:` line may hold: one short label of letters, digits and dashes.
_LABEL: Final = re.compile(r"[A-Za-z0-9-]{1,64}", re.ASCII)
_NONCE: Final = re.compile(r"[A-Za-z0-9]{8,}", re.ASCII)
_TIME: Final = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", re.ASCII)
_SITE_HEADER: Final = " wants you to sign in with your Ethereum account:"
_PLAIN_HEADING: Final = "Tempora sign-in"
# The longest a challenge may last, and the furthest ahead its expiry may be. The API gives five minutes.
_MAX_LIFETIME_MS: Final = 10 * 60_000
# The longest line, so that a line whose words are not compared cannot fill the wallet's screen.
_MAX_LINE: Final = 200
_EPOCH: Final = datetime(1970, 1, 1, tzinfo=UTC)
_SITE_LINES: Final = (
    "", "", "", "", "",
    "URI: ", "Version: ", "Chain ID: ", "Nonce: ", "Issued At: ", "Expiration Time: ",
)  # fmt: skip
_PLAIN_LINES: Final = ("", "Host: ", "Client: ", "Owner: ", "Nonce: ", "Issued: ")


@dataclass(frozen=True)
class _Fields:
    """What a message says, read line by line."""

    place: str
    owner: str
    nonce: str
    issued: str
    expires: str
    uri: str | None = None
    chain_id: str | None = None
    client: str | None = None


def _lines_of(message: str, prefixes: Sequence[str]) -> list[str] | None:
    """Each line's text after the prefix its place takes, or None when the lines are not exactly those."""
    lines = message.split("\n")
    if len(lines) != len(prefixes) or not all(
        line.startswith(p) for line, p in zip(lines, prefixes, strict=True)
    ):
        return None
    return [line[len(p) :] for line, p in zip(lines, prefixes, strict=True)]


def _site_fields(message: str) -> _Fields | None:
    x = _lines_of(message, _SITE_LINES)
    if x is None or not x[0].endswith(_SITE_HEADER):
        return None
    if x[2] != "" or x[3] == "" or x[4] != "" or x[6] != "1":
        return None
    return _Fields(
        place=x[0][: -len(_SITE_HEADER)],
        owner=x[1],
        uri=x[5],
        chain_id=x[7],
        nonce=x[8],
        issued=x[9],
        expires=x[10],
    )


def _plain_fields(message: str) -> _Fields | None:
    x = _lines_of(message, _PLAIN_LINES)
    if x is None or x[0] != _PLAIN_HEADING or x[2] == "":
        return None
    times = x[5].split("   Expires: ")
    if len(times) != 2:
        return None
    return _Fields(place=x[1], client=x[2], owner=x[3], nonce=x[4], issued=times[0], expires=times[1])


def _time_of(v: str) -> int | None:
    """A UTC time in the one form the messages carry, in milliseconds, or None; a date that does not exist is
    None."""
    if not _TIME.fullmatch(v):
        return None
    try:
        t = datetime.fromisoformat(v)
    except (ValueError, OverflowError):
        return None
    # Written back and compared, since some versions of Python read hour 24 as the next day.
    if t.isoformat(timespec="milliseconds").replace("+00:00", "Z") != v:
        return None
    return (t - _EPOCH) // timedelta(milliseconds=1)


class SignInCheck:
    """A check made by `sign_in_check`. Called with the message, and with the challenge's nonce by `sign_in`:
    it returns True, or raises a ValueError that says why the challenge is refused."""

    def __init__(
        self, *, owner: str, origin: str | None, place: str, now: Callable[[], float] | None
    ) -> None:
        self._owner = to_checksum(owner[2:])
        self._origin = origin
        self._place = place
        self._now = now

    def __call__(self, message: str, nonce: str | None = None) -> Literal[True]:
        why = self._refusal(message, nonce)
        if why is not None:
            raise ValueError(why)
        return True

    def _refusal(self, message: Any, nonce: str | None) -> str | None:
        if not isinstance(message, str) or not _PRINTABLE.fullmatch(message):
            return "the message is not plain text"
        f = _plain_fields(message) if self._origin is None else _site_fields(message)
        if f is None:
            return "the message is not in the form of a sign-in"
        if any(len(line) > _MAX_LINE for line in message.split("\n")):
            return "the message has a line of more than 200 characters"
        if f.client is not None and not _LABEL.fullmatch(f.client):
            return "the message's client is not a short label"
        if f.place != self._place or f.uri != self._origin:
            return f"the message is not for {self._origin or self._place}"
        if f.owner != self._owner:
            return "the message is for another owner"
        if f.chain_id is not None and f.chain_id not in SERVED_CHAINS:
            return "the message names a chain the API does not serve"
        if not _NONCE.fullmatch(f.nonce) or (nonce is not None and f.nonce != nonce):
            return "the message's nonce is not the challenge's"
        issued, expires = _time_of(f.issued), _time_of(f.expires)
        if issued is None or expires is None or expires <= issued:
            return "the message's times cannot be read"
        at: Any = time.time() * 1000 if self._now is None else self._now()
        if not isinstance(at, int | float) or isinstance(at, bool) or not math.isfinite(at):
            return "now is not a finite number of milliseconds"
        # An issue time ahead of `at` is allowed: the last rule here already keeps the expiry within 10
        # minutes of it.
        if expires <= at:
            return "the message has expired; check this machine's clock if it was just issued"
        if expires - issued > _MAX_LIFETIME_MS:
            return "the message is valid for more than 10 minutes"
        if expires - at > _MAX_LIFETIME_MS:
            return "the message expires more than 10 minutes from now; check this machine's clock"
        return None


def sign_in_check(
    *,
    owner: str,
    origin: str | None = None,
    host: str | None = None,
    now: Callable[[], float] | None = None,
) -> SignInCheck:
    """A check for `sign_in`'s `check`. Make it from what you know, never from the challenge itself:
    `sign_in_check(owner=..., origin=...)` for a site, with the exact origin given to `sign_in` (or the key's
    one site), or `sign_in_check(owner=..., host=...)` for an owner's own application, with the API's host.
    `now` gives the time in milliseconds since the epoch; the system clock when left out.

    It raises a ValueError at once for an owner, origin or host it cannot compare with.
    """
    if not is_address(owner):
        raise ValueError("sign_in_check needs owner, a wallet address")
    if (origin is None) == (host is None):
        raise ValueError("sign_in_check needs either origin or host, and not both")
    if origin is not None:
        m = _ORIGIN.fullmatch(origin) if isinstance(origin, str) else None
        if m is None or m.group(3) == _DEFAULT_PORT[m.group(1)]:
            raise ValueError(
                "sign_in_check needs origin as a lower-case origin, "
                "such as https://app.example.com, with no path and no default port"
            )
        return SignInCheck(owner=owner, origin=origin, place=m.group(2), now=now)
    if not isinstance(host, str) or not _HOST.fullmatch(host):
        raise ValueError("sign_in_check needs host as a lower-case host, with no scheme and no path")
    return SignInCheck(owner=owner, origin=None, place=host, now=now)
