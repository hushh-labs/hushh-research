"""What a finished Browser task found, for One in the same owner conversation.

Findings are untrusted website-derived text. They stay in memory only, are
returned to One through the external-read boundary (no tool may act after the
read in that model turn) and are never written to logs or the sealed task log.
Owner, pod and incarnation are verified by the runtime before selection;
this module adds the conversation binding.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Iterable

from pydantic import Field

from hushh_mcp.one_adk.computer_use_agent import FINDINGS_MAX_CHARS

from .contracts import StrictContract
from .task_contracts import BrowserTaskSnapshot, Phase
from .task_state import BrowserTaskState

MAX_TASKS_PER_WAIT = 6
MAX_SOURCES = 12
_POLL_SECONDS = 5.0

SETTLED_PHASES: frozenset[str] = frozenset(
    {"needs_owner", "completed", "unavailable", "outcome_uncertain", "cancelled"}
)
TERMINAL_PHASES: frozenset[str] = frozenset(
    {"completed", "unavailable", "outcome_uncertain", "cancelled"}
)

# Plain reasons for the person. Codes stay in the payload for One's routing.
_REASONS: dict[str, str] = {
    "BROWSER_AUTHORIZATION_ENDED": "Browser access for this task ended, so it stopped.",
    "BROWSER_AUTHORIZATION_EXPIRED": "The task reached its time limit before finishing.",
    "BROWSER_TIME_LIMIT": "The task reached its time limit before finishing.",
    "BROWSER_IDLE_CLOSED": "This session timed out. Continue where you left off.",
    "BROWSER_ACCESS_REVOKED": "Browser access was turned off, so the task stopped at once.",
    "BROWSER_QUALIFICATION_ENDED": "The browser is no longer available on this agent.",
    "BROWSER_STEP_LIMIT": "The task used its full step allowance before finishing.",
    "BROWSER_ACTIVE_TIME_LIMIT": "The task used its full working time before finishing.",
    "BROWSER_NO_PROGRESS": "The task stopped because it kept repeating without new results.",
    "BROWSER_CONTINUATION_REQUIRED": "The task paused at its step allowance and needs you to continue it.",
    "BROWSER_CONTINUATION_LIMIT": "The task reached its step limit.",
    "BROWSER_MODEL_RATE_LIMITED": "The browser model is busy right now.",
    "BROWSER_MODEL_RESULT_MISSING": "The browser finished without reporting what it found.",
    "BROWSER_OWNER_APPROVAL_REQUIRED": "The task is waiting for your approval in the browser card.",
    "BROWSER_MODEL_OBSERVATION_PAUSED": "The task is paused while you are in control.",
    "BROWSER_CREDENTIAL_OWNER_REQUIRED": "The site needs you to sign in or allow a saved login.",
    "BROWSER_CREDENTIAL_VAULT_REQUIRED": "Unlock your vault to let the task use a saved login.",
    "BROWSER_DOWNLOAD_READY": "A download is ready for you to save.",
    "BROWSER_AGENT_HALTED": "The browser is open and waiting for you.",
    "BROWSER_AGENT_STANDBY": "Finished. The browser is open and ready for the next request.",
    "BROWSER_DESTINATION_REFUSED": "That site is outside what the browser is allowed to open.",
    "BROWSER_ACTION_FAILED": "A browser step could not be completed.",
    "BROWSER_NAVIGATION_TIMEOUT": "The page took too long to finish loading.",
    "BROWSER_OUTCOME_UNCERTAIN": "The browser stopped mid-step, so the result is uncertain.",
    "BROWSER_TASK_RECOVERED_NO_REPLAY": "The agent restarted, so this task's result is uncertain.",
}
# Copy that tells the owner the page stayed open is emitted ONLY after a
# verified live owner handoff (phase == "needs_owner" and control_owner == "owner").
_OPEN_OWNER_HANDOFF_REASONS: dict[str, str] = {
    "BROWSER_ACTION_FAILED": "A browser step paused and kept the page open for you to inspect or continue.",
    "BROWSER_NAVIGATION_TIMEOUT": "The page took too long to finish loading. The browser stayed open for you.",
}
_PAUSE_REASONS: dict[str, str] = {
    "login_required": "The site needs you to sign in.",
    "captcha_challenge": "The site is asking for a human check that only you can complete.",
    "mfa_required": "The site needs a verification code from you.",
    "payment_confirmation": "The next step is a payment, which needs your approval.",
    "irreversible_action": "The next step cannot be undone, so it needs your approval.",
    "owner_requested": "The browser is open and waiting for you.",
    "review_required": "The task is waiting for your approval in the browser card.",
}
_PHASE_REASONS: dict[str, str] = {
    "running": "Still working.",
    "needs_owner": "The task is waiting for you in the browser card.",
    "completed": "Finished.",
    "unavailable": "The task stopped before finishing.",
    "outcome_uncertain": "The task stopped mid-step, so the result is uncertain.",
    "cancelled": "The task was stopped.",
}


def result_is_final(task: BrowserTaskState, snapshot: BrowserTaskSnapshot) -> bool:
    """The goal is over, whether the browser closed or stays open for the next one."""
    return snapshot.phase in TERMINAL_PHASES or (
        task.model_completed
        and task.findings is not None
        and snapshot.code in {"BROWSER_AGENT_STANDBY", "BROWSER_AGENT_HALTED"}
    )


class BrowserTaskFindingsV1(StrictContract):
    ordinal: int = Field(ge=1, le=MAX_TASKS_PER_WAIT)
    phase: Phase
    still_working: bool
    reason: str = Field(min_length=1, max_length=200)
    code: str | None = Field(default=None, max_length=128)
    findings: str | None = Field(default=None, max_length=FINDINGS_MAX_CHARS)
    findings_withheld: bool = False
    sources: tuple[str, ...] = Field(default=(), max_length=MAX_SOURCES)


def plain_reason(snapshot: BrowserTaskSnapshot) -> str:
    if snapshot.phase == "completed":
        return _PHASE_REASONS["completed"]
    if snapshot.phase == "outcome_uncertain":
        if snapshot.code == "BROWSER_TASK_RECOVERED_NO_REPLAY":
            return _REASONS["BROWSER_TASK_RECOVERED_NO_REPLAY"]
        return _REASONS["BROWSER_OUTCOME_UNCERTAIN"]
    if (
        snapshot.phase == "needs_owner"
        and snapshot.control_owner == "owner"
        and snapshot.code in _OPEN_OWNER_HANDOFF_REASONS
    ):
        return _OPEN_OWNER_HANDOFF_REASONS[snapshot.code]
    if snapshot.code and snapshot.code in _REASONS:
        return _REASONS[snapshot.code]
    if snapshot.pause_reason:
        return _PAUSE_REASONS[snapshot.pause_reason]
    return _PHASE_REASONS[snapshot.phase]


def task_conversation(task: BrowserTaskState) -> str | None:
    if task.request is not None:
        return task.request.conversation_id
    return task.terminal.conversation_id if task.terminal is not None else None


def select_conversation_tasks(
    tasks: Iterable[BrowserTaskState], conversation_id: str | None
) -> list[BrowserTaskState]:
    """Undelivered tasks of exactly this conversation, oldest first, bounded."""
    if not conversation_id:
        return []
    selected = [
        task
        for task in tasks
        if not task.findings_delivered and task_conversation(task) == conversation_id
    ]
    return selected[-MAX_TASKS_PER_WAIT:]


def findings_for(
    task: BrowserTaskState, snapshot: BrowserTaskSnapshot, ordinal: int
) -> BrowserTaskFindingsV1:
    """Owner-visible state only: a result exists after the owner card shows one."""
    has_result = snapshot.phase in {"completed", "needs_owner"} and snapshot.summary is not None
    text = task.findings if has_result else None
    withheld = bool(text) and task.findings_private
    sources = task.control.visited_pages if task.control is not None else task.sources
    return BrowserTaskFindingsV1(
        ordinal=ordinal,
        phase=snapshot.phase,
        still_working=snapshot.phase not in SETTLED_PHASES,
        reason=plain_reason(snapshot),
        code=snapshot.code,
        findings=None if withheld or not text else text[:FINDINGS_MAX_CHARS],
        findings_withheld=withheld,
        # A page link can carry what the person typed, so it is withheld too.
        sources=() if withheld or task.owner_typed else tuple(sources)[:MAX_SOURCES],
    )


async def wait_until_settled(
    tasks: list[BrowserTaskState],
    snapshot: Callable[[BrowserTaskState], BrowserTaskSnapshot],
    recheck: Callable[[], Awaitable[None]],
    *,
    budget_seconds: float,
    clock: Callable[[], float] = time.monotonic,
    poll_seconds: float = _POLL_SECONDS,
) -> list[BrowserTaskSnapshot]:
    """Wait for every task to finish or need the owner, within ``budget_seconds``.

    Cancellation (the person pressed Stop) propagates at once. ``recheck``
    re-verifies current owner access each round, so revocation ends the wait.
    """
    deadline = clock() + max(0.0, budget_seconds)
    wake = asyncio.Event()
    for task in tasks:
        task.observers.add(wake)
    try:
        while True:
            wake.clear()
            current = [snapshot(task) for task in tasks]
            remaining = deadline - clock()
            if remaining <= 0 or all(item.phase in SETTLED_PHASES for item in current):
                return current
            try:
                await asyncio.wait_for(wake.wait(), timeout=min(poll_seconds, remaining))
            except TimeoutError:
                pass
            await recheck()
    finally:
        for task in tasks:
            task.observers.discard(wake)
