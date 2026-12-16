"""Opt-in referral leaderboard display handles (migration 273).

Owns `one_referral_display_handles`, the sole source of chosen public aliases.
Account names never substitute for an alias in this service. The separate
viewer-permitted profile-name projection may supply `display_name` under the
Connect visibility contract; unavailable profiles retain the anonymous label.
"""

from __future__ import annotations

import re

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.operons.referral.handle import is_valid_handle, normalize_handle

ANONYMOUS_PLACEHOLDER = "Anonymous referrer"


class DisplayHandleError(RuntimeError):
    """A display handle could not be set."""


class DisplayHandleTaken(DisplayHandleError):
    """Another account already holds this handle."""


def _safe_public_handle(value: str) -> bool:
    # Validate exactly what is published. Slug normalization is deliberately
    # lossy and must not turn an email or punctuation into an accepted alias.
    return bool(re.fullmatch(r"[A-Za-z0-9-]{3,24}", value)) and is_valid_handle(value.lower())


def get_display_handle(user_id: str) -> str | None:
    with get_db_connection() as connection:
        row = connection.execute(
            text("SELECT handle FROM one_referral_display_handles WHERE user_id = :uid"),
            {"uid": user_id},
        ).fetchone()
    return row.handle if row else None


def set_display_handle(user_id: str, raw_handle: str) -> str:
    """Set or change this user's own public leaderboard handle.

    Idempotent for the exact same handle; raises DisplayHandleTaken if
    another account already holds the normalized form, and never silently
    appends a suffix to make it fit -- the chooser decides their own handle,
    or gets a clear rejection.
    """
    handle = raw_handle.strip()
    if not _safe_public_handle(handle):
        raise DisplayHandleError("invalid display handle")
    normalized = normalize_handle(handle)

    with get_db_connection() as connection:
        try:
            connection.execute(
                text(
                    """
                    INSERT INTO one_referral_display_handles (user_id, handle, normalized_handle)
                    VALUES (:uid, :handle, :normalized)
                    ON CONFLICT (user_id) DO UPDATE
                      SET handle = EXCLUDED.handle,
                          normalized_handle = EXCLUDED.normalized_handle,
                          updated_at = NOW()
                    """
                ),
                {"uid": user_id, "handle": handle, "normalized": normalized},
            )
        except Exception as exc:  # noqa: BLE001 -- unique violation on normalized_handle
            if "one_referral_display_handles_normalized_key" in str(exc):
                raise DisplayHandleTaken("this handle is already taken") from None
            raise

    return handle


def clear_display_handle(user_id: str) -> None:
    """Remove only this owner's opt-in public alias; repeated clears are safe."""
    with get_db_connection() as connection:
        connection.execute(
            text("DELETE FROM one_referral_display_handles WHERE user_id = :uid"),
            {"uid": user_id},
        )


def get_display_handles(user_ids: list) -> dict:
    """Bulk lookup for rendering a page of leaderboard rows in one query."""
    if not user_ids:
        return {}
    with get_db_connection() as connection:
        rows = connection.execute(
            text(
                "SELECT user_id, handle FROM one_referral_display_handles WHERE user_id = ANY(:uids)"
            ),
            {"uids": list(user_ids)},
        ).fetchall()
    # Older clients could store unsafe raw values. Keep them available to the
    # owner for correction, but never republish them as a public alias.
    return {row.user_id: row.handle for row in rows if _safe_public_handle(row.handle)}
