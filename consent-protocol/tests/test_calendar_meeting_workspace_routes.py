"""The shared hub's meeting workspace and Schedule brief: owner only, exact targets, no invented reads."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import calendar, calendar_workspace
from hushh_mcp.services.calendar_schedule_brief import BriefUnavailable

pytestmark = pytest.mark.usefixtures("shared_hub_owner")

SELECTION = {
    "account_id": "work",
    "calendar_id": "primary",
    "event_id": "evt-today",
    "occurrence_id": "o" * 64,
    "expected_grant": "g" * 64,
    "date": "2026-11-25",
    "time_zone": "UTC",
}
FACTS = {
    "date": "2026-11-25",
    "time_zone": "UTC",
    "meetings": [{"ref": "m1", "title": "Weekly sync", "phase": "upcoming"}],
    "overlaps": [],
    "tasks": [],
    "prep_sources": [
        {
            "meeting_ref": "m1",
            "source_date": "2026-11-24",
            "account_id": "work",
            "calendar_id": "primary",
            "event_id": "evt-yesterday",
        },
        {"meeting_ref": "m1", "source_date": "2026-11-23"},
    ],
}


def _app(monkeypatch) -> FastAPI:
    async def admitted(*_args, **_kwargs):
        return "hussh_pods"

    monkeypatch.setattr(calendar_workspace, "admit_hub_content", admitted)
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    app.dependency_overrides[calendar_workspace.hub_content_firebase_read_only] = lambda: "owner"
    return app


@pytest.mark.parametrize(
    ("path", "payload"),
    [("/meetings/workspace", SELECTION), ("/schedule/brief", FACTS)],
)
def test_both_routes_refuse_a_caller_without_a_session(path, payload) -> None:
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    assert TestClient(app).post("/api/one/calendar" + path, json=payload).status_code in {401, 403}


def test_the_workspace_reads_the_exact_occurrence_and_only_earlier_ones_of_the_same_account(
    monkeypatch,
) -> None:
    seen = {}

    async def build(**options):
        seen.update(options)
        return {"has_notes": False, "earlier_dates": [], "original": None, "developments": None}

    monkeypatch.setattr("hushh_mcp.services.calendar_meeting_workspace.build_workspace", build)
    monkeypatch.setattr(
        calendar_workspace, "_artifacts", lambda account_id="default": f"artifacts:{account_id}"
    )
    body = {
        **SELECTION,
        "earlier": [
            {
                "account_id": "work",
                "calendar_id": "primary",
                "event_id": "evt-1",
                "date": "2026-11-24",
                "time_zone": "UTC",
            },
            {
                "account_id": "other",
                "calendar_id": "primary",
                "event_id": "evt-2",
                "date": "2026-11-23",
                "time_zone": "UTC",
            },
        ],
        "known": [{"ref": "task-1", "text": "Send invites"}],
    }
    response = TestClient(_app(monkeypatch)).post("/api/one/calendar/meetings/workspace", json=body)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert (
        seen["owner_id"] == "owner"
        and seen["account_id"] == "work"
        and seen["artifacts"] == "artifacts:work"
    )
    assert seen["current"].event_id == "evt-today" and seen["current"].expected_grant == "g" * 64
    # An earlier occurrence on another account is never read under this account's grant.
    assert [target.event_id for target in seen["earlier"]] == ["evt-1"]
    assert (
        seen["known"] == [{"ref": "task-1", "text": "Send invites"}]
        and seen["include_text"] is False
    )


def test_the_workspace_rejects_an_oversized_comparison(monkeypatch) -> None:
    app = TestClient(_app(monkeypatch))
    too_many = [
        {
            "account_id": "work",
            "calendar_id": "p",
            "event_id": f"e{i}",
            "date": "2026-11-24",
            "time_zone": "UTC",
        }
        for i in range(3)
    ]
    assert (
        app.post(
            "/api/one/calendar/meetings/workspace", json={**SELECTION, "earlier": too_many}
        ).status_code
        == 422
    )


def test_the_brief_reads_prep_notes_only_for_exactly_named_occurrences_and_reports_an_unavailable_model(
    monkeypatch,
) -> None:
    read = []

    async def notes(artifacts, **options):
        read.append((artifacts, options["target"].event_id))
        return None

    async def down(*_args, **_kwargs):
        raise BriefUnavailable("model down")

    monkeypatch.setattr("hushh_mcp.services.calendar_meeting_workspace.prep_notes", notes)
    monkeypatch.setattr("hushh_mcp.services.calendar_schedule_brief.compose_brief", down)
    monkeypatch.setattr(
        calendar_workspace, "_artifacts", lambda account_id="default": f"artifacts:{account_id}"
    )
    response = TestClient(_app(monkeypatch)).post("/api/one/calendar/schedule/brief", json=FACTS)
    assert response.status_code == 503
    # The second prep source named no exact event, so it is skipped rather than guessed.
    assert read == [("artifacts:work", "evt-yesterday")]
