"""A pointer to the last visible work, scoped to one encrypted typed conversation.

Selection and grants remain in the source tools. The root sees only a domain and
a count, never provider identifiers, message text or a new grant.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from hushh_mcp.one_adk.people_reply import outcome
from hushh_mcp.one_adk.private_chat_state import read_private, write_private

_FRAME = "held_task"
_DOMAINS = {
    "gmail_search_mail": "mail_brief",
    "gmail_list_needs_reply": "mail_brief",
    "gmail_read_thread": "mail_brief",
    "ask_email_agent": "mail_brief",
    "read_my_day": "day_brief",
    "list_my_connections": "person_connect",
    "propose_calendar_event": "calendar_proposal",
    "propose_calendar_reschedule": "calendar_proposal",
}
_TTL = 3600


def _binding(get: Callable[[str], Any]) -> list[str]:
    return [str(get(k) or "") for k in ("hussh:user_id", "hussh:conversation_id")]


def _offer(get: Callable[[str], Any]) -> Any:
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    owner, chat = _binding(get)
    return current_mail_read_offer(
        get("hussh:mail_read_offer"), owner_id=owner, conversation_id=chat
    )


def record_task(context: Any, name: str, result: Any) -> None:
    """A successful owner-scoped observation supersedes the previous topic."""
    state = context.state
    fact = outcome(name, result)
    domain = "person_connect" if fact else _DOMAINS.get(name)
    if not domain or not isinstance(result, dict) or not all(binding := _binding(state.get)):
        return
    if state.get("temp:one_execution_surface") != "typed_chat":
        return
    status = result.get("status")
    if status in ("connection_changed", "source_changed", "reconnect_required", "connect_required"):
        write_private(state, _FRAME, None)
        return
    if status not in ("ok", "input_required", "confirmation_required", "no_match"):
        return
    if domain == "person_connect" and not result.get("people"):
        return
    offer = _offer(state.get) if domain == "mail_brief" else None
    # No provider identifiers are copied into the pointer. A later selection
    # invalidates it even when the underlying mailbox has not changed.
    write_private(
        state,
        _FRAME,
        {
            "binding": binding,
            "active_domain": domain,
            "expires_at": time.time() + _TTL,
            "offer_ms": offer.created_at_ms if offer else None,
            "turn": str(getattr(context, "invocation_id", "") or ""),
            **({"outcome": fact} if fact else {}),
        },
    )


def held_task(get: Callable[[str], Any]) -> dict[str, Any] | None:
    """Resolve a bounded view of the original receipts. This never authorizes action."""
    if get("temp:one_execution_surface") != "typed_chat":
        return None
    frame = read_private(get, _FRAME)
    binding = _binding(get)
    now = time.time()
    if not isinstance(frame, dict) or not all(binding) or frame.get("binding") != binding:
        return None
    expiry = frame.get("expires_at")
    if not isinstance(expiry, (int, float)) or not now < expiry <= now + _TTL + 5:
        return None
    domain = frame.get("active_domain")
    if domain not in tuple(_DOMAINS.values()):
        return None
    view: dict[str, Any] = {"active_domain": domain, "shown_entity_ids": [], "constraints": {}}
    if domain == "mail_brief" and frame.get("offer_ms"):
        offer = _offer(get)
        if not offer or frame["offer_ms"] != offer.created_at_ms:
            return None
        view["shown_entity_ids"] = [
            {
                "ordinal": offer.selected_ordinal
                if len(offer.message_ids) == 1 and offer.selected_ordinal
                else index,
                "message_id": message_id,
                "thread_id": offer.thread_id_at(index),
                "account_id": offer.account_id_at(index) or offer.account,
            }
            for index, message_id in enumerate(offer.message_ids, 1)
        ]
    if domain == "calendar_proposal":
        from hushh_mcp.agents.calendar.guest_review import saved_rosters

        rosters = saved_rosters(get)
        if not rosters:
            return None
        latest = rosters[-1]
        view.update(
            resolved_guests=latest.active,
            pending_guests=latest.pending_resolution,
            proposed_window=latest.draft,
        )
    plan = read_private(get, "turn_plan")
    if (
        isinstance(plan, dict)
        and plan.get("binding") == binding
        and isinstance(plan.get("expires_at"), (int, float))
        and plan["expires_at"] > now
        and isinstance(plan.get("constraints"), dict)
        and plan["constraints"].get("draft_only") is True
    ):
        view["constraints"] = {"draft_only": True}
    return view


def routing_hint(get: Callable[[str], Any], *, has_people: bool) -> str:
    """Tier 3 only. The model resolves meaning before it chooses a tool."""
    task = held_task(get)
    if task is None or (task["active_domain"] == "person_connect" and not has_people):
        return ""
    domain = task["active_domain"]
    count = len(task["shown_entity_ids"])
    hint = {
        "mail_brief": (
            "Follow-ups about these items, including what can wait or is done or stale, "
            "belong to Mail. Use ask_email_agent with the previous list, never Goals."
            + (
                f" {count} mail selections are held."
                if count
                else " Verify the list before choosing an item."
            )
        ),
        "day_brief": "Keep the separate Mail, Calendar and task sources of this day brief.",
        "person_connect": "Continue the named people lookup within the owner's search limits.",
        "calendar_proposal": "Keep the meeting time and every other guest on a guest correction.",
    }[domain]
    if task["constraints"].get("draft_only"):
        hint += " Draft only. Do not offer sending."
    return f"\n\nActive task ({domain}). {hint} An explicit change of topic wins."
