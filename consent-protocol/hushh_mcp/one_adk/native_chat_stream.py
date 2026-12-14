"""Stream admitted native ADK output through the owner-bound pod transport."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass, field

from google.adk.events import Event

from hushh_mcp.one_adk.native_chat_output import (
    encode_native_activity_frames,
    encode_native_chat_output,
)
from hushh_mcp.one_adk.pod_chat_transport import stream_pod_chat_frames
from hushh_mcp.services.pod_upgrade_admission import (
    ADMISSION,
    PodUpgradeAdmission,
    PodUpgradeInProgress,
    pod_incarnation,
)

logger = logging.getLogger(__name__)

_FINISHED = b"event: done\ndata: {}\n\n"
_BUSY = b'event: error\ndata: {"code":"POD_CHAT_BUSY"}\n\n'
_UPDATING = b'event: error\ndata: {"code":"POD_CHAT_UPDATING"}\n\n'
_FAILED = b'event: error\ndata: {"code":"AGENT_ERROR"}\n\n'
_REVIEW_REQUIRED = b"event: review\ndata: {}\n\n"

_SAFE_TOKEN_RE = re.compile(r"[^A-Za-z0-9_.:-]+")
_MAX_LOGGED_TOOLS = 16


def _safe_token(value: object, default: str) -> str:
    """Keep only bounded ASCII identifier characters; never log free text or PII."""
    raw = str(value or "").strip()
    if not raw:
        return default
    cleaned = _SAFE_TOKEN_RE.sub("_", raw)[:64].strip("_")
    return cleaned or default


@dataclass
class _TurnTelemetry:
    started_at: float = field(default_factory=time.monotonic)
    first_event_ms: int | None = None
    first_visible_ms: int | None = None
    settle_ms: int | None = None
    event_count: int = 0
    tool_calls: int = 0
    tools: list[str] = field(default_factory=list)
    seen_call_ids: set[str] = field(default_factory=set)
    visible: bool = False
    awaiting_review: bool = False
    unfinished_work: bool = False
    outcome: str = "aborted"
    error_code: str = "none"
    failed_logged: bool = False
    complete_logged: bool = False

    def elapsed_ms(self) -> int:
        return int(round((time.monotonic() - self.started_at) * 1000))

    def record_event(self, event: Event) -> None:
        self.event_count += 1
        if self.first_event_ms is None:
            self.first_event_ms = self.elapsed_ms()
        for call in event.get_function_calls():
            call_id = str(getattr(call, "id", "") or "").strip()
            if call_id:
                if call_id in self.seen_call_ids:
                    continue
                self.seen_call_ids.add(call_id)
            elif getattr(event, "partial", False):
                continue
            self.tool_calls += 1
            safe_name = _safe_token(getattr(call, "name", ""), "tool")
            if safe_name not in self.tools and len(self.tools) < _MAX_LOGGED_TOOLS:
                self.tools.append(safe_name)

    def mark_visible(self) -> None:
        if not self.visible:
            self.visible = True
            self.first_visible_ms = self.elapsed_ms()

    def log_failure(
        self,
        *,
        reason: str,
        error_code: object = "AGENT_ERROR",
        exc_type: str = "none",
    ) -> None:
        safe_reason = _safe_token(reason, "unknown")
        safe_code = _safe_token(error_code, "AGENT_ERROR")
        safe_exc = _safe_token(exc_type, "none")
        self.outcome = "failed"
        self.error_code = safe_code
        if self.failed_logged:
            return
        self.failed_logged = True
        logger.warning(
            "one_native_chat_failed reason=%s error_code=%s exc_type=%s visible=%s "
            "awaiting_review=%s unfinished=%s event_count=%s",
            safe_reason,
            safe_code,
            safe_exc,
            self.visible,
            self.awaiting_review,
            self.unfinished_work,
            self.event_count,
        )

    def log_complete(self) -> None:
        if self.complete_logged:
            return
        self.complete_logged = True
        logger.info(
            "one_native_chat_turn_complete elapsed_ms=%s first_event_ms=%s "
            "first_visible_ms=%s settle_ms=%s event_count=%s tool_calls=%s tools=%s "
            "visible=%s awaiting_review=%s outcome=%s error_code=%s",
            self.elapsed_ms(),
            self.first_event_ms if self.first_event_ms is not None else "none",
            self.first_visible_ms if self.first_visible_ms is not None else "none",
            self.settle_ms if self.settle_ms is not None else "none",
            self.event_count,
            self.tool_calls,
            ",".join(self.tools) if self.tools else "none",
            self.visible,
            self.awaiting_review,
            self.outcome,
            self.error_code,
        )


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
) -> AsyncGenerator[bytes, None]:
    """Deliver read-only native output and report success after the session settles."""
    telemetry = _TurnTelemetry()

    async def projected() -> AsyncGenerator[bytes, None]:
        await require_access()
        checked_at = time.monotonic()
        started = False
        seen_thoughts: set[str] = set()
        async with aclosing(open_source()) as source:
            async for event in source:
                telemetry.record_event(event)
                if not event.partial or time.monotonic() - checked_at >= 1.5:
                    await require_access()
                    checked_at = time.monotonic()
                if event.error_code or event.error_message:
                    telemetry.log_failure(
                        reason="event_error",
                        error_code=event.error_code or "event_error",
                    )
                    yield _FAILED
                    return
                if announce_start and not started:
                    # The producer has entered the owner-bound run by its first event.
                    started = True
                    start = json.dumps({"sessionId": conversation_id}, separators=(",", ":"))
                    yield f"event: start\ndata: {start}\n\n".encode()
                if event.long_running_tool_ids:
                    telemetry.unfinished_work = True
                if event.actions.requested_tool_confirmations or any(
                    call.name == "adk_request_confirmation" for call in event.get_function_calls()
                ):
                    telemetry.awaiting_review = True
                if telemetry.awaiting_review:
                    # Let ADK write its confirmation event before exposing a
                    # review boundary to the app.
                    continue
                if announce_start and (
                    activity := encode_native_activity_frames(event, seen_thoughts=seen_thoughts)
                ):
                    yield activity
                if portfolio_offer is not None and (offer := portfolio_offer(event)):
                    yield offer
                if plaid_offer is not None and (p_offer := plaid_offer(event)):
                    yield p_offer
                if frame := encode_native_chat_output(
                    event, location_chat_review=location_chat_review
                ):
                    telemetry.mark_visible()
                    yield frame
        if not telemetry.awaiting_review and (not telemetry.visible or telemetry.unfinished_work):
            reason = "unfinished_work" if telemetry.unfinished_work else "no_visible_output"
            telemetry.log_failure(reason=reason, error_code="AGENT_ERROR")
            yield _FAILED
            return
        await require_access()
        settle_started = time.monotonic()
        await settle()
        telemetry.settle_ms = int(round((time.monotonic() - settle_started) * 1000))
        await require_access()
        telemetry.outcome = "review" if telemetry.awaiting_review else "done"
        telemetry.error_code = "none"
        yield _REVIEW_REQUIRED if telemetry.awaiting_review else _FINISHED

    async def admitted() -> AsyncGenerator[bytes, None]:
        permit = None
        try:
            await require_access()
            try:
                permit = await admission.acquire_turn(incarnation=incarnation or pod_incarnation())
            except PodUpgradeInProgress:
                telemetry.outcome = "updating"
                telemetry.error_code = "POD_CHAT_UPDATING"
                yield _UPDATING
                return
            async with aclosing(projected()) as stream:
                async for frame in stream:
                    yield frame
        except asyncio.CancelledError:
            if telemetry.outcome == "aborted":
                telemetry.outcome = "cancelled"
            raise
        except Exception as exc:
            telemetry.log_failure(
                reason="exception",
                error_code="AGENT_ERROR",
                exc_type=type(exc).__name__,
            )
            raise
        finally:
            if permit is not None:
                await permit.release()
            telemetry.log_complete()

    def _on_busy() -> bytes:
        telemetry.outcome = "busy"
        telemetry.error_code = "POD_CHAT_BUSY"
        telemetry.log_complete()
        return _BUSY

    def _on_transport_error(exc: Exception) -> bytes:
        telemetry.log_failure(
            reason="transport_error",
            error_code="AGENT_ERROR",
            exc_type=type(exc).__name__,
        )
        telemetry.log_complete()
        return _FAILED

    async with aclosing(
        stream_pod_chat_frames(
            admitted,
            owner_id=owner_id,
            conversation_id=conversation_id,
            encode=lambda frame: frame,
            is_terminal=lambda frame: frame.startswith(
                (b"event: done\n", b"event: review\n", b"event: error\n")
            ),
            busy_frame=_on_busy,
            error_frame=_on_transport_error,
            transport="native-adk-v1",
        )
    ) as stream:
        async for frame in stream:
            yield frame
