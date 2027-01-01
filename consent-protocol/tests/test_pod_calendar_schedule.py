"""Schedule and Free time for a private Google custody: owner HTTP, the agent's own Google login."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.routes.one import pod_calendar_schedule, pod_session, pod_turn
from hushh_mcp.services.pod_consent_client import ConsentVerdict
from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX, SCOPE_PKM_READ
from tests import pod_connector_harness as h

TODAY = "/api/one/pod/calendar/schedule/today"
FREE = "/api/one/pod/calendar/schedule/availability"
EVENT = "/api/one/pod/calendar/schedule/event"
LIST_SCOPE = h.G + "calendar.calendarlist.readonly"
OWNER_CALENDAR = "owner@example.com"
# A day well ahead of the clock: availability never offers a past minute, so a
# fixed calendar date would eventually turn this suite red.
DAY = (datetime.now(UTC) + timedelta(days=30)).date().isoformat()
HEADERS = {"Authorization": "Bearer owner-fixture"}


def _serve(monkeypatch, tmp_path, scopes, extra=None):
    log, tokens, google = h.install(
        monkeypatch,
        tmp_path,
        connectors={"calendar": h.credential("calendar", scopes), **(extra or {})},
    )
    state = {"revoked": False, "held": True, "owner": h.OWNER_UID}
    claims = {"role": "app", "scopes": [SCOPE_PKM_READ]}

    async def verify(_token, **_kwargs):
        return ConsentVerdict(
            not state["revoked"], True, state["owner"], h.OWNER_HUSHH, SCOPE_PKM_READ
        )

    async def held():
        if not state["held"]:
            raise HTTPException(409, "fenced")

    authority = SimpleNamespace(
        require_held=held,
        local_token=lambda _c: LOCAL_TOKEN_PREFIX + "fixture",
        local_verifier=lambda _c: verify,
    )

    def verified(authorization, *, role, scope):
        assert role == "app" and scope == SCOPE_PKM_READ
        if authorization != "Bearer owner-fixture":
            raise HTTPException(401, "owner session required")
        return authority, claims

    monkeypatch.setattr(pod_turn, "pod_turn_enabled", lambda: True)
    monkeypatch.setattr(pod_session, "verified_session", verified)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_session_authority.active_session_authority", lambda: authority
    )
    google.on(
        "GET",
        f"{h.CALENDAR}/users/me/calendarList",
        {
            "items": [
                {
                    "id": OWNER_CALENDAR,
                    "summary": "Owner",
                    "primary": True,
                    "accessRole": "owner",
                    "timeZone": "UTC",
                    "backgroundColor": "#9fe1e7",
                    "foregroundColor": "#000000",
                    "location": "private address",
                }
            ]
        },
    )
    app = FastAPI()
    app.include_router(pod_calendar_schedule.router)
    return SimpleNamespace(
        client=TestClient(app), google=google, tokens=tokens, state=state, claims=claims
    )


@pytest.fixture
def owner_app(monkeypatch, tmp_path):
    served = _serve(monkeypatch, tmp_path, (*h.SCOPES["calendar"], LIST_SCOPE))
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()


SECOND = "ab" * 16


@pytest.fixture
def two_accounts(monkeypatch, tmp_path):
    scopes = (*h.SCOPES["calendar"], LIST_SCOPE)
    second = h.credential(
        "calendar",
        scopes,
        credential_id="22222222-3333-4444-8555-666666666666",
        account_id=SECOND,
        subject="google-sub-2",
    )
    served = _serve(monkeypatch, tmp_path, scopes, {f"calendar:{SECOND}": second})
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()


@pytest.fixture
def no_list_grant(monkeypatch, tmp_path):
    served = _serve(monkeypatch, tmp_path, h.SCOPES["calendar"])
    try:
        with served.client:
            yield served
    finally:
        h.uninstall()


def _event(identity="event-1", hour=10):
    return {
        "id": identity,
        "summary": "Planning meeting",
        "status": "confirmed",
        "start": {"dateTime": f"{DAY}T{hour:02d}:00:00Z"},
        "end": {"dateTime": f"{DAY}T{hour:02d}:30:00Z"},
        "description": "private meeting body",
        "location": "private address",
        "attendees": [{"email": "private@example.com"}],
        "organizer": {"email": "organizer@example.com"},
        "htmlLink": "https://calendar.google.com/private-link",
        "hangoutLink": "https://meet.google.com/abc-defg-hij",
    }


def _post(app, path, body):
    return app.client.post(path, json=body, headers=HEADERS)


def test_today_returns_the_owners_day_with_allowlisted_fields_only(owner_app):
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()], "timeZone": "UTC"}
    )
    response = _post(owner_app, TODAY, {"date": DAY, "time_zone": "UTC"})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    body = response.json()
    assert body["date"] == DAY and body["time_zone"] == "UTC"
    (event,) = body["events"]
    assert event["title"] == "Planning meeting"
    assert event["start"]["dateTime"].startswith(f"{DAY}T10:00") and event["calendar_id"]
    assert len(event["id"]) == 64 and event["conference_url"].startswith("https://meet.google.com/")
    assert body["calendars"][0]["id"] == OWNER_CALENDAR and body["calendar_options"]
    for private in [
        "private meeting body",
        "private address",
        "private@example.com",
        "organizer@example.com",
        "calendar.google.com/private-link",
        "event-1",
    ]:
        assert private not in response.text
    assert owner_app.tokens.asks and all(
        service == "calendar" for service, _ in owner_app.tokens.asks
    )


def test_today_without_the_calendar_list_grant_asks_for_permission_not_a_new_login(no_list_grant):
    response = _post(no_list_grant, TODAY, {"date": DAY, "time_zone": "UTC"})
    assert response.status_code in {403, 409}, response.text
    detail = response.json()["detail"]
    assert detail["reason_code"].startswith("calendar_") and "list" in detail["reason_code"]
    assert response.headers["cache-control"] == "private, no-store"


def test_free_time_returns_windows_and_never_event_content(owner_app):
    def busy(_request):
        return {
            "calendars": {
                OWNER_CALENDAR: {"busy": [{"start": f"{DAY}T10:00:00Z", "end": f"{DAY}T10:30:00Z"}]}
            }
        }

    owner_app.google.on("POST", f"{h.CALENDAR}/freeBusy", busy)
    response = _post(owner_app, FREE, {"date": DAY, "time_zone": "UTC", "duration_minutes": 30})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["requested_duration_minutes"] == 30 and body["full_count"] == 2
    assert [w["start_at"] for w in body["windows"]] == [f"{DAY}T00:00:00Z", f"{DAY}T10:30:00Z"]
    assert body["time_min"].startswith(DAY) and body["calendars"][0]["id"] == OWNER_CALENDAR
    assert set(body) == {
        "windows",
        "full_count",
        "requested_duration_minutes",
        "calendars",
        "calendar_options",
        "date",
        "time_zone",
        "time_min",
        "time_max",
    }
    assert "private address" not in response.text and "location" not in response.text


def test_free_time_never_reports_free_when_a_calendar_cannot_be_read(owner_app):
    owner_app.google.on(
        "POST",
        f"{h.CALENDAR}/freeBusy",
        {
            "calendars": {
                OWNER_CALENDAR: {"errors": [{"domain": "global", "reason": "notFound"}], "busy": []}
            }
        },
    )
    response = _post(owner_app, FREE, {"date": DAY, "time_zone": "UTC", "duration_minutes": 30})
    assert response.status_code >= 400, response.text
    assert "windows" not in response.json()


@pytest.mark.parametrize("path", [TODAY, FREE, EVENT])
@pytest.mark.parametrize(
    "headers", [{}, {"X-Consent-Token": "hub-token"}, {"Authorization": "Bearer foreign"}]
)
def test_schedule_refuses_non_owner_before_reading_the_body_or_google(owner_app, path, headers):
    response = owner_app.client.post(path, content="{", headers=headers)
    assert response.status_code in {401, 403}
    assert owner_app.tokens.asks == [] and owner_app.google.requests == []


@pytest.mark.parametrize("path", [TODAY, FREE, EVENT])
@pytest.mark.parametrize("kind", ["device", "status", "foreign", "fenced"])
def test_schedule_refuses_wrong_role_scope_owner_or_incarnation(owner_app, path, kind):
    if kind == "device":
        owner_app.claims["role"] = "device"
    elif kind == "status":
        owner_app.claims["scopes"] = ["pod.status"]
    elif kind == "foreign":
        owner_app.state["owner"] = "different-owner"
    else:
        owner_app.state["held"] = False
    response = _post(owner_app, path, {"date": DAY, "time_zone": "UTC"})
    assert response.status_code in {401, 403, 409}
    assert response.headers["cache-control"] == "private, no-store"
    assert owner_app.google.requests == []


@pytest.mark.parametrize("path", [TODAY, FREE])
@pytest.mark.parametrize(
    "body",
    [
        {"date": DAY, "time_zone": "UTC", "account_id": "someone-else"},
        {"date": DAY, "time_zone": "UTC", "user_id": "uid-other"},
        {"date": "2026-1-1", "time_zone": "UTC"},
        {"date": DAY},
    ],
)
def test_schedule_rejects_selectors_and_malformed_windows_without_echo(owner_app, path, body):
    response = _post(owner_app, path, body)
    assert response.status_code == 422
    assert "someone-else" not in response.text and "uid-other" not in response.text
    assert owner_app.google.requests == []


def test_schedule_rejects_an_oversized_body_before_parsing(owner_app):
    response = owner_app.client.post(TODAY, content=b"x" * 5000, headers=HEADERS)
    assert response.status_code == 413
    assert owner_app.google.requests == []


def test_range_read_carries_identity_without_provider_ids_or_guest_addresses(owner_app):
    recurring = {
        **_event("occurrence-1"),
        "recurringEventId": "series-1",
        "attendees": [
            {"email": "me@example.com", "self": True, "responseStatus": "declined"},
            {"email": "private@example.com", "responseStatus": "accepted"},
        ],
    }
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [recurring], "timeZone": "UTC"}
    )
    through = (datetime.fromisoformat(DAY) + timedelta(days=6)).date().isoformat()
    response = _post(owner_app, TODAY, {"date": DAY, "through": through, "time_zone": "UTC"})
    assert response.status_code == 200, response.text
    (event,) = response.json()["events"]
    assert response.json()["through"] == through
    assert len(event["recurring_event_id"]) == 64 and event["self_response"] == "declined"
    assert event["attendee_count"] == 2
    # The invitation can still be answered from the day.
    assert event["can_decline"] is True
    for private in ["series-1", "occurrence-1", "private@example.com", "me@example.com"]:
        assert private not in response.text


def test_shared_calendar_uses_the_invited_accounts_reply_on_schedule_and_detail(owner_app):
    login = replace(
        h.credential("calendar", (*h.SCOPES["calendar"], LIST_SCOPE)), account_email=OWNER_CALENDAR
    )
    h.store.set_active_connector_credentials({"calendar": login})
    google = owner_app.google
    google.on(
        "GET",
        f"{h.CALENDAR}/users/me/calendarList",
        {"items": [{"id": "shared", "accessRole": "reader", "timeZone": "UTC"}]},
    )
    source = {"email": "teammate@example.com", "self": True, "responseStatus": "declined"}
    owner = {"email": OWNER_CALENDAR.upper(), "responseStatus": "accepted"}
    invited = {**_event("invited"), "attendees": [source, owner]}
    other = {**_event("other", 11), "attendees": [source]}
    events = f"{h.CALENDAR}/calendars/shared/events"
    google.on("GET", events, {"items": [invited, other], "timeZone": "UTC"})
    google.on("GET", f"{events}/invited", invited)

    window = {"date": DAY, "time_zone": "UTC"}
    day = _post(owner_app, TODAY, window)
    assert day.status_code == 200, day.text
    mine, unrelated = day.json()["events"]
    assert mine["self_response"] == "accepted"
    assert "self_response" not in unrelated
    assert source["email"] not in day.text and owner["email"] not in day.text

    detail = _post(owner_app, EVENT, {**window, "id": mine["id"]})
    assert detail.status_code == 200, detail.text
    assert detail.json()["event"]["self_response"] == "accepted"
    guests = detail.json()["detail"]["attendees"]
    assert [guest["email"] for guest in guests if guest.get("self")] == [owner["email"]]


@pytest.mark.parametrize("span", [-1, 42])
def test_range_read_refuses_inverted_or_oversized_windows(owner_app, span):
    through = (datetime.fromisoformat(DAY) + timedelta(days=span)).date().isoformat()
    response = _post(owner_app, TODAY, {"date": DAY, "through": through, "time_zone": "UTC"})
    assert response.status_code == 422 and owner_app.google.requests == []


def _digest(owner_app):
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()], "timeZone": "UTC"}
    )
    return _post(owner_app, TODAY, {"date": DAY, "time_zone": "UTC"}).json()["events"][0]["id"]


def test_event_detail_opens_only_a_meeting_the_day_read_named(owner_app):
    digest = _digest(owner_app)
    response = _post(owner_app, EVENT, {"id": digest, "date": DAY, "time_zone": "UTC"})
    assert response.status_code == 200, response.text
    detail = response.json()["detail"]
    assert (
        detail["description"] == "private meeting body"
        and detail["organizer"]["email"] == "organizer@example.com"
    )
    assert [a["email"] for a in detail["attendees"]] == ["private@example.com"]
    assert detail["html_link"].startswith("https://calendar.google.com/")
    assert response.headers["cache-control"] == "private, no-store"
    # A digest the day never showed, or a provider id, is not an address.
    unknown = _post(owner_app, EVENT, {"id": "0" * 64, "date": DAY, "time_zone": "UTC"})
    assert unknown.status_code == 404
    assert (
        _post(owner_app, EVENT, {"id": "event-1", "date": DAY, "time_zone": "UTC"}).status_code
        == 422
    )


def test_event_detail_drops_unsafe_links(owner_app):
    unsafe = {**_event(), "htmlLink": "http://calendar.google.com/x", "hangoutLink": None}
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [unsafe], "timeZone": "UTC"}
    )
    digest = _post(owner_app, TODAY, {"date": DAY, "time_zone": "UTC"}).json()["events"][0]["id"]
    detail = _post(owner_app, EVENT, {"id": digest, "date": DAY, "time_zone": "UTC"}).json()[
        "detail"
    ]
    assert detail["html_link"] is None and detail["conference_url"] is None


def test_today_reads_the_named_account_on_its_own_login(two_accounts):
    two_accounts.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()], "timeZone": "UTC"}
    )
    primary = _post(two_accounts, TODAY, {"date": DAY, "time_zone": "UTC"})
    second = _post(two_accounts, TODAY, {"date": DAY, "time_zone": "UTC", "account_id": SECOND})
    assert primary.status_code == 200 and second.status_code == 200, second.text
    # The second account's token is requested by its own slot; the primary's never is.
    assert SECOND in two_accounts.tokens.account_asks and "" in two_accounts.tokens.account_asks
    # An event's identity is keyed by the account that read it, so the same provider event differs.
    assert primary.json()["events"][0]["id"] != second.json()["events"][0]["id"]


@pytest.mark.parametrize("path", [TODAY, FREE, EVENT])
@pytest.mark.parametrize("account", ["cd" * 16, "../x", "AB" * 16, "ab" * 15, "all"])
def test_schedule_never_falls_back_to_the_primary_for_an_unheld_or_malformed_account(
    two_accounts, path, account
):
    body = {"date": DAY, "time_zone": "UTC", "account_id": account}
    if path == EVENT:
        body["id"] = "a" * 64
    response = _post(two_accounts, path, body)
    assert response.status_code in {409, 422}, response.text
    assert two_accounts.tokens.asks == [] and two_accounts.google.requests == []


def test_hub_brokered_24char_account_id_is_validated_by_schedule_models():
    from api.routes.one.pod_calendar_schedule import FreeTime, ScheduleDay

    brokered_id = "AbCdEfGhIjKlMnOpQrStUv-_"
    assert ScheduleDay(date=DAY, time_zone="UTC", account_id=brokered_id).account_id == brokered_id
    assert FreeTime(date=DAY, time_zone="UTC", account_id=brokered_id).account_id == brokered_id


def test_pod_schedule_today_requests_hidden_invitations(owner_app):
    owner_app.google.on(
        "GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()], "timeZone": "UTC"}
    )
    response = _post(owner_app, TODAY, {"date": DAY, "time_zone": "UTC"})
    assert response.status_code == 200, response.text
    event_calls = [req for req in owner_app.google.requests if "/events" in str(req.url)]
    assert event_calls and any(
        req.url.params.get("showHiddenInvitations") == "true" for req in event_calls
    )


@pytest.mark.parametrize("path", [TODAY, FREE])
def test_read_only_schedule_requires_both_cached_calendar_scopes(owner_app, monkeypatch, path):
    from unittest.mock import AsyncMock, Mock

    from hushh_mcp.services import pod_connector_credentials as store
    from hushh_mcp.services import pod_connector_tokens as tokens
    from hushh_mcp.services import pod_memory_service

    path = path.replace("/pod/", "/pod/read-only/")
    body = {"date": DAY, "time_zone": "UTC"}
    if path.endswith("availability"):
        body["duration_minutes"] = 30
    source = tokens.PodGoogleTokenSource(clock=lambda: 100)
    refresh = AsyncMock(side_effect=AssertionError("must not renew"))
    monkeypatch.setattr(source, "_refresh", refresh)
    monkeypatch.setattr(tokens, "_SOURCE", source)
    held = store.active_connector_account("calendar", "")
    owner_app.google.on("GET", f"{h.CALENDAR}/calendars/primary/events", {"items": [_event()]})
    owner_app.google.on(
        "POST", f"{h.CALENDAR}/freeBusy", {"calendars": {OWNER_CALENDAR: {"busy": []}}}
    )
    assert _post(owner_app, path, body).status_code == 503
    assert not owner_app.google.requests
    for level in ("read_calendar_list", "read"):
        scopes = tokens.required_scopes("calendar", level, held.granted_scopes)
        source._cache["calendar", scopes] = (held.credential_id, held.generation, "warm", 500)
    response = _post(owner_app, path, body)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert owner_app.google.requests
    refresh.assert_not_called()

    # The local projection can become unreadable while Google is answering.
    # Binding rechecks must refuse instead of recovering through key custody.
    resolve_log = Mock(side_effect=AssertionError("must not resolve custody"))
    monkeypatch.setattr(pod_memory_service, "_resolve_log", resolve_log)

    def fail_projection(_request):
        monkeypatch.setattr(store, "_LOAD_FAILED", True)
        return {"items": []}

    owner_app.google.on("GET", f"{h.CALENDAR}/users/me/calendarList", fail_projection)
    assert _post(owner_app, path, body).status_code == 503
    resolve_log.assert_not_called()
    refresh.assert_not_called()
