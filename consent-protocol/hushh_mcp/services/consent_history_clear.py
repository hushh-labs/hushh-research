"""The owner's "Clear history" mark: it hides finished entries, never a record.

An entry is hidden only when it is known to have ended by the mark. Anything
active, waiting, still revocable or without a known end stays visible.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from typing import Any

from db.db_client import get_db

# Audit actions that move a request or grant from one state to the next.
_STATE_ACTIONS = ("REQUESTED", "CONSENT_", "REVOKED", "CANCELLED", "TIMEOUT")


def load_cleared_at(user_id: str) -> datetime | None:
    # Through to_jsonb so a database without migration 502 reads as "never cleared".
    rows = (
        get_db()
        .execute_raw(
            """SELECT CAST(to_jsonb(p)->>'consent_history_cleared_at' AS TIMESTAMPTZ) AS cleared_at
               FROM actor_profiles p WHERE p.user_id = :user_id""",
            {"user_id": user_id},
        )
        .data
    )
    return rows[0]["cleared_at"] if rows else None


def save_cleared_at(user_id: str) -> datetime:
    rows = (
        get_db()
        .execute_raw(
            """UPDATE actor_profiles
               SET consent_history_cleared_at =
                 GREATEST(consent_history_cleared_at, clock_timestamp())
               WHERE user_id = :user_id
               RETURNING consent_history_cleared_at AS cleared_at""",
            {"user_id": user_id},
        )
        .data
    )
    if not rows:
        raise LookupError("consent_history_profile_missing")
    cleared_at: datetime = rows[0]["cleared_at"]
    return cleared_at


def drop_cleared_entries(
    entries: list[dict[str, Any]], cleared_at: datetime | None
) -> list[dict[str, Any]]:
    """Entries that carry their own ``ended_at``."""
    if cleared_at is None:
        return entries

    def ended_by_mark(value: Any) -> bool:
        try:
            ended = datetime.fromisoformat(str(value))
            return ended <= cleared_at
        except (TypeError, ValueError):
            return False

    return [entry for entry in entries if not ended_by_mark(entry.get("ended_at"))]


def drop_cleared_trails(
    entries: list[dict[str, Any]],
    rows: list[dict[str, Any]],
    cleared_at: datetime,
    trail_key: Callable[[dict[str, Any]], str],
) -> list[dict[str, Any]]:
    """Hide whole request trails. ``rows`` are the audit rows behind ``entries``.

    The raw ``issued_at`` decides, not the shown time: a record can reach the
    ledger after the clear, and is new to the owner then.
    """
    cleared_ms = int(cleared_at.timestamp() * 1000)
    keys = [trail_key(entry) for entry in entries]
    trails: dict[str, list[dict[str, Any]]] = {}
    for key, row in zip(keys, rows, strict=True):
        trails.setdefault(key, []).append(row)
    hidden = {key for key, trail in trails.items() if _trail_ended_by(trail, cleared_ms)}
    return [entry for key, entry in zip(keys, entries, strict=True) if key not in hidden]


def _trail_ended_by(trail: list[dict[str, Any]], cleared_ms: int) -> bool:
    newest_first = sorted(
        trail, key=lambda row: (int(row["issued_at"]), int(row["id"])), reverse=True
    )
    if int(newest_first[0]["issued_at"]) > cleared_ms:
        return False
    # Opening shared data or adding a receipt does not change the access itself.
    state = next(
        (row for row in newest_first if str(row["action"]).startswith(_STATE_ACTIONS)),
        newest_first[0],
    )
    action = str(state["action"])
    if action == "CONSENT_GRANTED":
        expires_at = int(state.get("expires_at") or 0)
        return 0 < expires_at <= cleared_ms
    # Still waiting, or access was used and the grant itself is not in view.
    unfinished = ("REQUESTED", "CONSENT_PAID_", "EXPORT_READ")
    return not action.startswith(unfinished)
