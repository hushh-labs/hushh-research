"""Schedule and Free time for a private Google custody: owner HTTP, the agent's own Google login."""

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
LIST_SCOPE = h.G + "calendar.calendarlist.readonly"
OWNER_CALENDAR = "owner@example.com"
# A day well ahead of the clock: availability never offers a past minute, so a
# fixed calendar date would eventually turn this suite red.
DAY = (datetime.now(UTC) + timedelta(days=30)).date().isoformat()
HEADERS = {"Authorization": "Bearer owner-fixture"}


def _serve(monkeypatch, tmp_path, scopes):
    log, tokens, google = h.install(
        monkeypatch, tmp_path, connectors={"calendar": h.credential("calendar", scopes)}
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


@pytest.mark.parametrize("path", [TODAY, FREE])
@pytest.mark.parametrize(
    "headers", [{}, {"X-Consent-Token": "hub-token"}, {"Authorization": "Bearer foreign"}]
)
def test_schedule_refuses_non_owner_before_reading_the_body_or_google(owner_app, path, headers):
    response = owner_app.client.post(path, content="{", headers=headers)
    assert response.status_code in {401, 403}
    assert owner_app.tokens.asks == [] and owner_app.google.requests == []


@pytest.mark.parametrize("path", [TODAY, FREE])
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
