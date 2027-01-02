"""Stream admitted native ADK output through the owner-bound pod transport."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Sequence
from contextlib import aclosing
from typing import Any
from uuid import uuid4

from ag_ui.core import RunErrorEvent
from google.adk.agents.invocation_context import LlmCallsLimitExceededError
from google.adk.events import Event

from hushh_mcp.one_adk.account_context_contract import ACCOUNT_CONTEXT_TOOL
from hushh_mcp.one_adk.follow_up_suggestions import (
    FINANCE_FOLLOW_UP_TOOL_NAMES,
    FOLLOW_UP_TOOL_NAME,
    LOCATION_FOLLOW_UP_TOOL_NAMES,
    SIDECAR_PRESENTATION_TOOL_NAMES,
    encode_follow_up_suggestions_frame,
    has_people_review,
    synthesize_finance_follow_ups,
    synthesize_location_follow_ups,
    turn_next_steps,
)
from hushh_mcp.one_adk.native_chat_output import (
    HeldSchedule,
    encode_native_activity_frames,
    encode_native_chat_output,
    schedule_to_show,
)
from hushh_mcp.one_adk.output_privacy import normalize_history_error, safe_exception_event
from hushh_mcp.one_adk.pod_chat_transport import stream_pod_chat_frames
from hushh_mcp.one_adk.run_errors import (
    CALL_LIMIT_CODE,
    EMPTY_RESPONSE_CODE,
    NATIVE_CHAT_TRANSPORT,
    SERVER_RESTARTING_NATIVE_FRAME,
    UNFINISHED_WORK_CODE,
    provider_stop_code,
)
from hushh_mcp.services.pod_upgrade_admission import (
    ADMISSION,
    PodUpgradeAdmission,
    PodUpgradeInProgress,
    pod_incarnation,
)
from hushh_mcp.services.sandbox_timing import pod_phase

logger = logging.getLogger(__name__)

_FINISHED = b"event: done\ndata: {}\n\n"
_BUSY = b'event: error\ndata: {"code":"POD_CHAT_BUSY"}\n\n'
_UPDATING = b'event: error\ndata: {"code":"POD_CHAT_UPDATING"}\n\n'
_REVIEW_REQUIRED = b"event: review\ndata: {}\n\n"
_GENERIC_FAILURE_CODE = "AGENT_ERROR"
# ADK reports a failed step as ``str(exception)``, the shape the AG-UI bridge uses.
_STEP_FAILURE_CODE = "EXECUTION_ERROR"


def _failed(code: str | None) -> bytes:
    """End a turn with a fixed public code. The cause itself stays on the server."""
    public = code or _GENERIC_FAILURE_CODE
    # Dotted so the log redactor does not mask a long code as an identifier.
    logger.warning("one.native_chat_failed code=%s", public.lower().replace("_", "."))
    return f"event: error\ndata: {json.dumps({'code': public}, separators=(',', ':'))}\n\n".encode()


def _step_failure_code(event: Event) -> str | None:
    """Classify a failed ADK step with the rules AG-UI chat uses; unknown causes stay generic."""
    if stopped := provider_stop_code(event.error_code):
        return stopped
    if event.error_code == LlmCallsLimitExceededError.__name__:
        # ADK reports its step limit as an event before it raises, and the turn ends here.
        return CALL_LIMIT_CODE
    mapped = normalize_history_error(
        RunErrorEvent(message=event.error_message or "", code=_STEP_FAILURE_CODE)
    )
    code = mapped.code if isinstance(mapped, RunErrorEvent) else None
    return None if code == _STEP_FAILURE_CODE else code


def _exception_frame(error: Exception) -> bytes:
    return _failed(safe_exception_event(error).code)


def _extract_finance_follow_up_meta(tool_name: str, payload: Any) -> dict[str, Any]:
    """Extract strictly non-private structural metadata (ticker, section, peers) for follow-ups."""
    if not isinstance(payload, dict):
        return {}
    meta: dict[str, Any] = {}
    section = payload.get("section")
    if isinstance(section, str) and section.strip():
        meta["section"] = section.strip()[:32]
    ticker = payload.get("ticker")
    if isinstance(ticker, str) and ticker.strip():
        meta["ticker"] = ticker.strip().upper()[:16]
    tickers: list[str] = []
    quotes = payload.get("quotes")
    if isinstance(quotes, list):
        for row in quotes[:6]:
            if isinstance(row, dict) and isinstance(row.get("ticker"), str):
                tickers.append(row["ticker"].strip().upper()[:16])
    if tickers:
        meta["tickers"] = tickers
    screening = payload.get("screening")
    if isinstance(screening, dict):
        peers = screening.get("sector_peers")
        if isinstance(peers, list):
            meta["peers"] = [str(p).strip().upper()[:16] for p in peers[:3] if str(p or "").strip()]
    losers = payload.get("losers_summary")
    if isinstance(losers, dict):
        top_losses = losers.get("top_losses_by_amount")
        if isinstance(top_losses, list) and top_losses and isinstance(top_losses[0], dict):
            sym = str(top_losses[0].get("symbol") or "").strip().upper()[:16]
            if sym:
                meta["top_loser"] = sym
    underperformers = payload.get("underperformers")
    if isinstance(underperformers, list):
        syms = [
            str(u.get("symbol") or "").strip().upper()[:16]
            for u in underperformers[:3]
            if isinstance(u, dict) and str(u.get("symbol") or "").strip()
        ]
        if syms:
            meta["underperformers"] = syms
    prelim = payload.get("preliminary_decision")
    if isinstance(prelim, dict):
        raw_watch = prelim.get("pullback_entry_price")
        if (
            isinstance(raw_watch, (int, float))
            and not isinstance(raw_watch, bool)
            and raw_watch == raw_watch
            and 0 < float(raw_watch) < 1e9
        ):
            meta["watch_price"] = round(float(raw_watch), 2)
    return meta


_NEUTRAL_LOCATION_HELPER_TOOLS = frozenset(
    {
        "get_current_time",
        "google_search",
        "list_skills",
        "load_skill",
        "load_skill_resource",
        "load_tools",
    }
)


def _extract_location_follow_up_meta(tool_name: str, payload: Any) -> dict[str, Any]:
    """Extract strictly non-private structural metadata (active share flags) for follow-ups."""
    if not isinstance(payload, dict):
        return {}
    if tool_name == "get_location_checkin_history":
        return {"has_active_checkin": payload.get("activeCheckIn") is not None}
    if tool_name != "get_my_location_live_summary":
        return {}
    meta: dict[str, Any] = {}
    if isinstance(payload.get("allClear"), bool):
        meta["all_clear"] = payload["allClear"]
    private_shares = payload.get("activePrivateShares")
    checkin_shares = payload.get("activeCheckInShares")
    sms_alerts = payload.get("activeSaveMySoulAlerts")
    public_links = payload.get("activePublicLinks")
    active_links = (
        int(public_links.get("activeCount") or 0) if isinstance(public_links, dict) else 0
    )
    active_outgoing = (
        (len(private_shares) if isinstance(private_shares, list) else 0)
        + (len(checkin_shares) if isinstance(checkin_shares, list) else 0)
        + (len(sms_alerts) if isinstance(sms_alerts, list) else 0)
        + active_links
    )
    meta["has_active_outgoing_shares"] = active_outgoing > 0
    has_active_nearby = payload.get("activeNearbyCheckIn") is not None
    meta["has_active_nearby_checkin"] = has_active_nearby
    meta["has_active_checkin"] = has_active_nearby or (
        isinstance(checkin_shares, list) and len(checkin_shares) > 0
    )
    pending_in = payload.get("pendingIncomingRequests")
    pending_out = payload.get("pendingOutgoingRequests")
    meta["has_pending_requests"] = bool(
        (isinstance(pending_in, list) and pending_in)
        or (isinstance(pending_out, list) and pending_out)
    )
    return meta


# A new chat did not fit: the owner already keeps the most chats a pod holds.
_CHAT_LIMIT = b'event: error\ndata: {"code":"CHAT_LIMIT_REACHED"}\n\n'


async def native_chat_frames(
    open_source: Callable[[], AsyncGenerator[Event, None]],
    *,
    owner_id: str,
    conversation_id: str,
    require_access: Callable[[], Awaitable[None]],
    settle: Callable[[], Awaitable[None]],
    admission: PodUpgradeAdmission = ADMISSION,
    incarnation: str | None = None,
    announce_start: bool = False,
    location_chat_review: bool = False,
    portfolio_offer: Callable[[Event], bytes | None] | None = None,
    plaid_offer: Callable[[Event], bytes | None] | None = None,
    receipt_offer: Callable[[Event], bytes | None] | None = None,
    subject_id: str = "",
) -> AsyncGenerator[bytes, None]:
    """Deliver read-only native output and report success after the session settles."""

    account_answer = False

    async def projected() -> AsyncGenerator[bytes, None]:
        nonlocal account_answer
        await require_access()
        checked_at = time.monotonic()
        opened = checked_at
        visible = False
        final_answer_id: str | None = None
        last_visible_answer_id: str | None = None
        final_answer_text = ""
        awaiting_review = False
        unfinished_work = False
        started = False
        saw_follow_ups = False
        turn_results: list[Any] = []
        people_answer = ""
        saw_location_proposal = False
        saw_non_location_domain_tool = False
        finance_tool_calls: list[tuple[str, dict[str, Any]]] = []
        location_tool_calls: list[str] = []
        location_follow_up_meta: dict[str, Any] = {}
        seen_thoughts: set[str] = set()
        # A schedule table waits for the end of the turn, which shows if the answer needs it.
        held_schedules: list[HeldSchedule] = []
        said: list[str] = []

        def schedule() -> list[bytes]:
            return schedule_to_show(
                held_schedules,
                answer="\n".join(said),
                tools={result.name or "" for result in turn_results},
            )

        async with aclosing(open_source()) as source:
            async for event in source:
                if not event.partial or time.monotonic() - checked_at >= 1.5:
                    await require_access()
                    checked_at = time.monotonic()
                responses = (
                    event.get_function_responses()
                    if (not event.partial and hasattr(event, "get_function_responses"))
                    else []
                )
                is_pure_sidecar_response = bool(responses) and all(
                    r.name in SIDECAR_PRESENTATION_TOOL_NAMES for r in responses
                )
                is_skip_summarization_response = bool(responses) and bool(
                    getattr(getattr(event, "actions", None), "skip_summarization", False)
                )
                if is_skip_summarization_response:
                    if announce_start and last_visible_answer_id and not final_answer_id:
                        final_answer_id = last_visible_answer_id
                elif not is_pure_sidecar_response:
                    # A later tool or model step supersedes an earlier answer.
                    final_answer_id = None
                    last_visible_answer_id = None
                if event.error_code or event.error_message:
                    # Correlate the terminal step to the Edge request without logging
                    # arbitrary provider-controlled error codes or message text.
                    pod_phase("native_step_failed", opened)
                    for table in schedule():
                        yield table
                    yield _failed(_step_failure_code(event))
                    return
                if announce_start and not started:
                    # The producer has entered the owner-bound run by its first event.
                    started = True
                    # A reader that rejoins a running turn checks this id is its own.
                    start = json.dumps(
                        {"sessionId": conversation_id, "turnId": uuid4().hex},
                        separators=(",", ":"),
                    )
                    yield f"event: start\ndata: {start}\n\n".encode()
                if event.long_running_tool_ids:
                    unfinished_work = True
                if event.actions.requested_tool_confirmations or any(
                    call.name == "adk_request_confirmation" for call in event.get_function_calls()
                ):
                    awaiting_review = True
                if awaiting_review:
                    # Let ADK write its confirmation event before exposing a
                    # review boundary to the app.
                    continue
                if event.author == "one" and responses:
                    from hushh_mcp.one_adk.people_reply import turn_outcome

                    turn_results.extend(responses)
                    people_answer = turn_outcome(turn_results)
                    for resp in responses:
                        if resp.name == FOLLOW_UP_TOOL_NAME:
                            raw_follow = resp.response if isinstance(resp.response, dict) else {}
                            if raw_follow.get("status") == "shown":
                                saw_follow_ups = True
                        elif resp.name in FINANCE_FOLLOW_UP_TOOL_NAMES:
                            raw_payload = resp.response if isinstance(resp.response, dict) else {}
                            raw_status = str(raw_payload.get("status") or "").strip().lower()
                            skip_verdict = False
                            if resp.name == "get_cached_stock_verdict":
                                quote_obj = raw_payload.get("quote")
                                screen_obj = raw_payload.get("screening")
                                has_quote = (
                                    isinstance(quote_obj, dict)
                                    and quote_obj.get("price") is not None
                                )
                                is_explicitly_unrated = (
                                    isinstance(screen_obj, dict)
                                    and screen_obj.get("quality_verdict") == "unrated_public_equity"
                                    and not bool(screen_obj.get("is_investable"))
                                    and not bool(screen_obj.get("is_avoid"))
                                )
                                if not has_quote and is_explicitly_unrated:
                                    skip_verdict = True
                            if (
                                raw_status
                                not in {
                                    "blocked",
                                    "unavailable",
                                    "error",
                                    "invalid_request",
                                    "not_found",
                                    "insufficient_evidence",
                                }
                                and not skip_verdict
                            ):
                                finance_tool_calls.append(
                                    (
                                        resp.name,
                                        _extract_finance_follow_up_meta(resp.name, raw_payload),
                                    )
                                )
                        elif resp.name == "propose_location_action":
                            saw_location_proposal = True
                        elif resp.name in LOCATION_FOLLOW_UP_TOOL_NAMES:
                            raw_payload = resp.response if isinstance(resp.response, dict) else {}
                            if raw_payload.get("status") not in {
                                "blocked",
                                "unavailable",
                                "error",
                                "needs_location_permission",
                            }:
                                location_tool_calls.append(resp.name)
                                location_follow_up_meta.update(
                                    _extract_location_follow_up_meta(resp.name, raw_payload)
                                )
                        elif (
                            resp.name not in SIDECAR_PRESENTATION_TOOL_NAMES
                            and resp.name not in _NEUTRAL_LOCATION_HELPER_TOOLS
                        ):
                            saw_non_location_domain_tool = True
                if (
                    announce_start
                    and not account_answer
                    and (
                        activity := encode_native_activity_frames(
                            event, seen_thoughts=seen_thoughts
                        )
                    )
                ):
                    yield activity
                if portfolio_offer is not None and (offer := portfolio_offer(event)):
                    yield offer
                if plaid_offer is not None and (p_offer := plaid_offer(event)):
                    yield p_offer
                if receipt_offer is not None and (r_offer := receipt_offer(event)):
                    # Only the device that opened the read marks this answer private.
                    # Exclude the handoff and subsequent content from observers and replay.
                    if any(
                        call.name == ACCOUNT_CONTEXT_TOOL for call in event.get_function_calls()
                    ):
                        account_answer = True
                    yield r_offer
                if people_answer:
                    from hushh_mcp.one_adk.people_reply import projected_event

                    event = projected_event(event, people_answer)
                if frame := encode_native_chat_output(
                    event,
                    location_chat_review=location_chat_review,
                    held_schedules=held_schedules,
                ):
                    if not visible:
                        pod_phase("native_first_output", opened)
                    visible = True
                    if (
                        event.author == "one"
                        and not event.partial
                        and event.content
                        and event.content.role == "model"
                    ):
                        visible_chunks = [
                            part.text.strip()
                            for part in (event.content.parts or [])
                            if not part.thought and isinstance(part.text, str) and part.text.strip()
                        ]
                        if visible_chunks:
                            said.extend(visible_chunks)
                            final_answer_text = "\n".join(visible_chunks)
                            last_visible_answer_id = event.id
                            if announce_start and event.is_final_response():
                                final_answer_id = event.id
                    yield frame
        pod_phase("native_source_closed", opened)
        for table in [] if awaiting_review else schedule():
            visible = True
            yield table
        if not awaiting_review and (not visible or unfinished_work):
            # Unfinished work may already have taken effect, so it is never
            # reported as an empty answer that is safe to send again.
            yield _failed(UNFINISHED_WORK_CODE if unfinished_work else EMPTY_RESPONSE_CODE)
            return
        if not awaiting_review and visible and not unfinished_work and not saw_follow_ups:
            fallback_chips: Sequence[Any] = turn_next_steps(turn_results)
            if fallback_chips or has_people_review(turn_results):
                pass
            elif finance_tool_calls:
                fallback_chips = synthesize_finance_follow_ups(
                    finance_tool_calls,
                    answer_text=final_answer_text,
                )
            elif location_tool_calls and not saw_location_proposal:
                fallback_chips = synthesize_location_follow_ups(
                    location_tool_calls,
                    answer_text=final_answer_text,
                    location_meta=location_follow_up_meta,
                    multi_domain_turn=saw_non_location_domain_tool,
                )
            if fallback_chips and (
                fallback_frame := encode_follow_up_suggestions_frame(fallback_chips)
            ):
                yield fallback_frame
        await require_access()
        # The runner and its tools have closed. End cancellation only. A failed
        # save or a revoked session still has to surface as a terminal error.
        if final_answer_id and not awaiting_review:
            payload = json.dumps({"messageId": final_answer_id}, separators=(",", ":"))
            yield f"event: settling\ndata: {payload}\n\n".encode()
        pod_phase("native_settle_started", opened)
        await settle()
        pod_phase("native_settle_returned", opened)
        await require_access()
        pod_phase("native_session_settled", opened)
        yield _REVIEW_REQUIRED if awaiting_review else _FINISHED

    async def admitted() -> AsyncGenerator[bytes, None]:
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionCapacityReached

        await require_access()
        try:
            permit = await admission.acquire_turn(incarnation=incarnation or pod_incarnation())
        except PodUpgradeInProgress:
            yield _UPDATING
            return
        try:
            async with aclosing(projected()) as stream:
                async for frame in stream:
                    yield frame
        except PodAdkSessionCapacityReached:
            # No chat was created and nothing ran: say so and how to go on.
            yield _CHAT_LIMIT
        finally:
            await permit.release()

    async with aclosing(
        stream_pod_chat_frames(
            admitted,
            owner_id=owner_id,
            conversation_id=conversation_id,
            encode=lambda frame: frame,
            is_terminal=lambda frame: frame.startswith(
                (b"event: done\n", b"event: review\n", b"event: error\n")
            ),
            is_settling=lambda frame: frame.startswith(b"event: settling\n"),
            primary_only=lambda: account_answer,
            busy_frame=lambda: _BUSY,
            error_frame=_exception_frame,
            transport=NATIVE_CHAT_TRANSPORT,
            restart_frame=lambda: SERVER_RESTARTING_NATIVE_FRAME,
            stop_frame=lambda: _FINISHED,
            subject_id=subject_id,
        )
    ) as stream:
        async for frame in stream:
            yield frame
