"""Clearing History hides finished entries for the signed-in owner only."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, Mock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.routes import consent as consent_routes
from hushh_mcp.services import consent_center_service as center_module
from hushh_mcp.services.consent_center_service import ConsentCenterService
from hushh_mcp.services.consent_history_clear import drop_cleared_entries
from hushh_mcp.services.marketplace_center_contributor import MarketplaceCenterContributor
from hushh_mcp.services.one_location_center_contributor import OneLocationCenterContributor

CLEARED = datetime(2026, 12, 1, tzinfo=UTC)
MARK = int(CLEARED.timestamp() * 1000)
BEFORE, AFTER = MARK - 1000, MARK + 1000


def row(number, action, issued_at, expires_at=None, scope="attr.food.*", **extra):
    return {
        "id": str(number),
        "action": action,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "agent_id": "developer:app",
        "scope": scope,
        "request_id": "request",
        "metadata": None,
        **extra,
    }


def service(rows, hide=True):
    result = ConsentCenterService.__new__(ConsentCenterService)
    result._hide_cleared_history, result._cleared_at_task = hide, None
    result._skip_summary_hydration = True
    result._owned_user_identifiers = AsyncMock(return_value=["owner"])
    result._consent_db = Mock(get_audit_log=AsyncMock(return_value={"items": rows}))
    return result


async def visible(rows, mark=CLEARED, hide=True):
    with patch.object(center_module, "load_cleared_at", Mock(side_effect=[mark])) as load:
        entries = await service(rows, hide)._load_investor_previous_entries("owner")
    assert load.call_args_list == ([(("owner",),)] if hide else [])
    return [entry["id"] for entry in entries]


@pytest.mark.parametrize(
    ("rows", "hidden"),
    [
        ([row(1, "REVOKED", BEFORE)], True),
        ([row(1, "CONSENT_DENIED", BEFORE)], True),
        ([row(1, "TIMEOUT", BEFORE)], True),
        ([row(1, "POD_ACCESS_DENIED", BEFORE)], True),
        ([row(1, "CONSENT_GRANTED", BEFORE - 9, BEFORE)], True),
        # Ended after the clear, or not known to have ended.
        ([row(1, "REVOKED", AFTER)], False),
        ([row(1, "CONSENT_GRANTED", BEFORE, AFTER)], False),
        ([row(1, "CONSENT_GRANTED", BEFORE)], False),
        ([row(1, "REQUESTED", BEFORE)], False),
        ([row(1, "CONSENT_PAID_FUNDED", BEFORE)], False),
        ([row(1, "EXPORT_READ", BEFORE)], False),
        # The whole trail goes together, by its newest event.
        ([row(2, "REVOKED", BEFORE), row(1, "CONSENT_GRANTED", BEFORE - 9, AFTER)], True),
        ([row(2, "EXPORT_READ", BEFORE), row(1, "CONSENT_GRANTED", BEFORE - 9, AFTER)], False),
        ([row(2, "CONSENT_GRANTED", AFTER, AFTER), row(1, "REVOKED", BEFORE)], False),
    ],
)
async def test_a_trail_is_hidden_only_when_it_ended_by_the_clear(rows, hidden, caplog):
    ids = [item["id"] for item in rows]
    assert await visible(rows) == ([] if hidden else ids)
    assert await visible(rows, mark=None) == ids
    assert await visible(rows, hide=False) == ids
    # An unreadable mark hides nothing, and the log names no detail.
    assert await visible(rows, mark=RuntimeError("synthetic-private-detail")) == ids
    assert "history_mark_unavailable" in caplog.text
    assert "synthetic-private-detail" not in caplog.text


async def test_clearing_one_trail_leaves_the_others():
    rows = [row(1, "REVOKED", BEFORE), row(2, "CONSENT_GRANTED", BEFORE, AFTER, "attr.travel.*")]
    assert await visible(rows) == ["2"]


async def test_a_receipt_that_arrives_late_is_new_even_if_it_records_something_old():
    def receipt(issued_at):
        return [
            row(
                1,
                "MEMORY_DELETED",
                issued_at,
                scope="private_agent.memory",
                agent_id="agent_one",
                metadata={"audit_kind": "owner_receipt", "occurred_at_ms": BEFORE},
            )
        ]

    assert await visible(receipt(BEFORE)) == []
    assert await visible(receipt(AFTER)) == ["1"]


def test_location_hides_by_when_sharing_ended_not_when_it_began():
    old, new = "2026-11-01T00:00:00+00:00", "2026-12-02T00:00:00+00:00"

    def grant(identifier, status, **times):
        return {
            "id": identifier,
            "ownerUserId": "owner",
            "recipientUserId": "friend",
            "status": status,
            "createdAt": old,
            **times,
        }

    state = {
        "ownerGrants": [
            grant("stopped", "revoked", revokedAt=old),
            grant("expired", "expired", expiresAt=old),
            grant("stopped-later", "revoked", revokedAt=new),
            grant("no-end-time", "revoked"),
            grant("live", "active", expiresAt=new),
        ]
    }
    read = Mock(return_value=state)
    location = OneLocationCenterContributor(Mock(list_state=read, list_consent_state=read))
    buckets = location.collect("owner")
    kept = drop_cleared_entries(buckets["history"], CLEARED)
    assert [entry["id"].split(":")[-1] for entry in kept] == ["stopped-later", "no-end-time"]
    assert len(buckets["history"]) == 4 and len(buckets["active_grants"]) == 1
    assert location.counts("owner", CLEARED)["previous"] == 2
    assert location.counts("owner")["previous"] == 4


async def test_marketplace_keeps_approved_access_visible():
    ended = {"createdAt": "2026-11-01T00:00:00+00:00", "resolvedAt": "2026-11-02T00:00:00+00:00"}
    requests = Mock(
        list_requests=AsyncMock(return_value=[]),
        list_buyer_requests=AsyncMock(
            return_value=[
                {"id": status, "status": status, **ended}
                for status in ("denied", "revoked", "approved")
            ]
        ),
    )
    history = (await MarketplaceCenterContributor(requests).collect("buyer"))["history"]
    kept = drop_cleared_entries(history, CLEARED)
    assert {entry["status"] for entry in history} >= {"denied", "revoked"}
    assert not {entry["status"] for entry in kept} & {"denied", "revoked"}


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(consent_routes.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "signed-in-owner"
    return TestClient(app, raise_server_exceptions=False)


def test_clear_uses_the_signed_in_owner_and_server_time(client):
    with patch.object(consent_routes, "save_cleared_at", return_value=CLEARED) as save:
        response = client.post(
            "/api/consent/history/clear?user_id=someone-else",
            json={"user_id": "someone-else", "cleared_at": "2099-01-01"},
        )
    assert response.status_code == 200
    assert datetime.fromisoformat(response.json()["cleared_at"]) == CLEARED
    save.assert_called_once_with("signed-in-owner")


@pytest.mark.parametrize("failure", [LookupError("no profile"), RuntimeError("no column")])
def test_a_failed_clear_is_reported_without_detail(client, failure):
    with patch.object(consent_routes, "save_cleared_at", side_effect=failure):
        response = client.post("/api/consent/history/clear")
    assert response.status_code == 503
    assert str(failure) not in response.text


def test_only_the_history_screen_hides_cleared_entries(client):
    with patch.object(consent_routes, "ConsentCenterService") as service_class:
        service_class.return_value.list_center = AsyncMock(return_value={})
        service_class.return_value.get_center_summary = AsyncMock(return_value={})
        for path in ("list?surface=previous", "list?source_read=true", "summary"):
            client.get(f"/api/consent/center/{path}")
    hides = [
        call.kwargs.get("hide_cleared_history", False) for call in service_class.mock_calls[::2]
    ]
    assert hides == [True, False, True]
