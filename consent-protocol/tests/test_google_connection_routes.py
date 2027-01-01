from types import SimpleNamespace
from unittest.mock import AsyncMock, create_autospec

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.routes.one import calendar, google
from hushh_mcp.services.google_connection_service import (
    GoogleConnectionError,
    GoogleConnectionService,
)

PAYLOAD = {"user_id": "synthetic-owner", "code": "synthetic-code", "state": "synthetic-state"}


@pytest.fixture
def boundary(monkeypatch, active_account_lifecycle):
    from hushh_mcp.services import owner_placement_guard

    async def shared_fixture(_user_id):
        return "hussh_pods"

    monkeypatch.setattr(owner_placement_guard, "get_owner_hosting_mode", shared_fixture)
    service = create_autospec(GoogleConnectionService, instance=True)
    service.complete.return_value = {"connected": True, "service": "calendar"}
    service.complete_native.return_value = {"connected": True, "service": "calendar"}
    monkeypatch.setattr(google, "get_google_connection_service", lambda: service)
    monkeypatch.setattr(calendar, "get_google_connection_service", lambda: service)
    app = FastAPI()
    app.include_router(google.router)
    app.include_router(calendar.router)
    app.dependency_overrides[require_firebase_auth] = lambda: PAYLOAD["user_id"]
    return TestClient(app), service


def test_transition_prepare_requires_vault_owner_capability_and_exact_owner(boundary, monkeypatch):
    from api import middleware
    from hushh_mcp.constants import ConsentScope
    from hushh_mcp.services import google_connector_transition

    client, _ = boundary
    service = google_connector_transition.GoogleConnectorTransitionService(db=object())
    service.prepare = AsyncMock(
        return_value={"status": "ready", "transition": {"id": "gct_" + "a" * 32, "nonce": "b" * 43}}
    )
    monkeypatch.setattr(
        google_connector_transition, "get_google_connector_transition_service", lambda: service
    )
    path = "/api/one/google/connect/transition/prepare"
    body = {"user_id": PAYLOAD["user_id"], "client_profile": "hussh_ios", "confirmed": False}
    assert client.post(path, json=body).status_code == 401
    service.prepare.assert_not_awaited()
    validate = AsyncMock(
        return_value=(
            True,
            "",
            SimpleNamespace(
                user_id=PAYLOAD["user_id"], agent_id="owner", scope=ConsentScope.VAULT_OWNER
            ),
        )
    )
    monkeypatch.setattr(middleware, "_validate_token_with_scope_cache", validate)
    assert (
        client.post(
            path, json=body, headers={"X-Consent-Token": "synthetic-owner-capability"}
        ).status_code
        == 401
    )
    validate.assert_not_awaited()
    headers = {"X-Hushh-Consent": "synthetic-owner-capability"}
    assert (
        client.post(path, json={**body, "user_id": "another-owner"}, headers=headers).status_code
        == 403
    )
    service.prepare.assert_not_awaited()
    response = client.post(path, json=body, headers=headers)
    assert validate.await_args.args[:2] == ("synthetic-owner-capability", ConsentScope.VAULT_OWNER)
    assert response.status_code == 200 and set(response.json()) == {"status", "transition"}
    service.prepare.assert_awaited_once_with(
        owner=PAYLOAD["user_id"], profile="hussh_ios", confirmed=False
    )
    connect_first = {
        "user_id": PAYLOAD["user_id"],
        "client_profile": "hussh_ios",
        "connect_first": True,
    }
    for request in (connect_first, {**body, "confirmed": True}):
        issued = client.post(path, json=request, headers=headers)
        assert issued.status_code == 200 and issued.json() == response.json()
    for malformed in (False, None, 1, "true"):
        bad = client.post(path, json={**body, "connect_first": malformed}, headers=headers)
        assert bad.status_code == 422
    assert service.prepare.await_count == 3


@pytest.mark.parametrize("operation", ["admit", "complete"])
def test_old_pod_cannot_begin_or_finish_a_connect_first_sign_in(boundary, monkeypatch, operation):
    from api.routes.one import pod_identity_auth
    from hushh_mcp.services import google_connector_transition
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    client, _ = boundary
    principal = VerifiedPod("hushh-owner", key_id="fixture")
    monkeypatch.setattr(pod_identity_auth, "verify_pod_request", AsyncMock(return_value=principal))
    mutate = AsyncMock()
    monkeypatch.setattr(
        google_connector_transition,
        "get_google_connector_transition_service",
        lambda: SimpleNamespace(mutate=mutate),
    )
    payload = {
        "operation": operation,
        "transition": {"id": "gct_" + "a" * 32, "nonce": "b" * 43},
        "connectorId": "calendar",
        "credentialId": "11111111-2222-4333-8444-555555555555",
        "clientProfile": "hussh_ios",
        "podKeyId": "pod-key",
        "issuedAtMs": 10001,
        "epoch": 0,
    }
    response = client.post("/api/one/google/connect/transition/complete", json=payload)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "GOOGLE_TRANSITION_INVALID"
    mutate.assert_not_awaited()


@pytest.mark.parametrize("signed,standby", [(False, False), (True, True)])
def test_transition_completion_refuses_fallback_or_standby_before_body(
    boundary, monkeypatch, signed, standby
):
    from api.routes.one import pod_identity_auth
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    client, _ = boundary
    principal = VerifiedPod("hushh-owner", key_id="fixture" if signed else None, standby=standby)
    monkeypatch.setattr(pod_identity_auth, "verify_pod_request", AsyncMock(return_value=principal))
    response = client.post("/api/one/google/connect/transition/complete", content="invalid body")
    assert (
        response.status_code == 403
        and response.json()["detail"]["code"] == "GOOGLE_TRANSITION_POD_MISMATCH"
    )


@pytest.mark.parametrize("route", ["google", "calendar"])
def test_common_completion_and_calendar_compatibility(boundary, route):
    client, service = boundary
    response = client.post(f"/api/one/{route}/connect/complete", json=PAYLOAD)
    assert response.status_code == 200
    assert response.json() == {"connected": True, "service": "calendar"}
    service.complete.assert_awaited_once_with(
        **PAYLOAD, redirect_uri=None, expected_service="calendar"
    )


def test_shared_callback_does_not_accept_browser_service_authority(boundary):
    client, service = boundary
    response = client.post("/api/one/google/connect/complete", json={**PAYLOAD, "service": "drive"})
    assert response.status_code == 422
    service.complete.assert_not_awaited()


def test_callback_rejects_another_owner(boundary):
    client, service = boundary
    response = client.post(
        "/api/one/google/connect/complete", json={**PAYLOAD, "user_id": "another-owner"}
    )
    assert response.status_code == 403
    service.complete.assert_not_awaited()


def test_common_callback_sanitizes_unknown_errors(boundary, caplog):
    client, service = boundary
    service.complete.side_effect = RuntimeError("synthetic-sensitive-diagnostic")
    response = client.post("/api/one/google/connect/complete", json=PAYLOAD)
    assert response.status_code == 503
    assert "synthetic-sensitive-diagnostic" not in response.text + caplog.text


def test_calendar_native_completion_binds_calendar_service(boundary):
    client, service = boundary
    response = client.post(
        "/api/one/calendar/connect/native/complete",
        json={
            "user_id": "synthetic-owner",
            "state": "synthetic-state",
            "server_auth_code": "synthetic-native-code",
            "access_level": "read",
        },
    )
    assert response.status_code == 200
    service.complete_native.assert_awaited_once_with(
        user_id="synthetic-owner",
        service="calendar",
        access_level="read",
        server_auth_code="synthetic-native-code",
        state="synthetic-state",
    )


@pytest.mark.asyncio
async def test_calendar_completion_rejects_a_retired_drive_attempt_before_exchange(monkeypatch):
    service = GoogleConnectionService(db=object())
    monkeypatch.setattr(
        service,
        "_consume_oauth_attempt",
        AsyncMock(return_value=("synthetic-attempt", {"service": "drive"})),
    )
    exchange = AsyncMock()
    monkeypatch.setattr(service, "_post_form", exchange)

    with pytest.raises(GoogleConnectionError) as error:
        await service.complete(
            **PAYLOAD,
            redirect_uri=None,
            expected_service="calendar",
        )

    assert error.value.status_code == 409
    exchange.assert_not_awaited()


@pytest.mark.asyncio
async def test_calendar_native_completion_rejects_a_retired_drive_attempt_before_exchange(
    monkeypatch,
):
    service = GoogleConnectionService(db=object())
    monkeypatch.setattr(service, "is_configured", lambda: True)
    monkeypatch.setattr(
        service,
        "_consume_oauth_attempt",
        AsyncMock(
            return_value=(
                "synthetic-attempt",
                {
                    "service": "drive",
                    "requested_scope_csv": "openid email profile https://www.googleapis.com/auth/drive.readonly",
                },
            )
        ),
    )
    exchange = AsyncMock()
    monkeypatch.setattr(service, "_post_form", exchange)

    with pytest.raises(GoogleConnectionError) as error:
        await service.complete_native(
            user_id="synthetic-owner",
            service="calendar",
            access_level="read",
            server_auth_code="synthetic-native-code",
            state="synthetic-state",
        )

    assert error.value.status_code == 400
    exchange.assert_not_awaited()


@pytest.fixture
def sign_in_check(boundary, monkeypatch):
    """Exercise the signed broker, including the serving Pod and owner placement checks."""
    from unittest.mock import Mock

    from api.routes.one import pod_identity_auth
    from hushh_mcp.services import (
        external_connector_oauth_service,
        gmail_receipts_service,
        personal_agent_hosting,
        personal_agent_registry_repo,
        pod_access_audit,
        pod_hub_client,
        pod_self_registration,
    )
    from tests.test_pod_request_verifier import AUD, OWNER, POD_KEY, _Registry, _row, _Store

    client, service = boundary
    registry = _Registry({OWNER: _row(OWNER, POD_KEY, user_id="owner")})
    nonces = _Store(registry)
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.setattr(pod_self_registration, "pod_signing_key", lambda: POD_KEY)
    monkeypatch.setattr(pod_hub_client, "_resolve_request_signing_epoch", lambda _path: None)
    monkeypatch.setattr(pod_identity_auth, "pod_hub_identity_auth_enabled", lambda: True)
    monkeypatch.setattr(pod_identity_auth, "pod_hub_expected_audience", lambda: AUD)
    monkeypatch.setattr(pod_identity_auth, "verify_pod_identity", AsyncMock(return_value=None))
    monkeypatch.setattr(pod_identity_auth, "_registry", lambda: registry)
    monkeypatch.setattr(pod_identity_auth, "_identity_store", lambda: nonces)
    monkeypatch.setattr(pod_identity_auth, "_standby_store", lambda: SimpleNamespace())
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(
        pod_access_audit, "resolve_serving_owner_hushh_id", AsyncMock(return_value=OWNER)
    )
    monkeypatch.setattr(
        personal_agent_hosting, "get_owner_hosting_mode", AsyncMock(return_value="hussh_pods")
    )
    mail = SimpleNamespace(_execute_raw_async=AsyncMock(return_value=SimpleNamespace(data=[])))
    monkeypatch.setattr(gmail_receipts_service, "get_gmail_receipts_service", lambda: mail)
    drive = SimpleNamespace(current_credential=AsyncMock())
    monkeypatch.setattr(
        external_connector_oauth_service,
        "get_external_connector_oauth_service",
        lambda: SimpleNamespace(drive=Mock(return_value=drive)),
    )
    service.calendar_accounts_status.return_value = {"accounts": []}

    def post(url, *, headers, data, timeout):
        assert url == AUD + "/api/one/google/pod-access-token"
        return client.post(url, content=data, headers=headers)

    broker = pod_hub_client.PodHubClient(base_url=AUD, session=SimpleNamespace(post=post))
    monkeypatch.setattr(broker, "_google_identity_token", lambda: None)

    def check(connector, action="sign_in_check"):
        return broker.broker_google_connector_token(service=connector, action=action)

    return check, service, mail, drive, client


@pytest.mark.parametrize(
    ("service", "levels"),
    [
        ("gmail", ["read", "manage"]),
        ("calendar", ["read", "manage", "read_calendar_list"]),
        ("drive", ["read", "manage"]),
    ],
)
def test_first_login_returns_only_same_service_account_proof_and_levels(
    sign_in_check, service, levels
):
    """A credential check cannot disclose account details, tokens or cross-service scopes."""
    import hashlib

    from tests.test_pod_request_verifier import OWNER

    check, calendar_service, mail, drive, client = sign_in_check
    prefix = "https://www.googleapis.com/auth/"
    subject = "1098765432"
    digest = hashlib.sha256(subject.encode()).hexdigest()
    mail._execute_raw_async.return_value.data = [
        {"google_sub": subject, "scope_csv": prefix + "gmail.modify " + prefix + "drive"}
    ]
    calendar_service.calendar_accounts_status.return_value = {
        "accounts": [
            {
                "account_id": "default",
                "connected": True,
                "provider_subject_sha256": digest,
                "scope_csv": prefix + "calendar",
            }
        ]
    }
    drive.current_credential.return_value = (
        {"status": "connected", "connection_generation": 7},
        {"profile": "live", "subject": subject, "grantedScopes": [prefix + "drive"]},
    )
    assert check(service) == {
        "status": "connected",
        "accountProof": hashlib.sha256(f"{OWNER}:{service}:{digest}".encode()).hexdigest(),
        "levels": levels,
    }
    calendar_service.access_token.assert_not_awaited()
    if service == "drive":
        drive.current_credential.assert_awaited_once_with(user_id="owner", refresh=False)
    unsigned = client.post(
        "/api/one/google/pod-access-token", json={"service": service, "action": "sign_in_check"}
    )
    assert unsigned.status_code == 403


def test_secondary_calendar_blocks_shadowing_but_mail_honours_its_read_only_fallback(sign_in_check):
    """Preserve the legacy account used for Gmail when its main row is absent."""
    from hushh_mcp.services.pod_hub_client import PodHubUnavailable

    check, calendar_service, mail, _, _ = sign_in_check
    assert check("calendar") == check("gmail") == {"status": "absent"}
    calendar_service.calendar_accounts_status.return_value = {
        "accounts": [
            {
                "account_id": "additional",
                "connected": True,
                "provider_subject_sha256": "1" * 64,
                "gmail_read_enabled": True,
            }
        ]
    }
    assert check("calendar") == {"status": "additional_calendars"}
    assert check("gmail")["levels"] == ["read"]
    mail._execute_raw_async.return_value.data = [
        {"google_sub": None, "google_email": "a@example.com"}
    ]
    with pytest.raises(PodHubUnavailable) as refused:
        check("gmail")
    assert refused.value.reason_code == "ACCOUNT_UNVERIFIED"


@pytest.mark.parametrize("code", ["reconnect_required", "token_expired"])
def test_drive_first_sign_in_has_a_compact_absent_receipt(sign_in_check, code):
    """A first Drive login must work while ordinary grant replies retain their existing shape."""
    from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError

    check, _, _, drive, _ = sign_in_check
    drive.current_credential.side_effect = DriveOAuthError(code, status_code=401)
    assert check("drive") == {"status": "absent"}
    assert check("drive", "grant") == {"status": "absent", "connected": False}
    assert all(not call.kwargs["refresh"] for call in drive.current_credential.await_args_list)


def test_selected_drive_files_grant_identity_without_full_drive_permissions(sign_in_check):
    """A Picker grant never implies read or manage and cannot hide malformed extra scopes."""
    from hushh_mcp.services.google_drive_oauth_contract import DRIVE_FILE_SCOPE, LIVE_DRIVE_SCOPE
    from hushh_mcp.services.pod_hub_client import PodHubUnavailable

    check, _, _, drive, _ = sign_in_check
    row = {"status": "connected", "connection_generation": 1}
    held = {"profile": "selected", "subject": "123456", "grantedScopes": [DRIVE_FILE_SCOPE]}
    drive.current_credential.return_value = row, held
    result = check("drive")
    assert result["status"] == "selected" and result["levels"] == []
    assert len(result["accountProof"]) == 64
    held["grantedScopes"].append(LIVE_DRIVE_SCOPE)
    with pytest.raises(PodHubUnavailable) as refused:
        check("drive")
    assert refused.value.reason_code == "SCOPE_NOT_GRANTED"
