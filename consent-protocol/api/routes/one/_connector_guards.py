# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Fail-closed router dependencies for per-connector runtime kill switches."""

from __future__ import annotations

from fastapi import HTTPException

from hushh_mcp.runtime_settings import one_calendar_enabled, one_mail_enabled


def require_one_mail_enabled() -> None:
    """Reject Mail routes with 404 when ``ONE_MAIL_ENABLED`` is disabled."""
    if not one_mail_enabled():
        raise HTTPException(
            status_code=404,
            detail={
                "code": "MAIL_DISABLED",
                "message": "Mail is currently disabled in this environment.",
            },
        )


def require_one_calendar_enabled() -> None:
    """Reject Calendar routes with 404 when ``ONE_CALENDAR_ENABLED`` is disabled."""
    if not one_calendar_enabled():
        raise HTTPException(
            status_code=404,
            detail={
                "code": "CALENDAR_DISABLED",
                "message": "Calendar is currently disabled in this environment.",
            },
        )
