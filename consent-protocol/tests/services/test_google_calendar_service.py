from __future__ import annotations

import asyncio
import base64
import copy
import json
import threading
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace

import httpx
import pytest

from hushh_mcp.services.calendar_read_runtime import read_cache_scope, read_flights
from hushh_mcp.services.google_calendar_booking import booking_event_id
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import (
    CALENDAR_LIST_READ_SCOPE,
    GoogleConnectionError,
    GoogleConnectionService,
)
from hushh_mcp.services.google_oauth_attempt import connection_generation
from tests.google_oauth_test_support import TransactionEngine


@pytest.fixture(autouse=True)
def _openings_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """These cases use fixed 2026 dates, so hold the openings clock before them."""
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_opening_selection.next_minute",
        lambda: datetime(2026, 1, 1, tzinfo=UTC),
    )


class _Db:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict | None]] = []
        self.engine = TransactionEngine(self)

    def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
        self.calls.append((sql, params))
        return SimpleNamespace(data=[])


class _ConnectionStatusDb(_Db):
    def __init__(self) -> None:
        super().__init__()
        self.thread_ids: list[int] = []

    def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
        self.thread_ids.append(threading.get_ident())
        self.calls.append((sql, params))
        if "google_provider_connections" in sql:
            return SimpleNamespace(
                data=[{"provider_email": "owner@example.com", "status": "connected"}]
            )
        return SimpleNamespace(
            data=[
                {
                    "status": "connected",
                    "access_level": "read",
                    "scope_csv": "calendar.events.readonly calendar.freebusy",
                }
            ]
        )


class _Connections:
    def __init__(self) -> None:
        self.binding = (
            "owner",
            "calendar",
            "google-sub",
            "connected-at",
            "connection-rev",
            "grant-rev",
        )
        self.list_scope = False

    async def access_token(self, **_: object) -> str:
        return "access-token"

    async def read_grant_binding(self, **_: object) -> tuple[str, ...]:
        return self.binding

    async def has_service_scope(self, **_: object) -> bool:
        return self.list_scope


class _ReadOnlyConnections(_Connections):
    async def access_token(self, **_: object) -> str:
        raise GoogleConnectionError(
            "Additional Google Calendar permission is required", status_code=403
        )


def _record_calendar_provider(
    monkeypatch: pytest.MonkeyPatch,
    response: httpx.Response,
    *,
    after_request: object = None,
) -> list[dict[str, object]]:
    requests: list[dict[str, object]] = []

    class _Client:
        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *_: object) -> None:
            return None

        @asynccontextmanager
        async def stream(self, method: str, url: str, **kwargs: object):
            yield await self.request(method, url, **kwargs)

        async def request(self, method: str, url: str, **kwargs: object) -> httpx.Response:
            requests.append({"method": method, "url": url, **kwargs})
            if callable(after_request):
                after_request()
            return response

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda **_: _Client(),
    )
    return requests


def _provider_response(status: int, body: dict[str, object]) -> httpx.Response:
    return httpx.Response(
        status, json=body, request=httpx.Request("GET", "https://www.googleapis.com")
    )


def test_calendar_read_discards_result_when_owner_grant_changes_after_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connections = _Connections()
    service = GoogleCalendarService(db=_Db(), connections=connections)

    def revoke() -> None:
        connections.binding = (
            "owner",
            "calendar",
            "new-google-sub",
            "connected-at",
            "new-rev",
            "new-grant",
        )

    _record_calendar_provider(
        monkeypatch,
        _provider_response(200, {"items": [{"id": "private", "summary": "Private event"}]}),
        after_request=revoke,
    )
    with pytest.raises(GoogleConnectionError, match="connection changed") as exc_info:
        asyncio.run(
            service.list_events(
                user_id="user-1",
                start_at="2026-08-11T00:00:00Z",
                end_at="2026-08-12T00:00:00Z",
            )
        )
    assert exc_info.value.status_code == 409


@pytest.mark.parametrize(
    ("reason", "expected_status"),
    [
        ("rateLimitExceeded", 429),
        ("userRateLimitExceeded", 429),
        ("quotaExceeded", 429),
        ("forbidden", 502),
        ("insufficientPermissions", 403),
    ],
)
def test_calendar_provider_403_distinguishes_quota_from_permission(
    monkeypatch: pytest.MonkeyPatch, reason: str, expected_status: int
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(
        monkeypatch,
        _provider_response(403, {"error": {"errors": [{"reason": reason}]}}),
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            service.list_events(
                user_id="user-1",
                start_at="2026-08-11T00:00:00Z",
                end_at="2026-08-12T00:00:00Z",
            )
        )
    assert exc_info.value.status_code == expected_status


def test_calendar_freebusy_rejects_embedded_provider_error_in_http_200(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(
        monkeypatch,
        _provider_response(200, {"calendars": {"primary": {"errors": [{"reason": "notFound"}]}}}),
    )
    with pytest.raises(GoogleConnectionError, match="could not be checked") as exc_info:
        asyncio.run(
            service.freebusy(
                user_id="user-1",
                start_at="2026-08-11T00:00:00Z",
                end_at="2026-08-12T00:00:00Z",
            )
        )
    assert exc_info.value.status_code == 502
    assert exc_info.value.reason_code == "calendar_unreadable"


def test_calendar_list_requires_its_incremental_scope_without_breaking_base_reads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connections = _Connections()
    service = GoogleCalendarService(db=_Db(), connections=connections)
    requests = _record_calendar_provider(
        monkeypatch,
        _provider_response(
            200,
            {
                "items": [
                    {"id": "secondary@example.com", "summary": "Team", "timeZone": "Asia/Kolkata"}
                ],
                "nextPageToken": "next-page",
            },
        ),
    )

    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(service.list_calendars(user_id="user-1"))
    assert exc_info.value.status_code == 403
    assert exc_info.value.reason_code == "calendar_list_permission_required"
    assert requests == []

    connections.list_scope = True
    result = asyncio.run(service.list_calendars(user_id="user-1", max_results=20))
    assert result["calendars"] == [
        {
            "id": "secondary@example.com",
            "name": "Team",
            "primary": False,
            "access_role": None,
            "time_zone": "Asia/Kolkata",
        }
    ]
    assert result["truncated"] is True
    assert result["next_page_token"] == "next-page"
    assert requests[0]["url"].endswith("/users/me/calendarList")
    assert requests[0]["params"] == {"maxResults": 20}
    assert CALENDAR_LIST_READ_SCOPE


def test_calendar_event_detail_encodes_selected_calendar_and_event_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    requests = _record_calendar_provider(
        monkeypatch,
        _provider_response(
            200,
            {
                "id": "event/one",
                "summary": "Planning",
                "description": "Notes",
                "start": {"dateTime": "2026-08-11T10:00:00Z"},
            },
        ),
    )
    result = asyncio.run(
        service.get_event(user_id="user-1", calendar_id="team@example.com", event_id="event/one")
    )
    assert result["calendar_id"] == "team@example.com"
    assert result["event"]["description"] == "Notes"
    assert requests[0]["url"].endswith("/calendars/team%40example.com/events/event%2Fone")


async def _no_conflicts(**_: object) -> list[dict[str, object]]:
    return []


def test_google_oauth_token_envelope_binds_aad(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GMAIL_OAUTH_TOKEN_KEY", base64.urlsafe_b64encode(b"a" * 32).decode())
    service = GoogleConnectionService(db=_Db())

    envelope = service._encrypt("refresh-token", aad="google-connection:user-a")

    assert service._decrypt(envelope, aad="google-connection:user-a") == "refresh-token"
    with pytest.raises(GoogleConnectionError):
        service._decrypt(envelope, aad="google-connection:user-b")


@pytest.mark.parametrize(
    "grant_type,error,status_code",
    [
        ("refresh_token", "invalid_grant", 401),
        # A refresh token minted for another OAuth client (UAT-16): only a reconnect fixes it.
        ("refresh_token", "unauthorized_client", 401),
        # The same error while exchanging a code is our client configuration, not the login.
        ("authorization_code", "unauthorized_client", 502),
        ("refresh_token", "server_error", 502),
    ],
)
def test_token_refresh_refusal_is_a_reconnect_not_an_outage(
    monkeypatch: pytest.MonkeyPatch, grant_type: str, error: str, status_code: int
) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": error})

    transport = httpx.MockTransport(respond)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs)
    )
    service = GoogleConnectionService(db=_Db())

    with pytest.raises(GoogleConnectionError) as raised:
        asyncio.run(service._post_form("https://oauth2.example/token", {"grant_type": grant_type}))

    assert raised.value.status_code == status_code


def test_calendar_manage_scope_keeps_availability_permission() -> None:
    scopes = GoogleConnectionService.scopes("calendar", "manage")

    assert "https://www.googleapis.com/auth/calendar.events" in scopes
    assert "https://www.googleapis.com/auth/calendar.freebusy" in scopes


def test_google_drive_authorization_is_read_only() -> None:
    assert GoogleConnectionService.scopes("drive", "read") == (
        "https://www.googleapis.com/auth/drive",
    )
    with pytest.raises(GoogleConnectionError, match="Unsupported Google service permission"):
        GoogleConnectionService.scopes("drive", "manage")


def test_calendar_callback_derives_from_frontend_origin_without_reusing_gmail_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("GOOGLE_OAUTH_REDIRECT_URI", raising=False)
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://uat.one.hushh.ai/")
    monkeypatch.setenv(
        "GMAIL_OAUTH_REDIRECT_URI", "https://uat.one.hushh.ai/profile/gmail/oauth/return"
    )

    assert GoogleConnectionService(db=_Db())._configured_redirect() == (
        "https://uat.one.hushh.ai/one/profile/google/oauth/return"
    )


def test_google_connection_status_keeps_database_work_off_the_event_loop() -> None:
    db = _ConnectionStatusDb()
    service = GoogleConnectionService(db=db)
    event_loop_thread = threading.get_ident()

    status = asyncio.run(service.status(user_id="user-1", service="calendar"))

    assert status["connected"] is True
    assert db.thread_ids
    assert all(thread_id != event_loop_thread for thread_id in db.thread_ids)


def test_calendar_status_requires_an_active_provider_connection() -> None:
    class _InactiveProviderDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "google_provider_connections" in sql:
                return SimpleNamespace(
                    data=[{"provider_email": "owner@example.com", "status": "disconnected"}]
                )
            return SimpleNamespace(
                data=[
                    {
                        "status": "connected",
                        "access_level": "read",
                        "scope_csv": "https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.freebusy",
                    }
                ]
            )

    status = asyncio.run(
        GoogleConnectionService(db=_InactiveProviderDb()).status(
            user_id="user-1", service="calendar"
        )
    )

    assert status["connected"] is False
    assert status["google_email"] is None
    assert status["status"] == "disconnected"
    assert status["access_level"] is None
    assert status["scope_csv"] == ""


@pytest.mark.parametrize("service", ["calendar", "gmail"])
def test_status_for_missing_additional_account_is_disconnected(service: str) -> None:
    db = _Db()
    status = asyncio.run(
        GoogleConnectionService(db=db).status(
            user_id="user-1", service=service, account_id="stale-account"
        )
    )

    assert status["connected"] is False
    assert status["status"] == "disconnected"
    assert status["google_email"] is None
    assert db.calls[0][1] == {"user_id": "user-1", "account_id": "stale-account"}


async def test_read_inventory_lists_owner_accounts_without_profile_enrichment(monkeypatch) -> None:
    from unittest.mock import AsyncMock

    class _AccountDb(_ConnectionStatusDb):
        def execute_raw(self, sql: str, params: dict | None = None):
            if "google_calendar_additional_accounts" in sql:
                return SimpleNamespace(data=[])
            return super().execute_raw(sql, params)

    service = GoogleConnectionService(db=_AccountDb())
    photo = AsyncMock()
    monkeypatch.setattr(service, "_calendar_picture", photo)

    status = await service.calendar_accounts_status(user_id="user-1", include_pictures=False)

    assert status["accounts"][0]["account_id"] == "default"
    assert status["accounts"][0]["connected"] is True
    photo.assert_not_awaited()


@pytest.mark.parametrize("account_id", ["default", "additional"])
async def test_named_calendar_read_cannot_use_reconnected_account(account_id: str) -> None:
    class _ReconnectedDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):
            return SimpleNamespace(data=[{"provider_email": "replacement@example.test"}])

    account = GoogleConnectionService(db=_ReconnectedDb()).for_calendar_account(
        account_id, expected_email="original@example.test"
    )

    with pytest.raises(GoogleConnectionError) as exc:
        await account.read_grant_binding(user_id="user-1", service="calendar")

    assert exc.value.reason_code == "calendar_connection_changed"


def test_calendar_access_token_rejects_partial_granted_scopes(shared_hub_owner) -> None:
    class _PartialScopeDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "google_provider_connections" in sql:
                return SimpleNamespace(
                    data=[
                        {
                            "status": "connected",
                            "access_token_expires_at": "2999-01-01T00:00:00+00:00",
                            "access_token_ciphertext": "not-used",
                            "access_token_iv": "not-used",
                            "service_status": "connected",
                            "service_access_level": "manage",
                            "service_scope_csv": "https://www.googleapis.com/auth/calendar.events",
                        }
                    ]
                )
            return SimpleNamespace(
                data=[
                    {
                        "status": "connected",
                        "access_level": "manage",
                        "scope_csv": "https://www.googleapis.com/auth/calendar.events",
                    }
                ]
            )

    with pytest.raises(GoogleConnectionError, match="Additional Google Calendar permission"):
        asyncio.run(
            GoogleConnectionService(db=_PartialScopeDb()).access_token(
                user_id="user-1", service="calendar", access_level="manage"
            )
        )


@pytest.mark.parametrize(
    "expiry,force_refresh",
    [
        ("2000-01-01T00:00:00+00:00", False),
        ("2999-01-01T00:00:00+00:00", True),
    ],
)
def test_calendar_refresh_does_not_restore_a_token_after_disconnect(
    monkeypatch: pytest.MonkeyPatch,
    shared_hub_owner,
    expiry: str,
    force_refresh: bool,
) -> None:
    class _RefreshRaceDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "google_provider_connections" in sql and sql.lstrip().startswith("SELECT"):
                return SimpleNamespace(
                    data=[
                        {
                            "status": "connected",
                            "refresh_token_ciphertext": "old-refresh-envelope",
                            "refresh_token_iv": "not-used",
                            "access_token_expires_at": expiry,
                            "service_status": "connected",
                            "service_access_level": "read",
                            "service_scope_csv": "https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.freebusy",
                        }
                    ]
                )
            if "google_service_grants" in sql and sql.lstrip().startswith("SELECT"):
                return SimpleNamespace(
                    data=[
                        {
                            "status": "connected",
                            "access_level": "read",
                            "scope_csv": "https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.freebusy",
                        }
                    ]
                )
            if "RETURNING user_id" in sql:
                # The disconnect won the race before this refresh write.
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[])

    db = _RefreshRaceDb()
    service = GoogleConnectionService(db=db)
    monkeypatch.setattr(service, "_decrypt", lambda *_args, **_kwargs: "refresh-token")
    monkeypatch.setattr(
        service,
        "_post_form",
        lambda *_args, **_kwargs: asyncio.sleep(
            0,
            result={"access_token": "fresh-access-token", "expires_in": 3600},
        ),
    )
    monkeypatch.setattr(
        service,
        "_encrypt",
        lambda *_args, **_kwargs: {"ciphertext": "new", "iv": "new", "tag": "aad-gcm-v1"},
    )

    with pytest.raises(GoogleConnectionError, match="no longer active") as exc_info:
        asyncio.run(
            service.access_token(
                user_id="user-1",
                service="calendar",
                access_level="read",
                force_refresh=force_refresh,
            )
        )

    assert exc_info.value.status_code == 409
    token_write = next(sql for sql, _ in db.calls if "access_token_ciphertext" in sql)
    assert "status = 'connected'" in token_write
    assert "refresh_token_ciphertext = :expected_refresh_ciphertext" in token_write
    assert "provider_subject IS NOT DISTINCT FROM :expected_subject" in token_write
    assert "scope_csv = :expected_scope_csv" in token_write


def test_calendar_disconnect_invalidates_pending_oauth_attempts() -> None:
    class _DisconnectDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "SELECT 1 FROM google_service_grants" in sql:
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[])

    db = _DisconnectDb()
    result = asyncio.run(
        GoogleConnectionService(db=db).disconnect_service(user_id="user-1", service="calendar")
    )

    assert result["connected"] is False
    assert any("UPDATE google_oauth_attempts" in sql for sql, _ in db.calls)


def test_calendar_stale_callback_cannot_reenable_a_disconnected_service_grant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _StaleCallbackDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "SELECT * FROM google_provider_connections" in sql:
                return SimpleNamespace(
                    data=[{"status": "connected", "provider_subject": "subject-1"}]
                )
            if "INSERT INTO google_provider_connections" in sql:
                return SimpleNamespace(data=[{"user_id": "user-1"}])
            if "INSERT INTO google_service_grants" in sql:
                # A disconnect after OAuth started wins over the old callback.
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[])

    db = _StaleCallbackDb()
    service = GoogleConnectionService(db=db)
    monkeypatch.setattr(
        service,
        "_userinfo",
        lambda *_args, **_kwargs: asyncio.sleep(
            0,
            result={"sub": "subject-1", "email": "owner@example.com"},
        ),
    )
    monkeypatch.setattr(
        service,
        "_encrypt",
        lambda *_args, **_kwargs: {"ciphertext": "new", "iv": "new", "tag": "aad-gcm-v1"},
    )

    with pytest.raises(GoogleConnectionError, match="authorization was cancelled") as exc_info:
        asyncio.run(
            service._store_authorized_connection(
                user_id="user-1",
                token={
                    "access_token": "access",
                    "refresh_token": "refresh",
                    "expires_in": 3600,
                    "scope": " ".join(GoogleConnectionService.scopes("calendar", "read")),
                },
                service="calendar",
                requested_scopes=GoogleConnectionService.scopes("calendar", "read"),
                oauth_started_at=datetime(2026, 1, 1, tzinfo=UTC),
                attempt_id="synthetic-attempt",
                expected_generation=connection_generation(
                    {"status": "connected", "provider_subject": "subject-1"}
                ),
            )
        )

    assert exc_info.value.status_code == 409
    grant_write = next(sql for sql, _ in db.calls if "INSERT INTO google_service_grants" in sql)
    assert "disconnected_at <= :oauth_started_at" in grant_write


def test_calendar_proposal_requires_timezone_and_confirmation_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = _Db()
    service = GoogleCalendarService(db=db, connections=_Connections())
    monkeypatch.setattr(service, "_find_conflicts", _no_conflicts)

    result = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Planning session",
                "start_at": "2026-08-11T10:00:00+05:30",
                "end_at": "2026-08-11T10:30:00+05:30",
                "time_zone": "Asia/Kolkata",
                "attendees": ["person@example.com"],
            },
        )
    )

    assert result["confirmation_required"] is True
    assert result["proposal_id"].startswith("gcal_")
    request_id = result["plan"]["conference_request_id"]
    assert request_id.startswith("meet_")
    proposal_write = next(
        params for sql, params in db.calls if "INSERT INTO google_calendar_action_proposals" in sql
    )
    assert proposal_write is not None
    assert json.loads(str(proposal_write["payload_json"]))["conference_request_id"] == request_id


def test_calendar_proposal_requires_management_access_before_persisting() -> None:
    db = _Db()
    service = GoogleCalendarService(db=db, connections=_ReadOnlyConnections())

    with pytest.raises(GoogleConnectionError, match="Additional Google Calendar permission"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload={
                    "title": "Planning session",
                    "start_at": "2026-08-11T10:00:00+05:30",
                    "end_at": "2026-08-11T10:30:00+05:30",
                },
            )
        )

    assert not any("INSERT INTO google_calendar_action_proposals" in sql for sql, _ in db.calls)


def test_calendar_proposal_rejects_naive_time() -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())

    with pytest.raises(GoogleConnectionError, match="time zone"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload={
                    "title": "Planning session",
                    "start_at": "2026-08-11T10:00:00",
                    "end_at": "2026-08-11T10:30:00",
                },
            )
        )


def test_calendar_proposal_includes_live_conflicts(monkeypatch: pytest.MonkeyPatch) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    conflicts = [
        {
            "id": "event-1",
            "etag": "etag-1",
            "title": "Design review",
            "start": {"dateTime": "2026-08-11T10:00:00+05:30"},
            "end": {"dateTime": "2026-08-11T10:30:00+05:30"},
        }
    ]

    async def find_conflicts(**_: object) -> list[dict[str, object]]:
        return conflicts

    monkeypatch.setattr(service, "_find_conflicts", find_conflicts)
    result = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Client call",
                "start_at": "2026-08-11T10:00:00+05:30",
                "end_at": "2026-08-11T10:30:00+05:30",
            },
        )
    )

    assert result["plan"]["conflicts"] == conflicts


def test_find_openings_merges_overlapping_busy_intervals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())

    async def freebusy(**_: object) -> dict[str, object]:
        return {
            "time_min": "2026-08-11T04:30:00Z",
            "time_max": "2026-08-11T09:30:00Z",
            "time_zone": "Asia/Kolkata",
            "calendars": {
                "primary": {
                    "busy": [
                        {"start": "2026-08-11T05:30:00Z", "end": "2026-08-11T06:00:00Z"},
                        {"start": "2026-08-11T05:45:00Z", "end": "2026-08-11T06:30:00Z"},
                    ]
                }
            },
        }

    monkeypatch.setattr(service, "freebusy", freebusy)
    result = asyncio.run(
        service.find_openings(
            user_id="user-1",
            start_at="2026-08-11T10:00:00+05:30",
            end_at="2026-08-11T15:00:00+05:30",
            duration_minutes=30,
            limit=3,
        )
    )

    assert result["openings"] == [
        {
            "start_at": "2026-08-11T04:30:00Z",
            "end_at": "2026-08-11T05:00:00Z",
            "available_until": "2026-08-11T05:30:00Z",
        },
        {
            "start_at": "2026-08-11T05:00:00Z",
            "end_at": "2026-08-11T05:30:00Z",
            "available_until": "2026-08-11T05:30:00Z",
        },
        {
            "start_at": "2026-08-11T06:30:00Z",
            "end_at": "2026-08-11T07:00:00Z",
            "available_until": "2026-08-11T09:30:00Z",
        },
    ]

    assert result["available_slot_count"] == 8
    assert result["suggestion_limit"] == 3 and result["suggestions_limited"] is True


def test_calendar_execute_rejects_conflicts_that_changed_after_review(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    plan = {
        "account_id": "default",
        "calendar_id": "primary",
        "connection_binding": list(_Connections().binding),
        "title": "Client call",
        "start_at": "2026-08-11T04:30:00Z",
        "end_at": "2026-08-11T05:00:00Z",
        "time_zone": "Asia/Kolkata",
        "attendees": [],
        "description": "",
        "location": "",
        "send_updates": True,
        "conflicts": [],
    }

    class _ClaimDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "RETURNING action" in sql:
                return SimpleNamespace(
                    data=[{"action": "create", "payload_json": plan, "expected_event_etag": None}]
                )
            return SimpleNamespace(data=[])

    service = GoogleCalendarService(db=_ClaimDb(), connections=_Connections())

    async def changed_conflicts(**_: object) -> list[dict[str, object]]:
        return [
            {
                "id": "event-1",
                "etag": "etag-1",
                "title": "Design review",
                "start": {"dateTime": "2026-08-11T04:30:00Z"},
                "end": {"dateTime": "2026-08-11T05:00:00Z"},
            }
        ]

    monkeypatch.setattr(service, "_find_conflicts", changed_conflicts)
    with pytest.raises(GoogleConnectionError, match="availability changed"):
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "calendars",
    [None, {}, {"primary": {"errors": [{"reason": "notFound"}]}}, {"primary": {"busy": [{}]}}],
)
async def test_find_openings_never_treats_failed_availability_as_free(monkeypatch, calendars):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.google_calendar_service import GoogleCalendarService
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    service = GoogleCalendarService()
    monkeypatch.setattr(service, "_request", AsyncMock(return_value={"calendars": calendars}))
    with pytest.raises(GoogleConnectionError):
        await service.find_openings(
            user_id="synthetic-owner",
            start_at="2026-10-01T09:00:00Z",
            end_at="2026-10-01T12:00:00Z",
            duration_minutes=30,
        )


def test_calendar_create_requests_google_meet_and_emails_the_invite(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    plan = {
        "account_id": "default",
        "calendar_id": "primary",
        "connection_binding": list(_Connections().binding),
        "title": "Client call",
        "start_at": "2026-08-11T04:30:00Z",
        "end_at": "2026-08-11T05:00:00Z",
        "time_zone": "Asia/Kolkata",
        "attendees": ["person@example.com"],
        "description": "",
        "location": "",
        "send_updates": True,
        "conflicts": [],
        "conference_request_id": "meet_persisted_request",
    }

    class _ClaimDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "RETURNING action" in sql:
                return SimpleNamespace(
                    data=[{"action": "create", "payload_json": plan, "expected_event_etag": None}]
                )
            return SimpleNamespace(data=[])

    service = GoogleCalendarService(db=_ClaimDb(), connections=_Connections())
    requests: list[dict[str, object]] = []

    async def created(**kwargs: object) -> dict[str, object]:
        requests.append(kwargs)
        return {
            **requests[0]["payload"],
            "status": "confirmed",
            "conferenceData": {
                "conferenceSolution": {"key": {"type": "hangoutsMeet"}},
                "entryPoints": [
                    {
                        "entryPointType": "video",
                        "uri": "https://meet.google.com/abc-defg-hij",
                    }
                ],
                "createRequest": {"status": {"statusCode": "success"}},
            },
        }

    monkeypatch.setattr(service, "_find_conflicts", _no_conflicts)
    monkeypatch.setattr(service, "_request", created)
    result = asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))

    assert requests == [
        {
            "user_id": "user-1",
            "method": "POST",
            "path": "/calendars/primary/events",
            "access": "manage",
            "expected_binding": _Connections().binding,
            "params": {"sendUpdates": "all", "conferenceDataVersion": 1},
            "payload": {
                "id": booking_event_id("user-1", plan),
                "summary": "Client call",
                "description": None,
                "location": None,
                "start": {"dateTime": "2026-08-11T04:30:00Z", "timeZone": "Asia/Kolkata"},
                "end": {"dateTime": "2026-08-11T05:00:00Z", "timeZone": "Asia/Kolkata"},
                "attendees": [{"email": "person@example.com"}],
                "conferenceData": {
                    "createRequest": {
                        "requestId": "meet_persisted_request",
                        "conferenceSolutionKey": {"type": "hangoutsMeet"},
                    }
                },
            },
        },
        {
            "user_id": "user-1",
            "method": "GET",
            "path": f"/calendars/primary/events/{booking_event_id('user-1', plan)}",
            "access": "manage",
            "expected_binding": _Connections().binding,
        },
    ]
    assert result["event"]["conference_url"] == "https://meet.google.com/abc-defg-hij"
    assert result["event"]["conference_status"] == "success"


def test_calendar_create_legacy_proposal_generates_a_meet_request_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    plan = {
        "account_id": "default",
        "calendar_id": "primary",
        "connection_binding": list(_Connections().binding),
        "title": "Client call",
        "start_at": "2026-08-11T04:30:00Z",
        "end_at": "2026-08-11T05:00:00Z",
        "time_zone": "Asia/Kolkata",
        "attendees": [],
        "description": "",
        "location": "",
        "send_updates": True,
        "conflicts": [],
    }

    class _ClaimDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "RETURNING action" in sql:
                return SimpleNamespace(
                    data=[{"action": "create", "payload_json": plan, "expected_event_etag": None}]
                )
            return SimpleNamespace(data=[])

    service = GoogleCalendarService(db=_ClaimDb(), connections=_Connections())
    requests: list[dict[str, object]] = []

    async def created(**kwargs: object) -> dict[str, object]:
        requests.append(kwargs)
        return {**requests[0]["payload"], "status": "confirmed"}

    monkeypatch.setattr(service, "_find_conflicts", _no_conflicts)
    monkeypatch.setattr(service, "_request", created)
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_legacy"))

    request_id = requests[0]["payload"]["conferenceData"]["createRequest"]["requestId"]
    assert request_id == "meet_legacy_legacy"


@pytest.mark.parametrize("cleanup_fails", [False, True])
def test_calendar_execute_records_confirmed_outcome_for_feed(
    monkeypatch: pytest.MonkeyPatch,
    cleanup_fails: bool,
) -> None:
    class _ClaimDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if (
                cleanup_fails
                and "DELETE FROM google_calendar_action_proposals" in sql
                and "status = 'executed'" in sql
            ):
                raise RuntimeError("cleanup unavailable")
            if "RETURNING action" in sql:
                return SimpleNamespace(
                    data=[
                        {
                            "action": "create",
                            "payload_json": {
                                "account_id": "default",
                                "calendar_id": "primary",
                                "connection_binding": list(_Connections().binding),
                                "title": "Private event title",
                                "start_at": "2026-10-01T10:00:00Z",
                                "end_at": "2026-10-01T11:00:00Z",
                                "time_zone": "UTC",
                                "attendees": [],
                                "description": "",
                                "location": "",
                                "send_updates": False,
                                "conflicts": [],
                                "conference_request_id": "meet_feed_event",
                            },
                            "expected_event_etag": None,
                        }
                    ]
                )
            return SimpleNamespace(data=[])

    db = _ClaimDb()
    service = GoogleCalendarService(db=db, connections=_Connections())

    event = {}

    async def created(**kwargs: object) -> dict[str, object]:
        if kwargs["method"] == "POST":
            event.update(kwargs["payload"])
        return {**event, "status": "confirmed"}

    monkeypatch.setattr(service, "_find_conflicts", _no_conflicts)
    monkeypatch.setattr(service, "_request", created)
    result = asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))

    assert result["action"] == "create"
    completed = next(
        index
        for index, (sql, params) in enumerate(db.calls)
        if "SET status = 'executed', executed_at = NOW()" in sql
        and params == {"proposal_id": "gcal_example", "user_id": "user-1"}
    )
    cleaned = next(
        index
        for index, (sql, _) in enumerate(db.calls)
        if "DELETE FROM google_calendar_action_proposals" in sql and "status = 'executed'" in sql
    )
    assert completed < cleaned
    assert not any("SET status = 'failed'" in sql for sql, _ in db.calls)


# --- reschedule: events.patch with only what changed ------------------------

_OWNER = {
    "email": "owner@example.com",
    "self": True,
    "organizer": True,
    "responseStatus": "accepted",
}
_ROOM = {
    "email": "room-4@resource.calendar.google.com",
    "resource": True,
    "responseStatus": "accepted",
}
_GUESTS = [
    {"email": "a@example.com", "responseStatus": "accepted", "optional": True},
    {"email": "b@example.com", "responseStatus": "tentative"},
    {"email": "c@example.com", "responseStatus": "needsAction"},
]


def _event(**changes: object) -> dict[str, object]:
    return {
        "id": "evt-1",
        "etag": '"etag-1"',
        "summary": "Standup",
        "description": "Agenda: https://example.com/agenda",
        "location": "Room 4",
        "start": {"dateTime": "2026-10-01T16:00:00Z", "timeZone": "America/Los_Angeles"},
        "end": {"dateTime": "2026-10-01T16:30:00Z", "timeZone": "America/Los_Angeles"},
        "attendees": [_OWNER, *_GUESTS, _ROOM],
        "reminders": {"useDefault": False, "overrides": [{"method": "popup", "minutes": 10}]},
        "conferenceData": {"conferenceId": "abc-defg-hij"},
        **changes,
    }


def _reschedule_harness(event: dict[str, object]):
    """The real propose -> execute path over a recorded Calendar API."""
    stored: dict[str, object] = {}

    class _ProposalDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if "INSERT INTO google_calendar_action_proposals" in sql and params:
                stored.update(
                    action=params["action"],
                    payload_json=params["payload_json"],
                    expected_event_etag=params["etag"],
                )
            if "RETURNING action" in sql:
                return SimpleNamespace(data=[dict(stored)])
            return SimpleNamespace(data=[])

    service = GoogleCalendarService(db=_ProposalDb(), connections=_Connections())
    requests: list[dict[str, object]] = []

    async def request(**kwargs: object) -> dict[str, object]:
        if kwargs.get("before_write"):
            await kwargs["before_write"]()
        requests.append(kwargs)
        if kwargs.get("params", {}).get("fields") == "timeZone,defaultReminders":
            return {
                "timeZone": "America/Los_Angeles",
                "defaultReminders": [{"method": "email", "minutes": 60}],
            }
        if kwargs["method"] == "POST":
            return {"id": kwargs["payload"]["id"]}
        if kwargs["method"] == "GET" and len(requests) > 1 and requests[-2]["method"] == "POST":
            return {**requests[-2]["payload"], "status": "confirmed"}
        return copy.deepcopy(event) if kwargs["method"] in {"GET", "PATCH"} else {}

    service._request = request  # type: ignore[method-assign]
    service._find_conflicts = _no_conflicts  # type: ignore[method-assign]
    return service, requests, stored


def _reschedule(service: GoogleCalendarService, **payload: object) -> dict[str, object]:
    return asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "start_at": "2026-10-02T09:00:00-07:00",
                "end_at": "2026-10-02T09:30:00-07:00",
                "time_zone": "America/Los_Angeles",
                **payload,
            },
        )
    )


def test_reschedule_patches_only_the_time_and_keeps_every_other_field() -> None:
    # Regression: events.update (PUT) is a full replacement, and its body was
    # built only from the model's arguments, so moving a meeting erased its
    # attendees, description, location, reminders and conference link.
    # Negative control: the previous code sent method PUT with a body that
    # carried "attendees": [] and "description": None; this test fails on it.
    service, requests, _ = _reschedule_harness(_event())
    _reschedule(service, title="Standup")
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))

    writes = [call for call in requests if call["method"] != "GET"]
    assert [call["method"] for call in writes] == ["PATCH"]
    assert writes[0]["headers"] == {"If-Match": '"etag-1"'}
    assert writes[0]["payload"] == {
        "start": {"dateTime": "2026-10-02T16:00:00Z", "timeZone": "America/Los_Angeles"},
        "end": {"dateTime": "2026-10-02T16:30:00Z", "timeZone": "America/Los_Angeles"},
    }


def test_rescheduling_an_all_day_event_keeps_it_all_day() -> None:
    service, requests, _ = _reschedule_harness(
        _event(start={"date": "2026-10-01"}, end={"date": "2026-10-02"})
    )
    result = _reschedule(
        service,
        start_at="2026-10-05T00:00:00-07:00",
        end_at="2026-10-06T00:00:00-07:00",
    )
    assert result["plan"]["all_day"] is True
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    patch = next(call for call in requests if call["method"] == "PATCH")
    assert patch["payload"] == {"start": {"date": "2026-10-05"}, "end": {"date": "2026-10-06"}}


@pytest.mark.parametrize(
    "change",
    [{"recurrence": ["RRULE:FREQ=WEEKLY"]}, {"attendeesOmitted": True}, {"etag": None}],
)
def test_reschedule_refuses_unreviewable_event_without_creating_a_proposal(change):
    service, requests, stored = _reschedule_harness(_event(**change))
    with pytest.raises(GoogleConnectionError):
        _reschedule(service)
    assert stored == {}
    assert [request["method"] for request in requests] == ["GET"]


def test_reschedule_clears_explicit_fields_on_one_occurrence():
    service, requests, _ = _reschedule_harness(
        _event(recurringEventId="series-1", originalStartTime={"dateTime": "2026-10-01T16:00:00Z"})
    )
    _reschedule(service, location="", description="", attendees=[])
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    [patch] = [request for request in requests if request["method"] == "PATCH"]
    assert patch["payload"]["description"] == patch["payload"]["location"] == ""
    assert {item["email"] for item in patch["payload"]["attendees"]} == {
        _OWNER["email"],
        _ROOM["email"],
    }


def test_a_new_guest_list_is_reviewed_as_exact_adds_and_removes() -> None:
    service, requests, _ = _reschedule_harness(_event())
    result = _reschedule(service, attendees=["new@example.com"])
    # The owner, the organizer and the booked room are never dropped by a
    # list that leaves them out; everyone else not named is a removal.
    assert result["plan"]["attendee_change"] == {
        "added": ["new@example.com"],
        "removed": ["a@example.com", "b@example.com", "c@example.com"],
        "result_count": 3,
    }
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    patch = next(call for call in requests if call["method"] == "PATCH")
    assert patch["payload"]["attendees"] == [
        {"email": "owner@example.com", "responseStatus": "accepted"},
        {
            "email": "room-4@resource.calendar.google.com",
            "resource": True,
            "responseStatus": "accepted",
        },
        {"email": "new@example.com"},
    ]


def test_a_guest_edit_names_only_what_changes_so_a_newer_guest_stays() -> None:
    # The owner saw a@ when they opened the meeting; b@ and c@ were added in Google since.
    service, requests, _ = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "time_zone": "Asia/Kolkata",
                "add_attendees": ["new@example.com"],
                "remove_attendees": ["A@example.com"],
            },
        )
    )
    assert review["plan"]["preserve_time"] is True
    assert review["plan"]["attendee_change"]["added"] == ["new@example.com"]
    assert review["plan"]["attendee_change"]["removed"] == ["a@example.com"]
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    patch = next(call for call in requests if call["method"] == "PATCH")
    emails = {guest["email"] for guest in patch["payload"]["attendees"]}
    assert {"b@example.com", "c@example.com", "new@example.com"} <= emails
    assert "a@example.com" not in emails


def test_an_attendee_change_that_differs_from_the_review_is_refused() -> None:
    service, requests, stored = _reschedule_harness(_event())
    _reschedule(service, attendees=["a@example.com"])
    plan = json.loads(str(stored["payload_json"]))
    plan["attendee_change"]["removed"] = []
    stored["payload_json"] = json.dumps(plan)
    with pytest.raises(GoogleConnectionError, match="review it again"):
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert all(call["method"] == "GET" for call in requests)


def test_event_listing_is_bounded_searchable_and_honest_about_truncation() -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    seen: list[dict[str, object]] = []

    async def request(**kwargs: object) -> dict[str, object]:
        seen.append(kwargs)
        return {
            "items": [
                _event(
                    creator={"email": "author@example.com", "self": False},
                    recurrence=["RRULE:FREQ=WEEKLY;COUNT=3"],
                )
            ],
            "nextPageToken": "more",
            "timeZone": "UTC",
        }

    service._request = request  # type: ignore[method-assign]
    result = asyncio.run(
        service.list_events(
            user_id="user-1",
            start_at="2026-10-01T00:00:00Z",
            end_at="2026-11-01T00:00:00Z",
            max_results=10_000,
            query="  quarterly   review ",
        )
    )
    params = seen[0]["params"]
    assert isinstance(params, dict)
    assert params["maxResults"] == 250
    assert params["q"] == "quarterly review"
    assert result["truncated"] is True
    assert result["has_more"] is True
    assert "more exist" in str(result["more_events_exist"])
    assert result["events"][0]["creator"] == {"email": "author@example.com", "self": False}
    assert result["events"][0]["reminders"] == _event()["reminders"]
    assert result["events"][0]["recurrence"] == ["RRULE:FREQ=WEEKLY;COUNT=3"]


@pytest.mark.parametrize("weekly", [False, True])
def test_all_day_create_reviews_civil_dates_and_posts_date_only_across_dst(weekly) -> None:
    from hushh_mcp.services.calendar_proposal_options import occurrence_windows

    service, requests, _ = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Day off",
                "start_date": "2026-11-01",
                "end_date": "2026-11-02",
                "time_zone": "Asia/Kolkata",
                "reminder_minutes": [30],
                **({"repeat_weekly": True, "repeat_count": 3} if weekly else {}),
            },
        )
    )
    assert all(call["method"] == "GET" for call in requests)
    assert datetime.fromisoformat(review["plan"]["start_at"]) == datetime(
        2026, 11, 1, 7, tzinfo=UTC
    )
    assert datetime.fromisoformat(review["plan"]["end_at"]) == datetime(2026, 11, 2, 8, tzinfo=UTC)
    assert review["plan"]["calendar_time_zone"] == "America/Los_Angeles"
    windows = occurrence_windows(review["plan"])
    assert [(right - left).total_seconds() / 3600 for left, right in windows] == (
        [25, 24, 24] if weekly else [25]
    )
    if weekly:
        assert review["plan"]["recurrence_last_date"] == "2026-11-15"
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    post = next(call for call in requests if call["method"] == "POST")
    assert post["payload"]["start"] == {"date": "2026-11-01"}
    assert post["payload"]["end"] == {"date": "2026-11-02"}
    assert post["payload"]["reminders"] == {
        "useDefault": False,
        "overrides": [{"method": "popup", "minutes": 30}],
    }


def test_weekly_review_checks_later_occurrences_and_blocks_new_conflicts() -> None:
    service, requests, _ = _reschedule_harness(_event())
    second = _event(
        id="busy-second",
        start={"dateTime": "2026-03-08T16:00:00Z"},
        end={"dateTime": "2026-03-08T16:30:00Z"},
    )
    unrelated = _event(
        id="between",
        start={"dateTime": "2026-03-05T16:00:00Z"},
        end={"dateTime": "2026-03-05T16:30:00Z"},
    )
    scans = []

    async def conflicts(**kwargs):
        scans.append(kwargs)
        return (
            [second, unrelated]
            if len(scans) == 1
            else [
                second,
                _event(
                    id="new-third",
                    start={"dateTime": "2026-03-15T16:00:00Z"},
                    end={"dateTime": "2026-03-15T16:30:00Z"},
                ),
            ]
        )

    service._find_conflicts = conflicts
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Weekly planning",
                "start_at": "2026-03-01T09:00:00-08:00",
                "end_at": "2026-03-01T09:30:00-08:00",
                "time_zone": "America/Los_Angeles",
                "repeat_weekly": True,
                "repeat_count": 3,
            },
        )
    )
    assert [event["id"] for event in review["plan"]["conflicts"]] == ["busy-second"]
    assert scans[0]["start_at"] == "2026-03-01T17:00:00+00:00"
    assert scans[0]["end_at"] == "2026-03-15T16:30:00+00:00"
    assert review["plan"]["recurrence"] == ["RRULE:FREQ=WEEKLY;COUNT=3"]
    with pytest.raises(GoogleConnectionError, match="availability changed"):
        asyncio.run(
            service.execute(
                user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
            )
        )
    assert not requests


def test_weekly_create_retains_zone_and_exact_count_in_provider_payload() -> None:
    from hushh_mcp.services.calendar_proposal_options import occurrence_windows

    service, requests, _ = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Planning",
                "start_at": "2026-03-01T09:00:00-08:00",
                "end_at": "2026-03-01T09:30:00-08:00",
                "time_zone": "America/Los_Angeles",
                "repeat_weekly": True,
                "repeat_until": "2026-03-15",
            },
        )
    )
    assert [left.isoformat() for left, _ in occurrence_windows(review["plan"])] == [
        "2026-03-01T17:00:00+00:00",
        "2026-03-08T16:00:00+00:00",
        "2026-03-15T16:00:00+00:00",
    ]
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    post = next(call for call in requests if call["method"] == "POST")
    assert post["payload"]["recurrence"] == ["RRULE:FREQ=WEEKLY;COUNT=3"]
    assert post["payload"]["start"]["timeZone"] == "America/Los_Angeles"


def test_metadata_only_guest_and_reminder_additions_preserve_current_records() -> None:
    event = _event()
    service, requests, _ = _reschedule_harness(event)
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "time_zone": "Asia/Kolkata",
                "add_attendees": ["NEW@example.com", "new@example.com", "a@example.com"],
                "add_reminder_minutes": [15],
            },
        )
    )
    assert review["plan"]["preserve_time"] is True
    assert review["plan"]["attendee_change"]["removed"] == []
    assert review["plan"]["attendee_change"]["added"] == ["new@example.com"]
    assert all(call["method"] == "GET" for call in requests)
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    patch = next(call for call in requests if call["method"] == "PATCH")
    assert "start" not in patch["payload"] and "end" not in patch["payload"]
    assert patch["payload"]["attendees"][:-1] == [
        {
            key: value
            for key, value in guest.items()
            if key
            in {
                "email",
                "responseStatus",
                "comment",
                "additionalGuests",
                "optional",
                "resource",
                "displayName",
            }
        }
        for guest in event["attendees"]
    ]
    assert patch["payload"]["attendees"][-1] == {"email": "new@example.com"}
    assert patch["payload"]["reminders"]["overrides"] == [
        {"method": "popup", "minutes": 10},
        {"method": "popup", "minutes": 15},
    ]
    assert patch["headers"] == {"If-Match": '"etag-1"'}


def test_reminder_addition_retains_verified_calendar_defaults() -> None:
    service, requests, _ = _reschedule_harness(_event(reminders={"useDefault": True}))
    original = service._request

    async def request(**kwargs):
        if kwargs.get("params", {}).get("fields") == "timeZone,defaultReminders":
            assert kwargs["access"] == "manage" and "required_scope" not in kwargs
        return await original(**kwargs)

    service._request = request
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "add_reminder_minutes": [10],
            },
        )
    )
    assert review["plan"]["reminders_replaces_defaults"] is True
    assert review["plan"]["reminders"]["overrides"] == [
        {"method": "email", "minutes": 60},
        {"method": "popup", "minutes": 10},
    ]
    assert all(call["method"] == "GET" for call in requests)


def test_all_day_coverage_uses_calendar_zone_and_refuses_a_changed_zone() -> None:
    service, requests, _ = _reschedule_harness(_event())
    service.connections.list_scope = True
    scanned = []

    async def included(**kwargs):
        plan = kwargs["plan"]
        scanned.append((plan["start_at"], plan["end_at"]))
        plan["availability_calendar_ids"] = ["primary"]
        return []

    service._creation_conflicts = included
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Leave",
                "start_date": "2026-11-01",
                "end_date": "2026-11-02",
                "time_zone": "Asia/Kolkata",
            },
        )
    )
    assert tuple(datetime.fromisoformat(value) for value in scanned[0]) == (
        datetime(2026, 11, 1, 7, tzinfo=UTC),
        datetime(2026, 11, 2, 8, tzinfo=UTC),
    )
    original = service._request

    async def changed(**kwargs):
        if kwargs.get("params", {}).get("fields") == "timeZone,defaultReminders":
            return {"timeZone": "Asia/Kolkata"}
        return await original(**kwargs)

    service._request = changed
    with pytest.raises(GoogleConnectionError, match="timezone changed"):
        asyncio.run(
            service.execute(
                user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
            )
        )
    assert len(scanned) == 1 and all(call["method"] == "GET" for call in requests)


def test_weekly_conflicts_use_source_calendar_zone_for_date_only_events() -> None:
    from hushh_mcp.services.calendar_proposal_options import series_conflicts

    plan = {
        "start_at": "2026-11-02T02:00:00Z",
        "end_at": "2026-11-02T03:00:00Z",
        "time_zone": "UTC",
        "weekly_recurrence": {"count": 2},
    }
    event = {
        "start": {"date": "2026-11-01"},
        "end": {"date": "2026-11-02"},
        "calendar_time_zone": "America/Los_Angeles",
    }
    assert series_conflicts(plan, [event]) == [event]
    with pytest.raises(GoogleConnectionError, match="timing could not be verified"):
        series_conflicts(plan, [{**event, "calendar_time_zone": None}])


def test_metadata_update_keeps_large_existing_guest_lists_and_contacts_authority(
    monkeypatch,
) -> None:
    service, requests, _ = _reschedule_harness(
        _event(
            attendees=[
                {"email": f"person-{i}@example.com", "responseStatus": "accepted"}
                for i in range(101)
            ]
        )
    )
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "title": "Updated title",
            },
        )
    )
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    patch = next(call for call in requests if call["method"] == "PATCH")
    assert patch["payload"] == {"summary": "Updated title"}

    service, requests, _ = _reschedule_harness(_event())
    checked = []
    monkeypatch.setattr(
        service,
        "_check_attendee_grant",
        lambda plan: checked.append(plan.get("attendee_grant_binding")),
    )
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={"event_id": "evt-1"},
            contact_selection=(["new@example.com"], ("contacts", "grant")),
        )
    )
    assert review["plan"]["preserve_time"] is True
    assert review["plan"]["attendee_change"]["added"] == ["new@example.com"]
    assert ["contacts", "grant"] in checked

    def revoked(plan):
        raise GoogleConnectionError("Contacts connection changed", status_code=409)

    monkeypatch.setattr(service, "_check_attendee_grant", revoked)
    with pytest.raises(GoogleConnectionError, match="Contacts connection changed"):
        asyncio.run(
            service.execute(
                user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
            )
        )
    assert all(call["method"] == "GET" for call in requests)


def test_creator_identity_uses_selected_connection_and_rechecks_binding() -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())

    async def status(**kwargs):
        return {"connected": True, "google_email": "OWNER@example.com"}

    service.connections.status = status
    assert (
        asyncio.run(
            service.creator_account_email(
                user_id="user-1", expected_binding=service.connections.binding
            )
        )
        == "owner@example.com"
    )
    old = service.connections.binding
    service.connections.binding = (*old, "changed")
    with pytest.raises(GoogleConnectionError, match="changed"):
        asyncio.run(service.creator_account_email(user_id="user-1", expected_binding=old))


@pytest.mark.parametrize(
    "options", [{"repeat_weekly": True, "repeat_count": 3}, {"reminder_minutes": [15]}]
)
def test_extended_review_storage_refuses_legacy_consumers_and_retains_exact_effect(options) -> None:
    service, requests, stored = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Planning",
                "start_at": "2026-12-01T10:00:00Z",
                "end_at": "2026-12-01T10:30:00Z",
                "time_zone": "UTC",
                **options,
            },
        )
    )
    sealed = json.loads(stored["payload_json"])
    assert sealed["review_contract"] == 1 and "connection_binding" not in sealed
    assert sealed["review_connection_binding"] == list(service.connections.binding)
    assert review["plan"] == sealed
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
        )
    )
    post = next(call for call in requests if call["method"] == "POST")
    if "repeat_weekly" in options:
        assert post["payload"]["recurrence"] == ["RRULE:FREQ=WEEKLY;COUNT=3"]
    else:
        assert post["payload"]["reminders"]["overrides"] == [{"method": "popup", "minutes": 15}]


@pytest.mark.parametrize("client_version", [None, True, False, "1", 1.0, 2])
def test_extended_review_requires_current_confirming_screen_before_provider(client_version) -> None:
    service, requests, _ = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={"event_id": "evt-1", "add_attendees": ["new@example.com"]},
        )
    )
    requests.clear()
    with pytest.raises(GoogleConnectionError, match="review needs a new version"):
        asyncio.run(
            service.execute(
                user_id="user-1",
                proposal_id=review["proposal_id"],
                client_review_contract=client_version,
            )
        )
    assert requests == []


@pytest.mark.parametrize(
    "damage",
    ["legacy_binding", "missing_version", "unknown_version", "boolean_version", "missing_binding"],
)
def test_ambiguous_or_unversioned_extended_review_never_reaches_provider(damage) -> None:
    service, requests, stored = _reschedule_harness(_event())
    review = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "add_attendees": ["new@example.com"],
            },
        )
    )
    sealed = json.loads(stored["payload_json"])
    assert sealed["preserve_time"] is True and "connection_binding" not in sealed
    if damage == "legacy_binding":
        sealed["connection_binding"] = sealed["review_connection_binding"]
    elif damage == "missing_version":
        sealed.pop("review_contract")
    elif damage == "unknown_version":
        sealed["review_contract"] = 2
    elif damage == "boolean_version":
        sealed["review_contract"] = True
    else:
        sealed.pop("review_connection_binding")
    stored["payload_json"] = json.dumps(sealed)
    requests.clear()
    with pytest.raises(GoogleConnectionError, match="review needs a new version"):
        asyncio.run(
            service.execute(
                user_id="user-1", proposal_id=review["proposal_id"], client_review_contract=1
            )
        )
    assert requests == []


@pytest.mark.parametrize(
    "options",
    [
        {"repeat_weekly": True},
        {"repeat_weekly": True, "repeat_count": 53},
        {"repeat_weekly": True, "repeat_count": True},
        {"repeat_weekly": True, "repeat_count": 3, "repeat_until": "2026-12-01"},
        {"reminder_minutes": [40321]},
        {"reminder_minutes": [True]},
        {"start_date": "2026-11-01", "end_date": "2026-11-02"},
    ],
)
def test_invalid_optional_fields_never_issue_a_review_or_provider_write(options) -> None:
    service, requests, stored = _reschedule_harness(_event())
    with pytest.raises(GoogleConnectionError):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload={
                    "title": "Planning",
                    "start_at": "2026-11-01T09:00:00Z",
                    "end_at": "2026-11-01T10:00:00Z",
                    "time_zone": "UTC",
                    **options,
                },
            )
        )
    assert requests == [] and stored == {}


@pytest.mark.parametrize(
    "calendars,groups",
    [
        ({"primary": {}}, {}),
        ({"primary": {"busy": None}}, {}),
        ({"primary": {"busy": {}}}, {}),
        ({"primary": {"busy": [None]}}, {}),
        ({"primary": {"busy": [{"start": "invalid", "end": "invalid"}]}}, {}),
        ({"primary": {"busy": [{"start": "2026-08-11T09:00:00Z"}]}}, {}),
        (
            {"primary": {"busy": [{"start": "2026-08-11T09:00:00", "end": "2026-08-11T10:00:00"}]}},
            {},
        ),
        (
            {
                "primary": {
                    "busy": [{"start": "2026-08-11T10:00:00Z", "end": "2026-08-11T09:00:00Z"}]
                }
            },
            {},
        ),
        ({"primary": {"busy": []}}, {"team": {"calendars": ["missing"]}}),
        ({"primary": {"busy": []}}, {"team": {"calendars": None}}),
    ],
)
def test_calendar_openings_fail_closed_on_incomplete_provider_availability(
    monkeypatch: pytest.MonkeyPatch, calendars: object, groups: object
) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(
        monkeypatch, _provider_response(200, {"calendars": calendars, "groups": groups})
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            service.find_openings(
                user_id="owner",
                start_at="2026-08-11T08:00:00Z",
                end_at="2026-08-11T12:00:00Z",
                duration_minutes=30,
            )
        )
    assert exc_info.value.reason_code == "calendar_invalid_response"


def test_calendar_empty_busy_list_is_known_availability(monkeypatch: pytest.MonkeyPatch) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    _record_calendar_provider(
        monkeypatch, _provider_response(200, {"calendars": {"primary": {"busy": []}}})
    )
    result = asyncio.run(
        service.find_openings(
            user_id="owner",
            start_at="2026-08-11T08:00:00Z",
            end_at="2026-08-11T12:00:00Z",
            duration_minutes=30,
        )
    )
    assert result["openings"][0]["start_at"] == "2026-08-11T08:00:00Z"


@pytest.mark.parametrize("method", ["list_events", "freebusy"])
def test_calendar_range_compares_instants_not_iso_strings(method: str) -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    # Lexical ordering places '.' before 'Z', even though .5 is later.
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            getattr(service, method)(
                user_id="owner",
                start_at="2026-08-11T08:00:00.5Z",
                end_at="2026-08-11T08:00:00Z",
            )
        )
    assert exc_info.value.status_code == 422


def _calendar_provider_sequence(
    monkeypatch: pytest.MonkeyPatch, outcomes: list[httpx.Response | Exception]
) -> list[str]:
    calls: list[str] = []

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_: object) -> None:
            return None

        @asynccontextmanager
        async def stream(self, method: str, url: str, **kwargs: object):
            yield await self.request(method, url, **kwargs)

        async def request(self, method: str, url: str, **kwargs: object) -> httpx.Response:
            calls.append(method)
            outcome = outcomes.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient", lambda **_: Client()
    )
    monkeypatch.setattr(GoogleCalendarService, "_read_retry_delay", staticmethod(lambda _: 0.0))
    return calls


@pytest.mark.parametrize(
    "first",
    [
        httpx.ConnectError("synthetic transport error"),
        _provider_response(503, {}),
        _provider_response(429, {}),
        _provider_response(403, {"error": {"errors": [{"reason": "rateLimitExceeded"}]}}),
    ],
)
def test_calendar_read_retries_one_transient_failure(
    monkeypatch: pytest.MonkeyPatch, first: httpx.Response | Exception
) -> None:
    calls = _calendar_provider_sequence(
        monkeypatch, [first, _provider_response(200, {"items": []})]
    )
    result = asyncio.run(
        GoogleCalendarService(db=_Db(), connections=_Connections()).list_events(
            user_id="owner",
            start_at="2026-08-11T08:00:00Z",
            end_at="2026-08-11T09:00:00Z",
        )
    )
    assert result["events"] == []
    assert calls == ["GET", "GET"]


@pytest.mark.parametrize(
    "access,status,expected_calls,reason",
    [
        ("manage", 503, 1, "calendar_unavailable"),
        ("read", 503, 2, "calendar_unavailable"),
        ("read", 401, 1, "calendar_reauthorization_required"),
        ("read", 403, 1, "calendar_unreadable"),
    ],
)
def test_calendar_retry_boundary_and_auth_reasons(
    monkeypatch: pytest.MonkeyPatch, access: str, status: int, expected_calls: int, reason: str
) -> None:
    calls = _calendar_provider_sequence(
        monkeypatch, [_provider_response(status, {}) for _ in range(2)]
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            GoogleCalendarService(db=_Db(), connections=_Connections())._request(
                user_id="owner",
                method="GET" if access == "read" else "POST",
                path="/calendars/primary/events",
                access=access,
            )
        )
    assert len(calls) == expected_calls
    assert exc_info.value.reason_code == reason


def test_calendar_read_deadline_includes_oauth_refresh(monkeypatch: pytest.MonkeyPatch) -> None:
    class StalledConnections(_Connections):
        async def access_token(self, **_: object) -> str:
            await asyncio.Event().wait()
            return "unreachable"

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.CALENDAR_READ_DEADLINE_SECONDS", 0.01
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            GoogleCalendarService(db=_Db(), connections=StalledConnections()).list_events(
                user_id="owner",
                start_at="2026-08-11T08:00:00Z",
                end_at="2026-08-11T09:00:00Z",
            )
        )
    assert exc_info.value.status_code == 504
    assert exc_info.value.reason_code == "calendar_timeout"


def test_calendar_retry_cannot_cross_revocation(monkeypatch: pytest.MonkeyPatch) -> None:
    connections = _Connections()
    calls = _calendar_provider_sequence(monkeypatch, [_provider_response(503, {})])

    async def revoke(_: float) -> None:
        connections.binding = None

    monkeypatch.setattr("hushh_mcp.services.google_calendar_service.asyncio.sleep", revoke)
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            GoogleCalendarService(db=_Db(), connections=connections).list_events(
                user_id="owner",
                start_at="2026-08-11T08:00:00Z",
                end_at="2026-08-11T09:00:00Z",
            )
        )
    assert calls == ["GET"]
    assert exc_info.value.reason_code == "calendar_connection_changed"


def test_calendar_long_retry_after_is_not_retried_early() -> None:
    response = _provider_response(429, {})
    response.headers["Retry-After"] = "30"
    assert GoogleCalendarService._read_retry_delay(response) is None


def test_calendar_read_accepts_manage_scope_without_requesting_extra_consent(
    monkeypatch: pytest.MonkeyPatch,
    shared_hub_owner,
) -> None:
    class ScopeDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):
            return SimpleNamespace(
                data=[
                    {
                        "status": "connected",
                        "service_status": "connected",
                        "service_access_level": "manage",
                        "service_scope_csv": " ".join(
                            GoogleConnectionService.scopes("calendar", "manage")
                        ),
                        "access_token_expires_at": "2999-01-01T00:00:00+00:00",
                    }
                ]
            )

    service = GoogleConnectionService(db=ScopeDb())
    monkeypatch.setattr(service, "_decrypt", lambda *_args, **_kwargs: "synthetic-access")
    assert (
        asyncio.run(service.access_token(user_id="owner", service="calendar", access_level="read"))
        == "synthetic-access"
    )


@pytest.mark.parametrize("body", [b"[]", b"not-json", b"x" * 200])
def test_calendar_read_rejects_invalid_or_oversized_response(
    monkeypatch: pytest.MonkeyPatch,
    body: bytes,
) -> None:
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service._CALENDAR_READ_MAX_RESPONSE_BYTES", 100
    )
    _record_calendar_provider(
        monkeypatch,
        httpx.Response(
            200,
            content=body,
            request=httpx.Request("GET", "https://www.googleapis.com"),
        ),
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            GoogleCalendarService(db=_Db(), connections=_Connections()).list_events(
                user_id="owner",
                start_at="2026-08-11T08:00:00Z",
                end_at="2026-08-11T09:00:00Z",
            )
        )
    assert exc_info.value.reason_code == "calendar_invalid_response"


def test_calendar_stream_cap_applies_without_content_length(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Body(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b"x" * 65536
            yield b"x" * 65536
            raise AssertionError("The oversized body must stop streaming")

        async def aclose(self):
            self.closed = True

    body = Body()
    transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=body))
    client_type = httpx.AsyncClient
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service._CALENDAR_READ_MAX_RESPONSE_BYTES", 65536
    )
    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient",
        lambda **kwargs: client_type(transport=transport, **kwargs),
    )
    with pytest.raises(GoogleConnectionError) as exc_info:
        asyncio.run(
            GoogleCalendarService(db=_Db(), connections=_Connections()).list_events(
                user_id="owner",
                start_at="2026-08-11T08:00:00Z",
                end_at="2026-08-11T09:00:00Z",
            )
        )
    assert exc_info.value.reason_code == "calendar_invalid_response"
    assert body.closed


@pytest.mark.parametrize("method", ["list_events", "list_calendars"])
def test_schedule_pages_reject_replaced_original_binding_before_google(
    monkeypatch: pytest.MonkeyPatch, method: str
) -> None:
    connections = _Connections()
    original = connections.binding
    connections.binding = (*original[:-1], "replacement-grant")
    calls = _calendar_provider_sequence(monkeypatch, [_provider_response(200, {})])
    service = GoogleCalendarService(db=_Db(), connections=connections)
    params = {"user_id": "owner", "expected_binding": original}
    if method == "list_events":
        params.update(start_at="2026-10-14T00:00:00Z", end_at="2026-10-15T00:00:00Z")
    with pytest.raises(GoogleConnectionError) as error:
        asyncio.run(getattr(service, method)(**params))
    assert error.value.reason_code == "calendar_connection_changed"
    assert calls == []


def test_calendar_execute_rejects_missing_provider_event_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _ClaimDb(_Db):
        def execute_raw(self, sql: str, params: dict | None = None):  # noqa: ANN001
            self.calls.append((sql, params))
            if (
                False
                and "DELETE FROM google_calendar_action_proposals" in sql
                and "status = 'executed'" in sql
            ):
                raise RuntimeError("cleanup unavailable")
            if "RETURNING action" in sql:
                return SimpleNamespace(
                    data=[
                        {
                            "action": "create",
                            "payload_json": {
                                "account_id": "default",
                                "calendar_id": "primary",
                                "connection_binding": list(_Connections().binding),
                                "title": "Private event title",
                                "start_at": "2026-10-01T10:00:00Z",
                                "end_at": "2026-10-01T11:00:00Z",
                                "time_zone": "UTC",
                                "attendees": [],
                                "description": "",
                                "location": "",
                                "send_updates": False,
                                "conflicts": [],
                                "conference_request_id": "meet_feed_event",
                            },
                            "expected_event_etag": None,
                        }
                    ]
                )
            return SimpleNamespace(data=[])

    db = _ClaimDb()
    service = GoogleCalendarService(db=db, connections=_Connections())

    async def created(**_: object) -> dict[str, object]:
        return {}

    monkeypatch.setattr(service, "_find_conflicts", _no_conflicts)
    monkeypatch.setattr(service, "_request", created)
    with pytest.raises(GoogleConnectionError, match="did not confirm") as caught:
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert caught.value.reason_code == "calendar_mutation_unconfirmed"
    assert not any("SET status = 'executed', executed_at" in sql for sql, _ in db.calls)
    assert any("SET status = 'failed'" in sql for sql, _ in db.calls)


@pytest.mark.parametrize("occupied", [True, False])
def test_booking_rechecks_every_included_calendar(monkeypatch, occupied):
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

    calls = []

    async def inventory(self, user_id, *, binding):
        return [{"id": "personal"}, {"id": "work"}]

    async def intervals(self, **kwargs):
        calls.append(kwargs)
        return [(kwargs["start"], kwargs["end"])] if occupied else []

    monkeypatch.setattr(CalendarScheduleService, "_included_calendars", inventory)
    monkeypatch.setattr(CalendarScheduleService, "_busy_intervals", intervals)
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    work = service._creation_conflicts(
        user_id="owner",
        binding=("owner", "grant"),
        plan={"start_at": "2030-10-14T09:00:00Z", "end_at": "2030-10-14T09:30:00Z"},
    )
    conflicts = asyncio.run(work)
    assert len(conflicts) == (1 if occupied else 0)
    if occupied:
        with pytest.raises(GoogleConnectionError, match="availability changed"):
            service._reject_new_conflicts(planned=[], current=conflicts)
        service._reject_new_conflicts(planned=conflicts, current=conflicts)
    assert calls[0]["calendar_ids"] == ["personal", "work"]
    assert calls[0]["binding"] == ("owner", "grant")


def test_confirmation_rejects_replaced_google_account_before_provider_write():
    service, requests, stored = _reschedule_harness(_event())
    _reschedule(service)
    requests.clear()
    service.connections.binding = ("owner", "replacement-account")
    with pytest.raises(GoogleConnectionError) as caught:
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert caught.value.reason_code == "calendar_connection_changed"
    assert requests == []


def test_proposal_rejects_connection_change_during_credential_acquisition():
    class ChangingConnections(_Connections):
        async def access_token(self, **kwargs):
            self.binding = ("owner", "replacement-account")
            return "access-token"

    db = _Db()
    service = GoogleCalendarService(db=db, connections=ChangingConnections())
    with pytest.raises(GoogleConnectionError) as caught:
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload={
                    "title": "Planning",
                    "start_at": "2026-12-02T16:00:00Z",
                    "end_at": "2026-12-02T16:30:00Z",
                },
            )
        )
    assert caught.value.reason_code == "calendar_connection_changed"
    assert not any("INSERT INTO google_calendar_action_proposals" in sql for sql, _ in db.calls)


@pytest.mark.parametrize(
    "reason,status,code",
    [
        ("notFound", 502, "calendar_unreadable"),
        ("forbidden", 502, "calendar_unreadable"),
        ("internalError", 503, "calendar_provider_unavailable"),
        ("rateLimitExceeded", 503, "calendar_provider_unavailable"),
        ("futureProviderReason", 502, "calendar_unreadable"),
    ],
)
def test_partial_freebusy_failure_preserves_recovery_without_exposing_calendars(
    reason, status, code, caplog
):
    from datetime import UTC, datetime

    with pytest.raises(GoogleConnectionError) as caught:
        GoogleCalendarService._merged_busy_intervals(
            calendars={
                "private@example.com": {"busy": []},
                "other-private@example.com": {"errors": [{"reason": reason}]},
            },
            range_start=datetime(2026, 10, 15, 9, tzinfo=UTC),
            range_end=datetime(2026, 10, 15, 17, tzinfo=UTC),
        )
    assert caught.value.status_code == status
    assert caught.value.reason_code == code
    assert "private@example.com" not in caplog.text
    assert "calendar.freebusy.partial_failure" in caplog.text


@pytest.mark.parametrize(
    "calendar,stage",
    [
        (None, "freebusy_calendar_shape"),
        ({}, "freebusy_busy_shape"),
        ({"busy": [None]}, "freebusy_interval_shape"),
        ({"busy": [{"start": "bad", "end": "bad"}]}, "freebusy_interval_timestamp"),
        (
            {"busy": [{"start": "2026-10-15T10:00:00Z", "end": "2026-10-15T09:00:00Z"}]},
            "freebusy_interval_order",
        ),
    ],
)
def test_freebusy_validation_stage_survives_runtime_redaction_without_payload(
    calendar, stage, caplog
):
    from datetime import UTC, datetime

    from hushh_mcp.consent.audit_logger import bind_trace_id, reset_trace_id
    from mcp_modules.log_redaction import SensitiveLogFilter

    token = bind_trace_id("00000000-0000-4000-a000-000000000001")
    try:
        with pytest.raises(GoogleConnectionError) as caught:
            GoogleCalendarService._merged_busy_intervals(
                calendars={"private-calendar-id": calendar},
                range_start=datetime(2026, 10, 15, 9, tzinfo=UTC),
                range_end=datetime(2026, 10, 15, 17, tzinfo=UTC),
            )
    finally:
        reset_trace_id(token)
    assert caught.value.reason_code == "calendar_invalid_response"
    # Apply the real filter even when this test runs without the full app bootstrap.
    for record in caplog.records:
        SensitiveLogFilter().filter(record)
    rendered = "\n".join(record.getMessage() for record in caplog.records)
    assert f"stage={stage.replace('_', '.')}" in rendered
    assert "request_id=[REDACTED]" in rendered
    assert "field_path=$.calendars." in caplog.text
    assert "expected=" in caplog.text
    assert "received=" in caplog.text
    assert "reason=" in caplog.text
    assert "private-calendar-id" not in caplog.text


@pytest.mark.parametrize(
    "errors",
    [{}, [None], [{"reason": "internalError"}, None], [{"reason": {"unexpected": "shape"}}], [{}]],
)
def test_malformed_freebusy_errors_are_invalid_responses_not_access_failures(errors, caplog):
    with pytest.raises(GoogleConnectionError) as caught:
        GoogleCalendarService._merged_busy_intervals(
            calendars={"private-calendar": {"errors": errors, "busy": []}},
            range_start=datetime(2026, 10, 15, 9, tzinfo=UTC),
            range_end=datetime(2026, 10, 15, 17, tzinfo=UTC),
        )
    assert caught.value.reason_code == "calendar_invalid_response"
    assert caught.value.status_code == 502
    assert "stage=freebusy.errors.shape" in caplog.text
    assert "private-calendar" not in caplog.text


def test_documented_freebusy_expansion_error_keeps_its_sanitized_reason(caplog):
    with pytest.raises(GoogleConnectionError):
        GoogleCalendarService._freebusy_errors(
            [{"domain": "calendar", "reason": "tooManyCalendarsRequested"}]
        )
    assert "reasons=tooManyCalendarsRequested" in caplog.text


@pytest.mark.parametrize("optional_fields", [False, True])
@pytest.mark.parametrize(
    "busy", [[], [{"start": "2026-10-15T15:00:00+05:45", "end": "2026-10-15T15:30:00+05:45"}]]
)
def test_freebusy_preserves_metadata_compatibility_empty_arrays_and_offsets(
    monkeypatch, optional_fields, busy
):
    response = {"calendars": {"primary": {"busy": busy}}}
    if optional_fields:
        response.update(
            {
                "kind": "calendar#freeBusy",
                "timeMin": "2026-10-15T09:00:00Z",
                "timeMax": "2026-10-15T17:00:00Z",
                "groups": {},
            }
        )
        response["calendars"]["primary"]["errors"] = []
    calls = _record_calendar_provider(monkeypatch, _provider_response(200, response))
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    result = asyncio.run(
        service.find_openings(
            user_id="owner",
            start_at="2026-10-15T09:00:00Z",
            end_at="2026-10-15T17:00:00Z",
            duration_minutes=15,
        )
    )
    assert result["openings"][0]["start_at"] == "2026-10-15T09:00:00Z"
    assert result["openings"][0]["available_until"] == (
        "2026-10-15T09:15:00Z" if busy else "2026-10-15T17:00:00Z"
    )
    assert len(calls) == 1


def test_missing_busy_array_remains_unavailable_with_sanitized_field_diagnostics(
    monkeypatch, caplog
):
    _record_calendar_provider(
        monkeypatch, _provider_response(200, {"calendars": {"private-calendar": {"errors": []}}})
    )
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    with pytest.raises(GoogleConnectionError) as caught:
        asyncio.run(
            service.freebusy(
                user_id="owner",
                start_at="2026-10-15T09:00:00Z",
                end_at="2026-10-15T17:00:00Z",
                calendar_ids=["private-calendar"],
            )
        )
    assert caught.value.reason_code == "calendar_invalid_response"
    assert "field_path=$.calendars.*.busy expected=array received=missing" in caplog.text
    assert "private-calendar" not in caplog.text


def test_midnight_plan_preserves_exact_requested_elapsed_duration() -> None:
    service = GoogleCalendarService(db=_Db(), connections=_Connections())
    plan = service._validate_plan(
        action="create",
        payload={
            "title": "Late call",
            "start_at": "2026-10-16T23:30:00+05:30",
            "end_at": "2026-10-17T00:00:00+05:30",
            "time_zone": "Asia/Kolkata",
        },
    )
    assert plan["start_at"] == "2026-10-16T18:00:00Z"
    assert plan["end_at"] == "2026-10-16T18:30:00Z"
    assert (
        datetime.fromisoformat(plan["end_at"]) - datetime.fromisoformat(plan["start_at"])
    ).total_seconds() == 1800


@pytest.mark.parametrize("account_id", ["default", "account-b", "account-c"])
@pytest.mark.parametrize("action", ["create", "reschedule", "cancel"])
def test_booking_seals_exact_account_and_primary_calendar(account_id, action):
    service, requests, stored = _reschedule_harness(_event())
    service.connections.account_id = account_id
    service.connections.binding = (
        *service.connections.binding[:2],
        f"subject-{account_id}",
        *service.connections.binding[3:],
    )
    result = asyncio.run(
        service.propose(
            user_id="user-1",
            action=action,
            payload={
                "account_id": account_id,
                "calendar_id": "primary",
                "event_id": "evt-1",
                "title": "Planning",
                "start_at": "2026-12-02T16:00:00Z",
                "end_at": "2026-12-02T16:30:00Z",
                "time_zone": "America/Los_Angeles",
            },
        )
    )
    assert result["plan"]["account_id"] == account_id
    assert result["plan"]["calendar_id"] == "primary"
    assert result["plan"]["connection_binding"] == list(service.connections.binding)
    assert not any(call["method"] in {"POST", "PATCH", "DELETE"} for call in requests)
    outcome = asyncio.run(
        service.execute(user_id="user-1", proposal_id=result["proposal_id"], account_id=account_id)
    )
    assert outcome["account_id"] == account_id and outcome["calendar_id"] == "primary"
    if action == "create":
        assert [call["path"] for call in requests] == [
            "/calendars/primary/events",
            f"/calendars/primary/events/{requests[0]['payload']['id']}",
        ]
    else:
        assert all(call["path"] == "/calendars/primary/events/evt-1" for call in requests)


def test_secondary_calendar_booking_never_substitutes_primary():
    service, requests, _ = _reschedule_harness(_event())
    with pytest.raises(GoogleConnectionError, match="primary calendar"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload={
                    "calendar_id": "secondary@example.com",
                    "event_id": "evt-1",
                    "title": "Planning",
                    "start_at": "2026-12-02T16:00:00Z",
                    "end_at": "2026-12-02T16:30:00Z",
                },
            )
        )
    assert requests == []


def test_reschedule_explicit_removals_are_reviewed_then_patched():
    service, requests, _ = _reschedule_harness(_event())
    result = _reschedule(service, attendees=[], description="", location="")
    plan = result["plan"]
    assert plan["attendees"] == []
    assert plan["description"] == plan["location"] == ""
    assert plan["attendee_change"]["removed"] == ["a@example.com", "b@example.com", "c@example.com"]
    assert all(call["method"] == "GET" for call in requests)
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    patch = next(call["payload"] for call in requests if call["method"] == "PATCH")
    assert patch["description"] == patch["location"] == ""
    assert [item["email"] for item in patch["attendees"]] == [_OWNER["email"], _ROOM["email"]]
    assert patch["attendees"][0]["responseStatus"] == "accepted"
    assert "reminders" not in patch and "conferenceData" not in patch


@pytest.mark.parametrize("action", ["reschedule", "cancel"])
def test_booking_rejects_series_master_without_occurrence_review(action):
    service, requests, _ = _reschedule_harness(_event(recurrence=["RRULE:FREQ=WEEKLY"]))
    with pytest.raises(GoogleConnectionError, match="occurrence"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action=action,
                payload={
                    "event_id": "evt-1",
                    "start_at": "2026-12-02T16:00:00Z",
                    "end_at": "2026-12-02T16:30:00Z",
                },
            )
        )
    assert all(call["method"] == "GET" for call in requests)


def test_booking_rechecks_occurrence_identity_before_write():
    event = _event(
        recurringEventId="series-a", originalStartTime={"dateTime": "2026-10-01T16:00:00Z"}
    )
    service, requests, _ = _reschedule_harness(event)
    result = _reschedule(service)
    assert result["plan"]["recurring_event_id"] == "series-a"
    assert result["plan"]["original_start_time"] == event["originalStartTime"]
    event["originalStartTime"] = {"dateTime": "2026-10-08T16:00:00Z"}
    with pytest.raises(GoogleConnectionError, match="changed"):
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert all(call["method"] == "GET" for call in requests)


def test_booking_refuses_incomplete_attendee_review():
    service, requests, _ = _reschedule_harness(_event(attendeesOmitted=True))
    with pytest.raises(GoogleConnectionError, match="guest"):
        _reschedule(service, attendees=[])
    assert all(call["method"] == "GET" for call in requests)


def test_unsealed_legacy_review_cannot_execute():
    service, requests, stored = _reschedule_harness(_event())
    _reschedule(service)
    plan = json.loads(stored["payload_json"])
    del plan["connection_binding"]
    stored["payload_json"] = json.dumps(plan)
    requests.clear()
    with pytest.raises(GoogleConnectionError, match="incomplete"):
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert requests == []


def test_booking_event_id_is_url_encoded_for_review_and_execution():
    service, requests, _ = _reschedule_harness(_event(id="evt/other?x=1"))
    _reschedule(service, event_id="evt/other?x=1")
    asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    assert all(call["path"] == "/calendars/primary/events/evt%2Fother%3Fx%3D1" for call in requests)


def test_proposal_keeps_source_grant_through_preparation():
    service, requests, _ = _reschedule_harness(_event())
    with pytest.raises(GoogleConnectionError, match="connection changed"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="cancel",
                payload={"event_id": "evt-1"},
                expected_binding=(
                    "owner",
                    "calendar",
                    "replaced-subject",
                    "created",
                    "revision",
                    "grant",
                ),
            )
        )
    assert requests == []


@pytest.mark.parametrize("account_id", ["default", "account-b", "account-c"])
@pytest.mark.parametrize("action", ["create", "reschedule", "cancel"])
def test_changed_grant_blocks_every_booking_action_before_provider(account_id, action):
    service, requests, _ = _reschedule_harness(_event())
    service.connections.account_id = account_id
    asyncio.run(
        service.propose(
            user_id="user-1",
            action=action,
            payload={
                "account_id": account_id,
                "event_id": "evt-1",
                "title": "Planning",
                "start_at": "2026-12-02T16:00:00Z",
                "end_at": "2026-12-02T16:30:00Z",
            },
        )
    )
    requests.clear()
    service.connections.binding = (*service.connections.binding[:-1], "new-grant")
    with pytest.raises(GoogleConnectionError, match="connection changed"):
        asyncio.run(
            service.execute(user_id="user-1", proposal_id="gcal_example", account_id=account_id)
        )
    assert requests == []


def test_recurring_booking_requires_original_occurrence_identity():
    service, requests, _ = _reschedule_harness(_event(recurringEventId="series-a"))
    with pytest.raises(GoogleConnectionError, match="incomplete"):
        _reschedule(service)
    assert all(call["method"] == "GET" for call in requests)


@pytest.mark.parametrize(
    "change",
    [
        {"attendees": "guest@example.com"},
        {"attendees": {}},
        {"attendees": [""]},
        {"attendees": ["   "]},
        {"attendees": ["guest@example.com", 0]},
        {"description": False},
        {"description": 0},
        {"location": False},
        {"location": 0},
        {"send_updates": "false"},
    ],
)
def test_malformed_edits_never_become_implicit_removals(change):
    service, requests, _ = _reschedule_harness(_event())
    with pytest.raises(GoogleConnectionError) as caught:
        _reschedule(service, **change)
    assert caught.value.status_code == 422
    assert requests == []


def _opening_payload():
    return {
        "account_id": "account-b",
        "calendar_id": "primary",
        "title": "Exact slot",
        "start_at": "2099-11-04T12:00:00Z",
        "end_at": "2099-11-04T12:30:00Z",
        "time_zone": "America/New_York",
        "opening_selection": {
            "calendar_id": "primary",
            "calendar_ids": ["primary"],
            "query_start": "2099-11-04T09:00:00Z",
            "query_end": "2099-11-04T17:00:00Z",
            "duration_minutes": 30,
            "time_zone": "America/New_York",
            "slot": {
                "start_at": "2099-11-04T12:00:00Z",
                "end_at": "2099-11-04T12:30:00Z",
                "available_until": "2099-11-04T13:00:00Z",
            },
        },
    }


def _opening_harness():
    service, requests, stored = _reschedule_harness(_event())
    service.connections.account_id = "account-b"
    service.connections.binding = (
        "user-1",
        "calendar",
        "account-b",
        "subject",
        "connected",
        "generation",
        "scopes",
    )
    status = {"mode": "free"}
    original = service._request

    async def request(**kwargs):
        if kwargs["path"] != "/freeBusy":
            return await original(**kwargs)
        requests.append(kwargs)
        if status["mode"] == "partial":
            return {"calendars": {}}
        if status["mode"] == "grant":
            service.connections.binding = (*service.connections.binding[:-1], "new-scopes")
        return {
            "calendars": {
                "primary": {
                    "busy": []
                    if status["mode"] != "busy"
                    else [{"start": "2099-11-04T12:00:00Z", "end": "2099-11-04T12:10:00Z"}]
                }
            }
        }

    service._request = request
    return service, requests, stored, status


@pytest.mark.parametrize("stage", ["review", "execution"])
@pytest.mark.parametrize("mode", ["busy", "partial", "grant"])
def test_exact_slot_revalidates_complete_live_availability_before_review_and_dispatch(stage, mode):
    service, requests, stored, status = _opening_harness()
    if stage == "execution":
        review = asyncio.run(
            service.propose(
                user_id="user-1",
                action="create",
                payload=_opening_payload(),
                expected_binding=service.connections.binding,
            )
        )
        assert review["plan"]["opening_selection"] == _opening_payload()["opening_selection"]
        requests.clear()
    status["mode"] = mode
    with pytest.raises(GoogleConnectionError):
        if stage == "review":
            asyncio.run(
                service.propose(
                    user_id="user-1",
                    action="create",
                    payload=_opening_payload(),
                    expected_binding=service.connections.binding,
                )
            )
        else:
            asyncio.run(
                service.execute(
                    user_id="user-1", proposal_id="gcal_example", account_id="account-b"
                )
            )
    assert not any(
        call["method"] in {"PATCH", "DELETE"} or call["path"].endswith("/events")
        for call in requests
    )
    if stage == "review":
        assert not stored


def test_exact_slot_confirmed_execution_uses_the_original_coverage_and_target():
    service, requests, _, _ = _opening_harness()
    asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload=_opening_payload(),
            expected_binding=service.connections.binding,
        )
    )
    assert all(call["path"] == "/freeBusy" for call in requests)
    result = asyncio.run(
        service.execute(user_id="user-1", proposal_id="gcal_example", account_id="account-b")
    )
    reads = [call for call in requests if call["path"] == "/freeBusy"]
    assert len(reads) == 2
    assert all(call["payload"]["items"] == [{"id": "primary"}] for call in reads)
    writes = [call for call in requests if call["path"].endswith("/events")]
    assert len(writes) == 1
    assert writes[0]["expected_binding"] == service.connections.binding
    assert result["account_id"] == "account-b"


def test_exact_slot_cannot_shift_interval_zone_or_coverage_in_a_review():
    service, requests, _, _ = _opening_harness()
    for field, replacement in [("start_at", "2099-11-04T12:01:00Z"), ("time_zone", "UTC")]:
        payload = _opening_payload()
        payload[field] = replacement
        with pytest.raises(GoogleConnectionError, match="slot review changed"):
            asyncio.run(service.propose(user_id="user-1", action="create", payload=payload))
    payload = _opening_payload()
    payload["opening_selection"]["calendar_ids"] = ["other"]
    with pytest.raises(GoogleConnectionError, match="slot review changed"):
        asyncio.run(service.propose(user_id="user-1", action="create", payload=payload))
    assert requests == []


def test_reschedule_add_meet_link_adds_conference_data_and_version_param():
    service, requests, _ = _reschedule_harness(_event())
    proposal = _reschedule(
        service,
        start_at="",
        end_at="",
        location="Cafe Coffee Day",
        add_meet_link=True,
    )
    assert proposal["plan"]["add_meet_link"] is True
    with pytest.raises(GoogleConnectionError, match="new version"):
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_example"))
    asyncio.run(
        service.execute(
            user_id="user-1",
            proposal_id="gcal_example",
            client_review_contract=1,
        )
    )
    patches = [call for call in requests if call["method"] == "PATCH"]
    assert len(patches) == 1
    assert patches[0]["params"].get("conferenceDataVersion") == "1"
    assert patches[0]["payload"]["location"] == "Cafe Coffee Day"
    assert (
        patches[0]["payload"]["conferenceData"]["createRequest"]["conferenceSolutionKey"]["type"]
        == "hangoutsMeet"
    )

    # Negative control: event already containing a Google Meet link does not request a duplicate one.
    existing_meet_event = {
        **_event(),
        "hangoutLink": "https://meet.google.com/abc-defg-hij",
    }
    patch_existing = service._reschedule_patch(
        {"preserve_time": True, "location": "Room B", "add_meet_link": True},
        existing_meet_event,
    )
    assert patch_existing == {"location": "Room B"}
    assert "conferenceData" not in patch_existing


async def test_cancellation_receipt_is_sealed_in_the_calendar_review_store(monkeypatch):
    from contextlib import asynccontextmanager

    from hushh_mcp.services import calendar_schedule_service
    from hushh_mcp.services.calendar_booking_store import Records
    from hushh_mcp.services.calendar_cancellation_receipts import CancellationReceipts

    monkeypatch.setattr(
        calendar_schedule_service,
        "get_core_security_settings",
        lambda: SimpleNamespace(app_signing_key="calendar-receipt-test-fixture"),
    )
    rows = {}

    class Connection:
        async def execute(self, sql, *args):
            owner, kind, identifier, *values = args
            if sql.lstrip().startswith("INSERT"):
                rows[(owner, kind, identifier)] = values[0]
            else:
                rows.pop((owner, kind, identifier), None)

        async def fetch(self, sql, owner, *args):
            return [
                {"record_id": identifier, "sealed": sealed}
                for (custody, kind, identifier), sealed in rows.items()
                if owner == custody
                and kind == "review"
                and (
                    identifier.startswith(args[0])
                    if "starts_with" in sql
                    else identifier == args[1]
                )
            ]

    class Store:
        @asynccontextmanager
        async def session(self, owner, *, write=False):
            yield Records(Connection(), owner)

    receipts = CancellationReceipts(Store())
    reason = "Customer moved the meeting"
    key = await receipts.prepare(
        owner="owner",
        account_id="default",
        proposal_id="p1",
        receipt={
            "id": "provider-event",
            "provider_subject": "google-a",
            "cancel_reason": reason,
        },
    )
    assert all(reason not in value for value in rows.values())
    assert not (await receipts.list(owner="owner", account_id="default", subject="google-a"))[0][
        "executed"
    ]
    await receipts.settle(owner="owner", receipt_id=key, executed=True)
    assert await receipts.list(owner="owner", account_id="default", subject="google-a") == [
        {"id": "provider-event", "cancel_reason": reason, "executed": True}
    ]
    assert await receipts.list(owner="owner", account_id="default", subject="google-b") == []
    assert await receipts.list(owner="other", account_id="default", subject="google-a") == []


def test_insights_agenda_requires_versioned_review_and_patches_only_description():
    from hushh_mcp.services.calendar_insights_memory import event_revision

    service, requests, _ = _reschedule_harness(_event(description=None, organizer={"self": True}))
    proposal = asyncio.run(
        service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "insights_action": "agenda",
                "insights_revision": event_revision('"etag-1"'),
                "description": "Discuss next steps",
            },
        )
    )
    assert proposal["plan"]["review_contract"] == 1
    asyncio.run(
        service.execute(
            user_id="user-1", proposal_id=proposal["proposal_id"], client_review_contract=1
        )
    )
    patches = [request for request in requests if request["method"] == "PATCH"]
    assert [item["payload"] for item in patches] == [{"description": "Discuss next steps"}]


@pytest.mark.parametrize(
    "extra",
    [{"title": "Changed title"}, {"attendees": []}, {"insights_revision": "b" * 64}],
)
def test_insights_agenda_rejects_extra_fields_or_stale_revision(extra):
    from hushh_mcp.services.calendar_insights_memory import event_revision

    service, requests, stored = _reschedule_harness(
        _event(description=None, organizer={"self": True})
    )
    with pytest.raises(GoogleConnectionError, match="Refresh Insights"):
        asyncio.run(
            service.propose(
                user_id="user-1",
                action="reschedule",
                payload={
                    "event_id": "evt-1",
                    "insights_action": "agenda",
                    "insights_revision": event_revision('"etag-1"'),
                    "description": "Discuss next steps",
                    **extra,
                },
            )
        )
    assert not stored
    assert all(item["method"] == "GET" for item in requests)


@pytest.mark.parametrize("occupied_at_confirmation", [False, True])
def test_insights_focus_uses_two_hour_board_review_and_private_busy_event(
    monkeypatch, occupied_at_confirmation
):
    service, requests, _ = _reschedule_harness(_event())
    checks = []

    async def board_state(*, user_id, plan):
        checks.append((user_id, plan["checked_account_ids"]))
        plan["board_accounts"] = [{"account_id": "default"}, {"account_id": "second"}]
        return [{"account_id": "second"}] if occupied_at_confirmation and len(checks) == 2 else []

    monkeypatch.setattr(service, "_board_booking_state", board_state)
    # This test is about the full confirmation re-read an older review gets; a fresh one is covered in
    # test_calendar_board_booking.py.
    monkeypatch.setattr("hushh_mcp.services.google_calendar_booking.BOARD_REVIEW_FRESH_SECONDS", -1)
    proposal = asyncio.run(
        service.propose(
            user_id="user-1",
            action="create",
            payload={
                "title": "Focus time",
                "booking_source": "board",
                "focus_block": True,
                "meeting_type": "in_person",
                "checked_account_ids": ["default", "second"],
                "selected_date": "2099-12-16",
                "start_at": "2099-12-16T18:00:00Z",
                "end_at": "2099-12-16T20:00:00Z",
                "time_zone": "America/Los_Angeles",
                "send_updates": False,
            },
        )
    )
    assert not requests
    if occupied_at_confirmation:
        with pytest.raises(GoogleConnectionError, match="no longer free"):
            asyncio.run(service.execute(user_id="user-1", proposal_id=proposal["proposal_id"]))
        assert not requests
        return
    asyncio.run(service.execute(user_id="user-1", proposal_id=proposal["proposal_id"]))
    assert checks == [("user-1", ["default", "second"])] * 2
    create = next(item for item in requests if item["method"] == "POST")["payload"]
    assert create["visibility"] == "private"
    assert create["transparency"] == "opaque"
    assert create["attendees"] == []
    assert create["extendedProperties"]["private"]["husshFocusBlock"] == "1"


def test_insights_shortens_with_a_durable_prechange_snapshot_and_undo(monkeypatch):
    from hushh_mcp.services.calendar_insights_memory import event_revision

    event = _event(
        organizer={"self": True},
        start={"dateTime": "2099-12-16T18:00:00Z", "timeZone": "UTC"},
        end={"dateTime": "2099-12-16T18:30:00Z", "timeZone": "UTC"},
    )
    service, _, _ = _reschedule_harness(event)
    calls = []
    saved = {}

    class Memory:
        async def put(self, kind, **record):
            calls.append(("store", record["fields"]["pending"]))
            saved[record["operation_id"]] = {"kind": kind, **record, **record["fields"]}

        async def read(self):
            return list(saved.values())

    async def memory(*_):
        return Memory()

    async def provider(**request):
        if request["method"] == "PATCH":
            calls.append(("provider", request["headers"]["If-Match"]))
            event.update(request["payload"])
            event["etag"] = f'"etag-{len(calls)}"'
        return copy.deepcopy(event)

    monkeypatch.setattr("hushh_mcp.services.calendar_insights_memory.insights_memory", memory)
    monkeypatch.setattr(service, "_request", provider)

    async def apply(kind, end_at):
        review = await service.propose(
            user_id="user-1",
            action="reschedule",
            payload={
                "event_id": "evt-1",
                "insights_action": kind,
                "insights_revision": event_revision(event["etag"]),
                "start_at": "2099-12-16T18:00:00Z",
                "end_at": end_at,
                "time_zone": "UTC",
            },
        )
        await service.execute(user_id="user-1", proposal_id=review["proposal_id"])

    asyncio.run(apply("shorten", "2099-12-16T18:25:00Z"))
    assert calls[:3] == [("store", True), ("provider", '"etag-1"'), ("store", False)]
    assert event["end"]["dateTime"] == "2099-12-16T18:25:00Z"
    with pytest.raises(GoogleConnectionError, match="Refresh Insights"):
        asyncio.run(apply("undo", "2099-12-16T19:00:00Z"))
    asyncio.run(apply("undo", "2099-12-16T18:30:00Z"))
    assert event["end"]["dateTime"] == "2099-12-16T18:30:00Z"


class _OwnerConnections(_Connections):
    """One grant per owner, as in production: the binding carries the owner."""

    async def read_grant_binding(self, *, user_id: str, **_: object) -> tuple[str, ...]:
        return (user_id, "calendar", "google-sub", "connected-at", "connection-rev", "grant-rev")


def _slow_calendar_provider(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """A provider that yields to the loop, so concurrent reads really overlap."""
    calls: list[str] = []

    class _Client:
        @asynccontextmanager
        async def stream(self, method: str, url: str, **kwargs: object):
            yield await self.request(method, url, **kwargs)

        async def request(self, method: str, url: str, **_: object) -> httpx.Response:
            calls.append(f"{method} {url}")
            await asyncio.sleep(0.01)
            return _provider_response(200, {"items": [{"id": f"event-{len(calls)}"}]})

        async def __aenter__(self):  # noqa: ANN204
            return self

        async def __aexit__(self, *_: object) -> None:
            return None

    monkeypatch.setattr(
        "hushh_mcp.services.google_calendar_service.httpx.AsyncClient", lambda **_: _Client()
    )
    return calls


def _read(service: GoogleCalendarService, user_id: str):  # noqa: ANN202
    return service._request(
        user_id=user_id, method="GET", path="/calendars/primary/events", access="read"
    )


def test_calendar_display_reads_share_one_google_call_per_owner_and_never_cross_owners(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = _slow_calendar_provider(monkeypatch)
    service = GoogleCalendarService(db=_Db(), connections=_OwnerConnections())
    read_flights().clear()

    async def scenario() -> None:
        with read_cache_scope():
            first = await asyncio.gather(*[_read(service, "user-1") for _ in range(3)])
            assert len(calls) == 1 and first[0] == first[1] == first[2]
            first[0]["items"].clear()  # a caller mutating its copy never changes what others get
            assert (await _read(service, "user-1"))["items"]
            assert len(calls) == 1
            # Negative control: another owner never receives user-1's copy.
            await _read(service, "user-2")
            assert len(calls) == 2
        with read_cache_scope(refresh=True):
            await _read(service, "user-1")
            assert len(calls) == 3
        # A read outside a display route is never shared or remembered.
        await _read(service, "user-1")
        await _read(service, "user-1")
        assert len(calls) == 5

    asyncio.run(scenario())


def test_calendar_write_drops_remembered_reads_and_unfit_in_flight_reads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = _slow_calendar_provider(monkeypatch)
    service = GoogleCalendarService(db=_Db(), connections=_OwnerConnections())
    read_flights().clear()

    async def write() -> None:
        await service._request(
            user_id="user-1", method="PATCH", path="/calendars/primary/events/e", access="manage"
        )

    async def scenario() -> None:
        with read_cache_scope():
            await _read(service, "user-1")
            await _read(service, "user-1")
            assert len(calls) == 1
            await write()
            assert len(calls) == 2
            await _read(service, "user-1")
            assert len(calls) == 3, "a read after a write must reach Google, not the old copy"
            # A read already in flight when the write lands is not kept, and a read after the
            # write does not join it.
            slow = asyncio.ensure_future(_read(service, "user-2"))
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            await service._request(
                user_id="user-2",
                method="PATCH",
                path="/calendars/primary/events/e",
                access="manage",
            )
            await slow
            before = len(calls)
            await _read(service, "user-2")
            assert len(calls) == before + 1

    asyncio.run(scenario())


def test_calendar_execute_replays_confirmed_receipt_idempotently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Duplicate confirm on an already-executed proposal returns HTTP 200 receipt, never 409."""
    plan = {
        "account_id": "default",
        "calendar_id": "primary",
        "connection_binding": list(_Connections().binding),
        "title": "Design Review",
        "start_at": "2026-08-11T04:30:00Z",
        "end_at": "2026-08-11T05:00:00Z",
        "time_zone": "Asia/Kolkata",
        "attendees": [],
        "description": "",
        "location": "",
        "send_updates": True,
        "conflicts": [],
    }

    class _IdempotentStore:
        def __init__(self) -> None:
            self.claimed = False
            self.receipts: dict[tuple[str, str], dict] = {}

        async def purge(self, **_: object) -> None:
            return None

        async def issue(self, **_: object) -> tuple[str, datetime]:
            return "gcal_idempotent_12345678", datetime(2030, 1, 1, tzinfo=UTC)

        async def claim(self, *, user_id: str, proposal_id: str) -> dict | None:
            if self.claimed or user_id != "user-1" or proposal_id != "gcal_idempotent_12345678":
                return None
            self.claimed = True
            return {"action": "create", "plan": copy.deepcopy(plan), "expected_event_etag": None}

        async def finish(self, **_: object) -> None:
            return None

        async def finish_with_receipt(
            self,
            *,
            user_id: str,
            proposal_id: str,
            receipt: dict,
            calendar_event_id: str | None = None,
        ) -> None:
            self.receipts[(user_id, proposal_id)] = copy.deepcopy(receipt)

        async def executed_receipt(self, *, user_id: str, proposal_id: str) -> dict | None:
            stored = self.receipts.get((user_id, proposal_id))
            return copy.deepcopy(stored) if stored else None

        async def forget_executed(self, **_: object) -> None:
            return None

    store = _IdempotentStore()
    service = GoogleCalendarService(connections=_Connections(), proposals=store)
    provider_calls: list[dict] = []

    expected_event_id = booking_event_id("user-1", plan)
    created_payload: dict[str, object] = {}

    async def fake_request(**kwargs: object) -> dict:
        provider_calls.append(dict(kwargs))
        if kwargs["method"] == "GET" and kwargs["path"] == "/calendars/primary/events":
            return {"items": []}
        if kwargs["method"] == "POST":
            created_payload.update(dict(kwargs["payload"]))  # type: ignore[arg-type]
            return {"id": expected_event_id}
        return {
            **created_payload,
            "id": expected_event_id,
            "status": "confirmed",
        }

    monkeypatch.setattr(service, "_request", fake_request)
    first = asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_idempotent_12345678"))
    assert first["status"] == "confirmed"
    assert first["event"]["id"] == expected_event_id
    write_calls = [c for c in provider_calls if c["method"] == "POST"]
    assert len(write_calls) == 1
    calls_after_first = len(provider_calls)

    second = asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_idempotent_12345678"))
    assert second["status"] == "confirmed"
    assert second["alreadyConfirmed"] is True
    assert second["event"]["id"] == expected_event_id
    assert len(provider_calls) == calls_after_first, (
        "duplicate confirm must never trigger a second Google write"
    )

    # Wrong user or unknown proposal still fails closed with 409.
    with pytest.raises(GoogleConnectionError) as wrong_user:
        asyncio.run(service.execute(user_id="other-user", proposal_id="gcal_idempotent_12345678"))
    assert wrong_user.value.status_code == 409

    with pytest.raises(GoogleConnectionError) as unknown:
        asyncio.run(service.execute(user_id="user-1", proposal_id="gcal_missing_proposal"))
    assert unknown.value.status_code == 409
