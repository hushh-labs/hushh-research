"""Single-use proof that the owner confirmed erasing this vault, and its receipt.

A reset destroys the vault, so holding an unlocked vault is not enough: older apps
call the same route believing the vault survives. The proof is issued for one owner,
one operation and one vault generation. Both rows live in ``internal_access_events``
under their own actions, which token admission never reads. The reset erases that
table, so receipts are carried across it. A retry then returns the first outcome
even when the person already created a new vault.

A receipt also names the erased vault, so that key can never be set up again, and
the closed file library that still has to be emptied. Neither leaves the server.
"""

from __future__ import annotations

import hashlib
import json
import time
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text

RESET_CONFIRMATION = "erase_vault_and_data"
RESET_PROOF_TTL_MS = 5 * 60 * 1000
_KEPT_RECEIPTS = 5
_PREPARED = "ACCOUNT_RESET_PREPARED"
_COMPLETED = "ACCOUNT_RESET_COMPLETED"

RESET_CONFIRMATION_REQUIRED = "ACCOUNT_RESET_CONFIRMATION_REQUIRED"
RESET_CONFIRMATION_EXPIRED = "ACCOUNT_RESET_CONFIRMATION_EXPIRED"
RESET_VAULT_CHANGED = "ACCOUNT_RESET_VAULT_CHANGED"
RESET_PAYMENTS_PENDING = "ACCOUNT_RESET_PAYMENTS_PENDING"
RESET_BUSY = "ACCOUNT_RESET_BUSY"
RESET_FILES_BUSY = "ACCOUNT_RESET_FILES_BUSY"

# What the person reads when a reset stops. Every one of these erased nothing.
RESET_REFUSAL_MESSAGES: dict[str, str] = {
    RESET_CONFIRMATION_REQUIRED: "Update the app, then confirm the reset again.",
    RESET_CONFIRMATION_EXPIRED: "The confirmation expired. Confirm the reset again.",
    RESET_VAULT_CHANGED: "Your vault changed. Confirm the reset again.",
    RESET_PAYMENTS_PENDING: "A payment for an answer has to be settled before you reset.",
    RESET_FILES_BUSY: "A file is still uploading. Try again when it finishes.",
    RESET_BUSY: "Your account is busy. Try again in a moment.",
}
_SERVER_ONLY = ("erased_vault", "files_library")

# What a reset keeps. Shown before confirming, so it must match RESET_RETAINED_TABLES.
RESET_KEEPS = ("sign_in", "accepted_terms", "coin_balance", "completed_referrals")


class AccountResetRefusedError(RuntimeError):
    """A reset stopped before anything was erased."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _now_ms() -> int:
    return int(time.time() * 1000)


def _generation(user_id: str, key_hash: str | None) -> str:
    return hashlib.sha256(f"account-reset/v1\0{user_id}\0{key_hash or ''}".encode()).hexdigest()


def vault_generation(conn: Any, user_id: str) -> str:
    """A new vault always has a new key, so its key hash names the generation."""
    key_hash = conn.execute(
        text("SELECT vault_key_hash FROM vault_keys WHERE user_id = :user_id"),
        {"user_id": user_id},
    ).scalar()
    return _generation(user_id, key_hash)


def was_vault_erased(conn: Any, user_id: str, key_hash: str) -> bool:
    """Whether a reset already erased this exact vault key."""
    return bool(
        conn.execute(
            text(
                "SELECT 1 FROM internal_access_events WHERE user_id = :user_id "
                "AND action = :action AND metadata->>'erased_vault' = :generation LIMIT 1"
            ),
            {
                "user_id": user_id,
                "action": _COMPLETED,
                "generation": _generation(user_id, key_hash),
            },
        ).scalar()
    )


def was_vault_replaced(conn: Any, user_id: str, receipt: dict[str, Any]) -> bool:
    """Whether a vault other than the one this reset erased exists now.

    A device that learns late how a reset ended must not lock or clean up after it
    then: the unlock keys it holds can already belong to the new vault.
    """
    has_vault = conn.execute(
        text("SELECT vault_key_hash IS NOT NULL FROM vault_keys WHERE user_id = :user_id"),
        {"user_id": user_id},
    ).scalar()
    return bool(has_vault) and vault_generation(conn, user_id) != receipt.get("erased_vault")


def _add_event(
    conn: Any, *, user_id: str, operation_id: str, action: str, at_ms: int, metadata: dict[str, Any]
) -> None:
    conn.execute(
        text(
            "INSERT INTO internal_access_events "
            "(token_id, user_id, agent_id, scope, action, issued_at, metadata) VALUES "
            "(:operation_id, :user_id, 'self', 'account.reset', :action, :at_ms, "
            "CAST(:metadata AS jsonb))"
        ),
        {
            "operation_id": operation_id,
            "user_id": user_id,
            "action": action,
            "at_ms": at_ms,
            "metadata": json.dumps(metadata),
        },
    )


def _event_metadata(conn: Any, user_id: str, operation_id: str, action: str) -> dict | None:
    value = conn.execute(
        text(
            "SELECT metadata FROM internal_access_events WHERE user_id = :user_id "
            "AND token_id = :operation_id AND action = :action ORDER BY id LIMIT 1"
        ),
        {"user_id": user_id, "operation_id": operation_id, "action": action},
    ).scalar()
    return json.loads(value) if isinstance(value, str) else value


def issue_reset_proof(conn: Any, user_id: str) -> dict[str, Any]:
    """Replace any earlier proof, so only the latest confirmation can be used."""
    conn.execute(
        text("DELETE FROM internal_access_events WHERE user_id = :user_id AND action = :action"),
        {"user_id": user_id, "action": _PREPARED},
    )
    operation_id, now_ms = str(uuid4()), _now_ms()
    expires_at = now_ms + RESET_PROOF_TTL_MS
    _add_event(
        conn,
        user_id=user_id,
        operation_id=operation_id,
        action=_PREPARED,
        at_ms=now_ms,
        metadata={"generation": vault_generation(conn, user_id), "expires_at": expires_at},
    )
    return {"operation_id": operation_id, "expires_at": expires_at, "keeps": list(RESET_KEEPS)}


def normalize_operation_id(value: Any) -> str:
    try:
        return str(UUID(str(value)))
    except ValueError:
        raise AccountResetRefusedError(RESET_CONFIRMATION_REQUIRED) from None


def read_reset_receipt(conn: Any, user_id: str, operation_id: str) -> dict[str, Any] | None:
    return _event_metadata(conn, user_id, operation_id, _COMPLETED)


def public_receipt(receipt: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in receipt.items() if key not in _SERVER_ONLY}


def require_reset_proof(conn: Any, user_id: str, operation_id: str) -> None:
    proof = _event_metadata(conn, user_id, operation_id, _PREPARED)
    if proof is None:
        raise AccountResetRefusedError(RESET_CONFIRMATION_REQUIRED)
    if int(proof["expires_at"]) <= _now_ms():
        raise AccountResetRefusedError(RESET_CONFIRMATION_EXPIRED)
    if proof["generation"] != vault_generation(conn, user_id):
        raise AccountResetRefusedError(RESET_VAULT_CHANGED)


def read_recent_receipts(conn: Any, user_id: str) -> list[tuple[str, int, dict[str, Any]]]:
    """Earlier receipts, read before the reset erases the table that holds them."""
    rows = conn.execute(
        text(
            "SELECT token_id, issued_at, metadata FROM internal_access_events "
            "WHERE user_id = :user_id AND action = :action ORDER BY issued_at DESC LIMIT :kept"
        ),
        {"user_id": user_id, "action": _COMPLETED, "kept": _KEPT_RECEIPTS - 1},
    ).all()
    return [
        (row[0], int(row[1]), json.loads(row[2]) if isinstance(row[2], str) else row[2])
        for row in rows
    ]


def record_reset_receipt(
    conn: Any,
    user_id: str,
    receipt: dict[str, Any],
    *,
    earlier: list[tuple[str, int, dict[str, Any]]],
) -> None:
    for operation_id, at_ms, metadata in earlier:
        _add_event(
            conn,
            user_id=user_id,
            operation_id=operation_id,
            action=_COMPLETED,
            at_ms=at_ms,
            metadata=metadata,
        )
    _add_event(
        conn,
        user_id=user_id,
        operation_id=receipt["operation_id"],
        action=_COMPLETED,
        at_ms=receipt["completed_at"],
        metadata=receipt,
    )


def update_reset_cleanup(
    conn: Any, user_id: str, operation_id: str, cleanup: dict[str, str]
) -> None:
    conn.execute(
        text(
            "UPDATE internal_access_events "
            "SET metadata = jsonb_set(metadata, '{cleanup}', CAST(:cleanup AS jsonb)) "
            "WHERE user_id = :user_id AND token_id = :operation_id AND action = :action"
        ),
        {
            "user_id": user_id,
            "operation_id": operation_id,
            "action": _COMPLETED,
            "cleanup": json.dumps(cleanup),
        },
    )


def was_reset_after(db: Any, user_id: str, seen_at_ms: int) -> bool:
    """Whether the account was reset after a device last read its setup state."""
    return bool(
        db.execute_raw(
            "SELECT 1 FROM internal_access_events WHERE user_id = :user_id "
            "AND action = :action AND issued_at > :seen_at_ms LIMIT 1",
            {"user_id": user_id, "action": _COMPLETED, "seen_at_ms": seen_at_ms},
        ).data
    )
