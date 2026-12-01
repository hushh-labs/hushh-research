"""POST /api/one/calendar/sync: owner-bound, strict, and never a content read."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.routes.one import calendar, calendar_workspace

pytestmark = pytest.mark.usefixtures("shared_hub_owner")

BINDING = ("owner", "calendar", "sub", "at", "generation")


class _Sync:
    instances: list[_Sync] = []

    def __init__(self, *, calendar, db) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []
        _Sync.instances.append(self)

    async def sync(self, **kwargs):
        self.calls.append(("sync", kwargs))
        return {"state": "ready", "changed": 1, "full": False}

    async def changes_since(self, **kwargs):
        self.calls.append(("changes_since", kwargs))
        return {
            "change_seq": 4,
            "changes": [{"event_id": "e", "status": "confirmed"}],
            "complete": True,
        }


def _app(monkeypatch, binding=BINDING) -> FastAPI:
    async def read_binding(**_):
        return binding

    schedule = SimpleNamespace(
        calendar=SimpleNamespace(connections=SimpleNamespace(read_grant_binding=read_binding)),
        db=object(),
    )
    monkeypatch.setattr(calendar_workspace, "_selected_schedule", lambda _account: schedule)
    monkeypatch.setattr("hushh_mcp.services.calendar_sync.CalendarSyncService", _Sync)
    _Sync.instances = []
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "owner"
    return app


def test_sync_requires_authentication() -> None:
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    assert TestClient(app).post("/api/one/calendar/sync", json={}).status_code in {401, 403}


def test_sync_runs_for_the_signed_in_owner_then_names_what_changed(monkeypatch):
    response = TestClient(_app(monkeypatch)).post("/api/one/calendar/sync", json={"since_seq": 3})
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    assert response.json() == {
        "sync": {"state": "ready", "changed": 1, "full": False},
        "change_seq": 4,
        "changes": [{"event_id": "e", "status": "confirmed"}],
        "complete": True,
    }
    (sync,) = _Sync.instances
    assert sync.calls == [
        ("sync", {"user_id": "owner", "calendar_id": "primary", "binding": BINDING}),
        ("changes_since", {"user_id": "owner", "calendar_id": "primary", "since": 3}),
    ]


def test_run_false_only_reads_what_was_already_indexed(monkeypatch):
    response = TestClient(_app(monkeypatch)).post("/api/one/calendar/sync", json={"run": False})
    assert response.status_code == 200 and response.json()["sync"] is None
    assert [name for name, _ in _Sync.instances[0].calls] == ["changes_since"]


def test_an_account_without_a_google_connection_is_told_to_connect_not_synced(monkeypatch):
    response = TestClient(_app(monkeypatch, binding=None)).post("/api/one/calendar/sync", json={})
    assert response.status_code == 403
    assert response.json()["detail"]["reason_code"] == "calendar_not_connected"
    assert not _Sync.instances or not _Sync.instances[0].calls


@pytest.mark.parametrize(
    "body",
    [{"since_seq": -1}, {"user_id": "someone-else"}, {"calendar_id": "other"}, {"run": "yes"}],
)
def test_sync_accepts_only_an_account_a_cursor_and_a_run_flag(monkeypatch, body):
    response = TestClient(_app(monkeypatch)).post("/api/one/calendar/sync", json=body)
    assert response.status_code == 422 and not _Sync.instances
