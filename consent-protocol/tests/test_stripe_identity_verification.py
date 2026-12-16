from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import stripe
from google.api_core.exceptions import PermissionDenied

from hushh_mcp.services import stripe_identity_verification as identity
from hushh_mcp.services.stripe_identity_verification import (
    IdentityConfig,
    IdentityVerificationError,
    _stripe_state,
)


@pytest.fixture
def shared_uat(monkeypatch):
    for key in (
        "ENVIRONMENT",
        "HUSSH_DEPLOY_ENV",
        "STRIPE_IDENTITY_ENABLED",
        "STRIPE_IDENTITY_SECRET_KEY",
        "STRIPE_IDENTITY_WEBHOOK_SECRET",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv("K_SERVICE", "consent-protocol")
    monkeypatch.setattr(identity, "_uat_credentials", ("", ""))
    monkeypatch.setattr(identity, "_uat_credential_refresh_at", 0.0)
    monkeypatch.setattr(
        identity,
        "get_app_runtime_settings",
        lambda: SimpleNamespace(app_frontend_origin="https://uat.one.hussh.ai"),
    )
    provider = Mock(return_value=("sk_test_fixture", "whsec_fixture"))
    monkeypatch.setattr(identity, "_read_uat_credentials", provider)
    return provider


@pytest.mark.asyncio
async def test_shared_uat_reads_and_reuses_the_sandbox_pair(shared_uat):
    config = await identity.identity_config()
    assert config.mode == "test"
    assert config.return_url == "https://uat.one.hussh.ai/one/identity-verification?stripe_return=1"
    assert await identity.identity_config() == config
    shared_uat.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("HUSHH_DEPLOY_ENV", "dev"),
        ("ENVIRONMENT", "production"),
        ("GOOGLE_CLOUD_PROJECT", "another-project"),
        ("K_SERVICE", "another-service"),
        ("STRIPE_IDENTITY_ENABLED", "false"),
    ],
)
async def test_uat_secret_lookup_is_scoped(shared_uat, monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    with pytest.raises(IdentityVerificationError) as error:
        await identity.identity_config()
    assert error.value.status_code == 404
    shared_uat.assert_not_called()


@pytest.mark.asyncio
async def test_uat_secret_lookup_recovers_after_a_temporary_failure(shared_uat, monkeypatch):
    clock = Mock(return_value=10.0)
    monkeypatch.setattr(identity, "monotonic", clock)
    shared_uat.side_effect = [PermissionDenied("fixture"), ("sk_test_fixture", "whsec_fixture")]
    for _ in range(2):
        with pytest.raises(IdentityVerificationError) as error:
            await identity.identity_config()
        assert error.value.status_code == 503
    shared_uat.assert_called_once()
    clock.return_value = 41.0
    assert (await identity.identity_config()).mode == "test"
    assert shared_uat.call_count == 2


@pytest.mark.asyncio
async def test_explicit_development_configuration_is_preserved(shared_uat, monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("STRIPE_IDENTITY_ENABLED", "true")
    monkeypatch.setenv("STRIPE_IDENTITY_SECRET_KEY", "sk_test_fixture")
    monkeypatch.setenv("STRIPE_IDENTITY_WEBHOOK_SECRET", "whsec_fixture")
    assert (await identity.identity_config()).mode == "test"
    shared_uat.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("issuing_country", "id_number_type", "selfie_status", "outcome"),
    [
        ("US", "us_ssn", "verified", ("verified", None)),
        ("CA", "us_ssn", "verified", ("requires_input", "country_not_supported")),
        ("US", "us_itin", "verified", ("requires_input", "country_not_supported")),
        ("US", "us_ssn", "unverified", None),
    ],
)
async def test_verified_session_requires_us_document_selfie_and_ssn(
    issuing_country, id_number_type, selfie_status, outcome
):
    session_id = "vs_test"
    report_id = "vr_test"
    session = stripe.identity.VerificationSession.construct_from(
        {
            "id": session_id,
            "type": "document",
            "livemode": False,
            "status": "verified",
            "last_verification_report": report_id,
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )
    report = stripe.identity.VerificationReport.construct_from(
        {
            "livemode": False,
            "verification_session": session_id,
            "document": {
                "issuing_country": issuing_country,
                "type": "driving_license",
                "status": "verified",
            },
            "selfie": {"status": selfie_status},
            "id_number": {"id_number_type": id_number_type, "status": "verified"},
        },
        None,
    )
    retrieve = AsyncMock(return_value=report)
    client = SimpleNamespace(
        v1=SimpleNamespace(
            identity=SimpleNamespace(verification_reports=SimpleNamespace(retrieve_async=retrieve))
        )
    )
    config = IdentityConfig(key="", webhook_secret="", mode="test", return_url="")

    if outcome is None:
        with pytest.raises(IdentityVerificationError, match="identity_report_mismatch"):
            await _stripe_state(session, config, client)
    else:
        assert await _stripe_state(session, config, client) == outcome
    retrieve.assert_awaited_once_with(report_id)
