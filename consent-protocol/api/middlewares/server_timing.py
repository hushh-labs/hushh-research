"""Calendar read timing and the short display-read scope, as one thin ASGI middleware.

For every Calendar route it reports ``Server-Timing`` (``auth`` is the time before the first Calendar call
begins, then ``token``, ``authority``, ``google_api``, ``cache`` and ``total``), so a slow screen can be
attributed to one hop from the browser's network panel. For the display-only read routes below it also opens
the read-cache scope, so identical Google reads inside the short window share one call. A route that prepares
or performs a write is never in that list, and every Calendar write drops the owner's copies.
"""

from __future__ import annotations

from urllib.parse import parse_qs

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from hushh_mcp.services.calendar_read_runtime import (
    begin_server_timing,
    end_server_timing,
    read_cache_scope,
)

_TIMED_PREFIXES = ("/api/one/calendar/", "/api/one/pod/calendar/")
# Exact paths only: ``/invitations`` is a display read, ``/invitations/decision`` is write preparation.
_DISPLAY_READ_PATHS = frozenset(
    {
        "/api/one/calendar/board/day",
        "/api/one/calendar/board/range",
        "/api/one/calendar/schedule/today",
        "/api/one/calendar/invitations",
        "/api/one/calendar/invitations/day-view",
        "/api/one/calendar/insights",
        "/api/one/pod/calendar/schedule/today",
        "/api/one/pod/calendar/schedule/event",
        "/api/one/pod/calendar/invitations",
        "/api/one/pod/calendar/invitations/decision",
        "/api/one/pod/calendar/invitations/day-view",
        "/api/one/pod/calendar/invitations/reply",
        "/api/one/pod/calendar/invitations/offer",
        "/api/one/pod/calendar/insights",
    }
)


def is_display_read_path(path: str) -> bool:
    return path in _DISPLAY_READ_PATHS


def _refresh_requested(scope: Scope) -> bool:
    query = parse_qs((scope.get("query_string") or b"").decode("latin-1"))
    return query.get("refresh", [""])[-1] in {"1", "true"}


class CalendarServerTimingMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        root = scope.get("root_path") or ""
        path = str(scope.get("path") or "")
        if root and path.startswith(root):
            path = path[len(root) :]
        if not path.startswith(_TIMED_PREFIXES):
            await self.app(scope, receive, send)
            return

        timing, token = begin_server_timing()

        async def send_with_timing(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                headers.append((b"server-timing", timing.header().encode("latin-1")))
                message = {**message, "headers": headers}
            await send(message)

        try:
            if is_display_read_path(path):
                with read_cache_scope(refresh=_refresh_requested(scope)):
                    await self.app(scope, receive, send_with_timing)
            else:
                await self.app(scope, receive, send_with_timing)
        finally:
            end_server_timing(token)
