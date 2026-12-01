"""OIDC-only scheduled follow-up scan and reminder drain."""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool

from api.routes.one.scheduled_mail_drain import _verify_scheduled_mail_drain_oidc_token
from hushh_mcp.services.calendar_email_followup_reminders import drain_due_reminders
from hushh_mcp.services.calendar_email_followup_scan import (
    BACKGROUND_BUDGET_SECONDS,
    BACKGROUND_SECTIONS,
    scan_once,
)
from hushh_mcp.services.calendar_email_followup_store import CalendarEmailFollowupStore
from hushh_mcp.services.owner_placement_guard import hub_content_inline

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/one/calendar/followups", tags=["One Calendar Follow-ups"])
_NO_STORE = {"Cache-Control": "private, no-store"}
_ISSUERS = {"accounts.google.com", "https://accounts.google.com"}
# Up to ten accounts per tick, each time-boxed: three at a time stays well inside
# the scheduler's 300 s attempt deadline.
_ACCOUNT_CONCURRENCY = 3


def _config() -> tuple[str, str]:
    environment = str(os.getenv("ENVIRONMENT") or "").lower()
    if environment == "production":
        return "https://api.hushh.ai", "calendar-email-followups@hushh-pda.iam.gserviceaccount.com"
    if environment in {"uat", "test", "local", "development"}:
        return (
            "https://api.uat.hushh.ai",
            "calendar-email-followups@hushh-pda-uat.iam.gserviceaccount.com",
        )
    raise RuntimeError("follow-up drain environment is unavailable")


def _enabled() -> bool:
    return os.getenv("CALENDAR_EMAIL_FOLLOWUPS", "").lower() in {"1", "true", "yes"} and os.getenv(
        "CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED", ""
    ).lower() in {"1", "true", "yes"}


async def _require_scheduler(request: Request) -> None:
    if not _enabled():
        raise HTTPException(404, detail={"code": "FOLLOWUP_DRAIN_DISABLED"}, headers=_NO_STORE)
    try:
        audience, service_account = _config()
    except RuntimeError:
        raise HTTPException(
            503, detail={"code": "FOLLOWUP_DRAIN_UNAVAILABLE"}, headers=_NO_STORE
        ) from None
    authorization = str(request.headers.get("authorization") or "")
    token = authorization.removeprefix("Bearer ").strip()
    if not authorization.startswith("Bearer ") or not token or len(token) > 8192:
        raise HTTPException(401, detail={"code": "FOLLOWUP_DRAIN_UNAUTHORIZED"}, headers=_NO_STORE)
    try:
        claims: dict[str, Any] = await asyncio.wait_for(
            run_in_threadpool(_verify_scheduled_mail_drain_oidc_token, token, audience),
            timeout=5,
        )
    except TimeoutError:
        raise HTTPException(
            503, detail={"code": "FOLLOWUP_DRAIN_UNAVAILABLE"}, headers=_NO_STORE
        ) from None
    except Exception:
        raise HTTPException(
            401, detail={"code": "FOLLOWUP_DRAIN_UNAUTHORIZED"}, headers=_NO_STORE
        ) from None
    if (
        claims.get("email") != service_account
        or claims.get("email_verified") is not True
        or claims.get("iss") not in _ISSUERS
        or claims.get("aud") != audience
    ):
        raise HTTPException(401, detail={"code": "FOLLOWUP_DRAIN_UNAUTHORIZED"}, headers=_NO_STORE)


@router.post("/drain")
@hub_content_inline("calendar_followup_each_owner")
async def drain_followups(
    response: Response,
    limit: int = Query(default=10, ge=1, le=20),
    _authorized: None = Depends(_require_scheduler),
) -> dict[str, Any]:
    response.headers.update(_NO_STORE)
    store = CalendarEmailFollowupStore()
    accounts = await store.due_accounts(limit=limit)
    scans = {"attempted": 0, "partial": 0}
    gate = asyncio.Semaphore(_ACCOUNT_CONCURRENCY)

    async def scan_account(user_id: str, account_id: str) -> None:
        # Accounts are independent and each scan holds its own lease, so a few can
        # run side by side; one slow mailbox no longer delays everyone else.
        async with gate:
            try:
                result = await scan_once(
                    user_id=user_id,
                    account_id=account_id,
                    store=store,
                    max_sections=BACKGROUND_SECTIONS,
                    budget_seconds=BACKGROUND_BUDGET_SECONDS,
                )
                scans["attempted"] += 1
                scans["partial"] += int(result["state"] == "partial")
            except Exception as exc:
                logger.warning("calendar_followups.scan_deferred error_type=%s", type(exc).__name__)
                scans["partial"] += 1

    await asyncio.gather(*(scan_account(user_id, account_id) for user_id, account_id in accounts))
    reminders = await drain_due_reminders(store=store, limit=limit)
    holds = await _settle_holds(limit)
    sync = await _refresh_sync(limit)
    return {"scans": scans, "reminders": reminders, "holds": holds, "sync": sync}


def _scheduler_calendars() -> tuple[Any, Callable[[str, str], Any]]:
    """The default Calendar service and the per-account lookup both background drains use."""
    from hushh_mcp.services.calendar_account_board_service import account_schedule
    from hushh_mcp.services.calendar_schedule_service import get_calendar_schedule_service

    default = get_calendar_schedule_service()

    def calendar_for(_user_id: str, account_id: str) -> Any:
        if account_id == "default":
            return default.calendar
        return account_schedule(account_id).calendar

    return default, calendar_for


async def _settle_holds(limit: int) -> dict[str, int]:
    """Remove holds past their expiry on the same scheduler tick. Never blocks the drain."""
    try:
        from hushh_mcp.services.calendar_holds import drain_due_holds

        default, calendar_for = _scheduler_calendars()
        settled: dict[str, int] = await drain_due_holds(
            db=default.db, service_for=calendar_for, limit=limit * 5
        )
        return settled
    except Exception as exc:
        logger.warning("calendar_holds.drain_deferred error_type=%s", type(exc).__name__)
        return {"owners": 0, "failed": 1}


async def _refresh_sync(limit: int) -> dict[str, int]:
    """Refresh existing Calendar sync cursors on the same scheduler tick. Never blocks the drain."""
    try:
        from hushh_mcp.services.calendar_sync import drain_due_cursors

        default, calendar_for = _scheduler_calendars()
        refreshed: dict[str, int] = await drain_due_cursors(
            db=default.db, service_for=calendar_for, limit=limit
        )
        return refreshed
    except Exception as exc:
        logger.warning("calendar_sync.drain_deferred error_type=%s", type(exc).__name__)
        return {"cursors": 0, "failed": 1, "forgotten": 0}
