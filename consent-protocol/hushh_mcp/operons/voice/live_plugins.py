# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Native Google ADK ``BasePlugin`` guards and observers for One Live sessions.

All plugins stay non-blocking on the hot streaming path, never mutate
``llm_request.config.tools`` (preserving Vertex prefix caching), and never log
user transcripts, audio bytes, credentials, or raw slot values.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from google.adk.plugins.base_plugin import BasePlugin

from hushh_mcp.one_adk.external_read_boundary import (
    _OWNER_AVAILABILITY_READ_TOOLS,
    _SAFE_ACTION_READ_TOOL_NAMES,
    _SAFE_FINANCE_CARD_VIEW_TOOLS,
    _SAFE_FINANCE_MARKET_READ_TOOLS,
    _SAFE_OWNER_CLIENT_PROXY_READ_TOOLS,
    READ_TOOLS,
)
from hushh_mcp.one_adk.pod_chat_transport import step_finished, step_started
from hushh_mcp.one_adk.tool_retry_plugin import _SAFE_READ_ONLY_RETRY_TOOLS

logger = logging.getLogger(__name__)

# Tools safe to call after an untrusted external read within the same spoken turn
# because they are pure discovery/read-only helpers or owner-confirmation proposals
# (never direct irreversible external mutations).
_SAFE_POST_READ_TOOLS = frozenset(
    {
        "list_app_actions",
        "report_no_app_action",
        "get_current_time",
        "read_my_profile_status",
        "read_my_pkm_domain_summary",
        "list_available_models",
        "list_my_connections",
        "list_active_grants",
        "list_pending_information_requests",
        "list_my_outgoing_information_requests",
        "list_information_shared_with_me",
        "list_my_location_circles",
        "list_my_location_shares",
        "list_pending_location_requests",
        "list_my_outgoing_location_requests",
        "list_location_shared_with_me",
        "list_my_public_location_links",
        "get_location_setup_status",
        "discover_person_information",
        "propose_app_action",
        "propose_information_request",
        "propose_document_request",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
        "open_calendar_invitation",
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "propose_drive_file_share",
        "propose_drive_file_trash",
        "propose_location_action",
        "propose_style_settings",
        "load_skill",
        "google_search",
    }
)


_CHANGES_NOTHING = (
    frozenset(READ_TOOLS)
    | _SAFE_POST_READ_TOOLS
    | _SAFE_READ_ONLY_RETRY_TOOLS
    | _SAFE_ACTION_READ_TOOL_NAMES
    | _SAFE_FINANCE_CARD_VIEW_TOOLS
    | _SAFE_FINANCE_MARKET_READ_TOOLS
    | _SAFE_OWNER_CLIENT_PROXY_READ_TOOLS
    | {
        "load_memory",
        "load_skill_resource",
        "suggest_follow_ups",
        "react_to_message",
        "offer_file_download",
        "finance",
        "investor",
        "get_my_location",
        "load_tools",
    }
) - {"wait_for_browser_task"}  # The browser keeps acting while One waits.


def _tool_name(tool: Any) -> str:
    return str(getattr(tool, "name", "") or "").strip()


def _can_change_something(tool: Any) -> bool:
    """True unless the tool is known to only read. A delegate can do either."""
    name = _tool_name(tool)
    return name not in _CHANGES_NOTHING or name.startswith("ask_")


class LiveConsentBoundaryPlugin(BasePlugin):
    """Recheck owner consent and pod binding before each tool of this runner and its AgentTools.

    A helper with its own runner is covered by ``RevokedDevicePlugin`` instead.
    """

    def __init__(self, require_access: Callable[[], Awaitable[None]]) -> None:
        super().__init__(name="private_live_access")
        self._require_access = require_access

    async def before_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any
    ) -> dict[str, str] | None:
        del tool_args
        try:
            await self._require_access()
        except Exception:  # noqa: BLE001 - fail closed without exposing credentials
            return {"error": "private_voice_access_unavailable"}
        if _can_change_something(tool):
            step_started(str(getattr(tool_context, "function_call_id", "")))
        return None

    async def after_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, result: dict[str, Any]
    ) -> None:
        del tool, tool_args, result
        step_finished(str(getattr(tool_context, "function_call_id", "")))

    async def on_tool_error_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, error: Exception
    ) -> None:
        del tool, tool_args, error
        step_finished(str(getattr(tool_context, "function_call_id", "")))


class LiveOwnerFinanceStatePlugin(BasePlugin):
    """Inject per-invocation ``temp:`` pod owner and portfolio mirror state for Live Voice.

    ADK 2.15 ``InMemorySessionService.create_session`` strips ``temp:`` keys from initial
    session state, so private pod owner authority and pre-loaded portfolio mirror state must
    be attached per invocation via plugin callbacks rather than ``create_session(state=...)``.
    """

    def __init__(
        self,
        *,
        owner_user_id: str,
        session_id: str,
        portfolio_mirror: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(name="live_owner_finance_state")
        self._owner_user_id = str(owner_user_id or "").strip()
        self._session_id = str(session_id or "").strip()
        self._portfolio_mirror = (
            dict(portfolio_mirror) if isinstance(portfolio_mirror, dict) else None
        )

    def _apply_to_state(self, state: Any) -> None:
        if state is None or not self._owner_user_id:
            return
        from hushh_mcp.one_adk.native_portfolio_context import (
            STATE_IN_POD_PORTFOLIO_MIRROR,
            STATE_PORTFOLIO_THREAD_ID,
        )

        state["temp:one_authenticated_pod_owner"] = self._owner_user_id
        if self._session_id:
            state[STATE_PORTFOLIO_THREAD_ID] = self._session_id
        if self._portfolio_mirror is not None:
            existing = state.get(STATE_IN_POD_PORTFOLIO_MIRROR) if hasattr(state, "get") else None
            if existing is None:
                state[STATE_IN_POD_PORTFOLIO_MIRROR] = self._portfolio_mirror

    async def before_run_callback(self, *, invocation_context: Any) -> Any | None:
        session = getattr(invocation_context, "session", None)
        state = getattr(session, "state", None)
        self._apply_to_state(state)
        return None

    async def before_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any
    ) -> dict[str, Any] | None:
        del tool, tool_args
        state = getattr(tool_context, "state", None)
        self._apply_to_state(state)
        return None


class LiveCaMeLTaintPlugin(BasePlugin):
    """Per-turn CaMeL untrusted-read barrier for long-lived BIDI invocations.

    ``Runner.run_live`` holds one ``invocation_id`` across multiple spoken turns.
    After an untrusted external read executes, this plugin blocks direct
    unconfirmed write tools until the authenticated WebSocket begins a fresh
    owner turn via :meth:`begin_user_turn`.
    """

    def __init__(self) -> None:
        super().__init__(name="live_camel_taint")
        self._tainted: bool = False
        self._taint_source: str | None = None
        self._blocked_calls: int = 0

    @property
    def tainted(self) -> bool:
        return self._tainted

    @property
    def taint_source(self) -> str | None:
        return self._taint_source

    @property
    def blocked_calls(self) -> int:
        return self._blocked_calls

    def begin_user_turn(self) -> None:
        """Reset per-turn taint when fresh authenticated owner speech/text arrives."""
        self._tainted = False
        self._taint_source = None

    async def before_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any
    ) -> dict[str, str] | None:
        del tool_args, tool_context
        name = _tool_name(tool)
        if not self._tainted or not name:
            return None
        if name in READ_TOOLS or name in _SAFE_POST_READ_TOOLS:
            return None
        self._blocked_calls += 1
        logger.info(
            "one_live_camel_write_blocked tool=%s taint_source=%s",
            name,
            self._taint_source or "unknown",
        )
        return {
            "error": "untrusted_read_action_blocked",
            "message": (
                "An external read ran in this turn. Ask the person for explicit confirmation "
                "or start a new request before executing a write action."
            ),
        }

    async def after_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, result: dict[str, Any]
    ) -> dict[str, Any] | None:
        del tool_args, tool_context, result
        name = _tool_name(tool)
        if name in READ_TOOLS and name not in _OWNER_AVAILABILITY_READ_TOOLS:
            self._tainted = True
            self._taint_source = name
        return None


class LiveActionSettlementPlugin(BasePlugin):
    """Tracks deterministic tool-call execution counts without mutating outcomes."""

    def __init__(self) -> None:
        super().__init__(name="live_action_settlement")
        self.tool_calls: int = 0
        self.tool_errors: int = 0
        self.last_tool_name: str | None = None
        self.last_tool_ok: bool | None = None

    async def after_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, result: dict[str, Any]
    ) -> dict[str, Any] | None:
        del tool_args, tool_context
        self.tool_calls += 1
        self.last_tool_name = _tool_name(tool) or None
        is_error = isinstance(result, dict) and bool(result.get("error"))
        self.last_tool_ok = not is_error
        if is_error:
            self.tool_errors += 1
        return None


@dataclass(frozen=True)
class LiveTelemetrySnapshot:
    """Content-free summary emitted at Live session teardown."""

    model_id: str
    placement: str
    duration_ms: int
    first_event_ms: int | None
    tool_calls: int
    tool_errors: int
    model_errors: int


class LiveTelemetryPlugin(BasePlugin):
    """Non-blocking, zero-plaintext latency and health telemetry plugin."""

    def __init__(self, *, model_id: str, placement: str = "unknown") -> None:
        super().__init__(name="live_telemetry")
        self._model_id = str(model_id or "").strip()
        self._placement = str(placement or "unknown").strip()
        self._started_at = time.monotonic()
        self._first_event_at: float | None = None
        self._tool_calls = 0
        self._tool_errors = 0
        self._model_errors = 0

    def mark_first_event(self) -> None:
        if self._first_event_at is None:
            self._first_event_at = time.monotonic()

    async def after_model_callback(self, *, callback_context: Any, llm_response: Any) -> Any | None:
        del callback_context, llm_response
        self.mark_first_event()
        return None

    async def on_model_error_callback(
        self, *, callback_context: Any, llm_request: Any, error: Exception
    ) -> Any | None:
        del callback_context, llm_request, error
        self._model_errors += 1
        return None

    async def after_tool_callback(
        self, *, tool: Any, tool_args: dict[str, Any], tool_context: Any, result: dict[str, Any]
    ) -> dict[str, Any] | None:
        del tool, tool_args, tool_context
        self._tool_calls += 1
        if isinstance(result, dict) and result.get("error"):
            self._tool_errors += 1
        return None

    def snapshot(self) -> LiveTelemetrySnapshot:
        now = time.monotonic()
        first_ms = (
            round((self._first_event_at - self._started_at) * 1000)
            if self._first_event_at is not None
            else None
        )
        return LiveTelemetrySnapshot(
            model_id=self._model_id,
            placement=self._placement,
            duration_ms=round((now - self._started_at) * 1000),
            first_event_ms=first_ms,
            tool_calls=self._tool_calls,
            tool_errors=self._tool_errors,
            model_errors=self._model_errors,
        )
