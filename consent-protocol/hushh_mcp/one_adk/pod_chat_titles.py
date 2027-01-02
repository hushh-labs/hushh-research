"""Bounded title evaluation after an owner pod saves a secondary chat turn."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from google.adk.sessions import Session

from hushh_mcp.one_adk.chat_exchange_removal import REMOVED_NOTE
from hushh_mcp.one_adk.connector_continuation import hidden_continuation_invocations
from hushh_mcp.one_adk.consent_redaction import redaction_for_history
from hushh_mcp.one_adk.conversation_identity import main_chat_role
from hushh_mcp.one_adk.conversation_titles import (
    GENERATED_TITLE,
    MANUAL_TITLE,
    MAX_GENERATED_TITLE_LENGTH,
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
from hushh_mcp.one_adk.follow_up_suggestions import (
    A2UI_SIDECAR_TOOL_NAME,
    FILE_OFFER_TOOL_NAME,
    FOLLOW_UP_TOOL_NAME,
)
from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME
from hushh_mcp.one_adk.output_privacy import public_text
from hushh_mcp.one_adk.turn_completion import newest_turn_settled, successful_answer_completion
from hushh_mcp.services.chat_key import current_request_chat_key
from hushh_mcp.services.pod_subject_work import ends_on_revoke

logger = logging.getLogger(__name__)
_JOB_TIMEOUT = 18.0
_MODEL_TIMEOUT = 12.0
_MAX_JOBS = 12
_OWNER_WINDOW_SECONDS = 60
_OWNER_WINDOW_LIMIT = 12
_BACKFILL_BATCH_LIMIT = 10
_BACKFILL_RETRY_SECONDS = 60.0
_BACKFILL_RECENT_GRACE_SECONDS = 10.0
_OWNER_LOCAL_ACTIVITY_TOOLS = frozenset(
    {
        "read_portfolio_context",
        "read_plaid_mirror",
        "sync_plaid_connector",
        "get_market_quotes",
        "list_tasks",
        "create_task",
        "update_task",
        "list_my_connections",
        "get_my_location",
        "propose_location_action",
        "manage_connector",
        "search_wiki",
        "list_wiki_pages",
        "read_wiki_page",
        "save_wiki_page",
        "list_chats",
        "search_chats",
    }
)
_TITLE_ACTIVITIES = (
    READ_TOOLS.keys() | MESSAGE_READ_TOOLS | OUTSIDE_TEXT_TOOLS | _OWNER_LOCAL_ACTIVITY_TOOLS
)
_PRESENTATION_ONLY = frozenset(
    {
        FOLLOW_UP_TOOL_NAME,
        REACTION_TOOL_NAME,
        A2UI_SIDECAR_TOOL_NAME,
        FILE_OFFER_TOOL_NAME,
        "load_skill",
        "load_tools",
        "get_current_time",
    }
)
_jobs: set[asyncio.Task[None]] = set()
_backfill_active_owners: set[str] = set()
_backfill_retry_after: OrderedDict[str, float] = OrderedDict()


@dataclass(frozen=True)
class TitleContext:
    invocation: str
    turns: list[dict[str, str]]
    source_ids: tuple[str, ...]
    backfilled: bool


def _is_visible_model_answer(event: Any) -> bool:
    text = public_text(event)
    return (
        getattr(event, "author", None) != "user"
        and getattr(getattr(event, "content", None), "role", None) == "model"
        and not any(
            getattr(event, field, False)
            for field in ("partial", "interrupted", "error_code", "long_running_tool_ids")
        )
        and bool(text)
        and text != REMOVED_NOTE
    )


def _turn_has_completed_answer(events: list[Any]) -> bool:
    """True when the turn settled with a visible answer, including sidecar/skip_summarization endings."""
    if any(successful_answer_completion(event, events) for event in events):
        return True
    if not newest_turn_settled(events):
        return False
    if any(
        getattr(event, "error_code", None)
        or getattr(event, "interrupted", False)
        or getattr(event, "long_running_tool_ids", None)
        for event in events
        if getattr(event, "author", None) != "user"
    ):
        return False
    return any(_is_visible_model_answer(event) for event in events)


def _latest_assistant_answer(events: list[Any]) -> Any | None:
    """Return the latest non-user model event carrying visible answer text."""
    for event in reversed(events):
        if _is_visible_model_answer(event):
            return event
    return None


def _bind_title_model(owner: Any, model: Any) -> Any:
    """Bind invocation authority when an unbound ManagedPrimaryTextModel is reused for titles."""
    if model is None:
        return None
    from hushh_mcp.runtime_providers.managed_text import ManagedPrimaryTextModel

    if isinstance(model, ManagedPrimaryTextModel) and model.require_current is None:
        return model.model_copy(update={"require_current": owner.require_access})
    return model


def _default_backfill_model(owner: Any) -> Any | None:
    """Resolve the pod's owner-admitted model for background read-time backfill.

    Follows the exact same target authority order as live pod turns:
    sealed owner selection -> owner Azure MI -> Sentinel -> hosted/user ADC -> explicit managed.
    Never falls back to managed Vertex for per-turn BYOK or unavailable targets.
    """
    try:
        from api.routes.one.pod_turn import (
            PodTurnRequest,
            _resolve_model,
            _resolve_owner_target,
        )
        from hushh_mcp.one_adk.text_runtime import _runtime_model

        options = PodTurnRequest(message="title_backfill")
        provider, model = _resolve_model(options)
        options, (provider, model, mode) = _resolve_owner_target(options, provider, model)
        resolved = _runtime_model(
            runtime_model=model,
            runtime_provider=provider,
            runtime_mode=mode,
            runtime_credential=options.runtime_credential,
            runtime_credential_transport=(
                "vertex_api_key"
                if options.runtime_credential_transport == "vertex_api_key"
                else "developer_api"
            ),
            runtime_vertex_project=options.vertex_project,
            runtime_vertex_location=options.vertex_location,
        )
        return _bind_title_model(owner, resolved)
    except Exception as error:  # noqa: BLE001 - per-turn BYOK or unavailable target skips read-time backfill
        logger.info(
            "one.chat_titles outcome=backfill_model_unavailable error_type=%s", type(error).__name__
        )
        return None


def _is_live_activity_part(part: Any) -> bool:
    name = getattr(part, "name", None)
    if not isinstance(name, str) or name not in _TITLE_ACTIVITIES:
        return False
    response = getattr(part, "response", None)
    if isinstance(response, dict) and response == {"status": "deleted"}:
        return False
    return True


def _sources_still_visible(visible: Session, source_ids: tuple[str, ...]) -> bool:
    """True when every event used to derive the title still exists intact and non-redacted."""
    if not source_ids:
        return False
    tagged, _ = redaction_for_history(visible.state)
    hidden = hidden_continuation_invocations(visible.state)
    events_by_id = {event.id: event for event in visible.events if event.id}
    for source_id in source_ids:
        event = events_by_id.get(source_id)
        if event is None:
            return False
        if event.invocation_id in tagged or event.invocation_id in hidden:
            return False
        text = public_text(event)
        has_text = bool(text) and text != REMOVED_NOTE
        has_activity = any(
            _is_live_activity_part(part)
            for part in (*event.get_function_calls(), *event.get_function_responses())
        )
        if not has_text and not has_activity:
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
    if not _turn_has_completed_answer(newest_events):
        return None
    if any(
        event.invocation_id in tagged or event.invocation_id in hidden for event in newest_events
    ):
        return None
    turns: list[dict[str, str]] = []
    source_ids: list[str] = []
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
            and public_text(event) != REMOVED_NOTE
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
        if not _turn_has_completed_answer(events):
            continue
        owner_text = clean_title_input(public_text(users[0]))[:640]
        if not owner_text.strip():
            continue
        turn["owner"] = owner_text
        source_ids.append(users[0].id)
        tools: set[str] = set()
        for event in events:
            names = {
                part.name
                for part in (*event.get_function_calls(), *event.get_function_responses())
                if isinstance(part.name, str)
            }
            if names & _TITLE_ACTIVITIES and event.id:
                source_ids.append(event.id)
            tools.update(names)
        if activities := sorted(tools & _TITLE_ACTIVITIES)[:8]:
            turn["activities"] = ", ".join(activities)
        # A later plain reply can quote a prior tool result. Once an early
        # turn has external context, use only owner text and catalog activities.
        allow_replies = allow_replies and not (tools - _PRESENTATION_ONLY)
        if allow_replies:
            answer = _latest_assistant_answer(events)
            if answer is not None:
                answer_text = clean_title_input(public_text(answer))[:420]
                if answer_text.strip():
                    turn["assistant"] = answer_text
                    if answer.id:
                        source_ids.append(answer.id)
        selected = invocation
    if not selected or (selected != newest and not backfilled):
        return None
    return TitleContext(newest, [turn for turn in turns if turn], tuple(source_ids), backfilled)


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


async def _release_claim(
    owner: Any, session: Session, *, claim: dict[str, Any], prior_raw: dict[str, Any] | None
) -> None:
    """Best-effort CAS release so a transient failure never permanently bricks titling."""
    try:
        latest = await owner.sessions.get_session(
            app_name=session.app_name,
            user_id=owner.owner,
            session_id=session.id,
        )
        if latest is None or latest.state.get(TITLE_ATTEMPTS) != claim:
            return
        await owner.sessions.write_automatic_title(
            latest,
            attempt=prior_raw,
            expected_attempts=claim,
            check_expected=True,
        )
    except Exception:  # noqa: BLE001 - best-effort cleanup; never masks the root failure
        pass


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

    bound_model = _bind_title_model(owner, model)
    await owner.require_access()
    session = await read()
    if session is None:
        return
    prior_raw = session.state.get(TITLE_ATTEMPTS)
    prior = prior_raw if isinstance(prior_raw, dict) else {}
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
    if not await owner.sessions.write_automatic_title(
        session,
        attempt=claim,
        expected_attempts=prior_raw,
        check_expected=True,
    ):
        return
    try:
        try:
            await _take_budget(owner)
        except _BudgetExhausted:
            logger.info("one.chat_titles outcome=rate_limited")
            await _release_claim(owner, session, claim=claim, prior_raw=prior_raw)
            return

        fence = await current_deletion_fence(owner.owner, hushh_id=owner.hushh_id, log=owner.log)
        if fence is not None and (
            fence.unreadable
            or any(fence.matches_text(value) for turn in attempt.turns for value in turn.values())
            or (previous and fence.matches_text(previous))
        ):
            if fence.unreadable:
                await _release_claim(owner, session, claim=claim, prior_raw=prior_raw)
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
                            and len(previous) <= MAX_GENERATED_TITLE_LENGTH
                            and clean_title_input(previous) == previous
                        )
                        else None,
                    }
                ],
                owner=owner.owner,
                token=owner.authority.local_token(owner.claims),
                model=bound_model,
                timeout=_MODEL_TIMEOUT,
            )
    except Exception:
        await _release_claim(owner, session, claim=claim, prior_raw=prior_raw)
        raise

    if len(result.items) != 1 or result.items[0].ref != "c0":
        await _release_claim(owner, session, claim=claim, prior_raw=prior_raw)
        raise ValueError("Unexpected conversation title reference")
    title = result.items[0].title
    if (
        not title
        or title == previous
        or title_copies_owner(title, [turn["owner"] for turn in attempt.turns])
    ):
        # Clear only active marker while retaining the completed attempt record.
        latest_no_change = await read()
        if latest_no_change is not None and latest_no_change.state.get(TITLE_ATTEMPTS) == claim:
            await owner.sessions.write_automatic_title(
                latest_no_change,
                attempt={**claim, "active": None},
                expected_attempts=claim,
                check_expected=True,
            )
        return

    await owner.require_access()
    latest = await read()
    if latest is None or latest.state.get(TITLE_ATTEMPTS) != claim:
        return
    [visible_latest] = await readable_sessions(owner.log, owner.owner, [latest])
    if visible_latest.state.get(TITLE_ATTEMPTS) != claim or not _sources_still_visible(
        visible_latest, attempt.source_ids
    ):
        return
    fence = await current_deletion_fence(owner.owner, hushh_id=owner.hushh_id, log=owner.log)
    if fence is not None and fence.unreadable:
        await _release_claim(owner, latest, claim=claim, prior_raw=prior_raw)
        return
    if fence is not None and fence.matches_text(title):
        return
    if await owner.sessions.write_automatic_title(
        latest,
        attempt={**claim, "active": None, "source_ids": list(attempt.source_ids)},
        title=title,
        expected_attempts=claim,
        check_expected=True,
    ):
        notify_conversation_title_changed(owner.owner, thread_id)


async def backfill_missing_titles(owner: Any, sessions: list[Session], *, model: Any) -> int:
    """Repair untitled secondary conversations in one batched call without reordering history."""
    from hushh_mcp.one_adk.pod_chat_transport import notify_conversation_title_changed
    from hushh_mcp.services.pod_chat_message_delete import readable_sessions
    from hushh_mcp.services.pod_memory_document import current_deletion_fence

    bound_model = _bind_title_model(owner, model)
    if bound_model is None:
        return 0
    await owner.require_access()
    fence = await current_deletion_fence(owner.owner, hushh_id=owner.hushh_id, log=owner.log)
    if fence is not None and fence.unreadable:
        return 0

    candidates: list[tuple[str, Session, TitleContext, dict[str, Any], dict[str, Any] | None]] = []
    openings: list[dict[str, Any]] = []

    async def release_all() -> None:
        for _, claimed_session, _, claimed_attempt, prior_state in candidates:
            await _release_claim(
                owner, claimed_session, claim=claimed_attempt, prior_raw=prior_state
            )

    try:
        for session in sessions:
            if len(candidates) >= _BACKFILL_BATCH_LIMIT:
                break
            if (
                not isinstance(session, Session)
                or session.user_id != owner.owner
                or main_chat_role(session) is not False
                or session.state.get(MANUAL_TITLE)
                or session.state.get(GENERATED_TITLE)
            ):
                continue
            raw_session = await owner.sessions.get_session(
                app_name=session.app_name, user_id=owner.owner, session_id=session.id
            )
            if (
                not isinstance(raw_session, Session)
                or raw_session.user_id != owner.owner
                or main_chat_role(raw_session) is not False
                or raw_session.state.get(MANUAL_TITLE)
                or raw_session.state.get(GENERATED_TITLE)
            ):
                continue
            [visible_session] = await readable_sessions(owner.log, owner.owner, [raw_session])
            prior_raw = raw_session.state.get(TITLE_ATTEMPTS)
            prior = prior_raw if isinstance(prior_raw, dict) else {}
            tried = prior.get("turns", [])
            if prior.get("active") or prior.get("backfilled") or len(tried) >= MAX_TITLE_TURNS:
                continue
            attempt = title_context(visible_session, run_id=None, allow_backfill=True)
            if attempt is None or not attempt.turns or attempt.invocation in tried:
                continue
            if fence is not None and any(
                fence.matches_text(value) for turn in attempt.turns for value in turn.values()
            ):
                continue
            claim = {
                **prior,
                "turns": [*tried, attempt.invocation],
                "active": attempt.invocation,
                "backfilled": attempt.backfilled,
            }
            if not await owner.sessions.write_automatic_title(
                raw_session,
                attempt=claim,
                expected_attempts=prior_raw,
                check_expected=True,
            ):
                continue
            ref = f"c{len(candidates)}"
            candidates.append((ref, raw_session, attempt, claim, prior_raw))
            openings.append({"ref": ref, "turns": attempt.turns, "currentTitle": None})

        if not candidates:
            return 0

        try:
            await _take_budget(owner)
        except _BudgetExhausted:
            logger.info("one.chat_titles outcome=backfill_rate_limited")
            await release_all()
            return 0
        await owner.require_access()
        async with asyncio.timeout(_MODEL_TIMEOUT):
            result = await generate_titles(
                openings=openings,
                owner=owner.owner,
                token=owner.authority.local_token(owner.claims),
                model=bound_model,
                timeout=_MODEL_TIMEOUT,
            )
    except Exception:
        await release_all()
        raise

    by_ref = {
        ref: (session, attempt, claim, prior_raw)
        for ref, session, attempt, claim, prior_raw in candidates
    }
    returned_refs = {item.ref for item in result.items}
    for ref, (session, _, claim, prior_raw) in by_ref.items():
        if ref not in returned_refs:
            await _release_claim(owner, session, claim=claim, prior_raw=prior_raw)

    updated_count = 0
    for item in result.items:
        entry = by_ref.get(item.ref)
        if entry is None:
            continue
        session, attempt, claim, prior_raw = entry
        title = item.title
        if not title or title_copies_owner(title, [turn["owner"] for turn in attempt.turns]):
            latest_empty = await owner.sessions.get_session(
                app_name=session.app_name, user_id=owner.owner, session_id=session.id
            )
            if latest_empty is not None and latest_empty.state.get(TITLE_ATTEMPTS) == claim:
                await owner.sessions.write_automatic_title(
                    latest_empty,
                    attempt={**claim, "active": None},
                    expected_attempts=claim,
                    check_expected=True,
                )
            continue
        await owner.require_access()
        latest = await owner.sessions.get_session(
            app_name=session.app_name, user_id=owner.owner, session_id=session.id
        )
        if (
            latest is None
            or latest.state.get(MANUAL_TITLE)
            or latest.state.get(GENERATED_TITLE)
            or latest.state.get(TITLE_ATTEMPTS) != claim
        ):
            continue
        [visible_latest] = await readable_sessions(owner.log, owner.owner, [latest])
        if visible_latest.state.get(TITLE_ATTEMPTS) != claim or not _sources_still_visible(
            visible_latest, attempt.source_ids
        ):
            continue
        live_fence = await current_deletion_fence(
            owner.owner, hushh_id=owner.hushh_id, log=owner.log
        )
        if live_fence is not None and live_fence.unreadable:
            await _release_claim(owner, latest, claim=claim, prior_raw=prior_raw)
            continue
        if live_fence is not None and live_fence.matches_text(title):
            continue
        if await owner.sessions.write_automatic_title(
            latest,
            attempt={**claim, "active": None, "source_ids": list(attempt.source_ids)},
            title=title,
            expected_attempts=claim,
            check_expected=True,
        ):
            updated_count += 1
            notify_conversation_title_changed(owner.owner, session.id)
    logger.info("one.chat_titles outcome=backfill_completed count=%s", updated_count)
    return updated_count


def schedule_missing_titles(owner: Any, sessions: list[Session]) -> None:
    """Non-blocking background repair for untitled secondary chats seen during history listing."""
    from hushh_mcp.one_adk.pod_chat_transport import pod_chat_draining

    if (
        pod_chat_draining()
        or len(_jobs) >= _MAX_JOBS
        or os.getenv("ONE_CHAT_TITLE_SUMMARIES_ENABLED", "true").lower() == "false"
    ):
        return
    now_wall = time.time()
    needs_backfill: list[Session] = []
    for session in sessions:
        if (
            not isinstance(session, Session)
            or session.user_id != owner.owner
            or main_chat_role(session) is not False
            or session.state.get(MANUAL_TITLE)
            or session.state.get(GENERATED_TITLE)
            or not session.events
        ):
            continue
        # Let a freshly settled turn's own post-turn title job (carrying that turn's
        # admitted model) finish before listing attempts a read-time backfill.
        if now_wall - float(session.last_update_time or 0.0) < _BACKFILL_RECENT_GRACE_SECONDS:
            continue
        prior = session.state.get(TITLE_ATTEMPTS)
        tried = prior.get("turns", []) if isinstance(prior, dict) else []
        if isinstance(prior, dict) and (
            prior.get("active") or prior.get("backfilled") or len(tried) >= MAX_TITLE_TURNS
        ):
            continue
        attempt = title_context(session, run_id=None, allow_backfill=True)
        if attempt is None or not attempt.turns or attempt.invocation in tried:
            continue
        needs_backfill.append(session)
    if not needs_backfill:
        return
    retry_key = hashlib.sha256(owner.owner.encode()).hexdigest()
    now = time.monotonic()
    if retry_key in _backfill_active_owners or _backfill_retry_after.get(retry_key, 0.0) > now:
        return
    model = _default_backfill_model(owner)
    if model is None:
        return
    holder = current_request_chat_key()
    if holder is None or not holder.retain():
        return
    _backfill_active_owners.add(retry_key)
    _backfill_retry_after[retry_key] = now + _BACKFILL_RETRY_SECONDS
    _backfill_retry_after.move_to_end(retry_key)
    while len(_backfill_retry_after) > 1024:
        _backfill_retry_after.popitem(last=False)

    async def run() -> None:
        try:
            with ends_on_revoke(owner.subject_id):
                async with asyncio.timeout(min(_JOB_TIMEOUT, holder.remaining_seconds)):
                    updated = await backfill_missing_titles(owner, needs_backfill, model=model)
            # Only lift cooldown early when a full batch succeeded and more pages may remain.
            if updated >= _BACKFILL_BATCH_LIMIT:
                _backfill_retry_after.pop(retry_key, None)
        except TimeoutError:
            logger.info("one.chat_titles outcome=backfill_timeout")
        except Exception as error:
            logger.warning(
                "one.chat_titles outcome=backfill_failed error_type=%s", type(error).__name__
            )

    def finished(task: asyncio.Task[None]) -> None:
        _jobs.discard(task)
        _backfill_active_owners.discard(retry_key)
        holder.release()

    try:
        task = asyncio.create_task(run())
    except BaseException:
        _backfill_active_owners.discard(retry_key)
        holder.release()
        raise
    _jobs.add(task)
    task.add_done_callback(finished)


def schedule_title(owner: Any, thread_id: str, *, run_id: str | None, model: Any) -> None:
    """Detach from response settlement and retain only the bounded request lease."""
    if model is None or os.getenv("ONE_CHAT_TITLE_SUMMARIES_ENABLED", "true").lower() == "false":
        return
    if len(_jobs) >= _MAX_JOBS:
        logger.info("one.chat_titles outcome=skipped_queue_full active=%s", len(_jobs))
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
