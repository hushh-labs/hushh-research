from contextlib import asynccontextmanager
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
        ("CA", "us_ssn", "verified", ("requires_input", "document_country_not_supported")),
        ("US", "us_itin", "verified", ("requires_input", "id_number_type_not_supported")),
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


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["selfie_document_missing_photo", "selfie_manipulated", "unknown"])
async def test_requires_input_exposes_only_bounded_error_codes(code):
    session = stripe.identity.VerificationSession.construct_from(
        {
            "id": "vs_test",
            "type": "document",
            "livemode": False,
            "status": "requires_input",
            "last_error": {"code": code, "reason": "provider private details"},
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )
    config = IdentityConfig(key="", webhook_secret="", mode="test", return_url="")

    assert await _stripe_state(session, config, Mock()) == (
        "requires_input",
        "verification_failed" if code == "unknown" else code,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("second_id", "second_session", "second_live", "second_status", "repeated"),
    [
        ("vr_second", "vs_test", False, "unverified", True),
        ("vr_first", "vs_test", False, "unverified", False),
        ("vr_second", "vs_other", False, "unverified", False),
        ("vr_second", "vs_test", True, "unverified", False),
        ("vr_second", "vs_test", False, "verified", False),
    ],
)
async def test_repeated_failure_requires_two_distinct_owner_session_reports(
    monkeypatch, second_id, second_session, second_live, second_status, repeated
):
    def report(report_id, session_id, live, status):
        return stripe.identity.VerificationReport.construct_from(
            {
                "id": report_id,
                "verification_session": session_id,
                "livemode": live,
                "selfie": {"status": status},
            },
            None,
        )

    history = AsyncMock(
        return_value=SimpleNamespace(
            data=[
                report("vr_first", "vs_test", False, "unverified"),
                report(second_id, second_session, second_live, second_status),
            ]
        )
    )

    @asynccontextmanager
    async def stripe_client(_):
        yield SimpleNamespace(
            v1=SimpleNamespace(
                identity=SimpleNamespace(verification_reports=SimpleNamespace(list_async=history))
            )
        )

    config = IdentityConfig(key="", webhook_secret="", mode="test", return_url="")
    monkeypatch.setattr(identity, "_stripe_client", stripe_client)
    monkeypatch.setattr(
        identity,
        "get_pool",
        AsyncMock(
            return_value=SimpleNamespace(
                fetchrow=AsyncMock(
                    return_value={
                        "status": "requires_input",
                        "error_code": "selfie_face_mismatch",
                        "verified_at": None,
                        "session_id": "vs_test",
                    }
                ),
            )
        ),
    )

    result = await identity.verification_status("owner", config)
    assert result == {
        "status": "requires_input",
        "errorCode": "selfie_face_mismatch",
        "verifiedAt": None,
        "repeatedFailures": repeated,
    }
    history.assert_awaited_once_with({"verification_session": "vs_test", "limit": 2})

    if repeated:
        history.side_effect = TimeoutError
        assert await identity.verification_status("owner", config) == {
            **result,
            "repeatedFailures": False,
        }
