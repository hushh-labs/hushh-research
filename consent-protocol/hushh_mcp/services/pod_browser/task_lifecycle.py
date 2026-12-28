"""Joined execution, expiry and shutdown for one Browser task.

This owner seals terminal state and clears private references before releasing
update admission. BrowserTaskRuntime retains authenticated owner operations.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

from hushh_mcp.one_adk.computer_use_agent import OWNER_SUMMARY_MAX_CHARS, BrowserTaskResultV1

from .contracts import BrowserRefused
from .control import BrowserControl
from .task_contracts import (
    BrowserCapability,
    BrowserLauncherPort,
    BrowserModelPort,
    BrowserReviewAuthorityPort,
    BrowserTaskSnapshot,
    Phase,
)
from .task_state import BrowserTaskState

logger = logging.getLogger(__name__)

# A finished browser One holds open for the next command in the conversation.
STANDBY_CODE = "BROWSER_AGENT_STANDBY"
_CLOSE_RETRY_MAX_SECONDS = 30

# Benign model-action or turn-budget stop codes where the browser process itself
# is healthy and no uncertain side effect occurred. Pause under owner control so
# the live page remains open for manual takeover or follow-up instead of wiping
# the pane into a blank terminal state. Security, consent, SSRF, destination,
# auth, rate-limit, and uncertain-outcome refusals still fail closed and close.
_RECOVERABLE_OWNER_PAUSE_CODES: frozenset[str] = frozenset(
    {
        "BROWSER_NATIVE_ACTION_UNSUPPORTED",
        "BROWSER_COORDINATES_INVALID",
        "BROWSER_ACTION_INVALID",
        "BROWSER_WAIT_LIMIT",
        "BROWSER_ACTION_FAILED",
        "BROWSER_NAVIGATION_TIMEOUT",
        "BROWSER_STEP_LIMIT",
        "BROWSER_ACTIVE_TIME_LIMIT",
        "BROWSER_NO_PROGRESS",
        "BROWSER_MODEL_RESULT_MISSING",
        "BROWSER_CONTINUATION_LIMIT",
    }
)


def _owner_summary(text: str) -> str:
    if len(text) <= OWNER_SUMMARY_MAX_CHARS:
        return text
    return text[: OWNER_SUMMARY_MAX_CHARS - 1].rstrip() + "\u2026"


class BrowserTaskLifecycle:
    def __init__(
        self,
        *,
        launcher: BrowserLauncherPort,
        model: BrowserModelPort,
        reviews: BrowserReviewAuthorityPort,
        clock: Callable[[], float],
        capability: Callable[[], BrowserCapability],
        draining: Callable[[], bool],
        checkpoint: Callable[[BrowserTaskState], Awaitable[None]],
        snapshot: Callable[[BrowserTaskState], BrowserTaskSnapshot],
        credentials_factory=None,
    ) -> None:
        self._launcher, self._model, self._reviews, self._clock = launcher, model, reviews, clock
        self._capability, self._draining = capability, draining
        self._checkpoint, self._snapshot = checkpoint, snapshot
        self._credentials_factory = credentials_factory

    async def run(self, task: BrowserTaskState) -> None:
        close = False
        try:
            if (
                task.processing is None
                or task.consent is None
                or task.authority is None
                or task.request is None
            ):
                raise BrowserRefused("BROWSER_TASK_COMPOSITION_UNAVAILABLE")
            await task.processing.require()  # approve provider/screens before allocating a worker
            task.processing_approved = True
            if task.closed or task.closing is not None or self._draining():
                return
            initial_launch = task.control is None
            if task.control is None:
                async with asyncio.timeout(30):
                    executor = await self._launcher.launch(
                        task.binding,
                        allowed_origins=task.request.allowed_origins,
                        consent=task.consent,
                        authority=task.authority,
                    )
                task.control = BrowserControl(
                    binding=task.binding,
                    readiness=self._launcher.readiness,
                    executor=executor,
                    authority=task.authority,
                    wall_clock=self._clock,
                    on_change=task.notify_observers,
                )
                await task.control.initialize()
                if self._credentials_factory is not None:
                    task.control.credentials = self._credentials_factory(task)
            if initial_launch and task.request.start_paused:
                from .contracts import BrowserAction

                task.interactive_session = True
                seed_url = task.request.allowed_origins[0] if task.request.allowed_origins else None
                seed_action = BrowserAction(
                    operation="navigate" if seed_url else "observe",
                    sequence=task.control.next_sequence,
                    control_epoch=task.control.control_epoch,
                    **({"url": seed_url} if seed_url is not None else {}),
                )
                await task.control.execute(seed_action, actor="agent")
                await task.control.take_control()
                if not seed_url:
                    task.model_completed = True
                task.phase, task.code = "needs_owner", "BROWSER_AGENT_HALTED"
                await self._checkpoint(task)
                return
            if task.resume_on_run:
                task.resume_on_run = False
                if task.control.control_owner == "owner":
                    await task.control.resume_agent()
                elif task.control.standby:
                    await task.control.leave_standby()
            await task.control.require_model_observation()
            task.phase, task.code = "running", None
            task.notify_observers()
            result = await self._model.run(
                control=task.control, processing=task.processing, goal=task.request.goal
            )
            if task.closing is not None:
                return
            result = BrowserTaskResultV1.model_validate(result)
            await task.control.require_model_observation()
            # The owner card and sealed log keep their existing 2000-character
            # contract, so an older build can still replay this log.
            task.phase = result.outcome
            task.summary = _owner_summary(result.summary)
            # Findings for One stay in memory. Selected owner information or a
            # signed-in page means the result may hold private values, so One
            # is told a result exists but never receives its text.
            task.findings = result.summary
            task.findings_private = bool(
                task.private_context or task.request.fields or task.owner_typed
            )
            if (
                task.phase == "completed"
                and task.control.downloads
                and task.control.downloads.offers
            ):
                if task.access is not None:
                    await task.control.downloads.stage_pending(
                        thread_id=task.binding.task_id,
                        check=task.access.check,
                    )
                task.model_completed = True
                task.phase, task.code = "needs_owner", "BROWSER_DOWNLOAD_READY"
            elif task.phase == "completed" and task.control.held_by_agent:
                # The owner gave this browser to One, so it stays with One
                # (and the owner's pointer stays locked) until they take over.
                await task.control.enter_standby()
                task.model_completed = True
                task.phase, task.code = "needs_owner", STANDBY_CODE
            elif task.phase == "completed" and task.interactive_session:
                await task.control.take_control()
                task.model_completed = True
                task.phase, task.code = "needs_owner", "BROWSER_AGENT_HALTED"
            # A completed task is terminal in the owner interface. Release its
            # browser now, rather than retaining invisible compute until idle.
            close = task.phase in {"completed", "unavailable", "outcome_uncertain", "cancelled"}
            if not close:
                await self._checkpoint(task)
        except asyncio.CancelledError:
            task.resume_on_run = False
            # Takeover fences the epoch before cancelling the provider task.
            # A dispatch cancelled in-flight is fenced uncertain by BrowserControl.
            if task.control and task.control.outcome_uncertain:
                task.phase, task.code = "outcome_uncertain", "BROWSER_OUTCOME_UNCERTAIN"
                await self._checkpoint(task)
            raise
        except Exception as exc:
            task.resume_on_run = False
            if task.closing is not None:
                return
            from hushh_mcp.runtime_providers.dependency_health import is_resource_exhausted

            code = (
                exc.code
                if isinstance(exc, BrowserRefused)
                else "BROWSER_MODEL_RATE_LIMITED"
                if is_resource_exhausted(exc)
                else "BROWSER_TASK_UNAVAILABLE"
            )
            if code in {"BROWSER_MODEL_STOP_UNCONFIRMED", "BROWSER_LAUNCH_STOP_UNCONFIRMED"}:
                task.stop_refusal = code
            task.code = code
            if task.control and task.control.outcome_uncertain:
                task.phase = "outcome_uncertain"
            elif code in {
                "BROWSER_OWNER_APPROVAL_REQUIRED",
                "BROWSER_MODEL_OBSERVATION_PAUSED",
                "BROWSER_CONTINUATION_REQUIRED",
                "BROWSER_CREDENTIAL_OWNER_REQUIRED",
                "BROWSER_CREDENTIAL_VAULT_REQUIRED",
            }:
                task.phase = "needs_owner"
            elif (
                code in _RECOVERABLE_OWNER_PAUSE_CODES
                and task.control is not None
                and task.control.control_owner in {"agent", "owner"}
                and task.control.latest_frame is not None
            ):
                try:
                    if task.control.control_owner == "agent":
                        await task.control.take_control()
                    task.phase = "needs_owner"
                except Exception:
                    task.phase = "unavailable"
            else:
                task.phase = "unavailable"
            # Metadata-only warning: never include URLs, goals, screenshots, or summaries.
            # Use `reason=` rather than `code=` so OAuth `code=` log redaction preserves safe enum codes.
            logger.warning(
                "pod_browser.worker_stopped reason=%s phase=%s task_id=%s exc_type=%s",
                code,
                task.phase,
                task.binding.task_id,
                type(exc).__name__,
            )
            close = task.phase in {"unavailable", "outcome_uncertain"}
            if not close:
                await self._checkpoint(task)
        # A failed shutdown remains repairable; do not catch and retry our own
        # failure as though it were another model error.
        if close:
            await self.close(task)

    async def monitor(self, task: BrowserTaskState) -> None:
        delay = 1
        try:
            while not task.closed:
                await asyncio.sleep(delay)
                if task.closed or task.access is None:
                    return
                # Revocation, loss of the browser, the time limit and idling
                # each stop the task at once, with its own true reason.
                stop: tuple[Phase, str] | None = None
                try:
                    await task.access.check()
                    if not self._capability().available:
                        stop = ("unavailable", "BROWSER_QUALIFICATION_ENDED")
                    elif task.binding.expires_at <= self._clock():
                        stop = ("unavailable", "BROWSER_TIME_LIMIT")
                except Exception:
                    stop = ("cancelled", "BROWSER_AUTHORIZATION_ENDED")
                if stop is None and task.control is not None:
                    try:
                        if await task.control.close_if_idle():
                            stop = ("unavailable", "BROWSER_IDLE_CLOSED")
                    except Exception:
                        # Already fenced as idle; the joined close below retries the driver.
                        stop = ("unavailable", "BROWSER_IDLE_CLOSED")
                if stop is not None:
                    try:
                        await self.close(task, phase=stop[0], code=stop[1])
                        return
                    except BrowserRefused as exc:
                        # One failed shutdown must not leave Chromium running with
                        # nothing left to stop it. Keep trying, less often.
                        delay = min(delay * 2, _CLOSE_RETRY_MAX_SECONDS)
                        logger.warning(
                            "pod_browser.close_retry reason=%s task_id=%s next_seconds=%s",
                            exc.code,
                            task.binding.task_id,
                            delay,
                        )
        except asyncio.CancelledError:
            raise

    async def cancel_worker(
        self, task: BrowserTaskState, *, except_task: asyncio.Task | None = None
    ) -> None:
        worker = task.worker
        if worker and worker not in {asyncio.current_task(), except_task} and not worker.done():
            worker.cancel()
            try:
                async with asyncio.timeout(15):
                    await worker
            except asyncio.CancelledError:
                pass
            except TimeoutError:
                task.stop_refusal = "BROWSER_MODEL_STOP_UNCONFIRMED"
                raise BrowserRefused("BROWSER_MODEL_STOP_UNCONFIRMED") from None

    async def close(
        self, task: BrowserTaskState, *, phase: Phase | None = None, code: str | None = None
    ) -> None:
        # Join the same terminal write/review release across owner cancellation,
        # expiry and update drain. Caller cancellation cannot cancel teardown.
        if task.closing is None or (task.closing.done() and not task.closed):
            if task.closed:
                return
            if phase is not None and task.close_payload is None:
                task.phase, task.code = phase, code
            task.closing = asyncio.create_task(
                self._close_once(task, asyncio.current_task()), name="owner-browser-close"
            )
        await asyncio.shield(task.closing)

    async def _close_once(self, task: BrowserTaskState, initiator: asyncio.Task | None) -> None:
        if task.closed:
            return
        # Close is out-of-band. The update permit remains held until shutdown
        # and pending-provider termination both acknowledge success.
        try:
            if task.close_payload is None:
                await self._quiesce(task, initiator)
                task.revision += 1
            task.closed, task.review = True, None
            await self._checkpoint(task)  # sealed shutdown state precedes any update idle receipt
        except BaseException:
            task.closed = False
            task.review = None
            if task.close_payload is None:
                task.revision += 1
                task.code = task.stop_refusal or "BROWSER_CLOSE_UNCONFIRMED"
                task.phase = (
                    "outcome_uncertain"
                    if task.control and task.control.outcome_uncertain
                    else "unavailable"
                )
            raise BrowserRefused(task.stop_refusal or "BROWSER_CLOSE_UNCONFIRMED") from None
        # Keep only the terminal owner-visible result and a keyed deduplication
        # commitment. The original session closure captures a bearer credential.
        # Successful teardown must release it, the private goal and all ports.
        task.detach_terminal(self._snapshot(task))
        task.close_payload = None
        await task.permit.release()
        task.finished.set()

    async def _quiesce(self, task: BrowserTaskState, initiator: asyncio.Task | None) -> None:
        stop = asyncio.create_task(task.control.stop()) if task.control else None
        try:
            # Begin the epoch fence first, then cancel calls that may hold the
            # control lock while awaiting owner approval. Waiting for stop's
            # lock before cancelling those calls deadlocks the approval path.
            await asyncio.sleep(0)
            starting = task.starting
            if starting is not None and starting is not initiator and not starting.done():
                starting.cancel()
                await asyncio.gather(starting, return_exceptions=True)
            input_worker = task.input_worker
            if (
                input_worker is not None
                and input_worker is not initiator
                and not input_worker.done()
            ):
                input_worker.cancel()
                await asyncio.gather(input_worker, return_exceptions=True)
            await self.cancel_worker(task, except_task=initiator)
            credentials = task.credential_worker
            if credentials and credentials is not initiator and not credentials.done():
                credentials.cancel()
                await asyncio.gather(credentials, return_exceptions=True)
        finally:
            if stop is not None:
                async with asyncio.timeout(35):
                    await asyncio.shield(stop)
        monitor = task.monitor
        saving = task.save_worker
        if saving is not None and saving is not initiator and not saving.done():
            # Stop has already terminated Browser. Join the owner's admitted
            # Files write before dropping custody/update permits; don't cancel
            # a provider write whose durable outcome must be reconciled.
            try:
                async with asyncio.timeout(60):
                    await asyncio.shield(saving)
            except TimeoutError:
                raise BrowserRefused("BROWSER_DOWNLOAD_SAVE_UNCONFIRMED") from None
            except asyncio.CancelledError:
                if not saving.cancelled():
                    raise
            except Exception:
                pass  # exact created-file identity survives for read-only reconciliation
        if monitor and monitor is not initiator:
            monitor.cancel()
            try:
                await monitor
            except asyncio.CancelledError:
                pass
        if task.stop_refusal:
            raise BrowserRefused(task.stop_refusal)
        if task.control and task.control.outcome_uncertain:
            task.phase, task.code = "outcome_uncertain", "BROWSER_OUTCOME_UNCERTAIN"
        release_model = getattr(self._model, "release_task", None)
        if release_model is not None:
            await release_model(task.binding)
        await self._reviews.release(task.binding)
