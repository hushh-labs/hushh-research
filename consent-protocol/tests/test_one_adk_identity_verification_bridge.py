"""Exercise the actual FastAPI read boundary with synthetic proofs and owner rows."""

import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from api.middleware import require_firebase_auth_read_only
from api.routes.one import identity_verification as route
from hushh_mcp.one_adk.identity_verification_contract import failure_details
from hushh_mcp.services.pod_request_signing import VerifiedPod

_PATH = "/api/one/identity-verification/status"
_HEADERS = {route.SIGNATURE_HEADER: "synthetic"}
_SIGNER = VerifiedPod("ha1_owner_pod", key_id="pods_" + "a" * 32)
# Outside shared UAT the owner-only test reset stays off.
_CONFIG = SimpleNamespace(shared_uat=False)


@pytest.fixture
def bridge(monkeypatch):
    app = FastAPI()
    app.include_router(route.router)
    row = {
        "user_id": "registry-owner",
        "hushh_id": _SIGNER.hushh_id,
        "status": "provisioned",
        "deployment_target": "user_gcp",
        "pod_signing_key_id": _SIGNER.key_id,
        "pod_key_id": "pod-0123456789abcdef",
        "pod_pubkey": base64.b64encode(bytes(range(32))).decode(),
        "backend_metadata": {},
    }
    registry = AsyncMock()
    registry.get_by_hushh_id.return_value = registry.get.return_value = row
    monkeypatch.setattr(route, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(route, "verify_pod_request", AsyncMock(return_value=_SIGNER))
    monkeypatch.setattr(route, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(
        route, "require_firebase_auth_read_only", AsyncMock(return_value="web-owner")
    )
    monkeypatch.setattr(route, "identity_config", AsyncMock(return_value=_CONFIG))
    monkeypatch.setattr(route, "start_verification", AsyncMock())
    result = {
        "status": "requires_input",
        "errorCode": "document_expired",
        "verifiedAt": None,
        "raw": "must-never-cross",
        **failure_details("requires_input", "document_expired"),
    }
    monkeypatch.setattr(route, "verification_status", AsyncMock(return_value=result))
    return app, registry, row


async def _read(bridge, headers):
    async with AsyncClient(
        transport=ASGITransport(app=bridge[0]), base_url="https://fixture.invalid"
    ) as client:
        return await client.get(_PATH, headers=headers, params={"uid": "untrusted-owner"})


@pytest.mark.asyncio
async def test_only_signed_owner_receives_minimal_status(bridge):
    response = await _read(bridge, _HEADERS)
    assert response.status_code == 200
    assert response.json() == {"status": "requires_input", "failure_code": "document_expired"}
    assert "no-store" in response.headers["cache-control"]
    route.verification_status.assert_awaited_once_with("registry-owner", _CONFIG)
    assert route.verify_pod_request.await_args.kwargs["owner_bound"] is True
    route.require_firebase_auth_read_only.assert_not_awaited()
    route.start_verification.assert_not_awaited()


@pytest.mark.asyncio
async def test_browser_keeps_full_projection_and_pod_cannot_start_session(bridge):
    response = await _read(bridge, {"Authorization": "Bearer fixture"})
    assert response.status_code == 200
    assert response.json()["retryable"] is True
    assert "must-never-cross" not in response.text
    route.verification_status.assert_awaited_once_with("web-owner", _CONFIG)
    assert response.json()["resetAvailable"] is False
    route.verify_pod_request.assert_not_awaited()
    async with AsyncClient(
        transport=ASGITransport(app=bridge[0]), base_url="https://fixture.invalid"
    ) as client:
        denied = await client.post(_PATH.replace("/status", "/session"), headers=_HEADERS)
    assert denied.status_code in {401, 403}
    route.start_verification.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "principal",
    [
        None,
        VerifiedPod("ha1_owner_pod"),
        VerifiedPod("ha1_owner_pod", key_id="stale"),
        VerifiedPod("ha1_owner_pod", key_id=_SIGNER.key_id, standby=True),
    ],
)
async def test_rejected_pods_never_fall_back_to_browser(bridge, principal):
    route.verify_pod_request.return_value = principal
    response = await _read(bridge, {**_HEADERS, "Authorization": "Bearer fixture"})
    assert response.status_code == 403
    route.require_firebase_auth_read_only.assert_not_awaited()
    route.verification_status.assert_not_awaited()


@pytest.mark.asyncio
async def test_owner_switch_during_read_suppresses_result(bridge):
    _, registry, row = bridge
    registry.get_by_hushh_id.side_effect = [row, {**row, "user_id": "new-owner"}]
    response = await _read(bridge, _HEADERS)
    route.verification_status.assert_awaited_once()
    assert response.status_code == 403
    assert "document_expired" not in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("refusal", list(route.VerificationRefusal))
async def test_approved_post_distinguishes_blocked_retry_from_submitted(bridge, refusal):
    app = bridge[0]
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "owner"
    route.start_verification.return_value = refusal
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="https://fixture.invalid"
    ) as client:
        response = await client.post(_PATH.replace("/status", "/session"))
    assert response.status_code == 409
    assert response.json() == {"detail": {"code": refusal.value}}
    assert "no-store" in response.headers["cache-control"]
