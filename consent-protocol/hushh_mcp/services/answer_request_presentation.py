"""Participant-visible request metadata. No answers, payment authority or PKM values."""

from datetime import UTC, datetime
from typing import Any

from hushh_mcp.services.requester_identity import label_from_identity_row


def answer_request_presentation(
    row: dict[str, Any], viewer: str, *, request_id: str | None = None
) -> dict[str, Any]:
    """Call only after canonical participant authorization and conversation binding."""
    status = row["status"]
    expires = row.get("expires_at")
    if (
        status in {"awaiting_owner_engagement", "pending_resolution", "awaiting_owner"}
        and expires is not None
        and expires <= datetime.now(UTC)
    ):
        status = "expired"

    def name(prefix: str) -> str | None:
        return (
            label_from_identity_row(
                {
                    "user_id": row.get(prefix + "_user_id"),
                    "display_name": row.get(prefix + "_display_name"),
                    "email": row.get(prefix + "_email"),
                },
                allow_email_handle=True,
            )
            or None
        )

    result = {
        "kind": "answer",
        "requestId": str(row.get("request_id") or request_id or ""),
        "role": "owner" if row["owner_user_id"] == viewer else "requester",
        "requestStatus": status,
        "question": row["question"],
        "formatPreference": row.get("format_preference") or "either",
        "ownerDisplayName": name("owner"),
        "requesterDisplayName": name("requester"),
    }
    for field in ("created", "expires", "answered", "cancelled", "declined", "revoked"):
        value = row.get(field + "_at")
        result[field + "At"] = value.isoformat() if value else None
    return result
