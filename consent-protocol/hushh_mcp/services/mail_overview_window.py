"""How far back the shared Mail Overview looks: the window kept for an owner's Google account, else 7 days.

Shared-hub owners only. A private-pod owner's window lives in their pod's sealed ledger; the hub never
holds it and this module is never used for them. Here it lives on the owner's own connection row
(`kai_gmail_connections`, migration 485), so it follows them to any device and goes with the row when
they delete their account.

The rules match the private path:

* A mailbox that has a window keeps it: the one its owner picked while that choice existed, or the 21
  days a mailbox read before there was a choice keeps. Only an explicit history choice changes it.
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
    MailOverviewError,
)

# What is stored: the windows an owner could pick, and the 21 days of a mailbox read before there was a choice.
_STORED = (*BRIEF_WINDOW_CHOICES, BRIEF_WINDOW_DAYS)
_COLUMN = "overview_scan_window_days"

_SET_WINDOW = """
    UPDATE kai_gmail_connections
       SET overview_scan_window_days = :days,
           overview_scan_window_account = :account,
           overview_scan_window_chosen_at = NOW()
     WHERE user_id = :user_id
       AND google_sub = :account
       AND (overview_scan_window_days IS NULL
            OR overview_scan_window_account IS DISTINCT FROM :account)
 RETURNING overview_scan_window_days
"""


_CHANGE_WINDOW = """
    UPDATE kai_gmail_connections
       SET overview_scan_window_days = :days,
           overview_scan_window_account = :account,
           overview_scan_window_chosen_at = NOW()
     WHERE user_id = :user_id
       AND google_sub = :account
       AND status = 'connected' AND revoked = FALSE
 RETURNING overview_scan_window_days
"""


def _stored_window(row: dict[str, Any], account: str) -> int | None:
    days = row.get(_COLUMN)
    if row.get("overview_scan_window_account") == account and type(days) is int and days in _STORED:
        return days
    return None


class WindowStore(Protocol):
    async def change(self, user_id: str, account: str, days: int) -> int:
        """Change the lookback for this verified account only."""

    async def load(
        self, user_id: str, account: str, *, initial_days: int = BRIEF_FIRST_WINDOW_DAYS
    ) -> int:
        """Resolve and initialize the first window before reading Mail."""


class ConnectionRowStore:
    """The window kept on the owner's Gmail connection row."""

    def __init__(self, gmail: Any) -> None:
        self._gmail = gmail

    async def change(self, user_id: str, account: str, days: int) -> int:
        if type(days) is not int or days not in (7, 30, 90):
            raise MailOverviewError("INVALID_MAIL_RANGE", "Choose a valid range.", 422)
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if not row or row.get("google_sub") != account:
            raise MailOverviewError("ACCOUNT_CHANGED", "Your Mail account changed.", 409)
        if _COLUMN not in row:
            raise MailOverviewError(
                "MAIL_RANGE_UNAVAILABLE", "This mailbox cannot save a range yet.", 503
            )
        result = await asyncio.to_thread(
            self._gmail.db.execute_raw,
            _CHANGE_WINDOW,
            {"days": days, "account": account, "user_id": user_id},
        )
        if not result.data:
            raise MailOverviewError("ACCOUNT_CHANGED", "Your Mail account changed.", 409)
        return days

    async def load(
        self, user_id: str, account: str, *, initial_days: int = BRIEF_FIRST_WINDOW_DAYS
    ) -> int:
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if not row or row.get("google_sub") != account:
            raise MailOverviewError("ACCOUNT_CHANGED", "Your Mail account changed.", 409)
        if _COLUMN not in row:
            # An older database cannot look up or save any mailbox window.
            return int(BRIEF_WINDOW_DAYS)
        existing = _stored_window(row, account)
        if existing is not None:
            return existing

        result = await asyncio.to_thread(
            self._gmail.db.execute_raw,
            _SET_WINDOW,
            {"days": initial_days, "account": account, "user_id": user_id},
        )
        if result.data:
            return initial_days

        # A concurrent request can initialize the row first, or the active account can change.
        row = await asyncio.to_thread(self._gmail._fetch_connection_row, user_id=user_id)
        if row and row.get("google_sub") == account:
            existing = _stored_window(row, account)
            if existing is not None:
                return existing
        raise MailOverviewError("ACCOUNT_CHANGED", "Your Mail account changed.", 409)
