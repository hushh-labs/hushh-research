"""Cross-replica Connect admission. PostgreSQL time and row locks decide the window."""

from __future__ import annotations

import hashlib
from contextvars import ContextVar
from typing import Any, Literal

deadline: ContextVar[float | None] = ContextVar("connection_deadline", default=None)

# Charge applicable scopes in one committed statement, in a stable order, even on refusal.
# A bounded sweep removes old conversations without a separate cleanup job.
_CHARGE = """
WITH sweep AS (
    DELETE FROM connection_request_budgets WHERE bucket IN (
        SELECT bucket FROM connection_request_budgets
        WHERE window_start < now() - interval '1 day'
          AND bucket <> :owner AND bucket IS DISTINCT FROM CAST(:chat AS text)
        ORDER BY window_start LIMIT 8 FOR UPDATE SKIP LOCKED
    )
)
INSERT INTO connection_request_budgets AS counters (bucket, user_id, window_start, used)
SELECT bucket, :user_id, date_trunc('minute', now()), 1
FROM (VALUES (:owner), (CAST(:chat AS text))) AS scopes(bucket)
WHERE bucket IS NOT NULL ORDER BY bucket
ON CONFLICT (bucket) DO UPDATE SET
    used = CASE WHEN counters.window_start < excluded.window_start THEN 1 ELSE counters.used + 1 END,
    window_start = greatest(counters.window_start, excluded.window_start)
RETURNING used, bucket = :owner AS is_owner
"""


def admit(db: Any, owner: str, chat: str, operation: Literal["read", "write"]) -> None:
    from hushh_mcp.services.connections_service import ConnectionsError

    def key(scope: str, value: str) -> str:
        return hashlib.sha256(f"{operation}\0{scope}\0{owner}\0{value}".encode()).hexdigest()

    try:
        rows = db.execute_raw(
            _CHARGE,
            {
                "user_id": owner,
                "owner": key("owner", ""),
                "chat": key("chat", chat) if chat else None,
            },
        ).data
        if len(rows) != (2 if chat else 1):
            raise ValueError("Missing budget.")
    except Exception:
        raise ConnectionsError(
            "CONNECTION_BUSY", "Try again in a moment.", status_code=503
        ) from None
    per_owner, per_chat = (120, 60) if operation == "read" else (30, 10)
    if any(row["used"] > (per_owner if row["is_owner"] else per_chat) for row in rows):
        raise ConnectionsError(
            "CONNECTION_LIMIT", "Please wait a minute and try again.", status_code=429
        )
