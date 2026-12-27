"""Run a previously admitted private chat turn through native ADK."""

from __future__ import annotations

import time
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import AbstractContextManager, aclosing, asynccontextmanager, nullcontext
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App
from google.adk.events import Event
from google.adk.runners import Runner
from google.genai import types

from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.one_adk import queued_input
from hushh_mcp.one_adk.agui_turn_timing import TurnTiming, native_turn_timing
from hushh_mcp.one_adk.encrypted_session_service import (
    CLIENT_RUN_ID_KEY,
    EncryptedAdkSessionService,
)
from hushh_mcp.one_adk.location_chat_proposal import STATE_LOCATION_CHAT_REVIEW
from hushh_mcp.one_adk.mcp_call_approval import STATE_MCP_APPROVAL, supersede_unanswered_reviews
from hushh_mcp.one_adk.mcp_pending_call import current_pending_handle, pending_resume_scope
from hushh_mcp.one_adk.mcp_turn_scope import (
    bind_mcp_turn,
    consume_turn_configurations,
    private_chat_mcp_resources,
)
from hushh_mcp.one_adk.multimodal_attachments import (
    STATE_CHAT_ATTACHMENTS,
    attachment_turn_summary_line,
)
from hushh_mcp.one_adk.native_chat_output import STATE_NATIVE_VISUAL_CHAT
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
from hushh_mcp.one_adk.pod_mcp_restore import resolve_pending_mcp_reviews
from hushh_mcp.one_adk.workspace_toolsets import prefetch_pod_workspace_providers
from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
from hushh_mcp.services.pod_upgrade_admission import ADMISSION, PodUpgradeAdmission
from hushh_mcp.services.sandbox_timing import pod_phase

if TYPE_CHECKING:
    from google.adk.memory.base_memory_service import BaseMemoryService

    from hushh_mcp.one_adk.native_plaid_context import NativePlaidContext
    from hushh_mcp.one_adk.native_portfolio_context import NativePortfolioContext
    from hushh_mcp.one_adk.native_receipt_context import NativeReceiptContext
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext


@dataclass(frozen=True)
class NativeMcpDecision:
    interrupt_id: str
    confirmed: bool


@dataclass(frozen=True)
class AdmittedNativePodTurn:
    thread_id: str
    run_id: str
    state: dict[str, Any]
    text: str | None = None
    decision: NativeMcpDecision | None = None
    portfolio_read: NativePortfolioContext | None = None
    plaid_read: NativePlaidContext | None = None
    receipt_read: NativeReceiptContext | None = None


NATIVE_CHAT_MAX_LLM_CALLS = 32
PUPPY_CHAT_MAX_LLM_CALLS = 16


def native_turn_run_config(
    turn: AdmittedNativePodTurn, *, provider: str | None = None
) -> RunConfig:
    """Stamp a message turn's events with the request ``runId``.

    The app resends a turn with the same request after a pod restart, and the
    session store keeps the user message the first pod saved (see
    ``CLIENT_RUN_ID_KEY``). A connector decision is never matched this way.
    """
    metadata = {CLIENT_RUN_ID_KEY: turn.run_id} if turn.decision is None else None
    resolved_provider = provider
    if not resolved_provider:
        state = getattr(turn, "state", None)
        if isinstance(state, dict):
            resolved_provider = state.get("temp:hussh:runtime_provider")
    max_llm_calls = (
        PUPPY_CHAT_MAX_LLM_CALLS
        if str(resolved_provider or "").strip().lower() == "puppy"
        else NATIVE_CHAT_MAX_LLM_CALLS
    )
    return RunConfig(
        streaming_mode=StreamingMode.SSE,
        custom_metadata=metadata,
        max_llm_calls=max_llm_calls,
        telemetry=private_telemetry(),
    )


def native_turn_reads(
    owner: PodChatContext, app: App, turn: AdmittedNativePodTurn
) -> AbstractContextManager[None]:
    """Read a message turn's conversation once before the model runs.

    Memory preparation, the existence check and ADK's runner each read it; the
    first read serves the others until the owner message is saved. A connector
    decision resumes a paused invocation and always reads current history.
    """
    sessions = owner.sessions
    if turn.decision is not None or not isinstance(sessions, EncryptedAdkSessionService):
        return nullcontext()
    return sessions.turn_reads(app_name=app.name, user_id=owner.owner, session_id=turn.thread_id)


@asynccontextmanager
async def owner_message_save(
    owner: PodChatContext, turn: AdmittedNativePodTurn
) -> AsyncIterator[Callable[[Event], Awaitable[None]]]:
    """Save this turn's message beside the first model call; yields the wait for it.

    A connector decision is saved first, as before: it resumes a paused action.
    """
    sessions = owner.sessions
    if turn.decision is not None or not isinstance(sessions, EncryptedAdkSessionService):

        async def saved_already(_event: Event) -> None:
            return None

        yield saved_already
        return
    async with sessions.saving_beside_model():
        yield sessions.owner_message_saved


async def run_native_pod_chat(
    owner: PodChatContext,
    turn: AdmittedNativePodTurn,
    *,
    prepare: Callable[
        [],
        Awaitable[
            tuple[App, BaseMemoryService | None, Callable[[AdmittedNativePodTurn], Awaitable[None]]]
        ],
    ],
    settle: Callable[[BaseMemoryService | None, AdmittedNativePodTurn], Awaitable[None]],
    admission: PodUpgradeAdmission = ADMISSION,
    incarnation: str | None = None,
) -> AsyncGenerator[bytes, None]:
    """Hold the owner, chat key, update permit, and connector resources for one turn."""
    memory: BaseMemoryService | None = None

    async def open_source() -> AsyncGenerator[Event, None]:
        with native_turn_timing(turn.run_id) as timing:
            async with aclosing(open_turn(timing)) as events:
                async for event in events:
                    yield event

    async def open_turn(timing: TurnTiming) -> AsyncGenerator[Event, None]:
        nonlocal memory
        has_attachments = bool(turn.state.get(STATE_CHAT_ATTACHMENTS))
        has_user_input = bool((turn.text or "").strip()) or has_attachments
        if (
            turn.state.get("hussh:user_id") != owner.owner
            or turn.state.get("hussh:conversation_id") != turn.thread_id
            or has_user_input == (turn.decision is not None)
        ):
            raise PermissionError("Unadmitted private chat turn.")

        resuming = turn.decision is not None
        approval = turn.state.get(STATE_MCP_APPROVAL)
        if bool(approval) != (turn.decision is not None and turn.decision.confirmed):
            raise ActionDirectiveAuthorityError("Connector approval does not match this turn.")
        # Taken before any storage read: a slow load must not expire them.
        configurations = consume_turn_configurations(
            turn.state, owner_id=owner.owner, conversation_id=turn.thread_id
        )
        # First-turn setup is timed phase by phase (#9744 rule 3). Each line carries only a
        # phase name and elapsed milliseconds, correlated by the edge request number.
        opened = started = time.monotonic()
        app, memory, prepare_memory = await prepare()
        pod_phase("native_app_setup", started)
        turn.state[STATE_NATIVE_VISUAL_CHAT] = True
        invocation_id = None
        expected_handle = None
        with (
            owner.runtime_scope(),
            native_turn_reads(owner, app, turn),
            # Overlaps the connected-apps check with session setup (workspace_toolsets.py).
            prefetch_pod_workspace_providers(turn.state),
        ):
            started = time.monotonic()
            resources = await private_chat_mcp_resources(
                turn.thread_id,
                owner_id=owner.owner,
                configurations=configurations,
                require_access=owner.require_access,
                owner_admission=owner._mcp_owner_admission,
            )
            pod_phase("native_connector_setup", started)
            try:
                if turn.decision is None:
                    started = time.monotonic()
                    await supersede_unanswered_reviews(owner.owner, turn.thread_id)
                    pod_phase("native_review_settle", started)
                    started = time.monotonic()
                    await prepare_memory(turn)
                    pod_phase("native_memory_setup", started)
                    started = time.monotonic()
                    if (
                        await owner.sessions.get_session(
                            app_name=app.name, user_id=owner.owner, session_id=turn.thread_id
                        )
                        is None
                    ):
                        await owner.sessions.create_session(
                            app_name=app.name, user_id=owner.owner, session_id=turn.thread_id
                        )
                    pod_phase("native_session_check", started)
                    prompt_text = (turn.text or "").strip() or attachment_turn_summary_line(
                        list(turn.state.get(STATE_CHAT_ATTACHMENTS) or [])
                    )
                    message = types.Content(role="user", parts=[types.Part(text=prompt_text)])
                else:
                    started = time.monotonic()
                    (review,) = await resolve_pending_mcp_reviews(
                        owner, turn.thread_id, [turn.decision.interrupt_id], use_native_ids=True
                    )
                    invocation_id = review.invocation_id
                    expected_handle = review.reference["pendingHandle"]
                    message = review.confirmation_message(confirmed=turn.decision.confirmed)
                    pod_phase("native_review_resolve", started)
                    started = time.monotonic()
                    await prepare_memory(turn)
                    pod_phase("native_memory_setup", started)
                artifact_service = PodEncryptedArtifactService(owner_id=owner.owner)
                closing: float | None = None
                async with (
                    owner_message_save(owner, turn) as message_saved,
                    pending_resume_scope(approval),
                    queued_input.run_scope(
                        owner.owner,
                        turn.thread_id,
                        turn.run_id,
                        accepting=queued_input.clubbing_admitted(turn.state, resuming=resuming),
                    ) as queued,
                    Runner(
                        app=app,
                        session_service=owner.sessions,
                        memory_service=memory,
                        artifact_service=artifact_service,
                    ) as runner,
                ):
                    # App, connectors, memory and session: all the owner waits for before One starts.
                    timing.record_stage("turn_setup", (time.monotonic() - opened) * 1000)
                    try:
                        if (
                            turn.decision
                            and turn.decision.confirmed
                            and (current_pending_handle() != expected_handle)
                        ):
                            raise ActionDirectiveAuthorityError("Connector review changed.")
                        from hushh_mcp.one_adk.finance_market_tools import turn_quote_snapshot_scope

                        root_model = getattr(getattr(app, "root_agent", None), "model", None)
                        run_provider = getattr(root_model, "provider", None)
                        with bind_mcp_turn(resources), turn_quote_snapshot_scope():
                            async with aclosing(
                                runner.run_async(
                                    user_id=owner.owner,
                                    session_id=turn.thread_id,
                                    invocation_id=invocation_id,
                                    new_message=message,
                                    state_delta=turn.state,
                                    run_config=native_turn_run_config(turn, provider=run_provider),
                                )
                            ) as events:
                                async for event in events:
                                    # Nothing is shown for a message that is not stored.
                                    await message_saved(event)
                                    timing.observe_native(event)
                                    yield event
                                # Duration of normal iterator and runner scope teardown.
                                closing = time.monotonic()
                    finally:
                        queued_input.settle(queued)
                if closing is not None:
                    pod_phase("native_runner_close", closing)
            finally:
                if turn.portfolio_read is not None:
                    turn.portfolio_read.finish()
                if turn.plaid_read is not None:
                    turn.plaid_read.finish()
                if turn.receipt_read is not None:
                    turn.receipt_read.finish()
                await resources.close()

    async def settle_owner_session() -> None:
        with owner.runtime_scope():
            await settle(memory, turn)

    async with aclosing(
        native_chat_frames(
            open_source,
            owner_id=owner.owner,
            conversation_id=turn.thread_id,
            require_access=owner.require_access,
            settle=settle_owner_session,
            admission=admission,
            incarnation=incarnation,
            announce_start=True,
            location_chat_review=turn.state.get(STATE_LOCATION_CHAT_REVIEW) is True,
            portfolio_offer=turn.portfolio_read.offer if turn.portfolio_read else None,
            plaid_offer=turn.plaid_read.offer if turn.plaid_read else None,
            receipt_offer=turn.receipt_read.offer if turn.receipt_read else None,
            subject_id=owner.subject_id,
        )
    ) as frames:
        async for frame in frames:
            yield frame
