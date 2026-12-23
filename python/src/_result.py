"""What every call returns: `Ok` or `Err`, never a raised exception for an API or network problem."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from .generated.models import ApiError

__all__ = ["ApiError", "Err", "Ok", "Result"]


@dataclass(frozen=True)
class Ok[T]:
    """A call the API answered with its documented answer, checked against the API's schema."""

    status: int
    body: T
    trace_id: str | None = None
    ok: Literal[True] = True


@dataclass(frozen=True)
class Err:
    """A call that did not succeed. `error.outcome` says what happened: `refused` (nothing happened),
    `failed` (the call did not do what it asked: the same call can be sent again later) or `unknown` (a
    write may have gone through: check its status before trying again). If the owner's wallet already sent a
    transaction, report that same one again: do not start a new request. `status` is 0 when the call got no
    HTTP answer. `retry_after` is the seconds the API asks the caller to wait, when it says."""

    status: int
    error: ApiError
    trace_id: str | None = None
    retry_after: float | None = None
    ok: Literal[False] = False


type Result[T] = Ok[T] | Err
