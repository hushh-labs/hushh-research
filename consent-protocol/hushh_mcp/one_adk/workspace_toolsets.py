"""Connection-gated ADK 2.15 ``BaseToolset`` wrappers for Google Workspace domains.

Exposing flat Gmail, Calendar, Drive, and Contacts function declarations on every
turn ships ~10k-14k tokens of unreachable tool schemas for owners who have not
connected those services, and ~5.7k tokens of unconditionally blocked Calendar
schemas inside legacy hussh-hosted pods.

Each domain ``BaseToolset`` preserves exact existing tool names, schemas, and
call-time security boundaries while emitting **zero** declarations whenever:
- the runtime is a legacy hussh-hosted pod where Workspace OAuth is unsupported;
- a Personal Sandbox (``virgin_pool_v1``) or owner-cloud pod has no connected
  credential for that domain; or
- the caller supplies an explicit ``temp:hussh:connected_workspace_providers``
  allowlist in turn state that omits the domain.

When disconnected, ``manage_connector`` remains directly on root ``One`` so the
agent can still inspect status and open an inline connection card in Chat.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Literal

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset

from hushh_mcp.one_adk.capability_contract import (
    FAIL_CLOSED_CAPABILITY,
    READ_ONLY_PRIVATE_CAPABILITY,
    REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
    ConfirmationPolicy,
    ExternalDispatchClass,
    PrivacyScope,
    ReversibleUntil,
    ToolCapability,
    attach_tool_capability,
    get_attached_capability,
    register_toolset_capabilities,
)
from hushh_mcp.runtime_settings import one_calendar_enabled, one_mail_enabled, pod_mode
from hushh_mcp.services.pod_owner_cloud import (
    hosted_ace_runtime,
    owner_cloud_agent,
    personal_sandbox_workspace_runtime,
    private_pod_runtime,
)

WorkspaceDomain = Literal["calendar", "gmail", "drive", "contacts"]
STATE_CONNECTED_WORKSPACE_PROVIDERS = "temp:hussh:connected_workspace_providers"
# Apps this turn checked and found not connected. One that could not be checked is in neither list.
STATE_MISSING_WORKSPACE_PROVIDERS = "temp:hussh:missing_workspace_providers"
_LIVE_SURFACES = frozenset({"typed_chat", "scheduled_task"})


def _to_adk_tool(entry: Any) -> BaseTool:
    if isinstance(entry, BaseTool):
        return entry
    return FunctionTool(entry)


def _tool_name(entry: Any) -> str:
    return str(getattr(entry, "name", None) or getattr(entry, "__name__", "") or "")


def workspace_provider_override(state: Any) -> frozenset[str] | None:
    """Direct toolsets allowed by a fixed runtime restriction or explicit turn list.

    None leaves connection discovery to the toolsets. It does not mean disconnected.
    """
    if private_pod_runtime() and not personal_sandbox_workspace_runtime():
        return frozenset()
    if state is None:
        return None
    getter = getattr(state, "get", None)
    raw = getter(STATE_CONNECTED_WORKSPACE_PROVIDERS) if callable(getter) else None
    if isinstance(raw, (list, tuple, set, frozenset)):
        providers = frozenset(str(item).strip().lower() for item in raw if str(item).strip())
        if "contacts" in providers and pod_mode() and not owner_cloud_agent():
            return providers - {"contacts"}
        return providers
    return None


def _is_verified_live_pod_turn(state: Any) -> bool:
    if state is None:
        return False
    getter = getattr(state, "get", None)
    if not callable(getter):
        return False
    if getter("temp:one_execution_surface") not in _LIVE_SURFACES:
        return False
    consent_ref = str(getter("hussh:consent_token") or "")
    return consent_ref.startswith("one_secret_ref:")


async def _pod_provider_connected(provider: WorkspaceDomain, state: Any) -> bool | None:
    """Zero-socket in-memory check first, with TTL-cached hub bridge on live Sandbox turns.

    None means it could not be checked, or cannot be connected here at all. Its tools stay
    away, as for False, but nobody is told to connect it.
    """
    from hushh_mcp.services import pod_connector_credentials as credentials

    if provider == "contacts" and not owner_cloud_agent():
        return None

    try:
        states = credentials.connector_states()
    except Exception:  # noqa: BLE001 - fail closed when credential log is unreadable
        return None
    if states is None:
        try:
            loaded = await credentials.ensure_loaded()
        except Exception:  # noqa: BLE001
            loaded = False
        if not loaded:
            return None
        try:
            states = credentials.connector_states()
        except Exception:  # noqa: BLE001
            return None
        if states is None:
            return None
    if states.get(provider) == credentials.STATUS_CONNECTED:
        return True
    try:
        if any(
            cred.status == credentials.STATUS_CONNECTED
            for cred in credentials.connector_account_credentials(provider)
        ):
            return True
    except Exception:  # noqa: BLE001
        return None

    if not hosted_ace_runtime() or owner_cloud_agent():
        return False
    if not _is_verified_live_pod_turn(state):
        return None

    from hushh_mcp.services.pod_hub_client import hub_base_url

    if not hub_base_url():
        return None
    try:
        bridged = await asyncio.to_thread(credentials.active_connector_credential, provider)
    except Exception:  # noqa: BLE001 - fail closed to avoid leaking unreachable schemas
        return None
    return bool(bridged is not None and bridged.status == credentials.STATUS_CONNECTED)


_WORKSPACE_DOMAINS: tuple[WorkspaceDomain, ...] = ("calendar", "gmail", "drive", "contacts")


# This turn's connection check, started when the turn began (see below).
_PREFETCHED_PROVIDERS: ContextVar[asyncio.Task[dict[str, bool | None]] | None] = ContextVar(
    "hussh_prefetched_workspace_providers", default=None
)


async def _workspace_accounts(state: Any) -> dict[str, bool | None]:
    """Whether each Workspace app is connected, checked now. None could not be checked."""
    if not personal_sandbox_workspace_runtime():
        return {}
    enabled = [
        domain
        for domain in _WORKSPACE_DOMAINS
        if (domain != "calendar" or one_calendar_enabled())
        and (domain != "gmail" or one_mail_enabled())
    ]
    connected = await asyncio.gather(
        *(_pod_provider_connected(domain, state) for domain in enabled)
    )
    return dict(zip(enabled, connected, strict=True))


@contextmanager
def prefetch_pod_workspace_providers(turn_state: Mapping[str, Any]) -> Iterator[None]:
    """Start this turn's connection check while the turn is still being set up.

    The check asks the hub once per turn (no cache, so a revoked Google
    connection stops at the next turn). Live Dev 2026-12-21 it took 0.23 to
    0.78 s and ran only after the owner's message was saved, so the first
    model call waited for both. Started here it overlaps that save. Same
    inputs, same per-turn freshness; settle_pod_workspace_providers awaits it.
    Enter inside the owner's runtime scope, since the check reads that scope.
    """
    if not pod_mode() or turn_state.get(STATE_CONNECTED_WORKSPACE_PROVIDERS) is not None:
        yield
        return
    task = asyncio.get_running_loop().create_task(_workspace_accounts(dict(turn_state)))
    token = _PREFETCHED_PROVIDERS.set(task)
    try:
        yield
    finally:
        _PREFETCHED_PROVIDERS.reset(token)
        if not task.done():
            task.cancel()
        elif not task.cancelled():
            task.exception()  # retrieved: a failed prefetch is not an unhandled error


async def _settled_accounts(state: Any) -> dict[str, bool | None]:
    prefetched = _PREFETCHED_PROVIDERS.get()
    if prefetched is not None:
        try:
            return await asyncio.shield(prefetched)
        except Exception:  # noqa: BLE001 - check again inline, as before the prefetch
            pass
    return await _workspace_accounts(state)


async def settle_pod_workspace_providers(callback_context: Any) -> None:
    """Decide once, at the start of an agent turn, which Workspace apps are connected.

    The instruction is built before ADK asks the toolsets for their tools, so
    without this the prompt read "no list" as "every app present" and named
    Gmail tools a disconnected owner was never given. Writing the toolsets' own
    answer into the turn's explicit list makes both read the same fact. A list
    a caller already set wins; outside an agent the toolsets keep deciding.
    """
    if not pod_mode():
        return
    state = getattr(callback_context, "state", None)
    getter = getattr(state, "get", None)
    if state is None or not callable(getter):
        return
    if getter(STATE_CONNECTED_WORKSPACE_PROVIDERS) is not None:
        return
    from hushh_mcp.one_adk.agui_turn_timing import record_workspace_settle

    started_at = time.perf_counter()
    try:
        accounts = await _settled_accounts(state)
    finally:
        record_workspace_settle((time.perf_counter() - started_at) * 1000)
    state[STATE_CONNECTED_WORKSPACE_PROVIDERS] = [name for name, on in accounts.items() if on]
    state[STATE_MISSING_WORKSPACE_PROVIDERS] = [
        name for name, on in accounts.items() if on is False
    ]


class WorkspaceDomainToolset(BaseToolset):
    """Native ADK ``BaseToolset`` gating one Google Workspace domain on live connection."""

    provider: WorkspaceDomain
    TOOL_CAPABILITIES: Mapping[str, ToolCapability] = {}

    def __init__(self, provider: WorkspaceDomain, tools: Sequence[Any]) -> None:
        super().__init__()
        self.provider = provider
        wrapped: list[BaseTool] = []
        for entry in tools:
            adk_tool = _to_adk_tool(entry)
            name = _tool_name(adk_tool)
            existing = get_attached_capability(adk_tool)
            if existing is not None:
                attach_tool_capability(adk_tool, existing, name=name)
            elif name in self.TOOL_CAPABILITIES:
                attach_tool_capability(adk_tool, self.TOOL_CAPABILITIES[name], name=name)
            else:
                # Fail closed for any undeclared tool added to a workspace toolset.
                attach_tool_capability(
                    adk_tool, FAIL_CLOSED_CAPABILITY, name=name, register_name=False
                )
            wrapped.append(adk_tool)
        self._tools: tuple[BaseTool, ...] = tuple(wrapped)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(
            name for name in (_tool_name(tool) for tool in self._tools) if name
        )

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        state = getattr(readonly_context, "state", None)
        explicit = workspace_provider_override(state)
        if explicit is not None:
            return list(self._tools) if self.provider in explicit else []
        if readonly_context is None:
            return list(self._tools)

        if pod_mode():
            if not personal_sandbox_workspace_runtime():
                return []
            return list(self._tools) if await _pod_provider_connected(self.provider, state) else []

        # Live chat and scheduled-task turns outside pod_mode without explicit
        # workspace chat admission or a connected-provider allowlist fail closed so
        # disconnected turns never leak unreachable Workspace schemas.
        getter = getattr(state, "get", None)
        if (
            callable(getter)
            and getter("temp:one_execution_surface") in _LIVE_SURFACES
            and getter("temp:hussh:workspace_chat_admission") is not True
        ):
            return []
        return list(self._tools)


_GMAIL_SEND_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=("recipient", "subject_or_body"),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)

_GMAIL_MANAGE_DRAFTS_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=("recipient", "subject_or_body"),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
    action_overrides={
        "list": READ_ONLY_PRIVATE_CAPABILITY,
        "read": READ_ONLY_PRIVATE_CAPABILITY,
        "get": READ_ONLY_PRIVATE_CAPABILITY,
        "save": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "create": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "update": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "delete": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "discard": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "send": _GMAIL_SEND_CAPABILITY,
        "send_prepared": _GMAIL_SEND_CAPABILITY,
    },
)

_GMAIL_MANAGE_SETTINGS_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
    action_overrides={
        "list_filters": READ_ONLY_PRIVATE_CAPABILITY,
        "preview_filter": READ_ONLY_PRIVATE_CAPABILITY,
        "get_vacation": READ_ONLY_PRIVATE_CAPABILITY,
        "list_send_as": READ_ONLY_PRIVATE_CAPABILITY,
        "get_forwarding": READ_ONLY_PRIVATE_CAPABILITY,
        "create_filter": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "delete_filter": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "update_signature": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "update_vacation": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "update_send_as": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
    },
)

_GMAIL_MANAGE_LABELS_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.ALWAYS,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
    action_overrides={
        "list": READ_ONLY_PRIVATE_CAPABILITY,
    },
)

_DRIVE_SHARE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=("target_file", "recipient"),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
    action_overrides={
        "private_share": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_file", "recipient"),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "public_link": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PUBLIC_EXPLICIT_ONLY,
            required_clarifications=("target_file",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
    },
)

_DRIVE_PRIVATE_WRITE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.ALWAYS,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
)


class CalendarToolset(WorkspaceDomainToolset):
    """Connection-gated Google Calendar read and proposal tools."""

    TOOL_CAPABILITIES: Mapping[str, ToolCapability] = {
        "calendar_summary": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_insights": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_changes": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_invitations": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_calendars": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_events": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_event_detail": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_availability": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_schedules": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_booking_links": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_free_slots": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_shared_free_slots": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_opening_detail": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_meeting_notes": READ_ONLY_PRIVATE_CAPABILITY,
        "calendar_evidence_check": READ_ONLY_PRIVATE_CAPABILITY,
        "propose_calendar_event": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("title", "proposed_time"),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "propose_calendar_reschedule": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_event", "proposed_time"),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "propose_calendar_cancellation": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_event",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "confirm_prepared_calendar_proposal": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("proposal_id",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "open_calendar_invitation": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_event", "response_status"),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "propose_calendar_booking_link": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PUBLIC_EXPLICIT_ONLY,
            required_clarifications=("schedule_scope",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "propose_calendar_schedule": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=(),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
    }

    def __init__(self, tools: Sequence[Any]) -> None:
        super().__init__("calendar", tools)

    async def get_tools(self, readonly_context: ReadonlyContext | None = None) -> list[BaseTool]:
        if not one_calendar_enabled():
            return []
        tools = await super().get_tools(readonly_context)
        if (getattr(readonly_context, "state", None) or {}).get(
            "temp:one_execution_surface"
        ) == "typed_chat":
            return tools
        return [
            tool
            for tool in tools
            if tool.name
            not in {
                "calendar_schedules",
                "calendar_booking_links",
                "propose_calendar_schedule",
                "propose_calendar_booking_link",
            }
        ]


class GmailToolset(WorkspaceDomainToolset):
    """Connection-gated direct Gmail read, draft, and mailbox-change tools."""

    TOOL_CAPABILITIES: Mapping[str, ToolCapability] = {
        "gmail_search_mail": READ_ONLY_PRIVATE_CAPABILITY,
        "gmail_read_thread": READ_ONLY_PRIVATE_CAPABILITY,
        "gmail_read_attachment": READ_ONLY_PRIVATE_CAPABILITY,
        "gmail_list_needs_reply": READ_ONLY_PRIVATE_CAPABILITY,
        "gmail_mailbox_insights": READ_ONLY_PRIVATE_CAPABILITY,
        "gmail_scan_receipts": READ_ONLY_PRIVATE_CAPABILITY,
        "open_gmail_email_draft": _GMAIL_SEND_CAPABILITY,
        "open_gmail_reply_draft": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_thread", "body"),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "open_gmail_forward_draft": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_thread", "recipient"),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "open_gmail_information_request_reply": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("body",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "gmail_manage_drafts": _GMAIL_MANAGE_DRAFTS_CAPABILITY,
        "propose_gmail_mailbox_change": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_messages", "mailbox_action"),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
        "gmail_manage_labels": _GMAIL_MANAGE_LABELS_CAPABILITY,
        "gmail_manage_settings": _GMAIL_MANAGE_SETTINGS_CAPABILITY,
        "propose_gmail_todo": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("title",),
            confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
        ),
    }

    def __init__(self, tools: Sequence[Any]) -> None:
        super().__init__("gmail", tools)

    async def get_tools(self, readonly_context: ReadonlyContext | None = None) -> list[BaseTool]:
        if not one_mail_enabled():
            return []
        tools = await super().get_tools(readonly_context)
        state = getattr(readonly_context, "state", None)
        if state is None or state.get("temp:one_execution_surface") != "scheduled_task":
            return tools
        # These tools only open an editor on a connected Chat client. They
        # cannot persist a background draft or park a scheduled send for review.
        interactive = {
            "open_gmail_email_draft",
            "open_gmail_information_request_reply",
            "open_gmail_reply_draft",
            "open_gmail_forward_draft",
        }
        return [tool for tool in tools if tool.name not in interactive]


class DriveToolset(WorkspaceDomainToolset):
    """Connection-gated Google Drive read, write, and reviewed share tools."""

    TOOL_CAPABILITIES: Mapping[str, ToolCapability] = {
        "discover_workspace_tools": READ_ONLY_PRIVATE_CAPABILITY,
        "discover_google_drive_tools": READ_ONLY_PRIVATE_CAPABILITY,
        "read_workspace_tool": READ_ONLY_PRIVATE_CAPABILITY,
        "read_google_drive": READ_ONLY_PRIVATE_CAPABILITY,
        "inspect_selected_drive_files": READ_ONLY_PRIVATE_CAPABILITY,
        "read_selected_drive_search_result": READ_ONLY_PRIVATE_CAPABILITY,
        "create_drive_file": _DRIVE_PRIVATE_WRITE_CAPABILITY,
        "copy_drive_file": _DRIVE_PRIVATE_WRITE_CAPABILITY,
        "move_drive_file": _DRIVE_PRIVATE_WRITE_CAPABILITY,
        "comment_on_drive_file": _DRIVE_PRIVATE_WRITE_CAPABILITY,
        "propose_drive_file_share": _DRIVE_SHARE_CAPABILITY,
        "propose_drive_share": _DRIVE_SHARE_CAPABILITY,
        "propose_drive_bulk_share": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.EXTERNAL,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("recipient",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
        "propose_drive_file_trash": ToolCapability(
            external_dispatch_class=ExternalDispatchClass.NONE,
            reversible_until=ReversibleUntil.BEFORE_DISPATCH,
            default_privacy_scope=PrivacyScope.PRIVATE,
            required_clarifications=("target_file",),
            confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
        ),
    }

    def __init__(self, tools: Sequence[Any]) -> None:
        super().__init__("drive", tools)


class ContactsToolset(WorkspaceDomainToolset):
    """Connection-gated Google Contacts search tool (owner-cloud only)."""

    TOOL_CAPABILITIES: Mapping[str, ToolCapability] = {
        "search_my_contacts": READ_ONLY_PRIVATE_CAPABILITY,
    }

    def __init__(self, tools: Sequence[Any]) -> None:
        super().__init__("contacts", tools)


for _toolset_cls in (CalendarToolset, GmailToolset, DriveToolset, ContactsToolset):
    register_toolset_capabilities(_toolset_cls.TOOL_CAPABILITIES)


def expand_declared_tool_names(tools: Iterable[Any]) -> set[str]:
    """Return every declared tool name across flat tools and domain ``BaseToolset``s."""
    names: set[str] = set()
    for tool in tools:
        declared = getattr(tool, "declared_names", None)
        if isinstance(declared, (tuple, list, set, frozenset)):
            names.update(str(item) for item in declared if item)
            continue
        exposed = getattr(tool, "exposed_tool_names", None)
        if isinstance(exposed, (tuple, list, set, frozenset)):
            names.update(str(item) for item in exposed if item)
            continue
        name = _tool_name(tool) or type(tool).__name__
        names.add(name)
    return names


__all__ = [
    "CalendarToolset",
    "ContactsToolset",
    "DriveToolset",
    "GmailToolset",
    "STATE_CONNECTED_WORKSPACE_PROVIDERS",
    "STATE_MISSING_WORKSPACE_PROVIDERS",
    "settle_pod_workspace_providers",
    "WorkspaceDomain",
    "WorkspaceDomainToolset",
    "expand_declared_tool_names",
    "workspace_provider_override",
]
