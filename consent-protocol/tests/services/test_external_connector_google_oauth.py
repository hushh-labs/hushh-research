"""Cryptographic identity and bounded provider contracts, no live Google grants."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from hushh_mcp.services import external_connector_google_oauth as oauth


@pytest.fixture
def service(shared_hub_owner):
    return oauth.ExternalConnectorGoogleOAuth(
        db=None, registry=None, credentials=None, state_codec=None, lifecycle=SimpleNamespace()
    )


async def test_drive_catalog_readiness_requires_configured_oauth_and_return(service):
    service._configuration = AsyncMock(
        return_value=(
            SimpleNamespace(registered_redirect_uris=("https://example.invalid/return",)),
            "synthetic-client",
            "synthetic-secret",
        )
    )
    assert await service.connection_available() is True
    service._configuration.return_value = (
        SimpleNamespace(registered_redirect_uris=()),
        "id",
        "secret",
    )
    assert await service.connection_available() is False
    service._configuration.side_effect = oauth.DriveOAuthError(
        "connector_unavailable", status_code=503
    )
    assert await service.connection_available() is False


async def test_expired_drive_catalog_metadata_never_refreshes_a_token(service):
    row = dict(
        status="connected",
        envelope_version=2,
        credential_expires_at=datetime.now(UTC) - timedelta(seconds=1),
        connection_generation=1,
        credential_version=2,
    )
    credential = dict(
        profile="live",
        subject="synthetic-subject",
        grantedScopes=list(oauth.LIVE_SCOPES),
        oauthClientId="synthetic-client",
        accessToken="synthetic-token",
    )
    service.lifecycle.read = AsyncMock(return_value=row)
    service.lifecycle.claim_refresh = AsyncMock(side_effect=AssertionError("refresh attempted"))
    service.credentials = SimpleNamespace(open_credential=Mock(return_value=credential))
    service._configuration = AsyncMock(
        return_value=(
            SimpleNamespace(
                capability_policy=oauth.DRIVE_POLICY, oauth_scopes=oauth.REGISTRY_SCOPES
            ),
            "synthetic-client",
            "synthetic-secret",
        )
    )
    assert await service.current_credential(
        user_id="owner", required_profile="live", refresh=False
    ) == (row, credential)
    service.lifecycle.claim_refresh.assert_not_awaited()
    with pytest.raises(AssertionError, match="refresh attempted"):
        await service.current_credential(user_id="owner", required_profile="live")
    credential["grantedScopes"] = []
    with pytest.raises(oauth.DriveOAuthError, match="reconnect_required"):
        await service.current_credential(user_id="owner", required_profile="live", refresh=False)
    credential["grantedScopes"] = list(oauth.LIVE_SCOPES)
    row["envelope_version"] = 1
    with pytest.raises(oauth.DriveOAuthError, match="reconnect_required"):
        await service.current_credential(user_id="owner", required_profile="live", refresh=False)


@pytest.fixture(scope="module")
def identity_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def signed_identity(identity_key, monkeypatch):
    public_key = (
        identity_key.public_key()
        .public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
        .decode()
    )

    def certificates(*args, **kwargs):
        return SimpleNamespace(status=200, data=json.dumps({"synthetic-key": public_key}).encode())

    monkeypatch.setattr(oauth._BoundedIdentityRequest, "__call__", certificates)
    claims = {
        "iss": "https://accounts.google.com",
        "aud": "dedicated-client",
        "azp": "dedicated-client",
        "sub": "synthetic-subject",
        "email": "synthetic@example.invalid",
        "email_verified": True,
        "nonce": "synthetic-nonce",
        "iat": int(time.time()),
        "exp": int(time.time()) + 300,
    }

    def sign(overrides=None):
        return jwt.encode(
            {**claims, **(overrides or {})},
            identity_key,
            algorithm="RS256",
            headers={"kid": "synthetic-key"},
        )

    return sign


def test_official_google_verifier_accepts_signed_matching_identity(service, signed_identity):
    assert service._verify_identity(
        signed_identity(), client_id="dedicated-client", nonce="synthetic-nonce"
    ) == {
        "subject": "synthetic-subject",
        "accountLabel": "synthetic@example.invalid",
    }


@pytest.mark.parametrize(
    "override",
    [
        {"aud": "other-client"},
        {"azp": "other-client"},
        {"iss": "https://attacker.invalid"},
        {"nonce": "other-attempt"},
        {"exp": 1},
        {"email_verified": False},
        {"sub": ""},
    ],
)
def test_official_google_verifier_rejects_wrong_identity_claims(service, signed_identity, override):
    with pytest.raises(oauth.DriveOAuthError, match="identity_not_verified") as caught:
        service._verify_identity(
            signed_identity(override), client_id="dedicated-client", nonce="synthetic-nonce"
        )
    assert "synthetic" not in str(caught.value)


def test_official_google_verifier_rejects_bad_signature(service, signed_identity):
    encoded = signed_identity()
    parts = encoded.split(".")
    parts[-1] = ("A" if parts[-1][0] != "A" else "B") + parts[-1][1:]
    with pytest.raises(oauth.DriveOAuthError, match="identity_not_verified"):
        service._verify_identity(
            ".".join(parts), client_id="dedicated-client", nonce="synthetic-nonce"
        )


@pytest.mark.parametrize(
    "change",
    [
        {"scope": ""},
        {"scope": None},
        {"expires_in": -1},
        {"expires_in": True},
        {"expires_in": 9999999},
        {"token_type": "Basic"},
        {"access_token": ""},
    ],
)
def test_token_envelope_requires_real_scopes_bearer_and_bounded_expiry(service, change):
    token = {
        "access_token": "synthetic-access",
        "token_type": "Bearer",
        "expires_in": 3600,
        "scope": " ".join(oauth.SCOPES),
        **change,
    }
    with pytest.raises(oauth.DriveOAuthError):
        service._token_fields(token)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,error,expected",
    [
        (400, "invalid_grant", "grant_rejected"),
        (429, "quota", "provider_unavailable"),
        (500, "internal", "provider_unavailable"),
        (302, "redirect", "provider_unavailable"),
    ],
)
async def test_provider_errors_are_redacted_and_never_redirect(
    service, monkeypatch, status, error, expected
):
    original = httpx.AsyncClient
    seen = []

    def handler(request):
        seen.append(str(request.url))
        assert "synthetic-secret" not in str(request.url)
        return httpx.Response(
            status,
            headers={"Location": "https://attacker.invalid"},
            json={"error": error, "error_description": "private provider account details"},
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original(**kwargs, transport=httpx.MockTransport(handler)),
    )
    with pytest.raises(oauth.DriveOAuthError, match=expected) as caught:
        await service._post(oauth.TOKEN_URL, {"code": "synthetic-secret"})
    assert "private" not in str(caught.value)
    assert seen == [oauth.TOKEN_URL]


@pytest.mark.asyncio
async def test_provider_body_is_bounded_before_json_parsing(service, monkeypatch):
    original = httpx.AsyncClient

    class Oversized(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"x" * (oauth.RESPONSE_LIMIT + 1)
            raise AssertionError("must stop reading immediately at response budget")

    def handler(request):
        return httpx.Response(200, stream=Oversized())

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original(**kwargs, transport=httpx.MockTransport(handler)),
    )
    with pytest.raises(oauth.DriveOAuthError, match="provider_response_too_large"):
        await service._post(oauth.TOKEN_URL, {"code": "synthetic-code"})


@pytest.mark.asyncio
async def test_caller_cannot_choose_provider_endpoint(service):
    with pytest.raises(oauth.DriveOAuthError, match="connector_configuration_invalid"):
        await service._post("https://attacker.invalid", {})


@pytest.mark.parametrize(
    "scope",
    [
        "openid email https://www.googleapis.com/auth/drive.readonly",
        " ".join(oauth.SCOPES) + " https://www.googleapis.com/auth/drive",
        " ".join(oauth.SCOPES) + " https://www.googleapis.com/auth/gmail.readonly",
    ],
)
def test_selected_file_consent_rejects_read_all_and_combined_mail_grants(service, scope):
    with pytest.raises(oauth.DriveOAuthError):
        service._token_fields(
            {
                "access_token": "synthetic",
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": scope,
            }
        )


@pytest.mark.parametrize("scope", [oauth.LIVE_SCOPES, oauth.REGISTRY_SCOPES])
def test_live_consent_accepts_drive_with_optional_prior_selected_scope(service, scope):
    credential = service._token_fields(
        {
            "access_token": "synthetic",
            "token_type": "Bearer",
            "expires_in": 3600,
            "scope": " ".join(scope),
        },
        profile="live",
    )
    assert oauth.LIVE_DRIVE_SCOPE in credential["grantedScopes"]


@pytest.mark.parametrize("flow", ["web", "native"])
@pytest.mark.parametrize(
    ("prior", "subject", "profile", "reason"),
    [
        ("live", "other", "live", "account_mismatch"),
        ("selected", "other", "live", "account_mismatch"),
        ("live", "original", "selected", "insufficient_scope"),
    ],
)
async def test_drive_activation_cannot_replace_account_or_reduce_access(
    service, monkeypatch, flow, prior, subject, profile, reason
):
    """A fresh refresh token cannot displace the grant locked at finalization."""
    monkeypatch.setattr(oauth, "connector_feature_enabled", lambda *_: True)
    redirect = "https://example.invalid/return"
    attempt = dict(
        flow=flow,
        attempt_id="id",
        user_id="owner",
        connector_id=oauth.CONNECTOR_ID,
        connection_generation=1,
        oauth_client_id="client",
        redirect_uri=redirect,
        pending_credential_ciphertext="pending",
        pending_credential_iv="iv",
    )
    current = dict(
        status="connected",
        credential_ciphertext="sealed",
        envelope_version=2,
        connection_generation=1,
        credential_version=1,
    )
    credential = dict(
        subject=subject,
        profile=profile,
        oauthClientId="client",
        refreshToken="fresh",
        expiresAt=(datetime.now(UTC) + timedelta(hours=1)).isoformat(),
        grantedScopes=list(oauth.LIVE_SCOPES if profile == "live" else oauth.SCOPES),
    )
    service._configuration = AsyncMock(
        return_value=(SimpleNamespace(registered_redirect_uris=(redirect,)), "client", "secret")
    )
    service._exchange = AsyncMock(return_value=(attempt, credential))
    service.credentials = SimpleNamespace(
        decrypt_secret=Mock(return_value=json.dumps(credential)),
        open_credential=Mock(return_value=dict(subject="original", profile=prior)),
        seal_credential=Mock(side_effect=AssertionError("attempted to replace grant")),
    )

    async def finalize(*, attempt_id, user_id, seal):
        return seal(attempt, current)

    service.lifecycle.finalize = finalize
    with pytest.raises(oauth.DriveOAuthError, match=reason) as caught:
        if flow == "web":
            await service.complete(state="state", code="code", expected_user_id="owner")
        else:
            await service.finalize_native(attempt_id="id", user_id="owner")
    assert caught.value.status_code == 409
    service.credentials.seal_credential.assert_not_called()


@pytest.mark.parametrize(
    ("prior", "profile", "fresh"),
    [(None, "selected", "fresh"), ("selected", "live", "fresh"), ("live", "live", None)],
)
def test_drive_activation_allows_first_login_upgrade_and_same_grant_reuse(
    service, monkeypatch, prior, profile, fresh
):
    """Only the same identity and profile may inherit an offline credential."""
    monkeypatch.setattr(oauth, "connector_feature_enabled", lambda *_: True)
    service.credentials = SimpleNamespace(
        open_credential=Mock(
            return_value=dict(
                subject="original",
                profile=prior,
                refreshToken="existing",
                oauthClientId="client",
            )
        ),
        seal_credential=Mock(),
    )
    service._seal_activation(
        dict(user_id="owner", connection_generation=2),
        dict(
            status="connected" if prior else "revoked",
            credential_ciphertext="sealed" if prior else None,
            envelope_version=2,
            connection_generation=2,
            credential_version=3,
        ),
        dict(
            subject="original",
            profile=profile,
            refreshToken=fresh,
            oauthClientId="client",
            expiresAt=(datetime.now(UTC) + timedelta(hours=1)).isoformat(),
        ),
    )
    sealed = service.credentials.seal_credential.call_args.kwargs
    assert sealed["secret"]["refreshToken"] == (fresh or "existing")
    assert sealed["secret"]["profile"] == profile
    assert sealed["generation"] == 3 and sealed["version"] == 4


@pytest.mark.asyncio
async def test_live_verification_requires_a_drive_search_then_resumes_waiting_requests(
    service, monkeypatch, caplog
):
    from hushh_mcp.services import drive_sharing_service
    from hushh_mcp.services import google_drive_rest_transport as rest

    monkeypatch.setattr(oauth, "connector_feature_enabled", lambda *_: True)
    service.current_credential = AsyncMock(
        return_value=(
            {"connection_generation": 7, "credential_version": 3},
            {"accessToken": "synthetic"},
        )
    )
    account = AsyncMock()
    probe = AsyncMock(side_effect=oauth.DriveOAuthError("connector_unavailable", status_code=502))
    monkeypatch.setattr(oauth.GoogleDriveAdapter, "account", account)
    monkeypatch.setattr(rest.GoogleDriveRestTransport, "probe", probe)
    resume = AsyncMock()
    service._prepare_drive_collection = AsyncMock()
    service._prepare_financial_packets = AsyncMock()

    class Sharing:
        def __init__(self, **kwargs):
            assert kwargs == {"oauth": service}
            self.resume_owner_drive = resume

    monkeypatch.setattr(drive_sharing_service, "DriveSharingService", Sharing)
    service.lifecycle.mark_verified = AsyncMock(return_value=True)
    with pytest.raises(oauth.DriveOAuthError, match="connector_unavailable"):
        await service.verify_live(user_id="owner")
    account.assert_awaited_once()
    probe.assert_awaited_once()
    service.lifecycle.mark_verified.assert_not_awaited()
    service._prepare_drive_collection.assert_not_awaited()
    service._prepare_financial_packets.assert_not_awaited()
    probe.side_effect = None
    # A superseded credential is not verified, so nothing resumes.
    service.lifecycle.mark_verified.return_value = False
    assert await service.verify_live(user_id="owner") is False
    resume.assert_not_awaited()
    service._prepare_drive_collection.assert_not_awaited()
    service._prepare_financial_packets.assert_not_awaited()
    service.lifecycle.mark_verified.return_value = True
    assert await service.verify_live(user_id="owner") is True
    service._prepare_drive_collection.assert_awaited_once_with("owner")
    service._prepare_financial_packets.assert_awaited_once_with("owner")
    resume.assert_awaited_once_with(user_id="owner")

    # The committed verification never fails or waits on a failed or slow resume.
    async def hang(**_):
        await asyncio.Event().wait()

    monkeypatch.setattr(oauth, "RESUME_TIMEOUT_SECONDS", 0.01)
    for failure in (RuntimeError("synthetic provider detail"), hang):
        resume.side_effect = failure
        caplog.clear()
        assert await service.verify_live(user_id="owner") is True
        assert "request_resume_deferred" in caplog.text
        assert "synthetic" not in caplog.text and "owner" not in caplog.text
