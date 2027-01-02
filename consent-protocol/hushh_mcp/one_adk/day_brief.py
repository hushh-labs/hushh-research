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
_MAX_TASKS = 5
# The most the task list gives at once.
_MOST_TASKS = 50
# The day mixes emails with meetings and tasks, so an email's number is past any the owner can say.
_FIRST_EMAIL = 41
_LIVE_QUERY = "in:inbox is:unread newer_than:3d -category:promotions -category:social"
_LOST = frozenset({"connect_required", "reconnect_required", "permission_required"})
_CHANNEL = (
    "Use the how-to-help skill for the day brief. Answer with at most four numbered items from "
    "calendar, mail and tasks together, what blocks the owner or somebody else first. Use no "
    "table, no list for each source and no closing list that repeats an item. Say in one line how "
    "many more there are. Say how far back mail was read. "
)
# A later turn keeps the answer and not this result, so the number has to be in the answer's link.
_EMAIL_LINK = (
    "Link each email you name as [what it is about](#one-mail-read-N), N being its email_number. "
    "To read or answer that email later, pass the N in its link as the ordinal and never search. "
    "Never write N in words: what the owner calls the second one is the second item you listed. "
)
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


def _numbered(items: list[dict[str, Any]], boxes: list[Any]) -> dict[str, Any] | None:
    """Give each email its number, and the list those numbers open."""
    emails = list(dict.fromkeys(item["_email"] for item in items if "_email" in item))
    for item in items:
        if email := item.pop("_email", None):
            item["email_number"] = _FIRST_EMAIL + emails.index(email)
    if not emails:
        return None
    read = [box for box in boxes if box.picture]
    main = next((box for box in read if box.slot == "default"), read[0])
    slots = [slot for slot, _message in emails]
    return {
        "first": _FIRST_EMAIL,
        "message_ids": [message for _slot, message in emails],
        "account": main.subject,
        "mailbox": "inbox",
        **(
            {"ordinal_accounts": slots}
            if any(slot != "default" for slot in slots)
            else {"pod_credential_id": main.connection}
        ),
    }


async def _saved_mail(
    tool_context: ToolContext, owner: str, now: datetime
) -> tuple[dict[str, Any], dict[str, Any] | None] | None:
    """What the Mail page already found in every mailbox and the list its numbers open, or None
    to look at the inbox itself."""
    from hushh_mcp.agents.email.chat_tools import _make_require_access
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES
    from hushh_mcp.services.mail_saved_brief import (
        day_mail,
        has_every_followup,
        owner_choices,
        reads_back_to,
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
        wait=_NEW_MAIL_SECONDS,
    )
    if held is None:
        return None
    boxes, key = held
    usable = [box for box in boxes if box.picture and not box.refresh_failed]
    if not usable:
        return None
    choices = owner_choices(resolve_request_secret(tool_context.state.get(STATE_MAIL_CHOICES)))
    items, needing = day_mail(usable, choices, now, _MAX_MAIL, key=key, owner_user_id=owner)
    unread = [mailbox_hint(box.address) for box in boxes if box not in usable]
    behind = any(
        not box.reconciled
        or not box.current
        or (box.picture.get("coverage") or {}).get("may_be_partial")
        for box in usable
    )
    followups_known = has_every_followup(choices)
    incomplete = bool(unread or behind or not followups_known)
    mine = [item for item in items if item["state"] == "needs the owner"]
    unlisted = max(0, needing - len({item.get("_email", id(item)) for item in mine}))
    offer = _numbered(items, usable)
    start = reads_back_to(usable, now)
    answer = {
        "status": "partly_checked" if incomplete else "checked",
        **({"covers": f"mail since {start.isoformat()}"} if start else {}),
        "mailboxes_checked": len(usable),
        # Never report zero outstanding when coverage is incomplete or unreconciled.
        **({"needing_the_owner": needing - unlisted} if needing > 0 or not incomplete else {}),
        "untrusted_external_content": items,
        **({"more_that_need_the_owner_in_mail": unlisted} if unlisted else {}),
        **({"mailboxes_not_checked": unread} if unread else {}),
        **({"newest_mail_not_read_yet": True} if behind else {}),
        **({} if followups_known else {"follow_ups_not_checked": True}),
        **({"coverage_incomplete": True} if incomplete else {}),
    }
    return answer, offer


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
        "covers": "unread mail from the last three days",
        "untrusted_external_content": items,
        **({"mailboxes_not_checked": lost} if lost else {}),
    }


async def _mail(tool_context: ToolContext, now: datetime) -> dict[str, Any]:
    from hushh_mcp.agents.email.chat_tools import (
        _STATE_MAIL_READ_OFFER,
        _admitted_owner,
        _ensure_pod_mail_credentials_loaded,
    )
    from hushh_mcp.services.email_delegated_read import make_mail_read_offer

    owner = await _admitted_owner(tool_context)
    if owner is None:
        return _not_checked({})
    await _ensure_pod_mail_credentials_loaded()
    try:
        found = await _saved_mail(tool_context, owner[0], now)
    except PermissionError:
        found = None  # The live read below makes its own check and says what is missing.
    answer, offer = found or (await _live_mail(tool_context), None)
    # An older list can no longer be picked from, and these emails open only by their own number.
    tool_context.state[_STATE_MAIL_READ_OFFER] = make_mail_read_offer(
        offer, owner_id=owner[0], conversation_id=owner[1]
    )
    return answer


async def _tasks(tool_context: ToolContext) -> dict[str, Any]:
    from hushh_mcp.one_adk.tasks_feed_tools import list_tasks

    result = await list_tasks(tool_context, status="open", limit=_MOST_TASKS)
    if result.get("status") != "ok":
        return _not_checked(result)
    now = datetime.now(_zone(tool_context))

    def days_off(task: dict[str, Any]) -> float:
        try:
            due = datetime.fromisoformat(str(task.get("due_at")))
        except ValueError:
            return float("inf")
        return abs((due if due.tzinfo else due.replace(tzinfo=now.tzinfo)) - now).total_seconds()

    # The nearest date first, so what is long overdue never pushes out today. The rest is a count,
    # not a wall of rows.
    found = sorted(
        result.get("tasks") or (),
        key=lambda task: (
            days_off(task),
            ("high", "normal", "low").index(task.get("priority") or "normal"),
        ),
    )
    open_tasks = [
        {key: task[key] for key in ("title", "due_at", "priority") if task.get(key)}
        for task in found[:_MAX_TASKS]
    ]
    more: int | str = len(found) - len(open_tasks)
    if len(found) >= _MOST_TASKS:
        more = f"{more} or more"
    return {"status": "checked", "open": open_tasks, **({"more_open_tasks": more} if more else {})}


async def read_my_day(tool_context: ToolContext) -> dict[str, Any]:
    """Read all calendars, all mailboxes and open tasks together. Use it for "how can you
    help me today?", "what needs me?" or a day brief, never for one area or one lookup."""
    from hushh_mcp.agents.calendar.open_times import is_typed_chat
    from hushh_mcp.one_adk.account_status import missing_accounts
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.person_history import without_raw_addresses
    from hushh_mcp.runtime_settings import pod_mode

    now = datetime.now(_zone(tool_context))
    missing = set(missing_accounts(tool_context.state))
    reads: dict[str, Awaitable[dict[str, Any]]] = {}
    if pod_mode():  # The task list lives on the owner's own agent.
        reads["tasks"] = _tasks(tool_context)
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
        "next_step": _CHANNEL + (_EMAIL_LINK + _TYPED if is_typed_chat(tool_context) else _VOICE),
    }


__all__ = ["read_my_day"]
