"""One decision per answerable series. Provider IDs stay on the owner side of the door."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import time
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

from hushh_mcp.services.calendar_invitations import ANSWERABLE, event_bounds, own_attendee
from hushh_mcp.services.gmail_message_text import _html_to_text, _normalize
from hushh_mcp.services.google_connection_service import GoogleConnectionError

# Preserve handles and coordinates. A bare @ does not identify a mailbox.
_ADDRESS = re.compile(r"[\w.!#$%&'*+=?^_~{|}-]{1,128}@(?:[\w-]+\.)+[^\W\d_]{2,}\b")


def display(value, limit=200, *, markup=False):
    text = str(value or "")
    if markup:
        # Read the visible anchor label before redacting any inline address.
        text = _html_to_text(text)
    return _normalize(_ADDRESS.sub("", text))[:limit]


def person_name(person):
    name = display(person.get("displayName") or person.get("display_name"), 100)
    if not name:
        local = str(person.get("email") or "").partition("@")[0].partition("+")[0]
        name = " ".join(re.findall(r"[^\W\d_]+", local)).title()[:80]
    return name or "Guest"


def people(event, *, include_host=True):
    guests = [p for p in event.get("attendees") or [] if not p.get("resource")]
    host = event.get("organizer") or {}
    address = str(host.get("email") or "").casefold()
    if address:
        guests = [
            {**p, "organizer": True} if str(p.get("email") or "").casefold() == address else p
            for p in guests
        ]
    if (
        include_host
        and host
        and not any(
            p.get("organizer") or (address and str(p.get("email")).casefold() == address)
            for p in guests
        )
    ):
        guests.insert(0, {**host, "organizer": True})
    return [
        {
            "display_name": "You" if p.get("self") else person_name(p),
            "self": bool(p.get("self")),
            "organizer": bool(p.get("organizer")),
            "response_status": p.get("response_status")
            if p.get("response_status") in ("accepted", "declined", "tentative", "needsAction")
            else None,
        }
        for p in guests
    ]


def digest(*fields):
    return hashlib.sha256(
        json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def review_ref(event):
    return digest(event.get("calendar_id"), event.get("id"), event.get("recurring_event_id"))


def mail_ref(owner, uid, title, start, repeats):
    """Names an invitation the same way from its email as from the calendar, or None.

    Anyone can write the file in an email, so the event id in it is not enough. The title and the
    time that the row shows are part of the name: a file that shows other ones names nothing.
    """
    # The Inbox shortens a long title, so only the part both sides have is compared.
    title = display(title, 1000).encode()[:120].decode(errors="ignore")
    if not uid or not title or not start:
        return None
    try:
        if len(start) == 10:
            at = "day" if repeats else start
        elif repeats:
            at = start[11:16]  # Each date of a series has its time of day, in the event's zone.
        else:
            at = datetime.fromisoformat(start.replace("Z", "+00:00")).astimezone(UTC).isoformat()
    except ValueError:
        return None
    return digest("calendar.mail.v1", owner, uid, title, bool(repeats), at)


def event_mail_ref(owner, event):
    """``mail_ref`` of an event as the calendar holds it."""
    start = event.get("start") or {}
    value, repeats = (
        start.get("date") or start.get("dateTime"),
        bool(event.get("recurring_event_id")),
    )
    try:
        if repeats and start.get("dateTime"):
            at = datetime.fromisoformat(value.replace("Z", "+00:00"))
            value = at.astimezone(ZoneInfo(start["timeZone"])).isoformat()
    except (ValueError, KeyError, OSError):
        return None
    return mail_ref(owner, event.get("ical_uid"), event.get("title"), value, repeats)


_DAYS = {
    "MO": "Mon",
    "TU": "Tue",
    "WE": "Wed",
    "TH": "Thu",
    "FR": "Fri",
    "SA": "Sat",
    "SU": "Sun",
}
_REPEATS = {
    "DAILY": ("Daily", "days"),
    "WEEKLY": ("Weekly", "weeks"),
    "MONTHLY": ("Monthly", "months"),
    "YEARLY": ("Yearly", "years"),
}


def recurrence_label(rules):
    """How often a series repeats, in plain words.

    The calendar's own rule text ("RRULE:FREQ=...") is code. It is never returned: a rule this
    cannot put into words is simply "Recurring".
    """
    found = [r for r in rules or [] if isinstance(r, str) and r.upper().startswith("RRULE:")]
    if len(found) != 1:
        return "Recurring"
    parts = dict(part.split("=", 1) for part in found[0][6:].upper().split(";") if "=" in part)
    if parts.get("FREQ") not in _REPEATS:
        return "Recurring"
    name, unit = _REPEATS[parts["FREQ"]]
    interval = parts.get("INTERVAL", "1")
    if not interval.isdecimal() or int(interval) < 1:
        return "Recurring"
    label = name if int(interval) == 1 else f"Every {int(interval)} {unit}"
    by = set(parts["BYDAY"].split(",")) if parts.get("BYDAY") else set()
    if not by or not by <= set(_DAYS) or parts["FREQ"] not in ("DAILY", "WEEKLY"):
        return label
    if int(interval) == 1 and by == set(list(_DAYS)[:5]):
        return "Weekdays"
    if parts["FREQ"] == "DAILY":
        label = "Weekly" if int(interval) == 1 else label
    return f"{label} on " + ", ".join(short for day, short in _DAYS.items() if day in by)


def when(event, zone):
    if event["start"].get("date"):
        return datetime.fromisoformat(event["start"]["date"]).strftime("%a, %b %-d") + " · All day"
    left, right = (t.astimezone(ZoneInfo(zone)) for t in event_bounds(event, zone))
    clock = "%-I:%M %p"
    return f"{left:%a, %b} {left.day} · {left.strftime(clock)} - {right.strftime(clock)} {right.tzname()}"


async def mark_daily_blocks(schedule, events, user_id, binding, email):
    groups = {}
    for event in events:
        event.pop("_daily_block", None)
        series = event.get("recurring_event_id")
        if series and event["start"].get("date"):
            groups.setdefault((event["calendar_id"], series), []).append(event)
    await load_masters(schedule, list(groups.values()), user_id, binding, email)


async def review_invitations(schedule, snapshot, user_id, binding):
    events = snapshot["events"]
    zone = snapshot["time_zone"]
    # Read each timed series once even if a single occurrence received a different answer.
    answerable = [e for e in events if e["response_status"] in ANSWERABLE]
    timed = {}
    for event in answerable:
        series = event.get("recurring_event_id")
        if series and not event["start"].get("date"):
            timed.setdefault((event["calendar_id"], series), []).append(event)
    await load_masters(schedule, list(timed.values()), user_id, binding, snapshot["account_email"])
    owner = getattr(schedule.calendar.connections, "owner", schedule.calendar.connections)
    if answerable and callable(getattr(owner, "calendar_accounts_status", None)):
        from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService

        invited = getattr(schedule.calendar.connections, "account_id", "default")
        try:
            coverage = await CalendarAccountBoardService(owner).invitation_coverage(
                user_id=user_id,
                focus={
                    "start": {"dateTime": snapshot["start_at"]},
                    "end": {"dateTime": snapshot["end_at"]},
                },
                invited_account_id=invited,
                time_zone=zone,
                review_events=answerable,
            )
            if invited not in coverage["connected_account_ids"] or any(
                a["status"] != "checked" for a in coverage["accounts"]
            ):
                snapshot["complete"] = False
        except GoogleConnectionError:
            snapshot["complete"] = False
    await schedule.calendar._check_read_binding(user_id, binding)
    groups = {}
    for event in answerable:
        # A Maybe on one date never authorizes changing an unanswered or final series.
        status = event["response_status"]
        series = event.get("recurring_event_id")
        if status == "tentative" and not event.get("master_revision"):
            series = None
        key = (event["calendar_id"], series or event["id"], status)
        groups.setdefault(key, []).append(event)
    rows = []
    for items in groups.values():
        first = items[0]
        master_id = first.get("recurring_event_id")
        label = recurrence_label(first.get("recurrence")) if master_id else "Once"
        conflicts = {}
        for item in items:
            for other in item["conflicts"]:
                other_key = (
                    other.get("account_id"),
                    other.get("calendar_id"),
                    other.get("recurring_event_id") or other.get("id"),
                )
                conflicts.setdefault(other_key, other)
        # Account reads complete in arbitrary order. Reordering cannot invalidate a review.
        clashes = sorted(conflicts.values(), key=lambda c: (event_bounds(c, zone)[0], digest(c)))
        note = ""
        if clashes:
            note = "Overlaps " + ", ".join(
                display(c.get("title"), 80) or "Busy" for c in clashes[:4]
            )
            if len(clashes) > 4:
                note += f" and {len(clashes) - 4} more"
        block = bool(first.get("_daily_block"))
        if block:
            note = "All-day daily block · likely clutter"
        elif not snapshot["complete"]:
            note = (note + " · " if note else "") + "Some calendars unchecked"
        names = people(first)
        first.update(
            instance_count=len(items),
            recurrence_summary=label,
            next_time=when(first, zone),
            review_ref=review_ref(first),
            series_available=bool(first.get("master_revision")),
            following_available=bool(first.get("master_revision")),
            conflicts=clashes,
            conflict_summary=note or "No conflicts",
            daily_block=block,
            attendee_count=len(names),
        )
        # Keep existing pending reviews valid, but always sign a distinct revision for Maybe.
        first["review_revision"] = digest(
            first["review_ref"],
            first.get("etag"),
            first.get("master_revision"),
            first["next_time"],
            first["recurrence_summary"],
            first["conflict_summary"],
            clashes,
            first["title"],
            names,
            snapshot["complete"],
            len(items),
            *(("tentative",) if first["response_status"] == "tentative" else ()),
        )
        rows.append(first)
        if first["response_status"] == "tentative":
            # Day filtering needs every Maybe date. Only the first row signs for the series.
            for occurrence in items[1:]:
                occurrence.pop("review_ref", None)
                occurrence.pop("review_revision", None)
                occurrence.update(
                    next_time=when(occurrence, zone),
                    recurrence_summary=label,
                    series_available=False,
                    following_available=False,
                )
                rows.append(occurrence)
    for event in events:
        if event["response_status"] not in ANSWERABLE:
            event["next_time"] = when(event, zone)
            rows.append(event)
    rows.sort(key=lambda e: event_bounds(e, zone)[0])
    pending = sum(item["response_status"] == "needsAction" for item in rows)
    return {**snapshot, "events": rows, "pending_count": pending}


async def load_masters(schedule, recurring, user_id, binding, email):
    async def hydrate(items):
        for occurrence in items:
            occurrence.pop("master_revision", None)
        first = items[0]
        master_id = first.get("recurring_event_id")
        if not master_id:
            return
        try:
            async with asyncio.timeout(4):
                master = await schedule.calendar.get_event(
                    user_id=user_id,
                    calendar_id=first["calendar_id"],
                    event_id=master_id,
                    expected_binding=binding,
                )
        except (GoogleConnectionError, TimeoutError):
            return
        master = master.get("event", master)
        if (
            master.get("id") != master_id
            or not master.get("recurrence")
            or master.get("status") == "cancelled"
            or master.get("recurring_event_id")
        ):
            return
        mine = (own_attendee(master, email) or {}).get("response_status")
        # Only a fresh, unconditional daily rule establishes clutter. COUNT,
        # UNTIL, exceptions and unfamiliar patterns remain busy.
        rules = master["recurrence"]
        unbounded = rules in (
            ["RRULE:FREQ=DAILY"],
            ["RRULE:FREQ=DAILY;INTERVAL=1"],
            ["RRULE:INTERVAL=1;FREQ=DAILY"],
        )
        for occurrence in items:
            if unbounded and occurrence["start"].get("date"):
                occurrence["_daily_block"] = True
            occurrence["recurrence"] = master["recurrence"]
            # All-day blocks are hydrated before the invitation list projects the owner's answer.
            answer = occurrence.get("response_status") or (
                own_attendee(occurrence, email) or {}
            ).get("response_status")
            if answer == mine and mine in ANSWERABLE and master.get("etag"):
                occurrence["master_revision"] = digest(master["etag"])

    if callable(getattr(schedule.calendar, "get_event", None)):
        # No N requests per occurrence. Bound active provider calls and total wait.
        queue = iter(recurring)

        async def worker():
            for items in queue:
                await hydrate(items)

        try:
            async with asyncio.timeout(8), asyncio.TaskGroup() as group:
                for _ in range(min(4, len(recurring))):
                    group.create_task(worker())
        except TimeoutError:
            pass


def sign_review(owner, chat, card, account, email, start, end, zone, ref, revision, binding):
    """Bind one review row to the owner, conversation, window and actual Google login."""
    import hmac

    from hushh_mcp.config import APP_SIGNING_KEY

    fields = digest(
        "calendar.rsvp.v1",
        owner,
        chat,
        card,
        account,
        email.casefold(),
        start,
        end,
        zone,
        ref,
        revision,
        binding,
    )
    return hmac.digest(APP_SIGNING_KEY.encode(), fields.encode(), "sha256").hex()


TAB_CHAT = "calendar-invitations"
# The client refuses a longer review, as the batch door does.
_MAX_SIGNED_SERIES = 50


async def series_review(schedule, owner, account, snapshot, *, single=False):
    """Signed rows for the whole-series replies the Invitations tab can offer, or None.

    With ``single`` an invitation to one date is signed as well, for the Inbox. Series come first,
    so the tab never loses one to it.

    The same proof a chat card carries, for the window this list was read in. Only a pending or
    tentative series whose master was read is signed. The owner's tap sends the row back
    to the batch door, which reads the series again before it writes.
    """
    pending = [
        event
        for event in snapshot.get("events") or []
        if event.get("response_status") in ANSWERABLE
        and (event.get("series_available") or (single and not event.get("recurring_event_id")))
        and event.get("can_respond")
        and event.get("review_revision")
    ]
    pending = sorted(pending, key=lambda event: not event.get("series_available"))
    pending = pending[:_MAX_SIGNED_SERIES]
    if not pending or not snapshot.get("account_email"):
        return None
    try:
        binding = await schedule._read_binding(owner)
    except GoogleConnectionError:
        return None
    card = f"{int(time.time())}.{secrets.token_hex(12)}"
    return {
        "card": card,
        "chat": TAB_CHAT,
        "total": len(pending),
        "rows": [
            {
                "ref": event["review_ref"],
                "revision": event["review_revision"],
                "proof": sign_review(
                    owner,
                    TAB_CHAT,
                    card,
                    account,
                    snapshot["account_email"],
                    snapshot["start_at"],
                    snapshot["end_at"],
                    snapshot["time_zone"],
                    event["review_ref"],
                    event["review_revision"],
                    binding,
                ),
            }
            for event in pending
        ],
    }
