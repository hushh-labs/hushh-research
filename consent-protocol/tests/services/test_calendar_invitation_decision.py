"""The invitation card's decision: the whole interval on every calendar, read only."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth_read_only
from api.routes.one import calendar, calendar_workspace
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

pytestmark = pytest.mark.usefixtures("shared_hub_owner")

BUSY = {
    "conflicts": [
        {"title": "Client call", "account_id": "work", "account_email": "me@work.example"}
    ],
    "unchecked": [],
    "availability": {
        "state": "busy",
        "complete": True,
        "accounts": [{"account_id": "default", "account_email": "me@example.com", "invited": True}],
        "suggested_openings": [
            {"start_at": "2026-11-26T04:30:00Z", "end_at": "2026-11-26T05:00:00Z"}
        ],
    },
}


def _service(log: list[tuple[str, object]], *, email: str = "me@example.com"):
    service = CalendarScheduleService.__new__(CalendarScheduleService)
    service.calendar = SimpleNamespace(_check_read_binding=AsyncMock())

    async def read_binding(user_id):
        return ("binding",)

    async def event(user_id, event_id, calendar_id, binding, response_status):
        log.append(("event", response_status))
        return {"id": event_id, "etag": "e1"}, {"would": "patch"}, email

    async def availability(**kwargs):
        log.append(("availability", kwargs["suggest"]))
        return BUSY

    service._read_binding = read_binding  # type: ignore[method-assign]
    service._event = event  # type: ignore[method-assign]
    service._invitation_availability = availability  # type: ignore[method-assign]
    return service


async def test_the_decision_checks_every_calendar_and_writes_nothing():
    log: list[tuple[str, object]] = []
    service = _service(log)
    result = await service.invitation_decision(
        user_id="owner", event_id="inv", calendar_id="primary", time_zone="Asia/Kolkata"
    )
    assert result["conflicts"][0]["title"] == "Client call"
    assert result["availability"]["state"] == "busy"
    assert result["availability"]["suggested_openings"][0]["start_at"] == "2026-11-26T04:30:00Z"
    assert result["account_email"] == "me@example.com"
    # It read the invitation as an accept would, asked for openings, and sent no patch or review.
    assert log == [("event", "accepted"), ("availability", True)]
    service.calendar._check_read_binding.assert_awaited_once()


async def test_a_chosen_day_reaches_the_availability_check_whatever_the_original_state():
    seen: dict[str, object] = {}
    service = _service([])

    async def availability(**kwargs):
        seen.update(kwargs)
        return {
            **BUSY,
            "conflicts": [],
            "availability": {"state": "free", "complete": True, "suggested_openings": []},
        }

    service._invitation_availability = availability  # type: ignore[method-assign]
    await service.invitation_decision(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        time_zone="Asia/Kolkata",
        opening_date="2030-10-14",
    )
    assert seen["opening_date"] == "2030-10-14"
    # Without a chosen day the decision asks for the next openings exactly as before.
    await service.invitation_decision(
        user_id="owner", event_id="inv", calendar_id="primary", time_zone="UTC"
    )
    assert seen["opening_date"] is None


async def test_the_decision_refuses_another_account_than_the_one_on_screen():
    service = _service([], email="someone-else@example.com")
    with pytest.raises(GoogleConnectionError):
        await service.invitation_decision(
            user_id="owner",
            event_id="inv",
            calendar_id="primary",
            time_zone="UTC",
            expected_account_email="me@example.com",
        )


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    return app


_PAYLOAD = {"event_id": "inv", "calendar_id": "primary", "time_zone": "Asia/Kolkata"}


def test_the_decision_route_needs_a_signed_in_owner_and_never_caches(monkeypatch):
    assert TestClient(_app()).post(
        "/api/one/calendar/invitations/decision", json=_PAYLOAD
    ).status_code in {401, 403}
    seen: list[dict[str, object]] = []

    class _Schedule:
        async def invitation_decision(self, **kwargs):
            seen.append(kwargs)
            return {"availability": {"state": "free"}, "conflicts": []}

    monkeypatch.setattr(calendar_workspace, "_selected_schedule", lambda account_id: _Schedule())
    app = _app()
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "owner"
    response = TestClient(app).post("/api/one/calendar/invitations/decision", json=_PAYLOAD)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert seen == [
        {"user_id": "owner", **_PAYLOAD, "expected_account_email": None, "opening_date": None}
    ]
    # A chosen day is passed on as sent; only an exact local day is accepted.
    TestClient(app).post(
        "/api/one/calendar/invitations/decision", json={**_PAYLOAD, "opening_date": "2030-10-14"}
    )
    assert seen[-1]["opening_date"] == "2030-10-14"
    for invalid in ("tomorrow", "2030-10-14T09:00:00", "14/10/2030"):
        refused = TestClient(app).post(
            "/api/one/calendar/invitations/decision", json={**_PAYLOAD, "opening_date": invalid}
        )
        assert refused.status_code == 422
    assert len(seen) == 2
    # Nothing the route accepts can turn it into a reply.
    bad = TestClient(app).post(
        "/api/one/calendar/invitations/decision", json={**_PAYLOAD, "response_status": "accepted"}
    )
    assert bad.status_code == 422
