# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One count per person across every server, for work that spends a model or Google quota.

The shared hub runs several instances with two workers each. A count in one worker's memory
lets through that many times the limit, so there PostgreSQL keeps it, in the table Connect
already uses (migration 505). That needs no new store and no new setting.

A private agent is one process that serves one person, so its own count is already the whole
count, and it has no hub database to ask.

On the hub there is no second way to count: if the database can't answer, the request is
refused with ``BudgetUnavailable`` and never let through uncounted.
"""

from __future__ import annotations

import asyncio
import logging

from hushh_mcp.runtime_settings import pod_mode

logger = logging.getLogger(__name__)

# Long enough for a first database connection, short enough that nobody waits on a count.
_SECONDS = 3.0


class BudgetUnavailable(RuntimeError):
    """The request could not be counted, so it must not run."""


def _a_minute(limit: str) -> int:
    """The number in "120/minute", the only window the shared table keeps."""
    amount, _, window = limit.partition("/")
    if window != "minute":
        raise ValueError("A shared budget is counted per minute.")
    return int(amount)


async def within_budget(
    owner: str, scope: str, *, limit: str, chat: str = "", chat_limit: str = ""
) -> bool:
    """Count one request, and say whether the person (and this chat) may still make it."""
    from api.middlewares.rate_limit import consume_shared_rate_limit_budget, limiter

    per_owner = _a_minute(limit)
    chat = chat if chat_limit else ""
    per_chat = _a_minute(chat_limit) if chat else 0
    if not limiter.enabled:
        return True
    if pod_mode():
        # Both are counted before either refuses, as the shared table does.
        allowed = [
            consume_shared_rate_limit_budget(limit_value=limit, scope=scope, key=f"user:{owner}")
        ]
        if chat:
            allowed.append(
                consume_shared_rate_limit_budget(
                    limit_value=chat_limit, scope=f"{scope}:chat", key=f"user:{owner}:{chat}"
                )
            )
        return all(allowed)
    from db.db_client import get_db
    from hushh_mcp.services.connection_budget import charge

    try:
        async with asyncio.timeout(_SECONDS):
            by_owner, in_chat = await asyncio.to_thread(
                lambda: charge(get_db(), owner, chat, scope)
            )
    except Exception as exc:  # noqa: BLE001 - never let through what was not counted
        logger.warning("request_budget.unavailable scope=%s error=%s", scope, type(exc).__name__)
        raise BudgetUnavailable("The request could not be counted.") from None
    allowed_now = by_owner <= per_owner and (in_chat or 0) <= per_chat
    if not allowed_now:
        logger.info("request_budget.refused scope=%s", scope)
    return allowed_now


__all__ = ["BudgetUnavailable", "within_budget"]
