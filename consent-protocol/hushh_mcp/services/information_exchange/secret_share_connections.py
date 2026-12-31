# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Who a named Secrets share may go to: an accepted, unblocked connection of the owner."""

from __future__ import annotations

from typing import Any

from .contracts import ExchangeError


async def require_active_connection(
    c: Any,
    owner_user_id: str,
    recipient_user_id: str,
    *,
    error_code: str = "secret_share_connection_required",
) -> None:
    """Raise 403 unless the two people are actively connected and neither blocked the other."""
    row = await c.fetchrow(
        """SELECT id FROM connections
           WHERE status = 'active'
             AND user_a_id = LEAST($1, $2) AND user_b_id = GREATEST($1, $2)
             AND NOT EXISTS (
               SELECT 1 FROM direct_message_blocks b
                WHERE (b.blocker_user_id = $1 AND b.blocked_user_id = $2)
                   OR (b.blocker_user_id = $2 AND b.blocked_user_id = $1)
             )
           LIMIT 1""",
        owner_user_id,
        recipient_user_id,
    )
    if row is None:
        raise ExchangeError(error_code, status=403)
