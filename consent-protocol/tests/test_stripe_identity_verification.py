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
    monkeypatch.setattr(identity, "_uat_key", "")
    monkeypatch.setattr(identity, "_uat_credential_refresh_at", 0.0)
    monkeypatch.setattr(
        identity,
        "get_app_runtime_settings",
        lambda: SimpleNamespace(app_frontend_origin="https://uat.one.hussh.ai"),
    )
    provider = Mock(return_value="rk_live_fixture")
    monkeypatch.setattr(identity, "_read_uat_live_key", provider)
    return provider


@pytest.mark.asyncio
async def test_shared_uat_uses_the_dedicated_live_key(shared_uat, monkeypatch):
    monkeypatch.setenv("STRIPE_IDENTITY_SECRET_KEY", "sk_test_fixture")
    monkeypatch.setenv("STRIPE_IDENTITY_WEBHOOK_SECRET", "whsec_fixture")
    config = await identity.identity_config()
    assert config.mode == "live"
    assert config.key == "rk_live_fixture"
    assert config.webhook_secret is None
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
    shared_uat.side_effect = [PermissionDenied("fixture"), "rk_live_fixture"]
    for _ in range(2):
        with pytest.raises(IdentityVerificationError) as error:
            await identity.identity_config()
        assert error.value.status_code == 503
    shared_uat.assert_called_once()
    clock.return_value = 41.0
    assert (await identity.identity_config()).mode == "live"
    assert shared_uat.call_count == 2


@pytest.mark.asyncio
async def test_explicit_development_configuration_is_preserved(shared_uat, monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("STRIPE_IDENTITY_ENABLED", "true")
    monkeypatch.setenv("STRIPE_IDENTITY_SECRET_KEY", "sk_test_fixture")
    monkeypatch.setenv("STRIPE_IDENTITY_WEBHOOK_SECRET", "whsec_fixture")
    assert (await identity.identity_config()).mode == "test"
    shared_uat.assert_not_called()


@asynccontextmanager
async def _context(value=None):
    yield value


@pytest.mark.asyncio
async def test_shared_uat_reconciles_the_owners_bound_live_session(monkeypatch):
    row = {
        "session_id": "vs_owner",
        "status": "processing",
        "error_code": None,
        "verified_at": None,
    }
    connection = SimpleNamespace(
        fetchrow=AsyncMock(side_effect=[row, {**row, "status": "verified"}]),
        transaction=_context,
    )
    pool = SimpleNamespace(acquire=lambda: _context(connection))
    sessions = SimpleNamespace(
        retrieve_async=AsyncMock(return_value=SimpleNamespace(id="vs_owner"))
    )
    client = SimpleNamespace(
        v1=SimpleNamespace(identity=SimpleNamespace(verification_sessions=sessions))
    )
    monkeypatch.setattr(identity, "get_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(identity, "_stripe_client", lambda _config: _context(client))
    monkeypatch.setattr(identity, "_stripe_state", AsyncMock(return_value=("verified", None)))
    save = AsyncMock()
    monkeypatch.setattr(identity, "_save", save)

    cfg = IdentityConfig(key="", webhook_secret=None, mode="live", return_url="")
    result = await identity.verification_status("owner", cfg)

    assert result["status"] == "verified"
    assert connection.fetchrow.await_args_list[0].args[1:] == ("owner", "live")
    sessions.retrieve_async.assert_awaited_once_with("vs_owner")
    save.assert_awaited_once_with(connection, "owner", "vs_owner", "live", "verified", None)


@pytest.mark.asyncio
async def test_shared_uat_replaces_an_old_test_session_without_importing_its_badge(monkeypatch):
    row = {"mode": "test", "session_id": "vs_old_test", "status": "verified", "error_code": None}
    connection = SimpleNamespace(fetchrow=AsyncMock(return_value=row), transaction=_context)
    pool = SimpleNamespace(acquire=lambda: _context(connection))
    url = "https://verify.stripe.com/start/example"
    session = stripe.identity.VerificationSession.construct_from(
        {
            "id": "vs_NewLive",
            "type": "document",
            "livemode": True,
            "status": "requires_input",
            "url": url,
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )
    sessions = SimpleNamespace(
        retrieve_async=AsyncMock(), create_async=AsyncMock(return_value=session)
    )
    client = SimpleNamespace(
        v1=SimpleNamespace(identity=SimpleNamespace(verification_sessions=sessions))
    )
    monkeypatch.setattr(identity, "get_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(identity, "_stripe_client", lambda _config: _context(client))
    save = AsyncMock()
    monkeypatch.setattr(identity, "_save", save)

    cfg = IdentityConfig(key="", webhook_secret=None, mode="live", return_url="")
    assert await identity.start_verification("owner", cfg) == url
    sessions.retrieve_async.assert_not_called()
    save.assert_awaited_once_with(connection, "owner", "vs_NewLive", "live", "requires_input", None)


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


def _session(
    code=None,
    *,
    session_id="vs_owner",
    url="https://verify.stripe.com/start/resume",
    status="requires_input",
):
    return stripe.identity.VerificationSession.construct_from(
        {
            "id": session_id,
            "type": "document",
            "livemode": False,
            "status": status,
            "url": url,
            "last_error": {"code": code, "reason": "PRIVATE_REASON"} if code is not None else None,
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )


@pytest.fixture
def owner_flow(monkeypatch):
    row = {
        "user_id": "owner",
        "mode": "test",
        "session_id": "vs_owner",
        "status": "requires_input",
        "error_code": None,
        "verified_at": None,
    }
    conn = SimpleNamespace(
        fetchrow=AsyncMock(return_value=row),
        transaction=_context,
        execute=AsyncMock(return_value="UPDATE 1"),
        fetchval=AsyncMock(return_value=False),
    )
    pool = SimpleNamespace(acquire=lambda: _context(conn), fetchrow=conn.fetchrow)
    sessions = SimpleNamespace(
        retrieve_async=AsyncMock(),
        create_async=AsyncMock(
            return_value=_session(
                session_id="vs_fresh", url="https://verify.stripe.com/start/fresh"
            )
        ),
    )
    client = SimpleNamespace(
        v1=SimpleNamespace(identity=SimpleNamespace(verification_sessions=sessions))
    )
    monkeypatch.setattr(identity, "get_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(identity, "_stripe_client", lambda _config: _context(client))
    event = {
        "type": "identity.verification_session.requires_input",
        "livemode": False,
        "data": {"object": {"id": "vs_owner", "object": "identity.verification_session"}},
    }
    monkeypatch.setattr(
        stripe.Webhook, "construct_event", lambda *_: SimpleNamespace(to_dict=lambda: event)
    )
    return IdentityConfig("", "fixture", "test", ""), conn, sessions


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "category", "retryable", "resume"),
    [
        ("document_expired", "document", True, True),
        ("document_type_not_supported", "document", True, False),
        ("document_glare", "document", True, True),
        ("document_blurry", "document", True, True),
        ("document_unverified_other", "document", True, True),
        ("selfie_face_mismatch", "selfie", True, True),
        ("selfie_document_missing_photo", "document", True, True),
        ("selfie_manipulated", "selfie", False, False),
        ("consent_declined", "consent", False, False),
        ("under_supported_age", "eligibility", False, False),
        ("PRIVATE_CODE", "unknown", False, False),
    ],
)
async def test_webhook_persists_only_safe_code_and_owner_get_projects_guidance(
    owner_flow, code, category, retryable, resume
):
    cfg, conn, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(code)
    await identity.receive_webhook(b"", "", cfg)
    safe = "verification_failed" if category == "unknown" else code
    assert conn.execute.await_args.args[1:] == ("owner", "vs_owner", "test", "requires_input", safe)
    # Legacy stored errors must pass through the same allowlist.
    conn.fetchrow.return_value["error_code"] = code
    result = await identity.verification_status("owner", cfg)
    assert result["errorCode"] == result["failure_code"] == safe
    assert result["failure_category"] == category
    assert result["user_summary"] and result["recovery_action"]
    assert result["retryable"] is retryable
    assert result["can_resume_existing_session"] is resume
    assert "PRIVATE" not in str(result) and "vs_owner" not in str(result)
    sessions.create_async.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code", ["consent_declined", "under_supported_age", "selfie_manipulated", "PRIVATE_CODE"]
)
async def test_blocked_error_cannot_resume_or_create(owner_flow, code):
    cfg, conn, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(code)
    assert (
        await identity.start_verification("owner", cfg)
        is identity.VerificationRefusal.RETRY_BLOCKED
    )
    assert "PRIVATE" not in str(conn.execute.await_args)
    sessions.create_async.assert_not_awaited()


@pytest.mark.asyncio
async def test_resume_only_with_current_provider_link_and_active_owner(owner_flow):
    cfg, conn, sessions = owner_flow
    sessions.retrieve_async.return_value = _session("document_expired")
    assert (
        await identity.start_verification("owner", cfg) == "https://verify.stripe.com/start/resume"
    )
    sessions.retrieve_async.assert_awaited_once_with("vs_owner")
    conn.fetchval.return_value = True
    with pytest.raises(IdentityVerificationError, match="profile_required"):
        await identity.start_verification("owner", cfg)
    sessions.create_async.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["document_expired", "document_type_not_supported"])
async def test_retry_without_usable_session_binds_fresh_session(owner_flow, code):
    cfg, conn, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(code, url=None)
    assert (
        await identity.start_verification("owner", cfg) == "https://verify.stripe.com/start/fresh"
    )
    sessions.create_async.assert_awaited_once()
    assert sessions.create_async.await_args.kwargs["options"]["idempotency_key"].startswith(
        "hussh-identity-"
    )
    assert conn.execute.await_args.args[1:] == ("owner", "vs_fresh", "test", "requires_input", None)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["status", "retry", "webhook"])
async def test_reject_other_provider_session_before_reconciliation(owner_flow, operation):
    cfg, conn, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(session_id="vs_other")
    with pytest.raises(IdentityVerificationError, match="identity_session_mismatch"):
        if operation == "status":
            await identity.verification_status("owner", IdentityConfig("", None, "test", ""))
        elif operation == "retry":
            await identity.start_verification("owner", cfg)
        else:
            await identity.receive_webhook(b"", "", cfg)
    conn.execute.assert_not_awaited()
    sessions.create_async.assert_not_awaited()


@pytest.mark.asyncio
async def test_old_webhook_after_replacement_does_not_touch_new_session(owner_flow):
    cfg, conn, sessions = owner_flow
    conn.fetchrow.return_value = None
    await identity.receive_webhook(b"", "", cfg)
    assert conn.fetchrow.await_args.args[1:] == ("vs_owner", "test")
    sessions.retrieve_async.assert_not_awaited()
    conn.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_invalid_hosted_url_never_redirects_or_creates(owner_flow):
    cfg, _, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(
        "document_expired", url="https://verify.stripe.com@other.invalid/PRIVATE"
    )
    with pytest.raises(IdentityVerificationError, match="^identity_provider_unavailable$"):
        await identity.start_verification("owner", cfg)
    sessions.create_async.assert_not_awaited()


@pytest.mark.asyncio
async def test_processing_is_already_submitted_and_never_starts_again(owner_flow):
    cfg, _, sessions = owner_flow
    sessions.retrieve_async.return_value = _session(status="processing")
    result = await identity.start_verification("owner", cfg)
    assert result is identity.VerificationRefusal.ALREADY_SUBMITTED
    sessions.create_async.assert_not_awaited()


def _live_session(*, session_id="vs_owner", status="verified", redacted=False):
    return stripe.identity.VerificationSession.construct_from(
        {
            "id": session_id,
            "type": "document",
            "livemode": True,
            "status": status,
            "url": "https://verify.stripe.com/start/fresh" if status == "requires_input" else None,
            "last_error": None,
            "redaction": {"status": "redacted"} if redacted else None,
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )


@pytest.fixture
def uat_reset(monkeypatch):
    row = {"session_id": "vs_owner"}
    conn = SimpleNamespace(
        fetchrow=AsyncMock(return_value=row),
        transaction=_context,
        execute=AsyncMock(return_value="UPDATE 1"),
    )
    pool = SimpleNamespace(acquire=lambda: _context(conn))
    sessions = SimpleNamespace(
        retrieve_async=AsyncMock(return_value=_live_session()),
        redact_async=AsyncMock(),
    )
    client = SimpleNamespace(
        v1=SimpleNamespace(identity=SimpleNamespace(verification_sessions=sessions))
    )
    monkeypatch.setattr(identity, "get_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(identity, "_stripe_client", lambda _config: _context(client))
    return IdentityConfig("", None, "live", ""), conn, sessions


@pytest.mark.asyncio
async def test_reset_is_refused_outside_shared_uat(uat_reset):
    _, conn, sessions = uat_reset
    for cfg in (
        IdentityConfig("", "whsec_fixture", "live", ""),
        IdentityConfig("", "whsec_fixture", "test", ""),
    ):
        with pytest.raises(IdentityVerificationError) as error:
            await identity.reset_verification("owner", cfg)
        assert (error.value.code, error.value.status_code) == ("identity_reset_unavailable", 404)
    conn.fetchrow.assert_not_awaited()
    sessions.redact_async.assert_not_awaited()


@pytest.mark.asyncio
async def test_reset_redacts_the_owners_bound_session_and_keeps_it_canceled(uat_reset):
    cfg, conn, sessions = uat_reset
    await identity.reset_verification("owner", cfg)
    assert conn.fetchrow.await_args.args[1:] == ("owner", "live")
    sessions.redact_async.assert_awaited_once_with("vs_owner")
    assert conn.execute.await_args.args[1:] == ("owner", "vs_owner", "live", "canceled", None)


@pytest.mark.asyncio
async def test_reset_of_an_already_redacted_session_does_not_redact_again(uat_reset):
    cfg, conn, sessions = uat_reset
    sessions.retrieve_async.return_value = _live_session(redacted=True)
    await identity.reset_verification("owner", cfg)
    sessions.redact_async.assert_not_awaited()
    assert conn.execute.await_args.args[1:] == ("owner", "vs_owner", "live", "canceled", None)


@pytest.mark.asyncio
async def test_reset_waits_while_stripe_is_processing(uat_reset):
    cfg, conn, sessions = uat_reset
    sessions.retrieve_async.return_value = _live_session(status="processing")
    with pytest.raises(IdentityVerificationError) as error:
        await identity.reset_verification("owner", cfg)
    assert (error.value.code, error.value.status_code) == ("identity_processing", 409)
    sessions.redact_async.assert_not_awaited()
    conn.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_reset_without_a_session_touches_nothing(uat_reset):
    cfg, conn, sessions = uat_reset
    conn.fetchrow.return_value = None
    await identity.reset_verification("owner", cfg)
    sessions.retrieve_async.assert_not_awaited()
    sessions.redact_async.assert_not_awaited()
    conn.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_start_after_reset_opens_a_fresh_session_with_a_new_key(uat_reset):
    cfg, conn, sessions = uat_reset
    conn.fetchrow.return_value = {
        "mode": "live",
        "session_id": "vs_owner",
        "status": "canceled",
        "error_code": None,
    }
    conn.fetchval = AsyncMock(return_value=False)
    sessions.retrieve_async.return_value = _live_session(redacted=True)
    sessions.create_async = AsyncMock(
        return_value=_live_session(session_id="vs_fresh", status="requires_input")
    )
    url = await identity.start_verification("owner", cfg)
    assert url == "https://verify.stripe.com/start/fresh"
    key = sessions.create_async.await_args.kwargs["options"]["idempotency_key"]
    first = identity.hashlib.sha256(b"live:owner:first").hexdigest()
    assert key == f"hussh-identity-{identity.hashlib.sha256(b'live:owner:vs_owner').hexdigest()}"
    assert first not in key
    assert conn.execute.await_args.args[1:] == ("owner", "vs_fresh", "live", "requires_input", None)
