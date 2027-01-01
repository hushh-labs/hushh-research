"""Desktop sign-in: who may approve, and that one code signs in one app once."""

from __future__ import annotations

import base64
import hashlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from firebase_admin import auth as firebase_auth
from sqlalchemy import create_engine

from api.middleware import require_firebase_auth
from api.routes import account, desktop_sign_in
from db.db_client import DatabaseClient
from hushh_mcp.services import desktop_sign_in_service, trusted_device_service
from hushh_mcp.services.account_generation_service import AccountGenerationService
from tests.pkm_conformance import postgres_harness

VERIFIER = "v" * 43
CHALLENGE = (
    base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).decode().rstrip("=")
)
BEARER = {"Authorization": "Bearer synthetic"}

needs_postgres = pytest.mark.skipif(
    postgres_harness.find_pg_bin() is None, reason="PostgreSQL unavailable"
)


@pytest.fixture(scope="module")
def pg():
    old = postgres_harness.MIGRATIONS
    postgres_harness.MIGRATIONS = []
    server = postgres_harness.TempPostgres()
    try:
        server.start()
        base = Path(__file__).resolve().parents[1] / "db/migrations"
        for name in (
            "121_trusted_devices.sql",
            "122_trusted_device_repair.sql",
            "124_trusted_device_vault_handoff.sql",
        ):
            server.apply_file(base / name)
        yield server
    finally:
        postgres_harness.MIGRATIONS = old
        server.stop()


@pytest.fixture
def db(pg, monkeypatch):
    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")
    pg.execute("DELETE FROM trusted_device_authorizations")
    pg.execute("DELETE FROM trusted_device_audit_events")
    monkeypatch.setattr(trusted_device_service, "get_db", lambda: DatabaseClient(engine))
    yield pg
    engine.dispose()


@pytest.fixture
def firebase(monkeypatch):
    """Only the Firebase edge is faked; claims and the user record can be changed per test."""
    state = SimpleNamespace(
        claims={"uid": "user-1", "firebase": {"sign_in_provider": "google.com"}},
        user=SimpleNamespace(disabled=False, tokens_valid_after_timestamp=1_000),
        minted=[],
    )

    def mint(uid, claims, app=None):  # noqa: ARG001
        state.minted.append((uid, claims))
        return b"custom-token"

    monkeypatch.setattr(firebase_auth, "verify_id_token", lambda *_a, **_k: dict(state.claims))
    monkeypatch.setattr(firebase_auth, "get_user", lambda *_a, **_k: state.user)
    monkeypatch.setattr(firebase_auth, "create_custom_token", mint)
    monkeypatch.setattr(
        AccountGenerationService, "firebase_identity_for_owner", staticmethod(lambda owner: owner)
    )
    monkeypatch.setattr(account, "get_firebase_auth_app", lambda: object())
    monkeypatch.setattr(desktop_sign_in, "get_firebase_auth_app", lambda: object())
    return state


@pytest.fixture
def client(monkeypatch, firebase):
    monkeypatch.setenv("DESKTOP_SIGN_IN_ENABLED", "true")
    monkeypatch.delenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", raising=False)
    desktop_sign_in.limiter.reset()
    app = FastAPI()
    app.state.limiter = desktop_sign_in.limiter
    app.include_router(desktop_sign_in.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "user-1"
    return TestClient(app)


def _approve(client):
    return client.post(
        "/api/auth/desktop/approve", json={"code_challenge": CHALLENGE}, headers=BEARER
    )


def _exchange(client, code, verifier=VERIFIER):
    return client.post("/api/auth/desktop/exchange", json={"code": code, "code_verifier": verifier})


@needs_postgres
def test_approved_code_mints_the_bound_account_and_is_stored_only_as_a_hash(client, db, firebase):
    approved = _approve(client)
    code = approved.json()["code"]
    stored = db.execute("SELECT * FROM trusted_device_authorizations")
    exchanged = _exchange(client, code)

    assert approved.status_code == 200
    assert code not in repr(stored)
    assert exchanged.json() == {"custom_token": "custom-token"}
    assert "no-store" in exchanged.headers["cache-control"]
    uid, claims = firebase.minted[0]
    assert uid == claims["hussh_account_owner"] == "user-1"
    assert claims["hussh_account_lane"] == account.current_auth_lane()
    assert claims["desktop_session"] is True
    # It must not pass for a registered device, which has different authority.
    assert "trusted_device_id" not in claims


@needs_postgres
def test_wrong_verifier_is_refused_without_burning_the_code_and_reuse_is_refused(client, db):
    code = _approve(client).json()["code"]

    assert _exchange(client, code, "w" * 43).status_code == 400
    assert _exchange(client, code).status_code == 200
    reused = _exchange(client, code)
    assert reused.status_code == 400
    assert reused.json()["detail"]["code"] == "DESKTOP_SIGN_IN_EXPIRED"


@needs_postgres
def test_code_expires_after_two_minutes(client, db, firebase, monkeypatch):
    now = trusted_device_service._now_ms()
    code = _approve(client).json()["code"]
    monkeypatch.setattr(desktop_sign_in_service, "_now_ms", lambda: now + 121_000)

    assert _exchange(client, code).status_code == 400
    assert firebase.minted == []


@needs_postgres
def test_simultaneous_exchanges_have_one_winner(client, db):
    """Guards the single-use promise under a real database race."""
    code = _approve(client).json()["code"]
    service = desktop_sign_in_service.DesktopSignInService

    with ThreadPoolExecutor(8) as pool:
        results = list(
            pool.map(lambda _: service().exchange(code=code, code_verifier=VERIFIER), range(8))
        )

    assert sum(result is not None for result in results) == 1


@needs_postgres
@pytest.mark.parametrize("change", ["disabled", "signed_out_everywhere"])
def test_account_stopped_after_approval_gets_no_token(client, db, firebase, change):
    code = _approve(client).json()["code"]
    if change == "disabled":
        firebase.user.disabled = True
    else:
        firebase.user.tokens_valid_after_timestamp = trusted_device_service._now_ms() + 1_000

    assert _exchange(client, code).status_code == 400
    assert firebase.minted == []


@needs_postgres
def test_desktop_code_cannot_be_exchanged_as_a_trusted_device(client, db):
    code = _approve(client).json()["code"]

    with pytest.raises(trusted_device_service.TrustedDeviceError):
        trusted_device_service.TrustedDeviceService().exchange_authorization(
            code=code, code_verifier=VERIFIER
        )
    assert db.execute("SELECT count(*) FROM trusted_devices")[0][0] == 0


@pytest.mark.parametrize(
    ("claims", "status_code"),
    [
        ({"uid": "someone-else"}, 401),
        ({"trusted_device_id": "tdv_" + "a" * 32}, 403),
        ({"desktop_session": True}, 403),
        ({"auth_provider": "workos"}, 403),
        ({"firebase": {"sign_in_provider": "phone"}}, 403),
    ],
)
def test_barred_sessions_cannot_approve(client, firebase, claims, status_code):
    firebase.claims.update(claims)

    assert _approve(client).status_code == status_code


def test_approval_needs_a_verified_identity(client, monkeypatch):
    def refuse(*_args, **_kwargs):
        raise ValueError("revoked")

    monkeypatch.setattr(firebase_auth, "verify_id_token", refuse)

    assert _approve(client).status_code == 401
    client.app.dependency_overrides.clear()
    assert (
        client.post("/api/auth/desktop/approve", json={"code_challenge": CHALLENGE}).status_code
        == 401
    )


def test_malformed_requests_do_not_echo_what_was_sent(client):
    refused = _exchange(client, "tdc_" + "s" * 43)

    assert refused.status_code == 400
    assert "ssss" not in refused.text and VERIFIER not in refused.text


def test_routes_answer_404_while_the_flag_is_off(client, monkeypatch):
    monkeypatch.delenv("DESKTOP_SIGN_IN_ENABLED")

    assert _approve(client).status_code == 404
    assert _exchange(client, "dsc_" + "c" * 43).status_code == 404


async def test_desktop_session_cannot_approve_a_trusted_device_but_can_enroll_itself(
    firebase, monkeypatch
):
    """Otherwise one browser approval could chain into more devices."""
    firebase.claims["desktop_session"] = True
    monkeypatch.setattr(account, "_trusted_device_guard", AsyncMock())

    with pytest.raises(account.HTTPException) as refused:
        await account.attach_trusted_device_vault_handoff(
            "tda_" + "a" * 32, SimpleNamespace(), "user-1", "Bearer synthetic"
        )

    assert refused.value.detail["code"] == "DESKTOP_SESSION_BROWSER_APPROVAL_REQUIRED"
    assert await account._verify_browser_enrollment_identity("Bearer synthetic") == "user-1"
