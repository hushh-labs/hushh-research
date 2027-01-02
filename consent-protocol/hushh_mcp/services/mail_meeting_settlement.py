"""A request to meet is over once the meeting is on the owner's calendar.

Mail closes a request when a later email answers it. A meeting is usually answered by the
calendar instead, so a meeting that had already happened kept showing as "reschedule".

This looks for a meeting with the person who asked, held or booked since they asked. A meeting
with the same person is not enough: it must be about what they asked, or be a one-to-one that fits
the time they asked for. It reads Calendar only while a meeting request is open, once per person,
and remembers the answer for a few minutes. When it cannot be sure, or Calendar cannot be read,
the request stays.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import OrderedDict
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing
from datetime import date, datetime, timedelta, timezone
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

from hushh_mcp.services import mail_card_copy
from hushh_mcp.services.calendar_email_followup_relevance import title_tokens
from hushh_mcp.services.mail_priority import tier_of

logger = logging.getLogger(__name__)

CACHE_SECONDS = 300
_CACHE_LIMIT = 64
_MAX_PEOPLE = 5
_MAX_PAGES = 3
# Words every meeting request shares. They never show what the meeting is about.
_GENERIC = title_tokens(
    "meeting meet meetup call sync chat catch up schedule scheduled reschedule rescheduling invite "
    "invitation discuss discussion time slot today tomorrow week next month day morning afternoon "
    "evening monday tuesday wednesday thursday friday saturday sunday quick session follow followup "
    "book set move new another request asks ask confirm availability available"
)
_AHEAD = timedelta(days=90)
# How long a screen waits for Calendar. A slower read finishes on its own and serves the next one.
WAIT_SECONDS = 3.0

Lookup = Callable[[str, datetime], Awaitable[list[dict[str, Any]]]]


class Ask(NamedTuple):
    obligation_id: str
    sender: str
    person: str
    title: str
    asked_at: datetime
    day: date | None = None
    slot: tuple[datetime, datetime] | None = None
    unverified_interval: bool = False


def meeting_day(item: dict[str, Any]) -> date | None:
    """Only a meeting date, never the deadline for a reply."""
    due = item.get("due") or {}
    value = item.get("meeting_day") or (due.get("date") if due.get("role") == "event" else None)
    try:
        return date.fromisoformat(str(value)[:10]) if value else None
    except ValueError:
        return None


def _moment(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        when = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else None


def proposed_slot(item: dict[str, Any]) -> tuple[datetime, datetime] | None:
    proposal = item.get("meeting_proposal") or {}
    try:
        zone = ZoneInfo(proposal["time_zone"])
        day = proposal["date"]
        start = datetime.fromisoformat(f"{day}T{proposal['start']}").replace(tzinfo=zone)
        end = datetime.fromisoformat(f"{day}T{proposal['end']}").replace(tzinfo=zone)
        return (start, end) if start < end else None
    except (KeyError, ValueError, TypeError):
        return None


def open_asks(frame: dict[str, Any]) -> list[Ask]:
    """Every open request to meet in a brief, with who asked and when."""
    asks: list[Ask] = []
    for card in frame.get("attention") or []:
        for item in card.get("obligations") or []:
            if item.get("status") != "open" or item.get("request_type") != "meeting_request":
                continue
            source = next(iter(item.get("evidence") or []), None)
            if not isinstance(source, dict):
                continue
            sender = str(source.get("sender_address") or "").strip().lower()
            asked_at = _moment(source.get("at"))
            if sender and asked_at:
                asks.append(
                    Ask(
                        str(item.get("id")),
                        sender,
                        str(source.get("from") or ""),
                        str(item.get("title") or ""),
                        asked_at,
                        meeting_day(item),
                        proposed_slot(item),
                        bool(item.get("unverified_interval")),
                    )
                )
    return asks


def answers(ask: Ask, event: dict[str, Any], now: datetime) -> bool:
    """Whether this calendar event is the meeting that was asked for."""
    if event.get("status") == "cancelled" or event.get("self_response_status") == "declined":
        return False
    # A standing series is not the answer to a one-off request.
    if event.get("is_recurring") or event.get("recurring_event_id"):
        return False
    start = _moment((event.get("start") or {}).get("dateTime"))
    end = _moment((event.get("end") or {}).get("dateTime"))
    if not start or not end or start <= ask.asked_at:
        return False
    people = [row for row in event.get("attendees") or [] if not row.get("resource")]
    them = [row for row in people if str(row.get("email") or "").lower() == ask.sender]
    organised = str((event.get("organizer") or {}).get("email") or "").lower() == ask.sender
    if not organised and not any(row.get("response_status") != "declined" for row in them):
        return False
    held = end <= now
    created, updated = _moment(event.get("created")), _moment(event.get("updated"))
    booked_since = bool(created and created >= ask.asked_at)
    # An older booking counts only once it has happened at a time it was given after they asked.
    # Still ahead, it is the meeting they want moved; passed and untouched, it was missed.
    if not booked_since and not (held and updated and updated >= ask.asked_at):
        return False
    # A verified interval outranks a title. Two sessions with the same
    # people and title at different times cannot settle each other.
    if ask.slot:
        return (start, end) == ask.slot
    if ask.unverified_interval or (ask.day and start.date() != ask.day):
        return False
    names = title_tokens(ask.person) | title_tokens(ask.sender.split("@")[0])
    topic = title_tokens(ask.title) - names - _GENERIC
    # About what they asked: every word of a one-word topic, otherwise at least two.
    needed = min(2, len(topic))
    # One shared word in a group invite's long description shows too little.
    fields = ("title",) if needed == 1 and len(people) > 2 else ("title", "description")
    if needed and any(
        len(topic & title_tokens(str(event.get(field) or "")[:2000])) >= needed for field in fields
    ):
        return True
    # Otherwise only a one-to-one, on the day they named or answering a request with no topic.
    if len(people) != 2 or not them:
        return False
    if ask.day:
        return start.date() == ask.day
    return not topic and booked_since


def _without(card: dict[str, Any], met: set[str]) -> dict[str, Any] | None:
    """The card without the requests already met. None when nothing open is left on it."""
    obligations = card.get("obligations") or []
    kept = [item for item in obligations if item.get("id") not in met]
    if len(kept) == len(obligations):
        return card
    waiting = [item for item in kept if item.get("status") == "open"]
    if not waiting:
        return None
    lead = waiting[0]
    # The card's title, summary and weight were written for every request it had, so they are
    # written again from the ones still open.
    led = {key: value for key, value in card.items() if key != "summary"}
    led.update(
        {
            key: lead[key]
            for key in ("kind", "title", "reason", "summary", "due", "term", "evidence")
            if key in lead
        }
    )
    ranked = [item for item in waiting if item.get("priority")]
    if ranked:
        led["priority"] = min(ranked, key=tier_of)["priority"]
    if obligations[0].get("id") != lead.get("id"):
        source: dict[str, Any] = next(iter(lead.get("evidence") or []), {})
        action = card.get("action") if isinstance(card.get("action"), dict) else {}
        led["action"] = {
            "kind": "draft_reply" if lead.get("kind") == "reply" else "draft_followup",
            "source_id": source.get("source_id") or action.get("source_id"),
            "draft": None,
        }
    led["obligations"] = kept
    finished: dict[str, Any] = mail_card_copy.finish_card(led)
    return finished


async def settle(frame: dict[str, Any], lookup: Lookup, *, now: float) -> dict[str, Any]:
    """The same brief without the requests to meet that the calendar has already answered."""
    asks = open_asks(frame)
    if not asks:
        return frame
    by_sender: dict[str, list[Ask]] = {}
    for ask in asks:
        by_sender.setdefault(ask.sender, []).append(ask)
    moment = datetime.fromtimestamp(now, timezone.utc)

    async def met_for(sender: str, theirs: list[Ask]) -> set[str]:
        try:
            events = await lookup(sender, min(ask.asked_at for ask in theirs))
        except Exception as exc:  # Calendar being unreachable never hides or fails a brief.
            logger.info("mail_meeting_settlement unread error=%s", type(exc).__name__)
            return set()
        return {ask.obligation_id for ask in theirs if any(answers(ask, e, moment) for e in events)}

    found = await asyncio.gather(
        *(met_for(sender, theirs) for sender, theirs in list(by_sender.items())[:_MAX_PEOPLE])
    )
    met = set().union(*found)
    if not met:
        return frame
    cards = (_without(card, met) for card in frame.get("attention") or [])
    return {**frame, "attention": [card for card in cards if card is not None]}


async def settle_frames(
    frames: AsyncGenerator[dict[str, Any], None], lookup: Lookup
) -> AsyncGenerator[dict[str, Any], None]:
    """``settle`` on every frame of a streamed brief, closing the stream with this one."""
    async with aclosing(frames) as source:
        async for frame in source:
            yield await settle(frame, lookup, now=time.time())


# --- the owner's own Calendar, on the private agent -------------------------------------------

_seen: OrderedDict[tuple, tuple[float, asyncio.Task]] = OrderedDict()
# How often meetings were dropped: a read still waited on then may hold a cancelled one.
_dropped = 0


def forget(owner: str | None = None) -> None:
    """Drop meetings read for Mail: on a Calendar write, a key clear or an erase."""
    global _dropped
    _dropped += 1
    for key in [key for key in _seen if owner is None or key[0] == owner]:
        del _seen[key]


def _consume(task: asyncio.Task) -> None:
    if not task.cancelled():
        task.exception()  # Retrieved: the screen may have stopped waiting.


async def _grants(owner: str, mailbox: str) -> tuple[tuple[str, ...], ...]:
    """The live Calendar grants to read, each led by its account id. Empty when none."""
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    root = pod_calendar_service()
    if root is None:
        return ()
    status = await root.connections.calendar_accounts_status(user_id=owner)
    connected = [row for row in status.get("accounts") or [] if row.get("connected")]
    if not connected:
        return ()
    # A request in a named mailbox cannot be closed by another account's events.
    # Older callers with no mailbox can still explicitly use their default.
    same = [
        row
        for row in connected
        if (
            str(row.get("google_email") or "").strip().lower() == mailbox
            if mailbox
            else row.get("account_id") == "default"
        )
    ]
    grants: list[tuple[str, ...]] = []
    for account_id in [row["account_id"] for row in same]:
        connection = root.connections.for_calendar_account(account_id)
        binding = await connection.read_grant_binding(user_id=owner, service="calendar")
        if not binding:
            raise PermissionError("calendar_unavailable")
        grants.append((account_id, *binding))
    return tuple(grants)


async def _in_force(owner: str, grants: tuple[tuple[str, ...], ...]) -> bool:
    """Whether each grant is still the one in force, so a reconnect since then shows."""
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    root = pod_calendar_service()
    if root is None:
        return False
    for account_id, *binding in grants:
        connection = root.connections.for_calendar_account(account_id)
        held = await connection.read_grant_binding(user_id=owner, service="calendar")
        if held != tuple(binding):
            return False
    return True


async def _read(
    owner: str, grants: tuple[tuple[str, ...], ...], sender: str, since: datetime
) -> list[dict[str, Any]]:
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    events: list[dict[str, Any]] = []
    for account_id, *binding in grants:
        service = pod_calendar_service(account_id)
        cursor = None
        for _ in range(_MAX_PAGES):
            page = await service.list_events(
                user_id=owner,
                start_at=since.isoformat(),
                end_at=(datetime.now(timezone.utc) + _AHEAD).isoformat(),
                max_results=250,
                query=sender,
                page_token=cursor,
                # Every page from the grant this read is named by, or the read fails.
                expected_binding=tuple(binding),
            )
            events.extend(page.get("events") or [])
            cursor = page.get("next_page_token")
            if not cursor:
                if page.get("truncated") or page.get("complete") is False:
                    raise PermissionError("calendar_incomplete")
                break
        if cursor:
            raise PermissionError("calendar_incomplete")
    return events


def calendar_lookup(owner: str, mailbox: str | None, *, fresh: bool = False) -> Lookup:
    """Reads for one brief, shared for a few minutes so reopening Mail lists no meetings again."""
    address = str(mailbox or "").strip().lower()
    asked: list[asyncio.Task] = []

    async def lookup(sender: str, since: datetime) -> list[dict[str, Any]]:
        # Named by the grant asked for, so a reconnect or disconnect never reuses a read.
        # Asked once for the whole brief, and again only after a grant has changed.
        if fresh and not address:
            raise PermissionError("calendar_unavailable")
        if not asked:
            asked.append(asyncio.get_running_loop().create_task(_grants(owner, address)))
            asked[0].add_done_callback(_consume)
        asking = asked[0]
        try:
            grants = await asyncio.wait_for(asyncio.shield(asking), WAIT_SECONDS)
            if not grants:
                return []  # No calendar for this mailbox, so nothing on one can answer the request.
            # From the start of that day, so every request made on it is covered by one read.
            day = since.astimezone(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
            key = (owner, sender, day, grants)
            now = time.monotonic()
            for old in [old for old, (at, _) in _seen.items() if now - at > CACHE_SECONDS]:
                del _seen[old]
            loop = asyncio.get_running_loop()
            # An answer in Chat may retire an obligation. Use a current
            # Calendar read, not an earlier Mail screen's cached event.
            kept = None if fresh else _seen.get(key)
            if (
                kept is None
                or kept[1].get_loop() is not loop
                or (kept[1].done() and (kept[1].cancelled() or kept[1].exception()))
            ):
                task = loop.create_task(_read(owner, grants, sender, day))
                task.add_done_callback(_consume)
                kept = _seen[key] = (now, task)
                while len(_seen) > _CACHE_LIMIT:
                    _seen.popitem(last=False)
            dropped = _dropped
            # The read is not cancelled when this screen stops waiting: the next one finds it done.
            events = await asyncio.wait_for(asyncio.shield(kept[1]), WAIT_SECONDS)
            current = await asyncio.wait_for(_in_force(owner, grants), WAIT_SECONDS)
        except asyncio.TimeoutError:
            raise  # Still running: the next frame finds it done.
        except Exception:
            # A refused or failed read: ask which grants are in force again on the next frame.
            if asked and asked[0] is asking:
                asked.clear()
            raise
        if not current:
            # Reconnected or disconnected since: these meetings are not this request's to close.
            forget(owner)
            asked.clear()
            if fresh:
                raise PermissionError("calendar_changed")
            return []
        # Dropped while waiting (a meeting cancelled or moved): the request stays open.
        if fresh and dropped != _dropped:
            raise PermissionError("calendar_changed")
        return events if dropped == _dropped else []

    return lookup
