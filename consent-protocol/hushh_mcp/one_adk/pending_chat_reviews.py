"""Reopen active reviews for an unlocked owner. No replayable action enters history."""

from __future__ import annotations

import asyncio
import hmac
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

from hushh_mcp.one_adk import address_review as addresses
from hushh_mcp.one_adk.private_chat_state import read_private


def _address_rows(session: Any, current: str) -> dict[str, Any]:
    """The same saved choices can be displayed and opened only in this exchange."""
    from hushh_mcp.one_adk.person_lookup import search_scope

    held = read_private(session.state.get, addresses.ACTION)
    if not current or not isinstance(held, dict) or not 1 <= len(held) <= 5:
        return {}
    context = SimpleNamespace(
        state={
            **session.state,
            "hussh:user_id": session.user_id,
            "hussh:conversation_id": session.id,
        },
        session=session,
        invocation_id=current,
    )
    if search_scope(context) in {"connections", "mutuals"}:
        return {}
    expires = None
    for row in held.values():
        if (
            row["scope"] != [session.user_id, session.id, addresses.ACTION]
            or row["turn"] != current
            or row["expires"] <= addresses.now()
            or expires is not None
            and expires != row["expires"]
        ):
            return {}
        expires = row["expires"]
    return held


def address_snapshot(session: Any, owner: str, chat: str, handle: str) -> tuple[str, str] | None:
    """Bind a single tap to the latest visible answer and exact private choice."""
    current, live = _review_turns(session, owner, chat)
    row = _address_rows(session, current).get(handle)
    if not row:
        return None
    return current, addresses._digest(handle, live[current], row)


async def _address(session: Any, current: str) -> dict[str, Any] | None:
    choices = []
    grants: dict[str, tuple[str, ...]] = {}
    expires = None
    for handle, row in _address_rows(session, current).items():
        expires = row["expires"]
        source = row["source"]
        if source not in grants:
            grants[source] = await addresses.grant(session.user_id, source)
        if grants[source] and hmac.compare_digest(
            row["grant"], addresses._digest(handle, grants[source])
        ):
            choices.append({"id": handle, "hint": row["hint"]})
    slots = {"choices": choices, "expires": expires}
    if not addresses.valid(slots) or not expires or expires <= addresses.now():
        return None
    return {"actionId": addresses.ACTION, "slots": slots, "needsConfirmation": True}


async def _calendar(session: Any, turns: dict[str, str]) -> tuple[str, dict[str, Any]] | None:
    from hushh_mcp.agents.calendar import guest_review as guests
    from hushh_mcp.agents.calendar import tools
    from hushh_mcp.services import calendar_proposal_options as options
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService
    from hushh_mcp.services.pod_action_proposals import pod_action_proposals
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections

    context = SimpleNamespace(
        state={
            **session.state,
            "hussh:user_id": session.user_id,
            "hussh:conversation_id": session.id,
        },
        session=session,
    )
    review = guests.open_review(context, "create")
    if not review or review.get("turn") not in turns or not review.get("expires_at"):
        return None
    proposal = review["proposal_id"]
    account = review["account_id"]
    waiting = tools._waiting_cards(session.state)
    if not any(
        row.get("proposal_id") == proposal
        and row.get("account_id") == account
        and row.get("action") == "create"
        and row.get("conversation_id") == session.id
        and row.get("invocation_id") == review["turn"]
        for row in waiting
    ):
        return None
    expiry = datetime.fromisoformat(review["expires_at"])
    if expiry <= datetime.now(UTC):
        return None
    # The sealed log, never the transcript, supplies the plan. Peek does not claim it.
    saved = await pod_action_proposals().peek(
        proposal_id=proposal, owner_id=session.user_id, kind="calendar"
    )
    if not saved or saved.get("action") != "create" or not saved.get("credential_id"):
        return None
    plan = options.open_review_plan(action="create", plan=saved["plan"], client_review_contract=1)
    if (
        plan.get("chat_conversation_id") != session.id
        or (plan.get("account_id") or "default") != account
        or plan.get("linked_gmail_reply")
        or not plan.get("attendees")
    ):
        return None
    roster = guests.load_roster(context, "create")
    if not roster or roster.proposal_id != proposal or roster.pending_resolution:
        return None
    labels = {}
    if any(guest.source == "connection" for guest in roster.guests):
        from hushh_mcp.one_adk.person_lookup import active_connections

        rows = await active_connections(session.user_id, fresh=True)
        by_address = {str(row.get("email") or "").casefold(): row for row in rows or ()}
        if any(
            guest.source == "connection" and guest.email.casefold() not in by_address
            for guest in roster.guests
        ):
            return None
        labels = guests.connection_labels(roster.guests, by_address)
    connections = PodGoogleConnections(owner_user_id=session.user_id, account_id=account)
    grant = await connections.read_grant_binding(user_id=session.user_id, service="calendar")
    if (
        not grant
        or grant != tuple(plan.get("connection_binding") or ())
        or grant[2] != saved["credential_id"]
        or expiry <= datetime.now(UTC)
    ):
        return None
    GoogleCalendarService._check_attendee_grant(plan)
    GoogleCalendarService._check_mail_attendee_grant(session.user_id, plan)
    zone = review["display_zone"]
    event = tools._directive_event_fields(action="create", plan=plan)
    conflicts = plan.get("conflicts") or []
    directive = tools.proposal_card(
        action="create",
        plan=plan,
        proposal_id=proposal,
        expires_at=review["expires_at"],
        display_zone=zone,
        confirm_label="Schedule anyway" if conflicts else "Add to Calendar",
        summary=tools._proposal_summary(
            action="create", plan=plan, conflicts=conflicts, display_time_zone=zone
        ),
        guest_labels=labels,
        move_note=tools._opening_move_note(plan.get("opening_selection")),
        runs_now=False,
        event_fields=event,
        local_display=tools._local_proposal_display(
            action="create", plan=plan, event_fields=event, display_time_zone=zone
        ),
    )
    from hushh_mcp.one_adk.native_chat_output import _validate_client_directive

    validated = _validate_client_directive(directive, state_key="hussh:pending_directive:calendar")
    return (turns[review["turn"]], validated[1]) if validated else None


def _review_turns(session: Any, owner: str, chat: str) -> tuple[str, dict[str, str]]:
    if session.user_id != owner or session.id != chat or not owner or not chat:
        return "", {}
    turns: set[str] = set()
    answered: dict[str, str] = {}
    current = ""
    for event in session.events:
        if event.author == "user":
            current = event.invocation_id or ""
            if current:
                turns.add(current)
                answered.pop(current, None)
        elif (
            event.author == "one"
            and event.invocation_id in turns
            and not getattr(event, "partial", False)
            and getattr(event.content, "role", None) == "model"
            and any(part.text and not part.thought for part in event.content.parts or ())
        ):
            answered[event.invocation_id] = event.id
    live = {turn: source for turn, source in answered.items() if source and turn in turns}
    return (current if current in live else ""), live


async def active_reviews(session: Any, owner: str, chat: str) -> dict[str, Any]:
    """Only current, undeleted exchanges. A failed check must not take history down."""
    current, live = _review_turns(session, owner, chat)
    if not live:
        return {}

    async def optional(read: Any) -> Any:
        try:
            async with asyncio.timeout(2):
                return await read
        except Exception:  # noqa: BLE001 - stale, revoked or malformed reviews stay closed
            return None

    address, calendar = await asyncio.gather(
        optional(_address(session, current)),
        optional(_calendar(session, live)),
    )
    return {
        **({"address": address} if address else {}),
        **({"sourceId": calendar[0], "calendar": calendar[1]} if calendar else {}),
    }
