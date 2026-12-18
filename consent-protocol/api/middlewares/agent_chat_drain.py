"""End an in-flight agent-chat stream with a terminal event when the server stops.

On SIGTERM (a Cloud Run deploy or scale-down, a GKE Spot preemption of an owner
pod) uvicorn's exit handler marks the process as exiting and sse-starlette
cancels every open event stream at once. The turn never reaches its own
terminal event, so the client sees the stream just stop. This guard watches
only the private agent's stream routes and, when that stream ends during
shutdown without a terminal event, sends one fixed, retryable restart error in
the stream's own framing before closing it: AG-UI ``RUN_ERROR`` or the native
transport's ``event: error`` (chosen by the ``X-One-Chat-Transport`` response
header the native route sets).

Pure ASGI, so it sees the real ``send`` and adds no buffering. It never reads
or forwards the request or response content: it checks each outgoing chunk only
for a bare terminal marker. An AG-UI event's escaped string payload cannot
contain the type key, and a native frame line cannot contain a raw newline, so
neither can be forged by content. It adds no wait to shutdown; the server's
graceful timeout still bounds it.
"""

from __future__ import annotations

import logging

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from hushh_mcp.one_adk.run_errors import (
    NATIVE_CHAT_TRANSPORT,
    server_is_draining,
    server_restarting_frame,
)

logger = logging.getLogger(__name__)

AGENT_CHAT_STREAM_PATHS = frozenset({"/api/one/agent-chat"})
# The owner pod's chat route (pod_server.py); it serves AG-UI and native turns.
POD_AGENT_CHAT_STREAM_PATHS = frozenset({"/api/one/pod/agent-chat"})
TRANSPORT_HEADER = b"x-one-chat-transport"
_AGUI_TERMINAL_MARKERS = (b'"type":"RUN_FINISHED"', b'"type":"RUN_ERROR"')
# Native frames are written one per body chunk; match at a frame start only.
_NATIVE_TERMINAL_MARKERS = (b"\nevent: done\n", b"\nevent: review\n", b"\nevent: error\n")


def _is_event_stream(message: Message) -> bool:
    for name, value in message.get("headers") or ():
        if name.lower() == b"content-type":
            media_type: bytes = value.split(b";", 1)[0].strip().lower()
            return media_type == b"text/event-stream"
    return False


def _transport(message: Message) -> str:
    for name, value in message.get("headers") or ():
        if name.lower() == TRANSPORT_HEADER:
            raw: bytes = value
            return raw.decode("latin-1").strip()
    return "ag-ui"


def _has_terminal(body: bytes, transport: str) -> bool:
    if transport == NATIVE_CHAT_TRANSPORT:
        framed = b"\n" + body
        return any(marker in framed for marker in _NATIVE_TERMINAL_MARKERS)
    return any(marker in body for marker in _AGUI_TERMINAL_MARKERS)


class AgentChatDrainMiddleware:
    def __init__(self, app: ASGIApp, *, paths: frozenset[str] = AGENT_CHAT_STREAM_PATHS) -> None:
        self.app = app
        self.paths = paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope.get("method") != "POST"
            or scope.get("path") not in self.paths
        ):
            await self.app(scope, receive, send)
            return

        streaming = False
        terminal = False
        completed = False
        transport = "ag-ui"

        async def end_with_restart_notice() -> None:
            nonlocal terminal
            terminal = True
            logger.warning("one.agent_chat_stream_drained code=SERVER_RESTARTING")
            await send(
                {
                    "type": "http.response.body",
                    "body": server_restarting_frame(transport),
                    "more_body": True,
                }
            )

        async def guarded_send(message: Message) -> None:
            nonlocal streaming, terminal, completed, transport
            if message["type"] == "http.response.start":
                streaming = _is_event_stream(message)
                transport = _transport(message)
            elif message["type"] == "http.response.body" and streaming:
                body = message.get("body") or b""
                if not terminal and _has_terminal(body, transport):
                    terminal = True
                if not message.get("more_body", False):
                    # An intermediate middleware can close the cancelled stream
                    # cleanly; the notice must precede that close.
                    if not terminal and server_is_draining():
                        await end_with_restart_notice()
                    completed = True
            await send(message)

        await self.app(scope, receive, guarded_send)
        if streaming and not completed and not terminal and server_is_draining():
            # sse-starlette cancelled the stream and returned without closing it.
            await end_with_restart_notice()
            await send({"type": "http.response.body", "body": b"", "more_body": False})
