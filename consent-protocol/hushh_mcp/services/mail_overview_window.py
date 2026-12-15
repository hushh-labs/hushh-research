"""How far back the shared Mail Overview looks: the window kept for an owner's Google account, else 7 days.

Shared-hub owners only. A private-pod owner's window lives in their pod's sealed ledger; the hub never
holds it and this module is never used for them. Here it lives on the owner's own connection row
(`kai_gmail_connections`, migration 485), so it follows them to any device and goes with the row when
they delete their account.

The rules match the private path:

* A mailbox that has a window keeps it: the one its owner picked while that choice existed, or the 21
  days a mailbox read before there was a choice keeps. Nothing here ever changes it.
* A mailbox with none (a new connection, or another Google account) is read over 7 days, and nobody is
  asked.
* A deployment whose database does not have the columns yet reads the long-standing brief window: a
  missing column never blocks mail.
"""

from __future__ import annotations

import asyncio
from typing import Any, Protocol

from hushh_mcp.services.mail_overview import (
    BRIEF_FIRST_WINDOW_DAYS,
    BRIEF_WINDOW_CHOICES,
    BRIEF_WINDOW_DAYS,
)

# What is stored: the windows an owner could pick, and the 21 days of a mailbox read before there was a choice.
_STORED = (*BRIEF_WINDOW_CHOICES, BRIEF_WINDOW_DAYS)
_COLUMN = "overview_scan_window_days"


class WindowStore(Protocol):
    async def load(self, user_id: str, account: str) -> int:
        """The window that stands for this mailbox: the one stored for it, else the first window."""


class ConnectionRowStore:
    """The window kept on the owner's Gmail connection row."""

    def __init__(self, gmail: Any) -> None:
        self._gmail = gmail

    async def load(self, user_id: str, account: str) -> int:
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if not row or _COLUMN not in row:
            # No connection, or a database without the columns yet: read the long-standing window.
            return BRIEF_WINDOW_DAYS
        days = row.get(_COLUMN)
        if (
            row.get("overview_scan_window_account") == account
            and type(days) is int
            and days in _STORED
        ):
            return days
        return BRIEF_FIRST_WINDOW_DAYS
