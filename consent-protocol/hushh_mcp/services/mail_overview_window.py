"""How far back the shared Mail Overview looks: asked once per owner and Google account, then kept.

Shared-hub owners only. A private-pod owner's choice lives in their pod's sealed ledger; the hub never
holds it and this module is never used for them. Here it lives on the owner's own connection row
(`kai_gmail_connections`, migration 485), so it follows them to any device and goes with the row when
they delete their account.

The rules match the private path:

* Only the first choice counts. Once a window stands it is never changed here.
* A mailbox connected before the choice existed was read over 21 days. It keeps that window and is
  never asked (migration 485 records it).
* Another Google account is another mailbox and is asked again.
* Until the owner answers, nothing is read.
* A deployment whose database does not have the columns yet reads the default window and asks no one:
  a missing column never blocks mail.
"""

from __future__ import annotations

import asyncio
from typing import Any, Protocol

from hushh_mcp.services.mail_overview import BRIEF_WINDOW_CHOICES, BRIEF_WINDOW_DAYS

# What is stored: the choices, and the default for a mailbox read before there was a choice.
_STORED = (*BRIEF_WINDOW_CHOICES, BRIEF_WINDOW_DAYS)
_COLUMN = "overview_scan_window_days"

_CHOOSE_SQL = """
    UPDATE kai_gmail_connections
       SET overview_scan_window_days = :days,
           overview_scan_window_account = :account,
           overview_scan_window_chosen_at = NOW()
     WHERE user_id = :user_id
       AND google_sub = :account
       AND (overview_scan_window_days IS NULL
            OR overview_scan_window_account IS DISTINCT FROM :account)
"""


def is_choice(value: Any) -> bool:
    """One of the windows the owner can pick (a whole number, never `true` or a string)."""
    return type(value) is int and value in BRIEF_WINDOW_CHOICES


class WindowStore(Protocol):
    async def load(self, user_id: str, account: str) -> int | None:
        """The window that stands for this mailbox, or None when the owner has not chosen yet."""

    async def choose(self, user_id: str, account: str, days: int) -> int:
        """Record the owner's first choice. Returns the window that stands afterwards."""


class ConnectionRowStore:
    """The window kept on the owner's Gmail connection row."""

    def __init__(self, gmail: Any) -> None:
        self._gmail = gmail

    async def load(self, user_id: str, account: str) -> int | None:
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if not row or _COLUMN not in row:
            # No connection, or a database without the columns yet: read the default, ask no one.
            return BRIEF_WINDOW_DAYS
        days = row.get(_COLUMN)
        if (
            row.get("overview_scan_window_account") == account
            and type(days) is int
            and days in _STORED
        ):
            return days
        return None

    async def choose(self, user_id: str, account: str, days: int) -> int:
        if not is_choice(days):
            raise ValueError("not an offered window")
        await asyncio.to_thread(
            self._gmail.db.execute_raw,
            _CHOOSE_SQL,
            {"user_id": user_id, "account": account, "days": days},
        )
        # Read back: a first choice made on another device a moment earlier is the one that stands.
        return await self.load(user_id, account) or BRIEF_WINDOW_DAYS
