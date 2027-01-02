"""Live Google Calendar reads and confirmation-bound mutations.

Calendar contents are fetched from Google when needed. Only short-lived action
plans are stored locally; the service does not turn events into PKM or a
long-lived cache. Scheduling proposals include the live overlapping events so
the owner can make an informed, explicit choice before anything changes.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from typing import Any, Literal
from urllib.parse import quote, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from db.db_client import get_db
from hushh_mcp.consent.audit_logger import get_trace_id
from hushh_mcp.services import calendar_guest_notice as guest_notice
from hushh_mcp.services import calendar_proposal_options as proposal_options
from hushh_mcp.services import calendar_undo
from hushh_mcp.services import google_calendar_booking as booking
from hushh_mcp.services.calendar_opening_selection import SpacedSearch
from hushh_mcp.services.calendar_read_runtime import (
    calendar_http_client,
    current_server_timing,
    invalidate_calendar_reads,
    read_flights,
    timed,
)
from hushh_mcp.services.calendar_time_zone import normalize_time_zone
from hushh_mcp.services.google_calendar_proposals import (
    CalendarProposalStore,
    CalendarTokens,
    SqlCalendarProposalStore,
)
from hushh_mcp.services.google_connection_service import (
    CALENDAR_LIST_READ_SCOPE,
    GoogleConnectionError,
    GoogleConnectionService,
    get_google_connection_service,
)
from hushh_mcp.services.product_value_receipts import capture_value_epoch, record_calendar_effect

_CALENDAR_BASE = "https://www.googleapis.com/calendar/v3"
logger = logging.getLogger(__name__)
# events.list returns at most 250 events per page by default
# (https://developers.google.com/workspace/calendar/api/v3/reference/events/list).
# One page, never an unbounded walk: a caller learns when more exist.
EVENT_PAGE_MAX = 250
_EVENT_QUERY_MAX_CHARS = 256
CALENDAR_READ_DEADLINE_SECONDS = 12.0
_CALENDAR_READ_ATTEMPT_TIMEOUT = 5.0
_CALENDAR_READ_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
_RATE_LIMIT_REASONS = frozenset({"rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"})
_MISSING = object()
# Attendee fields an events.patch may carry back. Read-only fields (id, self,
# organizer) are recomputed by Google and never echoed.
_WRITABLE_ATTENDEE_FIELDS = frozenset(
    {
        "email",
        "displayName",
        "optional",
        "responseStatus",
        "comment",
        "additionalGuests",
        "resource",
    }
)


def _mapping(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _provider_color(value: object) -> str | None:
    return (
        value.lower()
        if isinstance(value, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", value)
        else None
    )


class _MeetingAnchors(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.links: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() == "a":
            self.links.extend(value for name, value in attrs if name.lower() == "href" and value)


def _meeting_link(value: object) -> tuple[str, str] | None:
    """Admit actual HTTPS join paths, never provider homepages or booking links."""
    if not isinstance(value, str) or len(value) > 8192:
        return None
    candidate = unescape(value).strip()
    if any(ord(character) < 32 for character in candidate):
        return None
    try:
        url = urlsplit(candidate)
        if (
            url.scheme != "https"
            or url.username is not None
            or url.password is not None
            or url.port not in (None, 443)
        ):
            return None
        host, path = (url.hostname or "").lower(), url.path
        if host == "meet.google.com" and (
            re.fullmatch(r"/[a-z]{3}-[a-z]{4}-[a-z]{3}/?", path)
            or re.fullmatch(r"/lookup/[A-Za-z0-9_-]+/?", path)
        ):
            return candidate, "Google Meet"
        if any(
            host == suffix or host.endswith("." + suffix) for suffix in ("zoom.us", "zoomgov.com")
        ) and (
            re.fullmatch(r"/(?:j|w|wc/j)/[0-9]{9,12}/?", path)
            or re.fullmatch(r"/wc/[0-9]{9,12}/join/?", path)
            or re.fullmatch(r"/my/[A-Za-z0-9][A-Za-z0-9._-]{0,99}/?", path)
        ):
            return candidate, "Zoom Meeting"
        if host in {"teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"} and (
            re.fullmatch(r"/l/meetup-join/[^\s<>]+", path)
            or re.fullmatch(r"/meet/[0-9]{10,40}/?", path)
        ):
            return candidate, "Microsoft Teams"
        if host in {"discord.com", "discordapp.com"} and (
            re.fullmatch(r"/channels/(?:@me|[0-9]{5,25})/[0-9]{5,25}/?", path)
            or re.fullmatch(r"/invite/[A-Za-z0-9-]{2,64}/?", path)
        ):
            return candidate, "Discord"
        if host == "discord.gg" and re.fullmatch(r"/[A-Za-z0-9-]{2,64}/?", path):
            return candidate, "Discord"
    except ValueError:
        return None
    return None


def _event_meeting(event: dict[str, Any], *, provider_only: bool = False) -> tuple[str, str] | None:
    conference = _mapping(event.get("conferenceData"))
    entries = conference.get("entryPoints")
    candidates = (
        [
            item.get("uri")
            for item in entries
            if isinstance(item, dict) and item.get("entryPointType") == "video"
        ]
        if isinstance(entries, list)
        else []
    )
    candidates.append(event.get("hangoutLink"))
    # Free text helps find older meeting invites, but cannot prove a booking created a link.
    if provider_only:
        status = _mapping(_mapping(conference.get("createRequest")).get("status"))
        if status.get("statusCode") not in (None, "success"):
            return None
        return next((link for value in candidates if (link := _meeting_link(value))), None)
    for field in ("description", "location"):
        text = event.get(field)
        if not isinstance(text, str):
            continue
        text = unescape(text)
        anchors = _MeetingAnchors()
        try:
            anchors.feed(text)
        except ValueError:
            pass
        candidates.extend(anchors.links)
        candidates.extend(
            match.rstrip(".,;)]}") for match in re.findall(r"https://[^\s<>\"']+", text)
        )
    return next((link for value in candidates if (link := _meeting_link(value))), None)


class GoogleCalendarService:
    def __init__(
        self,
        *,
        db: Any | None = None,
        connections: GoogleConnectionService | CalendarTokens | None = None,
        proposals: CalendarProposalStore | None = None,
    ) -> None:
        # An injected store (the owner's own log in their agent) needs no hub database.
        self.db = db if db is not None or proposals is not None else get_db()
        self.connections = connections or get_google_connection_service()
        self.proposals = proposals or SqlCalendarProposalStore(self._execute_raw_async)

    async def _execute_raw_async(self, sql: str, params: dict[str, Any] | None = None) -> Any:
        """Keep proposal persistence from blocking Calendar's async routes."""
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    async def _purge_expired_proposals(self, *, user_id: str) -> None:
        """Remove terminal and expired plans on the next Calendar mutation."""
        await self.proposals.purge(user_id=user_id)

    @staticmethod
    def _iso(value: str) -> str:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError as exc:
            raise GoogleConnectionError(
                "Calendar date-time must be ISO-8601", status_code=422
            ) from exc
        if parsed.tzinfo is None:
            raise GoogleConnectionError(
                "Calendar date-time must include a time zone", status_code=422
            )
        return parsed.astimezone(UTC).isoformat().replace("+00:00", "Z")

    async def _request(
        self,
        *,
        user_id: str,
        method: str,
        path: str,
        access: Literal["read", "manage"],
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        required_scope: str | None = None,
        before_write: Callable[[], Awaitable[None]] | None = None,
        expected_binding: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        # Include token refresh and grant checks in one wall-clock read budget.
        # Mutations keep their existing timeout and are never retried here.
        if access != "read":
            # Nothing remembered for this owner may outlive a write, before or after it lands.
            invalidate_calendar_reads(user_id)
        try:
            async with asyncio.timeout(
                CALENDAR_READ_DEADLINE_SECONDS if access == "read" else None
            ):
                return await self._request_with_authority(
                    user_id=user_id,
                    method=method,
                    path=path,
                    access=access,
                    params=params,
                    payload=payload,
                    headers=headers,
                    required_scope=required_scope,
                    expected_binding=expected_binding,
                    **({"before_write": before_write} if before_write is not None else {}),
                )
        except (TimeoutError, httpx.TimeoutException) as exc:
            raise GoogleConnectionError(
                "Google Calendar took too long to respond",
                status_code=504,
                reason_code="calendar_timeout",
            ) from exc
        except httpx.TransportError as exc:
            raise GoogleConnectionError(
                "Google Calendar is temporarily unavailable",
                status_code=503,
                reason_code="calendar_unavailable",
            ) from exc
        finally:
            if access != "read":
                invalidate_calendar_reads(user_id)

    async def _request_with_authority(
        self,
        *,
        user_id: str,
        method: str,
        path: str,
        access: Literal["read", "manage"],
        params: dict[str, Any] | None,
        payload: dict[str, Any] | None,
        headers: dict[str, str] | None,
        required_scope: str | None,
        expected_binding: tuple[str, ...] | None = None,
        before_write: Callable[[], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        if (timing := current_server_timing()) is not None:
            timing.mark_once("auth", "request start to first Calendar call")
        with timed("authority"):
            before = (
                await self.connections.read_grant_binding(user_id=user_id, service="calendar")
                if access == "read" or expected_binding is not None
                else None
            )
        if expected_binding is not None and before != expected_binding:
            raise GoogleConnectionError(
                "Google Calendar connection changed",
                status_code=409,
                reason_code="calendar_connection_changed",
            )
        if access == "read" and before is None:
            status_reader = getattr(self.connections, "status", None)
            status = (
                await status_reader(user_id=user_id, service="calendar")
                if callable(status_reader)
                else {}
            )
            if status.get("status") == "needs_reauth":
                raise GoogleConnectionError(
                    "Reconnect Google Calendar",
                    status_code=401,
                    reason_code="calendar_reauthorization_required",
                )
            permission_missing = bool(status.get("connected"))
            raise GoogleConnectionError(
                "Allow Google Calendar reading"
                if permission_missing
                else "Connect Google Calendar first",
                status_code=403,
                reason_code="calendar_permission_required"
                if permission_missing
                else "calendar_not_connected",
            )
        with timed("authority"):
            scope_allowed = not required_scope or await self.connections.has_service_scope(
                user_id=user_id, service="calendar", scope=required_scope
            )
        if not scope_allowed:
            raise GoogleConnectionError(
                "Allow access to your subscribed calendars to use this read",
                status_code=403,
                reason_code="calendar_list_permission_required",
            )

        async def _mint_and_exchange() -> dict[str, Any]:
            try:
                with timed("token"):
                    list_token = getattr(self.connections, "calendar_list_access_token", None)
                    if required_scope == CALENDAR_LIST_READ_SCOPE and callable(list_token):
                        token = await list_token(user_id=user_id)
                    else:
                        token = await self.connections.access_token(
                            user_id=user_id, service="calendar", access_level=access
                        )
            except GoogleConnectionError as exc:
                reason = {
                    "google_not_connected": "calendar_not_connected",
                    "google_permission_required": "calendar_permission_required",
                    "google_reauthorization_required": "calendar_reauthorization_required",
                }.get(exc.reason_code or "")
                if exc.status_code == 401:
                    reason = "calendar_reauthorization_required"
                raise GoogleConnectionError(
                    str(exc), status_code=exc.status_code, reason_code=reason or exc.reason_code
                ) from exc
            with timed("authority"):
                current = (
                    await self.connections.read_grant_binding(user_id=user_id, service="calendar")
                    if access == "read" or expected_binding is not None
                    else None
                )
            if (access == "read" or expected_binding is not None) and (
                current is None or current != before
            ):
                raise GoogleConnectionError(
                    "Google Calendar connection changed",
                    status_code=409,
                    reason_code="calendar_connection_changed",
                )
            request_headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
            if headers:
                request_headers.update(headers)
            return await self._provider_exchange(
                user_id=user_id,
                method=method,
                path=path,
                access=access,
                params=params,
                payload=payload,
                request_headers=request_headers,
                current=current,
                expected_binding=expected_binding,
                before_write=before_write,
            )

        flights = read_flights()
        if access == "read" and before_write is None and before is not None:
            # Identical display reads in flight or cached share one Google call without re-minting
            # OAuth tokens on a cache hit. The key carries the owner and exact grant binding.
            return await flights.load(
                flights.key(
                    user_id=user_id,
                    binding=before,
                    method=method,
                    path=path,
                    params={"query": params, "body": payload, "headers": headers},
                ),
                _mint_and_exchange,
            )
        return await _mint_and_exchange()

    async def _provider_exchange(
        self,
        *,
        user_id: str,
        method: str,
        path: str,
        access: Literal["read", "manage"],
        params: dict[str, Any] | None,
        payload: dict[str, Any] | None,
        request_headers: dict[str, str],
        current: tuple[str, ...] | None,
        expected_binding: tuple[str, ...] | None,
        before_write: Callable[[], Awaitable[None]] | None,
    ) -> dict[str, Any]:
        timeout = _CALENDAR_READ_ATTEMPT_TIMEOUT if access == "read" else 20
        # Reads share one keep-alive client; a write opens its own connection.
        async with calendar_http_client(reads=access == "read", timeout=timeout) as client:
            for attempt in range(2 if access == "read" else 1):
                try:
                    if before_write is not None:
                        await before_write()
                    with timed("google_api"):
                        response = await self._provider_request(
                            client,
                            method=method,
                            path=path,
                            access=access,
                            params=params,
                            payload=payload,
                            headers=request_headers,
                        )
                except httpx.TransportError as exc:
                    if access == "read" and attempt == 0:
                        await asyncio.sleep(0.1 + secrets.randbelow(150) / 1000)
                        # A retry may not cross disconnect or account replacement.
                        await self._check_read_binding(user_id, current)
                        continue
                    raise GoogleConnectionError(
                        "Google Calendar took too long to respond"
                        if isinstance(exc, httpx.TimeoutException)
                        else "Google Calendar is temporarily unavailable",
                        status_code=504 if isinstance(exc, httpx.TimeoutException) else 503,
                        reason_code="calendar_timeout"
                        if isinstance(exc, httpx.TimeoutException)
                        else "calendar_unavailable",
                    ) from exc
                if access == "read" or expected_binding is not None:
                    await self._check_read_binding(user_id, current)
                error_reason = self._response_error_reason(response)
                transient = (
                    response.status_code == 429
                    or response.status_code >= 500
                    or error_reason in _RATE_LIMIT_REASONS
                )
                if access == "read" and attempt == 0 and transient:
                    delay = self._read_retry_delay(response)
                    if delay is not None:
                        await asyncio.sleep(delay)
                        await self._check_read_binding(user_id, current)
                        continue
                if response.status_code == 429 or error_reason in _RATE_LIMIT_REASONS:
                    raise GoogleConnectionError(
                        "Google Calendar is rate limited",
                        status_code=429,
                        reason_code="calendar_rate_limited",
                    )
                if response.status_code == 401:
                    raise GoogleConnectionError(
                        "Google Calendar connection needs reauthorization",
                        status_code=401,
                        reason_code="calendar_reauthorization_required",
                    )
                if response.status_code == 403:
                    if error_reason == "insufficientPermissions":
                        raise GoogleConnectionError(
                            "Google Calendar permission is insufficient",
                            status_code=403,
                            reason_code="calendar_permission_required",
                        )
                    raise GoogleConnectionError(
                        "Google Calendar could not read the requested calendar",
                        status_code=502,
                        reason_code="calendar_unreadable",
                    )
                if response.status_code in {404, 410}:
                    raise GoogleConnectionError(
                        "Calendar event was not found",
                        status_code=404,
                        reason_code="calendar_not_found",
                    )
                if response.status_code == 412:
                    raise GoogleConnectionError(
                        "Calendar event changed; review it again before confirming",
                        status_code=409,
                        reason_code="calendar_connection_changed",
                    )
                if response.status_code == 409 and error_reason == "duplicate":
                    raise GoogleConnectionError(
                        "Calendar already has this event",
                        status_code=409,
                        reason_code="calendar_event_exists",
                    )
                if response.status_code >= 400:
                    raise GoogleConnectionError(
                        "Google Calendar request could not be completed",
                        status_code=422 if response.status_code == 400 else 502,
                        reason_code="calendar_invalid_request"
                        if response.status_code == 400
                        else "calendar_unavailable",
                    )
                if response.status_code == 204:
                    if access == "read":
                        raise self._invalid_response(
                            "provider_empty_response", received=_MISSING, reason="missing_read_body"
                        )
                    return {}
                try:
                    parsed = response.json()
                except ValueError as exc:
                    raise self._invalid_response(
                        "provider_json", expected="JSON_object", received="", reason="invalid_json"
                    ) from exc
                if not isinstance(parsed, dict):
                    raise self._invalid_response(
                        "provider_envelope", expected="object", received=parsed, reason="wrong_type"
                    )
                return parsed
        raise self._invalid_response()

    async def _provider_request(
        self,
        client: httpx.AsyncClient,
        *,
        method: str,
        path: str,
        access: Literal["read", "manage"],
        params: dict[str, Any] | None,
        payload: dict[str, Any] | None,
        headers: dict[str, str],
    ) -> httpx.Response:
        url = f"{_CALENDAR_BASE}{path}"
        if access != "read":
            return await client.request(method, url, params=params, json=payload, headers=headers)
        async with client.stream(
            method, url, params=params, json=payload, headers=headers
        ) as response:
            declared = response.headers.get("Content-Length", "")
            if declared.isdigit() and int(declared) > _CALENDAR_READ_MAX_RESPONSE_BYTES:
                raise self._invalid_response("provider_body_size", reason="response_too_large")
            body = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=65536):
                if len(body) + len(chunk) > _CALENDAR_READ_MAX_RESPONSE_BYTES:
                    raise self._invalid_response("provider_body_size", reason="response_too_large")
                body.extend(chunk)
            # aiter_bytes has already decoded Content-Encoding. Rebuilding a
            # bounded response must not decode compressed content a second time.
            return httpx.Response(
                response.status_code,
                content=bytes(body),
                request=response.request,
                headers={
                    key: value
                    for key, value in response.headers.items()
                    if key.lower() not in {"content-encoding", "content-length"}
                },
            )

    async def _check_read_binding(self, user_id: str, expected: tuple[str, ...] | None) -> None:
        if (
            await self.connections.read_grant_binding(user_id=user_id, service="calendar")
            != expected
        ):
            raise GoogleConnectionError(
                "Google Calendar connection changed",
                status_code=409,
                reason_code="calendar_connection_changed",
            )

    @staticmethod
    def _response_error_reason(response: httpx.Response) -> str:
        if response.status_code < 400:
            return ""
        try:
            errors = response.json().get("error", {}).get("errors", [])
            if isinstance(errors, list):
                reasons = [
                    str(item.get("reason") or "") for item in errors if isinstance(item, dict)
                ]
                return next(
                    (value for value in reasons if value in _RATE_LIMIT_REASONS),
                    reasons[0] if reasons else "",
                )
        except (ValueError, AttributeError, TypeError):
            pass
        return ""

    @staticmethod
    def _read_retry_delay(response: httpx.Response) -> float | None:
        """Respect a short Retry-After; a long backoff belongs to a later request."""
        value = response.headers.get("Retry-After")
        if value:
            try:
                delay = float(value)
            except ValueError:
                try:
                    retry_at = parsedate_to_datetime(value)
                    delay = (retry_at - datetime.now(UTC)).total_seconds()
                except (ValueError, TypeError, OverflowError):
                    return None
            return max(0.0, delay) if 0 <= delay <= 1.0 else None
        return 0.1 + secrets.randbelow(150) / 1000

    @staticmethod
    def _invalid_response(
        stage: str = "provider_response",
        *,
        field_path: str = "$",
        expected: str = "valid_response",
        received: object = _MISSING,
        reason: str = "invalid_response",
    ) -> GoogleConnectionError:
        # Only code-authored paths/types/reasons: never payload values or IDs.
        received_type = (
            "missing"
            if received is _MISSING
            else "null"
            if received is None
            else "object"
            if isinstance(received, dict)
            else "array"
            if isinstance(received, list)
            else "string"
            if isinstance(received, str)
            else "boolean"
            if isinstance(received, bool)
            else "number"
            if isinstance(received, (int, float))
            else "unknown"
        )
        logger.warning(
            "calendar.response.invalid request_id=%s stage=%s field_path=%s expected=%s received=%s reason=%s",
            get_trace_id(),
            stage.replace("_", "."),
            field_path,
            expected,
            received_type,
            reason,
        )
        return GoogleConnectionError(
            "Calendar availability could not be checked",
            status_code=502,
            reason_code="calendar_invalid_response",
        )

    @classmethod
    def _freebusy_errors(cls, errors: object, *, field_path: str = "$.calendars.*.errors") -> None:
        """Preserve safe provider reasons without logging calendar IDs or payloads."""
        if errors is None or errors == []:
            return
        if not isinstance(errors, list):
            raise cls._invalid_response(
                "freebusy_errors_shape",
                field_path=field_path,
                expected="array",
                received=errors,
                reason="wrong_type",
            )
        for item in errors:
            if not isinstance(item, dict):
                raise cls._invalid_response(
                    "freebusy_errors_shape",
                    field_path=f"{field_path}[]",
                    expected="object",
                    received=item,
                    reason="wrong_type",
                )
            if not isinstance(item.get("reason"), str):
                raise cls._invalid_response(
                    "freebusy_errors_shape",
                    field_path=f"{field_path}[].reason",
                    expected="string",
                    received=item.get("reason", _MISSING),
                    reason="wrong_type",
                )
        known = {
            "notFound",
            "forbidden",
            "internalError",
            "groupTooBig",
            "tooManyCalendarsRequested",
            *_RATE_LIMIT_REASONS,
        }
        reasons = {
            item.get("reason")
            if isinstance(item.get("reason"), str) and item.get("reason") in known
            else "unknown"
            for item in errors
        }
        logger.warning(
            "calendar.freebusy.partial_failure request_id=%s reasons=%s",
            get_trace_id(),
            ",".join(sorted(reasons)),
        )
        if reasons and reasons <= (_RATE_LIMIT_REASONS | {"internalError"}):
            raise GoogleConnectionError(
                "Google could not check every calendar. Try again shortly.",
                status_code=503,
                reason_code="calendar_provider_unavailable",
            )
        raise GoogleConnectionError(
            "Availability could not be checked because Google cannot read an included calendar. "
            "Check access to your calendars in Google Calendar, then retry.",
            status_code=502,
            reason_code="calendar_unreadable",
        )

    @classmethod
    def _read_window(cls, start_at: str, end_at: str) -> tuple[str, str]:
        start, end = cls._iso(start_at), cls._iso(end_at)
        if datetime.fromisoformat(start.replace("Z", "+00:00")) >= datetime.fromisoformat(
            end.replace("Z", "+00:00")
        ):
            raise GoogleConnectionError(
                "Calendar end must be after start",
                status_code=422,
                reason_code="calendar_invalid_request",
            )
        return start, end

    @staticmethod
    def _extract_drive_file_id_from_url(file_url: str | None) -> str | None:
        if not isinstance(file_url, str) or not file_url:
            return None
        match = re.search(
            r"https://(?:docs|drive)\.google\.com/(?:document|spreadsheets|presentation|file)/d/([A-Za-z0-9_-]{10,128})(?:/|\?|$)",
            file_url.strip(),
        )
        if match:
            return match.group(1)
        query_match = re.search(
            r"https://drive\.google\.com/open\?(?:[^#]*&)?id=([A-Za-z0-9_-]{10,128})(?:&|#|$)",
            file_url.strip(),
        )
        return query_match.group(1) if query_match else None

    @staticmethod
    def _event_summary(event: dict[str, Any], *, provider_only: bool = False) -> dict[str, Any]:
        conference_data = _mapping(event.get("conferenceData"))
        meeting = _event_meeting(event, provider_only=provider_only)
        conference_request = _mapping(conference_data.get("createRequest"))
        conference_status = _mapping(conference_request.get("status"))
        organizer = _mapping(event.get("organizer"))
        raw_attendees = [item for item in (event.get("attendees") or []) if isinstance(item, dict)]
        self_attendee = next((item for item in raw_attendees if item.get("self") is True), None)
        is_organizer = organizer.get("self") is True or bool(
            self_attendee and self_attendee.get("organizer") is True
        )
        self_response_status = (
            str(self_attendee.get("responseStatus") or "").strip() or None
            if self_attendee
            else None
        )
        is_invitation = bool(not is_organizer and self_attendee is not None)
        artifact_refs = [
            {
                "file_id": (
                    item.get("fileId")
                    if isinstance(item.get("fileId"), str) and item.get("fileId").strip()
                    else GoogleCalendarService._extract_drive_file_id_from_url(
                        item.get("fileUrl") if isinstance(item.get("fileUrl"), str) else None
                    )
                ),
                "mime_type": item.get("mimeType"),
                **(
                    {"title": str(item.get("title") or "").strip()[:200]}
                    if item.get("title")
                    else {}
                ),
                **(
                    {"file_url": str(item.get("fileUrl") or "").strip()[:500]}
                    if item.get("fileUrl")
                    else {}
                ),
            }
            for item in (event.get("attachments") or [])
            if isinstance(item, dict)
            and (isinstance(item.get("fileId"), str) or isinstance(item.get("fileUrl"), str))
        ]
        from hushh_mcp.services.calendar_insights_memory import CHANGE_PROPERTY, FOCUS_PROPERTY

        private = _mapping(_mapping(event.get("extendedProperties")).get("private"))
        return {
            "id": event.get("id"),
            "etag": event.get("etag"),
            **(
                {"insights_change_marker": private[CHANGE_PROPERTY]}
                if private.get(CHANGE_PROPERTY)
                else {}
            ),
            **({"is_focus_block": True} if private.get(FOCUS_PROPERTY) == "1" else {}),
            "title": event.get("summary") or "Untitled event",
            "description": event.get("description") or None,
            "location": event.get("location") or None,
            "start": event.get("start"),
            "end": event.get("end"),
            "status": event.get("status"),
            "event_type": event.get("eventType"),
            "organizer": event.get("organizer"),
            "is_organizer": is_organizer,
            "is_invitation": is_invitation,
            "self_response_status": self_response_status,
            "creator": event.get("creator") if isinstance(event.get("creator"), dict) else None,
            "reminders": event.get("reminders")
            if isinstance(event.get("reminders"), dict)
            else None,
            "recurrence": event.get("recurrence")
            if isinstance(event.get("recurrence"), list)
            else [],
            "is_recurring": bool(event.get("recurringEventId") or event.get("recurrence")),
            "can_decline": not organizer.get("self")
            and not event.get("attendeesOmitted")
            and any(item.get("self") and not item.get("organizer") for item in raw_attendees),
            "attendees": [
                {
                    "email": item.get("email"),
                    "response_status": item.get("responseStatus"),
                    "display_name": item.get("displayName"),
                    "self": item.get("self") is True,
                    "organizer": item.get("organizer") is True,
                    "resource": item.get("resource") is True,
                    # A decline note is shown only to the person who wrote it and to
                    # the organiser it was written for; no other guest sees it.
                    "comment": (
                        str(item.get("comment") or "")[:500]
                        if item.get("responseStatus") == "declined"
                        and (item.get("self") is True or organizer.get("self") is True)
                        else None
                    ),
                }
                for item in raw_attendees
            ],
            "html_link": event.get("htmlLink"),
            "conference_id": (
                _mapping(event.get("conferenceData")).get("conferenceId")
                if _mapping(
                    _mapping(_mapping(event.get("conferenceData")).get("conferenceSolution")).get(
                        "key"
                    )
                ).get("type")
                == "hangoutsMeet"
                else None
            ),
            "has_attachments": bool(artifact_refs),
            "artifact_refs": artifact_refs,
            "source": (
                {
                    "title": str(event["source"].get("title") or "").strip()[:200] or None,
                    "url": str(event["source"].get("url") or "").strip()[:500] or None,
                }
                if isinstance(event.get("source"), dict)
                and (event["source"].get("title") or event["source"].get("url"))
                else None
            ),
            "created": event.get("created"),
            "conference_url": meeting[0] if meeting else None,
            "conference_name": meeting[1] if meeting else None,
            "conference_status": conference_status.get("statusCode") or None,
            "conference_provider": _mapping(conference_data.get("conferenceSolution")).get("name"),
            "conference_type": _mapping(
                _mapping(conference_data.get("conferenceSolution")).get("key")
            ).get("type"),
            "color_id": event.get("colorId"),
            "transparency": event.get("transparency"),
            "ical_uid": event.get("iCalUID"),
            "attendees_omitted": event.get("attendeesOmitted") is True,
            "recurrence_master": bool(event.get("recurrence")),
            "recurring_event_id": event.get("recurringEventId"),
            "original_start_time": event.get("originalStartTime"),
            "updated": event.get("updated"),
        }

    async def list_calendars(
        self,
        *,
        user_id: str,
        max_results: int = 50,
        page_token: str | None = None,
        expected_binding: tuple[str, ...] | None = None,
        include_hidden_invitations: bool = False,
    ) -> dict[str, Any]:
        """One bounded page of the owner's subscribed calendars."""
        if page_token is not None and (not page_token or len(page_token) > 2048):
            raise GoogleConnectionError("Calendar page is invalid", status_code=422)
        params: dict[str, Any] = {"maxResults": max(1, min(int(max_results), EVENT_PAGE_MAX))}
        if page_token:
            params["pageToken"] = page_token
        response = await self._request(
            user_id=user_id,
            method="GET",
            path="/users/me/calendarList",
            access="read",
            params=params,
            required_scope=CALENDAR_LIST_READ_SCOPE,
            expected_binding=expected_binding,
        )
        items = response.get("items", [])
        if not isinstance(items, list) or any(
            not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]
            for item in items
        ):
            raise GoogleConnectionError(
                "Calendar list is unavailable",
                status_code=502,
                reason_code="calendar_invalid_response",
            )
        calendars = [
            {
                "id": item.get("id"),
                "name": item.get("summaryOverride") or item.get("summary") or "Untitled calendar",
                "primary": item.get("primary") is True,
                "access_role": item.get("accessRole"),
                "time_zone": item.get("timeZone"),
                **{
                    name: value
                    for name, source, value in (
                        ("location", "location", item.get("location") or None),
                        ("color_id", "colorId", item.get("colorId")),
                        (
                            "background_color",
                            "backgroundColor",
                            _provider_color(item.get("backgroundColor")),
                        ),
                        (
                            "foreground_color",
                            "foregroundColor",
                            _provider_color(item.get("foregroundColor")),
                        ),
                        ("selected", "selected", item.get("selected") is True),
                        ("hidden", "hidden", item.get("hidden") is True),
                    )
                    if source in item
                },
            }
            for item in items
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]
        ]
        next_token = response.get("nextPageToken")
        return {
            "calendars": calendars,
            "returned_count": len(calendars),
            "truncated": bool(next_token),
            **({"next_page_token": next_token} if isinstance(next_token, str) else {}),
        }

    async def creator_account_email(
        self, *, user_id: str, expected_binding: tuple[str, ...] | None
    ) -> str | None:
        """Verified identity of this connection, never the selected calendar's owner."""
        status = await self.connections.status(user_id=user_id, service="calendar")
        email = status.get("google_email") if status.get("connected") is True else None
        if not email and await self.connections.has_service_scope(
            user_id=user_id, service="calendar", scope=CALENDAR_LIST_READ_SCOPE
        ):
            primary = await self._request(
                user_id=user_id,
                method="GET",
                path="/users/me/calendarList/primary",
                access="read",
                required_scope=CALENDAR_LIST_READ_SCOPE,
                expected_binding=expected_binding,
                params={"fields": "id"},
            )
            email = primary.get("id")
        await self._check_read_binding(user_id, expected_binding)
        return email.strip().casefold() if isinstance(email, str) and "@" in email else None

    async def event_colors(
        self, *, user_id: str, expected_binding: tuple[str, ...] | None = None
    ) -> dict[str, str]:
        """Resolve provider event-color overrides without inventing a palette."""
        response = await self._request(
            user_id=user_id,
            method="GET",
            path="/colors",
            access="read",
            required_scope=CALENDAR_LIST_READ_SCOPE,
            **({"expected_binding": expected_binding} if expected_binding is not None else {}),
        )
        palette = response.get("event")
        if not isinstance(palette, dict) or not 1 <= len(palette) <= 256:
            raise self._invalid_response()
        colors: dict[str, str] = {}
        for identifier, definition in palette.items():
            if not isinstance(identifier, str) or not identifier or len(identifier) > 32:
                raise self._invalid_response()
            if not isinstance(definition, dict):
                raise self._invalid_response()
            color = _provider_color(definition.get("background"))
            if color is None or (
                "foreground" in definition and _provider_color(definition["foreground"]) is None
            ):
                raise self._invalid_response()
            colors[identifier] = color
        return colors

    async def invitations(
        self,
        *,
        user_id: str,
        time_zone: str,
        start_at: str | None = None,
        end_at: str | None = None,
        selected_calendar_id: str | None = None,
        selected_event_id: str | None = None,
    ) -> dict[str, Any]:
        """Reuse attendance reads with this exact Calendar grant authority."""
        from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

        return await CalendarScheduleService(calendar=self).invitations(
            user_id=user_id,
            time_zone=time_zone,
            start_at=start_at,
            end_at=end_at,
            selected_calendar_id=selected_calendar_id,
            selected_event_id=selected_event_id,
        )

    async def list_events(
        self,
        *,
        user_id: str,
        start_at: str,
        end_at: str,
        max_results: int = 50,
        query: str | None = None,
        calendar_id: str = "primary",
        page_token: str | None = None,
        expected_binding: tuple[str, ...] | None = None,
        include_hidden_invitations: bool = False,
        show_deleted: bool = False,
    ) -> dict[str, Any]:
        """One bounded page of primary-calendar events, honest about truncation.

        ``truncated`` is true when Google reports a next page: more matching
        events exist than were returned, so the caller must not claim the list
        is complete.
        """
        start, end = self._read_window(start_at, end_at)
        if not calendar_id or len(calendar_id) > 1024:
            raise GoogleConnectionError("Calendar selection is invalid", status_code=422)
        if page_token is not None and (not page_token or len(page_token) > 2048):
            raise GoogleConnectionError("Calendar page is invalid", status_code=422)
        params: dict[str, Any] = {
            "timeMin": start,
            "timeMax": end,
            "singleEvents": "true",
            "orderBy": "startTime",
            "maxResults": max(1, min(int(max_results), EVENT_PAGE_MAX)),
        }
        if show_deleted:
            params["showDeleted"] = "true"
        if include_hidden_invitations:
            params["showHiddenInvitations"] = "true"
        search = " ".join(str(query or "").split())
        if len(search) > _EVENT_QUERY_MAX_CHARS:
            raise GoogleConnectionError("Calendar search text is too long", status_code=422)
        if search:
            params["q"] = search
        if page_token:
            params["pageToken"] = page_token
        response = await self._request(
            user_id=user_id,
            method="GET",
            path=f"/calendars/{quote(calendar_id, safe='')}/events",
            access="read",
            params=params,
            expected_binding=expected_binding,
        )
        items = response.get("items")
        if "items" not in response and response.get("kind") == "calendar#events":
            items = []
        if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
            raise GoogleConnectionError(
                "Calendar events are unavailable",
                status_code=502,
                reason_code="calendar_invalid_response",
            )
        events = [
            {**self._event_summary(item), "calendar_id": calendar_id}
            for item in items
            if isinstance(item, dict)
        ]
        next_token = response.get("nextPageToken")
        truncated = bool(next_token)
        return {
            "events": events,
            "calendar_id": calendar_id,
            "time_zone": response.get("timeZone"),
            "has_more": truncated,
            "returned_count": len(events),
            "truncated": truncated,
            **({"next_page_token": next_token} if isinstance(next_token, str) else {}),
            **(
                {
                    "more_events_exist": (
                        f"Only the first {len(events)} matching events are shown; more exist "
                        "in this range. Say so, and narrow the range or search to see the rest."
                    )
                }
                if truncated
                else {}
            ),
        }

    async def get_event(
        self,
        *,
        user_id: str,
        calendar_id: str,
        event_id: str,
        expected_binding: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        """Read an exact event; IDs come from a live list or owner-provided link."""
        if not calendar_id or len(calendar_id) > 1024 or not event_id or len(event_id) > 2048:
            raise GoogleConnectionError("Calendar event selection is invalid", status_code=422)
        response = await self._request(
            user_id=user_id,
            method="GET",
            path=f"/calendars/{quote(calendar_id, safe='')}/events/{quote(event_id, safe='')}",
            access="read",
            expected_binding=expected_binding,
        )
        if response.get("id") != event_id:
            raise GoogleConnectionError("Calendar event is unavailable", status_code=502)
        summary = self._event_summary(response)
        recurring_master_id = response.get("recurringEventId")
        if (
            isinstance(recurring_master_id, str)
            and recurring_master_id.strip()
            and not summary.get("recurrence")
        ):
            try:
                master = await self._request(
                    user_id=user_id,
                    method="GET",
                    path=f"/calendars/{quote(calendar_id, safe='')}/events/{quote(recurring_master_id.strip(), safe='')}",
                    params={"fields": "recurrence"},
                    access="read",
                    expected_binding=expected_binding,
                )
                if isinstance(master, dict) and isinstance(master.get("recurrence"), list):
                    summary["recurrence"] = [
                        str(rule) for rule in master["recurrence"] if isinstance(rule, str)
                    ]
                    summary["is_recurring"] = True
            except Exception:  # noqa: BLE001 - best-effort master RRULE enrichment only
                pass
        return {
            "calendar_id": calendar_id,
            "event": {**summary, "calendar_id": calendar_id},
        }

    async def freebusy(
        self,
        *,
        user_id: str,
        start_at: str,
        end_at: str,
        calendar_ids: list[str] | None = None,
        expected_binding: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        start, end = self._read_window(start_at, end_at)
        ids = [value.strip() for value in (calendar_ids or ["primary"]) if value and value.strip()]
        if not ids or len(ids) > 20:
            raise GoogleConnectionError("Choose between one and twenty calendars", status_code=422)
        response = await self._request(
            user_id=user_id,
            method="POST",
            path="/freeBusy",
            access="read",
            payload={"timeMin": start, "timeMax": end, "items": [{"id": value} for value in ids]},
            **({"expected_binding": expected_binding} if expected_binding is not None else {}),
        )
        calendars = response.get("calendars", _MISSING)
        groups = response.get("groups", {})
        for path, value in (("$.calendars", calendars), ("$.groups", groups)):
            if not isinstance(value, dict):
                raise self._invalid_response(
                    "freebusy_envelope",
                    field_path=path,
                    expected="object",
                    received=value,
                    reason="wrong_type",
                )
        for group in groups.values():
            if not isinstance(group, dict):
                raise self._invalid_response(
                    "freebusy_group_shape",
                    field_path="$.groups.*",
                    expected="object",
                    received=group,
                    reason="wrong_type",
                )
            self._freebusy_errors(group.get("errors"), field_path="$.groups.*.errors")
            members = group.get("calendars", _MISSING)
            if not isinstance(members, list) or any(
                not isinstance(member, str) or member not in calendars for member in members
            ):
                raise self._invalid_response(
                    "freebusy_group_members",
                    field_path="$.groups.*.calendars",
                    expected="array_of_returned_calendar_ids",
                    received=members,
                    reason="invalid_members",
                )
        if any(value not in calendars and value not in groups for value in ids):
            raise self._invalid_response(
                "freebusy_missing_calendar",
                field_path="$.calendars.*",
                expected="requested_calendar",
                reason="missing_requested_calendar",
            )
        # HTTP 200 can contain partial errors or malformed intervals. Neither
        # may be interpreted as a free slot, even when other calendars succeeded.
        self._merged_busy_intervals(
            calendars=calendars,
            range_start=datetime.fromisoformat(start.replace("Z", "+00:00")),
            range_end=datetime.fromisoformat(end.replace("Z", "+00:00")),
        )
        return {
            "time_min": start,
            "time_max": end,
            "calendars": calendars,
            "time_zone": response.get("timeZone"),
        }

    async def attendee_freebusy(
        self,
        *,
        user_id: str,
        start_at: str,
        end_at: str,
        emails: list[str],
        expected_binding: tuple[str, ...] | None = None,
    ) -> dict[str, dict[str, Any]]:
        """When other people are busy, one answer per person; never what the time is for.

        Google answers only the busy intervals of a calendar this account may see, never titles,
        bodies or places, and nothing else of the other person's calendar is read. A person whose
        calendar cannot be read (not shared with this account, not found, or the provider failed
        for them) is ``unknown`` with a short reason, never free, and never fails anyone else.
        A request that fails as a whole raises, so the caller can say every person is unknown.
        """
        start, end = self._read_window(start_at, end_at)
        ids = list(dict.fromkeys(value.strip() for value in emails if value and value.strip()))
        if not ids:
            return {}
        if len(ids) > 20:
            raise GoogleConnectionError("Choose up to twenty people", status_code=422)
        binding: dict[str, Any] = (
            {"expected_binding": expected_binding} if expected_binding is not None else {}
        )
        response = await self._request(
            user_id=user_id,
            method="POST",
            path="/freeBusy",
            access="read",
            payload={"timeMin": start, "timeMax": end, "items": [{"id": value} for value in ids]},
            **binding,
        )
        calendars = response.get("calendars", _MISSING)
        if not isinstance(calendars, dict):
            raise self._invalid_response(
                "freebusy_envelope",
                field_path="$.calendars",
                expected="object",
                received=calendars,
                reason="wrong_type",
            )
        by_name = {str(key).casefold(): value for key, value in calendars.items()}
        range_start = datetime.fromisoformat(start.replace("Z", "+00:00"))
        range_end = datetime.fromisoformat(end.replace("Z", "+00:00"))
        answers: dict[str, dict[str, Any]] = {}
        for identifier in ids:
            entry = by_name.get(identifier.casefold())
            unknown: dict[str, Any] = {"status": "unknown", "reason": "unavailable", "busy": []}
            if not isinstance(entry, dict):
                answers[identifier] = unknown
                continue
            errors = entry.get("errors")
            if errors:
                reasons = {
                    str(item.get("reason")) if isinstance(item, dict) else "unknown"
                    for item in (errors if isinstance(errors, list) else [errors])
                }
                answers[identifier] = {
                    **unknown,
                    "reason": "not_shared"
                    if reasons <= {"notFound", "forbidden"}
                    else "unavailable",
                }
                continue
            try:
                busy = self._merged_busy_intervals(
                    calendars={identifier: entry}, range_start=range_start, range_end=range_end
                )
            except GoogleConnectionError:
                answers[identifier] = unknown
                continue
            answers[identifier] = {"status": "known", "reason": None, "busy": busy}
        return answers

    async def find_openings(
        self,
        *,
        user_id: str,
        start_at: str,
        end_at: str,
        duration_minutes: int,
        limit: int = 3,
        calendar_ids: list[str] | None = None,
        include_subscribed_calendars: bool = False,
        expected_binding: tuple[str, ...] | None = None,
        extra_busy_intervals: list[tuple[datetime, datetime]] | None = None,
        spread: SpacedSearch | None = None,
    ) -> dict[str, Any]:
        """Return free slots of a requested duration, the earliest ones by default.

        This does not invent working hours or preferences. The caller supplies the
        window it is willing to use, and ``spread`` when it wants a few separate
        daytime choices; the service derives deterministic candidate slots from the
        owner's live free/busy data.
        """
        try:
            duration = int(duration_minutes)
        except (TypeError, ValueError) as exc:
            raise GoogleConnectionError(
                "Calendar duration must be a whole number of minutes", status_code=422
            ) from exc
        if not 5 <= duration <= 720:
            raise GoogleConnectionError(
                "Calendar duration must be between 5 minutes and 12 hours", status_code=422
            )
        try:
            max_slots = int(limit)
        except (TypeError, ValueError) as exc:
            raise GoogleConnectionError(
                "Calendar opening limit must be a whole number", status_code=422
            ) from exc
        if not 1 <= max_slots <= 20:
            raise GoogleConnectionError(
                "Choose between one and twenty Calendar openings", status_code=422
            )

        if include_subscribed_calendars:
            from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

            return await CalendarScheduleService(calendar=self).openings_in_window(
                user_id=user_id,
                start_at=start_at,
                end_at=end_at,
                duration_minutes=duration,
                limit=max_slots,
                expected_binding=expected_binding,
                extra_busy_intervals=extra_busy_intervals,
                **({"spread": spread} if spread is not None else {}),
            )
        availability = await self.freebusy(
            user_id=user_id,
            start_at=start_at,
            end_at=end_at,
            calendar_ids=calendar_ids,
            **({"expected_binding": expected_binding} if expected_binding is not None else {}),
        )
        range_start = datetime.fromisoformat(availability["time_min"].replace("Z", "+00:00"))
        range_end = datetime.fromisoformat(availability["time_max"].replace("Z", "+00:00"))
        busy = self._merged_busy_intervals(
            calendars=availability.get("calendars"),
            range_start=range_start,
            range_end=range_end,
        )
        own_busy = busy
        if extra_busy_intervals:
            busy = self.merge_busy_intervals(
                [*busy, *extra_busy_intervals],
                range_start=range_start,
                range_end=range_end,
            )
        from hushh_mcp.services.calendar_opening_selection import choose_openings
        from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

        return {
            "time_min": availability["time_min"],
            "time_max": availability["time_max"],
            "time_zone": availability.get("time_zone"),
            "duration_minutes": duration,
            "coverage_complete": True,
            **choose_openings(
                CalendarScheduleService._free_gaps(range_start, range_end, busy),
                duration,
                max_slots,
                window_start=range_start,
                window_end=range_end,
                spread=spread,
                own_busy=own_busy,
            ),
        }

    @staticmethod
    def merge_busy_intervals(
        intervals: list[tuple[datetime, datetime]],
        *,
        range_start: datetime | None = None,
        range_end: datetime | None = None,
    ) -> list[tuple[datetime, datetime]]:
        """Optionally clip to [range_start, range_end], sort, and coalesce busy intervals."""
        clipped: list[tuple[datetime, datetime]] = []
        for left, right in intervals:
            if range_start is not None:
                left = max(left, range_start)
            if range_end is not None:
                right = min(right, range_end)
            if left < right:
                clipped.append((left, right))
        if not clipped:
            return []
        clipped.sort(key=lambda item: (item[0], item[1]))
        merged: list[tuple[datetime, datetime]] = [clipped[0]]
        for left, right in clipped[1:]:
            prev_left, prev_right = merged[-1]
            if left <= prev_right:
                merged[-1] = (prev_left, max(prev_right, right))
            else:
                merged.append((left, right))
        return merged

    @classmethod
    def _merged_busy_intervals(
        cls,
        *,
        calendars: object,
        range_start: datetime,
        range_end: datetime,
    ) -> list[tuple[datetime, datetime]]:
        intervals: list[tuple[datetime, datetime]] = []
        if not isinstance(calendars, dict):
            raise cls._invalid_response(
                "freebusy_calendars_shape",
                field_path="$.calendars",
                expected="object",
                received=calendars,
                reason="wrong_type",
            )
        for calendar in calendars.values():
            if not isinstance(calendar, dict):
                raise cls._invalid_response(
                    "freebusy_calendar_shape",
                    field_path="$.calendars.*",
                    expected="object",
                    received=calendar,
                    reason="wrong_type",
                )
            cls._freebusy_errors(calendar.get("errors"))
            busy = calendar.get("busy", _MISSING)
            if not isinstance(busy, list):
                raise cls._invalid_response(
                    "freebusy_busy_shape",
                    field_path="$.calendars.*.busy",
                    expected="array",
                    received=busy,
                    reason="wrong_type",
                )
            for item in busy:
                if not isinstance(item, dict):
                    raise cls._invalid_response(
                        "freebusy_interval_shape",
                        field_path="$.calendars.*.busy[]",
                        expected="object",
                        received=item,
                        reason="wrong_type",
                    )
                parsed = []
                for field in ("start", "end"):
                    value = item.get(field, _MISSING)
                    try:
                        if not isinstance(value, str):
                            raise ValueError()
                        parsed.append(
                            datetime.fromisoformat(cls._iso(value).replace("Z", "+00:00"))
                        )
                    except (ValueError, GoogleConnectionError) as exc:
                        raise cls._invalid_response(
                            "freebusy_interval_timestamp",
                            field_path=f"$.calendars.*.busy[].{field}",
                            expected="RFC3339_string",
                            received=value,
                            reason="invalid_timestamp",
                        ) from exc
                start, end = parsed
                if end <= start:
                    raise cls._invalid_response(
                        "freebusy_interval_order",
                        field_path="$.calendars.*.busy[]",
                        expected="start_before_end",
                        received=item,
                        reason="invalid_order",
                    )
                start, end = max(start, range_start), min(end, range_end)
                if start < end:
                    intervals.append((start, end))
        intervals.sort(key=lambda interval: interval[0])
        merged: list[tuple[datetime, datetime]] = []
        for start, end in intervals:
            if merged and start <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], end))
            else:
                merged.append((start, end))
        return merged

    @staticmethod
    def _utc_iso(value: datetime) -> str:
        return value.astimezone(UTC).isoformat().replace("+00:00", "Z")

    async def _find_conflicts(
        self,
        *,
        user_id: str,
        start_at: str,
        end_at: str,
        exclude_event_id: str | None = None,
        expected_binding: tuple[str, ...] | None = None,
        calendar_id: str = "primary",
        access: Literal["manage", "read"] = "manage",
    ) -> list[dict[str, Any]]:
        """Read the exact overlapping events used to warn the owner."""
        conflicts: list[dict[str, Any]] = []
        page: str | None = None
        seen_pages: set[str] = set()
        for _ in range(10):
            response = await self._request(
                user_id=user_id,
                method="GET",
                path=f"/calendars/{quote(calendar_id, safe='')}/events",
                access=access,
                expected_binding=expected_binding,
                params={
                    "timeMin": start_at,
                    "timeMax": end_at,
                    "singleEvents": "true",
                    "orderBy": "startTime",
                    "maxResults": 2500,
                    **({"pageToken": page} if page else {}),
                },
            )
            items = response.get("items", [])
            if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
                raise self._invalid_response()
            conflicts.extend(
                {
                    **self._event_summary(event),
                    **(
                        {"calendar_time_zone": response.get("timeZone")}
                        if _mapping(event.get("start")).get("date")
                        else {}
                    ),
                }
                for event in items
                if event.get("status") != "cancelled"
                and event.get("transparency") != "transparent"
                and str(event.get("id") or "") != str(exclude_event_id or "")
            )
            next_page = response.get("nextPageToken")
            if not next_page:
                return conflicts
            if not isinstance(next_page, str) or next_page in seen_pages:
                raise self._invalid_response()
            seen_pages.add(next_page)
            page = next_page
        raise GoogleConnectionError(
            "Calendar conflicts could not be fully checked",
            status_code=502,
            reason_code="calendar_invalid_response",
        )

    async def _board_booking_state(
        self, *, user_id: str, plan: dict[str, Any]
    ) -> list[dict[str, Any]]:
        return await booking.board_booking_state(self, user_id=user_id, plan=plan)

    async def calendar_metadata(self, *, user_id, calendar_id="primary", binding=None):
        # Calendar's native list metadata needs only the existing event grant.
        # Partial fields return no event bodies and avoid an unrelated new scope.
        result = await self._request(
            user_id=user_id,
            method="GET",
            path=f"/calendars/{quote(calendar_id, safe='')}/events",
            access="manage",
            expected_binding=binding,
            params={"maxResults": 1, "fields": "timeZone,defaultReminders"},
        )
        try:
            zone = normalize_time_zone(result.get("timeZone"), default="")
        except (ValueError, GoogleConnectionError) as exc:
            raise self._invalid_response() from exc
        return {**result, "timeZone": zone}

    async def propose(
        self,
        *,
        user_id: str,
        action: Literal["create", "reschedule", "cancel"],
        payload: dict[str, Any],
        expected_binding: tuple[str, ...] | None = None,
        contact_selection: tuple[list[str], tuple[str, ...]] | None = None,
        mail_grant: tuple[str, str] | None = None,
        linked_reply: dict[str, Any] | None = None,
        chat_conversation_id: str | None = None,
        agent_initiated: bool = False,
        offer_undo: bool = False,
        owner_cancel_messages: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        if action == "reschedule" and contact_selection is not None:
            additions = payload.get("add_attendees", [])
            if payload.get("attendees") is not None or not isinstance(additions, list):
                raise proposal_options.invalid(
                    "Add the selected contacts without replacing other guests."
                )
            payload = {**payload, "add_attendees": [*additions, *contact_selection[0]]}
        plan = self._validate_plan(action=action, payload=payload)
        if agent_initiated and action in {"reschedule", "cancel"}:
            plan["insights_agent"] = True
        if offer_undo:
            plan["offer_undo"] = True
        if (
            action == "create"
            and isinstance(chat_conversation_id, str)
            and 1 <= len(chat_conversation_id) <= 256
            and callable(getattr(self.proposals, "finish_confirmed_chat_booking", None))
        ):
            plan["chat_conversation_id"] = chat_conversation_id
        await self._purge_expired_proposals(user_id=user_id)
        # A create proposal previously needed no Google call, so a read-only
        # connection reached the confirmation screen and failed only after the
        # owner pressed Schedule. Verify the management grant before creating
        # any proposal so the agent can request the incremental scope instead.
        binding = await self.connections.read_grant_binding(user_id=user_id, service="calendar")
        if expected_binding is not None and binding != expected_binding:
            raise GoogleConnectionError(
                "Calendar connection changed. Show the event again.",
                status_code=409,
                reason_code="calendar_connection_changed",
            )
        await self.connections.access_token(
            user_id=user_id, service="calendar", access_level="manage"
        )
        if not binding:
            raise GoogleConnectionError(
                "Reconnect Calendar before reviewing a booking",
                status_code=409,
                reason_code="calendar_connection_changed",
            )
        await self._check_read_binding(user_id, binding)
        if action == "create" and mail_grant is not None:
            plan["mail_attendee_grant"] = list(mail_grant)
            self._check_mail_attendee_grant(user_id, plan)
        if linked_reply is not None:
            if (
                action != "create"
                or mail_grant is None
                or not callable(getattr(self.proposals, "record_calendar_reply", None))
            ):
                raise GoogleConnectionError(
                    "Prepare the linked reply in your private agent.",
                    status_code=422,
                    reason_code="calendar_linked_gmail_unavailable",
                )
            plan["linked_gmail_reply"] = linked_reply
            await self._preflight_linked_reply(user_id, plan)
        if action in {"create", "reschedule"} and contact_selection is not None:
            emails, contact_binding = contact_selection
            if action == "reschedule" and "attendees" in plan:
                raise proposal_options.invalid(
                    "Add the selected contacts without replacing other guests."
                )
            field = "attendees" if action == "create" else "add_attendees"
            plan[field] = list(dict.fromkeys([*plan.get(field, []), *emails]))
            if len(plan[field]) > 100:
                raise GoogleConnectionError("Too many Calendar attendees", status_code=422)
            plan["attendee_grant_binding"] = list(contact_binding)
            self._check_attendee_grant(plan)
        await booking.prepare_proposal_account(self, user_id=user_id, plan=plan, binding=binding)
        expected_etag: str | None = None
        if action != "create":
            await self._check_secondary_event_target(user_id, plan, binding)
            event = await self._request(
                user_id=user_id,
                method="GET",
                path=booking.event_path(plan),
                access="manage",
                expected_binding=binding,
            )
            booking.review_event(plan, event)
            self._check_secondary_event_copy(plan, event)
            if action == "cancel" and (agent_initiated or offer_undo):
                booking.review_chat_cancellation(plan, event, messages=owner_cancel_messages)
            expected_etag = str(event.get("etag") or "") or None
            plan["current_event"] = self._event_summary(event)
            if (
                action == "cancel"
                and plan.get("cancel_reason")
                and isinstance(self.proposals, SqlCalendarProposalStore)
            ):
                grant_reader = getattr(
                    getattr(self.connections, "owner", self.connections),
                    "read_calendar_grant_identity",
                    None,
                )
                grant = (
                    await grant_reader(user_id=user_id, account_id=plan["account_id"])
                    if callable(grant_reader)
                    else None
                )
                if not grant or grant.binding != binding:
                    raise GoogleConnectionError(
                        "Calendar account changed. Review it again.", status_code=409
                    )
                plan["cancellation_subject"] = grant.provider_subject

            if insight_action := payload.get("insights_action"):
                await self._prepare_insights_edit(
                    user_id, action, insight_action, payload, plan, event
                )
            if action == "reschedule":
                self._stage_reschedule(plan, event)
                await self._stage_reminders(user_id, plan, event, binding)
        if plan.get("all_day"):
            metadata = await self.calendar_metadata(
                user_id=user_id,
                calendar_id=plan["calendar_id"],
                binding=binding,
            )
            plan["calendar_time_zone"] = metadata["timeZone"]
            plan.update(
                proposal_options.all_day_window(
                    plan["start_date"],
                    plan["end_date"],
                    metadata["timeZone"],
                )
            )
        await booking.prepare_included_conflicts(
            self, user_id=user_id, action=action, plan=plan, binding=binding
        )
        if (
            action in {"create", "reschedule"}
            and plan.get("booking_source") != "board"
            and not plan.get("shared_opening_selection")
        ):
            plan["conflicts"] = await booking.plan_conflicts(
                self,
                plan=plan,
                user_id=user_id,
                exclude_event_id=plan.get("event_id"),
                expected_binding=binding,
                **(
                    {"calendar_id": plan["calendar_id"]} if plan["calendar_id"] != "primary" else {}
                ),
            )
        if "included_conflicts" in plan:
            plan["primary_conflicts"] = plan["conflicts"]
            # Primary event details already warn about covered periods. Keep
            # every busy period internally for the confirmation-time comparison.
            extra = [
                busy
                for busy in plan["included_conflicts"]
                if not any(
                    self._covers_busy_period(event, busy) for event in plan["primary_conflicts"]
                )
            ]
            plan["conflicts"] = [*plan["conflicts"], *extra]
        if plan.get("opening_selection") or plan.get("shared_opening_selection"):
            await booking.check_opening(self, user_id=user_id, plan=plan, binding=binding)
            if plan.get("conflicts"):
                raise GoogleConnectionError(
                    "This slot is no longer free. Check openings again.",
                    status_code=409,
                    reason_code="calendar_availability_changed",
                )
        if plan.get("named_conflicts") and plan.get("board_conflicts"):
            plan["alternatives"] = await booking.board_alternatives(self, user_id, plan)
        await self._check_read_binding(user_id, binding)
        undoable = offer_undo and calendar_undo.can_be_undone(
            action, plan, None if action == "create" else event
        )
        plan = proposal_options.seal_review_plan(action=action, plan=plan)
        proposal_id, expires_at = await self.proposals.issue(
            user_id=user_id, action=action, plan=plan, expected_etag=expected_etag
        )
        plan.pop("cancellation_subject", None)
        await self._check_read_binding(user_id, binding)
        self._check_attendee_grant(plan)
        self._check_mail_attendee_grant(user_id, plan)
        return {
            "proposal_id": proposal_id,
            "action": action,
            "expires_at": expires_at.isoformat(),
            "plan": plan,
            "confirmation_required": True,
            **({"undoable": True} if undoable else {}),
        }

    def _validate_plan(self, *, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        return booking.validate_plan(self, action=action, payload=payload)

    async def _check_secondary_event_target(
        self, user_id: str, plan: dict[str, Any], binding: tuple[str, ...] | None
    ) -> None:
        target = booking.target_fields(plan)["calendar_id"]
        if target == "primary":
            return
        entry = await self._request(
            user_id=user_id,
            method="GET",
            path=f"/users/me/calendarList/{quote(target, safe='')}",
            access="read",
            expected_binding=binding,
            required_scope=CALENDAR_LIST_READ_SCOPE,
        )
        if entry.get("id") != target or entry.get("accessRole") not in {"owner", "writer"}:
            raise GoogleConnectionError(
                "The selected calendar no longer allows this change.",
                status_code=409,
                reason_code="calendar_destination_read_only",
            )
        label = entry.get("summaryOverride") or entry.get("summary")
        plan["calendar_label"] = (
            label.strip()[:256] if isinstance(label, str) and label.strip() else target
        )

    @staticmethod
    def _check_secondary_event_copy(plan: dict[str, Any], event: dict[str, Any]) -> None:
        if plan.get("calendar_id", "primary") != "primary" and (
            event.get("locked")
            or event.get("status") == "cancelled"
            or _mapping(event.get("organizer")).get("self") is not True
        ):
            raise GoogleConnectionError(
                "This calendar doesn't own an editable copy of the meeting.",
                status_code=422,
                reason_code="calendar_destination_read_only",
            )

    async def _prepare_insights_edit(
        self,
        user_id: str,
        action: str,
        kind: str,
        payload: dict[str, Any],
        plan: dict[str, Any],
        event: dict[str, Any],
    ) -> None:
        from hushh_mcp.services.calendar_insights_memory import (
            confirmed_change,
            event_revision,
            insights_memory,
        )

        def refused() -> GoogleConnectionError:
            return GoogleConnectionError(
                "This meeting changed. Refresh Insights and review again.", status_code=409
            )

        revision = event_revision(event.get("etag"))
        summary = plan["current_event"]
        fields = {
            "account_id",
            "calendar_id",
            "event_id",
            "time_zone",
            "send_updates",
            "insights_action",
            "insights_revision",
        }
        fields |= {"description"} if kind == "agenda" else {"start_at", "end_at"}
        if (
            set(payload) - fields
            or action != "reschedule"
            or not revision
            or payload.get("insights_revision") != revision
            or not summary.get("is_organizer")
            or summary.get("attendees_omitted")
            or event.get("recurrence")
            or event.get("status") == "cancelled"
        ):
            raise refused()
        if kind == "agenda":
            if (
                str(event.get("description") or "").strip()
                or not plan.get("preserve_time")
                or not plan.get("description")
            ):
                raise refused()
        elif kind == "shorten":
            current_start = (event.get("start") or {}).get("dateTime")
            current_end = (event.get("end") or {}).get("dateTime")
            if not current_start or not current_end:
                raise refused()
            start, end = datetime.fromisoformat(current_start), datetime.fromisoformat(current_end)
            if (
                end - start not in {timedelta(minutes=30), timedelta(minutes=60)}
                or start != datetime.fromisoformat(plan["start_at"])
                or end - timedelta(minutes=5) != datetime.fromisoformat(plan["end_at"])
                or start <= datetime.now(UTC)
            ):
                raise refused()
        elif kind == "undo":
            memory = await insights_memory(
                self, user_id, plan["account_id"], tuple(plan["connection_binding"])
            )
            entries = await memory.read()
            snapshot = next(
                (
                    row
                    for row in entries
                    if row["kind"] == "change"
                    and row["calendar_id"] == plan["calendar_id"]
                    and row["event_id"] == plan["event_id"]
                    and confirmed_change(row, revision, summary)
                ),
                None,
            )
            if (
                snapshot is None
                or datetime.fromisoformat(snapshot["start_at"])
                != datetime.fromisoformat(plan["start_at"])
                or datetime.fromisoformat(snapshot["end_at"])
                != datetime.fromisoformat(plan["end_at"])
            ):
                raise refused()
        else:
            raise refused()
        plan["insights_action"] = kind

    async def _stage_insights_receipt(
        self, user_id: str, action: str, plan: dict[str, Any], proposal_id: str
    ) -> tuple[Any, str, dict[str, Any]] | None:
        from hushh_mcp.services.calendar_insights_memory import event_revision, insights_memory

        flag = plan.get("insights_action")
        prior = plan.get("current_event") or {}
        if action == "reschedule" and (flag == "shorten" or plan.get("insights_agent")):
            start = (prior.get("start") or {}).get("dateTime")
            end = (prior.get("end") or {}).get("dateTime")
            if not start or not end or not plan.get("start_at") or not plan.get("end_at"):
                return None
            if datetime.fromisoformat(start) == datetime.fromisoformat(
                plan["start_at"]
            ) and datetime.fromisoformat(end) == datetime.fromisoformat(plan["end_at"]):
                return None
            fields = {
                "before": event_revision(prior.get("etag")),
                "marker": proposal_id,
                "start_at": start,
                "end_at": end,
                "target_start": plan["start_at"],
                "target_end": plan["end_at"],
                "agent": bool(plan.get("insights_agent")),
                "changed_at": datetime.now(UTC).isoformat(),
            }
            kind = "change"
        else:
            return None
        fields["pending"] = True
        memory = await insights_memory(
            self, user_id, plan["account_id"], tuple(plan["connection_binding"])
        )
        await memory.put(
            kind,
            calendar_id=plan["calendar_id"],
            event_id=plan["event_id"],
            fields=fields,
            operation_id=proposal_id,
        )
        return memory, kind, fields

    @staticmethod
    async def _settle_insights_receipt(
        plan: dict[str, Any],
        response: dict[str, Any],
        proposal_id: str,
        receipt: tuple[Any, str, dict[str, Any]] | None,
    ) -> None:
        from hushh_mcp.services.calendar_insights_memory import event_revision

        if receipt is None:
            return
        memory, kind, fields = receipt
        try:
            await memory.put(
                kind,
                calendar_id=plan["calendar_id"],
                event_id=plan["event_id"],
                fields={**fields, "after": event_revision(response.get("etag")), "pending": False},
                operation_id=proposal_id,
            )
        except Exception:
            # The durable pending record can still be recognized by Google state on a later read.
            logger.warning("calendar_insights_memory settlement_unavailable kind=%s", kind)

    def _stage_reschedule(self, plan: dict[str, Any], event: dict[str, Any]) -> None:
        """Record what the reviewed reschedule changes on the fetched event."""
        start = _mapping(event.get("start"))
        if plan.get("preserve_time"):
            end = _mapping(event.get("end"))
            if start.get("date"):
                plan.update(
                    proposal_options.all_day_window(
                        start.get("date"), end.get("date"), plan["time_zone"]
                    )
                )
            else:
                plan["start_at"], plan["end_at"] = self._read_window(
                    start.get("dateTime") or "", end.get("dateTime") or ""
                )
        plan["all_day"] = bool(start.get("date")) and not start.get("dateTime")
        if plan["all_day"]:
            start_date, end_date = self._all_day_dates(plan)
            plan["start_date"], plan["end_date"] = start_date, end_date
        kept, added, removed = self._attendee_change(plan, event)
        if added and len(kept) + len(added) > 100:
            raise GoogleConnectionError("Too many Calendar attendees", status_code=422)
        plan["attendee_change"] = {
            "added": added,
            "removed": removed,
            "result_count": len(kept) + len(added),
        }

    async def _stage_reminders(self, user_id, plan, event, binding) -> None:
        if "add_reminder_minutes" not in plan:
            return
        current = event.get("reminders")
        if not isinstance(current, dict) or type(current.get("useDefault")) is not bool:
            raise proposal_options.invalid(
                "The current reminders could not be verified. Open the event again."
            )
        if current["useDefault"]:
            source = await self.calendar_metadata(
                user_id=user_id,
                calendar_id=plan["calendar_id"],
                binding=binding,
            )
            current_overrides = source.get("defaultReminders", [])
            plan["reminders_replaces_defaults"] = True
        else:
            current_overrides = current.get("overrides", [])
        plan["reminders"] = proposal_options.merge_reminders(
            current_overrides, plan["add_reminder_minutes"]
        )

    @staticmethod
    def _all_day_dates(plan: dict[str, Any]) -> tuple[str, str]:
        """Every calendar day the requested interval touches, in the owner's zone.

        An all-day event stays all-day: Google's end date is exclusive, so an
        interval ending exactly at midnight does not claim the next day.
        """
        try:
            zone = ZoneInfo(str(plan.get("time_zone") or "UTC"))
        except (ValueError, ZoneInfoNotFoundError):
            zone = ZoneInfo("UTC")
        start = datetime.fromisoformat(plan["start_at"].replace("Z", "+00:00")).astimezone(zone)
        end = datetime.fromisoformat(plan["end_at"].replace("Z", "+00:00")).astimezone(zone)
        last: date = end.date() if end.time() == datetime.min.time() else end.date() + timedelta(1)
        first = start.date()
        return first.isoformat(), max(last, first + timedelta(days=1)).isoformat()

    @staticmethod
    def _attendee_change(
        plan: dict[str, Any], event: dict[str, Any]
    ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
        """Kept attendee records, added emails and removed emails.

        The owner, the organizer and booked rooms are never dropped by an
        attendee list that simply leaves them out. ``add_attendees`` and
        ``remove_attendees`` change only the guests they name, so someone added
        elsewhere since the owner looked stays.
        """
        current = [
            item
            for item in event.get("attendees", [])
            if isinstance(item, dict) and str(item.get("email") or "").strip()
        ]
        if not {"attendees", "add_attendees", "remove_attendees"} & plan.keys():
            return current, [], []
        requested = plan.get("attendees", [item["email"] for item in current])
        dropped = {str(email).strip().lower() for email in plan.get("remove_attendees", [])}
        wanted = list(
            dict.fromkeys(
                address
                for email in [*requested, *plan.get("add_attendees", [])]
                if (address := str(email).strip().lower()) not in dropped
            )
        )
        wanted_set = set(wanted)
        kept = [
            item
            for item in current
            if str(item["email"]).strip().lower() in wanted_set
            or item.get("self")
            or item.get("organizer")
            or item.get("resource")
        ]
        kept_emails = {str(item["email"]).strip().lower() for item in kept}
        added = [email for email in wanted if email not in kept_emails]
        removed = [str(item["email"]) for item in current if item not in kept]
        return kept, added, removed

    def _reschedule_patch(self, plan: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
        """The events.patch body: only the fields this reschedule changes.

        events.update is a full replacement, so a body built only from the
        request erased attendees, description, location, reminders and
        conference data. events.patch leaves every unnamed field untouched
        (https://developers.google.com/workspace/calendar/api/v3/reference/events/patch).
        """
        if plan.get("preserve_time"):
            body: dict[str, Any] = {}
        elif plan.get("all_day"):
            body: dict[str, Any] = {
                "start": {"date": plan["start_date"]},
                "end": {"date": plan["end_date"]},
            }
        else:
            start, end = _mapping(event.get("start")), _mapping(event.get("end"))
            body = {
                "start": {
                    "dateTime": plan["start_at"],
                    "timeZone": start.get("timeZone") or plan["time_zone"],
                },
                "end": {
                    "dateTime": plan["end_at"],
                    "timeZone": end.get("timeZone") or plan["time_zone"],
                },
            }
        for field, source in (
            ("summary", "title"),
            ("description", "description"),
            ("location", "location"),
        ):
            if source in plan and plan[source] != event.get(field):
                body[field] = plan[source]
        kept, added, removed = self._attendee_change(plan, event)
        if added or removed:
            # A patched array replaces the whole array, so every kept attendee
            # is sent back with its response status and options intact.
            body["attendees"] = [
                {key: value for key, value in item.items() if key in _WRITABLE_ATTENDEE_FIELDS}
                for item in kept
            ] + [{"email": email} for email in added]
        if "reminders" in plan:
            body["reminders"] = plan["reminders"]
        if plan.get("add_meet_link") and not _event_meeting(event):
            body["conferenceData"] = {
                "createRequest": {
                    "requestId": str(
                        plan.get("conference_request_id") or f"hushh-meet-{secrets.token_hex(10)}"
                    ),
                    "conferenceSolutionKey": {"type": "hangoutsMeet"},
                }
            }
        return guest_notice.only_changes(body, event)

    @staticmethod
    def _covers_busy_period(event, busy):
        try:

            def instant(value):
                return datetime.fromisoformat(value.replace("Z", "+00:00"))

            return instant(event["start"]["dateTime"]) <= instant(
                busy["start"]["dateTime"]
            ) and instant(event["end"]["dateTime"]) >= instant(busy["end"]["dateTime"])
        except (KeyError, TypeError, ValueError):
            return False

    async def _creation_conflicts(self, *, user_id, plan, binding):
        # Reuse the same included-calendar inventory as Schedule. A free window
        # may have changed while the owner was reviewing the booking in chat.
        from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

        schedule = CalendarScheduleService(calendar=self)
        inventory = await schedule._included_calendars(user_id, binding=binding)
        calendars, _ = schedule._availability_selection(inventory)
        selected_ids = plan.get("availability_calendar_ids")
        if selected_ids is None:
            selected_ids = [item["id"] for item in calendars]
            # Existing short-lived proposal JSON owns the reviewed selection;
            # no new persistent preference or schema is needed.
            plan["availability_calendar_ids"] = selected_ids
        elif (
            not isinstance(selected_ids, list)
            or not selected_ids
            or any(not isinstance(value, str) for value in selected_ids)
            or len(set(selected_ids)) != len(selected_ids)
            or set(selected_ids) != {item["id"] for item in calendars}
        ):
            raise GoogleConnectionError(
                "Calendar selection changed; review the meeting again",
                status_code=409,
                reason_code="calendar_selection_changed",
            )
        lower, upper = proposal_options.conflict_window(plan)
        start = datetime.fromisoformat(lower)
        end = datetime.fromisoformat(upper)
        busy = await schedule._busy_intervals(
            user_id=user_id,
            start=start,
            end=end,
            calendar_ids=selected_ids,
            binding=binding,
        )
        if plan.get("weekly_recurrence"):
            windows = proposal_options.occurrence_windows(plan)
            busy = [
                (max(left, begin), min(right, finish))
                for left, right in busy
                for begin, finish in windows
                if left < finish and right > begin
            ]
        return [
            {
                "id": f"busy:{self._utc_iso(left)}:{self._utc_iso(right)}",
                "title": "Busy time in included calendars",
                "start": {"dateTime": self._utc_iso(left)},
                "end": {"dateTime": self._utc_iso(right)},
            }
            for left, right in busy
        ]

    @staticmethod
    async def _preflight_linked_reply(user_id: str, plan: dict[str, Any]) -> None:
        from hushh_mcp.services.gmail_receipts_service import GmailApiError
        from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

        credential_id, account = plan["mail_attendee_grant"]
        try:
            await PodGmailMailboxActions(user_id).linked_calendar_token(
                credential_id=credential_id, account=account
            )
        except GmailApiError:
            raise GoogleConnectionError(
                "Allow Gmail changes on your private agent before reviewing the meeting and reply.",
                status_code=422,
                reason_code="calendar_linked_gmail_unavailable",
            ) from None

    async def _complete_linked_reply(
        self, *, user_id: str, proposal_id: str, event_id: str, plan: dict[str, Any]
    ) -> dict[str, Any]:
        from hushh_mcp.services.gmail_receipts_service import GmailApiError
        from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

        checkpoint = getattr(self.proposals, "record_calendar_reply", None)
        reference = {"proposal_id": proposal_id, "owner_id": user_id, "event_id": event_id}
        try:
            if not callable(checkpoint) or not await checkpoint(**reference, gmail="dispatching"):
                return {"status": "not_sent"}
        except Exception:
            logger.warning("calendar_linked_reply checkpoint=unavailable")
            return {"status": "not_sent"}
        credential_id, account = plan["mail_attendee_grant"]
        message_id = None
        try:
            result = await PodGmailMailboxActions(user_id).send_linked_calendar_reply(
                credential_id=credential_id, account=account, envelope=plan["linked_gmail_reply"]
            )
            gmail, message_id = "sent", result["message_id"]
        except GmailApiError as exc:
            gmail = "not_sent" if exc.status_code in {401, 403, 409, 422} else "outcome_unknown"
        except Exception:
            gmail = "outcome_unknown"
        try:
            if not await checkpoint(**reference, gmail=gmail, message_id=message_id):
                logger.warning("calendar_linked_reply checkpoint=unavailable")
        except Exception:
            logger.warning("calendar_linked_reply checkpoint=unavailable")
        return {"status": gmail, **({"message_id": message_id} if message_id else {})}

    @staticmethod
    def _check_mail_attendee_grant(user_id: str, plan: dict[str, Any]) -> None:
        expected = plan.get("mail_attendee_grant")
        if expected is None:
            return
        from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
        from hushh_mcp.services.pod_gmail_local import current_calendar_mail_grant

        try:
            if current_calendar_mail_grant(user_id, *expected):
                return
        except (TypeError, GmailMetadataError):
            pass
        raise GoogleConnectionError(
            "Gmail connection changed. Review the guest again.",
            status_code=409,
            reason_code="calendar_attendee_grant_changed",
        )

    @staticmethod
    def _check_attendee_grant(plan: dict[str, Any]) -> None:
        expected = plan.get("attendee_grant_binding")
        if expected is None:
            return
        try:
            from hushh_mcp.pod_connectors.google_people import (
                ContactsUnavailable,
                contacts_grant_binding,
            )

            try:
                if contacts_grant_binding() == tuple(expected):
                    return
            except ContactsUnavailable:
                pass
        except ImportError:
            pass
        raise GoogleConnectionError(
            "Google Contacts connection changed. Review the guest again.",
            status_code=409,
            reason_code="calendar_attendee_grant_changed",
        )

    async def execute(
        self,
        *,
        user_id: str,
        proposal_id: str,
        account_id: str = "default",
        client_review_contract: int | None = None,
        before_create: Callable[[], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        await self._purge_expired_proposals(user_id=user_id)
        proposal = await self.proposals.claim(user_id=user_id, proposal_id=proposal_id)
        if not proposal:
            receipt_lookup = getattr(self.proposals, "executed_receipt", None)
            if callable(receipt_lookup):
                prior = await receipt_lookup(user_id=user_id, proposal_id=proposal_id)
                if isinstance(prior, dict):
                    prior_account = str(prior.get("account_id") or "default")
                    if account_id != prior_account:
                        raise GoogleConnectionError(
                            "Calendar account changed. Review the meeting again.",
                            status_code=409,
                        )
                    prior_clean = dict(prior)
                    prior_undo = prior_clean.get("undo")
                    prior_event = prior_clean.get("event")
                    prior_has_guests = isinstance(prior_event, dict) and (
                        prior_event.get("attendees_omitted") is True
                        or any(
                            isinstance(item, dict) and item.get("self") is not True
                            for item in prior_event.get("attendees") or []
                        )
                        or (
                            prior_clean.get("action") != "cancel"
                            and prior_event.get("is_organizer") is False
                        )
                    )
                    if (
                        prior_clean.get("guests_notified") is True
                        or prior_clean.get("dispatch_state") in {"sent", "unknown", "not_attempted"}
                        or (
                            isinstance(prior_clean.get("affordances"), dict)
                            and prior_clean["affordances"].get("allow_undo") is False
                        )
                        or (isinstance(prior_undo, dict) and prior_undo.get("tells_guests") is True)
                        or prior_has_guests
                    ):
                        prior_clean.pop("undo", None)
                    return {
                        **prior_clean,
                        "status": "confirmed",
                        "alreadyConfirmed": True,
                    }
            raise GoogleConnectionError(
                "Calendar proposal expired, was already used, or needs a new review",
                status_code=409,
            )
        value_epoch = await capture_value_epoch(user_id)
        plan = proposal["plan"]
        gmail_reply = None
        cancelling_with_receipt = False
        cancellation_receipt_id: str | None = None

        insights_receipt = None
        before: dict[str, Any] | None = None
        sent_updates = "none"
        try:
            plan = proposal_options.open_review_plan(
                action=proposal["action"], plan=plan, client_review_contract=client_review_contract
            )
            if (
                not all(key in plan for key in ("account_id", "calendar_id", "connection_binding"))
                or not plan["connection_binding"]
            ):
                raise GoogleConnectionError(
                    "Calendar review is incomplete. Review the meeting again.", status_code=409
                )
            booking.target_fields(plan)
            if plan.get("account_id", "default") != account_id or account_id != getattr(
                self.connections, "account_id", "default"
            ):
                raise GoogleConnectionError(
                    "Calendar account changed. Review the meeting again.", status_code=409
                )
            binding = tuple(plan["connection_binding"]) if plan.get("connection_binding") else None
            if binding is not None:
                await self._check_read_binding(user_id, binding)
            if plan.get("all_day") and plan.get("calendar_time_zone"):
                metadata = await self.calendar_metadata(
                    user_id=user_id,
                    calendar_id=plan["calendar_id"],
                    binding=binding,
                )
                if metadata["timeZone"] != plan["calendar_time_zone"]:
                    raise GoogleConnectionError(
                        "The calendar timezone changed. Review the all-day event again.",
                        status_code=409,
                        reason_code="calendar_selection_changed",
                    )
            action = proposal["action"]
            if plan.get("booking_source") == "board":
                await booking.verify_board_execution(self, user_id=user_id, plan=plan)
            if action == "create" and "included_conflicts" in plan:
                if "availability_calendar_ids" not in plan:
                    raise GoogleConnectionError(
                        "Calendar selection needs a new meeting review",
                        status_code=409,
                        reason_code="calendar_selection_changed",
                    )
                self._reject_new_conflicts(
                    planned=plan["included_conflicts"],
                    current=await self._creation_conflicts(
                        user_id=user_id, plan=plan, binding=binding
                    ),
                )
            if action == "create":
                if calendar_undo.is_undo(plan):
                    calendar_undo.reject_guest_undo(action, plan, current=None)
                if plan.get("opening_selection") or plan.get("shared_opening_selection"):
                    await booking.check_opening(self, user_id=user_id, plan=plan, binding=binding)
                if plan.get("linked_gmail_reply"):
                    await self._preflight_linked_reply(user_id, plan)
                response = await booking.execute_create(
                    self,
                    user_id=user_id,
                    proposal_id=proposal_id,
                    plan=plan,
                    binding=binding,
                    before_write=before_create,
                )
                if plan.get("guests_notified"):
                    sent_updates = "all"
            else:
                await self._check_secondary_event_target(user_id, plan, binding)
                current = await self._request(
                    user_id=user_id,
                    method="GET",
                    path=booking.event_path(plan),
                    access="manage",
                    expected_binding=binding,
                )
                booking.review_event(plan, current, execution=True)
                self._check_secondary_event_copy(plan, current)
                before = current
                if calendar_undo.is_undo(plan):
                    calendar_undo.reject_guest_undo(action, plan, current=current)
                    calendar_undo.require_unchanged(plan, current)
                elif current.get("etag") != proposal.get("expected_event_etag"):
                    raise GoogleConnectionError(
                        "Calendar event changed; review it again before confirming", status_code=409
                    )
                # An undo puts back what the owner already had, so an overlap is not a surprise.
                if (
                    action == "reschedule"
                    and plan.get("booking_source") != "board"
                    and not calendar_undo.is_undo(plan)
                ):
                    self._reject_new_conflicts(
                        planned=plan.get("primary_conflicts", plan.get("conflicts")),
                        current=await booking.plan_conflicts(
                            self,
                            plan=plan,
                            user_id=user_id,
                            expected_binding=binding,
                            exclude_event_id=plan["event_id"],
                            **(
                                {"calendar_id": plan["calendar_id"]}
                                if plan.get("calendar_id", "primary") != "primary"
                                else {}
                            ),
                        ),
                    )
                headers = {"If-Match": str(current.get("etag") or "")}
                try:
                    insights_receipt = await self._stage_insights_receipt(
                        user_id, action, plan, proposal_id
                    )
                except Exception:
                    if plan.get("insights_action") == "shorten":
                        raise
                    logger.warning("calendar_insights_memory prechange_unavailable")
                if action == "reschedule":
                    _kept, added, removed = self._attendee_change(plan, current)
                    reviewed = plan.get("attendee_change") or {}
                    if added != reviewed.get("added", []) or removed != reviewed.get("removed", []):
                        raise GoogleConnectionError(
                            "Calendar event changed; review it again before confirming",
                            status_code=409,
                        )

                    async def check_guest_grant() -> None:
                        self._check_attendee_grant(plan)

                    patch_body = self._reschedule_patch(plan, current)
                    if insights_receipt is not None:
                        from hushh_mcp.services.calendar_insights_memory import CHANGE_PROPERTY

                        properties = _mapping(current.get("extendedProperties"))
                        patch_body["extendedProperties"] = {
                            **properties,
                            "private": {
                                **_mapping(properties.get("private")),
                                CHANGE_PROPERTY: proposal_id,
                            },
                        }
                    # The event read a moment ago may already be what the owner asked for.
                    # Sending it again would email every guest about nothing.
                    response = current
                    if patch_body:
                        sent_updates = guest_notice.send_updates(
                            plan["send_updates"], current, patch_body
                        )
                        patch_params = {"sendUpdates": sent_updates}
                        if "conferenceData" in patch_body:
                            patch_params["conferenceDataVersion"] = "1"
                        response = await self._request(
                            user_id=user_id,
                            method="PATCH",
                            path=booking.event_path(plan),
                            access="manage",
                            expected_binding=binding,
                            params=patch_params,
                            headers=headers,
                            payload=patch_body,
                            **(
                                {"before_write": check_guest_grant}
                                if plan.get("attendee_grant_binding")
                                else {}
                            ),
                        )
                else:
                    chat_cancel = plan.get("insights_agent") or plan.get("offer_undo")

                    async def check_cancel_time() -> None:
                        booking.review_chat_cancellation(plan, current, execution=True)

                    if chat_cancel:
                        await check_cancel_time()
                    if plan.get("cancellation_receipt") and isinstance(
                        self.proposals, SqlCalendarProposalStore
                    ):
                        cancellation_receipt_id = await self.proposals.prepare_cancellation(
                            user_id=user_id, proposal_id=proposal_id, plan=plan
                        )
                    cancelling_with_receipt = bool(
                        plan.get("cancel_reason") or cancellation_receipt_id
                    )
                    sent_updates = guest_notice.send_updates(plan["send_updates"], current)
                    await self._request(
                        user_id=user_id,
                        method="DELETE",
                        path=booking.event_path(plan),
                        access="manage",
                        expected_binding=binding,
                        params={"sendUpdates": sent_updates},
                        headers=headers,
                        **({"before_write": check_cancel_time} if chat_cancel else {}),
                    )
                    response = {"id": plan["event_id"], "status": "cancelled"}
            if (
                not isinstance(response.get("id"), str)
                or not response["id"].strip()
                or (action != "create" and response["id"] != plan["event_id"])
            ):
                raise GoogleConnectionError(
                    "Calendar did not confirm the event. Check Google Calendar before booking again.",
                    status_code=502,
                    reason_code="calendar_mutation_unconfirmed",
                )
            await self._settle_insights_receipt(plan, response, proposal_id, insights_receipt)
            if action == "create" and plan.get("linked_gmail_reply"):
                gmail_reply = await self._complete_linked_reply(
                    user_id=user_id, proposal_id=proposal_id, event_id=response["id"], plan=plan
                )
            if cancellation_receipt_id and isinstance(self.proposals, SqlCalendarProposalStore):
                await self.proposals.settle_cancellation(
                    user_id=user_id, receipt_id=cancellation_receipt_id, executed=True
                )
            dispatched_to_guests = sent_updates == "all"
            affordances, dispatch_state = calendar_undo.settled_execution_affordances(
                action=action,
                plan=plan,
                before=before,
                after=response,
                dispatched_to_guests=dispatched_to_guests,
            )
            undo = (
                await calendar_undo.prepare_undo(
                    self,
                    user_id=user_id,
                    proposal_id=proposal_id,
                    action=action,
                    plan=plan,
                    before=before,
                    after=response,
                    dispatched_to_guests=dispatched_to_guests,
                )
                if affordances.allow_undo
                else None
            )
            if affordances.allow_undo and undo is None:
                affordances, dispatch_state = calendar_undo.settled_execution_affordances(
                    action=action,
                    plan={**plan, "offer_undo": False},
                    before=before,
                    after=response,
                    dispatched_to_guests=dispatched_to_guests,
                )
            execution_result: dict[str, Any] = {
                "status": "confirmed",
                "action": action,
                "account_id": plan["account_id"],
                "calendar_id": plan["calendar_id"],
                "event": self._event_summary(response, provider_only=True),
                "dispatch_state": dispatch_state.value,
                "affordances": affordances.to_dict(),
                **({"guests_notified": True} if dispatched_to_guests else {}),
                **({"gmail_reply": gmail_reply} if gmail_reply is not None else {}),
                **({"undo": undo} if undo is not None else {}),
            }
            finish_chat = getattr(self.proposals, "finish_confirmed_chat_booking", None)
            finish_receipt = getattr(self.proposals, "finish_with_receipt", None)
            if action == "create" and plan.get("chat_conversation_id") and callable(finish_chat):
                if callable(finish_receipt):
                    await finish_receipt(
                        user_id=user_id,
                        proposal_id=proposal_id,
                        receipt=execution_result,
                        calendar_event_id=response["id"],
                    )
                else:
                    await finish_chat(proposal_id=proposal_id, event_id=response["id"])
            elif callable(finish_receipt):
                await finish_receipt(
                    user_id=user_id,
                    proposal_id=proposal_id,
                    receipt=execution_result,
                )
            else:
                await self.proposals.finish(user_id=user_id, proposal_id=proposal_id, executed=True)
        except Exception as exc:
            definite_refusal = isinstance(exc, GoogleConnectionError) and exc.status_code < 500
            if (
                definite_refusal
                and cancellation_receipt_id
                and isinstance(self.proposals, SqlCalendarProposalStore)
            ):
                await self.proposals.settle_cancellation(
                    user_id=user_id, receipt_id=cancellation_receipt_id, executed=False
                )
            if not cancelling_with_receipt or definite_refusal:
                await self.proposals.finish(
                    user_id=user_id, proposal_id=proposal_id, executed=False
                )
            raise

        await record_calendar_effect(
            user_id=user_id, kind="proposal", source_id=proposal_id, generation=value_epoch
        )
        # The executed transition is the Feed projection seam. Remove the
        # short-lived, content-bearing plan as before, but cleanup trouble
        # must not recast a successful Google mutation as a failed one.
        try:
            await self.proposals.forget_executed(user_id=user_id, proposal_id=proposal_id)
        except Exception:
            logger.warning("Calendar proposal cleanup failed after a confirmed action")
        return execution_result

    @staticmethod
    def _reject_board_conflicts(*, planned: object, current: list[dict[str, Any]]) -> None:
        booking.reject_board_conflicts(planned=planned, current=current)

    @staticmethod
    def _reject_new_conflicts(*, planned: object, current: list[dict[str, Any]]) -> None:
        reviewed = planned if isinstance(planned, list) else []
        if GoogleCalendarService._conflict_fingerprints(reviewed) != (
            GoogleCalendarService._conflict_fingerprints(current)
        ):
            raise GoogleConnectionError(
                "Calendar availability changed; review the proposed time again before confirming",
                status_code=409,
            )

    @staticmethod
    def _conflict_fingerprints(conflicts: list[dict[str, Any]]) -> set[tuple[str, str, str, str]]:
        return {
            (
                str(event.get("id") or ""),
                str(event.get("etag") or ""),
                json.dumps(event.get("start") or {}, sort_keys=True),
                json.dumps(event.get("end") or {}, sort_keys=True),
            )
            for event in conflicts
        }

    @staticmethod
    def _event_payload(plan: dict[str, Any]) -> dict[str, Any]:
        return booking.event_payload(plan)


_singleton: GoogleCalendarService | None = None


def calendar_reads_via_door() -> bool:
    """True only in a Hussh-hosted pod; an owner-cloud agent reads and writes Calendar itself."""
    from hushh_mcp.services.pod_google_connections import calendar_reads_via_door as via_door

    return via_door()


def get_google_calendar_service() -> GoogleCalendarService:
    """The hub's service; inside an owner-cloud agent, the one on the agent's own login."""
    global _singleton
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    local = pod_calendar_service()
    if local is not None:
        return local
    if _singleton is None:
        _singleton = GoogleCalendarService()
    return _singleton
