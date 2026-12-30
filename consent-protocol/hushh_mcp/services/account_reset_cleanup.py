"""Cleanup outside the database after a committed reset, reported and retried.

The private agent's stored objects live in the shared bucket. Their address is
written to ``personal_agent_deletion_tombstones`` inside the reset, so a failed purge
is retried by the cleanup worker until it succeeds. The marker names only the
retired address and the reset that retired it, never the person, and keeps that
address from being used again.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.services import account_reset_files

logger = logging.getLogger(__name__)
_PURGE_PENDING = "storage_purge_pending"
_PURGED = "storage_purged"
_RETRY_SECONDS = 300
_BANK_RELEASE_TIMEOUT_SECONDS = 10.0
MAX_BANK_CONNECTIONS = 50


def queue_agent_storage_purge(conn: Any, hushh_ids: list[str], operation_id: str) -> None:
    """Remember each retired address in the transaction that retires it."""
    for hushh_id in hushh_ids:
        conn.execute(
            text(
                "INSERT INTO personal_agent_deletion_tombstones (hushh_id, status, metadata) "
                "VALUES (:hushh_id, :status, jsonb_build_object('reset', CAST(:reset AS text)))"
            ),
            {"hushh_id": hushh_id, "status": _PURGE_PENDING, "reset": operation_id},
        )


def current_cleanup(conn: Any, user_id: str, receipt: dict[str, Any]) -> dict[str, str]:
    """What is still left now. The receipt itself keeps what was true when it was given.

    Banks and connected apps are tried once, because their credentials are erased.
    Private agent storage and files are retried, so those two are read live.
    """
    status = dict(receipt.get("cleanup") or {})
    agent_pending = (
        conn.execute(
            text("SELECT to_regclass('public.personal_agent_deletion_tombstones')")
        ).scalar()
        and conn.execute(
            text(
                "SELECT 1 FROM personal_agent_deletion_tombstones "
                "WHERE status = :status AND metadata->>'reset' = :reset LIMIT 1"
            ),
            {"status": _PURGE_PENDING, "reset": receipt["operation_id"]},
        ).scalar()
    )
    library_id = receipt.get("files_library")
    files_pending = library_id and account_reset_files.is_pending(conn, user_id, library_id)
    status["private_agent"] = "pending" if agent_pending else "complete"
    status["files"] = "pending" if files_pending else "complete"
    return status


def _due_purges(limit: int) -> list[str]:
    # The oldest attempt goes first, so one address that keeps failing cannot
    # hold back the others.
    with get_db_connection() as conn:
        if not conn.execute(
            text("SELECT to_regclass('public.personal_agent_deletion_tombstones')")
        ).scalar():
            return []
        return [
            str(value)
            for value in conn.execute(
                text(
                    "SELECT hushh_id FROM personal_agent_deletion_tombstones "
                    "WHERE status = :status AND COALESCE((metadata->>'attempted_at')::float8, 0) "
                    "< EXTRACT(EPOCH FROM NOW()) - :retry "
                    "ORDER BY COALESCE((metadata->>'attempted_at')::float8, 0), id LIMIT :limit"
                ),
                {"status": _PURGE_PENDING, "retry": _RETRY_SECONDS, "limit": limit},
            ).scalars()
        ]


def _settle_purge(hushh_id: str, *, purged: bool) -> None:
    with get_db_connection() as conn:
        conn.execute(
            text(
                "UPDATE personal_agent_deletion_tombstones SET status = :next, metadata = "
                "COALESCE(metadata, '{}'::jsonb) "
                "|| jsonb_build_object('attempted_at', EXTRACT(EPOCH FROM NOW())) "
                "WHERE hushh_id = :hushh_id AND status = :pending"
            ),
            {
                "hushh_id": hushh_id,
                "next": _PURGED if purged else _PURGE_PENDING,
                "pending": _PURGE_PENDING,
            },
        )


async def purge_agent_storage(hushh_ids: list[str]) -> bool:
    """Purge each retired address. True only when every one is proven empty."""
    from hushh_mcp.services import account_personal_agent_erasure as agent_erasure

    complete = True
    for hushh_id in hushh_ids:
        try:
            await agent_erasure.purge_pooled_ace_storage_prefixes([hushh_id])
            purged = True
        except Exception as exc:  # noqa: BLE001 - recorded as pending and retried
            logger.warning("account.reset_purge_pending error_type=%s", type(exc).__name__)
            purged = complete = False
        try:
            await asyncio.to_thread(_settle_purge, hushh_id, purged=purged)
        except Exception as exc:  # noqa: BLE001 - the pending marker is still there
            logger.warning("account.reset_purge_unrecorded error_type=%s", type(exc).__name__)
            complete = False
    return complete


async def drain_agent_storage_purges(*, limit: int = 20) -> None:
    due = await asyncio.to_thread(_due_purges, limit)
    if due:
        await purge_agent_storage(due)


async def release_bank_connections(access_tokens: list[str], *, complete: bool) -> str:
    """Disconnect banks after commit. Only the erased vault held these tokens.

    ``complete`` says the device read the whole list. Without that, an empty list
    proves nothing, so the outcome stays unconfirmed.
    """
    if not await _remove_banks(access_tokens):
        return "failed"
    return "complete" if complete else "unconfirmed"


async def _remove_banks(access_tokens: list[str]) -> bool:
    if not access_tokens:
        return True
    from hushh_mcp.integrations.plaid import PlaidApiError, PlaidHttpClient, PlaidRuntimeConfig
    from hushh_mcp.integrations.plaid.vault_snapshot import is_already_removed_error

    try:
        config = PlaidRuntimeConfig.from_env()
        client = PlaidHttpClient(config)
    except Exception as exc:  # noqa: BLE001 - reported to the person as incomplete
        logger.warning("account.reset_bank_release_failed error_type=%s", type(exc).__name__)
        return False

    async def release(access_token: str) -> bool:
        try:
            await client.post("/item/remove", {"access_token": access_token})
            return True
        except Exception as exc:  # noqa: BLE001 - provider text may carry the token
            return isinstance(exc, PlaidApiError) and is_already_removed_error(
                exc, access_token=access_token, plaid_environment=config.environment
            )

    try:
        released = await asyncio.wait_for(
            asyncio.gather(*(release(token) for token in access_tokens)),
            timeout=_BANK_RELEASE_TIMEOUT_SECONDS,
        )
    except TimeoutError:
        released = [False]
    if not all(released):
        logger.warning("account.reset_bank_release_failed count=%s", released.count(False))
    return all(released)


def provider_release_complete(released: dict[str, Any]) -> bool:
    if released.get("status") not in {"attempted", "no_provider_grants"}:
        return False
    return '"failed"' not in json.dumps(released, default=str)
