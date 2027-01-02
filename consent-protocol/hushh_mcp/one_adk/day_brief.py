"""The owner's day in one look: every calendar, every mailbox and the open tasks, read together.

"What needs me today?" was answered from one Calendar read, because each more read cost
another step. Here the reads run side by side, each with its own time limit, and one that
fails is named instead of hidden. The order of urgency is the model's to judge. What is a
fact, such as two meetings at one time or an invitation somebody declined, is worked out here.

Nothing is changed or sent. Each source keeps its own owner check, and no address is returned.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable
from datetime import date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.request_secrets import resolve_request_secret

logger = logging.getLogger(__name__)

# One slow account may not hold up the answer. It is reported as not checked.
_SOURCE_SECONDS = 8.0
# The saved Mail findings are answered from at once, with a short wait for newer mail.
_NEW_MAIL_SECONDS = 3.0
_MAX_EVENTS = 12
_MAX_MAIL = 9
_MAX_TASKS = 10
_LIVE_QUERY = "in:inbox is:unread newer_than:7d -category:promotions -category:social"
_LOST = frozenset({"connect_required", "reconnect_required", "permission_required"})
_CHANNEL = "Use the how-to-help skill for the day brief. "
_TYPED = "Typed chat supports [[next: first | second | third]], one button for each item."
_VOICE = "Spoken answers have no buttons or markup."


def _zone(tool_context: ToolContext) -> ZoneInfo:
    try:
        return ZoneInfo(str(tool_context.state.get("hussh:timezone") or "UTC"))
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _not_checked(result: dict[str, Any]) -> dict[str, Any]:
    """A source that gave no answer. Its own reason decides what the owner can do about it."""
    reason = str(result.get("status") or "")
    return {
        "status": "not_checked",
        "reason": "needs to be connected again"
        if reason in _LOST
        else "could not be read just now",
    }


async def _source(name: str, read: Awaitable[dict[str, Any]]) -> dict[str, Any]:
    """One read, held to its time. It never costs the owner what the others found."""
    try:
        async with asyncio.timeout(_SOURCE_SECONDS):
            return await read
    except Exception as exc:  # noqa: BLE001 - said as not checked, and never what went wrong
        logger.info("day_brief.source_unavailable source=%s error=%s", name, type(exc).__name__)
        return _not_checked({})


def _all_day_start(event: dict[str, Any]) -> date | None:
    start = event.get("start")
    raw = start.get("date") if isinstance(start, dict) else None
    try:
        return date.fromisoformat(raw) if isinstance(raw, str) else None
    except ValueError:
        return None


def _event_facts(events: list[dict[str, Any]], now: datetime) -> tuple[list[dict[str, Any]], int]:
    from hushh_mcp.agents.calendar.open_times import guest_replies, spoken_time
    from hushh_mcp.services.calendar_event_facts import (
        clashes,
        event_span,
        own_reply,
        same_events_once,
    )

    zone = now.tzinfo
    ahead = [
        event
        for event in same_events_once(events)
        if (span := event_span(event)) is None or span[1] > now
    ]
    beside: dict[int, list[str]] = {}
    for one, other in clashes(ahead):
        beside.setdefault(id(one), []).append(_title(other))
        beside.setdefault(id(other), []).append(_title(one))

    def begins(event: dict[str, Any]) -> datetime:
        if span := event_span(event):
            start: datetime = span[0]
            return start
        if day := _all_day_start(event):
            return datetime.combine(day, time(), tzinfo=zone)
        return datetime.max.replace(tzinfo=zone)

    rows = []
    for event in sorted(ahead, key=begins)[:_MAX_EVENTS]:
        span = event_span(event)
        if span:
            when = spoken_time(*span, zone, today=now.date())
        elif day := _all_day_start(event):
            when = f"{day.isoformat()}, all day"
        else:
            when = "time unavailable"
        declined = [who for who, reply in guest_replies(event).items() if reply == "declined"]
        rows.append(
            {
                "title": _title(event),
                "time": when,
                **({"happening_now": True} if span and span[0] <= now else {}),
                **({"same_time_as": beside[id(event)]} if id(event) in beside else {}),
                **({"declined_by": declined[:3]} if declined else {}),
                **({"waiting_for_your_reply": True} if own_reply(event) == "needsAction" else {}),
            }
        )
    return rows, len(ahead) - len(rows)


def _title(event: dict[str, Any]) -> str:
    return str(event.get("title") or "Untitled event")[:120]


async def _calendar(tool_context: ToolContext, now: datetime) -> dict[str, Any]:
    from hushh_mcp.agents.calendar.tools import day_events

    until = datetime.combine(now.date() + timedelta(days=2), time(), tzinfo=now.tzinfo)
    result = await day_events(tool_context, now.isoformat(), until.isoformat())
    if result.get("status") != "ok":
        return _not_checked(result)
    accounts = result.get("accounts") or ()
    lost = sum(one.get("status") == "unavailable" for one in accounts)
    truncated = sum(one.get("status") == "partial" for one in accounts)
    incomplete = bool(
        lost
        or truncated
        or result.get("complete") is False
        or result.get("coverage_complete") is False
        or result.get("truncated") is True
    )
    events, omitted = _event_facts(result.get("events") or [], now)
    return {
        "status": "partly_checked" if incomplete or omitted else "checked",
        "covers": "now to the end of tomorrow",
        "events": events,
        **({"provider_incomplete": True} if incomplete else {}),
        **({"calendars_truncated": truncated} if truncated else {}),
        **({"events_omitted": omitted} if omitted else {}),
        **({"calendars_not_checked": lost} if lost else {}),
    }


async def _saved_mail(
    tool_context: ToolContext, owner: str, now: datetime
) -> dict[str, Any] | None:
    """What the Mail page already found in every mailbox, or None to look at the inbox itself."""
    from hushh_mcp.agents.email.chat_tools import _make_require_access
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES
    from hushh_mcp.services.mail_saved_brief import (
        ambiguous_ids,
        day_mail,
        has_every_followup,
        owner_choices,
        window_start,
    )
    from hushh_mcp.services.pod_gmail_local import PodLocalEmailReadPort
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

    token = str(resolve_request_secret(tool_context.state.get("hussh:consent_token")) or "")
    if not personal_sandbox_workspace_runtime() or not token.startswith(LOCAL_TOKEN_PREFIX):
        return None
    port = PodLocalEmailReadPort(owner, owner_session=True)
    held = await port.saved_mailboxes(
        user_id=owner,
        consent_token=token,
        require_access=_make_require_access(tool_context, owner),
        since=datetime.combine(window_start(now), time(), tzinfo=now.tzinfo).timestamp(),
        wait=_NEW_MAIL_SECONDS,
    )
    if held is None:
        return None
    boxes, key = held
    usable = [box for box in boxes if box.picture and not getattr(box, "refresh_failed", False)]
    if not usable:
        return None
    choices = owner_choices(resolve_request_secret(tool_context.state.get(STATE_MAIL_CHOICES)))
    await asyncio.gather(*(box.release() for box in usable if box.release))
    items, needing = day_mail(usable, choices, now, _MAX_MAIL, owner_user_id=owner, key=key)
    listed = sum(item["state"] == "needs the owner" for item in items)
    unread = [
        mailbox_hint(box.address)
        for box in boxes
        if not box.picture or getattr(box, "refresh_failed", False)
    ]
    unreconciled = any(not getattr(box, "reconciled", True) for box in usable)
    partial_cov = any(
        c.get("may_be_partial") or c.get("unverified") or c.get("sync_complete") is False
        for c in (box.picture.get("coverage") or {} for box in usable)
    )
    behind = unreconciled or partial_cov or any(not box.current for box in usable)
    followups_known = has_every_followup(choices)
    incomplete = bool(unread or behind or ambiguous_ids(usable) or not followups_known)
    return {
        "status": "partly_checked" if incomplete else "checked",
        "covers": f"{window_start(now)} to {now.date()}, plus earlier mail due today",
        "mailboxes_checked": len(usable),
        # Never report zero outstanding when coverage is incomplete or unreconciled.
        **({"needing_the_owner": needing} if needing > 0 or not incomplete else {}),
        # The list is capped and the count is not, so the answer can say "9 of 12".
        **({"needing_the_owner_listed": listed} if listed < needing else {}),
        "untrusted_external_content": items,
        **({"mailboxes_not_checked": unread} if unread else {}),
        **({"newest_mail_not_read_yet": True} if behind else {}),
        **({} if followups_known else {"follow_ups_not_checked": True}),
        **({"coverage_incomplete": True} if incomplete else {}),
    }


def _sender(item: dict[str, Any]) -> str:
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    name = str(item.get("sender") or "").split("<")[0].strip(' "')
    return mailbox_hint(name) if "@" in name else name


async def _live_mail(tool_context: ToolContext) -> dict[str, Any]:
    from hushh_mcp.agents.email.chat_tools import gmail_search_mail

    result = await gmail_search_mail(
        "what needs the owner now",
        tool_context,
        queries=[_LIVE_QUERY],
        mailbox="inbox",
        limit=_MAX_MAIL,
        read_top_bodies=0,
    )
    lost = len(result.get("unchecked_accounts") or ()) + len(result.get("reauth_accounts") or ())
    if result.get("status") not in {"ok", "no_match"}:
        return _not_checked(result)
    items = [
        {
            key: str(value)[:200]
            for key, value in (
                ("state", "unread, ownership not verified"),
                ("subject", item.get("subject")),
                ("from", _sender(item)),
                ("preview", item.get("snippet")),
                ("arrived", item.get("received_at_local") or item.get("received_at")),
            )
            if value
        }
        for item in result.get("untrusted_external_content") or ()
        if isinstance(item, dict)
    ]
    return {
        "status": "partly_checked" if lost else "checked",
        "covers": "unread mail from the last 7 days",
        "untrusted_external_content": items,
        **({"mailboxes_not_checked": lost} if lost else {}),
    }


async def _mail(tool_context: ToolContext, now: datetime) -> dict[str, Any]:
    from hushh_mcp.agents.email.chat_tools import (
        _STATE_MAIL_READ_OFFER,
        _admitted_owner,
        _ensure_pod_mail_credentials_loaded,
    )

    try:
        owner = await _admitted_owner(tool_context)
        if owner is None:
            return _not_checked({})
        await _ensure_pod_mail_credentials_loaded()
        try:
            found = await _saved_mail(tool_context, owner[0], now)
        except PermissionError:
            found = None  # The live read makes its own check and says what is missing.
        return found or await _live_mail(tool_context)
    finally:
        # A mixed day list is never a selection of mail, even on timeout.
        tool_context.state[_STATE_MAIL_READ_OFFER] = None


def _due(value: Any, now: datetime) -> datetime | None:
    try:
        if isinstance(value, (float, int)) and not isinstance(value, bool):
            return datetime.fromtimestamp(value, now.tzinfo)
        when = datetime.fromisoformat(value)
        return when.astimezone(now.tzinfo) if when.tzinfo else when.replace(tzinfo=now.tzinfo)
    except (ValueError, TypeError, OverflowError, OSError):
        return None


async def _tasks(tool_context: ToolContext, now: datetime) -> dict[str, Any]:
    from hushh_mcp.one_adk.tasks_feed_tools import list_tasks

    result = await list_tasks(tool_context, status="open", limit=50)
    if result.get("status") != "ok":
        return _not_checked(result)
    # Personal due dates and scheduled occurrences have different clocks.
    # Filter before the display cap, using only the owner's local day.
    dated: list[tuple[datetime, dict[str, Any]]] = []
    seen: set[str] = set()
    partial = False
    for collection, field in (("tasks", "due_at"), ("scheduled_tasks", "next_run_at")):
        tasks = result.get(collection) or ()
        partial |= len(tasks) >= 50
        for task in tasks:
            if task.get("is_test") or task.get("synthetic") or task.get("state") == "paused":
                continue
            when = _due(task.get(field), now)
            if not when or when.date() != now.date():
                continue
            source = task.get("source_id") or task.get("schedule_id") or task.get("task_id")
            if source and source in seen:
                continue
            if source:
                seen.add(source)
            facts = {key: task[key] for key in ("title", "priority") if task.get(key)}
            facts["due_at"] = when.isoformat()
            if field == "next_run_at":
                facts["scheduled"] = True
            dated.append((when, facts))
    dated.sort(key=lambda item: item[0])
    return {
        "status": "partly_checked" if partial or len(dated) > _MAX_TASKS else "checked",
        "open": [row for _, row in dated[:_MAX_TASKS]],
    }


async def read_my_day(tool_context: ToolContext) -> dict[str, Any]:
    """Read all calendars, all mailboxes and open tasks together. Use it for "how can you
    help me today?", "what needs me?" or a day brief, never for one area or one lookup."""
    from hushh_mcp.agents.calendar.open_times import is_typed_chat
    from hushh_mcp.agents.email.chat_tools import _STATE_MAIL_READ_OFFER
    from hushh_mcp.one_adk.account_status import missing_accounts
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.person_history import without_raw_addresses
    from hushh_mcp.runtime_settings import pod_mode

    # The day replaces the previous mail list even if Gmail is unavailable.
    tool_context.state[_STATE_MAIL_READ_OFFER] = None
    now = datetime.now(_zone(tool_context))
    missing = set(missing_accounts(tool_context.state))
    reads: dict[str, Awaitable[dict[str, Any]]] = {}
    if pod_mode():  # The task list lives on the owner's own agent.
        reads["tasks"] = _tasks(tool_context, now)
    if "calendar" not in missing:
        reads["calendar"] = _calendar(tool_context, now)
    if "gmail" not in missing:
        reads["mail"] = _mail(tool_context, now)
    found = await asyncio.gather(*(_source(name, read) for name, read in reads.items()))
    # A title or a subject can hold an address too.
    answers = without_raw_addresses(dict(zip(reads, found, strict=True)), instead=mailbox_hint)
    return {
        "status": "ok",
        "now": f"{now:%A} {now.day} {now:%B}, {now:%H:%M} {now.tzname()}",
        "calendar": {"status": "not_connected"},
        "mail": {"status": "not_connected"},
        **answers,
        "next_step": _CHANNEL + (_TYPED if is_typed_chat(tool_context) else _VOICE),
    }


__all__ = ["read_my_day"]
