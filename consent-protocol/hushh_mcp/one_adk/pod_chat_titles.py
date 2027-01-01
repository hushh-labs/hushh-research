"""Bounded title evaluation after an owner pod saves a secondary chat turn."""

from __future__ import annotations

import asyncio
import logging
import os
import time
from dataclasses import dataclass
from typing import Any

from google.adk.sessions import Session

from hushh_mcp.one_adk.connector_continuation import hidden_continuation_invocations
from hushh_mcp.one_adk.consent_redaction import redaction_for_history
from hushh_mcp.one_adk.conversation_identity import main_chat_role
from hushh_mcp.one_adk.conversation_titles import (
    GENERATED_TITLE,
    MANUAL_TITLE,
    MAX_TITLE_TURNS,
    TITLE_ATTEMPTS,
    clean_title_input,
    generate_titles,
    title_copies_owner,
)
from hushh_mcp.one_adk.external_read_boundary import (
    MESSAGE_READ_TOOLS,
    OUTSIDE_TEXT_TOOLS,
    READ_TOOLS,
)
from hushh_mcp.one_adk.follow_up_suggestions import FOLLOW_UP_TOOL_NAME
from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME
from hushh_mcp.one_adk.output_privacy import public_text
from hushh_mcp.one_adk.turn_completion import successful_answer_completion
from hushh_mcp.services.chat_key import current_request_chat_key
from hushh_mcp.services.pod_subject_work import ends_on_revoke

logger = logging.getLogger(__name__)
_JOB_TIMEOUT = 18.0
_MODEL_TIMEOUT = 12.0
_MAX_JOBS = 4
_WRITE_CAS_ATTEMPTS = 3
_OWNER_WINDOW_SECONDS = 60
_OWNER_WINDOW_LIMIT = 12
_TITLE_ACTIVITIES = READ_TOOLS.keys() | MESSAGE_READ_TOOLS | OUTSIDE_TEXT_TOOLS
_PRESENTATION_ONLY = {FOLLOW_UP_TOOL_NAME, REACTION_TOOL_NAME}
_SUCCESSFUL_SKIP_SUMMARIZATION_STATUSES = frozenset(
    {
        "ok",
        "shown",
        "proposal_ready",
        "review_required",
        "card_offered",
        "draft_opened",
        "completed",
        "success",
        "succeeded",
    }
)
_jobs: set[asyncio.Task[None]] = set()

_EventFingerprint = tuple[str, tuple[tuple[str, bool], ...]]


@dataclass(frozen=True)
class TitleContext:
    invocation: str
    turns: list[dict[str, str]]
    source_ids: tuple[str, ...]
    backfilled: bool
    source_fingerprints: tuple[tuple[str, _EventFingerprint], ...] = ()


def _skip_summarization_succeeded(event: Any) -> bool:
    """True only when every skip_summarization function response reported success."""
    responses = event.get_function_responses() if hasattr(event, "get_function_responses") else []
    if not responses:
        return False
    for response in responses:
        payload = getattr(response, "response", None)
        if not isinstance(payload, dict) or not payload:
            return False
        if (
            payload.get("error")
            or payload.get("error_code")
            or payload.get("ok") is False
            or payload.get("success") is False
        ):
            return False
        status = payload.get("status")
        if (
            not isinstance(status, str)
            or status.strip().lower() not in _SUCCESSFUL_SKIP_SUMMARIZATION_STATUSES
        ):
            return False
    return True


def _turn_has_completed_reply(events: list[Any]) -> bool:
    """True when the turn produced a completed answer, proposal, or review card."""
    if any(successful_answer_completion(event, events) for event in events):
        return True
    for event in events:
        if (
            getattr(event, "author", None) == "user"
            or getattr(event, "partial", False)
            or getattr(event, "interrupted", False)
            or getattr(event, "error_code", None)
        ):
            continue
        is_final = getattr(event, "is_final_response", None)
        if not (callable(is_final) and is_final()):
            continue
        if getattr(event, "long_running_tool_ids", None):
            return True
        actions = getattr(event, "actions", None)
        if getattr(actions, "skip_summarization", False) and _skip_summarization_succeeded(event):
            return True
    return False


def _completed_answer_event(events: list[Any]) -> tuple[Any, str] | None:
    """Return the visible model answer bound to this turn's successful completion."""
    for event in reversed(events):
        if not successful_answer_completion(event, events):
            continue
        if (
            getattr(event, "author", None) != "user"
            and getattr(getattr(event, "content", None), "role", None) == "model"
        ):
            text = public_text(event)
            if text:
                return event, text
        invocation = getattr(event, "invocation_id", None)
        if not invocation:
            continue
        event_ts = getattr(event, "timestamp", 0)
        for prior in reversed(events):
            if (
                getattr(prior, "invocation_id", None) != invocation
                or getattr(prior, "timestamp", 0) > event_ts
                or getattr(prior, "author", None) == "user"
                or getattr(prior, "partial", False)
                or getattr(prior, "interrupted", False)
                or getattr(prior, "error_code", None)
                or getattr(prior, "long_running_tool_ids", None)
                or getattr(getattr(prior, "content", None), "role", None) != "model"
            ):
                continue
            text = public_text(prior)
            if text:
                return prior, text
    return None


def _event_source_fingerprint(event: Any) -> _EventFingerprint:
    """Capture visible text and non-deleted activity parts for a source event."""
    text = public_text(event)
    activities: list[tuple[str, bool]] = []
    for part in event.get_function_calls():
        if isinstance(part.name, str) and part.name in _TITLE_ACTIVITIES:
            activities.append((f"call:{part.name}", False))
    for part in event.get_function_responses():
        if isinstance(part.name, str) and part.name in _TITLE_ACTIVITIES:
            payload = getattr(part, "response", None)
            is_deleted = isinstance(payload, dict) and payload.get("status") == "deleted"
            activities.append((f"resp:{part.name}", is_deleted))
    return (text, tuple(sorted(activities)))


def _sources_still_valid(visible: Session, attempt: TitleContext) -> bool:
    """Verify every event used to derive the title is still visible with unchanged content."""
    if not attempt.source_ids:
        return False
    tagged, _ = redaction_for_history(visible.state)
    hidden = hidden_continuation_invocations(visible.state)
    live_events = {
        event.id: event
        for event in visible.events
        if event.id and event.invocation_id not in tagged and event.invocation_id not in hidden
    }
    if not all(source_id in live_events for source_id in attempt.source_ids):
        return False
    for source_id, expected_fingerprint in attempt.source_fingerprints:
        live_event = live_events.get(source_id)
        if live_event is None or _event_source_fingerprint(live_event) != expected_fingerprint:
            return False
    return True


def title_context(
    session: Session, *, run_id: str | None, allow_backfill: bool = False
) -> TitleContext | None:
    """Use up to three early turns, including a recovered native run's saved opening."""
    tagged, _ = redaction_for_history(session.state)
    hidden = hidden_continuation_invocations(session.state)
    run_by_invocation = {}
    for event in session.events:
        stamp = (event.custom_metadata or {}).get("runId")
        if event.invocation_id and isinstance(stamp, str) and stamp:
            run_by_invocation[event.invocation_id] = stamp
    invocations: dict[str, list[Any]] = {}
    newest = ""
    for event in session.events:
        if event.invocation_id and event.content and event.content.parts:
            stamp = run_by_invocation.get(event.invocation_id)
            newest = f"run:{stamp}" if stamp else f"inv:{event.invocation_id}"
            invocations.setdefault(newest, []).append(event)
    if not newest or (run_id is not None and newest != f"run:{run_id}"):
        return None
    newest_events = invocations[newest]
    if not _turn_has_completed_reply(newest_events):
        return None
    if any(
        event.invocation_id in tagged or event.invocation_id in hidden for event in newest_events
    ):
        return None
    turns: list[dict[str, str]] = []
    source_ids: list[str] = []
    source_fingerprints: dict[str, _EventFingerprint] = {}
    selected = ""
    backfilled = False
    allow_replies = True
    for invocation, events in invocations.items():
        if any(event.invocation_id in hidden for event in events):
            continue
        users = [
            event
            for event in events
            if event.author == "user"
            and event.id
            and public_text(event)
            and not event.get_function_responses()
            and not event.get_function_calls()
            and not (event.partial or event.interrupted or event.error_code)
        ]
        if not users:
            continue
        if len(turns) == MAX_TITLE_TURNS:
            if not allow_backfill:
                return None
            backfilled = True
            break
        # A consented share still occupies an early turn, but contributes no words.
        turn: dict[str, str] = {}
        turns.append(turn)
        if any(event.invocation_id in tagged for event in events):
            allow_replies = False
            continue
        if not _turn_has_completed_reply(events):
            continue
        owner_text = clean_title_input(public_text(users[0]))[:640]
        if not owner_text.strip():
            continue
        turn["owner"] = owner_text
        source_ids.append(users[0].id)
        source_fingerprints[users[0].id] = _event_source_fingerprint(users[0])
        tools: set[str] = set()
        for event in events:
            names = {
                part.name
                for part in (*event.get_function_calls(), *event.get_function_responses())
                if isinstance(part.name, str)
            }
            if names & _TITLE_ACTIVITIES and event.id:
                source_ids.append(event.id)
                source_fingerprints[event.id] = _event_source_fingerprint(event)
            tools.update(names)
        if activities := sorted(tools & _TITLE_ACTIVITIES)[:8]:
            turn["activities"] = ", ".join(activities)
        # A later plain reply can quote a prior tool result. Once an early
        # turn has external context, use only owner text and catalog activities.
        allow_replies = allow_replies and not (tools - _PRESENTATION_ONLY)
        if allow_replies:
            reply_hit = _completed_answer_event(events)
            if reply_hit is not None:
                reply_event, reply_text = reply_hit
                cleaned_reply = clean_title_input(reply_text)[:420]
                if cleaned_reply.strip():
                    turn["assistant"] = cleaned_reply
                    if reply_event.id:
                        source_ids.append(reply_event.id)
                        source_fingerprints[reply_event.id] = _event_source_fingerprint(reply_event)
        selected = invocation
    if not selected or (selected != newest and not backfilled):
        return None
    return TitleContext(
        newest,
        [turn for turn in turns if turn],
        tuple(source_ids),
        backfilled,
        tuple(source_fingerprints.items()),
    )


class _BudgetExhausted(Exception):
    pass


async def _take_budget(owner: Any) -> None:
    from hushh_mcp.services.pod_action_checkpoints import (
        CHAT_TITLES_OBJECT,
        PodActionCheckpointStorage,
    )

    window = int(time.time()) // _OWNER_WINDOW_SECONDS

    def reserve(state: dict[str, Any]) -> None:
        if not state or state.get("window", -1) < window:
            state.update(window=window, count=0)
        if (
            state.get("window") != window
            or state.get("count", _OWNER_WINDOW_LIMIT) >= _OWNER_WINDOW_LIMIT
        ):
            raise _BudgetExhausted
        state["count"] += 1

    # The slot is in the owner's durable Pod storage. A CAS covers concurrent
    # replicas and a replacement process during the same window.
    await PodActionCheckpointStorage(
        owner=owner.owner,
        hushh_id=owner.hushh_id,
        store=owner.log._store,
        require_access=owner.require_access,
        slot=CHAT_TITLES_OBJECT,
    ).change(reserve)


async def evaluate_title(owner: Any, thread_id: str, *, run_id: str | None, model: Any) -> None:
    from hushh_mcp.one_adk.pod_chat_transport import notify_conversation_title_changed
    from hushh_mcp.services.pod_chat_message_delete import readable_sessions
    from hushh_mcp.services.pod_memory_document import current_deletion_fence

    async def context(session: Session, allow_backfill: bool) -> TitleContext | None:
        [visible] = await readable_sessions(owner.log, owner.owner, [session])
        return title_context(visible, run_id=run_id, allow_backfill=allow_backfill)

    async def read() -> Session | None:
        session = await owner.sessions.get_session(
            app_name="hussh_one", user_id=owner.owner, session_id=thread_id
        )
        if (
            not isinstance(session, Session)
            or session.user_id != owner.owner
            or main_chat_role(session) is not False
            or session.state.get(MANUAL_TITLE)
        ):
            return None
        return session

    await owner.require_access()
    session = await read()
    if session is None:
        return
    prior = session.state.get(TITLE_ATTEMPTS) or {}
    tried = prior.get("turns", [])
    if len(tried) >= MAX_TITLE_TURNS or prior.get("backfilled"):
        return
    previous = session.state.get(GENERATED_TITLE)
    allow_backfill = not tried and not previous
    attempt = await context(session, allow_backfill)
    if attempt is None or attempt.invocation in tried:
        return
    claim = {
        **prior,
        "turns": [*tried, attempt.invocation],
        "active": attempt.invocation,
        "backfilled": attempt.backfilled,
    }
    if not await owner.sessions.write_automatic_title(session, attempt=claim):
        return
    try:
        await _take_budget(owner)
    except _BudgetExhausted:
        logger.info("one.chat_titles outcome=rate_limited")
        return

    fence = await current_deletion_fence(owner.owner, hushh_id=owner.hushh_id, log=owner.log)
    if fence is not None and (
        fence.unreadable
        or any(fence.matches_text(value) for turn in attempt.turns for value in turn.values())
        or (previous and fence.matches_text(previous))
    ):
        return
    await owner.require_access()
    async with asyncio.timeout(_MODEL_TIMEOUT):
        result = await generate_titles(
            openings=[
                {
                    "ref": "c0",
                    "turns": attempt.turns,
                    "currentTitle": previous
                    if (
                        isinstance(previous, str)
                        and len(previous) <= 32
                        and clean_title_input(previous) == previous
                    )
                    else None,
                }
            ],
            owner=owner.owner,
            token=owner.authority.local_token(owner.claims),
            model=model,
            timeout=_MODEL_TIMEOUT,
        )
    if len(result.items) != 1 or result.items[0].ref != "c0":
        raise ValueError("Unexpected conversation title reference")
    title = result.items[0].title
    if (
        not title
        or title == previous
        or title_copies_owner(title, [turn["owner"] for turn in attempt.turns])
    ):
        return

    for _cas_attempt in range(_WRITE_CAS_ATTEMPTS):
        await owner.require_access()
        latest = await read()
        if latest is None or latest.state.get(TITLE_ATTEMPTS) != claim:
            return
        [visible_latest] = await readable_sessions(owner.log, owner.owner, [latest])
        if (
            visible_latest.state.get(TITLE_ATTEMPTS) != claim
            or visible_latest.state.get(MANUAL_TITLE)
            or not _sources_still_valid(visible_latest, attempt)
        ):
            return
        fence = await current_deletion_fence(owner.owner, hushh_id=owner.hushh_id, log=owner.log)
        if fence is not None and (
            fence.unreadable
            or fence.matches_text(title)
            or any(fence.matches_text(value) for turn in attempt.turns for value in turn.values())
            or (previous and fence.matches_text(previous))
        ):
            return
        if await owner.sessions.write_automatic_title(
            latest,
            attempt={**claim, "active": None, "source_ids": list(attempt.source_ids)},
            title=title,
        ):
            notify_conversation_title_changed(owner.owner, thread_id)
            return


def schedule_title(owner: Any, thread_id: str, *, run_id: str | None, model: Any) -> None:
    """Detach from response settlement and retain only the bounded request lease."""
    if (
        model is None
        or len(_jobs) >= _MAX_JOBS
        or os.getenv("ONE_CHAT_TITLE_SUMMARIES_ENABLED", "true").lower() == "false"
    ):
        return
    holder = current_request_chat_key()
    if holder is None or not holder.retain():
        return

    async def run() -> None:
        try:
            with ends_on_revoke(owner.subject_id):
                async with asyncio.timeout(min(_JOB_TIMEOUT, holder.remaining_seconds)):
                    await evaluate_title(owner, thread_id, run_id=run_id, model=model)
        except TimeoutError:
            logger.info("one.chat_titles outcome=timeout")
        except Exception as error:
            logger.warning("one.chat_titles outcome=failed error_type=%s", type(error).__name__)

    def finished(task: asyncio.Task[None]) -> None:
        _jobs.discard(task)
        holder.release()

    try:
        task = asyncio.create_task(run())
    except BaseException:
        holder.release()
        raise
    _jobs.add(task)
    task.add_done_callback(finished)


async def drain_title_jobs(timeout: float) -> None:
    tasks = tuple(_jobs)
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.wait(tasks, timeout=timeout)
