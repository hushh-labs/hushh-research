# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Correlate Edge transport and private runtime phases without owner or route values."""

from __future__ import annotations

import asyncio
import logging
import re
import secrets
import time
from contextvars import ContextVar
from dataclasses import dataclass, field

import httpx
from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger(__name__)
_ROUTES = {
    "api/one/pod/agent-chat": "chat",
    "api/one/pod/agent-chat/capabilities": "capabilities",
    "api/one/pod/goals-plan": "goals",
    "api/one/pod/feed/for-you": "feed_for_you",
    "api/one/pod/feed/for-you/refresh": "feed_for_you_refresh",
    "api/one/pod/feed/for-you/wake": "feed_for_you_wake",
    "api/one/pod/memory/rewrite": "memory",
    "api/one/pod/puppy/probe": "puppy_probe",
    "api/one/pod/live/readiness": "live",
    "api/one/pod/gmail/followups/brief": "mail_brief",
    "api/one/pod/tasks/worker": "scheduled",
}
# Keep the random correlation number distinct from UID-like string arguments
# throughout logging. Only the edge wire format can populate this context.
_pod_request: ContextVar[int | None] = ContextVar("sandbox_pod_request", default=None)


def bind_pod_request(request_id: str):
    match = re.fullmatch(r"edge_([0-9a-f]{32})", request_id)
    return _pod_request.set(int(match[1], 16) if match else None)


def reset_pod_request(token) -> None:
    _pod_request.reset(token)


def pod_phase(phase: str, started: float, *, records: int | None = None) -> None:
    request_id = _pod_request.get()
    if request_id is not None:
        logger.info(
            "sandbox_pod.phase request_id=edge_%032x phase=%s elapsed_ms=%d records=%s",
            request_id,
            phase,
            (time.monotonic() - started) * 1000,
            records if records is not None else "-",
        )


@dataclass
class _Trace:
    started: float = field(default_factory=time.monotonic)
    phase: str = "admission"
    attempts: int = 0
    outcome: str = "ok"
    reason: str = "-"
    times: dict[str, int] = field(default_factory=dict)

    def elapsed(self) -> int:
        return int((time.monotonic() - self.started) * 1000)


_current: ContextVar[_Trace | None] = ContextVar("sandbox_edge_timing", default=None)


def edge_phase(phase: str) -> None:
    trace = _current.get()
    if trace is not None:
        trace.phase = phase
        trace.times[phase] = trace.elapsed()
        if phase == "lease":
            trace.attempts += 1
            trace.outcome = "ok"


def edge_refused(reason: str) -> None:
    """Name the gateway's own refusal. "-" means the agent's own answer was relayed."""
    trace = _current.get()
    if trace is not None:
        trace.reason = reason


def edge_failure(exc: BaseException) -> None:
    trace = _current.get()
    if trace is None:
        return
    if isinstance(exc, httpx.ReadTimeout):
        trace.outcome = "read_timeout"
    elif isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout)):
        trace.outcome = "connect_failed"
    elif isinstance(exc, (TimeoutError, httpx.TimeoutException)):
        trace.outcome = "timeout"
    elif isinstance(exc, httpx.RemoteProtocolError):
        trace.outcome = "protocol_error"
    elif isinstance(exc, asyncio.CancelledError):
        trace.outcome = "cancelled"
    else:
        trace.outcome = "failed"


# The owner pod's chat turn route; its SSE body must end with a terminal event.
CHAT_STREAM_SUBPATH = "api/one/pod/agent-chat"
# Terminal markers of both chat transports. A native frame line holds no raw
# newline and an AG-UI string value escapes its quotes, so content cannot forge one.
_CHAT_TERMINAL_MARKERS = (
    b"\nevent: done\n",
    b"\nevent: review\n",
    b"\nevent: error\n",
    b'"type":"RUN_FINISHED"',
    b'"type":"RUN_ERROR"',
)
_CHAT_RESTART_MARKER = b'"code":"SERVER_RESTARTING"'
_CHAT_MARKER_TAIL = max(len(m) for m in (*_CHAT_TERMINAL_MARKERS, _CHAT_RESTART_MARKER)) - 1


class ChatStreamTerminalWatch:
    """Notice, byte-wise and without keeping content, how a relayed chat stream ended.

    The relay is otherwise blind: a pod that closed a turn's stream with no
    terminal event (preempted, crashed, cut by shutdown) used to be summarised
    as ``outcome=ok status=200``. Only a bounded tail is kept so a marker split
    across chunks still matches.
    """

    def __init__(self) -> None:
        self._tail = b"\n"  # The body's first frame starts a line too.
        self.terminal = False
        self.restarting = False

    def feed(self, chunk: bytes) -> None:
        window = self._tail + chunk
        if not self.terminal and any(marker in window for marker in _CHAT_TERMINAL_MARKERS):
            self.terminal = True
        if not self.restarting and _CHAT_RESTART_MARKER in window:
            self.restarting = True
        self._tail = window[-_CHAT_MARKER_TAIL:]

    def upstream_closed(self) -> None:
        """The pod ended the body normally; record a turn it left unfinished."""
        trace = _current.get()
        if trace is None or trace.outcome != "ok":
            return
        if self.restarting:
            trace.outcome = "server_restarting"
        elif not self.terminal:
            trace.outcome = "unterminated"


class EdgeRequestTiming:
    """One summary after ASGI delivery, including body failures after headers."""

    def __init__(self, app: ASGIApp):
        self.app = app
        # The standalone Uvicorn factory has no root log handler. Enable only
        # these fixed-field events, never URL logging from HTTP clients.
        if not logger.hasHandlers():
            logger.addHandler(logging.StreamHandler())
            logger.setLevel(logging.INFO)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or not scope["path"].startswith("/u/")
            or scope["method"] == "OPTIONS"
        ):
            await self.app(scope, receive, send)
            return
        route = _ROUTES.get(scope["path"].split("/", 3)[-1].rstrip("/"), "other")
        trace = _Trace()
        token = _current.set(trace)
        request_id = secrets.randbits(128)
        header = (b"x-request-id", f"edge_{request_id:032x}".encode("ascii"))
        status = 0
        complete = False

        async def forward(message: Message) -> None:
            nonlocal status, complete
            if message["type"] == "http.response.start":
                status = message["status"]
                message["headers"] = [
                    h for h in message.get("headers", ()) if h[0].lower() != header[0]
                ] + [header]
            await send(message)
            if message["type"] == "http.response.body":
                if message.get("body") and "client_first_byte" not in trace.times:
                    trace.times["client_first_byte"] = trace.elapsed()
                complete = not message.get("more_body", False)

        try:
            headers = [h for h in scope["headers"] if h[0].lower() != header[0]]
            await self.app({**scope, "headers": [*headers, header]}, receive, forward)
        except BaseException as exc:
            edge_failure(exc)
            raise
        finally:
            _current.reset(token)
            if trace.outcome == "ok" and not complete:
                trace.outcome = "incomplete"
            if trace.outcome == "ok" and status >= 400:
                trace.outcome = "http_error"
            log = (
                logger.warning
                if status >= 500 or trace.outcome not in {"ok", "http_error"}
                else logger.info
            )
            log(
                "sandbox_edge.request request_id=edge_%032x route=%s phase=%s outcome=%s status=%d attempts=%d elapsed_ms=%d milestones_ms=%s reason=%s",
                request_id,
                route,
                trace.phase,
                trace.outcome,
                status,
                trace.attempts,
                trace.elapsed(),
                trace.times,
                trace.reason,
            )
