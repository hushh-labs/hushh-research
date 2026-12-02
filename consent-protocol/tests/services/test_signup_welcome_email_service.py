from __future__ import annotations

import asyncio
import base64
import os
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from email import message_from_bytes
from email.policy import default as email_default_policy
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url

from api.routes import account
from hushh_mcp.services import attempt_email, marketing_preferences
from hushh_mcp.services import signup_welcome_email_service as welcome_service
from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.signup_welcome_email_service import (
    SOCIAL_LINKS,
    WELCOME_SECRET_ENV,
    SignupWelcomeEmailService,
    build_welcome_unsubscribe_token,
    deliver_first_account_welcome,
    resolve_verified_welcome_recipient,
    unsubscribe_welcome_followups,
    verify_welcome_unsubscribe_token,
)

ROOT = Path(__file__).resolve().parents[2]
VALID_WELCOME_SECRET = "w" * 48
OTHER_SECRET = "z" * 48


def _configure_lane_authority(
    monkeypatch: pytest.MonkeyPatch,
    *,
    lane: str = "uat",
    secret: str = VALID_WELCOME_SECRET,
) -> None:
    project = "hushh-pda" if lane == "production" else f"hushh-pda-{lane}"
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: lane)
    monkeypatch.setenv("ENVIRONMENT", lane)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", project)
    monkeypatch.setenv(WELCOME_SECRET_ENV, secret)
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "live")
    monkeypatch.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)


def _build_test_app() -> FastAPI:
    app = FastAPI()
    app.include_router(account.router)
    return app


def test_welcome_secret_authority_fails_closed_and_enforces_key_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Missing secret fails closed (never falls back to static constant or SA private key)
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.delenv(WELCOME_SECRET_ENV, raising=False)
    monkeypatch.setenv(
        "GOOGLE_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----"
    )
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 2. Short secret (<32 chars) fails closed
    monkeypatch.setenv(WELCOME_SECRET_ENV, "short-secret")
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 3. Project mismatch fails closed
    monkeypatch.setenv(WELCOME_SECRET_ENV, VALID_WELCOME_SECRET)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda")
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)

    # 4. Reusing ONE_PLG_ATTEMPT_EMAIL_SECRET or ONE_PLG_SUBSCRIPTION_SECRET fails closed
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv("ONE_PLG_ATTEMPT_EMAIL_SECRET", VALID_WELCOME_SECRET)
    with pytest.raises(PermissionError):
        build_welcome_unsubscribe_token("owner-1", issued_at=1_700_000_000)
    with pytest.raises(PermissionError):
        attempt_email.worker_authority()

    monkeypatch.setenv("ONE_PLG_ATTEMPT_EMAIL_SECRET", OTHER_SECRET)
    lane, resolved = attempt_email.worker_authority()
    assert lane == "uat" and resolved == OTHER_SECRET


def test_welcome_email_message_renders_one_brand_mark_social_links_and_one_domain_footer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="production")
    service = SignupWelcomeEmailService(
        token_provider=SimpleNamespace(_get=lambda: "fake-oauth-token")
    )
    msg = service.build_message(
        to_email="teammate@hushh.ai",
        user_id="acct_0123456789abcdef0123456789abcdef",
        display_name="Neelesh Damria",
        issued_at=1_700_000_000,
    )

    assert msg["From"] == "Hussh One <one@hushh.ai>"
    assert msg["Reply-To"] == "one@hushh.ai"
    assert msg["To"] == "teammate@hushh.ai"
    assert msg["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    assert msg["List-Unsubscribe"].startswith("<https://one.hussh.ai/email/unsubscribe/welcome.")
    assert "metrics.hussh" not in msg["List-Unsubscribe"]

    parsed = message_from_bytes(msg.as_bytes(), policy=email_default_policy)
    parts = {
        part.get_content_type(): part.get_content()
        for part in parsed.walk()
        if not part.is_multipart()
    }
    plain_body = parts["text/plain"]
    html_body = parts["text/html"]

    assert "Welcome to Hussh One, Neelesh!" in plain_body
    assert "Welcome to Hussh One, Neelesh." in html_body
    assert "https://one.hussh.ai/brand/hushh-mark.png" in html_body
    assert "metrics.hussh" not in html_body
    assert "metrics.hussh" not in plain_body
    assert "https://one.hussh.ai/one/profile/account#email-updates" in html_body
    assert "https://one.hussh.ai/email/unsubscribe/welcome." in html_body

    for _name, _cta, url in SOCIAL_LINKS:
        assert url in plain_body
        assert url in html_body


def test_welcome_token_cross_lane_isolation_and_uat_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="uat")
    owner_id = "acct_fedcba9876543210fedcba9876543210"
    token = build_welcome_unsubscribe_token(owner_id, issued_at=1_700_000_123)
    owner_hash, issued_at = verify_welcome_unsubscribe_token(token)
    assert f"sha256:{owner_hash}" == account_deletion_user_hash(owner_id)
    assert issued_at == datetime.fromtimestamp(1_700_000_123, tz=timezone.utc)

    # Cross-lane verification with identical secret still rejects signature
    _configure_lane_authority(monkeypatch, lane="production")
    with pytest.raises(ValueError):
        verify_welcome_unsubscribe_token(token)


def test_resolve_verified_welcome_recipient_supports_ios_apple_relay_hushh_team_and_blocks_disabled() -> (
    None
):
    ios_apple_user = SimpleNamespace(
        disabled=False,
        email="",
        email_verified=False,
        display_name="iOS Member",
        provider_data=[
            SimpleNamespace(
                provider_id="apple.com",
                email="relay123@privaterelay.appleid.com",
            )
        ],
    )
    assert resolve_verified_welcome_recipient(ios_apple_user) == (
        "relay123@privaterelay.appleid.com",
        "iOS Member",
    )

    disabled_user = SimpleNamespace(
        disabled=True,
        email="member@hushh.ai",
        email_verified=True,
        display_name="Disabled User",
        provider_data=[],
    )
    assert resolve_verified_welcome_recipient(disabled_user) == (None, None)

    team_user = SimpleNamespace(
        disabled=False,
        email="member@hushh.ai",
        email_verified=True,
        display_name="Hussh Teammate",
        provider_data=[],
    )
    assert resolve_verified_welcome_recipient(team_user) == ("member@hushh.ai", "Hussh Teammate")


def test_unsubscribe_route_propagates_db_failure_as_503_and_enforces_bounds_and_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_lane_authority(monkeypatch, lane="uat")
    token = build_welcome_unsubscribe_token(
        "acct_11111111111111111111111111111111", issued_at=1_700_000_000
    )

    async def broken_pool():
        raise RuntimeError("database pool unavailable")

    monkeypatch.setattr("db.connection.get_pool", broken_pool)
    app = _build_test_app()
    client = TestClient(app)

    # DB outage must surface 503 (never swallowed into false-positive 200)
    db_fail_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="List-Unsubscribe=One-Click",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert db_fail_res.status_code == 503
    assert "no-store" in db_fail_res.headers.get("cache-control", "")
    assert db_fail_res.headers.get("referrer-policy") == "no-referrer"

    # Empty body -> 400
    empty_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="",
        headers={"Content-Type": "application/json"},
    )
    assert empty_res.status_code == 400

    # Empty JSON object `{}` or wrong action -> 400
    wrong_json = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content='{"action":"subscribe"}',
        headers={"Content-Type": "application/json"},
    )
    assert wrong_json.status_code == 400

    # Oversized body (>512 bytes) -> 413
    oversized_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="x" * 600,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert oversized_res.status_code == 413

    # Unsupported media type -> 415
    unsupported_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="plain-text-body",
        headers={"Content-Type": "text/plain"},
    )
    assert unsupported_res.status_code == 415

    # Unconfigured secret fails closed -> 503
    monkeypatch.delenv(WELCOME_SECRET_ENV, raising=False)
    unconfigured_res = client.post(
        f"/api/account/welcome/unsubscribe?token={token}",
        content="List-Unsubscribe=One-Click",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert unconfigured_res.status_code == 503


def test_welcome_delivery_guards_disabled_historical_test_mode_and_concurrent_dedupe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from firebase_admin import auth as firebase_auth

    _configure_lane_authority(monkeypatch, lane="uat")
    now_ms = 1_700_000_500_000
    owner_id = "acct_22222222222222222222222222222222"
    firebase_uid = "firebase-uid-2222"
    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: firebase_uid if uid == owner_id else uid,
    )

    claims: dict[str, int] = {}
    state: dict[str, object] = {
        "disabled": True,
        "created": now_ms - 10_000,
        "signed_in": None,
    }

    def fake_get_user(uid: str, **_kwargs):
        assert uid == firebase_uid
        return SimpleNamespace(
            uid=firebase_uid,
            disabled=state["disabled"],
            user_metadata=SimpleNamespace(
                creation_timestamp=state["created"],
                last_sign_in_timestamp=state["signed_in"],
            ),
            custom_claims=claims,
            email_verified=True,
            email="newmember@hushh.ai",
            display_name="New Member",
            provider_data=[],
        )

    monkeypatch.setattr(firebase_auth, "get_user", fake_get_user)

    async def fake_mutation_runner(target_owner: str, *, operation, **_kwargs):
        assert target_owner == owner_id
        return account.account_firebase_mutations.FirebaseMutationResult(
            operation(firebase_uid), settled=True
        )

    sent_envelopes: list[bytes] = []

    class FakeSession:
        def __init__(self) -> None:
            self.trust_env = True

        def __enter__(self) -> "FakeSession":
            return self

        def __exit__(self, *_args) -> None:
            return None

        def mount(self, *_args, **_kwargs) -> None:
            return None

        def post(self, _url: str, *, json: dict, timeout, allow_redirects: bool, **_kwargs):
            assert self.trust_env is False
            assert allow_redirects is False
            assert timeout == (5, 15)
            sent_envelopes.append(base64.urlsafe_b64decode(json["raw"] + "==="))
            return SimpleNamespace(status_code=200, json=lambda: {"id": "gmail-msg-1"})

    monkeypatch.setattr(welcome_service.requests, "Session", FakeSession)
    monkeypatch.setattr(
        welcome_service,
        "get_signup_welcome_email_service",
        lambda: SignupWelcomeEmailService(
            token_provider=SimpleNamespace(_get=lambda: "delegated-one-token")
        ),
    )

    fake_app = SimpleNamespace(project_id="hushh-pda-uat")

    # 1. Disabled user is rejected
    res_disabled = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_disabled == {"status": "skipped", "reason": "account_disabled"}
    assert len(sent_envelopes) == 0

    # 2. Historical account with `last_sign_in_timestamp=None` is rejected via `now_ms - created`
    state["disabled"] = False
    state["created"] = now_ms - (7 * 24 * 60 * 60 * 1000)
    state["signed_in"] = None
    res_historical = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_historical == {"status": "skipped", "reason": "not_first_sign_in"}
    assert len(sent_envelopes) == 0

    # 3. `dev` lane in `live` mode refuses external welcome delivery
    state["created"] = now_ms - 5_000
    _configure_lane_authority(monkeypatch, lane="dev")
    res_dev_live = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_dev_live == {"status": "skipped", "reason": "lane_disabled"}
    assert len(sent_envelopes) == 0

    # 4. `SUPPORT_EMAIL_MODE=test` routes to `SUPPORT_EMAIL_TEST_TO` and concurrent gather sends once
    _configure_lane_authority(monkeypatch, lane="uat")
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "test")
    monkeypatch.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)
    res_missing_sink = asyncio.run(
        deliver_first_account_welcome(
            owner_id,
            app=fake_app,
            mutation_runner=fake_mutation_runner,
            set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
            now_ms_fn=lambda: now_ms,
        )
    )
    assert res_missing_sink == {"status": "failed"}
    assert "hushhWelcomeMailAt" not in claims

    monkeypatch.setenv("SUPPORT_EMAIL_TEST_TO", "qa-sink@hushh.ai")

    async def run_concurrent_burst():
        return await asyncio.gather(
            *[
                deliver_first_account_welcome(
                    owner_id,
                    app=fake_app,
                    mutation_runner=fake_mutation_runner,
                    set_welcome_claims_fn=lambda _app, _uid, val: claims.update(val),
                    now_ms_fn=lambda: now_ms,
                )
                for _ in range(5)
            ]
        )

    outcomes = asyncio.run(run_concurrent_burst())
    sent_count = sum(1 for item in outcomes if item.get("status") == "sent")
    skipped_count = sum(1 for item in outcomes if item.get("status") == "skipped")
    assert sent_count == 1
    assert skipped_count == 4
    assert len(sent_envelopes) == 1

    mime = message_from_bytes(sent_envelopes[0], policy=email_default_policy)
    assert mime["To"] == "qa-sink@hushh.ai"
    assert mime["Subject"].startswith("[TEST] Welcome to Hussh One")


@pytest.mark.db
def test_welcome_unsubscribe_and_single_delivery_on_disposable_postgres(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("Canonical disposable PostgreSQL administrator URL is required")

    _configure_lane_authority(monkeypatch, lane="uat")
    url = make_url(configured).set(drivername="postgresql+psycopg2")
    database = "welcome_plg_test_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.exec_driver_sql(f'CREATE DATABASE "{database}"')
    engine = create_engine(url.set(database=database), pool_size=4)

    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.exec_driver_sql(
                "CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY); "
                "CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY);"
            )
            for filename in (
                "173_gmail_owner_approved_delivery.sql",
                "275_scheduled_mail_send.sql",
                "192_gmail_personal_information_request_monitor.sql",
                "067_connected_systems.sql",
                "201_account_deletion_tombstones.sql",
                "370_one_marketing_preferences.sql",
                "419_account_generations.sql",
            ):
                conn.connection.cursor().execute((ROOT / "db/migrations" / filename).read_text())

        @contextmanager
        def db_connection():
            with engine.begin() as conn:
                yield conn

        monkeypatch.setattr(
            "hushh_mcp.services.account_firebase_mutations.get_db_connection",
            db_connection,
        )
        monkeypatch.setattr(
            "hushh_mcp.services.signup_welcome_email_service._has_prior_welcome_claim_in_db",
            welcome_service._has_prior_welcome_claim_in_db,
        )
        monkeypatch.setattr("db.db_client.get_db_connection", db_connection)

        asyncio.run(_exercise_welcome_sql_contracts(url.set(database=database), monkeypatch))
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)')
        admin.dispose()


async def _exercise_welcome_sql_contracts(url, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncpg
    from firebase_admin import auth as firebase_auth

    pool = await asyncpg.create_pool(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=4,
    )

    async def get_test_pool():
        return pool

    monkeypatch.setattr("db.connection.get_pool", get_test_pool)
    monkeypatch.setattr(marketing_preferences, "get_pool", get_test_pool)

    owner_id = "acct_0123456789abcdef0123456789abcdef"
    firebase_uid = "firebase-identity-acct-owner"
    owner_hash = account_deletion_user_hash(owner_id)
    identity_hash = account_deletion_user_hash(firebase_uid)

    async def fake_verified_recipient(uid: str):
        assert uid == owner_id
        return {
            "email": "owner@hushh.ai",
            "email_hash": marketing_preferences._email_hash("owner@hushh.ai"),
            "name": "Acct Owner",
            "created_at": datetime.now(timezone.utc),
        }

    monkeypatch.setattr(marketing_preferences, "verified_recipient", fake_verified_recipient)
    monkeypatch.setattr(
        "hushh_mcp.services.one_owner_admission.firebase_uid_for_owner_read",
        lambda uid: firebase_uid if uid == owner_id else uid,
    )

    try:
        async with pool.acquire() as conn:
            await conn.execute("INSERT INTO actor_profiles(user_id) VALUES($1)", owner_id)
            await conn.execute("INSERT INTO vault_keys(user_id) VALUES($1)", owner_id)
            await conn.execute(
                """INSERT INTO account_generations(owner_id, owner_hash, identity_hash, generation)
                   VALUES($1, $2, $3, 1)""",
                owner_id,
                owner_hash,
                identity_hash,
            )

        # 1. Opt in on Day 1 (`consent_at = NOW()`), then opt out via `acct_<32hex>` welcome token
        initial = await marketing_preferences.choose_preference(
            owner_id,
            enabled=True,
            frequency="weekly",
            expected_revision=0,
            disclosure_version=marketing_preferences.DISCLOSURE_VERSION,
            surface="setup",
        )
        assert initial["enabled"] is True and initial["revision"] == 1

        day1_issued_at = int((datetime.now(timezone.utc) + timedelta(seconds=5)).timestamp())
        day1_token = build_welcome_unsubscribe_token(owner_id, issued_at=day1_issued_at)

        first_opt_out = await unsubscribe_welcome_followups(day1_token)
        assert first_opt_out == {"version": 1, "unsubscribed": True, "revoked": True}
        after_opt_out = await marketing_preferences.preference(owner_id)
        assert after_opt_out["enabled"] is False and after_opt_out["revision"] == 2

        # 2. Later explicit re-opt-in (`consent_at > day1_issued_at`) MUST NOT be revoked by Day-1 link!
        async with pool.acquire() as conn:
            future_consent = datetime.fromtimestamp(day1_issued_at + 3600, tz=timezone.utc)
            await conn.execute(
                """UPDATE one_marketing_preferences
                   SET enabled=TRUE, revision=revision+1, consent_at=$2, chosen_at=$2, surface='account'
                   WHERE user_id=$1""",
                owner_id,
                future_consent,
            )

        replayed_day1 = await unsubscribe_welcome_followups(day1_token)
        assert replayed_day1 == {"version": 1, "unsubscribed": True, "revoked": False}
        preserved = await marketing_preferences.preference(owner_id)
        assert preserved["enabled"] is True and preserved["revision"] == 3

        # 3. Durable Postgres `account_firebase_mutations` concurrent single-delivery proof
        claims: dict[str, int] = {}
        now_ms = 1_700_000_500_000
        monkeypatch.setattr(
            firebase_auth,
            "get_user",
            lambda *_args, **_kwargs: SimpleNamespace(
                uid=firebase_uid,
                disabled=False,
                user_metadata=SimpleNamespace(
                    creation_timestamp=now_ms - 2_000,
                    last_sign_in_timestamp=now_ms - 1_000,
                ),
                custom_claims=claims,
                email_verified=True,
                email="owner@hushh.ai",
                display_name="Acct Owner",
                provider_data=[],
            ),
        )
        monkeypatch.setattr(
            "hushh_mcp.services.account_firebase_mutations.set_welcome_claims",
            lambda _app, _uid, value: claims.update(value),
        )
        monkeypatch.setattr(
            "hushh_mcp.services.account_generation_service.AccountGenerationService.identity_in_transaction",
            lambda _conn, uid: firebase_uid if uid == owner_id else uid,
        )
        sent_count = 0

        class CountingSender:
            def send_account_notice(self, **_kwargs) -> None:
                nonlocal sent_count
                sent_count += 1

        burst = await asyncio.gather(
            *[
                deliver_first_account_welcome(
                    owner_id,
                    app=SimpleNamespace(project_id="hushh-pda-uat"),
                    legacy_notice_sender=CountingSender(),
                    now_ms_fn=lambda: now_ms,
                )
                for _ in range(4)
            ]
        )
        assert sum(1 for r in burst if r.get("status") == "sent") == 1
        assert sum(1 for r in burst if r.get("status") == "skipped") == 3
        assert sent_count == 1

        # 4. Full account deletion tombstone barrier
        async with pool.acquire() as conn:
            await conn.execute(
                """INSERT INTO account_deletion_tombstones(user_id_hash, cleanup_intent_kind)
                   VALUES($1, 'full_account')""",
                owner_hash,
            )
        later_token = build_welcome_unsubscribe_token(owner_id, issued_at=day1_issued_at + 7200)
        tombstoned_res = await unsubscribe_welcome_followups(later_token)
        assert tombstoned_res == {"version": 1, "unsubscribed": True, "revoked": False}
    finally:
        await pool.close()
