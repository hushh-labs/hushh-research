"""Which connector tools One gets inside the owner's own agent, and who may call them.

The hub's Workspace tools refuse inside any pod: their owner check reads hub state
(``validate_first_party_owner_token``) and their credentials are hub rows. An agent in
the owner's own cloud holds its own Google logins instead, so here:

* :func:`pod_tool_owner` is the in-agent owner check every connector tool shares. The
  turn state is built by the agent's own chat route from a verified app session
  (``pod_agent_chat.trusted_state``): the owner's user id, the typed-chat surface and
  a request-scoped ``pod-session:`` token. A legacy hosted pod, the hub, a voice turn, or a
  state that does not carry all of these is refused;
* :func:`pod_connector_roster` is the tool list for supported private pods:
  Drive (read, write, reviewed share and trash), reviewed Gmail mailbox changes and
  owner-cloud Contacts. Each tool still checks its own login at call time and asks the owner to
  connect when it is missing, so the list never depends on what is connected yet.

Calendar keeps its existing tools, which call :func:`calendar_turn_refusal`
before any local read or proposal. The service adapter retains compatibility
facades for these tool admission helpers.
"""

from __future__ import annotations

from typing import Any, Optional

from hushh_mcp.services.pod_owner_cloud import (
    hosted_ace_runtime,
    owner_cloud_agent,
    pod_owner_user_id,
    private_pod_runtime,
)

_PROVIDERS = frozenset({"drive", "gmail", "contacts", "calendar"})


def workspace_unavailable_message(connector: str) -> str:
    return (
        f"I can’t check {connector} in this session. "
        "Open One in Confidential Sandbox or your own cloud to check access."
    )


def _workspace_connector_pod_runtime() -> bool:
    return bool(owner_cloud_agent() or hosted_ace_runtime())


async def pod_tool_owner(tool_context: Any, provider: str) -> Optional[str]:
    """The owner's user id when this call may use ``provider`` in this agent; else None."""
    from hushh_mcp.one_adk.request_secrets import _PREFIX as REQUEST_SECRET_PREFIX  # noqa: PLC0415
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret  # noqa: PLC0415
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX  # noqa: PLC0415

    if provider not in _PROVIDERS:
        return None
    if provider == "contacts":
        if not owner_cloud_agent():
            return None
    elif not _workspace_connector_pod_runtime():
        return None
    state = getattr(tool_context, "state", None)
    if state is None:
        return None
    if state.get("temp:one_execution_surface") == "scheduled_task":
        from hushh_mcp.services.pod_scheduled_authority import scheduled_tool_owner

        owner = await scheduled_tool_owner(tool_context)
        return owner if owner == pod_owner_user_id() else None
    if state.get("temp:one_execution_surface") != "typed_chat":
        return None
    owner = str(state.get("hussh:user_id") or "").strip()
    if not owner or getattr(tool_context, "user_id", None) != owner:
        return None
    if owner != pod_owner_user_id():
        return None
    reference = str(state.get("hussh:consent_token") or "")
    if not reference.startswith(REQUEST_SECRET_PREFIX):
        return None  # the route only ever stores a request-scoped reference here
    try:
        token = str(resolve_request_secret(reference) or "")
    except Exception:  # noqa: BLE001 - an expired or foreign reference is simply no owner
        return None
    return owner if token.startswith(LOCAL_TOKEN_PREFIX) else None


def calendar_reads_via_door() -> bool:
    """The legacy pod door excludes private placements, even with missing keys."""
    from hushh_mcp.runtime_settings import pod_mode  # noqa: PLC0415

    return pod_mode() and not private_pod_runtime()


async def calendar_turn_refusal(tool_context: Any) -> Optional[dict[str, Any]]:
    """Refuse a local Calendar call outside the owner's own verified chat."""
    if private_pod_runtime() and not _workspace_connector_pod_runtime():
        return {
            "status": "failed",
            "reason": "hosted_pod_unavailable",
            "message": workspace_unavailable_message("Google Calendar"),
        }
    if not _workspace_connector_pod_runtime():
        return None
    if await pod_tool_owner(tool_context, "calendar") is None:
        return {
            "status": "failed",
            "message": "Ask about your calendar in your own chat with your agent.",
        }
    return None


async def _has_private_booking_grant(owner: str) -> bool | None:
    """Read current private grant evidence for guidance. This does not authorize public links."""
    from hushh_mcp.services import pod_connector_credentials as credentials

    if not owner or owner != pod_owner_user_id():
        return None
    try:
        if not await credentials.ensure_loaded():
            return None
        accounts = credentials.connector_account_credentials("calendar", include_hub_bridge=False)
    except credentials.ConnectorCredentialsUnavailable:
        return None
    return any(
        credentials.connector_permissions(item)["capabilities"]["manage"] for item in accounts
    )


async def calendar_booking_request(owner, query, *, require_private=False):
    """The signed serving pod may inspect or stage. Firebase owns confirmation."""
    import asyncio

    from hushh_mcp.services.calendar_booking_links import BookingLinks
    from hushh_mcp.services.calendar_booking_store import refusal
    from hushh_mcp.services.calendar_link_provider import (
        no_eligible_account,
        scheduling_permission_required,
    )
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    if not private_pod_runtime() and not _workspace_connector_pod_runtime():
        return await BookingLinks().owner(owner, query)

    unavailable = refusal(
        "calendar_booking_unavailable",
        "One couldn’t verify Calendar access for booking links. Try again later.",
        503,
    )
    if not PodGoogleConnections._hosted_ace_brokered():
        raise refusal(
            "calendar_booking_unavailable",
            "Booking links are unavailable in this Calendar setup.",
            503,
        )

    async def relay(inventory=None):
        response = await asyncio.to_thread(
            PodHubClient().post,
            "/api/one/google/pod-access-token",
            json={
                "action": "calendar_review",
                "service": "calendar",
                "calendar_review": query.model_dump(mode="json", exclude_unset=True),
                **({"private_inventory": inventory} if inventory is not None else {}),
            },
        )
        return response, response.json()

    async def private_inventory():
        from hushh_mcp.services.calendar_pod_booking import PrivateCalendarProvider

        return await PrivateCalendarProvider(owner).inventory(owner)

    try:
        response, body = await relay(await private_inventory() if require_private else None)
        if response.status_code == 200 and isinstance(body.get("data"), dict):
            if "private_review_required" not in body["data"]:
                return body["data"]
            if require_private or query.action not in {"workspace", "review"} or query.schedule:
                raise unavailable
            # The Hub's discovery response has not staged or published a link.
            # Only the already-admitted owner Chat turn can supply local inventory.
            response, body = await relay(await private_inventory())
            if response.status_code == 200 and isinstance(body.get("data"), dict):
                if "private_review_required" in body["data"]:
                    raise unavailable
                return body["data"]
        detail = body.get("detail")
        code = detail.get("code") if isinstance(detail, dict) else None
    except Exception:
        raise unavailable from None
    if (response.status_code, code) in {
        (403, "calendar_permission_required"),
        (409, "calendar_no_eligible_account"),
    }:
        private_grant = await _has_private_booking_grant(owner)
        if private_grant:
            raise refusal(
                "calendar_booking_custody_unavailable",
                "A writable Google Calendar is connected to your private agent. Its connection "
                "is unavailable to the public booking service.",
                409,
            )
        if private_grant is False:
            if code == "calendar_permission_required":
                raise scheduling_permission_required()
            raise no_eligible_account()
    if response.status_code == 403 and code == "calendar_booking_coverage_required":
        raise refusal(
            code, "Booking links need availability access to every selected conflict calendar.", 403
        )

    raise unavailable


def pod_connector_roster() -> list[Any]:
    """One's connector tools in an owner-cloud pod or activated Personal Sandbox."""
    if not _workspace_connector_pod_runtime():
        return []
    from hushh_mcp.agents.email.chat_tools import GMAIL_CHAT_TOOLS
    from hushh_mcp.agents.email.mailbox_tools import (
        propose_gmail_mailbox_change,
        propose_gmail_todo,
    )
    from hushh_mcp.agents.email.workspace_tools import GMAIL_WORKSPACE_TOOLS
    from hushh_mcp.one_adk.drive_tools import discover_google_drive_tools, read_google_drive
    from hushh_mcp.one_adk.drive_write_tools import (
        comment_on_drive_file,
        copy_drive_file,
        create_drive_file,
        move_drive_file,
        propose_drive_file_share,
        propose_drive_file_trash,
    )

    tools: list[Any] = [
        discover_google_drive_tools,
        read_google_drive,
        create_drive_file,
        copy_drive_file,
        move_drive_file,
        comment_on_drive_file,
        propose_drive_file_share,
        propose_drive_file_trash,
        *GMAIL_CHAT_TOOLS,
        *GMAIL_WORKSPACE_TOOLS,
        propose_gmail_mailbox_change,
        propose_gmail_todo,
    ]
    if owner_cloud_agent():
        from hushh_mcp.one_adk.contacts_tool import search_my_contacts

        tools.append(search_my_contacts)
    return tools


__all__ = [
    "calendar_reads_via_door",
    "calendar_turn_refusal",
    "owner_cloud_agent",
    "pod_connector_roster",
    "pod_tool_owner",
]
