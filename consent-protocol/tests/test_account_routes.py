from __future__ import annotations

import asyncio
import base64
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from google.auth.exceptions import TransportError

from api.middleware import (
    require_firebase_auth,
    require_firebase_auth_read_only,
    require_vault_owner_token,
)
from api.routes import account
from hushh_mcp.services import account_deletion_lifecycle_service as lifecycle_module
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionInProgressError,
    AccountDeletionLifecycleService,
)
from hushh_mcp.services.account_service import (
    PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
    PERSONAL_AGENT_DEPROVISION_REQUIRED_MESSAGE,
    AccountService,
)
from hushh_mcp.services.actor_identity_service import (
    ActorIdentityPhoneClaimConflictError,
    ActorIdentityService,
    ActorIdentitySyncUnavailableError,
)


@pytest.fixture(autouse=True)
def _stub_test_phone_start_lookup(monkeypatch):
    """Route unit tests stub the read; real SQL is covered by PostgreSQL tests."""

    async def available(self, *, user_id, phone_number):
        return True

    monkeypatch.setattr(ActorIdentityService, "can_claim_test_phone", available)


def _build_app() -> FastAPI:
    app = FastAPI()
    app.include_router(account.router)
    return app


def test_first_welcome_uses_verified_firebase_email_only_once(monkeypatch):
    from firebase_admin import auth as firebase_auth

    async def admitted_mutation(owner_id, *, operation, **_):
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(owner_id), settled=True
        )

    monkeypatch.setattr(account.account_firebase_mutations, "run", admitted_mutation)
    claims = {}
    sent = []
    user = SimpleNamespace(
        user_metadata=SimpleNamespace(
            creation_timestamp=1_000_000, last_sign_in_timestamp=1_000_001
        ),
        custom_claims=claims,
        email_verified=True,
        email="verified@example.com",
    )
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: object())
    monkeypatch.setattr(firebase_auth, "get_user", lambda *_args, **_kwargs: user)
    monkeypatch.setattr(
        account.account_firebase_mutations,
        "set_welcome_claims",
        lambda _app, _uid, value: claims.update(value),
    )
    monkeypatch.setattr(
        account,
        "get_support_email_service",
        lambda: SimpleNamespace(send_account_notice=lambda **kwargs: sent.append(kwargs)),
    )
    app = _build_app()
    app.dependency_overrides[account.require_firebase_auth] = lambda: "owner-1"
    client = TestClient(app)

    first = client.post("/api/account/welcome", json={"to_email": "attacker@example.com"})
    second = client.post("/api/account/welcome")

    assert first.status_code == 200 and first.json()["status"] == "sent"
    assert second.status_code == 200 and second.json()["status"] == "skipped"
    assert sent == [{"kind": "welcome", "to_email": "verified@example.com"}]


def _configure_firebase_verifier(monkeypatch, *, uid: str) -> None:
    import firebase_admin.auth as firebase_auth

    monkeypatch.setattr(
        "api.utils.firebase_auth.ensure_firebase_auth_admin",
        lambda: (True, "test-project"),
    )
    monkeypatch.setattr(
        "api.utils.firebase_auth.get_firebase_auth_app",
        lambda: object(),
    )
    monkeypatch.setattr(
        firebase_auth,
        "verify_id_token",
        lambda *_args, **_kwargs: {"uid": uid},
    )


def test_cleanup_status_preserves_real_identity_verification_without_account_admission(monkeypatch):
    from uuid import uuid4

    from firebase_admin import auth as firebase_auth

    from api.utils import firebase_auth as verifier
    from hushh_mcp.services import account_deletion_provider_journal as journal

    operation_id = str(uuid4())
    _configure_firebase_verifier(monkeypatch, uid="cleanup-identity")
    verifier._clear_revocation_cache_for_tests()

    verified = []

    def verify(_token, *, app, check_revoked):
        verified.append(check_revoked)
        return {"uid": "cleanup-identity"}

    monkeypatch.setattr(firebase_auth, "verify_id_token", verify)

    def fenced(_uid):
        raise AccountDeletionInProgressError("cleanup pending")

    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", fenced)

    def inspect(uid, *, operation_id=None):
        if uid != "cleanup-identity" or operation_id not in {None, selected}:
            raise journal.CleanupOperationNotFound()
        return {
            "id": selected,
            "state": "cleaning_up",
            "credential_count": 1,
            "retry_after_seconds": 3,
        }

    selected = operation_id
    monkeypatch.setattr(journal, "inspect_for_identity", inspect)
    with TestClient(_build_app()) as client:
        ordinary = client.get(
            "/api/account/session-status", headers={"Authorization": "Bearer fixture-token"}
        )
        assert ordinary.status_code == 423
        status = client.get(
            "/api/account/deletion-cleanup", headers={"Authorization": "Bearer fixture-token"}
        )
        assert status.status_code == 200
        assert status.json()["operation"]["id"] == operation_id
        assert status.headers["cache-control"] == "private, no-store"
        assert status.headers["retry-after"] == "3"
        wrong = client.get(
            "/api/account/deletion-cleanup",
            params={"operation_id": str(uuid4())},
            headers={"Authorization": "Bearer fixture-token"},
        )
        assert wrong.status_code == 404
        assert client.get("/api/account/deletion-cleanup").status_code == 401
    assert True in verified, "cleanup status must retain remote revocation enforcement"
    verifier._clear_revocation_cache_for_tests()


def test_cleanup_continuation_uses_verified_identity_and_exact_review(monkeypatch):
    from uuid import uuid4

    from api.utils import firebase_auth as verifier
    from hushh_mcp.services import account_deletion_provider_journal as journal

    operation_id = str(uuid4())
    _configure_firebase_verifier(monkeypatch, uid="cleanup-identity")
    verifier._clear_revocation_cache_for_tests()
    monkeypatch.setattr(
        journal,
        "inspect_for_identity",
        lambda *_args, **_kwargs: {
            "id": operation_id,
            "state": "action_required",
            "retry_after_seconds": None,
        },
    )
    calls = []

    def authorize(identity, **kwargs):
        calls.append((identity, kwargs))
        if kwargs["inventory_sha256"] != "a" * 64:
            raise journal.ProviderCleanupNotReady()

    monkeypatch.setattr(journal, "authorize_continuation", authorize)
    with TestClient(_build_app()) as client:
        payload = {
            "operation_id": operation_id,
            "inventory_sha256": "a" * 64,
            "accept_local_erasure": True,
        }
        assert (
            client.post("/api/account/deletion-cleanup/continue", json=payload).status_code == 401
        )
        response = client.post(
            "/api/account/deletion-cleanup/continue",
            json=payload,
            headers={"Authorization": "Bearer fixture-token"},
        )
        assert response.status_code == 200
        assert calls == [("cleanup-identity", payload)]
        changed = client.post(
            "/api/account/deletion-cleanup/continue",
            json={**payload, "inventory_sha256": "b" * 64},
            headers={"Authorization": "Bearer fixture-token"},
        )
        assert changed.status_code == 409
        assert (
            client.post(
                "/api/account/deletion-cleanup/continue",
                json={**payload, "owner_id": "other-owner"},
                headers={"Authorization": "Bearer fixture-token"},
            ).status_code
            == 422
        )
    verifier._clear_revocation_cache_for_tests()


def test_refresh_account_identity_requires_firebase_auth():
    client = TestClient(_build_app())
    response = client.post("/api/account/identity/refresh")

    assert response.status_code == 401


def test_account_session_status_is_read_only_and_requires_firebase_auth(monkeypatch):
    app = _build_app()
    client = TestClient(app)
    unauthorized = client.get("/api/account/session-status")
    assert unauthorized.status_code == 401
    assert unauthorized.headers["cache-control"] == "private, no-store"

    app.dependency_overrides[account._require_session_status_auth] = lambda: (
        account.AccountPrincipal("firebase_uid_123", "firebase_uid_123", 0)
    )
    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", lambda _uid: False)
    response = client.get("/api/account/session-status")

    assert response.status_code == 200
    assert response.json() == {
        "active": True,
        "firebase_uid": "firebase_uid_123",
        "owner_id": "firebase_uid_123",
        "account_generation": 0,
    }
    assert response.headers["cache-control"] == "private, no-store"


def test_account_session_status_scopes_remote_revocation_check(monkeypatch):
    async def _run(func, *args, **kwargs):
        assert func is account.verify_firebase_principal
        assert args == ("Bearer firebase-token",)
        assert kwargs == {"check_revoked": True}
        return account.AccountPrincipal("firebase_uid_123", "firebase_uid_123", 0)

    monkeypatch.setattr(account, "run_in_threadpool", _run)

    authenticated_uid = asyncio.run(account._require_session_status_auth("Bearer firebase-token"))

    assert authenticated_uid == account.AccountPrincipal("firebase_uid_123", "firebase_uid_123", 0)


def test_account_session_status_uses_local_uat_liveness_budget(monkeypatch):
    observed_timeout: float | None = None

    async def _run(*_args, **_kwargs):
        return "firebase_uid_123"

    async def _wait_for(awaitable, *, timeout: float):
        nonlocal observed_timeout
        observed_timeout = timeout
        return await awaitable

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setattr(account, "run_in_threadpool", _run)
    monkeypatch.setattr(account.asyncio, "wait_for", _wait_for)

    authenticated_uid = asyncio.run(account._require_session_status_auth("Bearer firebase-token"))

    assert authenticated_uid == "firebase_uid_123"
    assert observed_timeout == account._LOCAL_FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS


def test_account_session_status_keeps_deployed_liveness_budget(monkeypatch):
    observed_timeout: float | None = None

    async def _run(*_args, **_kwargs):
        return "firebase_uid_123"

    async def _wait_for(awaitable, *, timeout: float):
        nonlocal observed_timeout
        observed_timeout = timeout
        return await awaitable

    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setattr(account, "run_in_threadpool", _run)
    monkeypatch.setattr(account.asyncio, "wait_for", _wait_for)

    authenticated_uid = asyncio.run(account._require_session_status_auth("Bearer firebase-token"))

    assert authenticated_uid == "firebase_uid_123"
    assert observed_timeout == account._FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS


def test_account_session_status_performs_one_lifecycle_query(monkeypatch):
    from api.utils import firebase_auth as firebase_auth_module

    firebase_auth_module._clear_revocation_cache_for_tests()
    _configure_firebase_verifier(monkeypatch, uid="single_lifecycle_uid")
    lifecycle_queries = 0

    def _is_tombstoned(uid: str) -> bool:
        nonlocal lifecycle_queries
        assert uid == "single_lifecycle_uid"
        lifecycle_queries += 1
        return False

    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", _is_tombstoned)

    response = TestClient(_build_app()).get(
        "/api/account/session-status",
        headers={"Authorization": "Bearer one-lifecycle-token"},
    )

    assert response.status_code == 200
    assert response.json() == {
        "active": True,
        "firebase_uid": "single_lifecycle_uid",
        "owner_id": "single_lifecycle_uid",
        "account_generation": 0,
    }
    assert lifecycle_queries == 1


def test_account_session_status_revocation_deadline_fails_closed(monkeypatch):
    async def _timed_out(*_args, **_kwargs):
        raise TimeoutError

    monkeypatch.setattr(account, "run_in_threadpool", _timed_out)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(account._require_session_status_auth("Bearer firebase-token"))

    assert exc_info.value.status_code == 503
    assert exc_info.value.detail["code"] == "AUTH_ACCOUNT_STATUS_UNAVAILABLE"
    assert exc_info.value.headers == {
        "Cache-Control": "private, no-store",
        "Retry-After": "3",
    }


def test_account_session_status_returns_terminal_code_for_deleted_uid(monkeypatch):
    from api.utils import firebase_auth as firebase_auth_module

    firebase_auth_module._clear_revocation_cache_for_tests()
    _configure_firebase_verifier(monkeypatch, uid="deleted_uid")
    monkeypatch.setattr(
        AccountDeletionLifecycleService,
        "is_tombstoned",
        lambda uid: uid == "deleted_uid",
    )

    response = TestClient(_build_app()).get(
        "/api/account/session-status",
        headers={"Authorization": "Bearer deleted-lifecycle-token"},
    )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "AUTH_ACCOUNT_NOT_FOUND"
    assert response.json()["detail"]["account_lifecycle"] == "deleted"
    assert response.headers["cache-control"] == "private, no-store"


def test_account_session_status_fails_closed_when_lifecycle_lookup_is_unavailable(monkeypatch):
    from api.utils import firebase_auth as firebase_auth_module

    firebase_auth_module._clear_revocation_cache_for_tests()
    _configure_firebase_verifier(monkeypatch, uid="unavailable_lifecycle_uid")

    def _unavailable(_uid: str):
        raise ConnectionError("database unavailable")

    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", _unavailable)

    response = TestClient(_build_app()).get(
        "/api/account/session-status",
        headers={"Authorization": "Bearer unavailable-lifecycle-token"},
    )

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "AUTH_SESSION_STATUS_UNAVAILABLE"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["retry-after"] == "3"


def test_account_session_status_preserves_deletion_in_progress_state(monkeypatch):
    from api.utils import firebase_auth as firebase_auth_module

    firebase_auth_module._clear_revocation_cache_for_tests()
    _configure_firebase_verifier(monkeypatch, uid="deleting_lifecycle_uid")

    def _deleting(_uid: str):
        raise AccountDeletionInProgressError("busy")

    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", _deleting)

    response = TestClient(_build_app()).get(
        "/api/account/session-status",
        headers={"Authorization": "Bearer deleting-lifecycle-token"},
    )

    assert response.status_code == 423
    assert response.json()["detail"] == {
        "code": "AUTH_ACCOUNT_DELETION_IN_PROGRESS",
        "message": "Account deletion is in progress.",
    }
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["retry-after"] == "2"


def _configure_account_deletion_cleanup_oidc(monkeypatch, *, claims=None):
    monkeypatch.setenv("ACCOUNT_DELETION_CLEANUP_AUDIENCE", "https://backend.example")
    monkeypatch.setenv(
        "ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL",
        "account-deletion-cleanup@example.iam.gserviceaccount.com",
    )
    expected_claims = claims or {
        "email": "account-deletion-cleanup@example.iam.gserviceaccount.com",
        "email_verified": True,
    }

    def _verify(token: str, audience: str):
        assert token == "scheduler-oidc-token"
        assert audience == "https://backend.example"
        return expected_claims

    monkeypatch.setattr(account, "_verify_account_deletion_cleanup_oidc_token", _verify)


def test_account_deletion_cleanup_drain_requires_configured_oidc(monkeypatch):
    monkeypatch.delenv("ACCOUNT_DELETION_CLEANUP_AUDIENCE", raising=False)
    monkeypatch.delenv("ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL", raising=False)

    response = TestClient(_build_app()).post("/api/account/deletion-cleanup/drain")

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "ACCOUNT_DELETION_CLEANUP_OIDC_MISSING"


def test_account_deletion_cleanup_drain_rejects_invalid_oidc_token(monkeypatch):
    _configure_account_deletion_cleanup_oidc(monkeypatch)

    def _reject(*_args, **_kwargs):
        raise ValueError("invalid signature")

    monkeypatch.setattr(account, "_verify_account_deletion_cleanup_oidc_token", _reject)

    response = TestClient(_build_app()).post(
        "/api/account/deletion-cleanup/drain",
        headers={"Authorization": "Bearer wrong-token"},
    )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "ACCOUNT_DELETION_CLEANUP_UNAUTHORIZED"


@pytest.mark.parametrize(
    "claims",
    [
        {
            "email": "another-scheduler@example.iam.gserviceaccount.com",
            "email_verified": True,
        },
        {
            "email": "account-deletion-cleanup@example.iam.gserviceaccount.com",
            "email_verified": False,
        },
    ],
)
def test_account_deletion_cleanup_drain_rejects_wrong_oidc_identity(monkeypatch, claims):
    _configure_account_deletion_cleanup_oidc(monkeypatch, claims=claims)

    response = TestClient(_build_app()).post(
        "/api/account/deletion-cleanup/drain",
        headers={"Authorization": "Bearer scheduler-oidc-token"},
    )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "ACCOUNT_DELETION_CLEANUP_UNAUTHORIZED"


def test_account_deletion_cleanup_drain_maps_oidc_transport_failure_to_retryable_503(monkeypatch):
    _configure_account_deletion_cleanup_oidc(monkeypatch)

    def _unavailable(*_args, **_kwargs):
        raise TransportError("certificate endpoint unavailable")

    monkeypatch.setattr(account, "_verify_account_deletion_cleanup_oidc_token", _unavailable)

    response = TestClient(_build_app()).post(
        "/api/account/deletion-cleanup/drain",
        headers={"Authorization": "Bearer scheduler-oidc-token"},
    )

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "ACCOUNT_DELETION_CLEANUP_OIDC_UNAVAILABLE"
    assert response.headers["retry-after"] == "5"


def test_account_deletion_cleanup_oidc_certificate_request_has_hard_timeout(monkeypatch):
    observed = {}

    class _Request:
        def __call__(self, *args, **kwargs):
            observed["args"] = args
            observed.update(kwargs)
            return object()

    def _verify(_token, request, _audience):
        request("https://certs.example", method="GET", timeout=120)
        return {"email_verified": True}

    monkeypatch.setattr(account, "GoogleAuthRequest", _Request)
    monkeypatch.setattr(account.google_id_token, "verify_oauth2_token", _verify)

    account._verify_account_deletion_cleanup_oidc_token(
        "scheduler-oidc-token",
        "https://backend.example",
    )

    assert observed["args"] == ("https://certs.example",)
    assert observed["timeout"] == account._CLEANUP_OIDC_HTTP_TIMEOUT_SECONDS


@pytest.mark.parametrize("paused_reason", [None, "release_fence_installed"])
def test_account_deletion_cleanup_drain_is_bounded_and_no_store(monkeypatch, paused_reason):
    calls = []
    reported = []

    async def _drain(*, limit: int):
        calls.append(limit)
        return lifecycle_module.AccountDeletionDrainReport(3, paused_reason)

    async def _report(reason: str):
        reported.append(reason)

    _configure_account_deletion_cleanup_oidc(monkeypatch)
    monkeypatch.setattr(account, "drain_account_deletion_cleanup_with_report", _drain)
    monkeypatch.setattr(account, "report_paused_drain", _report)

    response = TestClient(_build_app()).post(
        "/api/account/deletion-cleanup/drain?limit=17",
        headers={"Authorization": "Bearer scheduler-oidc-token"},
    )

    # A release pause stays 2xx (activation requires a 2xx scheduler attempt)
    # but is reported; a stale fence once hid a due deletion behind settled=0.
    assert response.status_code == 200
    assert response.json() == {
        "success": True,
        "settled": 3,
        "limit": 17,
        "paused": paused_reason is not None,
        "paused_reason": paused_reason,
    }
    assert response.headers["cache-control"] == "private, no-store"
    assert calls == [17]
    # The scheduler delivery is the single stall observer, never an idle drain.
    assert reported == ([paused_reason] if paused_reason else [])


@pytest.mark.parametrize("paused_reason", [None, "release_fence_installed"])
def test_account_deletion_cleanup_drain_keeps_email_sweeps_active_during_release_fence(
    monkeypatch, paused_reason
):
    reported = []
    subagent_calls = []
    lifecycle_calls = []
    firebase_app = object()

    async def _drain(*, limit: int):
        return lifecycle_module.AccountDeletionDrainReport(0, paused_reason)

    async def _report(reason: str):
        reported.append(reason)

    async def _drain_subagent(*, limit: int = 10, app=None):
        subagent_calls.append((limit, app))
        return {"sent": 1}

    async def _drain_lifecycle(*, limit: int = 10, app=None):
        lifecycle_calls.append((limit, app))
        return {"sent": 1}

    import hushh_mcp.services.one_lifecycle_reminder_service as lifecycle_email_module
    import hushh_mcp.services.subagent_discovery_email_service as subagent_email_module

    _configure_account_deletion_cleanup_oidc(monkeypatch)
    monkeypatch.setenv("ONE_PLG_WELCOME_EMAIL_SECRET", "s" * 32)
    monkeypatch.setattr(account, "drain_account_deletion_cleanup_with_report", _drain)
    monkeypatch.setattr(account, "report_paused_drain", _report)
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: firebase_app)
    monkeypatch.setattr(subagent_email_module, "drain_due_subagent_emails", _drain_subagent)
    monkeypatch.setattr(lifecycle_email_module, "drain_lifecycle_reminders", _drain_lifecycle)

    response = TestClient(_build_app()).post(
        "/api/account/deletion-cleanup/drain?limit=10",
        headers={"Authorization": "Bearer scheduler-oidc-token"},
    )

    assert response.status_code == 200
    assert response.json()["paused"] is (paused_reason is not None)
    assert response.json()["paused_reason"] == paused_reason
    assert reported == ([paused_reason] if paused_reason else [])
    assert subagent_calls == [(10, None)]
    assert lifecycle_calls == [(10, firebase_app)]


@pytest.mark.parametrize("phone_verified", [True, False, None])
def test_read_account_identity_uses_only_the_admitted_owner_without_sync(
    monkeypatch, phone_verified
):
    owner_id = "acct_" + "a" * 32
    identity = (
        {"user_id": owner_id, "phone_verified": phone_verified, "phone_number": "+12025550101"}
        if phone_verified is not None
        else None
    )

    async def read(self, user_ids):
        assert user_ids == [owner_id]
        return {owner_id: identity} if identity else {}

    async def refuse_write(*_args, **_kwargs):
        pytest.fail("Identity GET must not refresh or write the provider shadow")

    monkeypatch.setattr(ActorIdentityService, "get_many", read)
    monkeypatch.setattr(ActorIdentityService, "sync_from_firebase", refuse_write)
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", refuse_write)
    app = _build_app()
    client = TestClient(app)
    assert client.get("/api/account/identity").status_code == 401
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: owner_id
    response = client.get("/api/account/identity?user_id=another-owner&force=true")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json() == {"success": True, "user_id": owner_id, "identity": identity}


def test_refresh_account_identity_returns_synced_identity(monkeypatch):
    async def _mock_sync(self, firebase_uid: str, force: bool = False):
        assert firebase_uid == "firebase_uid_123"
        assert force is True
        return {"personas": ["investor"], "last_active_persona": "investor"}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "sync_from_firebase", _mock_sync)

    client = TestClient(app)
    response = client.post("/api/account/identity/refresh")

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["user_id"] == "firebase_uid_123"
    assert payload["identity"]["last_active_persona"] == "investor"


def test_upload_account_avatar_requires_firebase_auth():
    client = TestClient(_build_app())
    data_url = "data:image/png;base64," + base64.b64encode(b"small png bytes payload").decode()
    response = client.post("/api/account/avatar", json={"image_data_url": data_url})

    assert response.status_code == 401


@pytest.mark.parametrize(
    "failure,status",
    [
        (None, 200),
        (ValueError, 409),
        (ActorIdentityPhoneClaimConflictError, 409),
        (ActorIdentitySyncUnavailableError, 503),
    ],
)
def test_identity_refresh_explicit_native_phone_intent_is_owner_scoped(
    monkeypatch, failure, status
):
    calls = []

    async def finalize(self, uid, phone):
        calls.append((uid, phone))
        if failure:
            raise failure()
        return {"user_id": uid, "phone_verified": True, "phone_number": phone}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "authenticated-owner"
    monkeypatch.setattr(ActorIdentityService, "finalize_verified_phone_from_firebase", finalize)
    client = TestClient(app)
    response = client.post(
        "/api/account/identity/refresh",
        json={"verified_phone_number": "+919000000001", "user_id": "other-owner"},
    )
    assert response.status_code == status
    assert calls == [("authenticated-owner", "+919000000001")]
    if status == 200:
        assert response.json()["identity"]["phone_number"] == "+919000000001"
    else:
        assert "identity" not in response.json()
    assert (
        client.post(
            "/api/account/identity/refresh", json={"verified_phone_number": "9000000001"}
        ).status_code
        == 422
    )
    assert len(calls) == 1


@pytest.mark.parametrize("failure", [ActorIdentitySyncUnavailableError, ConnectionError])
def test_strict_identity_refresh_fails_closed_instead_of_returning_cached_identity(
    monkeypatch, failure
):
    async def sync(self, firebase_uid, *, force=False, require_success=False):
        assert force is True
        if require_success:
            raise failure()
        return {"user_id": firebase_uid, "phone_verified": True, "phone_number": "+12025550101"}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "sync_from_firebase", sync)
    client = TestClient(app)
    assert client.post("/api/account/identity/refresh").status_code == 200
    response = client.post("/api/account/identity/refresh?require_success=true&force=false")
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "IDENTITY_PROVIDER_UNAVAILABLE"
    assert "identity" not in response.json()


def test_upload_account_avatar_accepts_valid_image_data_url(monkeypatch):
    captured = {}

    async def _mock_set(self, user_id, custom_photo_url):
        captured["user_id"] = user_id
        captured["custom_photo_url"] = custom_photo_url
        return {
            "user_id": user_id,
            "photo_url": custom_photo_url,
            "source": "firebase_auth",
        }

    data_url = (
        "data:image/png;base64,"
        + base64.b64encode(b"\x89PNG\r\n\x1a\n resized avatar bytes").decode()
    )

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "set_custom_photo_url", _mock_set)

    client = TestClient(app)
    response = client.post("/api/account/avatar", json={"image_data_url": data_url})

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["identity"]["photo_url"] == data_url
    assert captured == {"user_id": "firebase_uid_123", "custom_photo_url": data_url}


def test_upload_account_avatar_rejects_non_image_data_url(monkeypatch):
    called = {"value": False}

    async def _mock_set(self, user_id, custom_photo_url):
        called["value"] = True
        return {}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "set_custom_photo_url", _mock_set)

    data_url = (
        "data:text/plain;base64,"
        + base64.b64encode(b"this is definitely not an image payload").decode()
    )

    client = TestClient(app)
    response = client.post("/api/account/avatar", json={"image_data_url": data_url})

    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "AVATAR_INVALID_DATA_URL"
    assert called["value"] is False


def test_upload_account_avatar_rejects_invalid_base64():
    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/avatar",
        json={"image_data_url": "data:image/png;base64,!!!!not-valid-base64!!!!"},
    )

    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "AVATAR_INVALID_BASE64"


def test_upload_account_avatar_rejects_oversize_image():
    oversize_payload = base64.b64encode(b"\x00" * (300 * 1024 + 1)).decode()
    data_url = "data:image/jpeg;base64," + oversize_payload

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post("/api/account/avatar", json={"image_data_url": data_url})

    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "AVATAR_TOO_LARGE"


def test_delete_account_avatar_reverts_to_firebase_photo(monkeypatch):
    captured = {}

    async def _mock_set(self, user_id, custom_photo_url):
        captured["user_id"] = user_id
        captured["custom_photo_url"] = custom_photo_url
        return {"user_id": user_id, "photo_url": "https://firebase.example/photo.png"}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "set_custom_photo_url", _mock_set)

    client = TestClient(app)
    response = client.delete("/api/account/avatar")

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["identity"]["photo_url"] == "https://firebase.example/photo.png"
    assert captured == {"user_id": "firebase_uid_123", "custom_photo_url": None}


def test_upload_account_avatar_maps_persistence_failure(monkeypatch):
    async def _mock_set(self, user_id, custom_photo_url):
        # Write never landed (no shadow row + Firebase sync could not create one).
        return None

    data_url = (
        "data:image/png;base64,"
        + base64.b64encode(b"\x89PNG\r\n\x1a\n resized avatar bytes").decode()
    )

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "set_custom_photo_url", _mock_set)

    client = TestClient(app)
    response = client.post("/api/account/avatar", json={"image_data_url": data_url})

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "AVATAR_PERSISTENCE_UNAVAILABLE"


def test_delete_account_avatar_maps_persistence_failure(monkeypatch):
    async def _mock_set(self, user_id, custom_photo_url):
        return None

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "set_custom_photo_url", _mock_set)

    client = TestClient(app)
    response = client.delete("/api/account/avatar")

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "AVATAR_PERSISTENCE_UNAVAILABLE"


def test_claim_account_phone_requires_firebase_auth():
    client = TestClient(_build_app())
    response = client.post(
        "/api/account/phone/claim", json={"phone_id_token": "phone-claim-sample"}
    )

    assert response.status_code == 401


def test_phone_claim_token_verification_checks_firebase_revocation(monkeypatch):
    from firebase_admin import auth as firebase_auth

    firebase_app = object()

    def _verify(raw_token: str, *, app: object, check_revoked: bool):
        assert raw_token == "phone-claim-sample"
        assert app is firebase_app
        assert check_revoked is True
        return {
            "uid": "phone-session-uid",
            "phone_number": "+16505550101",
            "firebase": {"sign_in_provider": "phone"},
        }

    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: firebase_app)
    monkeypatch.setattr(firebase_auth, "verify_id_token", _verify)

    verified = asyncio.run(account._verify_phone_claim_id_token("phone-claim-sample"))

    assert verified == ("+16505550101", "phone-session-uid")


def test_phone_session_cleanup_intent_never_targets_primary_uid(monkeypatch):
    from firebase_admin import auth as firebase_auth

    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda *_args, **_kwargs: pytest.fail("primary UID must not be looked up for cleanup"),
    )
    monkeypatch.setattr(
        AccountDeletionLifecycleService,
        "record_pending_if_account_state_absent",
        lambda **_kwargs: pytest.fail("primary UID must not receive a phone cleanup intent"),
    )

    status = asyncio.run(
        account._prepare_safe_phone_session_cleanup_intent(
            uid="primary_uid",
            phone_number="+16505550101",
            protected_uid="primary_uid",
        )
    )

    assert status == "protected_primary_uid"


def test_phone_session_cleanup_intent_binds_the_exact_verified_uid(monkeypatch):
    from firebase_admin import auth as firebase_auth

    events = []
    firebase_app = object()

    class _Provider:
        provider_id = "phone"

    class _User:
        uid = "phone-session-uid"
        phone_number = "+16505550101"
        email = None
        provider_data = [_Provider()]

    def _get_user(uid: str, *, app: object):
        events.append(("get", uid, app))
        return _User()

    def _record_pending(*, user_id, expected_phone_digest):
        events.append(("intent", user_id, expected_phone_digest))
        return True

    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: firebase_app)
    monkeypatch.setattr(firebase_auth, "get_user", _get_user)
    monkeypatch.setattr(
        firebase_auth,
        "get_user_by_phone_number",
        lambda *_args, **_kwargs: pytest.fail("phone lookup must never choose cleanup identity"),
    )
    monkeypatch.setattr(
        AccountDeletionLifecycleService,
        "record_pending_if_account_state_absent",
        _record_pending,
    )

    status = asyncio.run(
        account._prepare_safe_phone_session_cleanup_intent(
            uid="phone-session-uid",
            phone_number="+16505550101",
            protected_uid="primary-uid",
        )
    )

    assert status == "pending"
    assert events == [
        ("get", "phone-session-uid", firebase_app),
        (
            "intent",
            "phone-session-uid",
            account.account_deletion_phone_digest("+16505550101"),
        ),
    ]


@pytest.mark.parametrize("cleanup", ["not_phone_only", "pending"])
def test_claim_account_phone_rejects_different_firebase_uid(monkeypatch, cleanup):
    from unittest.mock import AsyncMock

    monkeypatch.setattr(
        account,
        "_verify_phone_claim_id_token",
        AsyncMock(return_value=("+16505550101", "other-firebase")),
    )
    monkeypatch.setattr(
        account, "_prepare_safe_phone_session_cleanup_intent", AsyncMock(return_value=cleanup)
    )
    finalize = AsyncMock()
    monkeypatch.setattr(ActorIdentityService, "finalize_verified_phone_from_firebase", finalize)
    delete = AsyncMock(return_value="deleted")
    monkeypatch.setattr(account, "_delete_firebase_auth_user", delete)
    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    response = TestClient(app).post(
        "/api/account/phone/claim", json={"phone_id_token": "phone-claim-sample"}
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "PHONE_VERIFICATION_CHANGED"
    finalize.assert_not_awaited()
    if cleanup == "pending":
        delete.assert_awaited_once_with(
            "other-firebase",
            intent_kind="phone_orphan",
            expected_phone_digest=account.account_deletion_phone_digest("+16505550101"),
        )
    else:
        delete.assert_not_awaited()


@pytest.mark.parametrize("live_holder", [False, True])
def test_claim_account_phone_releases_a_deleted_accounts_leftover_sign_in(monkeypatch, live_holder):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import phone_holder_release, phone_transfer_authority

    verify = AsyncMock(return_value=("+16505550101", "deleted-account-firebase"))
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", verify)
    monkeypatch.setattr(
        phone_holder_release, "proof_identity_is_deleted", AsyncMock(return_value=True)
    )
    real_sms = []
    monkeypatch.setattr(
        phone_transfer_authority, "assert_real_sms_provider", lambda *args: real_sms.append(args)
    )
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: object())
    cleanup = AsyncMock()
    monkeypatch.setattr(account, "_prepare_safe_phone_session_cleanup_intent", cleanup)
    claim = AsyncMock(
        return_value={"phone_verified": True, "phone_number": "+16505550101"},
        side_effect=account.ActorIdentityPhoneClaimConflictError() if live_holder else None,
    )
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", claim)
    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    response = TestClient(app).post(
        "/api/account/phone/claim", json={"phone_id_token": "phone-claim-sample"}
    )

    assert response.status_code == (409 if live_holder else 200)
    if live_holder:
        assert response.json()["detail"]["code"] == "PHONE_TRANSFER_CONFIRMATION_REQUIRED"
    claim.assert_awaited_once_with(user_id="firebase_uid_123", phone_number="+16505550101")
    # Fresh real SMS is required, and no sign-in is ever deleted on this path.
    assert verify.await_args.kwargs == {"transfer": True} and len(real_sms) == 1
    cleanup.assert_not_awaited()


def test_claim_account_phone_fails_closed_when_cleanup_intent_cannot_persist(monkeypatch):
    claim_called = False

    async def _mock_verify(_raw_claim: str):
        return "+16505550101", "phone-session-uid"

    async def _mock_prepare(**_kwargs):
        return "unavailable"

    async def _mock_claim(self, *, user_id: str, phone_number: str):
        nonlocal claim_called
        claim_called = True
        return {"user_id": user_id, "phone_number": phone_number, "phone_verified": True}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", _mock_verify)
    monkeypatch.setattr(account, "_prepare_safe_phone_session_cleanup_intent", _mock_prepare)
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", _mock_claim)

    response = TestClient(app).post(
        "/api/account/phone/claim",
        json={"phone_id_token": "phone-claim-sample"},
    )

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "PHONE_SESSION_CLEANUP_UNAVAILABLE"
    assert claim_called is False


def test_claim_account_phone_rejects_existing_phone_account_without_claiming(monkeypatch):
    claim_called = False

    async def _mock_verify(_raw_claim: str):
        return "+16505550101", "established-phone-only-account"

    async def _mock_prepare(**_kwargs):
        return "protected_existing_account"

    async def _mock_claim(self, *, user_id: str, phone_number: str):
        nonlocal claim_called
        claim_called = True
        return {"user_id": user_id, "phone_number": phone_number, "phone_verified": True}

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", _mock_verify)
    monkeypatch.setattr(account, "_prepare_safe_phone_session_cleanup_intent", _mock_prepare)
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", _mock_claim)

    response = TestClient(app).post(
        "/api/account/phone/claim",
        json={"phone_id_token": "phone-claim-sample"},
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "PHONE_SESSION_ACCOUNT_CONFLICT"
    assert claim_called is False


def test_claim_account_phone_rejects_invalid_phone_token(monkeypatch):
    async def _mock_verify(raw_claim: str):
        raise HTTPException(
            status_code=401,
            detail={
                "code": "INVALID_PHONE_ID_TOKEN",
                "message": "The phone verification token is invalid or expired.",
            },
        )

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", _mock_verify)

    client = TestClient(app)
    response = client.post("/api/account/phone/claim", json={"phone_id_token": "bad-phone-claim"})

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "INVALID_PHONE_ID_TOKEN"


def test_claim_account_phone_rejects_phone_token_without_phone_number(monkeypatch):
    async def _mock_verify(raw_claim: str):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "PHONE_ID_TOKEN_MISSING_PHONE_NUMBER",
                "message": "The phone verification token does not contain a phone number.",
            },
        )

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", _mock_verify)

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/claim", json={"phone_id_token": "phone-claim-sample"}
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "PHONE_ID_TOKEN_MISSING_PHONE_NUMBER"


def test_claim_account_phone_maps_persistence_failure(monkeypatch):
    async def _mock_verify(raw_claim: str):
        return "+16505550101", "firebase_uid_123"

    async def _mock_finalize(self, user_id: str, phone_number: str):
        return None

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(account, "_verify_phone_claim_id_token", _mock_verify)
    monkeypatch.setattr(
        ActorIdentityService, "finalize_verified_phone_from_firebase", _mock_finalize
    )

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/claim", json={"phone_id_token": "phone-claim-sample"}
    )

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "PHONE_CLAIM_PERSISTENCE_UNAVAILABLE"


def test_start_uat_test_phone_verification_requires_firebase_auth(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")

    client = TestClient(_build_app())
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"}
    )

    assert response.status_code == 401


def test_start_uat_test_phone_verification_returns_challenge_for_allowlisted_number(
    monkeypatch,
):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101,+12025550100")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET", "challenge-secret")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+1 (650) 555-0101"}
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["eligible"] is True
    assert payload["verification_id"].startswith("uat-test-phone:")


def test_start_uat_test_phone_verification_declines_in_prod_without_prod_flag(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"}
    )

    assert response.status_code == 200
    assert response.json()["eligible"] is False


def test_start_uat_test_phone_verification_does_not_use_uat_secrets_in_prod(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"}
    )

    assert response.status_code == 200
    assert response.json()["eligible"] is False


def test_start_uat_test_phone_verification_returns_challenge_in_enabled_prod(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+12025550100,+12025550101")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET", "prod-challenge-secret")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+1 202 555 0100"}
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["eligible"] is True
    assert payload["verification_id"].startswith("uat-test-phone:")


def test_start_uat_test_phone_verification_requires_prod_challenge_secret(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("APP_SIGNING_KEY", "app-signing-key-fallback")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+12025550100")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")
    monkeypatch.delenv("HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET", raising=False)

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+12025550100"}
    )

    assert response.status_code == 200
    assert response.json()["eligible"] is False


@pytest.mark.parametrize("environment", ["uat", "production"])
def test_test_phone_owner_conflict_uses_real_otp_and_confirmation_rechecks(
    monkeypatch, environment
):
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET", "challenge-secret")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET", "challenge-secret")

    async def unavailable(self, *, user_id, phone_number):
        return False

    async def conflict(self, **kwargs):
        raise ActorIdentityPhoneClaimConflictError()

    monkeypatch.setattr(ActorIdentityService, "can_claim_test_phone", unavailable)
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", conflict)
    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    client = TestClient(app)
    start = client.post("/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"})
    assert start.status_code == 200
    assert start.json()["eligible"] is False
    # An older/racing challenge must still be refused at the mutation boundary.
    response = client.post(
        "/api/account/phone/uat-test/confirm",
        json={
            "phone_number": "+16505550101",
            "verification_code": "000000",
            "verification_id": account.create_phone_test_challenge(
                "firebase_uid_123", "+16505550101"
            ),
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "PHONE_TEST_NUMBER_IN_USE"


@pytest.mark.parametrize(
    "path,payload",
    [
        ("/api/account/phone/claim", {"phone_id_token": "phone-proof"}),
        (
            "/api/account/phone/uat-test/confirm",
            {
                "phone_number": "+16505550101",
                "verification_code": "000000",
                "verification_id": "challenge",
            },
        ),
    ],
)
def test_phone_claim_rejects_changed_token_owner_before_verification_or_mutation(
    monkeypatch, path, payload
):
    async def must_not_run(*args, **kwargs):
        pytest.fail("Changed-owner phone verification must stop before proof/mutation")

    monkeypatch.setattr(account, "_verify_phone_claim_id_token", must_not_run)
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", must_not_run)
    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "new-owner"
    response = TestClient(app).post(path, json={**payload, "expected_user_id": "old-owner"})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "PHONE_VERIFICATION_ACCOUNT_CHANGED"


def test_confirm_uat_test_phone_verification_persists_verified_phone(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET", "challenge-secret")

    async def _mock_claim(self, *, user_id: str, phone_number: str, source: str):
        assert user_id == "firebase_uid_123"
        assert phone_number == "+16505550101"
        assert source == "uat_test_phone_claim"
        return {
            "user_id": user_id,
            "phone_number": phone_number,
            "phone_verified": True,
            "source": source,
        }

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", _mock_claim)

    client = TestClient(app)
    start_response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"}
    )
    verification_id = start_response.json()["verification_id"]
    response = client.post(
        "/api/account/phone/uat-test/confirm",
        json={
            "phone_number": "+16505550101",
            "verification_code": "000000",
            "verification_id": verification_id,
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["phone_verified"] is True
    assert payload["identity"]["source"] == "uat_test_phone_claim"


def test_confirm_uat_test_phone_verification_persists_verified_phone_in_enabled_prod(
    monkeypatch,
):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+12025550101")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET", "prod-challenge-secret")

    async def _mock_claim(self, *, user_id: str, phone_number: str, source: str):
        assert user_id == "firebase_uid_123"
        assert phone_number == "+12025550101"
        assert source == "uat_test_phone_claim"
        return {
            "user_id": user_id,
            "phone_number": phone_number,
            "phone_verified": True,
            "source": source,
        }

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"
    monkeypatch.setattr(ActorIdentityService, "claim_verified_phone", _mock_claim)

    client = TestClient(app)
    start_response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+12025550101"}
    )
    verification_id = start_response.json()["verification_id"]
    response = client.post(
        "/api/account/phone/uat-test/confirm",
        json={
            "phone_number": "+12025550101",
            "verification_code": "000000",
            "verification_id": verification_id,
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["phone_verified"] is True
    assert payload["identity"]["source"] == "uat_test_phone_claim"


def test_confirm_uat_test_phone_verification_rejects_cross_environment_challenge(
    monkeypatch,
):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+12025550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET", "uat-challenge-secret")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    start_response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+12025550101"}
    )
    uat_env_verification_id = start_response.json()["verification_id"]

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_ENABLED", "true")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_NUMBERS", "+12025550101")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_PROD_PHONE_TEST_CHALLENGE_SECRET", "prod-challenge-secret")

    response = client.post(
        "/api/account/phone/uat-test/confirm",
        json={
            "phone_number": "+12025550101",
            "verification_code": "000000",
            "verification_id": uat_env_verification_id,
        },
    )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "UAT_PHONE_TEST_INVALID_CHALLENGE"


def test_confirm_uat_test_phone_verification_rejects_wrong_code(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+16505550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "000000")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CHALLENGE_SECRET", "challenge-secret")

    app = _build_app()
    app.dependency_overrides[require_firebase_auth] = lambda: "firebase_uid_123"

    client = TestClient(app)
    start_response = client.post(
        "/api/account/phone/uat-test/start", json={"phone_number": "+16505550101"}
    )
    response = client.post(
        "/api/account/phone/uat-test/confirm",
        json={
            "phone_number": "+16505550101",
            "verification_code": "123456",
            "verification_id": start_response.json()["verification_id"],
        },
    )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "UAT_PHONE_TEST_INVALID_CODE"


def test_list_email_aliases_requires_vault_owner_token():
    client = TestClient(_build_app())
    response = client.get("/api/account/email-aliases")

    assert response.status_code == 401


def test_email_alias_verification_flow_uses_vault_owner(monkeypatch):
    async def _mock_list(self, user_id: str):
        assert user_id == "user_123"
        return [{"email_normalized": "original@example.com", "verification_status": "verified"}]

    async def _mock_start(self, *, user_id: str, email: str):
        assert user_id == "user_123"
        assert email == "Original@Example.com"
        return {
            "alias": {"email_normalized": "original@example.com", "verification_status": "pending"},
            "already_verified": False,
            "review_verification_code": "123456",
        }

    async def _mock_confirm(self, *, user_id: str, email: str, verification_code: str):
        assert user_id == "user_123"
        assert email == "original@example.com"
        assert verification_code == "123456"
        return {"email_normalized": "original@example.com", "verification_status": "verified"}

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(ActorIdentityService, "list_verified_email_aliases", _mock_list)
    monkeypatch.setattr(ActorIdentityService, "request_email_alias_verification", _mock_start)
    monkeypatch.setattr(ActorIdentityService, "confirm_email_alias_verification", _mock_confirm)

    client = TestClient(app)

    list_response = client.get("/api/account/email-aliases")
    assert list_response.status_code == 200
    assert list_response.json()["aliases"][0]["verification_status"] == "verified"

    start_response = client.post(
        "/api/account/email-aliases/verification/start",
        json={"email": "Original@Example.com"},
    )
    assert start_response.status_code == 200
    assert start_response.json()["review_verification_code"] == "123456"

    confirm_response = client.post(
        "/api/account/email-aliases/verification/confirm",
        json={"email": "original@example.com", "verification_code": "123456"},
    )
    assert confirm_response.status_code == 200
    assert confirm_response.json()["alias"]["verification_status"] == "verified"


def test_delete_account_requires_vault_owner_token():
    client = TestClient(_build_app())
    response = client.delete("/api/account/delete")

    assert response.status_code == 401


def _lost_vault_app(
    monkeypatch,
    *,
    phone: str | None = None,
    firebase_phone: str | None = None,
    provider: str = "google.com",
):
    from firebase_admin import auth as firebase_auth

    app = _build_app()
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "user_123"

    async def _identity(_self, _user_ids):
        return {
            "user_123": {
                "phone_number": phone,
                "phone_verified": phone is not None,
            }
        }

    monkeypatch.setattr(ActorIdentityService, "get_many", _identity)
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: object())
    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda *_args, **_kwargs: SimpleNamespace(
            provider_data=[SimpleNamespace(provider_id=provider)],
            phone_number=firebase_phone,
        ),
    )
    return app


def test_lost_vault_options_mask_linked_phone_and_do_not_require_vault(monkeypatch):
    app = _lost_vault_app(monkeypatch, phone="+15551239876")
    response = TestClient(app).get("/api/account/delete-lost-vault/options")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json() == {
        "phone_available": True,
        "phone_hint": "••76",
        "providers": ["google.com"],
    }


def test_lost_vault_options_require_firebase_phone_when_shadow_has_no_claim(monkeypatch):
    app = _lost_vault_app(monkeypatch, firebase_phone="+15551239876")
    response = TestClient(app).get("/api/account/delete-lost-vault/options")

    assert response.status_code == 200
    assert response.json()["phone_available"] is True
    assert response.json()["phone_hint"] == "••76"


def test_lost_vault_delete_cannot_bypass_firebase_phone_when_shadow_has_no_claim(
    monkeypatch,
):
    from firebase_admin import auth as firebase_auth

    app = _lost_vault_app(monkeypatch, firebase_phone="+15551239876")
    deleted = []

    async def _delete(_self, user_id: str, target: str = "both"):
        deleted.append((user_id, target))
        return {"success": True, "account_deleted": True}

    monkeypatch.setattr(AccountService, "delete_account", _delete)
    monkeypatch.setattr(
        firebase_auth,
        "verify_id_token",
        lambda *_args, **_kwargs: {
            "uid": "user_123",
            "auth_time": account.time.time(),
            "firebase": {"sign_in_provider": "google.com"},
        },
    )
    response = TestClient(app).post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer fresh-provider-token"},
        json={"method": "provider"},
    )

    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "ACCOUNT_DELETE_PHONE_PROOF_REQUIRED"
    assert deleted == []


def test_lost_vault_delete_requires_fresh_provider_proof_and_erases_full_account(monkeypatch):
    from firebase_admin import auth as firebase_auth

    app = _lost_vault_app(monkeypatch)
    deleted = []

    async def _delete(_self, user_id: str, target: str = "both"):
        deleted.append((user_id, target))
        return {"success": True, "account_deleted": True, "details": {}}

    async def _delete_firebase(_user_id: str):
        return "deleted"

    monkeypatch.setattr(AccountService, "delete_account", _delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", _delete_firebase)
    monkeypatch.setattr(
        firebase_auth,
        "verify_id_token",
        lambda *_args, **_kwargs: {
            "uid": "user_123",
            "auth_time": account.time.time(),
            "firebase": {"sign_in_provider": "google.com"},
        },
    )
    response = TestClient(app).post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer fresh-provider-token"},
        json={"method": "provider"},
    )

    assert response.status_code == 200
    assert deleted == [("user_123", "both")]
    assert response.json()["ready_to_start_fresh"] is True
    assert response.json()["details"]["firebase_auth_user"] == "deleted"


def test_lost_vault_delete_fails_closed_for_stale_provider_or_missing_phone_proof(monkeypatch):
    from firebase_admin import auth as firebase_auth

    app = _lost_vault_app(monkeypatch, phone="+15551239876")
    deleted = []

    async def _delete(_self, user_id: str, target: str = "both"):
        deleted.append((user_id, target))
        return {"success": True, "account_deleted": True}

    monkeypatch.setattr(AccountService, "delete_account", _delete)
    claims = {
        "uid": "user_123",
        "auth_time": account.time.time() - 600,
        "firebase": {"sign_in_provider": "google.com"},
    }
    monkeypatch.setattr(firebase_auth, "verify_id_token", lambda *_args, **_kwargs: claims)
    client = TestClient(app)
    stale = client.post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer stale-provider-token"},
        json={"method": "phone", "phone_id_token": "phone-token"},
    )
    assert stale.status_code == 401
    assert stale.json()["detail"]["code"] == "ACCOUNT_DELETE_REAUTH_REQUIRED"

    claims["auth_time"] = account.time.time()
    no_phone = client.post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer fresh-provider-token"},
        json={"method": "provider"},
    )
    assert no_phone.status_code == 403
    assert no_phone.json()["detail"]["code"] == "ACCOUNT_DELETE_PHONE_PROOF_REQUIRED"

    claims.update(
        {
            "phone_number": "+15550000000",
            "firebase": {"sign_in_provider": "phone"},
        }
    )
    # A phone token for another number never authorizes erasure, even with a
    # fresh provider session. Distinguish the two signed token payloads.
    monkeypatch.setattr(
        firebase_auth,
        "verify_id_token",
        lambda token, **_kwargs: (
            {
                "uid": "user_123",
                "auth_time": account.time.time(),
                "firebase": {"sign_in_provider": "google.com"},
            }
            if token == "fresh-provider-token"
            else claims
        ),
    )
    wrong_phone = client.post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer fresh-provider-token"},
        json={"method": "phone", "phone_id_token": "wrong-phone-token"},
    )
    assert wrong_phone.status_code == 401
    assert wrong_phone.json()["detail"]["code"] == "ACCOUNT_DELETE_PHONE_PROOF_INVALID"
    assert deleted == []

    # Phone proof cannot stand in for a fresh federated proof of the signed-in UID.
    phone_only = client.post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer wrong-phone-token"},
        json={"method": "phone", "phone_id_token": "wrong-phone-token"},
    )
    assert phone_only.status_code == 401
    assert phone_only.json()["detail"]["code"] == "ACCOUNT_DELETE_REAUTH_REQUIRED"
    assert deleted == []


def test_lost_vault_delete_accepts_matching_fresh_phone_and_reports_pending_identity(monkeypatch):
    from firebase_admin import auth as firebase_auth

    app = _lost_vault_app(monkeypatch, phone="+15551239876")
    deleted = []

    async def _delete(_self, user_id: str, target: str = "both"):
        deleted.append((user_id, target))
        return {"success": True, "account_deleted": True, "details": {}}

    async def _quarantine(_user_id: str):
        return "quarantined"

    monkeypatch.setattr(AccountService, "delete_account", _delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", _quarantine)
    monkeypatch.setattr(
        firebase_auth,
        "verify_id_token",
        lambda token, **_kwargs: (
            {
                "uid": "user_123",
                "auth_time": account.time.time(),
                "firebase": {"sign_in_provider": "google.com"},
            }
            if token == "provider-token"
            else {
                "uid": "phone-session-uid",
                "phone_number": "+15551239876",
                "auth_time": account.time.time(),
                "firebase": {"sign_in_provider": "phone"},
            }
        ),
    )
    response = TestClient(app).post(
        "/api/account/delete-lost-vault",
        headers={"Authorization": "Bearer provider-token"},
        json={"method": "phone", "phone_id_token": "phone-token"},
    )

    assert response.status_code == 200
    assert deleted == [("user_123", "both")]
    assert response.json()["ready_to_start_fresh"] is False
    assert response.json()["details"]["firebase_auth_user"] == "quarantined"


@pytest.mark.parametrize(
    "environment,project",
    [("production", "hushh-pda"), ("uat", "hushh-pda-uat"), ("uat", "hushh-pda")],
)
def test_full_account_cleanup_retains_uid_without_sdk_initialization_or_mutation(
    monkeypatch, environment, project
):
    from unittest.mock import MagicMock

    from firebase_admin import auth as firebase_auth

    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("APP_RUNTIME_PROFILE", "prod" if environment == "production" else "uat")
    initialize = MagicMock(side_effect=RuntimeError("provider unavailable"))
    delete, disable, revoke = MagicMock(), MagicMock(), MagicMock()
    monkeypatch.setattr(lifecycle_module, "get_firebase_auth_app", initialize)
    monkeypatch.setattr(firebase_auth, "delete_user", delete)
    monkeypatch.setattr(firebase_auth, "update_user", disable)
    monkeypatch.setattr(firebase_auth, "revoke_refresh_tokens", revoke)
    outcomes = []
    monkeypatch.setattr(
        AccountDeletionLifecycleService,
        "record_cleanup_outcome",
        lambda _self, **kwargs: outcomes.append(kwargs["attempt"]) or True,
    )
    assert asyncio.run(account._delete_firebase_auth_user("user_123")) == "identity_retained"
    assert len(outcomes) == 1 and outcomes[0].classification == "firebase_shared_identity_retained"
    initialize.assert_not_called()
    delete.assert_not_called()
    disable.assert_not_called()
    revoke.assert_not_called()


@pytest.mark.parametrize("cleanup_status", ["deleted", "not_found", "retry_pending", "quarantined"])
def test_delete_account_defaults_target_to_both(monkeypatch, cleanup_status):
    from firebase_admin import auth as firebase_auth

    deleted_auth_users = []

    async def _mock_delete(self, user_id: str, target: str = "both"):
        assert user_id == "user_123"
        assert target == "both"
        return {"success": True, "deleted_target": "both", "account_deleted": True}

    async def _mock_delete_firebase_user(user_id: str):
        deleted_auth_users.append(user_id)
        return cleanup_status

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "delete_account", _mock_delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", _mock_delete_firebase_user)
    monkeypatch.setattr(
        firebase_auth,
        "get_user_by_phone_number",
        lambda *_args, **_kwargs: pytest.fail(
            "account deletion must never infer a Firebase cleanup UID from a phone number"
        ),
    )

    client = TestClient(app)
    response = client.delete("/api/account/delete")

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["account_deleted"] is True
    assert payload["details"]["firebase_auth_user"] == cleanup_status
    assert payload["ready_to_start_fresh"] is (cleanup_status in {"deleted", "not_found"})
    assert "firebase_phone_orphan_user" not in payload["details"]
    assert deleted_auth_users == ["user_123"]


def test_delete_account_surfaces_quarantined_firebase_identity(monkeypatch):
    async def _mock_delete(self, user_id: str, target: str = "both"):
        assert user_id == "user_123"
        assert target == "both"
        return {"success": True, "deleted_target": "both", "account_deleted": True}

    async def _mock_delete_firebase_user(user_id: str):
        assert user_id == "user_123"
        return "quarantined"

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "delete_account", _mock_delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", _mock_delete_firebase_user)
    response = TestClient(app).delete("/api/account/delete")

    assert response.status_code == 200
    details = response.json()["details"]
    assert details["firebase_auth_user"] == "quarantined"
    assert details["firebase_auth_user_deletion_incomplete"] is True
    assert details["firebase_auth_user_quarantined"] is True


def test_delete_account_forwards_requested_target(monkeypatch):
    deleted_auth_users = []

    async def _mock_delete(
        self,
        user_id: str,
        target: str = "both",
    ):
        assert user_id == "user_123"
        assert target == "investor"
        return {"success": True, "deleted_target": "investor", "remaining_personas": ["ria"]}

    async def _mock_delete_firebase_user(user_id: str):
        deleted_auth_users.append(user_id)
        return "deleted"

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "delete_account", _mock_delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", _mock_delete_firebase_user)

    client = TestClient(app)
    response = client.request(
        "DELETE",
        "/api/account/delete",
        json={"target": "investor"},
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["deleted_target"] == "investor"
    assert payload["remaining_personas"] == ["ria"]
    assert deleted_auth_users == []


def test_delete_account_maps_service_failure_to_500(monkeypatch):
    async def _mock_delete(
        self,
        user_id: str,
        target: str = "both",
    ):
        assert user_id == "user_123"
        assert target == "both"
        return {"success": False, "error": "boom"}

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "delete_account", _mock_delete)

    client = TestClient(app)
    response = client.delete("/api/account/delete")

    assert response.status_code == 500
    assert response.json()["detail"] == "Account deletion failed"


def test_delete_account_returns_actionable_conflict_for_external_agent_resources(
    monkeypatch,
):
    async def _mock_delete(
        self,
        user_id: str,
        target: str = "both",
    ):
        assert user_id == "user_123"
        assert target == "both"
        return {
            "success": False,
            "error": PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
            "error_code": PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
            "account_deleted": False,
        }

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "delete_account", _mock_delete)

    response = TestClient(app).delete("/api/account/delete")

    assert response.status_code == 409
    assert response.json()["detail"] == {
        "code": PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
        "message": PERSONAL_AGENT_DEPROVISION_REQUIRED_MESSAGE,
    }


def test_export_account_data_requires_vault_owner_token():
    client = TestClient(_build_app())
    response = client.get("/api/account/export")

    assert response.status_code == 401


def test_export_account_data_returns_service_payload(monkeypatch):
    class Export:
        closed = False
        produced = False
        remaining_seconds = 240.0

        def __iter__(self):
            yield b'{"success":true,"requested_target":"account","data":{"actor_profile":{"user_id":"user_123"},"encrypted_vault_keys":[]}}'

        def close(self):
            self.closed = True

        def confirm_produced(self):
            self.produced = True

    export = Export()

    def prepare(self, user_id):
        assert user_id == "user_123"
        return export

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "prepare_export", prepare)
    response = TestClient(app).get("/api/account/export?user_id=another_owner")

    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json()["data"]["actor_profile"]["user_id"] == "user_123"
    assert export.closed
    assert export.produced


def test_export_account_data_maps_failure_to_500(monkeypatch):
    def prepare(self, user_id):
        assert user_id == "user_123"
        raise RuntimeError("raw database error")

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "prepare_export", prepare)
    response = TestClient(app).get("/api/account/export")
    assert response.status_code == 500
    assert response.json()["detail"] == "Account export failed"


def test_reset_account_requires_vault_owner_token():
    client = TestClient(_build_app())
    response = client.post("/api/account/reset")

    assert response.status_code == 401


def test_reset_account_returns_reset_payload(monkeypatch):
    async def _mock_reset(self, user_id: str):
        assert user_id == "user_123"
        return {
            "success": True,
            "account_deleted": False,
            "account_reset": True,
            "details": {"onboarding_reset": True},
        }

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "reset_account", _mock_reset)

    client = TestClient(app)
    response = client.post("/api/account/reset")

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["account_deleted"] is False
    assert payload["account_reset"] is True


def test_reset_account_maps_failure_to_500(monkeypatch):
    async def _mock_reset(self, user_id: str):
        assert user_id == "user_123"
        return {"success": False, "error": "account_reset_failed"}

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "reset_account", _mock_reset)

    client = TestClient(app)
    response = client.post("/api/account/reset")

    assert response.status_code == 500
    assert response.json()["detail"] == "Account reset failed"


def test_reset_account_asks_for_the_owners_cloud_to_go_first(monkeypatch):
    async def _mock_reset(self, user_id: str):
        return {"success": False, "error_code": PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE}

    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    monkeypatch.setattr(AccountService, "reset_account", _mock_reset)

    response = TestClient(app).post("/api/account/reset")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE


# --- Delete-order V2: the pod is deprovisioned FIRST, the row deleted LAST --------
# Directive: "delete account also first deprovisions the pod." The guard is call
# ORDER: host teardown must precede the data cascade, and the recovery-anchor row
# delete must follow it, so a mid-delete failure never leaves a billing orphan the
# system cannot name.


@pytest.mark.parametrize("delete_order_v2", ["0", "1"])
def test_external_resource_guard_preserves_pod_and_identity(monkeypatch, delete_order_v2):
    from unittest.mock import AsyncMock

    monkeypatch.setenv("PERSONAL_AGENT_DELETE_ORDER_V2", delete_order_v2)
    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "user_123"}
    delete = AsyncMock(
        return_value={
            "success": False,
            "error_code": account.PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
        }
    )
    firebase = AsyncMock()
    monkeypatch.setattr(AccountService, "delete_account", delete)
    monkeypatch.setattr(account, "_delete_firebase_auth_user", firebase)

    response = TestClient(app).delete("/api/account/delete")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == account.PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE
    delete.assert_awaited_once_with("user_123", target="both")
    firebase.assert_not_awaited()


def test_update_display_name_route_reports_pending_shadow_without_stale_identity(monkeypatch):
    """A shadow that has not caught up is not a failure (the provider committed)
    and is not a fresh identity either: the client re-fetches on ``identity: null``."""
    uid = "firebase_uid_123"
    _configure_firebase_verifier(monkeypatch, uid=uid)
    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", lambda _uid: False)

    async def pending(self, user_id, display_name):
        assert user_id == uid
        return {"user_id": uid, "display_name": "Ayesha S", "shadow_sync": "pending"}

    monkeypatch.setattr(ActorIdentityService, "update_display_name", pending)

    response = TestClient(_build_app()).patch(
        "/api/account/identity/display-name",
        headers={"Authorization": "Bearer token"},
        json={"display_name": "Ayesha S"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["success"] is True
    assert body["user_id"] == uid
    assert body["shadow_sync"] == "pending"
    assert body["identity"] is None
    assert body["display_name"] == "Ayesha S"


def test_update_display_name_route_returns_identity_when_synced(monkeypatch):
    uid = "firebase_uid_123"
    _configure_firebase_verifier(monkeypatch, uid=uid)
    monkeypatch.setattr(AccountDeletionLifecycleService, "is_tombstoned", lambda _uid: False)

    async def synced(self, user_id, display_name):
        return {
            "user_id": uid,
            "display_name": "Ayesha S",
            "email": "a@x.io",
            "shadow_sync": "synced",
        }

    monkeypatch.setattr(ActorIdentityService, "update_display_name", synced)

    response = TestClient(_build_app()).patch(
        "/api/account/identity/display-name",
        headers={"Authorization": "Bearer token"},
        json={"display_name": "Ayesha S"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["shadow_sync"] == "synced"
    assert body["identity"]["display_name"] == "Ayesha S"
    assert body["identity"]["email"] == "a@x.io"
    assert "shadow_sync" not in body["identity"]


def test_account_erasure_plan_excludes_tables_dropped_by_migration_239():
    """Post-239 erasure must not issue SQL against retired server custody."""
    import inspect

    from hushh_mcp.services.account_service import AccountService

    service = AccountService()
    full_delete = inspect.getsource(AccountService._delete_full_account_transaction)
    retired_prefixes = ("kai_plaid_", "kai_funding_")
    assert not any(name.startswith(retired_prefixes) for name in service._delete_by_user_queries)
    assert not any(prefix in full_delete for prefix in retired_prefixes)
    assert "pwm_documents" in full_delete
    assert "_delete_personal_agent_state" in full_delete


def test_local_phone_fixture_requires_isolated_database(monkeypatch):
    from api.routes import account

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("ONE_PUBLIC_PROFILE_FIXTURE_MODE", "true")
    monkeypatch.setenv("DB_HOST", "127.0.0.1")
    monkeypatch.setenv("DB_NAME", "hushh_profile_fixture_test")
    monkeypatch.delenv("DB_UNIX_SOCKET", raising=False)
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_NUMBERS", "+12025550101")
    monkeypatch.setenv("HUSHH_UAT_PHONE_TEST_CODE", "123456")
    assert account._phone_test_enabled()
    monkeypatch.setenv("DB_NAME", "shared_database")
    assert not account._phone_test_enabled()
    monkeypatch.setenv("DB_NAME", "hushh_profile_fixture_test")
    monkeypatch.setenv("DB_HOST", "remote.example.org")
    assert not account._phone_test_enabled()


@pytest.mark.parametrize(
    "request_body,expected",
    [
        ({"cleanup": {"action": "approve"}}, 409),
        ({"target": "ria", "cleanup": {"action": "inspect"}}, 422),
        ({"cleanup": {"action": "approve", "allContentsAccepted": "true"}}, 422),
        ({"cleanup": {"action": "execute", "resources": ["unapproved"]}}, 422),
    ],
)
def test_cloud_cleanup_requires_full_vault_owner_request_and_exact_terms(
    monkeypatch, request_body, expected
):
    from hushh_mcp.services.azure_teardown_store import AzureTeardownStore

    async def available(self):
        return None

    async def forbidden(*args, **kwargs):
        raise AssertionError("incomplete terms must not approve, authorize, or delete")

    monkeypatch.setattr(AzureTeardownStore, "require_completion_contract", available)
    monkeypatch.setattr(AzureTeardownStore, "approve", forbidden)
    monkeypatch.setattr(account, "_perform_account_deletion", forbidden)
    app = _build_app()
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "synthetic-owner"}
    response = TestClient(app).request("DELETE", "/api/account/delete", json=request_body)
    assert response.status_code == expected


def test_start_fresh_is_dark_and_requires_exact_review_and_explicit_confirmation(monkeypatch):
    from uuid import uuid4

    from api.routes import account_registration as registration
    from hushh_mcp.services.account_generation_service import (
        AccountGenerationRefused,
        AccountPrincipal,
    )

    app = _build_app()
    client = TestClient(app)
    claims = {"uid": "identity", "auth_time": 1000}
    calls = []
    monkeypatch.setattr(registration, "verify_account_registration_bearer", lambda _: claims)
    payload = {
        "previous_generation": 0,
        "cleanup_operation": str(uuid4()),
        "enrollment_operation": str(uuid4()),
        "accepted_review_digest": "a" * 64,
        "confirmed": True,
    }
    monkeypatch.delenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", raising=False)
    assert client.get("/api/account/registration-status").status_code == 404
    assert client.post("/api/account/start-fresh", json=payload).status_code == 404
    monkeypatch.setenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "true")
    monkeypatch.setattr(
        registration.AccountGenerationService,
        "registration_status",
        lambda _: {"state": "action_required", "reason": "historical_cleanup_unconfirmed"},
    )
    response = client.get("/api/account/registration-status")
    assert (
        response.json()["state"] == "action_required"
        and response.headers["Cache-Control"] == "private, no-store"
    )

    def confirm(proof, **kwargs):
        calls.append((proof, kwargs))
        if kwargs["accepted_review_digest"] != "a" * 64:
            raise AccountGenerationRefused("generation_review_changed_or_unavailable")
        return AccountPrincipal("identity", "acct_" + "b" * 32, 1)

    monkeypatch.setattr(registration.AccountGenerationService, "confirm_registration", confirm)
    assert (
        client.post("/api/account/start-fresh", json={**payload, "confirmed": False}).status_code
        == 409
    )
    assert (
        client.post("/api/account/start-fresh", json={**payload, "confirmed": 1}).status_code == 422
    )
    assert calls == []
    assert (
        client.post(
            "/api/account/start-fresh", json={**payload, "accepted_review_digest": "c" * 64}
        ).status_code
        == 409
    )
    response = client.post("/api/account/start-fresh", json=payload)
    assert response.status_code == 200 and response.json() == {
        "active": True,
        "firebase_uid": "identity",
        "owner_id": "acct_" + "b" * 32,
        "account_generation": 1,
    }
    assert (
        calls[-1][0] == claims
        and calls[-1][1]["enrollment_operation"] == payload["enrollment_operation"]
    )


async def test_replacement_phone_claim_never_treats_its_retained_identity_as_an_orphan(monkeypatch):
    from unittest.mock import AsyncMock

    owner, identity = "acct_" + "d" * 32, "external-firebase-uid"
    monkeypatch.setattr(
        account.AccountGenerationService,
        "firebase_identity_for_owner",
        lambda captured: identity if captured == owner else None,
    )
    monkeypatch.setattr(
        account, "_verify_phone_claim_id_token", AsyncMock(return_value=("+16505550101", identity))
    )
    prepare = AsyncMock(return_value="protected_primary_uid")
    monkeypatch.setattr(account, "_prepare_safe_phone_session_cleanup_intent", prepare)
    claim = AsyncMock(return_value={"user_id": owner, "phone_verified": True})
    monkeypatch.setattr(
        account.ActorIdentityService, "finalize_verified_phone_from_firebase", claim
    )
    result = await account.claim_account_phone(
        account.PhoneClaimRequest(phone_id_token="synthetic-phone-proof", expected_user_id=owner),  # noqa: S106 - synthetic proof; provider verification is mocked
        owner,
    )
    assert result["user_id"] == owner
    prepare.assert_awaited_once_with(
        uid=identity, phone_number="+16505550101", protected_uid=identity
    )
    claim.assert_awaited_once_with(owner, "+16505550101")
