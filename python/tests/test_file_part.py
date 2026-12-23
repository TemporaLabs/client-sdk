"""A file part takes an ordinary media type such as `application/pdf` or `image/svg+xml`, and still
refuses a malformed one."""

from __future__ import annotations

import pytest
from pydantic import ValidationError
from temporalabs_client.generated import models


def part(mime: str) -> dict[str, object]:
    return {"kind": "file", "file": {"name": "a.bin", "mimeType": mime, "bytes": "AAAA"}}


@pytest.mark.parametrize(
    "mime", ["application/pdf", "image/svg+xml", "text/plain", "application/vnd.ms-excel"]
)
def test_ordinary_media_types_are_accepted(mime: str) -> None:
    body = models.AgentInteractionBody.model_validate({"parts": [part(mime)], "idempotencyKey": "k-1"})
    assert body.parts


@pytest.mark.parametrize("mime", ["pdf", "application/", "/pdf", "application pdf", "a/b/c"])
def test_a_bad_media_type_is_refused(mime: str) -> None:
    with pytest.raises(ValidationError):
        models.AgentInteractionBody.model_validate({"parts": [part(mime)], "idempotencyKey": "k-1"})
