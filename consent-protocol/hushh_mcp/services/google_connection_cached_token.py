"""Read a still-valid cached Google bearer without changing its grant."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any


@dataclass(slots=True)
class BearerLifetime:
    """Per-issuance metadata for a caller that reuses the returned bearer."""

    expires_at: datetime | None = None

    def remaining_seconds(self, now: datetime) -> int:
        # A token without a known expiry can serve its current call only.
        return 1 if self.expires_at is None else int((self.expires_at - now).total_seconds())


def issued_expiry(token: Mapping[str, Any], *, issued_at: datetime) -> datetime | None:
    """Never invent a longer provider lifetime, including for a short-lived refresh."""
    raw = token.get("expires_in")
    if raw is None:
        return None
    if type(raw) is not int and not (isinstance(raw, str) and raw.isdecimal()):
        return issued_at
    return issued_at + timedelta(seconds=min(max(0, int(raw)), 86_400))


def cached_bearer(
    row: Mapping[str, Any],
    *,
    aad: str,
    force_refresh: bool,
    decrypt: Callable[..., str],
    now: Callable[[], datetime],
    lifetime: BearerLifetime | None = None,
) -> str | None:
    expiry = row.get("access_token_expires_at")
    if force_refresh or not expiry:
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
            if lifetime is not None:
                lifetime.expires_at = parsed
            return decrypt(
                {
                    "ciphertext": row.get("access_token_ciphertext"),
                    "iv": row.get("access_token_iv"),
                },
                aad=aad,
            )
    except (ValueError, TypeError):
        pass
    return None
