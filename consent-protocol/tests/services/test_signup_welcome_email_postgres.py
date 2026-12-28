"""Real PostgreSQL qualification for signup welcome opt-out fencing and single-delivery claim."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import psycopg2
import pytest
from psycopg2.extras import RealDictCursor
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url

from hushh_mcp.services import marketing_preferences
from hushh_mcp.services import signup_welcome_email_service as welcome_service
from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.signup_welcome_email_service import (
    WELCOME_SECRET_ENV,
    build_welcome_unsubscribe_token,
    deliver_first_account_welcome,
    unsubscribe_welcome_followups,
)
from tests.helpers import legacy_generation_rehearsal as legacy
from tests.helpers.isolated_postgres import bootstrap_runtime_roles

pytestmark = pytest.mark.db

_VALID_WELCOME_SECRET = "welcome-postgres-test-secret-unique-value-48chars!"


def _configure_uat_welcome_authority(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv(WELCOME_SECRET_ENV, _VALID_WELCOME_SECRET)
    for other_env in (
        "APP_SIGNING_KEY",
        "VAULT_DATA_KEY",
        "ONE_PLG_ATTEMPT_EMAIL_SECRET",
        "ONE_PLG_EXPORT_SECRET",
        "ONE_PLG_AUDIENCE_SECRET",
        "ONE_PLG_UAT_AUDIENCE_SECRET",
        "ONE_PLG_UAT_EXPORT_SECRET",
        "ONE_PLG_DEV_EXPORT_SECRET",
        "ONE_PLG_SUBSCRIPTION_SECRET",
        "ONE_PLG_OWNER_EXPORT_SECRET",
    ):
        monkeypatch.setenv(other_env, f"distinct-{other_env.lower()}-value-at-least-32-chars")


def test_welcome_unsubscribe_and_single_delivery_on_disposable_postgres(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("Canonical disposable PostgreSQL administrator URL is required")

    _configure_uat_welcome_authority(monkeypatch)
    url = make_url(configured).set(drivername="postgresql+psycopg2")
    bootstrap_runtime_roles(url.translate_connect_args(database="dbname", username="user"))
    database = "welcome_plg_test_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.exec_driver_sql(f'CREATE DATABASE "{database}"')

    db_url = url.set(database=database)
    engine = create_engine(db_url, pool_size=6)

    try:
        dsn = db_url.set(drivername="postgresql").render_as_string(hide_password=False)
        setup_conn = psycopg2.connect(dsn, cursor_factory=RealDictCursor)
        setup_conn.autocommit = True
        try:
            # Apply full prerequisite schema: 201, 370, 418, 419, 423, 427 + 437/438 settlement
            legacy.seed_legacy_history(setup_conn)
            legacy.apply(setup_conn, legacy.CANONICAL, legacy.UAT_OVERLAY)
            assert legacy.generation(setup_conn, "kept-retained")["cleanup_confirmed"] is True
            enrolled = legacy.enroll(
                setup_conn,
                "kept-retained",
                legacy.reference("kept-retained"),
            )
            assert isinstance(enrolled, dict)
            owner_id = str(enrolled["owner_id"])
            assert enrolled["generation"] == 1
            assert re.fullmatch(r"acct_[0-9a-f]{32}", owner_id)
            firebase_uid = "kept-retained"
        finally:
            setup_conn.close()

        @contextmanager
        def db_connection():
            with engine.begin() as conn:
                yield conn

        monkeypatch.setattr("db.db_client.get_db_connection", db_connection)
        monkeypatch.setattr(
            "hushh_mcp.services.account_firebase_mutations.get_db_connection",
            db_connection,
        )
        monkeypatch.setattr(
            "hushh_mcp.services.account_generation_service.get_db_connection",
            db_connection,
        )
        monkeypatch.setattr(
            "hushh_mcp.services.account_deletion_lifecycle_service.get_db_connection",
            db_connection,
        )

        asyncio.run(_exercise_welcome_sql_contracts(db_url, owner_id, firebase_uid, monkeypatch))
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)')
        admin.dispose()


async def _exercise_welcome_sql_contracts(
    db_url,
    owner_id: str,
    firebase_uid: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncpg
    from firebase_admin import auth as firebase_auth

    pool = await asyncpg.create_pool(
        db_url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=6,
    )

    async def get_test_pool():
        return pool

    monkeypatch.setattr("db.connection.get_pool", get_test_pool)
    monkeypatch.setattr(marketing_preferences, "get_pool", get_test_pool)

    owner_hash = account_deletion_user_hash(owner_id)
    identity_hash = account_deletion_user_hash(firebase_uid)

    async def fake_verified_recipient(uid: str):
        assert uid == owner_id
        return {
            "email": "owner@hushh.ai",
            "email_hash": marketing_preferences._email_hash("owner@hushh.ai"),
            "name": "Acct Owner",
            "created_at": datetime.now(timezone.utc) - timedelta(minutes=5),
        }

    monkeypatch.setattr(marketing_preferences, "verified_recipient", fake_verified_recipient)

    try:
        async with pool.acquire() as conn:
            await conn.execute("INSERT INTO actor_profiles(user_id) VALUES($1)", owner_id)
            await conn.execute("INSERT INTO vault_keys(user_id) VALUES($1)", owner_id)

        # 1. Opt in on Day 1 (`consent_at` backdated 120s), then opt out via `acct_<32hex>` welcome token
        initial = await marketing_preferences.choose_preference(
            owner_id,
            enabled=True,
            frequency="weekly",
            expected_revision=0,
            disclosure_version=marketing_preferences.DISCLOSURE_VERSION,
            surface="setup",
        )
        assert initial["enabled"] is True and initial["revision"] == 1

        now_epoch = int(time.time())
        day1_consent_dt = datetime.fromtimestamp(now_epoch - 120, tz=timezone.utc)
        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE one_marketing_preferences SET consent_at=$2, chosen_at=$2 WHERE user_id=$1",
                owner_id,
                day1_consent_dt,
            )

        day1_issued_at = now_epoch - 60
        day1_token = build_welcome_unsubscribe_token(owner_id, issued_at=day1_issued_at)

        first_opt_out = await unsubscribe_welcome_followups(day1_token)
        assert first_opt_out == {"version": 1, "unsubscribed": True, "revoked": True}
        after_opt_out = await marketing_preferences.preference(owner_id)
        assert after_opt_out["enabled"] is False and after_opt_out["revision"] == 2

        # 2. Later explicit re-opt-in (`consent_at = NOW() > day1_issued_at`) MUST NOT be revoked by Day-1 link!
        later_opt_in = await marketing_preferences.choose_preference(
            owner_id,
            enabled=True,
            frequency="weekly",
            expected_revision=2,
            disclosure_version=marketing_preferences.DISCLOSURE_VERSION,
            surface="account",
        )
        assert later_opt_in["enabled"] is True and later_opt_in["revision"] == 3

        replayed_day1 = await unsubscribe_welcome_followups(day1_token)
        assert replayed_day1 == {"version": 1, "unsubscribed": True, "revoked": False}
        preserved = await marketing_preferences.preference(owner_id)
        assert preserved["enabled"] is True and preserved["revision"] == 3

        # 3. Cross-worker Postgres dedup proof:
        #    - Each concurrent task gets its OWN independent `asyncio.Lock()` (simulating separate Cloud Run workers)
        #    - Firebase `get_user` ALWAYS returns stale empty `custom_claims={}` (simulating claim lag)
        now_ms = int(time.time() * 1000)
        monkeypatch.setattr(welcome_service, "_owner_lock", lambda _uid: asyncio.Lock())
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
                custom_claims={},
                email_verified=True,
                email="owner@hushh.ai",
                display_name="Acct Owner",
                provider_data=[],
            ),
        )
        claim_writes = 0

        def count_claim_write(_app, _uid, _value) -> None:
            nonlocal claim_writes
            claim_writes += 1

        monkeypatch.setattr(
            "hushh_mcp.services.account_firebase_mutations.set_welcome_claims",
            count_claim_write,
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
        assert claim_writes == 1
        assert sent_count == 1

        # 4. Full account deletion tombstone barrier (provider_cleanup retains row so active_projection_user_ids barrier is directly proven)
        cleanup_id = str(uuid4())
        receipt_json = json.dumps(
            {
                "version": 2,
                "cleanupId": cleanup_id,
                "ownerHash": owner_hash,
                "inventorySha256": hashlib.sha256(b"{}").hexdigest(),
                "items": {},
            }
        )
        async with pool.acquire() as conn:
            await conn.execute(
                """INSERT INTO account_deletion_tombstones(
                       user_id_hash,
                       firebase_uid,
                       account_owner_id,
                       firebase_identity_hash,
                       cleanup_intent_kind,
                       cleanup_status,
                       erasure_phase,
                       provider_cleanup_id,
                       provider_cleanup_inventory,
                       provider_cleanup_receipt
                   )
                   VALUES(
                       $1::text,
                       $2::text,
                       $3::text,
                       $4::text,
                       'full_account',
                       'pending',
                       'provider_cleanup',
                       $5::uuid,
                       '{}'::jsonb,
                       $6::jsonb
                   )""",
                owner_hash,
                firebase_uid,
                owner_id,
                identity_hash,
                cleanup_id,
                receipt_json,
            )
        later_token = build_welcome_unsubscribe_token(owner_id, issued_at=int(time.time()))
        tombstoned_res = await unsubscribe_welcome_followups(later_token)
        assert tombstoned_res == {"version": 1, "unsubscribed": True, "revoked": False}
        async with pool.acquire() as conn:
            retained_row = await conn.fetchrow(
                "SELECT enabled, revision FROM one_marketing_preferences WHERE user_id=$1",
                owner_id,
            )
            assert retained_row is not None
            assert retained_row["enabled"] is True and retained_row["revision"] == 3
    finally:
        await pool.close()
