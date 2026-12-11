"""The shared owner's door for the day of an invitation: signed in, read only, never cached."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth_read_only
from api.routes.one import calendar, calendar_workspace

pytestmark = pytest.mark.usefixtures("shared_hub_owner")

URL = "/api/one/calendar/invitations/day-view"
PAYLOAD = {
    "event_id": "inv",
    "calendar_id": "primary",
    "time_zone": "Asia/Kolkata",
    "date": "2026-12-11",
}


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    return app


def test_the_day_view_needs_a_signed_in_owner_reads_only_and_never_caches(monkeypatch):
    assert TestClient(_app()).post(URL, json=PAYLOAD).status_code in {401, 403}
    seen: list[dict[str, object]] = []

    class _Schedule:
        async def invitation_day_view(self, **kwargs):
            seen.append(kwargs)
            return {"date": kwargs["date"], "you": {}, "people": []}

    monkeypatch.setattr(calendar_workspace, "_selected_schedule", lambda account_id: _Schedule())
    app = _app()
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "owner"
    answered = TestClient(app).post(URL, json=PAYLOAD)
    assert answered.status_code == 200
    assert answered.headers["cache-control"] == "private, no-store"
    assert seen == [{"user_id": "owner", **PAYLOAD, "expected_account_email": None}]
    # Only an exact local day is accepted, and nothing else can ride along: no list of people to
    # ask about, and nothing that turns it into a reply.
    for refused in (
        {"date": "tomorrow"},
        {"date": "11/12/2026"},
        {"date": "2026-12-11T09:00:00"},
        {"emails": ["someone@example.com"]},
        {"response_status": "declined"},
    ):
        assert TestClient(app).post(URL, json={**PAYLOAD, **refused}).status_code == 422
    assert (
        TestClient(app)
        .post(URL, json={k: v for k, v in PAYLOAD.items() if k != "date"})
        .status_code
        == 422
    )
    assert len(seen) == 1
