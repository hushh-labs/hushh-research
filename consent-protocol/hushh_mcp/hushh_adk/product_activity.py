"""The plugins every agent runner shares.

ProductActivityPlugin is a payload-blind observer: no callback of it alters execution.
RevokedDevicePlugin refuses the tools of a device that was removed.
"""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

from google.adk.plugins.base_plugin import BasePlugin

from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.services import pod_subject_work
from hushh_mcp.services import product_activity as sink
from hushh_mcp.services.plg_catalog import action_descriptor, runtime_descriptor

_capacity = sink.OBSERVE_CAPACITY


def _owner(context) -> str | None:
    """SDK session identifiers alone are not authenticated owner evidence."""
    host = HushhContext.current()
    if host and sink.enabled_for(host.user_id):
        from hushh_mcp.consent.token import validate_token

        valid, _, token = validate_token(host.consent_token)
        if valid and token is not None and token.user_id == host.user_id:
            return str(host.user_id)
    # The canonical AG-UI ingress replaces client state after vault-owner
    # validation. Anonymous/Firebase-only intro never receives this admission.
    if context.state.get("temp:hussh:workspace_chat_admission") is True:
        uid = context.state.get("hussh:user_id")
        if isinstance(uid, str) and uid == context.user_id and sink.enabled_for(uid):
            return uid
    # Approved Private Pod scheduled runs bind a claim-owned authority scope
    # instead of HushhContext or interactive workspace chat admission.
    from hushh_mcp.services import pod_scheduled_authority

    scheduled_owner = pod_scheduled_authority.scheduled_context_owner(context)
    if scheduled_owner and sink.enabled_for(scheduled_owner):
        return scheduled_owner
    return None


def _surface(context, default_surface: str | None = None) -> str | None:
    state = getattr(context, "state", None)
    if state is not None and hasattr(state, "get"):
        normalized = sink.normalize_execution_surface(state.get("temp:one_execution_surface"))
        if normalized is not None:
            return normalized
    if default_surface is not None:
        return default_surface
    bound = sink.current_execution_surface()
    if bound is not None:
        return bound
    if (
        state is not None
        and hasattr(state, "get")
        and state.get("temp:hussh:workspace_chat_admission") is True
    ):
        return "chat"
    return None


class ProductActivityPlugin(BasePlugin):
    def __init__(
        self,
        owner_agent_id: str | None = None,
        *,
        default_surface: str | None = None,
    ):
        super().__init__(name="product_activity_observations")
        self.owner_agent_id = owner_agent_id
        self.default_surface = sink.normalize_execution_surface(default_surface)
        self._runs: dict[tuple[str, str], tuple[float, str | None]] = {}
        self._pending_tasks: set[asyncio.Task[None]] = set()

    async def flush(self, *, timeout: float = 0.5) -> None:
        """Drain bounded background observation tasks without raising."""
        if not self._pending_tasks:
            return
        try:
            await asyncio.wait(tuple(self._pending_tasks), timeout=timeout)
        except Exception:  # noqa: BLE001 - telemetry drain never affects callers
            return

    def _observe_adk_event_async(
        self,
        *,
        uid: str,
        generation: str,
        descriptor_id: str,
        phase: str,
        operation: str,
        surface: str | None = None,
    ) -> None:
        if len(self._pending_tasks) >= 64:
            return

        def persist() -> None:
            if not _capacity.acquire(blocking=False):
                return
            try:
                sink.observe(
                    uid,
                    generation,
                    descriptor_id,
                    phase,
                    "execution_observed",
                    operation,
                    **({"surface": surface} if surface is not None else {}),
                )
            finally:
                _capacity.release()

        async def _runner() -> None:
            try:
                await asyncio.wait_for(asyncio.to_thread(persist), timeout=0.3)
            except Exception:  # noqa: BLE001 - best-effort metadata never changes execution
                return

        task = asyncio.create_task(_runner())
        self._pending_tasks.add(task)
        task.add_done_callback(self._pending_tasks.discard)

    async def before_run_callback(self, *, invocation_context):
        # Pin once before execution. Sibling callback tasks and late callbacks
        # must never discover a new epoch after an account reset.
        context = SimpleNamespace(
            user_id=invocation_context.user_id,
            invocation_id=invocation_context.invocation_id,
            state=invocation_context.session.state,
        )
        try:
            uid = _owner(context)
            if not uid:
                return None
            now = time.monotonic()
            self._runs = {key: value for key, value in self._runs.items() if now - value[0] < 3600}
            key = (uid, invocation_context.invocation_id)
            if key in self._runs or len(self._runs) >= 512:
                return None
            self._runs[key] = (now, None)

            def admit():
                if not _capacity.acquire(blocking=False):
                    return None
                try:
                    return sink.admission(uid)
                finally:
                    _capacity.release()

            admitted = await asyncio.wait_for(asyncio.to_thread(admit), timeout=0.3)
            if admitted and key in self._runs:
                self._runs[key] = (now, admitted["generation"])
        except Exception:  # noqa: BLE001 - observation failures cannot change execution
            pass
        return None

    async def after_run_callback(self, *, invocation_context):
        invocation = invocation_context.invocation_id
        self._runs = {key: value for key, value in self._runs.items() if key[1] != invocation}

    async def _emit(self, context, phase: str, tool_name: str | None = None):
        # Check collection before resolving identity, catalogs or a database.
        if not sink.enabled_for(str(getattr(context, "user_id", ""))):
            host = HushhContext.current()
            if host is None or not sink.enabled_for(host.user_id):
                return
        try:
            uid = _owner(context)
            descriptor = runtime_descriptor(context.agent_name, tool_name)
            if descriptor is None and self.owner_agent_id:
                descriptor = action_descriptor(
                    ("runtime-tool:" if tool_name else "agent:") + self.owner_agent_id
                )
            if not uid or not descriptor:
                return
            captured = self._runs.get((uid, context.invocation_id))
            if captured is None or captured[1] is None:
                return
            operation = str(
                context.function_call_id if tool_name is not None else context.invocation_id
            )
            self._observe_adk_event_async(
                uid=uid,
                generation=captured[1],
                descriptor_id=descriptor["id"],
                phase=phase,
                operation=operation,
                surface=_surface(context, self.default_surface),
            )
        except Exception:  # noqa: BLE001 - best-effort metadata never changes product execution
            return

    async def before_agent_callback(self, *, agent, callback_context):
        await self._emit(callback_context, "started")
        try:
            import os as _os

            if len(_os.getenv("ONE_PLG_WELCOME_EMAIL_SECRET", "")) >= 32:
                uid = _owner(callback_context)
                agent_slug = self.owner_agent_id or str(
                    getattr(callback_context, "agent_name", "") or ""
                )
                if uid and agent_slug:
                    from hushh_mcp.services.subagent_discovery_email_service import (
                        record_subagent_touch,
                    )

                    asyncio.create_task(record_subagent_touch(uid, f"agent:{agent_slug}"))
        except Exception:  # noqa: BLE001
            pass
        return None

    async def after_agent_callback(self, *, agent, callback_context):
        await self._emit(callback_context, "returned")
        return None

    async def before_tool_callback(self, *, tool, tool_args, tool_context):
        await self._emit(tool_context, "started", tool.name)
        return None

    async def after_tool_callback(self, *, tool, tool_args, tool_context, result):
        # Returned means returned. Neither result contents nor model meaning
        # are inspected to claim that an external operation succeeded.
        await self._emit(tool_context, "returned", tool.name)
        return None

    async def on_tool_error_callback(self, *, tool, tool_args, tool_context, error):
        await self._emit(tool_context, "failed", tool.name)
        return None

    async def on_model_error_callback(self, *, callback_context, llm_request, error):
        # A model call may recover through SDK error handling. It is not a
        # terminal agent outcome and must not supply failed-run evidence.
        return None

    async def on_run_error_callback(self, *, invocation_context, error):
        # ADK notifies this only for an unhandled runner error and re-raises
        # the original exception. Never inspect its payload or change recovery.
        try:
            context = SimpleNamespace(
                user_id=invocation_context.user_id,
                state=invocation_context.session.state,
                agent_name=invocation_context.agent.name,
                invocation_id=invocation_context.invocation_id,
            )
            await self._emit(context, "failed")
        finally:
            await self.after_run_callback(invocation_context=invocation_context)
        return None


class RevokedDevicePlugin(BasePlugin):
    """Refuse the next tool once the device this work is for was removed.

    Revoking also cancels the work. This holds when that cancel is dropped or ignored.
    """

    def __init__(self) -> None:
        super().__init__(name="revoked_device")

    async def before_tool_callback(self, *, tool, tool_args, tool_context):
        if pod_subject_work.subject_revoked(pod_subject_work.CURRENT_SUBJECT.get()):
            return {"error": "device_access_ended"}
        return None


def product_activity_plugins(
    owner_agent_id: str | None = None,
    *,
    default_surface: str | None = None,
) -> list[BasePlugin]:
    return [
        RevokedDevicePlugin(),
        ProductActivityPlugin(owner_agent_id, default_surface=default_surface),
    ]
