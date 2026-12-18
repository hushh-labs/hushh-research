"""Pinned native ADK task runner with ephemeral events and fresh handback context."""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from dataclasses import dataclass, field
from uuid import uuid4

from google.adk.agents import LlmAgent
from google.adk.agents.invocation_context import LlmCallsLimitExceededError
from google.adk.agents.run_config import RunConfig
from google.adk.apps import App
from google.adk.models import Gemini
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.hushh_adk.manifest import AgentManifestV2
from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.one_adk.computer_use_agent import (
    FINDINGS_MAX_CHARS,
    BrowserTaskResultV1,
    build_computer_use_agent,
)
from hushh_mcp.runtime_providers.azure_browser_adk import AzureBrowserAdkModel
from hushh_mcp.runtime_providers.lifecycle import close_owned_adk_model

from .adk_history import require_completed_calls
from .adk_plugins import BrowserRecoveryPlugin, BrowserScreenshotWindowPlugin
from .contracts import BrowserRefused
from .control import BrowserControl
from .information import BrowserModelProcessing

_DEFAULT_MAX_RECOVERABLE_ERRORS = 3
_DEFAULT_MAX_SCREENSHOTS_IN_CONTEXT = 6


def build_browser_adk_app(
    root_agent: LlmAgent,
    *,
    control: BrowserControl,
    app_name: str = "pod_browser",
    is_gemini: bool = True,
    max_recoverable_errors: int = _DEFAULT_MAX_RECOVERABLE_ERRORS,
    max_screenshots: int = _DEFAULT_MAX_SCREENSHOTS_IN_CONTEXT,
) -> App:
    """Wrap the Browser specialist in a managed ADK 2.15 App.

    ``resumability_config`` and ``events_compaction_config`` stay intentionally
    unset: Browser enforces exact completed-call continuity via
    ``require_completed_calls`` without unanswered-tool replay or mutating
    ``session.events``. Sliding PNG compaction runs transiently via
    ``BrowserScreenshotWindowPlugin`` (``ContextFilterPlugin``).
    """
    plugins: list[BasePlugin] = []
    if is_gemini:
        plugins.append(
            BrowserRecoveryPlugin(control=control, max_recoverable_errors=max_recoverable_errors)
        )
        plugins.append(BrowserScreenshotWindowPlugin(max_screenshots=max_screenshots))
    cache = None
    if is_gemini:
        from hushh_mcp.one_adk.chat_adk_app import _adk_context_cache_config

        cache = _adk_context_cache_config(root_agent)
    return App(
        name=app_name,
        root_agent=root_agent,
        plugins=plugins,
        **({"context_cache_config": cache} if cache is not None else {}),
    )


@dataclass
class _NativeTask:
    control: BrowserControl
    sessions: InMemorySessionService
    session_id: str
    runner: Runner
    goal: str = field(repr=False)
    calls: int = 0
    segments: int = 0
    confirmation: dict | None = field(default=None, repr=False)
    confirmed_calls: set[str] = field(default_factory=set, repr=False)


class NativeAdkBrowserModel:
    """Model transport supplied by trusted native-model qualification wiring.

    Constructing this adapter does not qualify a provider or a cloud sandbox.
    Task runtime verifies the exact receipt before calling it. Explicit owner
    handback retains the same memory-only session at a completed call boundary,
    using a fresh invocation and observation. It never resubmits the goal or
    enables ADK's unanswered-tool replay. No manual-login observation reaches
    this session, One's transcript or the hub.
    """

    def __init__(self, manifest: AgentManifestV2, model: Gemini | AzureBrowserAdkModel) -> None:
        self._manifest, self._model = manifest, model
        self.model_name = model.model
        self.transport = f"{type(model).__module__}.{type(model).__qualname__}"
        self._tasks: dict[str, _NativeTask] = {}

    async def run(
        self, *, control: BrowserControl, processing: BrowserModelProcessing, goal: str
    ) -> BrowserTaskResultV1:
        if processing.task_goal != goal:
            raise BrowserRefused("BROWSER_PROCESSING_TERMS_MISMATCH")
        try:
            telemetry = private_telemetry().model_copy(
                update={"adk_experimental_telemetry_opt_in": False}
            )
        except ValueError:
            raise BrowserRefused("BROWSER_TELEMETRY_CONTENT_REFUSED") from None
        owner_id = control.binding.owner_id
        task_id = control.binding.task_id
        context = self._tasks.get(task_id)
        if context is None:
            agent = build_computer_use_agent(
                self._manifest,
                control=control,
                model=self._model,
                processing=processing,
                close_control=False,
            )
            sessions = InMemorySessionService()
            session_id = "browser_" + uuid4().hex
            await sessions.create_session(
                app_name="pod_browser", user_id=owner_id, session_id=session_id
            )
            app = build_browser_adk_app(
                agent,
                control=control,
                app_name="pod_browser",
                is_gemini=isinstance(self._model, Gemini),
            )
            context = _NativeTask(
                control,
                sessions,
                session_id,
                Runner(app=app, session_service=sessions),
                goal,
            )
            self._tasks[task_id] = context
        if context.goal != goal:
            raise BrowserRefused("BROWSER_PROCESSING_TERMS_MISMATCH")
        # One model call per action plus a final answer. The automatic
        # continuation ceiling, not the 60-action segment, bounds a run.
        max_calls = int(getattr(control, "action_ceiling", 60) or 60) + 1
        if context.control is not control or context.calls >= max_calls:
            raise BrowserRefused("BROWSER_CONTINUATION_LIMIT")
        runner, sessions, session_id = context.runner, context.sessions, context.session_id
        retained_agent = runner.agent
        if not isinstance(retained_agent, LlmAgent):
            raise BrowserRefused("BROWSER_TASK_COMPOSITION_UNAVAILABLE")
        continuing = bool(context.segments)
        message = (
            await self._continuation_message(context, processing, retained_agent)
            if continuing
            else types.Content(role="user", parts=[types.Part(text=goal)])
        )
        invocation_id = "browser_segment_" + uuid4().hex
        resume_observation = []
        if context.confirmation is not None:
            pending = context.confirmation
            port = control.credentials
            completed = getattr(port, "completed_confirmation", None)
            confirmed = completed == {
                "function_call_id": pending["function_call_id"],
                "operation_id": pending["operation_id"],
            }
            if completed is not None and not confirmed:
                raise BrowserRefused("BROWSER_CREDENTIAL_CONFIRMATION_REFUSED")
            if not confirmed and control.control_epoch == pending["control_epoch"]:
                raise BrowserRefused("BROWSER_OWNER_APPROVAL_REQUIRED")
            # Only the host's settled exact operation acknowledges Allow. A
            # later explicit manual handback declines the paused hand instead.
            resume_observation = list(message.parts or ())
            message = types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(
                            id=pending["confirmation_id"],
                            name="adk_request_confirmation",
                            response={
                                "confirmed": confirmed,
                                "payload": {
                                    "task_id": task_id,
                                    "operation_id": pending["operation_id"],
                                },
                            },
                        )
                    )
                ],
            )
            invocation_id = pending["invocation_id"]
            context.confirmed_calls.add(pending["function_call_id"])
            context.confirmation = None
        context.segments += 1
        result: BrowserTaskResultV1 | None = None
        last_model_text: str | None = None
        settled_call_ids: set[str | None] = set()
        try:
            with suppress_instrumentation():
                # Never past the task's own wall clock: a timeout here is the
                # time limit, reported as such rather than a generic failure.
                segment_seconds = min(900.0, control.remaining_seconds())
                if segment_seconds <= 0:
                    raise BrowserRefused("BROWSER_TIME_LIMIT")
                async with asyncio.timeout(segment_seconds):
                    async with aclosing(
                        runner.run_async(
                            user_id=owner_id,
                            session_id=session_id,
                            # Explicit fresh ID prevents ADK from selecting an
                            # unfinished invocation and replaying its tool call.
                            invocation_id=invocation_id,
                            new_message=message,
                            run_config=RunConfig(
                                max_llm_calls=max(1, max_calls - context.calls),
                                telemetry=telemetry,
                                # ADK 2.14 retains completed tool context, but
                                # substitutes the handback for the original
                                # root-task input. Restore only that approved
                                # input transiently, never another session turn.
                                model_input_context=[
                                    types.Content(
                                        role="user",
                                        parts=[types.Part(text=context.goal), *resume_observation],
                                    )
                                ]
                                if continuing
                                else None,
                            ),
                        )
                    ) as events:
                        async for event in events:
                            settled_call_ids.update(fr.id for fr in event.get_function_responses())
                            if (
                                context.confirmation is not None
                                and context.confirmation["function_call_id"] in settled_call_ids
                            ):
                                break  # Drain SDK's pending result before closing its iterator.
                            confirmations = [
                                fc
                                for fc in event.get_function_calls()
                                if fc.name == "adk_request_confirmation"
                            ]
                            if confirmations:
                                port = control.credentials
                                selected = getattr(port, "sdk_confirmation", None)
                                if len(confirmations) != 1 or selected is None:
                                    raise BrowserRefused("BROWSER_CREDENTIAL_CONFIRMATION_REFUSED")
                                fc = confirmations[0]
                                original = (fc.args or {}).get("originalFunctionCall", {})
                                if (
                                    not fc.id
                                    or original.get("id") != selected["function_call_id"]
                                    or original.get("name") != "use_saved_website_login"
                                ):
                                    raise BrowserRefused("BROWSER_CREDENTIAL_CONFIRMATION_REFUSED")
                                context.confirmation = {
                                    **selected,
                                    "confirmation_id": fc.id,
                                    "control_epoch": control.control_epoch,
                                    "invocation_id": event.invocation_id,
                                }
                                result = BrowserTaskResultV1(
                                    outcome="needs_owner",
                                    summary="Sign in requires the owner's Allow.",
                                )
                                if selected["function_call_id"] in settled_call_ids:
                                    break
                                continue  # SDK yields its dynamic-request marker immediately next.
                            if (
                                event.content
                                and event.content.role == "model"
                                and not event.partial
                            ):
                                context.calls += 1
                                text_chunks = [
                                    str(part.text).strip()
                                    for part in (event.content.parts or ())
                                    if getattr(part, "text", None)
                                    and not getattr(part, "thought", False)
                                    and str(part.text).strip()
                                ]
                                if text_chunks and not event.get_function_calls():
                                    last_model_text = "\n".join(text_chunks)
                            # Pinned ADK task completion is event.output,
                            # validated by finish_task. Drain the terminal event
                            # before closing so ADK releases its caller context.
                            if event.author == retained_agent.name and event.output is not None:
                                await control.require_model_observation()
                                result = BrowserTaskResultV1.model_validate(event.output)
            if result is None and last_model_text:
                # Some native Computer Use models finish with a plain-text summary
                # instead of invoking finish_task. Seal it safely under the active
                # observation fence rather than discarding a completed run.
                await control.require_model_observation()
                result = BrowserTaskResultV1(
                    outcome="completed",
                    summary=last_model_text[: FINDINGS_MAX_CHARS - 50],
                )
            if result is None:
                raise BrowserRefused("BROWSER_MODEL_RESULT_MISSING")
            if result.outcome != "needs_owner":
                await self.release_task(control.binding)
            return result
        except asyncio.CancelledError:
            # The iterator joins before takeover can acknowledge. Keep history
            # for explicit handback at a completed-call boundary only.
            raise
        except TimeoutError:
            await self.release_task(control.binding)
            raise BrowserRefused("BROWSER_TIME_LIMIT") from None
        except LlmCallsLimitExceededError:
            await self.release_task(control.binding)
            raise BrowserRefused("BROWSER_STEP_LIMIT") from None
        except BrowserRefused as exc:
            if exc.code not in {
                "BROWSER_MODEL_OBSERVATION_PAUSED",
                "BROWSER_OWNER_APPROVAL_REQUIRED",
            }:
                await self.release_task(control.binding)
            raise
        except Exception as exc:
            # ADK's PluginManager wraps exceptions raised from plugin callbacks
            # in RuntimeError(...) from <original>; preserve exact BrowserRefused.
            cause = exc.__cause__
            if isinstance(cause, BrowserRefused):
                if cause.code not in {
                    "BROWSER_MODEL_OBSERVATION_PAUSED",
                    "BROWSER_OWNER_APPROVAL_REQUIRED",
                }:
                    await self.release_task(control.binding)
                raise cause from None
            await self.release_task(control.binding)
            raise

    async def _continuation_message(
        self, context: _NativeTask, processing: BrowserModelProcessing, agent: LlmAgent
    ) -> types.Content:
        control = context.control
        session = await context.sessions.get_session(
            app_name="pod_browser", user_id=control.binding.owner_id, session_id=context.session_id
        )
        if session is None:
            raise BrowserRefused("BROWSER_CONTINUATION_UNAVAILABLE")
        require_completed_calls(
            session.events,
            pending_confirmation=(context.confirmation or {}).get("confirmation_id"),
            confirmed_calls=context.confirmed_calls,
        )
        epoch = await control.require_model_observation()
        await processing.require()
        await control.require_model_observation(expected_epoch=epoch)
        frame = control.latest_frame
        if frame is None or frame.sequence != control.next_sequence - 1:
            raise BrowserRefused("BROWSER_CONTINUATION_UNAVAILABLE")
        for toolset in agent.tools:
            prepare = getattr(toolset, "prepare_continuation", None)
            if prepare is not None:
                await prepare()
        return types.Content(
            role="user",
            parts=[
                types.Part(
                    text="The owner has handed back this same browser task. Inspect the fresh screen, continue unfinished work, and do not repeat completed actions. Previously unanswered or uncertain effects are not authorized for replay."
                ),
                types.Part.from_bytes(data=frame.png, mime_type="image/png"),
            ],
        )

    async def release_task(self, binding) -> None:
        context = self._tasks.get(binding.task_id)
        if context is None:
            return
        if context.control.binding != binding:
            raise BrowserRefused("BROWSER_BINDING_REFUSED")
        sibling_tasks_active = any(tid != binding.task_id for tid in self._tasks)
        try:
            async with asyncio.timeout(10):
                await context.runner.close()
                await context.sessions.delete_session(
                    app_name="pod_browser", user_id=binding.owner_id, session_id=context.session_id
                )
                if not sibling_tasks_active:
                    await close_owned_adk_model(self._model)
        except BaseException:
            raise BrowserRefused("BROWSER_MODEL_STOP_UNCONFIRMED") from None
        self._tasks.pop(binding.task_id, None)
