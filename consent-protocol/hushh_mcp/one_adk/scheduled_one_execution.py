"""One native ADK execution segment with claim-owned private dependencies."""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, aclosing
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from google.adk.agents.run_config import RunConfig
from google.adk.apps import App, ResumabilityConfig
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.runners import Runner
from google.genai import types
from google.genai.errors import ClientError
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.one_adk.core_files_tools import PodCommitLogCoreFilesStore, pod_core_files_scope
from hushh_mcp.one_adk.mcp_call_approval import (
    STATE_MCP_APPROVAL,
    admit_resume_receipt,
    bind_mcp_approval_port,
)
from hushh_mcp.one_adk.mcp_pending_call import pending_resume_scope, private_pending_call_scope
from hushh_mcp.one_adk.mcp_turn_scope import McpTurnResources, bind_mcp_turn
from hushh_mcp.one_adk.memory_telemetry import record_schedule_event
from hushh_mcp.one_adk.request_secrets import (
    consume_request_secret,
    resolve_request_secret,
    store_request_secret,
)
from hushh_mcp.one_adk.scheduled_action_approval import (
    STATE_SCHEDULED_ACTION_APPROVAL,
    ScheduledActionPort,
    admit_scheduled_action_receipt,
    bind_scheduled_action_port,
)
from hushh_mcp.one_adk.scheduled_one_agent import build_scheduled_one_agent, scheduled_finish_tool
from hushh_mcp.one_adk.scheduled_one_result import native_task_outputs
from hushh_mcp.one_adk.scheduled_session_service import ScheduledSessionService
from hushh_mcp.runtime_providers.lifecycle import finish_owned_cleanup
from hushh_mcp.services.pod_mcp_pending import PodMcpPendingStore
from hushh_mcp.services.pod_scheduled_authority import scheduled_tool_owner
from hushh_mcp.services.pod_scheduled_continuation import ScheduledTaskCheckpointStorage
from hushh_mcp.services.pod_scheduled_contracts import ScheduledContinuation, ScheduleRefused
from hushh_mcp.services.pod_scheduled_lease import ScheduledExecutionLease
from hushh_mcp.services.pod_scheduled_mcp import ScheduledMcpApprovalPort

if TYPE_CHECKING:
    from hushh_mcp.services.pod_scheduled_one import ScheduledOneTask

_SCHEDULED_RUN_TIMEOUT_SECONDS = 240.0


class _AccessPlugin(BasePlugin):
    def __init__(self, check, *, gemini_model=None, allow_result_repair=False, goal_linked=False):
        super().__init__(name="scheduled_owner_access")
        self.check = check
        self.goal_linked = goal_linked
        self.gemini_model = gemini_model
        self.recovered_forced_call = False
        self.allow_result_repair = allow_result_repair
        self.llm_calls = 0

    @staticmethod
    def _allow_automatic_choice(request):
        config = request.config
        calling = (
            config.tool_config.function_calling_config if config and config.tool_config else None
        )
        if not calling or calling.mode != "ANY" or calling.allowed_function_names:
            return False
        alternate = calling.model_copy(update={"mode": types.FunctionCallingConfigMode.AUTO})
        tools = config.tool_config.model_copy(update={"function_calling_config": alternate})
        request.config = config.model_copy(update={"tool_config": tools})
        request.append_instructions(
            [
                "Use an available function for this scheduled step. Propose a requested change "
                "for review before reporting it. Use finish_task to return the final result."
            ]
        )
        return True

    async def before_model_callback(self, *, callback_context, llm_request):
        await self.check()
        self.llm_calls += 1
        if (
            callback_context.agent_name == "one"
            and "propose_scheduled_gmail_send" in llm_request.tools_dict
        ):
            llm_request.append_instructions(
                [
                    "This scheduled run has no interactive mail editor. For a draft only, "
                    "return the unsent text with finish_task. It is saved only in the run result. "
                    "Never claim a Gmail draft, pending review or delivery from generated text. "
                    "For an explicit send with known recipients call propose_scheduled_gmail_send "
                    "and let the runtime request approval. Only report delivery from a successful "
                    "send receipt. If intent, recipients or access are missing, finish blocked "
                    "with a specific next step. Never repeat a send."
                ]
            )
        if self.recovered_forced_call and callback_context.agent_name == "one":
            self._allow_automatic_choice(llm_request)

    async def before_tool_callback(self, *, tool, tool_args, tool_context):
        self.allow_result_repair = False
        await self.check()

    async def _infer_once(self, context, request, *, event: str):
        await self.check()
        context._invocation_context.increment_llm_call_count()
        self.llm_calls += 1
        record_schedule_event(event, goal_linked=self.goal_linked)
        async with aclosing(
            self.gemini_model.generate_content_async(request, stream=False)
        ) as responses:
            async for response in responses:
                if not response.partial:
                    await self.check()
                    return response
        return None

    async def on_model_error_callback(self, *, callback_context, llm_request, error):
        """Retry only a rejected, non-streaming inference. ADK still owns every tool call."""
        from hushh_mcp.one_adk.scheduled_one_agent import admitted_scheduled_surface

        if (
            self.gemini_model is None
            or self.recovered_forced_call
            or not isinstance(error, ClientError)
            or error.code != 400
            or error.status != "INVALID_ARGUMENT"
            or callback_context.agent_name != "one"
            or not admitted_scheduled_surface(callback_context)
        ):
            return None
        # An unrestricted forced-call grammar includes every declaration. Preserve the
        # admitted roster and all per-tool permissions when Gemini rejects that grammar.
        # Narrower callback-imposed allowlists must never take this fallback.
        retry = llm_request.model_copy()
        if not self._allow_automatic_choice(retry):
            return None
        self.recovered_forced_call = True
        response = await self._infer_once(callback_context, retry, event="model_retry")
        if response is None or response.get_function_calls():
            return response
        # AUTO can stop with prose. Only a fresh task with no tool invocation
        # can ask for one correction. Never turn text into a completion or
        # repeat a review, dispatch, or provider call from a resumed task.
        if (
            not self.allow_result_repair
            or response.finish_reason != types.FinishReason.STOP
            or response.interrupted
            or response.error_code
            or not response.content
            or not any(
                part.text and part.text.strip() and not part.thought
                for part in response.content.parts or ()
            )
            or not scheduled_finish_tool(retry.tools_dict.get("finish_task"), callback_context)
        ):
            return None
        retry.append_instructions(
            [
                "The previous response did not return a task result. Call finish_task once. "
                "For a self-contained writing request, include the requested text in summary. "
                "No tools or actions have run. If anything else is needed, return blocked "
                "and explain the next step. Never report an unperformed action as completed."
            ]
        )
        corrected = await self._infer_once(callback_context, retry, event="terminal_correction")
        if (
            corrected
            and not corrected.error_code
            and not corrected.interrupted
            and corrected.finish_reason in {None, types.FinishReason.STOP}
        ):
            calls = corrected.get_function_calls()
            if len(calls) == 1 and calls[0].name == "finish_task":
                return corrected
        return None


@dataclass(frozen=True)
class _Owner:
    owner: str
    hushh_id: str
    authority: Any
    require_access: Any


class _Segment:
    _access_plugin: _AccessPlugin | None = None
    _resolved_provider: str = ""
    _resolved_model: str = ""

    def __init__(self, capability: ScheduledOneTask, lease: ScheduledExecutionLease):
        self.capability, self.lease = capability, lease
        self.invocation = capability.grants.invocation(lease)
        self.storage = ScheduledTaskCheckpointStorage(lease.journal, lease.claimed, self.check)
        self.sessions = ScheduledSessionService(self.storage)
        self.pending = PodMcpPendingStore(self.storage)
        self.owner = _Owner(
            self.invocation.owner_id,
            self.invocation.pod_id,
            capability.grants.authority,
            self.check,
        )
        self.credential = ""
        self._memory: Any = None
        self._wiki_lib: Any = None
        # The app's sealed memory.md copy; when there is one it is the only memory.
        self._document: Any = None
        self._review_model: Any = None
        self._access_plugin: _AccessPlugin | None = None
        self._resolved_provider = ""
        self._resolved_model = ""

    async def check(self):
        await self.lease.check()
        await self.invocation.owner_read_admission(self.owner.owner, self.credential)
        await self.capability.model_for(self.lease.claimed["terms"], self.lease.check)

    async def mcp_admission(self, context):
        await self.check()
        return await scheduled_tool_owner(context) == self.owner.owner

    async def build(self, stack: AsyncExitStack):
        from hushh_mcp.one_adk.pod_chat_memory import PodChatMemory
        from hushh_mcp.one_adk.pod_custody_mcp import (
            custody_configuration_admissions,
            custody_configurations,
        )
        from hushh_mcp.runtime_providers.lifecycle import close_owned_adk_model
        from hushh_mcp.services.pod_consent_read import PodConsentReadPort
        from hushh_mcp.services.pod_memory_service import resolve_pod_memory_service

        resolved = await self.capability.model_for(self.lease.claimed["terms"], self.lease.check)
        model = resolved.build()
        stack.push_async_callback(close_owned_adk_model, model)
        self.specialists = resolved.specialist_runtime(
            self.invocation, self.credential, check=self.check
        )
        if self.specialists.aclose is not None:
            stack.push_async_callback(self.specialists.aclose)
        custody = await custody_configurations()
        await self.check()
        self.scope = McpTurnResources(
            self.storage.session_id,
            owner_id=self.owner.owner,
            configurations=custody,
            configuration_admissions=custody_configuration_admissions(custody),
            owner_admission=self.mcp_admission,
            vault_only=True,
        )
        stack.push_async_callback(self.scope.close)
        from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
        from hushh_mcp.one_adk.agui_turn_timing import ToolOutcomeTelemetryPlugin
        from hushh_mcp.one_adk.tool_retry_plugin import SafeSchemaRetryToolPlugin
        from hushh_mcp.one_adk.wiki_recall_tools import optional_pod_wiki_library

        self._resolved_provider = str(resolved.binding.provider or "")
        self._resolved_model = str(resolved.binding.model or "")
        self._access_plugin = _AccessPlugin(
            self.check,
            gemini_model=model if resolved.binding.provider == "gemini" else None,
            goal_linked=bool(self.lease.claimed["terms"].get("goal_id")),
            allow_result_repair=(
                self.owner.authority.environment == "dev"
                # A reclaimed approval always carries its sealed checkpoint.
                and self.lease.claimed.get("checkpoint") is None
            ),
        )

        self._document = await self._memory_document()
        single_memory = self._document is not None
        memory = None if single_memory else resolve_pod_memory_service()
        wiki_lib = None if single_memory else optional_pod_wiki_library()
        if single_memory and self._document.background_review_allowed:
            self._review_model = model
        self._memory = memory
        self._wiki_lib = wiki_lib

        head = build_scheduled_one_agent(
            model=model,
            consent_bundle_lookup=PodConsentReadPort(self.owner).lookup,
            require_function_call=resolved.binding.provider == "gemini",
            memory_available=memory is not None,
            environment=self.owner.authority.environment,
            single_memory=single_memory,
        )
        chat_memory = (
            PodChatMemory(self.owner, memory, wiki_library=wiki_lib)
            if (memory is not None or wiki_lib is not None)
            else None
        )
        return await stack.enter_async_context(
            Runner(
                app=App(
                    name="hussh_one",
                    root_agent=head,
                    resumability_config=ResumabilityConfig(is_resumable=True),
                    plugins=[
                        ToolOutcomeTelemetryPlugin(),
                        self._access_plugin,
                        SafeSchemaRetryToolPlugin(),
                        *product_activity_plugins("agent_one"),
                    ],
                ),
                session_service=self.sessions,
                memory_service=chat_memory,
            )
        )

    async def _memory_document(self) -> Any:
        from hushh_mcp.services.pod_memory_document import read_memory_document

        return await read_memory_document(
            self.lease.journal.log,
            hushh_id=self.owner.hushh_id,
            owner_user_id=self.owner.owner,
            background=True,
        )

    async def _background_state_delta(self) -> tuple[dict[str, Any], list[str]]:
        """Hydrate memory, Pod-local grounding and Agent-Custody Goals ephemerally.

        Memory is the app's sealed memory.md copy when there is one, otherwise the
        pod's Personal Wiki and saved chat memory.
        """
        from hushh_mcp.one_adk.agent_tree import (
            STATE_MEMORY_AVAILABLE,
            STATE_MEMORY_DIGEST,
            STATE_PKM_CONTEXT,
        )
        from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY
        from hushh_mcp.one_adk.text_runtime import _memory_digest
        from hushh_mcp.one_adk.wiki_recall_tools import (
            STATE_WIKI_HOT_DIGEST,
            build_wiki_hot_digest_context,
            is_wiki_serving_primary,
            read_fenced_pod_wiki_hot_digest,
            read_pod_wiki_migration_state,
        )
        from hushh_mcp.services.pod_commit_log import PodLogFenced
        from hushh_mcp.services.pod_goals_projection import (
            format_pod_goals_grounding,
            read_pod_goals_projection,
        )
        from hushh_mcp.services.pod_pkm_resolver import PodPkmOwnerMismatch, local_grounding

        await self.check()
        delta: dict[str, Any] = {"temp:hussh:split_dynamic_context": True}
        ephemeral_refs: list[str] = []

        single_memory = self._document is not None
        if single_memory:
            delta[STATE_SINGLE_MEMORY] = True
        wiki_hot = "" if single_memory else await read_fenced_pod_wiki_hot_digest()
        if not wiki_hot and self._wiki_lib is not None:
            try:
                wiki_hot = await build_wiki_hot_digest_context(self._wiki_lib)
            except PodLogFenced:
                raise
            except Exception:  # noqa: BLE001 - ordinary empty/unreadable wiki degrades safely
                wiki_hot = ""

        migration_state = (
            None if single_memory else await read_pod_wiki_migration_state(self._wiki_lib)
        )
        suppress_classic = bool(wiki_hot) and is_wiki_serving_primary(migration_state)
        if self._memory is not None and not suppress_classic:
            delta[STATE_MEMORY_AVAILABLE] = True
            delta[STATE_MEMORY_DIGEST] = await _memory_digest(self._memory)
        else:
            delta[STATE_MEMORY_AVAILABLE] = False
            delta[STATE_MEMORY_DIGEST] = ""

        if wiki_hot:
            delta[STATE_WIKI_HOT_DIGEST] = wiki_hot

        grounding_parts: list[str] = []
        if single_memory and self._document.markdown:
            from hushh_mcp.one_adk.memory_page_tools import memory_for_turn
            from hushh_mcp.one_adk.state_keys import STATE_PAGE_SENSITIVITY

            delta[STATE_PAGE_SENSITIVITY] = self._document.page_sensitivity
            grounding_parts.append(
                memory_for_turn(
                    self._document.markdown,
                    only_memory=True,
                    page_sensitivity=self._document.page_sensitivity,
                )
            )
        if not is_wiki_serving_primary(migration_state):
            try:
                pkm_text = await local_grounding(self.owner.owner, log=self.lease.journal.log)
            except (PodLogFenced, PodPkmOwnerMismatch):
                raise
            except Exception:  # noqa: BLE001
                pkm_text = None
            if pkm_text:
                grounding_parts.append(pkm_text)

        goals_plan, _ = await read_pod_goals_projection(
            self.lease.journal.log,
            hushh_id=self.owner.hushh_id,
            owner_user_id=self.owner.owner,
            background=True,
        )
        goal_id = self.lease.claimed["terms"].get("goal_id")
        goals_text = format_pod_goals_grounding(goals_plan, goal_id=goal_id)
        if goal_id and not goals_text:
            raise ScheduleRefused("SCHEDULE_GOAL_LINK_UNAVAILABLE")
        if goals_text:
            grounding_parts.append(goals_text)

        if grounding_parts:
            grounding_ref = store_request_secret("\n\n".join(grounding_parts))
            ephemeral_refs.append(grounding_ref)
            delta[STATE_PKM_CONTEXT] = grounding_ref

        await self.check()
        return delta, ephemeral_refs

    async def _message(self, continuation: ScheduledContinuation | None):
        if continuation is not None:
            await self.sessions.restore_pending(continuation.pending_handle)
            return await self.sessions.confirmation_message(
                continuation.pending_handle, continuation.confirmation_id, confirmed=True
            )
        await self.sessions.create_session(
            app_name="hussh_one",
            user_id=self.owner.owner,
            session_id=self.storage.session_id,
            state={
                "hussh:user_id": self.owner.owner,
                "hussh:conversation_id": self.storage.session_id,
                "hussh:timezone": self.lease.claimed["timezone"],
                "temp:hussh:split_dynamic_context": True,
            },
        )
        return types.Content(
            role="user", parts=[types.Part(text=self.lease.claimed["terms"]["goal"])]
        )

    async def run(self, runner, reference: str, continuation: ScheduledContinuation | None) -> str:
        message = await self._message(continuation)
        is_pod_action_resume = bool(
            continuation
            and isinstance(continuation.approval, dict)
            and "proposalId" in continuation.approval
        )
        receipt = admit_resume_receipt(
            {"mcpApproval": continuation.approval}
            if (continuation and not is_pod_action_resume)
            else {},
            owner_id=self.owner.owner,
            conversation_id=self.storage.session_id,
        )
        action_receipt = admit_scheduled_action_receipt(
            continuation.approval if (continuation and is_pod_action_resume) else None,
            owner_id=self.owner.owner,
            conversation_id=self.storage.session_id,
        )
        ephemeral_refs: list[str] = [ref for ref in (receipt, action_receipt) if ref]
        try:
            background_delta, extra_refs = await self._background_state_delta()
            ephemeral_refs.extend(extra_refs)
            async with pending_resume_scope(action_receipt or receipt):
                async with asyncio.timeout(_SCHEDULED_RUN_TIMEOUT_SECONDS):
                    async with aclosing(
                        runner.run_async(
                            user_id=self.owner.owner,
                            session_id=self.storage.session_id,
                            invocation_id=self.storage.invocation_id,
                            new_message=message,
                            state_delta={
                                **background_delta,
                                "hussh:consent_token": reference,
                                "temp:one_execution_surface": "scheduled_task",
                                STATE_MCP_APPROVAL: receipt,
                                STATE_SCHEDULED_ACTION_APPROVAL: action_receipt,
                            },
                            run_config=RunConfig(max_llm_calls=60, telemetry=private_telemetry()),
                        )
                    ) as events:
                        async for _ in events:
                            pass
            await self.check()
            return await self.outcome()
        finally:
            lease = getattr(self, "lease", None)
            if lease is not None:
                access_plugin = getattr(self, "_access_plugin", None)
                lease.last_telemetry = {
                    "provider": getattr(self, "_resolved_provider", ""),
                    "model": getattr(self, "_resolved_model", ""),
                    "llm_calls_used": access_plugin.llm_calls if access_plugin else 0,
                }
            for ref in ephemeral_refs:
                consume_request_secret(ref)

    async def outcome(self) -> str:
        checkpoint, _ = await self.storage.checkpoint()
        session = await self.sessions.get_session(
            app_name="hussh_one", user_id=self.owner.owner, session_id=self.storage.session_id
        )
        if session is None or checkpoint.phase != "running":
            raise ScheduleRefused("SCHEDULE_DISPATCH_OUTCOME_UNCERTAIN")
        outputs = native_task_outputs(session)
        if outputs:
            result = next(iter(outputs.values()))["output"]
            if result["outcome"] != "completed":
                return "failed"
            if self._review_model is not None and not checkpoint.pending:
                from hushh_mcp.one_adk.scheduled_memory_review import review_scheduled_result

                await review_scheduled_result(
                    model=self._review_model,
                    log=self.lease.journal.log,
                    hushh_id=self.owner.hushh_id,
                    owner_user_id=self.owner.owner,
                    check=self.check,
                    goal=self.lease.claimed["terms"]["goal"],
                    summary=result["summary"],
                )
            return "completed"
        if checkpoint.pending:
            await self.storage.park()
            return "needs_review"
        raise ScheduleRefused("SCHEDULE_TASK_TERMINAL_MISSING")


async def execute_scheduled_one(
    capability: ScheduledOneTask,
    lease: ScheduledExecutionLease,
    continuation: ScheduledContinuation | None = None,
) -> str:
    from hushh_mcp.adk_bridge.dispatch import bind_specialist_runtime
    from hushh_mcp.services.pod_files.runtime import files_access

    segment = _Segment(capability, lease)
    stack = AsyncExitStack()
    private_telemetry()  # Refuse content capture before custody/login hydration.
    with suppress_instrumentation(), segment.invocation.bind() as reference:
        segment.credential = resolve_request_secret(reference)
        try:
            await segment.check()
            runner = await segment.build(stack)
            core_files = PodCommitLogCoreFilesStore(lease.journal.log, segment.check)
            await core_files.list_overrides(segment.owner.owner)
            with (
                pod_core_files_scope(core_files),
                bind_specialist_runtime(segment.specialists),
                bind_mcp_turn(segment.scope),
                bind_mcp_approval_port(ScheduledMcpApprovalPort(segment.owner, segment.storage)),
                bind_scheduled_action_port(ScheduledActionPort(segment.owner, segment.storage)),
                private_pending_call_scope(segment.pending),
                files_access(segment.check),
            ):
                return await segment.run(runner, reference, continuation)
        finally:
            try:
                await finish_owned_cleanup(stack.aclose())
            finally:
                segment.credential = ""
