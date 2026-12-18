from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.routes import db_proxy
from hushh_mcp.constants import ConsentScope


def _build_app() -> FastAPI:
    app = FastAPI()
    app.include_router(db_proxy.router)
    return app


@pytest.mark.asyncio
async def test_validate_vault_owner_token_uses_db_backed_validation(monkeypatch):
    captured: dict[str, object] = {}

    async def _validate_token_with_db(token: str, scope: ConsentScope):
        captured["token"] = token
        captured["scope"] = scope
        return (
            True,
            None,
            SimpleNamespace(user_id="user_123", scope=ConsentScope.VAULT_OWNER),
        )

    monkeypatch.setattr(db_proxy, "validate_token_with_db", _validate_token_with_db)

    await db_proxy.validate_vault_owner_token("consent-token", "user_123")

    assert captured == {
        "token": "consent-token",
        "scope": ConsentScope.VAULT_OWNER,
    }


@pytest.mark.asyncio
async def test_validate_vault_owner_token_invalid_token_returns_401(monkeypatch):
    async def _validate_token_with_db(token: str, scope: ConsentScope):
        return (False, "revoked", None)

    monkeypatch.setattr(db_proxy, "validate_token_with_db", _validate_token_with_db)

    with pytest.raises(HTTPException) as exc:
        await db_proxy.validate_vault_owner_token("revoked-token", "user_123")

    assert exc.value.status_code == 401
    assert exc.value.headers == {"WWW-Authenticate": "Bearer"}
    assert exc.value.detail == "Invalid or expired consent token."


@pytest.mark.asyncio
async def test_validate_vault_owner_token_user_mismatch_returns_403(monkeypatch):
    async def _validate_token_with_db(token: str, scope: ConsentScope):
        return (
            True,
            None,
            SimpleNamespace(user_id="other_user", scope=ConsentScope.VAULT_OWNER),
        )

    monkeypatch.setattr(db_proxy, "validate_token_with_db", _validate_token_with_db)

    with pytest.raises(HTTPException) as exc:
        await db_proxy.validate_vault_owner_token("consent-token", "user_123")

    assert exc.value.status_code == 403
    assert exc.value.detail == "Token userId does not match requested userId"


def test_vault_wrapper_delete_requires_vault_owner_unlock_proof_with_firebase_auth():
    app = _build_app()
    app.dependency_overrides[db_proxy.require_firebase_auth] = lambda: "user_123"
    client = TestClient(app)

    response = client.post(
        "/db/vault/wrapper/delete",
        headers={"Authorization": "Bearer firebase-id-token"},
        json={
            "userId": "user_123",
            "vaultKeyHash": "hash-1",
            "method": "generated_default_web_prf",
            "wrapperId": "cred-1",
        },
    )

    assert response.status_code == 401
    assert response.json()["detail"] == "Missing X-Hushh-Consent header"


@pytest.mark.parametrize(
    ("path", "body"),
    [
        (
            "/db/vault/wrapper/upsert",
            {
                "userId": "user_123",
                "vaultKeyHash": "hash-1",
                "method": "passphrase",
                "encryptedVaultKey": "wrapped",
                "salt": "salt",
                "iv": "iv",
            },
        ),
        ("/db/vault/primary/set", {"userId": "user_123", "primaryMethod": "passphrase"}),
    ],
)
def test_existing_vault_writes_require_owner_proof(path, body):
    app = _build_app()
    app.dependency_overrides[db_proxy.require_firebase_auth] = lambda: "user_123"
    response = TestClient(app).post(path, json=body)
    assert response.status_code == 401
    assert response.json()["detail"] == "Missing X-Hushh-Consent header"


@pytest.mark.parametrize(
    "path,body",
    [
        (
            "/db/vault/wrapper/upsert",
            {
                "userId": "user_123",
                "vaultKeyHash": "hash-1",
                "method": "passphrase",
                "encryptedVaultKey": "wrapped",
                "salt": "salt",
                "iv": "iv",
            },
        ),
        ("/db/vault/primary/set", {"userId": "user_123", "primaryMethod": "passphrase"}),
    ],
)
def test_existing_vault_writes_reject_another_owners_token(path, body):
    app = _build_app()
    app.dependency_overrides[db_proxy.require_firebase_auth] = lambda: "user_123"
    app.dependency_overrides[db_proxy.require_vault_owner_consent_header] = lambda: {
        "user_id": "other"
    }
    response = TestClient(app).post(path, json=body, headers={"x-hushh-client-version": "2.0.0"})
    assert response.status_code == 403


def test_passkey_add_notice_only_after_new_wrapper_commit(monkeypatch):
    calls = []
    state = {"wrappers": []}

    class FakeVault:
        async def get_vault_state(self, _user_id):
            return state

        async def upsert_wrapper(self, **kwargs):
            calls.append("commit")
            state["wrappers"] = [{"method": kwargs["method"], "wrapperId": kwargs["wrapper_id"]}]

    async def send_notice(_user_id, kind):
        calls.append(kind)

    monkeypatch.setattr(db_proxy, "VaultKeysService", FakeVault)
    monkeypatch.setattr(db_proxy, "_send_vault_change_notice", send_notice)
    app = _build_app()
    app.dependency_overrides[db_proxy.require_firebase_auth] = lambda: "user_123"
    app.dependency_overrides[db_proxy.require_vault_owner_consent_header] = lambda: {
        "user_id": "user_123"
    }
    response = TestClient(app).post(
        "/db/vault/wrapper/upsert",
        headers={"x-hushh-client-version": "2.0.0"},
        json={
            "userId": "user_123",
            "vaultKeyHash": "hash-1",
            "method": "generated_default_web_prf",
            "wrapperId": "cred-1",
            "encryptedVaultKey": "wrapped",
            "salt": "salt",
            "iv": "iv",
            "passkeyCredentialId": "cred-1",
            "passkeyPrfSalt": "prf-salt",
            "passkeyRpId": "localhost",
        },
    )
    assert response.status_code == 200
    assert calls == ["commit", "passkey_added"]
    replay = TestClient(app).post(
        "/db/vault/wrapper/upsert",
        headers={"x-hushh-client-version": "2.0.0"},
        json={
            "userId": "user_123",
            "vaultKeyHash": "hash-1",
            "method": "generated_default_web_prf",
            "wrapperId": "cred-1",
            "encryptedVaultKey": "wrapped",
            "salt": "salt",
            "iv": "iv",
            "passkeyCredentialId": "cred-1",
            "passkeyPrfSalt": "prf-salt",
            "passkeyRpId": "localhost",
        },
    )
    assert replay.status_code == 200
    assert calls == ["commit", "passkey_added", "commit"]


@pytest.mark.asyncio
async def test_committed_vault_change_survives_notice_failure_without_secret_log(
    monkeypatch, caplog
):
    from firebase_admin import auth as firebase_auth

    monkeypatch.setattr(db_proxy, "get_firebase_auth_app", lambda: object())
    monkeypatch.setattr(
        firebase_auth,
        "get_user",
        lambda *_args, **_kwargs: SimpleNamespace(
            email="verified@example.com", email_verified=True
        ),
    )

    class FailedMail:
        def send_account_notice(self, **_kwargs):
            raise RuntimeError("provider-private-response")

    monkeypatch.setattr(db_proxy, "get_support_email_service", lambda: FailedMail())
    await db_proxy._send_vault_change_notice("user_123", "passkey_added")
    assert "account_security_email.failed" in caplog.text
    assert "provider-private-response" not in caplog.text


def test_database_http_exception_helper_returns_generic_500_for_unknown_errors():
    with pytest.raises(HTTPException) as exc:
        db_proxy._raise_database_http_exception(RuntimeError("unexpected database error"))

    assert exc.value.status_code == 500
    assert exc.value.detail == "Database error"


def test_vault_wrapper_upsert_passphrase_change_revokes_other_sessions(monkeypatch):
    app = _build_app()
    app.dependency_overrides[db_proxy.require_firebase_auth] = lambda: "user_123"
    app.dependency_overrides[db_proxy.require_vault_owner_consent_header] = lambda: {
        "user_id": "user_123",
        "agent_id": "self",
        "scope": "vault.owner",
        "token": "caller-owner-token",
    }

    state = {
        "wrappers": [
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "old-wrapped",
                "salt": "old-salt",
                "iv": "old-iv",
            }
        ]
    }
    upsert_calls: list[dict] = []
    notice_calls: list[str] = []

    class FakeVaultKeysService:
        async def get_vault_state(self, _user_id):
            return state

        async def upsert_wrapper(self, **kwargs):
            upsert_calls.append(kwargs)
            state["wrappers"][0] = {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": kwargs["encrypted_vault_key"],
                "salt": kwargs["salt"],
                "iv": kwargs["iv"],
            }

    async def fake_notice(_user_id, event):
        notice_calls.append(event)

    monkeypatch.setattr(db_proxy, "VaultKeysService", FakeVaultKeysService)
    monkeypatch.setattr(db_proxy, "_send_vault_change_notice", fake_notice)

    client = TestClient(app)
    changed = client.post(
        "/db/vault/wrapper/upsert",
        headers={"x-hushh-client-version": "2.0.0"},
        json={
            "userId": "user_123",
            "vaultKeyHash": "hash-1",
            "method": "passphrase",
            "wrapperId": "default",
            "encryptedVaultKey": "new-wrapped",
            "salt": "new-salt",
            "iv": "new-iv",
        },
    )
    assert changed.status_code == 200
    assert upsert_calls[0]["revoke_other_sessions_token"] == "caller-owner-token"
    assert upsert_calls[0]["revoke_other_sessions_agent_id"] == "self"
    assert notice_calls == ["passphrase_changed"]

    # Negative control: identical idempotent replay does not emit duplicate notice.
    replay = client.post(
        "/db/vault/wrapper/upsert",
        headers={"x-hushh-client-version": "2.0.0"},
        json={
            "userId": "user_123",
            "vaultKeyHash": "hash-1",
            "method": "passphrase",
            "wrapperId": "default",
            "encryptedVaultKey": "new-wrapped",
            "salt": "new-salt",
            "iv": "new-iv",
        },
    )
    assert replay.status_code == 200
    assert notice_calls == ["passphrase_changed"]


@pytest.mark.asyncio
async def test_passphrase_upsert_rolls_back_atomically_when_revocation_fails_and_recovers_on_retry(
    monkeypatch,
):
    from unittest.mock import AsyncMock

    from sqlalchemy import create_engine, text
    from sqlalchemy.pool import StaticPool

    from db.db_client import DatabaseClient
    from hushh_mcp.consent.token import is_token_revoked, issue_token
    from hushh_mcp.services import consent_db
    from hushh_mcp.services.consent_db import ConsentDBService
    from hushh_mcp.services.vault_keys_service import VaultKeysService

    engine = create_engine(
        "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    with engine.begin() as conn:
        conn.execute(
            text("CREATE TABLE vault_keys (user_id TEXT PRIMARY KEY, vault_key_hash TEXT NOT NULL)")
        )
        conn.execute(
            text(
                "CREATE TABLE vault_key_wrappers ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, "
                "method TEXT NOT NULL, wrapper_id TEXT NOT NULL, "
                "encrypted_vault_key TEXT NOT NULL, salt TEXT NOT NULL, iv TEXT NOT NULL, "
                "passkey_credential_id TEXT, passkey_prf_salt TEXT, passkey_rp_id TEXT, "
                "passkey_provider TEXT, passkey_device_label TEXT, passkey_last_used_at BIGINT, "
                "created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, "
                "UNIQUE (user_id, method, wrapper_id))"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE internal_access_events ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, token_id TEXT, user_id TEXT, "
                "agent_id TEXT, scope TEXT, action TEXT, issued_at BIGINT, expires_at BIGINT, "
                "scope_description TEXT, metadata TEXT, request_id TEXT)"
            )
        )
        conn.execute(
            text("INSERT INTO vault_keys (user_id, vault_key_hash) VALUES ('u-atomic', 'hash-ok')")
        )
        conn.execute(
            text(
                "INSERT INTO vault_key_wrappers "
                "(user_id, method, wrapper_id, encrypted_vault_key, salt, iv, created_at, updated_at) "
                "VALUES ('u-atomic', 'passphrase', 'default', 'old-ct', 'old-salt', 'old-iv', 1, 1)"
            )
        )

    db_client = DatabaseClient(engine=engine)
    vault_svc = VaultKeysService()
    consent_svc = ConsentDBService()
    monkeypatch.setattr(vault_svc, "_get_db", lambda: db_client)
    monkeypatch.setattr(consent_svc, "_get_db", lambda: db_client)
    monkeypatch.setattr(consent_db, "append_event_receipt", AsyncMock())

    tok_a = issue_token("u-atomic", "self", "vault.owner", expires_in_ms=600_000)
    tok_b = issue_token("u-atomic", "self", "vault.owner", expires_in_ms=601_000)
    tok_dev = issue_token("u-atomic", "device:mobile-1", "vault.owner", expires_in_ms=600_000)
    with engine.begin() as conn:
        for tok in (tok_a, tok_b, tok_dev):
            conn.execute(
                text(
                    "INSERT INTO internal_access_events "
                    "(token_id, user_id, agent_id, scope, action, issued_at, expires_at) "
                    "VALUES (:tok, 'u-atomic', :agent, 'vault.owner', 'CONSENT_GRANTED', :iat, :exp)"
                ),
                {
                    "tok": tok.token,
                    "agent": str(tok.agent_id),
                    "iat": tok.issued_at,
                    "exp": tok.expires_at,
                },
            )

    real_revoke = consent_db.revoke_other_owner_sessions_on_connection
    attempts = {"count": 0}

    def fail_once(*args, **kwargs):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("transient ledger outage")
        return real_revoke(*args, **kwargs)

    monkeypatch.setattr(consent_db, "revoke_other_owner_sessions_on_connection", fail_once)

    # Attempt 1 fails during revocation -> wrapper write must roll back atomically!
    with pytest.raises(RuntimeError, match="transient ledger outage"):
        await vault_svc.upsert_wrapper(
            user_id="u-atomic",
            vault_key_hash="hash-ok",
            method="passphrase",
            wrapper_id="default",
            encrypted_vault_key="new-ct",
            salt="new-salt",
            iv="new-iv",
            revoke_other_sessions_token=tok_a.token,
            revoke_other_sessions_agent_id="self",
        )
    with engine.connect() as conn:
        saved_ct = conn.execute(
            text(
                "SELECT encrypted_vault_key FROM vault_key_wrappers "
                "WHERE user_id='u-atomic' AND method='passphrase'"
            )
        ).scalar_one()
    assert saved_ct == "old-ct"
    assert is_token_revoked(tok_b.token) is False

    # Attempt 2 (identical retry) atomically commits BOTH new passphrase wrapper AND revocations.
    assert (
        await vault_svc.upsert_wrapper(
            user_id="u-atomic",
            vault_key_hash="hash-ok",
            method="passphrase",
            wrapper_id="default",
            encrypted_vault_key="new-ct",
            salt="new-salt",
            iv="new-iv",
            revoke_other_sessions_token=tok_a.token,
            revoke_other_sessions_agent_id="self",
        )
        is True
    )
    with engine.connect() as conn:
        saved_ct = conn.execute(
            text(
                "SELECT encrypted_vault_key FROM vault_key_wrappers "
                "WHERE user_id='u-atomic' AND method='passphrase'"
            )
        ).scalar_one()
    assert saved_ct == "new-ct"
    assert await consent_svc.is_token_active(
        "u-atomic", "vault.owner", "self", token_id=tok_a.token
    )
    assert not await consent_svc.is_token_active(
        "u-atomic", "vault.owner", "self", token_id=tok_b.token
    )
    assert not await consent_svc.is_token_active(
        "u-atomic", "vault.owner", "device:mobile-1", token_id=tok_dev.token
    )
    assert is_token_revoked(tok_b.token) is True
    assert is_token_revoked(tok_dev.token) is True
    engine.dispose()
