"""The reverse of a Calendar change, prepared the moment that change succeeds.

Undo is an ordinary sealed proposal: single use, short-lived, and tied to the same owner, account
and login. Nothing runs until the owner taps it, and it runs only while the event is still the
way the change left it.
"""

from __future__ import annotations

import hashlib
import json
import logging
from typing import TYPE_CHECKING, Any

from hushh_mcp.one_adk.capability_contract import (
    CardAffordances,
    ConfirmationPolicy,
    DispatchState,
    ExternalDispatchClass,
    PrivacyScope,
    ReversibleUntil,
    SettledExecutionState,
    ToolCapability,
    resolve_card_affordances,
    resolve_tool_capability,
)
from hushh_mcp.services import calendar_guest_notice as guest_notice
from hushh_mcp.services import calendar_proposal_options as options
from hushh_mcp.services import google_calendar_booking as booking
from hushh_mcp.services.google_connection_service import GoogleConnectionError

if TYPE_CHECKING:
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService

logger = logging.getLogger(__name__)

_TEXT_LIMITS = {"summary": 512, "description": 8000, "location": 1024}
# What a new copy of a cancelled event must keep, besides its reviewed details.
_KEPT_FIELDS = ("visibility", "transparency", "colorId", "reminders")
_ACTION_TOOL_NAMES = {
    "create": "propose_calendar_event",
    "reschedule": "propose_calendar_reschedule",
    "cancel": "propose_calendar_cancellation",
}
_PRIVATE_SELF_SAVE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.ALWAYS,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
)
_NON_REVERSIBLE_PRIVATE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.NOT_REVERSIBLE,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
)


def _mapping(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _guests(event: dict[str, Any]) -> list[str]:
    return [
        str(item["email"]).strip().lower()
        for item in event.get("attendees") or []
        if isinstance(item, dict) and item.get("email") and item.get("self") is not True
    ]


def _plan_has_guests(plan: dict[str, Any]) -> bool:
    return any(bool(plan.get(key)) for key in ("attendees", "add_attendees", "remove_attendees"))


def is_proven_guestless_outcome(
    action: str, *, before: dict[str, Any] | None, after: dict[str, Any] | None
) -> bool:
    """Whether the Google-returned event(s) prove a private self-save with zero guests.

    Uses the event as Google returned it, never the proposal alone:
    - ``create`` checks ``after`` (the event Google returned after insert/reconcile).
    - ``reschedule`` checks both ``before`` and ``after`` returned by Google.
    - ``cancel`` checks ``before`` (Google DELETE returns an empty 204 body).
    Any guest, or guests unknown, returns ``False``.
    """
    if action == "create":
        return guest_notice.event_guest_status(after) == "guestless"
    if action == "cancel":
        return guest_notice.event_guest_status(before) == "guestless"
    if action == "reschedule":
        return (
            guest_notice.event_guest_status(before) == "guestless"
            and guest_notice.event_guest_status(after) == "guestless"
        )
    return False


def _conference_kind(event: dict[str, Any]) -> str | None:
    conference = _mapping(event.get("conferenceData"))
    solution = _mapping(_mapping(conference.get("conferenceSolution")).get("key"))
    request = _mapping(_mapping(conference.get("createRequest")).get("conferenceSolutionKey"))
    kind = solution.get("type") or request.get("type")
    if kind:
        return str(kind)
    if event.get("hangoutLink"):
        return "hangoutsMeet"
    return "other" if conference else None


def can_be_undone(action: str, plan: dict[str, Any], event: dict[str, Any] | None) -> bool:
    """Whether the reverse would really put things back without reversing guest mail.

    ``event`` is the Google-returned event (``None`` only before ``create`` executes).
    Any guest, planned guest, or unknown guests means no Undo.
    """
    if action == "create":
        if _plan_has_guests(plan):
            return False
        if event is not None:
            return guest_notice.event_guest_status(event) == "guestless"
        return True
    if guest_notice.event_guest_status(event) != "guestless":
        return False
    event = event or {}
    if any(len(str(event.get(field) or "")) > limit for field, limit in _TEXT_LIMITS.items()):
        return False
    if action == "reschedule":
        if _plan_has_guests(plan):
            return False
        # A Meet link cannot be taken off again, and an event with no title has none to restore.
        return not plan.get("add_meet_link") and bool(event.get("summary") or "title" not in plan)
    return (
        (plan.get("calendar_id") or "primary") == "primary"
        and _mapping(event.get("organizer")).get("self") is True
        and event.get("eventType") in (None, "default")
        and not event.get("recurrence")
        and not event.get("attachments")
        and not event.get("attendeesOmitted")
        and _conference_kind(event) in (None, "hangoutsMeet")
    )


def _settled_without_dispatch_state() -> DispatchState:
    """Return the non-UNKNOWN settled state for a confirmed save that sent no guest email.

    Uses ``DispatchState.NOT_ATTEMPTED`` when present in the Core Capability Contract so
    ``allow_undo`` stays ``False`` without ever triggering ``"Checking status"``. Falls
    back to ``DispatchState.HELD`` (paired with a ``NOT_REVERSIBLE`` capability) on the
    3-state enum before Lane 1 merges. ``DispatchState.UNKNOWN`` is reserved strictly for
    a write with no answer / indeterminate outcome.
    """
    return getattr(DispatchState, "NOT_ATTEMPTED", DispatchState.HELD)


def settled_execution_affordances(
    *,
    action: str,
    plan: dict[str, Any],
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    dispatched_to_guests: bool = False,
) -> tuple[CardAffordances, DispatchState]:
    """Derive post-execution card affordances strictly via the Core Capability Contract.

    A proven guestless private self-save resolves with ``NONE`` + ``ALWAYS`` so Undo stays
    allowed. A guest event where mail was dispatched resolves with ``DispatchState.SENT``.
    A confirmed save with guests (or unproven guest presence) that did NOT dispatch guest
    mail resolves as non-reversible with a settled non-``UNKNOWN`` state (never
    ``DispatchState.UNKNOWN``), keeping ``allow_undo=False`` and reserving
    ``DispatchState.UNKNOWN`` strictly for writes with no answer.
    """
    proven_guestless = not dispatched_to_guests and is_proven_guestless_outcome(
        action, before=before, after=after
    )
    if not proven_guestless:
        base_capability = resolve_tool_capability(_ACTION_TOOL_NAMES.get(action, ""))
        if dispatched_to_guests:
            capability = base_capability
            dispatch_state = DispatchState.SENT
        else:
            # The write succeeded and Google returned a settled event, so this is NOT an
            # indeterminate outcome. Reserve DispatchState.UNKNOWN for writes with no answer;
            # forbid Undo via NOT_REVERSIBLE + a settled non-UNKNOWN dispatch state.
            capability = ToolCapability(
                external_dispatch_class=base_capability.external_dispatch_class,
                reversible_until=ReversibleUntil.NOT_REVERSIBLE,
                default_privacy_scope=base_capability.default_privacy_scope,
                required_clarifications=base_capability.required_clarifications,
                confirmation_policy=base_capability.confirmation_policy,
            )
            dispatch_state = _settled_without_dispatch_state()
        return (
            resolve_card_affordances(
                capability,
                SettledExecutionState(executed=True, dispatch_state=dispatch_state),
            ),
            dispatch_state,
        )

    reversibility_event = after if action == "create" else before
    can_offer = (
        bool(plan.get("offer_undo"))
        and not is_undo(plan)
        and not plan.get("linked_gmail_reply")
        and before != after
        and can_be_undone(action, plan, reversibility_event)
    )
    capability = _PRIVATE_SELF_SAVE_CAPABILITY if can_offer else _NON_REVERSIBLE_PRIVATE_CAPABILITY
    dispatch_state = DispatchState.HELD
    return (
        resolve_card_affordances(
            capability,
            SettledExecutionState(executed=True, dispatch_state=dispatch_state),
        ),
        dispatch_state,
    )


def reject_guest_undo(
    action: str, plan: dict[str, Any], *, current: dict[str, Any] | None = None
) -> None:
    """Reject stale or guest-notifying Undo proposals before writing to Google."""
    if not is_undo(plan):
        return
    if (
        bool(plan.get("send_updates"))
        or _plan_has_guests(plan)
        or (current is not None and guest_notice.event_guest_status(current) != "guestless")
    ):
        raise GoogleConnectionError(
            "This event involved guests, so it can no longer be undone.",
            status_code=409,
            reason_code="calendar_undo_not_allowed",
        )


def _state_of(event: dict[str, Any]) -> str:
    """What the owner would see. Google also edits an event itself, for example to add its Meet
    link, so its version tag alone would refuse an Undo nobody else got in the way of."""
    try:
        times = [booking._event_time(event[key]).isoformat() for key in ("start", "end")]
    except (KeyError, TypeError, ValueError):
        raise _changed() from None
    fields = [
        event.get("id"),
        event.get("status") == "cancelled",
        times,
        [str(event.get(key) or "") for key in _TEXT_LIMITS],
        sorted(_guests(event)),
        sorted(event.get("recurrence") or []),
    ]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def _changed() -> GoogleConnectionError:
    return GoogleConnectionError(
        "This event changed after that, so nothing was undone.",
        status_code=409,
        reason_code="calendar_undo_out_of_date",
    )


def is_undo(plan: dict[str, Any]) -> bool:
    return bool(plan.get("undo_of"))


def require_unchanged(plan: dict[str, Any], event: dict[str, Any]) -> None:
    if _state_of(event) != plan.get("undo_state"):
        raise _changed()


def _window(event: dict[str, Any], zone: str) -> dict[str, Any]:
    start, end = _mapping(event.get("start")), _mapping(event.get("end"))
    if start.get("date"):
        window = options.all_day_window(start["date"], end.get("date"), zone)
        return {"start_at": window["start_at"], "end_at": window["end_at"]}
    return {"start_at": start.get("dateTime"), "end_at": end.get("dateTime")}


def _reverse(
    action: str, plan: dict[str, Any], before: dict[str, Any], after: dict[str, Any]
) -> tuple[str, dict[str, Any]]:
    target = booking.target_fields(plan)
    if action == "create":
        return "cancel", {
            **target,
            "event_id": after["id"],
            "send_updates": False,
        }
    start = _mapping(before.get("start"))
    zone = str(start.get("timeZone") or plan.get("time_zone") or "UTC")
    if action == "cancel":
        dates = (
            {"start_date": start["date"], "end_date": _mapping(before.get("end")).get("date")}
            if start.get("date")
            else _window(before, zone)
        )
        return "create", {
            "account_id": target["account_id"],
            "calendar_id": "primary",
            "title": before.get("summary") or "Untitled event",
            "description": before.get("description") or "",
            "location": before.get("location") or "",
            "attendees": [],
            "time_zone": zone,
            "send_updates": False,
            **dates,
        }
    payload: dict[str, Any] = {
        **target,
        "event_id": before["id"],
        "time_zone": zone,
        "send_updates": False,
        **_window(before, zone),
    }
    for field, source in (("summary", "title"), ("description",) * 2, ("location",) * 2):
        if (before.get(field) or "") != (after.get(field) or ""):
            payload[source] = before.get(field) or ""
    return "reschedule", payload


async def prepare_undo(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    proposal_id: str,
    action: str,
    plan: dict[str, Any],
    before: dict[str, Any] | None,
    after: dict[str, Any],
    dispatched_to_guests: bool = False,
) -> dict[str, Any] | None:
    """The one-tap way back for proven guestless private saves, or None.

    A change that worked never fails because of this.
    """
    affordances, _ = settled_execution_affordances(
        action=action,
        plan=plan,
        before=before,
        after=after,
        dispatched_to_guests=dispatched_to_guests,
    )
    if not affordances.allow_undo:
        return None
    try:
        before = before or {}
        reverse, payload = _reverse(action, plan, before, after)
        undo = calendar._validate_plan(action=reverse, payload=payload)
        undo |= {"connection_binding": list(plan["connection_binding"]), "undo_of": proposal_id}
        if reverse == "create":
            undo["conflicts"] = []
            undo["meeting_type"] = "google_meet" if _conference_kind(before) else "phone"
            undo["kept_fields"] = {key: before[key] for key in _KEPT_FIELDS if before.get(key)}
        else:
            booking.review_event(undo, after)
            undo["undo_state"] = _state_of(after)
            undo["current_event"] = calendar._event_summary(after)
            if reverse == "reschedule":
                calendar._stage_reschedule(undo, after)
                if "reminders" in plan and isinstance(before.get("reminders"), dict):
                    undo["reminders"] = before["reminders"]
        undo_id, expires_at = await calendar.proposals.issue(
            user_id=user_id,
            action=reverse,
            plan=options.seal_review_plan(action=reverse, plan=undo),
            expected_etag=str(after.get("etag") or "") or None,
        )
    except Exception as exc:  # noqa: BLE001 - the change itself already succeeded
        logger.warning("calendar_undo outcome=unavailable reason=%s", type(exc).__name__)
        return None
    return {
        "proposal_id": undo_id,
        "action": reverse,
        "expires_at": expires_at.isoformat(),
        "tells_guests": False,
    }


__all__ = [
    "can_be_undone",
    "is_proven_guestless_outcome",
    "is_undo",
    "prepare_undo",
    "reject_guest_undo",
    "require_unchanged",
    "settled_execution_affordances",
]
