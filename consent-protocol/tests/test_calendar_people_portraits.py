"""Hussh names and photos for a meeting's guests.

A photo is attached to the address a person signs in with today, never to one a saved
list still holds. A private agent's owner sends no calendar address to get theirs.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.routes.one import calendar_workspace
from hushh_mcp.services import calendar_directory_portraits as portraits
from hushh_mcp.services import connections_service
from hushh_mcp.services.owner_placement_guard import hub_content_firebase_read_only


def _row(user_id: str, email: str, name: str = "Maya", photo: str | None = "https://p/1") -> dict:
    return {"userId": user_id, "email": email, "displayName": name, "photoUrl": photo}


async def test_connections_are_keyed_by_todays_verified_address(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rows = [
        _row("changed", "old@example.com"),
        _row("unverified", "lin@example.com", "Lin"),
        _row("twin-one", "twin@example.com"),
        _row("twin-two", "twin@example.com"),
        _row("blank", "blank@example.com", name="", photo=None),
    ]

    class Connections:
        def list_connections(self, user_id: str) -> list[dict[str, Any]]:
            assert user_id == "owner"
            return rows

    monkeypatch.setattr(connections_service, "ConnectionsService", Connections)
    monkeypatch.setattr(
        portraits,
        "verified_directory_emails",
        lambda _ids: {
            "changed": "new@example.com",
            "twin-one": "twin@example.com",
            "twin-two": "twin@example.com",
            "blank": "blank@example.com",
        },
    )

    assert await portraits.calendar_connection_portraits("owner") == {
        "new@example.com": {"userId": "changed", "displayName": "Maya", "photoUrl": "https://p/1"}
    }


def _client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    app = FastAPI()
    app.include_router(calendar_workspace.router)
    for dependency in calendar_workspace.router.dependencies:
        app.dependency_overrides[dependency.dependency] = lambda: None
    app.dependency_overrides[hub_content_firebase_read_only] = lambda: "owner"
    app.dependency_overrides[require_firebase_auth] = lambda: "owner"
    return TestClient(app)


def test_guest_lookup_asks_only_about_the_addresses_sent(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[tuple[str, object]] = []

    async def lookup(*, owner_user_id: str, events: object) -> dict:
        asked.append((owner_user_id, events))
        return {"maya@example.com": {"userId": "m", "displayName": "Maya", "photoUrl": None}}

    monkeypatch.setattr(calendar_workspace, "calendar_directory_portraits", lookup)
    client = _client(monkeypatch)

    found = client.post("/api/one/calendar/people/lookup", json={"emails": ["maya@example.com"]})
    assert found.status_code == 200, found.text
    assert found.json()["people"]["maya@example.com"]["userId"] == "m"
    assert found.headers["cache-control"] == "private, no-store"
    assert asked == [("owner", [{"attendees": [{"email": "maya@example.com"}]}])]

    too_many = [f"guest{index}@example.com" for index in range(101)]
    assert (
        client.post("/api/one/calendar/people/lookup", json={"emails": too_many}).status_code == 422
    )
    assert len(asked) == 1


def test_private_agent_route_takes_no_calendar_data(monkeypatch: pytest.MonkeyPatch) -> None:
    async def mine(owner_user_id: str) -> dict:
        return {"lin@example.com": {"userId": "l", "displayName": "Lin", "photoUrl": None}}

    monkeypatch.setattr(calendar_workspace, "calendar_connection_portraits", mine)

    found = _client(monkeypatch).post("/api/one/calendar/people/connections", json={})
    assert found.status_code == 200, found.text
    assert list(found.json()["people"]) == ["lin@example.com"]
