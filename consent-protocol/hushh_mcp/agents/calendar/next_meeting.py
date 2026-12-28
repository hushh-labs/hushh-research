"""The owner's next meeting, chosen by the server from the live clock.

One once picked a 7 PM meeting over a 9 AM one because the earlier had no guests. Here every
connected calendar is read, one rule picks (``calendar_event_facts.next_meeting``), and the
answer comes with the card that acts on it: Join once the owner has accepted, or the
invitation itself while it still waits for a reply.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.agents.calendar import tools as calendar
from hushh_mcp.agents.calendar.open_times import is_typed_chat
from hushh_mcp.agents.calendar.schedule_view import (
    BUTTONS_NEXT,
    meeting_brief,
    meeting_buttons,
    meeting_next,
)
from hushh_mcp.one_adk.event_guests import note_event_guests
from hushh_mcp.services.calendar_event_facts import event_span, next_meeting, own_reply
from hushh_mcp.services.calendar_time_zone import normalize_time_zone
from hushh_mcp.services.google_connection_service import GoogleConnectionError

logger = logging.getLogger(__name__)

# What a brief for one meeting reads besides. Private until schedule_view projects it.
_MEETING_FIELDS = (
    *calendar._DAY_FIELDS,
    "description",
    "location",
    "organizer",
    "conference_url",
    "conference_name",
)
_DAYS = 31
_EVENTS = 50
# The invitation's card is an extra. A slow one may never cost the owner the answer itself.
_CARD_SECONDS = 5.0


async def read_next_meeting(
    tool_context: ToolContext, *, prepare: bool, account_id: str | None, time_zone: str | None
) -> dict[str, Any]:
    """The owner's next meeting across their calendars, picked here and never by the model."""
    start_at, end_at = calendar._iso_window(tool_context, _DAYS, time_zone)

    async def read(user_id: str, service: Any, account: str) -> dict[str, Any]:
        tool_context.state[calendar.STATE_EVENTS_PAGE] = None
        tool_context.state[calendar.STATE_EVENT_OFFER] = None
        found = await calendar.read_account_event_facts(
            user_id,
            service,
            start_at=start_at,
            end_at=end_at,
            query=None,
            limit=_EVENTS,
            fields=_MEETING_FIELDS,
            only_account=account if account_id is not None else None,
        )
        ahead = next_meeting(found["events"], calendar._turn_now(tool_context))
        card = None
        if ahead:
            event = ahead[0]
            own = event["account_id"]
            theirs = (
                service
                if own == "default"
                else calendar._calendar_service(own, expected_email=event.get("account_email"))
            )
            binding = await calendar._read_binding(theirs, user_id)
            calendar._remember_offer(
                tool_context,
                key=calendar.STATE_EVENT_OFFER,
                kind="events",
                user_id=user_id,
                binding=binding,
                account_id=own,
                ids=[str(event.get("id") or "")],
            )
            note_event_guests(tool_context, user_id, {"event": event})
            card = await _invitation_card(
                tool_context, theirs, user_id, event, binding=binding, time_zone=time_zone
            )
        return _result(tool_context, found, ahead, prepare=prepare, card=card, time_zone=time_zone)

    def from_door(served: dict[str, Any]) -> dict[str, Any]:
        ahead = next_meeting(served.get("events") or (), calendar._turn_now(tool_context))
        return _result(tool_context, served, ahead, prepare=prepare, card=None, time_zone=time_zone)

    answer: dict[str, Any] = await calendar._run_calendar_read(
        tool_context,
        read,
        account_id=account_id or "default",
        display_time_zone=time_zone,
        served_result=from_door,
        calendar_read=lambda: {
            "operation": "events",
            "all_accounts": True,
            "start_at": start_at,
            "end_at": (
                datetime.fromisoformat(start_at.replace("Z", "+00:00")) + timedelta(days=2)
            ).isoformat(),
        },
    )
    return answer


def _result(
    tool_context: ToolContext,
    found: dict[str, Any],
    ahead: list[dict[str, Any]],
    *,
    prepare: bool,
    card: dict[str, Any] | None,
    time_zone: str | None,
) -> dict[str, Any]:
    checked = {
        "status": "ok",
        "checked_until": found.get("range_end"),
        "complete": found.get("complete") is True,
        **({"coverage_note": found["coverage_note"]} if found.get("coverage_note") else {}),
    }
    if not ahead:
        return {
            **checked,
            "next_meeting": None,
            "next_step": "Say there is no meeting up to checked_until. An all-day event is not a "
            "meeting."
            if checked["complete"]
            else "Say no meeting was found, that not everything up to checked_until could be "
            "checked, and which calendar was not. Never say there is none.",
        }
    zone = ZoneInfo(normalize_time_zone(calendar._declared_time_zone(tool_context, time_zone)))
    meeting = meeting_brief(ahead, now=calendar._turn_now(tool_context), zone=zone)
    typed = is_typed_chat(tool_context)
    steps = meeting_buttons(meeting, prepare=prepare, on_card=card is not None) if typed else []
    return {
        **checked,
        "next_meeting": {"ordinal": 1, **meeting},
        **({"directive": card} if card else {}),
        **({"next_steps": [{"label": words, "kind": "reply"} for words in steps]} if steps else {}),
        "next_step": meeting_next(prepare=prepare, typed=typed) + (BUTTONS_NEXT if steps else ""),
    }


async def _invitation_card(
    tool_context: ToolContext,
    service: Any,
    user_id: str,
    event: dict[str, Any],
    *,
    binding: tuple[str, ...] | None,
    time_zone: str | None,
) -> dict[str, Any] | None:
    """The one card that answers this invitation in chat, or None when it needs no answer."""
    chat, span = calendar._conversation_id(tool_context), event_span(event)
    if own_reply(event) != "needsAction" or not chat or span is None:
        return None
    if not is_typed_chat(tool_context):
        return None
    zone = normalize_time_zone(calendar._declared_time_zone(tool_context, time_zone))
    try:
        async with asyncio.timeout(_CARD_SECONDS):
            result = await service.invitations(
                user_id=user_id,
                time_zone=zone,
                start_at=span[0].isoformat(),
                end_at=span[1].isoformat(),
                selected_calendar_id="primary",
                selected_event_id=str(event.get("id") or ""),
            )
    except (GoogleConnectionError, TimeoutError) as exc:
        logger.info("calendar.next_invitation_unavailable error=%s", type(exc).__name__)
        return None  # The meeting is still named, with a button that opens the invitation.
    invited = next((one for one in result["events"] if one["id"] == event.get("id")), None)
    if invited is None or not invited.get("review_revision"):
        return None
    account = event["account_id"]
    directive = calendar._invitations_directive(result, account, zone, "all")
    directive["payload"]["review"] = calendar._sealed_review(
        user_id, chat, account, zone, result, [invited], binding
    )
    tool_context.state["hussh:pending_directive:calendar_invitations"] = directive
    shown: dict[str, Any] = calendar._directive_for_model(directive)
    return shown


__all__ = ["read_next_meeting"]
