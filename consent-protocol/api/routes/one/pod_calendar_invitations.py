"""Invitations for a private Google custody, read and answered inside the owner's pod.

The hub's own ``CalendarScheduleService`` runs unchanged on the pod's own login, so the
Invitations tab answers the same way for a private owner as for a shared one: the invitations in
a window, the whole-interval check on every connected calendar, and a Calendar-only reply. Nothing
here reaches the hub; titles, times and people travel from the pod to the owner's own signed-in
session, behind the same owner app session as the other Calendar doors.

Responses are allowlists. An invitation is named by an owner and account keyed digest, never by
its provider id: a caller can only act on an invitation a list read already showed it, because the
event is found again by re-reading its window and matching the digest. An invitation carries its
title, times, the organizer's address and name, the organizer's own words (description, up to 4,000
characters), the place, the owner's reply and the titles and times of the owner's meetings that
overlap it. It carries guest display names and reply states, never guest addresses or provider IDs.

The day-view door reads one local day for proposing a new time: the owner's own busy time across every
connected account, and the busy time of the other people on the invitation (chosen from the invitation
itself, at most eight). Free/busy decides who is busy, and a meeting is named only where the owner's
own account may see it in Google Calendar; a person who cannot be read is unknown, never free. The
offer and draft doors take any sensible length the owner types (5 minutes to 12 hours), not only the
invitation's own.

The reply door is an owner action: it needs the agent's ``pod.act`` session (the owner's own, held
incarnation), the same authority as every other change the pod makes. It changes only the owner's
own answer (and its one-line reason as the response comment); it sends no email and holds nothing.
"""

from __future__ import annotations

import asyncio
import re
import secrets
from datetime import UTC, datetime, time, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, model_validator

from api.middlewares.rate_limit import limiter
from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.pod_calendar_schedule import (
    _ACCOUNT,
    _RESPONSES,
    _SOURCE_KEYS,
    _event,
    _failure,
    _person,
    _schedule,
    _sources,
)
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from api.routes.one.pod_todo_sources import _HEADERS, _admit, _door, _key, _refuse
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services.calendar_invitation_review import display, series_review
from hushh_mcp.services.calendar_read_runtime import (
    lookup_event_digest,
    remember_event_digest,
)
from hushh_mcp.services.calendar_rsvp_batch import (
    InvitationBatch,
    InvitationList,
    InvitationWindow,
    ReviewRefused,
    _instant,
    execute,
    restore_receipts,
)
from hushh_mcp.services.calendar_schedule_service import whole_local_day
from hushh_mcp.services.calendar_series_reply import SeriesScope
from hushh_mcp.services.pod_connector_credentials import read_login
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
    dependencies=[Depends(require_one_calendar_enabled)],
)

_MAX_BODY = 4096
# A person answering meetings, not a loop: enough for a full day of replies.
_ACTION_LIMIT = "30/minute"
_READ_LIMIT = "120/minute"
_DEFAULT_WINDOW = timedelta(days=60)
_MAX_CONFLICTS = 20


async def run_invitation_batch(batch: InvitationBatch, **door: Any) -> dict[str, Any]:
    from hushh_mcp.services.pod_memory_service import _resolve_log

    owner = await _admit_act(door)
    calendar, schedule = _schedule(batch.account_id)
    try:
        async with asyncio.timeout(42):
            held = await read_login(calendar.connections.require_current)

            async def current():
                if (
                    await _admit_act(door) != owner
                    or (await read_login(calendar.connections.require_current)).account_subject
                    != held.account_subject
                ):
                    raise _refuse(403, "POD_OWNER_CHANGED")

            log = await asyncio.to_thread(_resolve_log)
            result = await execute(log, owner, batch, schedule, current)
            await current()
            return {"results": result["results"]}
    except HTTPException:
        raise
    except ReviewRefused as exc:
        raise _refuse(exc.status, "CALENDAR_REVIEW_UNAVAILABLE") from None
    except Exception:
        raise _refuse(503, "CALENDAR_RESPONSE_UNCONFIRMED") from None


class InvitationRef(InvitationWindow):
    """One invitation, by the digest a list read gave it, and the window it was listed in."""

    id: str = Field(pattern=r"^[a-f0-9]{64}$")

    @model_validator(mode="after")
    def windowed(self) -> InvitationRef:
        if self.start_at is None:
            raise ValueError("An invitation is found within its window")
        return self


class InvitationDecision(InvitationRef):
    """One invitation's decision, optionally with the openings on a chosen local day."""

    opening_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class InvitationDayView(InvitationRef):
    """One invitation's local day, to choose a new time on."""

    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class InvitationReply(InvitationRef):
    response_status: Literal["accepted", "declined", "tentative"]
    reason: str = Field(default="", max_length=500)
    accept_conflicts: StrictBool = False
    # Compatibility with older clients. The current provider answer governs every reply.
    allow_change: StrictBool = False
    expected_account_email: str | None = Field(default=None, max_length=512)


class MeetingReply(BaseModel):
    """The owner's first reply or a final answer after Maybe, from the Schedule."""

    model_config = ConfigDict(extra="forbid", strict=True)

    account_id: str = Field(default="default", pattern=_ACCOUNT)
    time_zone: str = Field(min_length=1, max_length=128)
    event_ref: str = Field(pattern=r"^[a-f0-9]{64}$")
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    response_status: Literal["accepted", "declined", "tentative"]
    # This date, this and the later ones, or the whole repeating meeting.
    scope: SeriesScope = "instance"

    @model_validator(mode="after")
    def real_day(self) -> MeetingReply:
        try:
            ZoneInfo(self.time_zone)
        except (ValueError, KeyError, OSError):
            raise ValueError("Choose a valid time zone") from None
        datetime.fromisoformat(self.date)  # 2026-02-30 is a ValueError, not a day to read.
        return self


class _OfferedTime(BaseModel):
    """An exact time the owner offers instead, in full instants."""

    model_config = ConfigDict(extra="forbid", strict=True)

    offer_start: str = Field(min_length=20, max_length=40)
    offer_end: str = Field(min_length=20, max_length=40)


class InvitationDraft(InvitationRef):
    """One line from the owner, turned into the email the owner will review and edit."""

    reason: str = Field(min_length=1, max_length=500)
    offer_start: str | None = Field(default=None, min_length=20, max_length=40)
    offer_end: str | None = Field(default=None, min_length=20, max_length=40)

    @model_validator(mode="after")
    def whole_offer(self) -> InvitationDraft:
        if (self.offer_start is None) != (self.offer_end is None):
            raise ValueError("Give both ends of the offered time or neither")
        return self


class InvitationOffer(InvitationRef, _OfferedTime):
    """Decline an invitation by offering one exact time, held on the owner's calendar meanwhile."""

    reason: str = Field(default="", max_length=500)
    expected_account_email: str | None = Field(default=None, max_length=512)


class HoldsRead(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    account_id: str = Field(default="default", pattern=_ACCOUNT)


class HoldRelease(HoldsRead):
    hold_id: str = Field(pattern=r"^[0-9a-v]{32}$")


def _bounds(window: InvitationWindow) -> tuple[str, str]:
    start = _instant(window.start_at) if window.start_at else datetime.now(UTC)
    end = _instant(window.end_at) if window.end_at else start + _DEFAULT_WINDOW
    return start.isoformat(), end.isoformat()


def _invitation(item: dict[str, Any], owner: str, account: str) -> dict[str, Any]:
    from hushh_mcp.services.calendar_invitation_review import (
        display,
        event_mail_ref,
        people,
        person_name,
    )

    shaped = _event(item, owner, account)
    if named := event_mail_ref(owner, item):
        shaped["mail_ref"] = named
    shaped["title"] = display(item.get("title")) or "Invitation"
    guests = people(item)
    shaped["attendees"] = guests[:250]
    shaped["attendee_count"] = len(guests)
    shaped["attendees_omitted"] = len(guests) > 250 or bool(item.get("attendees_omitted"))
    for field in (
        "next_time",
        "review_ref",
        "review_revision",
        "series_available",
        "following_available",
        "instance_count",
        "recurrence_summary",
        "conflict_summary",
        "daily_block",
    ):
        if field in item:
            shaped[field] = item[field]
    raw_organizer = item.get("organizer")
    organizer: dict[str, Any] = raw_organizer if isinstance(raw_organizer, dict) else {}
    person = _person({**organizer, "response_status": None})
    shaped["organizer"] = (
        {key: person[key] for key in ("email", "display_name") if key in person} if person else None
    )
    if organizer:
        shaped["organizer"] = {
            **(shaped["organizer"] or {}),
            "display_name": person_name(organizer),
        }
    status = item.get("response_status")
    shaped["response_status"] = status if status in _RESPONSES else "needsAction"
    shaped["can_respond"] = item.get("can_respond") is True
    description, location = item.get("description"), item.get("location")
    shaped["description"] = (
        display(description, 4000, markup=True) if isinstance(description, str) else None
    )
    shaped["location"] = display(location, 500) if isinstance(location, str) else None
    name = item.get("conference_name")
    shaped["conference_name"] = name[:120] if isinstance(name, str) else None
    shaped["conflicts"] = [
        {
            "title": display(conflict.get("title")) or "Busy",
            "start": conflict.get("start"),
            "end": conflict.get("end"),
        }
        for conflict in (item.get("conflicts") or [])[:_MAX_CONFLICTS]
        if isinstance(conflict, dict)
    ]
    return shaped


async def _snapshot(schedule: Any, owner: str, window: InvitationWindow) -> dict[str, Any]:
    start, end = _bounds(window)
    return dict(
        await schedule.invitations(
            user_id=owner, start_at=start, end_at=end, time_zone=window.time_zone
        )
    )


async def _every_date(schedule: Any, owner: str, window: InvitationWindow) -> dict[str, Any]:
    """The same window with each date of a repeating invitation on its own.

    The list folds a repeating invitation into its first open date. A named invitation can be any
    of its dates, so it is found here and never in the folded list.
    """
    start, end = _bounds(window)
    return dict(
        await schedule.invitations(
            user_id=owner,
            start_at=start,
            end_at=end,
            time_zone=window.time_zone,
            include_window_events=True,
        )
    )


def _find(snapshot: dict[str, Any], owner: str, account: str, digest: str) -> dict[str, Any]:
    """The invitation a list read named by this digest, or 404: nothing else can be acted on."""
    for item in snapshot.get("events") or []:
        if (
            isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and isinstance(item.get("calendar_id"), str)
            and _key(owner, account, f"{item['calendar_id']}:{item['id']}") == digest
        ):
            return item
    raise _refuse(404, "CALENDAR_EVENT_NOT_FOUND")


def _provider_ids(
    snapshot: dict[str, Any], owner: str, account: str, digest: str
) -> tuple[str, str]:
    item = _find(snapshot, owner, account, digest)
    return str(item["calendar_id"]), str(item["id"])


def _remember_snapshot_digests(
    snapshot: dict[str, Any], *, owner: str, account_id: str, subject: str
) -> None:
    for item in snapshot.get("events") or []:
        if (
            isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and isinstance(item.get("calendar_id"), str)
        ):
            digest = _key(owner, subject, f"{item['calendar_id']}:{item['id']}")
            remember_event_digest(
                user_id=owner,
                account_id=account_id,
                subject=subject,
                digest=digest,
                calendar_id=item["calendar_id"],
                event_id=item["id"],
            )


async def _resolve_provider_ids(
    schedule: Any,
    *,
    owner: str,
    account_id: str,
    subject: str,
    window: InvitationWindow,
    digest: str,
) -> tuple[str, str]:
    cached = lookup_event_digest(
        user_id=owner, account_id=account_id, subject=subject, digest=digest
    )
    if cached is not None:
        return (str(cached[0]), str(cached[1]))
    snapshot = await _every_date(schedule, owner, window)
    _remember_snapshot_digests(snapshot, owner=owner, account_id=account_id, subject=subject)
    return _provider_ids(snapshot, owner, subject, digest)


async def run_invitations(window: InvitationWindow, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule(window.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        snapshot = await _snapshot(schedule, owner, window)
        await _admit(door)
        await read_login(calendar.connections.require_current)
        _remember_snapshot_digests(
            snapshot, owner=owner, account_id=window.account_id, subject=held.account_subject
        )
        events = snapshot.get("events")
        if not isinstance(events, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        receipts, review = [], None
        if isinstance(window, InvitationList) and window.review_card and window.review_chat:
            from hushh_mcp.services.pod_memory_service import _resolve_log

            log = await asyncio.to_thread(_resolve_log)
            if log is not None:
                receipts = await restore_receipts(log, owner, window, events)
            await _admit(door)
        else:
            review = await series_review(schedule, owner, window.account_id, snapshot, single=True)
        shaped = [_invitation(item, owner, held.account_subject) for item in events]
        return {
            "events": shaped,
            "receipts": receipts,
            "review": review,
            "complete": snapshot.get("complete", True),
            "account_email": snapshot.get("account_email"),
            "pending_count": sum(item["response_status"] == "needsAction" for item in shaped),
            "time_zone": window.time_zone,
            "start_at": snapshot.get("start_at"),
            "end_at": snapshot.get("end_at"),
            "unreadable_calendars": _sources(
                snapshot.get("unreadable_calendars"), (*_SOURCE_KEYS, "reason")
            ),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


_ACCOUNT_ID = re.compile(_ACCOUNT)
_REASONS = {
    "calendar_reauthorization_required",
    "calendar_selection_empty",
    "calendar_selection_changed",
    "calendar_unreadable",
    "calendar_provider_unavailable",
    "calendar_invalid_response",
    "calendar_accounts_unavailable",
    "calendar_unavailable",
}


def _coverage(items: Any) -> list[dict[str, Any]]:
    """Which of the owner's accounts a day was read on, and why one was not. No provider id leaves."""
    covered = []
    for item in (items if isinstance(items, list) else [])[:10]:
        if not isinstance(item, dict):
            continue
        account = str(item.get("account_id") or "")
        status = item.get("status")
        reason = item.get("reason_code")
        email = item.get("account_email")
        covered.append(
            {
                "account_id": account if account == "*" or _ACCOUNT_ID.fullmatch(account) else "",
                "account_email": email[:320] if isinstance(email, str) else None,
                "status": status
                if status in {"checked", "incomplete", "unavailable"}
                else "unavailable",
                "reason_code": reason if reason in _REASONS else None,
                "unchecked_calendars": [
                    {"name": str(calendar.get("name") or "")[:200]}
                    for calendar in (item.get("unchecked_calendars") or [])[:20]
                    if isinstance(calendar, dict)
                ],
            }
        )
    return covered


def _availability(raw: dict[str, Any], invited_account: str = "default") -> dict[str, Any]:
    """Availability uses the same public account selectors as the account switcher."""

    def calendars(items: Any) -> list[dict[str, str]]:
        return [
            {"id": str(item.get("id") or "")[:256], "name": str(item.get("name") or "")[:200]}
            for item in (items if isinstance(items, list) else [])[:100]
            if isinstance(item, dict)
        ]

    accounts = [
        {
            "account_id": invited_account
            if item.get("invited")
            else item.get("account_id")
            if _ACCOUNT_ID.fullmatch(str(item.get("account_id") or ""))
            or item.get("account_id") == "*"
            else "",
            "reason_code": item.get("reason_code") if item.get("reason_code") in _REASONS else None,
            "account_email": item.get("account_email"),
            "invited": bool(item.get("invited")),
            "status": item.get("status")
            if item.get("status") in {"checked", "incomplete", "unavailable"}
            else "unavailable",
            "calendars": calendars(item.get("calendars")),
            "unchecked_calendars": calendars(item.get("unchecked_calendars")),
        }
        for item in raw.get("accounts") or []
        if isinstance(item, dict)
    ]
    state = raw.get("state") if raw.get("state") in {"free", "busy", "unknown"} else "unknown"
    # The next few openings, or every opening on the one day the owner chose.
    day = isinstance(raw.get("openings_date"), str)
    return {
        "state": state,
        "complete": raw.get("complete") is True,
        "checked_at": raw.get("checked_at"),
        "accounts": accounts,
        "suggested_openings": [
            {"start_at": str(item["start_at"]), "end_at": str(item["end_at"])}
            for item in raw.get("suggested_openings") or []
            if isinstance(item, dict) and item.get("start_at") and item.get("end_at")
        ][: 20 if day else 3],
        **(
            {
                "openings_date": raw["openings_date"][:10],
                "openings_complete": raw.get("openings_complete") is True,
                "openings_limited": raw.get("openings_limited") is True,
                "openings_accounts": _coverage(raw.get("openings_accounts")),
            }
            if day
            else {}
        ),
    }


async def run_invitation_decision(ref: InvitationDecision, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule(ref.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        calendar_id, event_id = await _resolve_provider_ids(
            schedule,
            owner=owner,
            account_id=ref.account_id,
            subject=held.account_subject,
            window=ref,
            digest=ref.id,
        )
        decided = await schedule.invitation_decision(
            user_id=owner,
            event_id=event_id,
            calendar_id=calendar_id,
            time_zone=ref.time_zone,
            opening_date=ref.opening_date,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        return {
            "account_email": decided.get("account_email"),
            "conflicts": [
                {
                    "title": str(item.get("title") or "Busy")[:200],
                    "start": item.get("start"),
                    "end": item.get("end"),
                    "account_email": item.get("account_email"),
                }
                for item in (decided.get("conflicts") or [])[:_MAX_CONFLICTS]
                if isinstance(item, dict)
            ],
            "availability": _availability(decided.get("availability") or {}, ref.account_id),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


def _times(items: Any) -> list[dict[str, str]]:
    return [
        {"start_at": str(item["start_at"]), "end_at": str(item["end_at"])}
        for item in (items if isinstance(items, list) else [])[:200]
        if isinstance(item, dict) and item.get("start_at") and item.get("end_at")
    ]


def _named(items: Any) -> list[dict[str, str]]:
    """A meeting's name and time only, with any address in the name removed."""
    return [
        {
            "title": display(item.get("title")) or "Busy",
            "start_at": str(item["start_at"]),
            "end_at": str(item["end_at"]),
        }
        for item in (items if isinstance(items, list) else [])[:100]
        if isinstance(item, dict) and item.get("start_at") and item.get("end_at")
    ]


_DOMAIN = re.compile(r"^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$")


def _domain(value: Any) -> str | None:
    """A bare lower-case domain such as ``example.com``, or nothing: never an address or free text."""
    text = str(value or "").strip().casefold()
    return text if _DOMAIN.fullmatch(text) else None


def _day_view(raw: dict[str, Any]) -> dict[str, Any]:
    """The allowlist of a day: busy times, people's names, and what a meeting is called.

    A meeting's name is there only when the owner's own account may see it in Google Calendar.
    Never a body, a place, a guest's address, a link or a provider id.
    """
    raw_you, people = raw.get("you"), raw.get("people")
    you: dict[str, Any] = raw_you if isinstance(raw_you, dict) else {}
    raw_window, raw_original = you.get("window"), you.get("original")
    window: dict[str, Any] = raw_window if isinstance(raw_window, dict) else {}
    original: dict[str, Any] = raw_original if isinstance(raw_original, dict) else {}
    return {
        "date": str(raw.get("date") or "")[:10],
        "time_zone": str(raw.get("time_zone") or "")[:128],
        "you": {
            "complete": you.get("complete") is True,
            "accounts": _coverage(you.get("accounts")),
            "busy": _times(you.get("busy")),
            "events": _named(you.get("events")),
            "window": {"start_at": window.get("start_at"), "end_at": window.get("end_at")},
            "original": {"start_at": original.get("start_at"), "end_at": original.get("end_at")},
        },
        # The one organisation whose calendars stayed hidden for want of an account on it: a domain only.
        "workspace_domain": _domain(raw.get("workspace_domain")),
        "people": [
            {
                "key": str(person.get("key") or "")[:16],
                "label": str(person.get("label") or "")[:200],
                "organizer": person.get("organizer") is True,
                "status": "known" if person.get("status") == "known" else "unknown",
                "reason": person.get("reason")
                if person.get("reason") in {"not_shared", "unavailable"}
                else None,
                "busy": _times(person.get("busy")) if person.get("status") == "known" else [],
                "events": _named(person.get("events")) if person.get("status") == "known" else [],
            }
            for person in (people if isinstance(people, list) else [])[:8]
            if isinstance(person, dict)
        ],
    }


async def run_invitation_day_view(ref: InvitationDayView, **door: Any) -> dict[str, Any]:
    """One local day for proposing a new time, read inside the owner's pod. Writes nothing."""
    owner = await _admit(door)
    calendar, schedule = _schedule(ref.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        calendar_id, event_id = await _resolve_provider_ids(
            schedule,
            owner=owner,
            account_id=ref.account_id,
            subject=held.account_subject,
            window=ref,
            digest=ref.id,
        )
        viewed = await schedule.invitation_day_view(
            user_id=owner,
            event_id=event_id,
            calendar_id=calendar_id,
            time_zone=ref.time_zone,
            date=ref.date,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        return _day_view(viewed)
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _admit_act(door: dict[str, Any]) -> str:
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        # Before admission, so no other pod reveals that this door exists.
        raise HTTPException(status_code=404, detail="not found")
    claims = await admit_owner_local(
        door["consent_token"],
        verifier=door.get("verifier"),
        session=door.get("session"),
        scope=SCOPE_POD_ACT,
    )
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refuse(403, "POD_OWNER_CHANGED")
    return owner


async def run_invitation_reply(reply: InvitationReply, **door: Any) -> dict[str, Any]:
    owner = await _admit_act(door)
    calendar, schedule = _schedule(reply.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        calendar_id, event_id = await _resolve_provider_ids(
            schedule,
            owner=owner,
            account_id=reply.account_id,
            subject=held.account_subject,
            window=reply,
            digest=reply.id,
        )
        result = await schedule.respond_direct(
            user_id=owner,
            event_id=event_id,
            calendar_id=calendar_id,
            response_status=reply.response_status,
            time_zone=reply.time_zone,
            reason=reply.reason,
            accept_conflicts=reply.accept_conflicts,
            expected_account_email=reply.expected_account_email,
        )
        await _admit_act(door)
        await read_login(calendar.connections.require_current)
        return {
            "calendar": result.get("calendar"),
            "email": "not_sent",
            "calendar_error": result.get("calendar_error"),
            "email_error": None,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_meeting_reply(reply: MeetingReply, **door: Any) -> dict[str, Any]:
    """Set the owner's answer on one meeting of their day. Calendar only; no email is sent."""
    owner = await _admit_act(door)
    calendar, schedule = _schedule(reply.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        known = {
            "user_id": owner,
            "account_id": reply.account_id,
            "subject": held.account_subject,
            "digest": reply.event_ref,
        }
        # The Schedule read that showed this meeting already named it; read the day only if not.
        ids = lookup_event_digest(**known)
        if ids is None:
            # Resolve from the same full day the Schedule used, then check the live answer.
            day = await schedule.today(
                user_id=owner,
                date=reply.date,
                time_zone=reply.time_zone,
                include_hidden_invitations=True,
            )
            _remember_snapshot_digests(
                day, owner=owner, account_id=reply.account_id, subject=held.account_subject
            )
            ids = lookup_event_digest(**known)
        if ids is None:
            raise _refuse(404, "CALENDAR_EVENT_NOT_FOUND")
        calendar_id, event_id = ids

        async def current() -> None:
            # Every date, the first one too, is written only while the owner still holds this pod.
            await _admit_act(door)

        result = await schedule.respond_direct(
            user_id=owner,
            event_id=event_id,
            calendar_id=calendar_id,
            response_status=reply.response_status,
            time_zone=reply.time_zone,
            # The meeting is already on the owner's calendar; any clash is shown on their day.
            accept_conflicts=True,
            before_write=current,
            **({"scope": reply.scope} if reply.scope != "instance" else {}),
        )
        await _admit_act(door)
        await read_login(calendar.connections.require_current)
        return {
            "calendar": result.get("calendar"),
            "email": "not_sent",
            "calendar_error": result.get("calendar_error"),
            "email_error": None,
            **({"series": result["series"]} if result.get("series") else {}),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


_OFFER_HORIZON = timedelta(days=60)
_OFFER_LENGTH = (timedelta(minutes=5), timedelta(hours=12))


def _offered(start: str, end: str, zone: str) -> tuple[datetime, datetime]:
    """The offered instants, in the future and within the horizon.

    The owner types both ends, so any sensible length; or one whole local day, which is what an
    all-day invitation is answered with.
    """
    try:
        first, last = _instant(start), _instant(end)
    except ValueError:
        raise _refuse(422, "CALENDAR_OFFER_INVALID") from None
    now = datetime.now(UTC)
    if (
        not (
            _OFFER_LENGTH[0] <= last - first <= _OFFER_LENGTH[1]
            or whole_local_day(first, last, zone)
        )
        or first <= now
        or first > now + _OFFER_HORIZON
    ):
        raise _refuse(422, "CALENDAR_OFFER_INVALID")
    return first, last


def _organizer(item: dict[str, Any]) -> tuple[str, str]:
    raw = item.get("organizer")
    organizer: dict[str, Any] = raw if isinstance(raw, dict) else {}
    email = str(organizer.get("email") or "")
    if not email:
        raise _refuse(422, "CALENDAR_ORGANIZER_MISSING")
    return email, str(organizer.get("displayName") or organizer.get("display_name") or "")


async def run_invitation_draft(draft: InvitationDraft, **door: Any) -> dict[str, Any]:
    """The email One would send the organizer, written from the owner's one line. Sends nothing."""
    from hushh_mcp.services.calendar_holds import hold_hours, holds_enabled
    from hushh_mcp.services.calendar_response_writer import compose_calendar_response
    from hushh_mcp.services.calendar_schedule_service import proposed_time_paragraph

    owner = await _admit(door)
    calendar, schedule = _schedule(draft.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        snapshot = await _every_date(schedule, owner, draft)
        item = _find(snapshot, owner, held.account_subject, draft.id)
        email, name = _organizer(item)
        offered = None
        if draft.offer_start and draft.offer_end:
            offered = _offered(draft.offer_start, draft.offer_end, draft.time_zone)
        composed = await compose_calendar_response(
            user_id=owner,
            operation_id=secrets.token_hex(12),
            reason=draft.reason,
            title=str(item.get("title") or "our meeting"),
            organizer_name=name,
            offer_times=offered is not None,
        )
        body = composed.body.strip()
        if offered is not None:
            body += proposed_time_paragraph(
                offered[0].isoformat(),
                offered[1].isoformat(),
                # The length the owner typed, which may differ from the request's own.
                int((offered[1] - offered[0]).total_seconds() // 60),
                draft.time_zone,
                hold=holds_enabled(),
            )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        return {
            "recipient": email,
            "subject": composed.subject,
            "body": body,
            "reason": composed.reason,
            "hold_hours": hold_hours() if offered is not None and holds_enabled() else None,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_invitation_offer(offer: InvitationOffer, **door: Any) -> dict[str, Any]:
    """Offer one exact time: hold it on the owner's calendar, then decline with their reason.

    The time must be free on every checked calendar and a sensible length (the owner types both ends). The hold
    is placed first and read back; if the decline then fails, the hold is released so nothing is
    left reserved for an offer that was never made. The email is a separate, reviewed send.
    """
    from hushh_mcp.services.pod_calendar_holds import PodCalendarHolds

    owner = await _admit_act(door)
    calendar, schedule = _schedule(offer.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        snapshot = await _every_date(schedule, owner, offer)
        item = _find(snapshot, owner, held.account_subject, offer.id)
        if item.get("response_status") != "needsAction" or item.get("can_respond") is not True:
            raise _refuse(409, "CALENDAR_INVITATION_NOT_OPEN")
        first, last = _offered(offer.offer_start, offer.offer_end, offer.time_zone)
        email, _name = _organizer(item)
        zone = ZoneInfo(offer.time_zone)
        local_first, local_last = first.astimezone(zone), last.astimezone(zone)
        # An offer that ends exactly at the next midnight still ends that day.
        to_midnight = local_last.time() == time() and (
            local_last.date() == local_first.date() + timedelta(days=1)
        )
        if local_first.date() != local_last.date() and not to_midnight:
            raise _refuse(422, "CALENDAR_OFFER_INVALID")
        proposed = await schedule._proposed_time(
            user_id=owner,
            date=local_first.date().isoformat(),
            time_zone=offer.time_zone,
            start_time=local_first.strftime("%H:%M"),
            end_time="24:00" if to_midnight else local_last.strftime("%H:%M"),
        )
        if proposed["conflicts"]:
            raise _refuse(409, "CALENDAR_HOLD_CONFLICT")
        if callable(getattr(calendar.connections, "calendar_accounts_status", None)):
            from hushh_mcp.services.google_calendar_booking import (
                board_booking_state,
                checked_accounts,
            )

            checked = await checked_accounts(calendar, owner)
            if len(checked) > 1:
                conflicts = await board_booking_state(
                    calendar,
                    user_id=owner,
                    plan={
                        "account_id": offer.account_id,
                        "checked_account_ids": checked,
                        "start_at": proposed["start_at"],
                        "end_at": proposed["end_at"],
                    },
                )
                if conflicts:
                    raise _refuse(409, "CALENDAR_HOLD_CONFLICT")
        binding = await schedule._read_binding(owner)
        holds = PodCalendarHolds(calendar=calendar, account=held.account_subject)
        hold = await holds.place(
            user_id=owner,
            invitation=offer.id,
            source_calendar_id=str(item["calendar_id"]),
            source_event_id=str(item["id"]),
            organizer_email=email,
            title=str(item.get("title") or "our meeting"),
            start_at=proposed["start_at"],
            end_at=proposed["end_at"],
            time_zone=offer.time_zone,
            binding=binding,
        )
        try:
            result = await schedule.respond_direct(
                user_id=owner,
                event_id=str(item["id"]),
                calendar_id=str(item["calendar_id"]),
                response_status="declined",
                time_zone=offer.time_zone,
                reason=offer.reason,
                expected_account_email=offer.expected_account_email,
            )
        except Exception:
            await _release_unoffered(holds, owner, hold, binding)
            raise
        if result.get("calendar") == "failed":
            # The decline did not happen, so nothing was offered. Do not keep the time.
            hold = await _release_unoffered(holds, owner, hold, binding)
        await _admit_act(door)
        await read_login(calendar.connections.require_current)
        return {
            "calendar": result.get("calendar"),
            "email": "not_sent",
            "calendar_error": result.get("calendar_error"),
            "email_error": None,
            "hold": hold,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _release_unoffered(
    holds: Any, owner: str, hold: dict[str, Any], binding: Any
) -> dict[str, Any]:
    try:
        released: dict[str, Any] = await holds.release(
            user_id=owner, hold_id=hold["hold_id"], reason="not_declined", binding=binding
        )
        return released
    except Exception:  # noqa: BLE001 - the owner is told the hold is still listed
        return hold


async def run_holds(read: HoldsRead, **door: Any) -> dict[str, Any]:
    """The owner's open holds, brought up to date: what is over is removed first."""
    from hushh_mcp.services.calendar_holds import hold_hours, holds_enabled
    from hushh_mcp.services.pod_calendar_holds import PodCalendarHolds

    owner = await _admit_act(door)
    calendar, schedule = _schedule(read.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        binding = await schedule._read_binding(owner)
        open_holds = await PodCalendarHolds(
            calendar=calendar, account=held.account_subject
        ).reconcile(user_id=owner, binding=binding)
        await _admit_act(door)
        await read_login(calendar.connections.require_current)
        return {"holds": open_holds, "hold_hours": hold_hours(), "enabled": holds_enabled()}
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_hold_release(release: HoldRelease, **door: Any) -> dict[str, Any]:
    """Take an offer back: remove the hold. The invitation itself still needs a reply."""
    from hushh_mcp.services.pod_calendar_holds import PodCalendarHolds

    owner = await _admit_act(door)
    calendar, schedule = _schedule(release.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        binding = await schedule._read_binding(owner)
        hold = await PodCalendarHolds(calendar=calendar, account=held.account_subject).release(
            user_id=owner, hold_id=release.hold_id, reason="withdrawn", binding=binding
        )
        await _admit_act(door)
        await read_login(calendar.connections.require_current)
        return {"hold": hold}
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _body(request: Request, model: type[BaseModel]) -> Any:
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > (65536 if model is InvitationBatch else _MAX_BODY):
            raise _refuse(413, "CALENDAR_WINDOW_INVALID")
    try:
        return model.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise _refuse(422, "CALENDAR_WINDOW_INVALID") from None


def _read_route(path: str, model: type[BaseModel], run: Any) -> None:
    async def handler(
        request: Request,
        x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
        authorization: str | None = Header(default=None),
    ) -> JSONResponse:
        door = await _door(x_consent_token, authorization)
        await _admit(door)
        body = await _body(request, model)
        return JSONResponse(await run(body, **door), headers=_HEADERS)

    handler.__name__ = "pod_" + path.strip("/").replace("/", "_").replace("-", "_")
    router.post(path)(limiter.limit(_READ_LIMIT)(handler))


def _act_route(path: str, model: type[BaseModel], run: Any) -> None:
    """An owner action: the owner's own held ``pod.act`` session, admitted before the body is read."""

    async def handler(
        request: Request,
        x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
        authorization: str | None = Header(default=None),
    ) -> JSONResponse:
        door = await owner_local_door(
            x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True
        )
        await _admit_act(door)
        body = await _body(request, model)
        return JSONResponse(await run(body, **door), headers=_HEADERS)

    handler.__name__ = "pod_" + path.strip("/").replace("/", "_").replace("-", "_")
    router.post(path)(limiter.limit(_ACTION_LIMIT)(handler))


_read_route("/calendar/invitations", InvitationList, run_invitations)
_read_route("/calendar/invitations/decision", InvitationDecision, run_invitation_decision)
_read_route("/calendar/invitations/day-view", InvitationDayView, run_invitation_day_view)
_read_route("/calendar/invitations/draft", InvitationDraft, run_invitation_draft)
_act_route("/actions/calendar/invitation-batch", InvitationBatch, run_invitation_batch)
_act_route("/actions/calendar/invitation-response", InvitationReply, run_invitation_reply)
_act_route("/actions/calendar/meeting-response", MeetingReply, run_meeting_reply)
_act_route("/actions/calendar/invitation-offer", InvitationOffer, run_invitation_offer)
_act_route("/actions/calendar/holds", HoldsRead, run_holds)
_act_route("/actions/calendar/holds/release", HoldRelease, run_hold_release)


__all__ = [
    "router",
    "run_hold_release",
    "run_holds",
    "run_invitation_day_view",
    "run_invitation_decision",
    "run_invitation_draft",
    "run_invitation_offer",
    "run_invitation_reply",
    "run_invitations",
]
