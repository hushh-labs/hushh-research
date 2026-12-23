"""Accepted owner Browser input, separate from task discovery and approval waits."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from .consent import private_commitment
from .contracts import BrowserAction, BrowserRefused
from .task_contracts import BrowserOwnerAccess, BrowserTaskSnapshot
from .task_state import BrowserTaskState

if TYPE_CHECKING:
    from .task_runtime import BrowserTaskRuntime


async def submit_owner_input(
    runtime: BrowserTaskRuntime, access: BrowserOwnerAccess, task_id: str, action: BrowserAction
) -> BrowserTaskSnapshot:
    """Accept one input; the existing cloud delivery owns its execution.

    Return before a website review waits. The owner can discover/confirm
    that exact review through the same task while the input remains parked.
    A repeated transport request joins its commitment, never types twice.
    """
    task = await runtime._task(access, task_id)
    commitment = private_commitment(runtime._request_key, action.model_dump(mode="json"))
    async with task.operation:
        if task.input_worker is not None and not task.input_worker.done():
            if task.input_commitment != commitment:
                raise BrowserRefused("BROWSER_INPUT_PENDING")
            return runtime._snapshot(task)
        control = task.control
        if control is None or control.control_owner != "owner":
            raise BrowserRefused("BROWSER_OWNER_CONTROL_REQUIRED")
        if (action.sequence, action.control_epoch) != (
            control.next_sequence,
            control.control_epoch,
        ):
            raise BrowserRefused("BROWSER_ACTION_REPLAY")
        task.input_commitment = commitment
        task.input_worker = asyncio.create_task(
            _run_input(runtime, task, access, action), name="owner-browser-input"
        )
        task.revision += 1
    # Fast inputs normally settle in this request. A review/slow page must
    # return promptly so another owner request can inspect and approve it.
    await asyncio.wait({task.input_worker}, timeout=0.35)
    return runtime._snapshot(task)


_FATAL_INPUT_CODES = frozenset(
    {
        "BROWSER_STOPPED",
        "BROWSER_CRASHED",
        "BROWSER_OUTCOME_UNCERTAIN",
        "BROWSER_CONTROL_UNAVAILABLE",
        "BROWSER_EXECUTION_NOT_READY",
        "BROWSER_TASK_UNAVAILABLE",
    }
)


def _is_fatal_owner_input_error(task: BrowserTaskState, exc: Exception) -> bool:
    if task.control is not None and task.control.outcome_uncertain:
        return True
    if isinstance(exc, BrowserRefused):
        return exc.code in _FATAL_INPUT_CODES or exc.code.startswith("BROWSER_ACCESS_")
    return False


async def _run_input(
    runtime: BrowserTaskRuntime,
    task: BrowserTaskState,
    access: BrowserOwnerAccess,
    action: BrowserAction,
) -> None:
    try:
        await runtime.input(access, task.binding.task_id, action)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        if not task.closed and task.closing is None:
            if _is_fatal_owner_input_error(task, exc):
                code = exc.code if isinstance(exc, BrowserRefused) else "BROWSER_INPUT_UNCONFIRMED"
                await runtime._lifecycle.close(task, phase="unavailable", code=code)
            else:
                # Recoverable owner browsing hiccups (e.g. Back with empty history,
                # invalid URL, slow-page timeout, or epoch race) must keep the
                # owner's live Chromium session open instead of killing it.
                task.revision += 1
                await runtime._checkpoint(task)
    finally:
        task.input_commitment = None
        if not task.closed and task.closing is None:
            task.revision += 1


_DEBOUNCED_CHECKPOINTS: dict[str, asyncio.Task[None]] = {}


def _schedule_debounced_checkpoint(runtime: BrowserTaskRuntime, task: BrowserTaskState) -> None:
    key = task.binding.task_id
    prev = _DEBOUNCED_CHECKPOINTS.pop(key, None)
    if prev is not None and not prev.done():
        prev.cancel()

    async def _flush() -> None:
        try:
            await asyncio.sleep(0.25)
            if not task.closed and task.closing is None:
                await runtime._checkpoint(task)
        except (asyncio.CancelledError, Exception):
            return
        finally:
            if _DEBOUNCED_CHECKPOINTS.get(key) is asyncio.current_task():
                _DEBOUNCED_CHECKPOINTS.pop(key, None)

    _DEBOUNCED_CHECKPOINTS[key] = asyncio.create_task(
        _flush(), name="owner-browser-debounced-checkpoint"
    )


async def execute_owner_input(
    runtime: BrowserTaskRuntime, access: BrowserOwnerAccess, task_id: str, action: BrowserAction
) -> BrowserTaskSnapshot:
    task = await runtime._task(access, task_id)
    async with task.operation:
        if task.closed or task.control is None:
            raise BrowserRefused("BROWSER_CONTROL_UNAVAILABLE")
        if action.operation == "resize" and task.review is not None:
            raise BrowserRefused("BROWSER_REVIEW_PENDING")
        control = task.control
    # BrowserControl serializes input and checks sequence/epoch at dispatch.
    # Do not hold task metadata/review coordination while a website waits.
    if action.operation in {"type", "keys"}:
        task.owner_typed = True  # before dispatch, so even an uncertain entry counts
    try:
        await control.execute(action, actor="owner")
        if action.operation in {"click", "navigate", "keys", "type"}:
            await runtime._harvest_owner_login(task, promote_pending=False)
    except BaseException:
        if not task.closed and task.closing is None:
            if control.outcome_uncertain:
                task.phase, task.code = "outcome_uncertain", "BROWSER_OUTCOME_UNCERTAIN"
                await runtime._checkpoint(task)
                await runtime._lifecycle.close(task)
        raise
    if not task.closed and task.closing is None:
        if action.operation in {"type", "scroll", "hover", "drag"} and not action.press_enter:
            task.notify_observers()
            _schedule_debounced_checkpoint(runtime, task)
        else:
            pending_cp = _DEBOUNCED_CHECKPOINTS.pop(task.binding.task_id, None)
            if pending_cp is not None and not pending_cp.done():
                pending_cp.cancel()
            await runtime._checkpoint(task)
    return runtime._snapshot(task)
