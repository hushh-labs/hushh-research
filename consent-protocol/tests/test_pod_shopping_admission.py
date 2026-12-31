"""Shopping reads run after owner admission and stay inside the personal workspace."""

from unittest.mock import ANY, AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_shopping
from hushh_mcp import runtime_settings
from hushh_mcp.services.shopping import availability


@pytest.fixture
def shopping_api(monkeypatch):
    app = FastAPI()
    app.include_router(pod_shopping.router)
    received = []

    async def observed(scope, receive, send):
        async def read():
            message = await receive()
            received.append(message["type"])
            return message

        await app(scope, read, send)

    monkeypatch.setattr(runtime_settings, "pod_mode", lambda: True)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: True)
    monkeypatch.setattr(pod_shopping, "pod_owner_user_id", lambda: "owner")
    for key in (
        "HUSSH_POD_CELL_ID",
        "HUSSH_POD_SLOT_ID",
        "HUSSH_POD_KMS_KEY",
        "HUSSH_POD_KEY_VAULT_KEY",
        "HUSSH_POD_AWS_KMS_KEY_ARN",
        "HUSSH_SANDBOX_PROFILE",
        "HUSSH_LEASE_ID",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUSSH_ID", "owner")
    search = AsyncMock(return_value={"status": "no_match"})
    monkeypatch.setattr(pod_shopping, "search_offers", search)
    return TestClient(observed), received, search


@pytest.mark.parametrize("placement", ["legacy_hosted", "unleased", "hub"])
def test_unsupported_placement_never_opens_door_or_reads_body(shopping_api, monkeypatch, placement):
    client, received, search = shopping_api
    if placement == "legacy_hosted":
        monkeypatch.setenv("HUSSH_POD_CELL_ID", "hosted")
    elif placement == "unleased":
        monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
    else:
        monkeypatch.setattr(runtime_settings, "pod_mode", lambda: False)
    door = AsyncMock()
    monkeypatch.setattr(pod_shopping, "owner_local_door", door)
    assert client.post("/api/one/pod/shopping/search", json={}).status_code == 404
    door.assert_not_awaited()
    search.assert_not_awaited()
    assert received == []


@pytest.mark.parametrize("principal,expected", [(None, 401), ("another-owner", 403)])
def test_owner_admission_precedes_body_read(shopping_api, monkeypatch, principal, expected):
    client, received, search = shopping_api
    monkeypatch.setenv("HUSSH_POD_AWS_KMS_KEY_ARN", "owner-cloud-key")
    door = AsyncMock(return_value={"consent_token": "local" if principal else ""})
    monkeypatch.setattr(pod_shopping, "owner_local_door", door)
    monkeypatch.setattr(
        pod_shopping, "admit_owner_local", AsyncMock(return_value={"user_id": principal})
    )
    assert client.post("/api/one/pod/shopping/search", json={}).status_code == expected
    assert received == []
    search.assert_not_awaited()


@pytest.mark.parametrize("placement", ["personal_sandbox", "owner_cloud"])
def test_owner_body_limits_and_valid_search(shopping_api, monkeypatch, placement):
    client, received, search = shopping_api
    if placement == "personal_sandbox":
        monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
        monkeypatch.setenv("HUSSH_LEASE_ID", "active")
    else:
        monkeypatch.setenv("HUSSH_POD_AWS_KMS_KEY_ARN", "owner-cloud-key")
    monkeypatch.setattr(
        pod_shopping, "owner_local_door", AsyncMock(return_value={"consent_token": "local"})
    )
    monkeypatch.setattr(
        pod_shopping, "admit_owner_local", AsyncMock(return_value={"user_id": "owner"})
    )
    endpoint = "/api/one/pod/shopping/search"
    assert client.post(endpoint, json={"unknown": "field"}).status_code == 422
    body = b'{"product":"kettle","catalog":"kitchen"}'.ljust(pod_shopping.MAX_SEARCH_BODY_BYTES)
    assert client.post(endpoint, content=iter([body, b" "])).status_code == 413
    search.assert_not_awaited()
    response = client.post(endpoint, content=body)
    assert response.status_code == 200 and response.json() == {"status": "no_match"}
    assert response.headers["Cache-Control"] == "private, no-store"
    search.assert_awaited_once_with("kettle", "kitchen", None, owner_id="owner", can_dispatch=ANY)
    assert received
