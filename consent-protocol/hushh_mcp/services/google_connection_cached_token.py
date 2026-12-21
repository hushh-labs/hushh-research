"""Read a still-valid cached Google bearer without changing its grant."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any


def cached_bearer(
    row: Mapping[str, Any],
    *,
    aad: str,
    force_refresh: bool,
    decrypt: Callable[..., str],
    now: Callable[[], datetime],
) -> str | None:
    expiry = row.get("access_token_expires_at")
    ciphertext = row.get("access_token_ciphertext")
    iv = row.get("access_token_iv")
    if force_refresh or not expiry or not ciphertext or not iv:
        return None
    try:
        parsed = (
            expiry
            if isinstance(expiry, datetime)
            else datetime.fromisoformat(str(expiry).replace("Z", "+00:00"))
        )
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        current = now()
        if current.tzinfo is None:
            current = current.replace(tzinfo=UTC)
        if parsed > current + timedelta(seconds=90):
            return decrypt(
                {
                    "ciphertext": ciphertext,
                    "iv": iv,
                },
                aad=aad,
            )
    except (ValueError, TypeError):
        pass
    return None
