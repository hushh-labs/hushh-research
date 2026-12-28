"""How much approval each chat action needs. The server's copy of the app's list.

``hushh-webapp/lib/agent/approval-policy.ts`` is the list people edit. A backend test reads it
and fails when this copy differs.

- Auto-execute: runs when the owner asks for it in their own typed message.
- Smart approval: one tap, or the owner says so in their own words (``card_answer.py``). Some
  kinds can be allowed every time.
- Anything else, listed or not, needs a tap.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Final, Literal

ApprovalTier = Literal["auto_execute", "smart_approval", "strict_tap_only"]

AUTO_EXECUTE_ACTIONS: Final = frozenset(
    {
        # Chat and app preferences, each with its own Undo or a one-tap way back.
        "chat.start_new",
        "chat.switch_conversation",
        "chat.rename_conversation",
        "preferences.set_theme",
        "preferences.set_accent_color",
        "preferences.set_agent_name",
        "preferences.set_reasoning_trace",
        "preferences.set_queue_while_replying",
        # The owner's own records.
        "pkm.add",
        "core_files.apply_edit",
        "tasks.create",
        "tasks.complete",
        "tasks.reschedule",
        "tasks.remove",
        "feed.dismiss_item",
        "finance.review_portfolio_import",
        "finance.commit_portfolio_artifact",
        "analysis.confirm_preview",
        "profile.gmail.sync_now",
        "profile.update_display_name",
        "profile.payouts.test_redeem",
        # Location records and check-outs that only the owner sees.
        "location.set_circle_kind",
        "location.rename_circle",
        "location.save_current_location",
        "location.delete_saved_location",
        "location.checkout_nearby",
        # Ends or withdraws access. Nobody learns anything new.
        "location.stop_share",
        "location.decline_request",
        "location.remove_from_circle",
        "location.leave_circle",
        "location.decline_circle_invite",
        "location.revoke_public_link",
        "connect.cancel_request",
        "connect.reject_request",
        "connect.remove_connection",
        "people.profile.cancel_connection_request",
        "people.profile.remove_connection",
        "consent.deny",
        "consent.revoke",
        "consent.cancel_request",
    }
)

# Action to the standing-permission group it belongs to.
SMART_APPROVAL_ACTIONS: Final[dict[str, str]] = {
    "connect.send_request": "connect_requests",
    "people.profile.connect": "connect_requests",
    "connect.accept_request": "connection_accepts",
    "messages.send_direct": "direct_messages",
    "circle_chat.send": "circle_messages",
    "advisor_reviews.create": "advisor_messages",
    "profile.support.submit_message": "support_messages",
    "location.send_request": "location_requests",
    "consent.request": "info_requests",
    "ria.client_workspace.request_access": "info_requests",
    "location.add_emergency_contact": "emergency_contacts",
}

# Answers to a connection that chat can carry out itself, without opening Connect. The app
# finds the person in the owner's own requests and connections, and asks when two match.
CHAT_CONNECTION_ACTIONS: Final = frozenset(
    {
        "connect.accept_request",
        "connect.cancel_request",
        "connect.reject_request",
        "connect.remove_connection",
    }
)

# Location card actions that only end or reduce what others can see.
AUTO_EXECUTE_LOCATION_ACTIONS: Final = frozenset(
    {
        "stop",
        "decline",
        "withdraw_request",
        "disable_auto_approve",
        "pause_updates",
        "checkout_nearby",
    }
)

# The kinds "Always allow" may cover. Nothing that needs a tap is ever in here.
ALWAYS_ALLOW_CATEGORIES: Final = frozenset(
    {"connect_requests", "info_requests", "location_requests", "direct_messages"}
)


CHAT_REQUEST_ACTIONS: Final = frozenset(
    {"connect.cancel_request", "connect.reject_request", "connect.accept_request"}
)


def _reduces_access(action_id: str, slots: Mapping[str, Any]) -> bool:
    """Whether a setting that can go either way is being turned down by this request."""
    if action_id in {"location.set_sharing_enabled", "location.set_auto_share"}:
        enabled = slots.get("enabled")
        return enabled is False or enabled in {"off", "false"}
    if action_id == "location.set_precision":
        return slots.get("precision") in {"approximate", "city"}
    # A new end time needs the current one to compare with, which only the app has.
    return False


def approval_tier(action_id: str, slots: Mapping[str, Any] | None = None) -> ApprovalTier:
    if action_id in AUTO_EXECUTE_ACTIONS or _reduces_access(action_id, slots or {}):
        return "auto_execute"
    return "smart_approval" if action_id in SMART_APPROVAL_ACTIONS else "strict_tap_only"


def _settings(context: Any) -> dict[str, Any]:
    from hushh_mcp.one_adk.state_keys import STATE_VOICE_CONTEXT

    screen = context.state.get(STATE_VOICE_CONTEXT)
    settings = screen.get("voice_settings") if isinstance(screen, dict) else None
    return settings if isinstance(settings, dict) else {}


def wants_taps(context: Any) -> bool:
    """The owner's own "tap to confirm" setting. It wins over every tier."""
    return _settings(context).get("require_tap_confirmation") is True


def runs_when_asked(context: Any, action_id: str, slots: Mapping[str, Any] | None = None) -> bool:
    """True when this request needs no question at all.

    The action has to be in the auto-execute tier, and the request has to be the owner's own
    typed words. After One has read an email, a document or anything else the owner did not
    write, the request could be that text's idea, so the card stays.
    """
    from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted

    return (
        approval_tier(action_id, slots) == "auto_execute"
        and not wants_taps(context)
        and owner_typed_turn_untainted(context)
    )


def location_runs_when_asked(
    context: Any,
    action: str,
    *,
    stop_all: bool = False,
    circle_op: str | None = None,
    place_op: str | None = None,
    precision: str | None = None,
    sharing_off: bool = False,
    has_people: bool = False,
    keeps_history: bool = True,
) -> bool:
    """The same rule for a Location card, which carries its own action names.

    Only what ends or reduces access, or changes the owner's own records. Adding someone to a
    circle shows them more, so it needs a tap, and so does creating one with people in it.
    """
    from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted

    if action == "manage_settings":
        auto = keeps_history and (
            sharing_off if precision is None else precision in {"approximate", "city"}
        )
    elif action == "manage_circles":
        auto = circle_op in {"remove", "rename"} or (circle_op == "create" and not has_people)
    elif action == "manage_places":
        auto = place_op == "delete"
    elif action == "manage_links":
        auto = stop_all
    else:
        # The app compares the new end time with the current one and asks unless it is sooner.
        auto = action in AUTO_EXECUTE_LOCATION_ACTIONS or action == "set_duration"
    return auto and not wants_taps(context) and owner_typed_turn_untainted(context)


def personal_event_runs_when_asked(context: Any) -> bool:
    """A new Calendar event with no guests. The caller checks that it emails nobody."""
    from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted

    return not wants_taps(context) and owner_typed_turn_untainted(context)


def always_allowed(context: Any, action_id: str) -> bool:
    """Whether the owner's "Always allow" covers this request.

    Only the pod admission layer sets this turn-local list. Neither a screen snapshot nor
    a previous turn can authorize a new request.
    """
    from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted

    category = SMART_APPROVAL_ACTIONS.get(action_id)
    return (
        category in ALWAYS_ALLOW_CATEGORIES
        and category in (context.state.get("temp:one_verified_approvals") or ())
        and not wants_taps(context)
        and owner_typed_turn_untainted(context)
    )


def runs_note(label: str) -> str:
    """What One is told when an action runs without a question.

    The app runs it after the reply, so the reply may not claim it already happened. The app
    then adds its own line with what really happened.
    """
    return (
        f"The app does this when your reply finishes: {label}. Say in a few words that you are "
        "doing it now. Do not say it is done, do not ask, and do not call this again. The app "
        "adds the result under your reply."
    )


def approval_note(action_id: str, label: str, *, tap_only: bool = False) -> str:
    """How the owner can approve a waiting card, said the same way everywhere."""
    if tap_only or approval_tier(action_id) == "strict_tap_only":
        return f"Only a tap on {label} approves this. A typed yes does not."
    return f"The owner can tap {label} or say so in their own words."
