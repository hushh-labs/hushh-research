"""Hold routes: owner-bound, strict bodies, and a withdrawal that waits for Google."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.routes.one import calendar, calendar_workspace
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

pytestmark = pytest.mark.usefixtures("shared_hub_owner")

HOLD_ID = "a" * 32
BINDING = ("owner", "calendar", "sub", "at", "generation")


def _app(monkeypatch, *, holds) -> FastAPI:
    calendar_double = SimpleNamespace(connections=SimpleNamespace(read_grant_binding=_binding))
    monkeypatch.setattr(
        calendar_workspace, "_holds", lambda account_id: (calendar_double, holds(account_id))
    )
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "owner"
    return app


async def _binding(**_: object):
    return BINDING


class _Holds:
    def __init__(self, account_id: str) -> None:
        self.account_id = account_id
        self.calls: list[tuple[str, dict[str, object]]] = []
        self.release_error: Exception | None = None

    async def reconcile(self, **kwargs: object):
        self.calls.append(("reconcile", kwargs))
        return [{"hold_id": HOLD_ID, "state": "active"}]

    async def release(self, **kwargs: object):
        self.calls.append(("release", kwargs))
        if self.release_error:
            raise self.release_error
        return {"hold_id": HOLD_ID, "state": "releasing"}


@pytest.mark.parametrize(
    ("path", "payload"),
    [("/holds", {}), ("/holds/release", {"hold_id": HOLD_ID})],
)
def test_holds_require_authentication(path: str, payload: dict) -> None:
    app = FastAPI()
    app.include_router(calendar.router)
    app.include_router(calendar_workspace.router)
    assert TestClient(app).post("/api/one/calendar" + path, json=payload).status_code in {401, 403}


def test_listing_reconciles_for_the_signed_in_owner_and_names_the_hold_length(monkeypatch):
    made: list[_Holds] = []

    def holds(account_id: str) -> _Holds:
        made.append(_Holds(account_id))
        return made[-1]

    response = TestClient(_app(monkeypatch, holds=holds)).post(
        "/api/one/calendar/holds", json={"account_id": "work"}
    )
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    assert response.json() == {
        "holds": [{"hold_id": HOLD_ID, "state": "active"}],
        "hold_hours": 24,
        "enabled": True,
    }
    (call,) = made
    assert call.account_id == "work"
    assert call.calls == [("reconcile", {"user_id": "owner", "binding": BINDING})]


def test_withdrawing_is_for_the_signed_in_owner_and_reports_pending_until_google_confirms(
    monkeypatch,
):
    made: list[_Holds] = []

    def holds(account_id: str) -> _Holds:
        made.append(_Holds(account_id))
        return made[-1]

    response = TestClient(_app(monkeypatch, holds=holds)).post(
        "/api/one/calendar/holds/release", json={"hold_id": HOLD_ID}
    )
    assert response.status_code == 200
    assert response.json() == {"hold": {"hold_id": HOLD_ID, "state": "releasing"}}
    assert made[0].calls == [
        (
            "release",
            {"user_id": "owner", "hold_id": HOLD_ID, "reason": "withdrawn", "binding": BINDING},
        )
    ]


def test_a_hold_that_is_not_the_owners_is_a_not_found_not_a_leak(monkeypatch):
    def holds(account_id: str) -> _Holds:
        double = _Holds(account_id)
        double.release_error = GoogleConnectionError(
            "This hold was not found.", status_code=404, reason_code="calendar_hold_not_found"
        )
        return double

    response = TestClient(_app(monkeypatch, holds=holds)).post(
        "/api/one/calendar/holds/release", json={"hold_id": HOLD_ID}
    )
    assert response.status_code == 404
    assert response.json()["detail"]["reason_code"] == "calendar_hold_not_found"


@pytest.mark.parametrize(
    "body",
    [
        {"hold_id": "short"},
        {"hold_id": "A" * 32},
        {"hold_id": HOLD_ID, "user_id": "someone-else"},
        {"hold_id": HOLD_ID, "reason": "expired"},
    ],
)
def test_release_accepts_only_a_hold_id_and_an_account(monkeypatch, body):
    def holds(_account_id: str):
        raise AssertionError("an invalid body reached the hold service")

    response = TestClient(_app(monkeypatch, holds=holds)).post(
        "/api/one/calendar/holds/release", json=body
    )
    assert response.status_code == 422
