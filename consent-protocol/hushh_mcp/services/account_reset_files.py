"""Shared files during an account reset: closed with it, erased after it.

Stored objects cannot be rolled back, so the reset never touches them while it can
still refuse. Its transaction closes the library in one conditional statement, and
its receipt names that library. Once that commits, the row and the receipt are the
durable record of what is left: the objects are erased in batches, first right away
and then by the cleanup worker, and the row goes last so Files can start again.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.services.account_reset_proof import (
    RESET_FILES_BUSY,
    AccountResetRefusedError,
)
from hushh_mcp.services.pod_files.contracts import FilesRefused

logger = logging.getLogger(__name__)
_PURGE_BUDGET_SECONDS = 10.0
_WORKER_BUDGET_SECONDS = 20.0
_RETRY_SECONDS = 300


async def settle_uploads(user_id: str) -> None:
    """Let a finished upload clear its marker, so it cannot refuse the reset."""
    from hushh_mcp.services.shared_files import registry
    from hushh_mcp.services.shared_files.reconciliation import reconcile

    try:
        library = await registry.resource(user_id)
        if library is not None:
            await reconcile(library)
    except Exception as exc:  # noqa: BLE001 - the reset itself refuses what is left
        logger.info("account.reset_uploads_unsettled error_type=%s", type(exc).__name__)


def close_library(conn: Any, user_id: str) -> str | None:
    """Close the library in the reset's transaction. Refuses during an upload.

    One statement checks and closes, and the row stays locked until the commit, so
    an upload either finished before it or is refused after it.
    """
    params = {"user_id": user_id}
    library_id = conn.execute(
        text(
            "UPDATE shared_files_storage SET updated_at = NOW(), "
            "state = CASE WHEN state = 'active' THEN 'erasing' ELSE state END "
            "WHERE user_id = :user_id AND (state <> 'active' OR writes = '{}'::jsonb) "
            "RETURNING library_id"
        ),
        params,
    ).scalar()
    if library_id is not None:
        return str(library_id)
    if conn.execute(
        text("SELECT 1 FROM shared_files_storage WHERE user_id = :user_id"), params
    ).scalar():
        raise AccountResetRefusedError(RESET_FILES_BUSY)
    return None


def _forget_library(user_id: str, library_id: str) -> bool:
    """Drop the row once its objects are proven erased. True when it is gone."""
    params = {"user_id": user_id, "library_id": library_id}
    with get_db_connection() as conn:
        conn.execute(
            text(
                "DELETE FROM shared_files_storage WHERE user_id = :user_id "
                "AND library_id = CAST(:library_id AS uuid) AND state = 'erased' "
                "AND writes = '{}'::jsonb AND receipt->>'complete' = 'true'"
            ),
            params,
        )
        return not is_pending(conn, user_id, library_id)


def is_pending(conn: Any, user_id: str, library_id: str) -> bool:
    return bool(
        conn.execute(
            text(
                "SELECT 1 FROM shared_files_storage WHERE user_id = :user_id "
                "AND library_id = CAST(:library_id AS uuid)"
            ),
            {"user_id": user_id, "library_id": library_id},
        ).scalar()
    )


async def purge_library(
    user_id: str, library_id: str | None, *, budget_seconds: float = _PURGE_BUDGET_SECONDS
) -> bool:
    """Erase one closed library, batch by batch. False leaves the rest to the worker."""
    from hushh_mcp.services.shared_files import erasure

    if library_id is None:
        return True
    deadline = time.monotonic() + budget_seconds
    while True:
        try:
            # Bound to this library: a new one under the same owner is never touched.
            await erasure.erase(user_id, library_id=library_id)
            return await asyncio.to_thread(_forget_library, user_id, library_id)
        except FilesRefused as exc:
            if exc.code == "FILES_ERASURE_IN_PROGRESS" and time.monotonic() < deadline:
                continue
            logger.warning("account.reset_files_pending code=%s", exc.code)
        except Exception as exc:  # noqa: BLE001 - the durable record is still there
            logger.warning("account.reset_files_pending error_type=%s", type(exc).__name__)
        return False


def _due_libraries(limit: int) -> list[tuple[str, str]]:
    """Libraries a reset closed. A deletion erases its own and needs no worker."""
    with get_db_connection() as conn:
        if not conn.execute(text("SELECT to_regclass('public.shared_files_storage')")).scalar():
            return []
        rows = conn.execute(
            text(
                "SELECT s.user_id, s.library_id FROM shared_files_storage s "
                "WHERE s.state <> 'active' AND s.updated_at < NOW() - make_interval(secs => :retry) "
                "AND EXISTS (SELECT 1 FROM internal_access_events e WHERE e.user_id = s.user_id "
                "AND e.action = 'ACCOUNT_RESET_COMPLETED' "
                "AND e.metadata->>'files_library' = s.library_id::text) "
                "ORDER BY s.updated_at LIMIT :limit"
            ),
            {"retry": _RETRY_SECONDS, "limit": limit},
        ).all()
        return [(str(row[0]), str(row[1])) for row in rows]


async def drain_library_purges(*, limit: int = 5) -> None:
    for user_id, library_id in await asyncio.to_thread(_due_libraries, limit):
        await purge_library(user_id, library_id, budget_seconds=_WORKER_BUDGET_SECONDS)
