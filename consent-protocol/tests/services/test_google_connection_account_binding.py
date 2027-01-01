"""Google service grants cannot silently move to another provider account."""

import asyncio
import json
import time
from dataclasses import replace
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services import google_connector_transition as transition
from hushh_mcp.services.google_connection_scope_policy import selected_grant_scopes
from hushh_mcp.services.google_connection_service import (
    GoogleConnectionError,
    GoogleConnectionService,
)
from hushh_mcp.services.google_connector_transition_store import (
    METADATA_KEY,
    REVOCATIONS_KEY,
    publish_legacy_credential,
)
from hushh_mcp.services.pod_request_signing import VerifiedPod
from tests.google_oauth_test_support import TransactionEngine
from tests.helpers.google_connection_binding import _Db, _service, _store


@pytest.mark.parametrize("service", ["gmail", "contacts", "drive"])
def test_non_calendar_google_scope_fallback_is_unchanged(service):
    scopes, granted, guest_photos = selected_grant_scopes(
        "", ("synthetic.required", "synthetic.optional"), service
    )
    assert scopes == "synthetic.required synthetic.optional"
    assert granted == set()
    assert guest_photos is False


def test_calendar_optional_scope_needs_provider_evidence():
    scopes, granted, guest_photos = selected_grant_scopes(
        "", ("synthetic.required", "synthetic.optional"), "calendar"
    )
    assert scopes == ""
    assert granted == set()
    assert guest_photos is False


@pytest.mark.parametrize("domain", ["hushh.ai", "hussh.ai", "hussh.si"])
def test_google_callback_alias_is_exact_and_environment_scoped(monkeypatch, domain):
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", f"https://uat.one.{domain}")
    callback = f"https://uat.one.{domain}/one/profile/google/oauth/return"
    monkeypatch.setenv("GOOGLE_OAUTH_REDIRECT_URI", callback)
    monkeypatch.setenv(
        "CORS_ALLOWED_ORIGINS",
        "https://uat.one.hushh.ai,https://uat.one.hussh.ai,https://uat.one.hussh.si,https://one.hussh.si",
    )
    service = GoogleConnectionService()
    for alias in ("hushh.ai", "hussh.ai", "hussh.si"):
        expected = f"https://uat.one.{alias}/one/profile/google/oauth/return"
        assert service._redirect_uri(expected) == expected
    for invalid in (
        "https://one.hussh.si/one/profile/google/oauth/return",
        "https://uat.one.hussh.si/other",
        "https://uat.one.hussh.si/one/profile/google/oauth/return?extra=1",
        "https://evil.uat.one.hussh.si/one/profile/google/oauth/return",
    ):
        with pytest.raises(GoogleConnectionError):
            service._redirect_uri(invalid)

    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://uat.one.hussh.si")
    other_domain = "hushh.ai" if domain == "hussh.si" else "hussh.si"
    with pytest.raises(GoogleConnectionError):
        service._redirect_uri(f"https://uat.one.{other_domain}/one/profile/google/oauth/return")


def test_custom_callback_does_not_gain_a_spelling_alias_from_cors(monkeypatch):
    from hushh_mcp.services.oauth_redirect_policy import allowed_oauth_callback_uris

    callback = "https://custom.hushh.ai/one/profile/google/oauth/return"
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://custom.hushh.ai,https://custom.hussh.ai")
    assert allowed_oauth_callback_uris(callback) == frozenset({callback})


@pytest.mark.asyncio
@pytest.mark.parametrize("with_refresh", [True, False])
async def test_different_provider_account_never_reuses_or_replaces_existing_connection(
    monkeypatch, with_refresh
):
    db = _Db({"status": "connected", "provider_subject": "google-a"})
    service = _service(monkeypatch, db, subject="google-b")
    token = {"access_token": "synthetic-new-access"}
    if with_refresh:
        token["refresh_token"] = "synthetic-new-refresh"
    with pytest.raises(GoogleConnectionError) as error:
        await _store(service, token=token)
    assert error.value.status_code == 409
    service._decrypt.assert_not_called()
    service._encrypt.assert_not_called()
    assert not any("INSERT" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
async def test_verified_same_account_can_reuse_its_refresh_token(monkeypatch):
    db = _Db(
        {
            "status": "connected",
            "provider_subject": "google-a",
            "refresh_token_ciphertext": "old",
            "refresh_token_iv": "iv",
        }
    )
    service = _service(monkeypatch, db)
    await _store(
        service,
        token={
            "access_token": "synthetic-access",
            "scope": " ".join(GoogleConnectionService.scopes("calendar", "read")),
        },
    )
    service._decrypt.assert_called_once()
    assert service._encrypt.call_args_list[0].args == ("synthetic-old-refresh",)


@pytest.mark.asyncio
async def test_new_google_service_cannot_invalidate_existing_service_grant(monkeypatch):
    db = _Db(
        {
            "status": "connected",
            "provider_subject": "google-a",
            "refresh_token_ciphertext": "old",
            "refresh_token_iv": "iv",
        },
        grants=["https://www.googleapis.com/auth/calendar.events.readonly"],
    )
    service = _service(monkeypatch, db)
    with pytest.raises(GoogleConnectionError, match="existing Google permissions"):
        await _store(
            service,
            token={
                "access_token": "synthetic-access",
                "scope": "https://www.googleapis.com/auth/calendar.freebusy",
            },
        )
    service._encrypt.assert_not_called()
    assert not any("INSERT" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("subject", ["google-a", "google-b"])
async def test_disconnected_account_requires_fresh_refresh_token(monkeypatch, subject):
    db = _Db({"status": "disconnected", "provider_subject": "google-a"})
    service = _service(monkeypatch, db, subject=subject)
    with pytest.raises(GoogleConnectionError, match="refresh token"):
        await _store(service, token={"access_token": "synthetic-access"})
    service._decrypt.assert_not_called()
    assert not any("INSERT" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
async def test_explicitly_disconnected_account_can_connect_a_new_subject(monkeypatch):
    db = _Db({"status": "disconnected", "provider_subject": "google-a"})
    service = _service(monkeypatch, db, subject="google-b")
    assert await _store(service) == {
        "connected": True,
        "status": "connected",
        "accounts": [{"account_id": "default", "connected": True}],
        "account_limit": 5,
        "completed_account_id": "default",
        "mail_access": "not_requested",
    }
    service._decrypt.assert_not_called()
    writes = [(sql, params) for sql, params in db.calls if "INSERT" in sql]
    assert all(params["subject"] == "google-b" for _, params in writes)
    assert "provider_subject = EXCLUDED.provider_subject" in writes[0][0]
    assert "access_token_ciphertext = :access_ciphertext" in writes[1][0]


@pytest.mark.asyncio
async def test_default_calendar_cannot_duplicate_an_additional_google_subject(monkeypatch):
    db = _Db(additional_subjects=["google-b"])
    service = _service(monkeypatch, db, subject="google-b")
    with pytest.raises(GoogleConnectionError, match="already connected") as error:
        await _store(service)
    assert error.value.status_code == 409
    assert not any("INSERT INTO google_provider_connections" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
async def test_additional_reconnect_rejects_a_different_selected_google_account(monkeypatch):
    service = _service(monkeypatch, _Db())
    monkeypatch.setattr(
        service,
        "_execute_raw_async",
        AsyncMock(
            return_value=SimpleNamespace(data=[{"account_id": "second", "status": "connected"}])
        ),
    )
    with pytest.raises(GoogleConnectionError, match="shown on this Calendar card") as error:
        await service._store_additional_calendar_account(
            user_id="owner",
            token={"access_token": "synthetic-access"},
            profile={"email": "b@example.com"},
            subject="google-b",
            requested_scopes=service.scopes("calendar", "read"),
            oauth_started_at=datetime(2026, 9, 22, tzinfo=UTC),
            attempt_id="synthetic-attempt",
            calendar_account_id="third",
        )
    assert error.value.status_code == 409
    service._encrypt.assert_not_called()


@pytest.mark.asyncio
async def test_missing_verified_subject_fails_before_credential_read(monkeypatch):
    db = _Db()
    service = _service(monkeypatch, db, subject="")
    with pytest.raises(GoogleConnectionError, match="could not be verified"):
        await _store(service)
    assert db.calls == []


@pytest.mark.asyncio
async def test_active_legacy_row_without_subject_requires_reconnection(monkeypatch):
    db = _Db({"status": "connected", "provider_subject": None})
    service = _service(monkeypatch, db)
    with pytest.raises(GoogleConnectionError) as error:
        await _store(service)
    assert error.value.status_code == 409
    service._encrypt.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("level", ["read", "manage"])
async def test_complete_read_and_manage_permissions_remain_supported(monkeypatch, level):
    service = _service(monkeypatch, _Db())
    assert await _store(service, level=level) == {
        "connected": True,
        "status": "connected",
        "accounts": [{"account_id": "default", "connected": True}],
        "account_limit": 5,
        "completed_account_id": "default",
        "mail_access": "not_requested",
    }


class _TransitionDb:
    def __init__(self, *, legacy=True):
        self.registry = {
            "user_id": "owner",
            "hushh_id": "hushh-owner",
            "status": "provisioned",
            "deployment_target": "user_azure",
            "pod_key_id": "pod-key",
            "pod_signing_key_id": "pods_fixture",
            "placement_epoch": 0,
            "backend_metadata": {},
        }
        self.legacy = {
            family: (
                {
                    "user_id": "owner",
                    "status": "connected",
                    "provider_subject": "123456",
                    "google_sub": "123456",
                    "refresh_token_ciphertext": family + "-encrypted",
                    "connected_at": 1,
                }
                if legacy
                else None
            )
            for family in ("google_provider_connections", "kai_gmail_connections")
        }
        self.grants = [{"service": "calendar", "revision": "1"}]
        self.calls = []
        self.engine = TransactionEngine(self)

    def execute_raw(self, sql, params=None):
        self.calls.append((sql, params))
        sql = sql.strip()
        rows = []
        if sql.startswith("SELECT") and "FROM personal_agent_registry" in sql:
            rows = [self.registry] if self.registry else []
        elif sql.startswith("SELECT") and "FROM google_service_grants" in sql:
            rows = [] if "SELECT 1" in sql else self.grants
        elif sql.startswith("UPDATE personal_agent_registry"):
            key = REVOCATIONS_KEY if "'{googleLegacyRevocations}'" in sql else METADATA_KEY
            self.registry["backend_metadata"][key] = json.loads(params["state"])
        else:
            for family, row in self.legacy.items():
                if sql.startswith("SELECT * FROM " + family):
                    rows = [row] if row else []
                elif sql.startswith("UPDATE " + family) and row:
                    row["status"] = "disconnected"
                    if "SET refresh_token_ciphertext=NULL" in sql:
                        for field in ("refresh_token_ciphertext", "access_token_ciphertext"):
                            row[field] = None
                elif sql.startswith("DELETE FROM " + family) and row:
                    self.legacy[family] = None
        return SimpleNamespace(data=rows)


@pytest.fixture
def custody_transition(monkeypatch):
    from hushh_mcp.services import gmail_receipts_service, google_connection_service

    monkeypatch.setenv(
        "GOOGLE_IOS_CONNECTOR_CLIENT_ID", "123456789012-abcdefghijklmnop.apps.googleusercontent.com"
    )
    google = SimpleNamespace(
        refresh_token_for_erasure=lambda row, **_: row["refresh_token_ciphertext"]
    )
    gmail = SimpleNamespace(_decrypt_token=lambda ciphertext, *_: ciphertext)
    monkeypatch.setattr(google_connection_service, "get_google_connection_service", lambda: google)
    monkeypatch.setattr(gmail_receipts_service, "get_gmail_receipts_service", lambda: gmail)
    db = _TransitionDb()
    return db, transition.GoogleConnectorTransitionService(db=db, clock=lambda: 10)


def _transition_mutation(receipt, **changes):
    return transition.TransitionMutation(
        operation="admit",
        transition=receipt,
        connectorId="gmail",
        credentialId="11111111-2222-4333-8444-555555555555",
        clientProfile="hussh_ios",
        podKeyId="pod-key",
        issuedAtMs=10_001,
        epoch=0,
        **changes,
    )


async def _confirm_transition(service, post=None):
    request = {"owner": "owner", "profile": "hussh_ios", "post": post}
    review = await service.prepare(**request, confirmed=False)
    assert review["status"] == "confirmation_required"
    return await service.prepare(**request, confirmed=True, review_id=review["reviewId"])


@pytest.mark.parametrize("confirmed", [False, True])
async def test_pre_review_client_cannot_start_or_auto_approve_replacement(
    custody_transition, confirmed
):
    db, service = custody_transition
    provider = AsyncMock()
    with pytest.raises(
        transition.TransitionRefused, match="GOOGLE_TRANSITION_CLIENT_UPDATE_REQUIRED"
    ):
        await service.prepare(
            owner="owner",
            profile="hussh_ios",
            confirmed=confirmed,
            legacy_client=True,
            post=provider,
        )
    provider.assert_not_awaited()
    assert not any(sql.startswith(("UPDATE", "DELETE")) for sql, _ in db.calls)


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "forged",
        "expired",
        "owner",
        "profile",
        "pod",
        "credential",
        "grant",
        "permission",
        "services",
    ],
)
async def test_legacy_transition_requires_exact_confirmation_before_any_mutation(
    custody_transition, monkeypatch, change
):
    db, service = custody_transition
    provider = AsyncMock()
    request = {"owner": "owner", "profile": "hussh_ios", "post": provider}
    review = await service.prepare(**request, confirmed=False)
    review_id = review.pop("reviewId")
    assert review == {
        "status": "confirmation_required",
        "services": ["calendar", "gmail"],
        "scope": "all_google_project_grants",
    }
    assert review_id.startswith("gcv_") and len(review_id) <= 128
    if change == "missing":
        review_id = None
    elif change == "forged":
        review_id = review_id[:-1] + ("1" if review_id[-1] == "0" else "0")
    elif change == "expired":
        service._clock = lambda: 610
    elif change == "owner":
        request["owner"] = "other"
    elif change == "profile":
        monkeypatch.setenv(
            "GOOGLE_ANDROID_CONNECTOR_CLIENT_ID",
            "123456789012-abcdefghijklmnop.apps.googleusercontent.com",
        )
        request["profile"] = "hussh_android"
    elif change == "pod":
        db.registry["placement_epoch"] += 1
    elif change == "credential":
        db.legacy["google_provider_connections"]["refresh_token_ciphertext"] = "replaced"
    elif change == "grant":
        db.grants[0]["revision"] = "2"
    elif change == "permission":
        db.legacy["kai_gmail_connections"]["send_grant_generation"] = 2
    elif change == "services":
        db.grants.append({"service": "drive", "revision": "2"})
    refreshed = await service.prepare(**request, confirmed=True, review_id=review_id)
    assert refreshed["status"] == "confirmation_required"
    assert refreshed["reviewId"] != review_id
    assert ("drive" in refreshed["services"]) is (change == "services")
    provider.assert_not_awaited()
    assert not any(sql.startswith(("UPDATE", "DELETE")) for sql, _ in db.calls)


@pytest.mark.parametrize("removed", [False, True])
async def test_stale_approval_cannot_replace_a_live_receipt_or_start_without_grants(
    custody_transition, removed
):
    db, service = custody_transition
    provider = AsyncMock(return_value=(200, {}))
    request = {"owner": "owner", "profile": "hussh_ios", "post": provider}
    review = await service.prepare(**request, confirmed=False)
    approval = {**request, "confirmed": True, "review_id": review["reviewId"]}
    if removed:
        db.legacy = {key: None for key in db.legacy}
    else:
        first = await service.prepare(**approval)
    before = len(db.calls)
    with pytest.raises(transition.TransitionRefused, match="GOOGLE_TRANSITION_CONNECTION_CHANGED"):
        await service.prepare(**approval)
    assert not any(sql.startswith(("UPDATE", "DELETE")) for sql, _ in db.calls[before:])
    assert provider.await_count == (0 if removed else 2)
    if not removed:
        state = db.registry["backend_metadata"]["googleConnectorTransition"]
        assert state["id"] == first["transition"]["id"] and state["phase"] == "ready"


async def test_failed_transition_consumes_review_before_retry(custody_transition):
    db, service = custody_transition
    provider = AsyncMock(return_value=(503, {}))
    request = {"owner": "owner", "profile": "hussh_ios", "post": provider}
    review = await service.prepare(**request, confirmed=False)
    db.legacy["google_provider_connections"]["access_token_ciphertext"] = "routine-refresh"
    with pytest.raises(
        transition.TransitionRefused, match="GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED"
    ):
        await service.prepare(**request, confirmed=True, review_id=review["reviewId"])
    assert provider.await_count == 2
    retry = await service.prepare(**request, confirmed=True, review_id=review["reviewId"])
    assert retry["status"] == "confirmation_required" and retry["reviewId"] != review["reviewId"]
    assert provider.await_count == 2


@pytest.mark.parametrize("legacy_client", [False, True])
async def test_a_new_owner_gets_a_noop_transition_without_a_revoke_warning(
    custody_transition, legacy_client
):
    _, configured = custody_transition
    db = _TransitionDb(legacy=False)
    service = transition.GoogleConnectorTransitionService(db=db, clock=configured._clock)
    provider = AsyncMock()
    result = await service.prepare(
        owner="owner",
        profile="hussh_ios",
        confirmed=False,
        legacy_client=legacy_client,
        post=provider,
    )
    assert result["status"] == "ready" and set(result["transition"]) == {"id", "nonce"}
    provider.assert_not_awaited()


@pytest.mark.parametrize("changed", ["pod_key_id", "pod_signing_key_id", "placement_epoch"])
async def test_prepare_rechecks_pod_incarnation_after_provider_await(custody_transition, changed):
    db, service = custody_transition

    async def provider(_url, _form):
        db.registry[changed] = 1 if changed == "placement_epoch" else "replacement-key"
        return 200, {}

    with pytest.raises(transition.TransitionRefused) as refusal:
        await _confirm_transition(service, provider)
    assert refusal.value.code == "GOOGLE_TRANSITION_CONNECTION_CHANGED"
    assert db.registry["backend_metadata"][METADATA_KEY]["phase"] != "ready"


async def test_unreadable_legacy_token_retains_envelopes_and_blocks_fresh_authorization(
    custody_transition, monkeypatch
):
    from hushh_mcp.services import google_connection_service

    db, service = custody_transition

    def unreadable(*args, **kwargs):
        raise ValueError("synthetic sensitive diagnostics")

    monkeypatch.setattr(
        google_connection_service,
        "get_google_connection_service",
        lambda: SimpleNamespace(refresh_token_for_erasure=unreadable),
    )
    provider = AsyncMock()
    with pytest.raises(transition.TransitionRefused) as refusal:
        await _confirm_transition(service, provider)
    assert refusal.value.code == "GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED"
    assert db.registry["backend_metadata"][METADATA_KEY]["phase"] == "blocked"
    assert all(db.legacy.values())
    provider.assert_not_awaited()


@pytest.mark.parametrize("family", ["google_provider_connections", "kai_gmail_connections"])
async def test_prepare_cannot_open_fresh_authorization_during_an_actual_legacy_revoke(
    custody_transition, monkeypatch, family
):
    from hushh_mcp.services import owner_placement_guard, pod_google_oauth
    from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService

    db, service = custody_transition
    service._clock = time.time
    db.registry["deployment_target"] = "shared"
    started, finish = asyncio.Event(), asyncio.Event()

    async def placement(_owner):
        return db.registry["deployment_target"]

    monkeypatch.setattr(owner_placement_guard, "get_owner_hosting_mode", placement)

    async def legacy_provider(*args, **kwargs):
        started.set()
        await finish.wait()
        return 503, {}

    monkeypatch.setattr(pod_google_oauth, "http_post", legacy_provider)

    if family == "google_provider_connections":
        legacy = GoogleConnectionService(db=db)
        legacy._decrypt = lambda envelope, **_: envelope["ciphertext"]
        legacy.status = AsyncMock(return_value={"connected": False, "status": "disconnected"})
        task = asyncio.create_task(legacy.disconnect_service(user_id="owner", service="calendar"))
    else:
        legacy = GmailReceiptsService()
        legacy._db = db
        legacy._fetch_connection_row = lambda **_: dict(db.legacy[family])
        legacy._decrypt_token = lambda ciphertext, *_: ciphertext
        legacy.get_status = AsyncMock(return_value={"connected": False})
        task = asyncio.create_task(legacy.disconnect(user_id="owner"))
    try:
        await asyncio.wait_for(started.wait(), 2)
        db.registry["deployment_target"] = "user_azure"
        assert db.legacy[family]["status"] == "disconnected"
        assert db.legacy[family]["refresh_token_ciphertext"], "the last recovery envelope survives"
        prepare_provider = AsyncMock(return_value=(200, {}))
        with pytest.raises(transition.TransitionRefused) as refusal:
            await service.prepare(
                owner="owner", profile="hussh_ios", confirmed=True, post=prepare_provider
            )
        assert refusal.value.code == "GOOGLE_TRANSITION_BUSY"
        prepare_provider.assert_not_awaited()
    finally:
        finish.set()
        await task
    assert db.registry["backend_metadata"][REVOCATIONS_KEY][family]["phase"] == "unconfirmed"
    warning = await service.prepare(
        owner="owner", profile="hussh_ios", confirmed=False, post=prepare_provider
    )
    assert warning["status"] == "confirmation_required"
    prepare_provider.assert_not_awaited()
    recovered = await service.prepare(
        owner="owner",
        profile="hussh_ios",
        confirmed=True,
        review_id=warning["reviewId"],
        post=prepare_provider,
    )
    assert recovered["status"] == "ready" and db.registry["backend_metadata"][REVOCATIONS_KEY] == {}


async def test_expired_pending_revoke_requires_retained_material_and_provider_confirmation(
    custody_transition,
):
    from hushh_mcp.services.google_connector_transition_store import begin_legacy_revocation

    db, service = custody_transition
    with db.engine.begin() as connection:
        begin_legacy_revocation(
            connection,
            owner="owner",
            family="google_provider_connections",
            row=db.legacy["google_provider_connections"],
        )
    db.registry["backend_metadata"][REVOCATIONS_KEY]["google_provider_connections"][
        "expiresAtMs"
    ] = 1
    provider = AsyncMock(return_value=(503, {}))
    assert (
        await service.prepare(owner="owner", profile="hussh_ios", confirmed=False, post=provider)
    )["status"] == "confirmation_required"
    provider.assert_not_awaited()
    with pytest.raises(transition.TransitionRefused) as refusal:
        await _confirm_transition(service, provider)
    assert refusal.value.code == "GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED"
    assert db.legacy["google_provider_connections"]["refresh_token_ciphertext"]
    assert db.registry["backend_metadata"][METADATA_KEY]["phase"] == "blocked"


async def test_absent_registry_never_creates_assignment_or_discards_recovery_envelope(
    custody_transition,
):
    from hushh_mcp.services.google_connector_transition_store import (
        begin_legacy_revocation,
        finish_legacy_revocation,
    )

    db, _ = custody_transition
    db.registry = None
    row = db.legacy["google_provider_connections"]
    with db.engine.begin() as connection:
        claim = begin_legacy_revocation(
            connection, owner="owner", family="google_provider_connections", row=row
        )
        row["status"] = "disconnected"
    finish_legacy_revocation(
        db, owner="owner", family="google_provider_connections", claim=claim, confirmed=False
    )
    assert db.registry is None and row["refresh_token_ciphertext"]
    assert not any(
        "personal_agent_registry" in sql and sql.startswith(("INSERT", "UPDATE"))
        for sql, _ in db.calls
    )
    with pytest.raises(GoogleConnectionError):
        publish_legacy_credential(
            db,
            "INSERT INTO google_provider_connections VALUES (:user_id)",
            {"user_id": "owner"},
            owner="owner",
        )
    assert not any(sql.startswith("INSERT") for sql, _ in db.calls)
    finish_legacy_revocation(
        db, owner="owner", family="google_provider_connections", claim=claim, confirmed=True
    )
    assert row["refresh_token_ciphertext"] is None


def test_legacy_revocation_rejects_unknown_table_before_database_access(custody_transition):
    from hushh_mcp.services.google_connector_transition_store import finish_legacy_revocation

    db, _ = custody_transition
    before = len(db.calls)
    with pytest.raises(ValueError, match="unsupported legacy credential family"):
        finish_legacy_revocation(
            db, owner="owner", family="personal_agent_registry", claim={}, confirmed=True
        )
    assert len(db.calls) == before


@pytest.mark.parametrize(
    "provider_status,body", [(302, {"status": "redirected"}), (503, {"error": "invalid_token"})]
)
async def test_gmail_revoke_redirect_retains_recovery_and_blocks_fresh_admission(
    custody_transition, monkeypatch, provider_status, body
):
    from hushh_mcp.services import owner_placement_guard, pod_google_oauth
    from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService

    db, service = custody_transition
    db.registry["deployment_target"] = "shared"
    requests = []

    def provider(request):
        requests.append(request)
        assert str(request.url) == pod_google_oauth.REVOKE_URL
        return httpx.Response(
            provider_status,
            headers={"Location": "https://accounts.google.com/signin"},
            json=body,
        )

    original_client = httpx.AsyncClient
    transport = httpx.MockTransport(provider)
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kwargs: original_client(transport=transport, **kwargs)
    )

    async def shared(_owner):
        return "hussh_pods"

    monkeypatch.setattr(owner_placement_guard, "get_owner_hosting_mode", shared)
    legacy = GmailReceiptsService()
    legacy._db = db
    legacy._fetch_connection_row = lambda **_: dict(db.legacy["kai_gmail_connections"])
    legacy._decrypt_token = lambda ciphertext, *_: ciphertext
    legacy.get_status = AsyncMock(return_value={"connected": False})
    await legacy.disconnect(user_id="owner")
    assert db.legacy["kai_gmail_connections"]["refresh_token_ciphertext"]
    assert (
        db.registry["backend_metadata"][REVOCATIONS_KEY]["kai_gmail_connections"]["phase"]
        == "unconfirmed"
    )
    assert len(requests) == 1, "authentication redirects are never followed"
    db.registry["deployment_target"] = "user_azure"
    with pytest.raises(transition.TransitionRefused) as refusal:
        await _confirm_transition(service)
    assert refusal.value.code == "GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED"
    assert db.registry["backend_metadata"][METADATA_KEY]["phase"] == "blocked"


@pytest.mark.parametrize("provider_status", [200, 503])
async def test_legacy_readers_are_fenced_before_revoke_and_outage_keeps_existing_envelopes(
    custody_transition, provider_status
):
    db, service = custody_transition

    async def revoke(_url, form):
        assert all(row["status"] == "disconnected" for row in db.legacy.values())
        assert form["token"].endswith("-encrypted")
        return provider_status, {}

    if provider_status == 503:
        with pytest.raises(transition.TransitionRefused) as error:
            await _confirm_transition(service, revoke)
        assert error.value.code == "GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED"
        assert db.registry["backend_metadata"][METADATA_KEY]["phase"] == "blocked"
    else:
        assert (await _confirm_transition(service, revoke))["status"] == "ready"
    assert all(row["refresh_token_ciphertext"] for row in db.legacy.values())


async def test_verified_pod_connection_cleanup_never_revokes_fresh_google_grants(
    custody_transition,
):
    db, service = custody_transition
    provider = AsyncMock(return_value=(200, {}))
    ready = await _confirm_transition(service, provider)
    principal = VerifiedPod("hushh-owner", key_id="pods_fixture")
    body = _transition_mutation(ready["transition"])
    admitted = await service.mutate(principal, body)
    assert admitted["status"] == "admitted" and len(admitted["reauthAccounts"]) == 2
    assert all(db.legacy.values()), "admission alone is no proof of a pod login"
    completed = body.model_copy(update={"operation": "complete"})
    assert await service.mutate(principal, completed) == {"status": "completed"}
    assert await service.mutate(principal, completed) == {"status": "completed"}
    assert all(row is None for row in db.legacy.values())
    assert provider.await_count == 2, "only the preparation revoked legacy tokens"
    state = json.dumps(db.registry["backend_metadata"])
    assert (
        "-encrypted" not in state
        and "123456" not in state
        and ready["transition"]["nonce"] not in state
    )


@pytest.mark.parametrize("failure", ["nonce", "profile", "key", "epoch", "cutoff", "expiry"])
async def test_transition_admission_rejects_changed_authority_and_replay(
    custody_transition, failure
):
    db, service = custody_transition
    ready = await _confirm_transition(service, AsyncMock(return_value=(200, {})))
    principal = VerifiedPod("hushh-owner", key_id="pods_fixture")
    body = _transition_mutation(ready["transition"])
    if failure == "nonce":
        body = body.model_copy(
            update={
                "transition": transition.TransitionReceipt(id=body.transition.id, nonce="z" * 43)
            }
        )
    elif failure == "profile":
        body = body.model_copy(update={"clientProfile": "hussh_android"})
    elif failure == "key":
        principal = replace(principal, key_id="another-key")
    elif failure == "epoch":
        db.registry["placement_epoch"] = 1
    elif failure == "cutoff":
        body = body.model_copy(update={"issuedAtMs": 9999})
    else:
        service._clock = lambda: 700
    with pytest.raises(transition.TransitionRefused):
        await service.mutate(principal, body)
    assert all(db.legacy.values())


async def test_cleanup_preserves_a_concurrent_replacement_hub_login(custody_transition):
    db, service = custody_transition
    ready = await _confirm_transition(service, AsyncMock(return_value=(200, {})))
    principal = VerifiedPod("hushh-owner", key_id="pods_fixture")
    body = _transition_mutation(ready["transition"])
    await service.mutate(principal, body)
    db.legacy["kai_gmail_connections"].update(
        {"status": "connected", "refresh_token_ciphertext": "replacement-encrypted"}
    )
    with pytest.raises(transition.TransitionRefused):
        await service.mutate(principal, body.model_copy(update={"operation": "complete"}))
    assert db.legacy["kai_gmail_connections"]["refresh_token_ciphertext"] == "replacement-encrypted"


async def test_prepare_retry_after_authorization_begins_never_revokes_an_old_snapshot_again(
    custody_transition,
):
    db, service = custody_transition
    provider = AsyncMock(return_value=(200, {}))
    first = await _confirm_transition(service, provider)
    await service.mutate(
        VerifiedPod("hushh-owner", key_id="pods_fixture"), _transition_mutation(first["transition"])
    )
    second = await service.prepare(
        owner="owner", profile="hussh_ios", confirmed=False, post=provider
    )
    assert second["status"] == "ready" and provider.await_count == 2
    with pytest.raises(transition.TransitionRefused):
        await service.mutate(
            VerifiedPod("hushh-owner", key_id="pods_fixture"),
            _transition_mutation(first["transition"]),
        )


def test_legacy_callback_cannot_publish_after_transition(custody_transition):
    db, _ = custody_transition
    db.registry["backend_metadata"][METADATA_KEY] = {"phase": "ready"}
    with pytest.raises(GoogleConnectionError):
        publish_legacy_credential(
            db,
            "INSERT INTO kai_gmail_connections VALUES (:user_id)",
            {"user_id": "owner"},
            owner="owner",
        )
    assert not any(sql.startswith("INSERT") for sql, _ in db.calls)


@pytest.mark.asyncio
async def test_full_calendar_grant_preserves_management_capability(monkeypatch):
    db = _Db()
    service = _service(monkeypatch, db)
    await _store(
        service,
        level="manage",
        token={
            "access_token": "synthetic-access",
            "refresh_token": "synthetic-refresh",
            "scope": "https://www.googleapis.com/auth/calendar",
        },
    )
    grant = next(params for sql, params in db.calls if "INSERT INTO google_service_grants" in sql)
    assert grant["access_level"] == "manage"


@pytest.mark.asyncio
async def test_management_request_cannot_silently_finish_with_read_only_consent(monkeypatch):
    db = _Db()
    service = _service(monkeypatch, db)
    with pytest.raises(GoogleConnectionError) as error:
        await _store(
            service,
            level="manage",
            token={
                "access_token": "synthetic-access",
                "refresh_token": "synthetic-refresh",
                "scope": "https://www.googleapis.com/auth/calendar.readonly",
            },
        )
    assert error.value.status_code == 403
    assert error.value.reason_code == "google_permission_required"
    assert not any("INSERT" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
async def test_declined_service_scopes_do_not_create_connection_or_grant(monkeypatch):
    db = _Db()
    service = _service(monkeypatch, db)
    with pytest.raises(GoogleConnectionError) as error:
        await _store(
            service,
            token={
                "access_token": "synthetic-access",
                "refresh_token": "synthetic-refresh",
                "scope": "openid email",
            },
        )
    assert error.value.status_code == 403
    assert not any("INSERT" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["connection", "grant"])
async def test_concurrent_replacement_refuses_stale_callback(monkeypatch, boundary):
    db = _Db(accept_connection=boundary != "connection", accept_grant=boundary != "grant")
    service = _service(monkeypatch, db)
    with pytest.raises(GoogleConnectionError) as error:
        await _store(service)
    assert error.value.status_code == 409
    service.status.assert_not_called()
    if boundary == "connection":
        assert not any("INSERT INTO google_service_grants" in sql for sql, _ in db.calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("admitted", [True, False])
async def test_cached_bearer_is_admitted_against_one_provider_grant_snapshot(
    monkeypatch, admitted, shared_hub_owner
):
    # The shared fixture supplies active lifecycle and placement admission before
    # the token read reaches the provider-grant snapshot.

    class SnapshotDb:
        def __init__(self):
            self.calls = []

        def execute_raw(self, sql, params):
            self.calls.append((sql, params))
            if "google_provider_connections" in sql:
                return SimpleNamespace(
                    data=[
                        {
                            "status": "connected",
                            "provider_subject": "google-a",
                            "access_token_expires_at": "2999-01-01T00:00:00+00:00",
                            "access_token_ciphertext": "account-a-ciphertext",
                            "access_token_iv": "iv",
                            "service_status": "connected" if admitted else "disconnected",
                            "service_access_level": "read",
                            "service_scope_csv": " ".join(
                                GoogleConnectionService.scopes("calendar", "read")
                            ),
                        }
                    ]
                )
            # A separate read would see a replacement account's valid grant.
            # The old two-query implementation would wrongly admit A's token.
            return SimpleNamespace(
                data=[
                    {
                        "status": "connected",
                        "access_level": "read",
                        "scope_csv": " ".join(GoogleConnectionService.scopes("calendar", "read")),
                    }
                ]
            )

    db = SnapshotDb()
    service = _service(monkeypatch, db)
    if admitted:
        assert (
            await service.access_token(user_id="owner", service="calendar", access_level="read")
            == "synthetic-old-refresh"
        )
        service._decrypt.assert_called_once_with(
            {"ciphertext": "account-a-ciphertext", "iv": "iv"}, aad="google-connection:owner"
        )
    else:
        with pytest.raises(GoogleConnectionError) as error:
            await service.access_token(user_id="owner", service="calendar", access_level="read")
        assert error.value.status_code == 403
        service._decrypt.assert_not_called()
    assert len(db.calls) == 1
    assert "LEFT JOIN google_service_grants" in db.calls[0][0]
    assert db.calls[0][1] == {"user_id": "owner", "service": "calendar"}


def test_legacy_publication_refusal_names_the_private_agent_for_the_client():
    from hushh_mcp.services.google_connector_transition_store import (
        PRIVATE_AGENT_REQUIRED_REASON,
        legacy_publication_closed,
        require_legacy_publication,
    )

    closed = {
        "deployment_target": "ace",
        "backend_metadata": {"googleConnectorTransition": {"profile": "hussh_web"}},
    }
    assert legacy_publication_closed(closed) is True
    assert legacy_publication_closed({"deployment_target": "ace", "backend_metadata": {}}) is False
    assert legacy_publication_closed(None) is False

    class _Connection:
        def execute(self, *_args, **_kwargs):
            return self

        def mappings(self):
            return self

        def first(self):
            return closed

    with pytest.raises(GoogleConnectionError) as refused:
        require_legacy_publication(_Connection(), "owner")
    assert refused.value.status_code == 409
    assert refused.value.reason_code == PRIVATE_AGENT_REQUIRED_REASON


@pytest.mark.parametrize("lease_epoch", [2, 1])
async def test_calendar_transition_uses_signed_sandbox_placement(
    custody_transition, monkeypatch, lease_epoch
):
    """A pooled lease has an Edge epoch even when there is no durable role file."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import google, pod_identity_auth
    from hushh_mcp.services import (
        pod_hub_client,
        pod_request_signing,
        pod_role,
        pod_self_registration,
    )

    db, service = custody_transition
    signing = Ed25519PrivateKey.generate()
    public = pod_request_signing.public_key_b64(signing)
    db.registry.update(
        deployment_target="ace",
        placement_epoch=2,
        identity_mode="signed",
        pod_signing_pubkey=public,
        pod_signing_key_id=pod_request_signing.signing_key_id(public),
    )
    ready = await _confirm_transition(service, AsyncMock(return_value=(200, {})))
    audience = "https://hub.example.test"
    monkeypatch.setenv("HUSSH_ID", db.registry["hushh_id"])
    monkeypatch.setenv("HUSSH_POD_PLACEMENT_EPOCH", str(lease_epoch))
    monkeypatch.setenv("HUSSH_POD_METADATA_IDENTITY_DISABLED", "1")
    monkeypatch.setattr(pod_role, "cached_role", lambda: pod_role.PRIMARY_AT_ZERO)
    monkeypatch.setattr(pod_role, "durable_storage_configured", lambda: True)
    monkeypatch.setattr(pod_self_registration, "pod_signing_key", lambda: signing)
    monkeypatch.setattr(pod_identity_auth, "pod_hub_identity_auth_enabled", lambda: True)
    monkeypatch.setattr(pod_identity_auth, "pod_hub_expected_audience", lambda: audience)
    registry = SimpleNamespace(get_by_hushh_id=AsyncMock(return_value=db.registry))
    store = SimpleNamespace(consume_nonce=AsyncMock(return_value=True))
    standbys = SimpleNamespace(read_standby=AsyncMock(return_value=None))
    monkeypatch.setattr(pod_identity_auth, "_registry", lambda: registry)
    monkeypatch.setattr(pod_identity_auth, "_identity_store", lambda: store)
    monkeypatch.setattr(pod_identity_auth, "_standby_store", lambda: standbys)
    monkeypatch.setattr(transition, "get_google_connector_transition_service", lambda: service)
    app = FastAPI()
    app.include_router(google.router)
    hub = TestClient(app)
    observed = []

    def post(url, *, headers, data, timeout):
        response = hub.post(url, headers=headers, content=data)
        observed.append(
            (
                pod_request_signing.parse_signature_headers(headers).epoch,
                json.loads(data)["epoch"],
                response.status_code,
            )
        )
        return response

    client = pod_hub_client.PodHubClient(base_url=audience, session=SimpleNamespace(post=post))
    opened = SimpleNamespace(
        connector_id="calendar",
        client_profile="hussh_ios",
        issued_at_ms=10_001,
        credential_id="11111111-2222-4333-8444-555555555555",
    )

    async def send(operation):
        return await transition.pod_transition(
            operation, ready["transition"], opened, pod_key_id="pod-key", client=client
        )

    if lease_epoch == 1:
        with pytest.raises(transition.TransitionRefused) as refused:
            await send("admit")
        assert refused.value.status == 503
        assert observed == [(1, 1, 403)]
        assert db.registry["backend_metadata"][METADATA_KEY]["phase"] == "ready"
        assert all(db.legacy.values())
        return

    admission = await send("admit")
    assert observed == [(2, 2, 200)]
    assert admission["status"] == "admitted"
    assert await send("complete") == {"status": "completed"}
    assert observed[-1] == (2, 2, 200)
    assert store.consume_nonce.await_count == 2
