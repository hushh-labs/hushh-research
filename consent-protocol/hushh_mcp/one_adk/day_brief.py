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
from datetime import datetime, time, timedelta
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
_LIVE_QUERY = "in:inbox is:unread newer_than:3d -category:promotions -category:social"
_LOST = frozenset({"connect_required", "reconnect_required", "permission_required"})
_ANSWER_NEXT = (
    "Open with one sentence on what matters most now. Then a numbered list of the three or four "
    "most urgent things from calendar, mail, tasks, SAVED GOALS AND TASKS and what this chat left "
    "open: a clash or the nearest deadline first. For each, one or two short sentences: what it is "
    "with its time, person or deadline, why it matters, and the one thing you can do about it now. "
    "Never add an item to fill the list, and never call something urgent that nothing here says is. "
    "Use no note box, table or feature list. Say in one sentence which of calendar, mail or tasks "
    "is marked not checked here, and mention nothing else as unchecked."
)
# Voice has no buttons, so only typed chat is asked for them, and as the last thing to do.
_BUTTONS_NEXT = (
    " Always finish with the next steps line, [[next: first | second | third]]: one button for "
    "each item, in the same order, doing exactly what that item offers. Offer 'Show everything "
    "you can do' only when nothing here needs them."
)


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


def _event_facts(events: list[dict[str, Any]], now: datetime) -> list[dict[str, Any]]:
    from hushh_mcp.agents.calendar.open_times import guest_replies, spoken_time
    from hushh_mcp.services.calendar_event_facts import (
        clashes,
        event_span,
        own_reply,
        same_events_once,
        takes_time,
    )

    zone = now.tzinfo
    ahead = [
        event
        for event in same_events_once(events)
        if takes_time(event) and ((span := event_span(event)) is None or span[1] > now)
    ]
    beside: dict[int, list[str]] = {}
    for one, other in clashes(ahead):
        beside.setdefault(id(one), []).append(_title(other))
        beside.setdefault(id(other), []).append(_title(one))
    rows = []
    for event in sorted(ahead, key=lambda one: event_span(one) or (now, now))[:_MAX_EVENTS]:
        span = event_span(event)
        declined = [who for who, reply in guest_replies(event).items() if reply == "declined"]
        rows.append(
            {
                "title": _title(event),
                "time": spoken_time(*span, zone, today=now.date()) if span else "all day",
                **({"happening_now": True} if span and span[0] <= now else {}),
                **({"same_time_as": beside[id(event)]} if id(event) in beside else {}),
                **({"declined_by": declined[:3]} if declined else {}),
                **({"waiting_for_your_reply": True} if own_reply(event) == "needsAction" else {}),
            }
        )
    return rows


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
    return {
        "status": "partly_checked" if lost else "checked",
        "covers": "now to the end of tomorrow",
        "events": _event_facts(result.get("events") or [], now),
        **({"calendars_not_checked": lost} if lost else {}),
    }


async def _saved_mail(
    tool_context: ToolContext, owner: str, now: datetime
) -> dict[str, Any] | None:
    """What the Mail page already found in every mailbox, or None to look at the inbox itself."""
    from hushh_mcp.agents.email.chat_tools import _make_require_access
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES
    from hushh_mcp.services.mail_saved_brief import day_mail, owner_choices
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
    boxes, _key = held
    choices = owner_choices(resolve_request_secret(tool_context.state.get(STATE_MAIL_CHOICES)))
    items, needing = day_mail(boxes, choices, now, _MAX_MAIL)
    unread = [mailbox_hint(box.address) for box in boxes if not box.picture]
    behind = any(box.picture and not box.current for box in boxes)
    return {
        "status": "partly_checked" if unread else "checked",
        "mailboxes_checked": len(boxes) - len(unread),
        "needing_the_owner": needing,
        "untrusted_external_content": items,
        **({"mailboxes_not_checked": unread} if unread else {}),
        **({"newest_mail_not_read_yet": True} if behind else {}),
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

    owner = await _admitted_owner(tool_context)
    if owner is None:
        return _not_checked({})
    await _ensure_pod_mail_credentials_loaded()
    try:
        found = await _saved_mail(tool_context, owner[0], now)
    except PermissionError:
        found = None  # The live read below makes its own check and says what is missing.
    answer = found or await _live_mail(tool_context)
    # The list the owner sees mixes mail with meetings, so "the second one" is not mail two.
    tool_context.state[_STATE_MAIL_READ_OFFER] = None
    return answer


async def _tasks(tool_context: ToolContext) -> dict[str, Any]:
    from hushh_mcp.one_adk.tasks_feed_tools import list_tasks

    result = await list_tasks(tool_context, status="open", limit=_MAX_TASKS)
    if result.get("status") != "ok":
        return _not_checked(result)
    open_tasks = [
        {key: task[key] for key in ("title", "due_at", "priority") if task.get(key)}
        for task in result.get("tasks") or ()
    ]
    return {"status": "checked", "open": open_tasks}


async def read_my_day(tool_context: ToolContext) -> dict[str, Any]:
    """Read all calendars, all mailboxes and open tasks together. Use it alone for "how can you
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
        "next_step": _ANSWER_NEXT + (_BUTTONS_NEXT if is_typed_chat(tool_context) else ""),
    }


__all__ = ["read_my_day"]
