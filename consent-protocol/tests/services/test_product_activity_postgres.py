"""Real observation SQL, deletion guards, epoch fencing, RLS and migration replay.

CI supplies a disposable PostgreSQL administrator URL. This test creates and
drops its own database because migration201 deliberately governs public DDL.
"""

import asyncio
import hashlib
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from hushh_mcp.services import marketing_preferences as marketing
from hushh_mcp.services import plg_outcomes as outcomes
from hushh_mcp.services import product_activity as activity
from hushh_mcp.services import product_value_receipts as values
from hushh_mcp.services.plg_audience import ATTEMPTS_SQL, summarize_attempts
from tests.services.plg_postgres_queries import assert_query_regressions

pytestmark = pytest.mark.db
ROOT = Path(__file__).resolve().parents[2]


def test_observation_lifecycle_on_disposable_postgres(monkeypatch):
    configured = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("Canonical disposable PostgreSQL administrator URL is required")
    url = make_url(configured).set(drivername="postgresql+psycopg2")
    database = "plg_observation_test_" + uuid4().hex
    browser_role = "plg_observation_role_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.exec_driver_sql(f'CREATE DATABASE "{database}"')
    engine = create_engine(url.set(database=database), pool_size=4)
    migration = (ROOT / "db/migrations/365_one_product_activity_observations.sql").read_text()
    correlation = (ROOT / "db/migrations/366_one_product_activity_correlation.sql").read_text()
    value_migration = (ROOT / "db/migrations/367_one_product_value_receipts.sql").read_text()
    value_rollback = (
        ROOT / "db/migrations/rollback/367_one_product_value_receipts.rollback.sql"
    ).read_text()
    correlation_rollback = (
        ROOT / "db/migrations/rollback/366_one_product_activity_correlation.rollback.sql"
    ).read_text()
    rollback = (
        ROOT / "db/migrations/rollback/365_one_product_activity_observations.rollback.sql"
    ).read_text()
    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.exec_driver_sql(f'CREATE ROLE "{browser_role}" NOLOGIN NOBYPASSRLS')
            conn.exec_driver_sql(
                "CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY); CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY)"
            )
            for filename in [
                "173_gmail_owner_approved_delivery.sql",
                "275_scheduled_mail_send.sql",
                "192_gmail_personal_information_request_monitor.sql",
                "067_connected_systems.sql",
            ]:
                conn.connection.cursor().execute((ROOT / "db/migrations" / filename).read_text())
            conn.exec_driver_sql(
                "CREATE TABLE consent_audit(request_id TEXT, user_id TEXT, action TEXT, metadata JSONB, issued_at BIGINT)"
            )
            conn.connection.cursor().execute(
                (ROOT / "db/migrations/201_account_deletion_tombstones.sql").read_text()
            )
            conn.connection.cursor().execute(migration)
            conn.connection.cursor().execute(migration)
            conn.connection.cursor().execute(correlation)
            conn.connection.cursor().execute(correlation)
            conn.connection.cursor().execute(value_migration)
            conn.connection.cursor().execute(value_migration)
            permission_migration = (
                ROOT / "db/migrations/370_one_marketing_preferences.sql"
            ).read_text()
            conn.connection.cursor().execute(permission_migration)
            conn.connection.cursor().execute(permission_migration)
            conn.exec_driver_sql("INSERT INTO actor_profiles VALUES ('owner'),('other')")
            conn.exec_driver_sql("INSERT INTO vault_keys VALUES ('owner'),('other')")

        @contextmanager
        def connection():
            with engine.begin() as conn:
                yield conn

        monkeypatch.setattr(activity, "get_db_connection", connection)
        monkeypatch.setattr(activity, "enabled_for", lambda uid: uid in {"owner", "other"})
        monkeypatch.setattr(values, "get_db_connection", connection)
        with monkeypatch.context() as attempt_patch:
            asyncio.run(
                _assert_attempt_email_outbox(
                    url.set(database=database), browser_role, attempt_patch
                )
            )
        asyncio.run(
            _assert_email_permission_lifecycle(
                url.set(database=database), browser_role, monkeypatch
            )
        )
        asyncio.run(_assert_all_account_feature_aggregate(url.set(database=database)))
        generation = activity.admission("owner")["generation"]
        _assert_domain_value_receipts(engine, browser_role, generation)
        asyncio.run(_assert_canonical_reply_association(url.set(database=database), monkeypatch))
        _assert_crm_outcome_query(engine)
        _assert_remaining_source_queries(engine)
        assert_query_regressions(url.set(database=database))
        action = "observation:one_memory_action:detail_edited"
        assert activity.observe(
            "owner", generation, action, "returned", "client_reported", "operation"
        )
        assert not activity.observe(
            "owner", generation, action, "returned", "client_reported", "operation"
        )
        assert not activity.observe(
            "other", generation, action, "returned", "client_reported", "operation"
        )
        monkeypatch.setattr(activity, "DAILY_LIMIT", 2)
        with ThreadPoolExecutor(max_workers=2) as workers:
            admitted = list(
                workers.map(
                    lambda i: activity.observe(
                        "owner", generation, action, "returned", "client_reported", str(i)
                    ),
                    range(2),
                )
            )
        assert admitted.count(True) == 1
        with engine.begin() as conn:
            assert (
                conn.execute(
                    text("SELECT COUNT(*) FROM one_product_activity_observations")
                ).scalar()
                == 2
            )
            # AccountService rotates this epoch under its existing reset barrier.
            conn.execute(
                text(
                    "UPDATE one_product_activity_epochs SET generation=gen_random_uuid(),started_at=NOW() WHERE user_id='owner'"
                )
            )
            conn.execute(
                text("DELETE FROM one_product_activity_observations WHERE user_id='owner'")
            )
        assert not activity.observe(
            "owner", generation, action, "returned", "client_reported", "late-old-run"
        )
        assert not values._calendar_receipt("owner", "proposal", "delayed-before-reset", generation)
        current = activity.admission("owner")["generation"]
        assert current != generation
        assert activity.observe("owner", current, action, "returned", "client_reported", "new-run")
        with engine.begin() as conn:
            assert not conn.execute(
                text(
                    "SELECT has_table_privilege(:role,'one_product_activity_observations','SELECT')"
                ),
                {"role": browser_role},
            ).scalar()
            conn.exec_driver_sql(
                f'GRANT SELECT ON one_product_activity_observations TO "{browser_role}"'
            )
            assert (
                conn.exec_driver_sql(
                    "SELECT COUNT(*) FROM one_product_activity_observations"
                ).scalar()
                == 1
            )
            conn.exec_driver_sql(f'SET LOCAL ROLE "{browser_role}"')
            # Even an accidental table grant cannot bypass service-only RLS.
            assert (
                conn.exec_driver_sql(
                    "SELECT COUNT(*) FROM one_product_activity_observations"
                ).scalar()
                == 0
            )
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_product_activity_observations SET expires_at=NOW()-INTERVAL '1 second'"
                )
            )
            roles = (
                conn.execute(
                    text("SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated')")
                )
                .scalars()
                .all()
            )
            for role in roles:
                assert not conn.execute(
                    text(
                        "SELECT has_table_privilege(:role,'one_product_activity_observations','SELECT')"
                    ),
                    {"role": role},
                ).scalar()
            assert conn.execute(
                text(
                    "SELECT relrowsecurity FROM pg_class WHERE oid='one_product_activity_observations'::regclass"
                )
            ).scalar()
        assert activity.purge_expired() == 1
        # Different invocations cannot cancel each other's missing terminal.
        monkeypatch.setattr(activity, "DAILY_LIMIT", 500)
        other_generation = activity.admission("other")["generation"]
        for phase, operation in (("started", "call-a"), ("returned", "call-b")):
            assert activity.observe(
                "other", other_generation, "agent:agent_one", phase, "execution_observed", operation
            )
        with engine.begin() as conn:
            keys = (
                conn.execute(
                    text(
                        "SELECT operation_key FROM one_product_activity_observations WHERE user_id='other'"
                    )
                )
                .scalars()
                .all()
            )
            assert len(set(keys)) == 2

        def projected():
            at = datetime.now(timezone.utc)
            # Execute the actual production query with SQLAlchemy's binding
            # spelling; this suite owns a real disposable PostgreSQL database.
            sql = ATTEMPTS_SQL
            for position, name in ((1, "ids"), (2, "agent"), (3, "since"), (4, "at")):
                sql = sql.replace(f"${position}", f":{name}")
            sql = sql.replace(":ids::text[]", "CAST(:ids AS text[])")
            with engine.begin() as conn:
                rows = (
                    conn.execute(
                        text(sql),
                        {
                            "ids": ["other"],
                            "agent": "agent_one",
                            "since": at - timedelta(days=7),
                            "at": at,
                        },
                    )
                    .mappings()
                    .all()
                )
            return summarize_attempts(
                rows,
                agent_id="agent_one",
                now=at + timedelta(hours=2),
                grace=60,
                epoch={"started_at": at - timedelta(hours=3)},
                limited=False,
                enabled=True,
            )

        before = projected()
        assert before["counts"]["possibleIncomplete"] == 1
        assert before["counts"]["returned"] == 1
        assert activity.observe(
            "other", other_generation, "agent:agent_one", "returned", "execution_observed", "call-a"
        )
        with engine.begin() as conn:
            keys = conn.execute(
                text(
                    "SELECT operation_key,COUNT(*) FROM one_product_activity_observations WHERE user_id='other' GROUP BY operation_key"
                )
            ).all()
            assert sorted(row[1] for row in keys) == [1, 2]
        after = projected()
        assert after["counts"]["possibleIncomplete"] == 0
        assert after["counts"]["returned"] == 2
        # A start receipt arriving last must not replace a terminal's timestamp.
        late_start = datetime.now(timezone.utc) - timedelta(minutes=1)
        terminal_at = late_start - timedelta(minutes=2)
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE one_product_activity_observations SET observed_at="
                    "CASE WHEN phase='started' THEN :late_start ELSE :terminal_at END "
                    "WHERE user_id='other'"
                ),
                {"late_start": late_start, "terminal_at": terminal_at},
            )
        reordered = projected()
        assert reordered["lastObservedAt"] == late_start.isoformat()
        assert reordered["lastReturnedAt"] == terminal_at.isoformat()
        assert reordered["counts"]["returned"] == 2
        assert reordered["counts"]["possibleIncomplete"] == 0
        # Rolling back/replaying correlation never fabricates pairs for retained events.
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.connection.cursor().execute(correlation_rollback)
            conn.connection.cursor().execute(correlation)
            assert (
                conn.exec_driver_sql(
                    "SELECT COUNT(*) FROM one_product_activity_observations WHERE operation_key IS NOT NULL"
                ).scalar()
                == 0
            )
        legacy = projected()
        assert legacy["counts"]["uncorrelated"] == 3
        assert legacy["counts"]["possibleIncomplete"] == 0
        # Anonymous auth spines cannot enter expanded registered collection.
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY,email TEXT,phone_number TEXT,phone_verified BOOLEAN)"
            )
            conn.exec_driver_sql(
                "INSERT INTO actor_identity_cache VALUES ('other',NULL,NULL,FALSE)"
            )
        monkeypatch.setenv("ONE_PLG_ACTIVITY_ALL_REGISTERED", "true")
        assert activity.admission("other") is None
        with monkeypatch.context() as uat_patch:
            uat_patch.setenv("ENVIRONMENT", "uat")
            uat_patch.delenv("APP_RUNTIME_PROFILE", raising=False)
            uat_patch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
            uat_patch.setenv("ONE_PLG_ACTIVITY_ENABLED", "true")
            uat_patch.setenv("ONE_PLG_ACTIVITY_UAT_ENABLED", "true")
            uat_patch.delenv("ONE_PLG_ACTIVITY_ALL_REGISTERED")
            assert activity.admission("other") is None
        assert not activity.observe(
            "other",
            other_generation,
            "agent:agent_one",
            "started",
            "execution_observed",
            "anonymous",
        )
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "UPDATE actor_identity_cache SET phone_number='+919876543210',phone_verified=TRUE WHERE user_id='other'"
            )
        assert activity.admission("other") is not None
        monkeypatch.delenv("ONE_PLG_ACTIVITY_ALL_REGISTERED")
        with monkeypatch.context() as uat_patch:
            asyncio.run(_assert_registered_uat_owner_lookup(url.set(database=database), uat_patch))
        assert values._calendar_receipt("owner", "proposal", "before-account-deletion", current)
        with engine.begin() as conn:
            conn.execute(text("DELETE FROM actor_profiles WHERE user_id='owner'"))
        with pytest.raises(DBAPIError) as rejected:
            activity.admission("owner")
        assert rejected.value.orig.pgcode == "23514"
        assert rejected.value.orig.diag.constraint_name == "account_deletion_tombstone_guard"
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            assert (
                conn.exec_driver_sql(
                    "SELECT COUNT(*) FROM one_product_activity_epochs WHERE user_id='owner'"
                ).scalar()
                == 0
            )
            assert (
                conn.exec_driver_sql(
                    "SELECT COUNT(*) FROM one_product_value_receipts WHERE user_id='owner'"
                ).scalar()
                == 0
            )
            conn.connection.cursor().execute(value_rollback)
            assert (
                conn.exec_driver_sql(
                    "SELECT to_regclass('public.gmail_personal_information_reply_send_action')"
                ).scalar()
                is None
            )
            conn.connection.cursor().execute(rollback)
            conn.connection.cursor().execute(migration)
            conn.connection.cursor().execute(correlation)
            conn.connection.cursor().execute(value_migration)
        _assert_explicit_result_roundtrip(engine, monkeypatch)
        _assert_surface_roundtrip(engine, monkeypatch)
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.execute(
                text("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=:db"),
                {"db": database},
            )
            conn.exec_driver_sql(f'DROP DATABASE "{database}"')
            conn.exec_driver_sql(f'DROP ROLE IF EXISTS "{browser_role}"')
        admin.dispose()


async def _assert_registered_uat_owner_lookup(url, monkeypatch):
    import asyncpg

    from hushh_mcp.services import plg_evidence as evidence

    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.delenv("APP_RUNTIME_PROFILE", raising=False)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv("ONE_PLG_ACTIVITY_ENABLED", "true")
    monkeypatch.setenv("ONE_PLG_ACTIVITY_UAT_ENABLED", "true")
    pool = await asyncpg.create_pool(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=2,
    )
    current_email = "registered@hushhtech.com"
    requested_hash = marketing._email_hash(current_email)

    async def get_pool():
        return pool

    async def verified(uid):
        assert uid == "other"
        return {"email": current_email, "email_hash": marketing._email_hash(current_email)}

    monkeypatch.setattr(evidence, "get_pool", get_pool)
    monkeypatch.setattr(marketing, "verified_recipient", verified)
    try:
        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE actor_identity_cache SET email=$1 WHERE user_id='other'",
                " Registered@hushhtech.com ",
            )
        scope = await evidence.session_owner_scope(None, requested_hash, datetime.now(timezone.utc))
        assert (
            scope and scope["accountId"] == "other" and scope["readAuthority"] == "verified_owner"
        )
        current_email = "changed@hushhtech.com"
        assert (
            await evidence.session_owner_scope(None, requested_hash, datetime.now(timezone.utc))
            is None
        )
        current_email = "registered@hushhtech.com"
        async with pool.acquire() as conn:
            await conn.execute(
                "INSERT INTO actor_identity_cache(user_id,email) VALUES('duplicate-alias',$1)",
                current_email,
            )
        assert (
            await evidence.session_owner_scope(None, requested_hash, datetime.now(timezone.utc))
            is None
        )
        async with pool.acquire() as conn:
            await conn.execute("DELETE FROM actor_identity_cache WHERE user_id='duplicate-alias'")
    finally:
        await pool.close()


async def _assert_attempt_email_outbox(url, browser_role, monkeypatch):
    import asyncpg

    from db.attempt_email_adoption import attempt_email_qualification_sql
    from hushh_mcp.services import attempt_email as emails
    from hushh_mcp.services import attempt_email_feedback as feedback
    from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
    from hushh_mcp.services.plg_catalog import activity_catalog
    from tests.services.plg_attempt_adoption_cases import assert_attempt_erasure_qualification
    from tests.services.plg_attempt_feedback_cases import (
        assert_bounce_survives_unrelated_feedback_gap,
    )

    pool = await asyncpg.create_pool(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=4,
    )
    owner = "attempt-owner"
    identity = {
        "email": "attempt@example.invalid",
        "email_hash": marketing._email_hash("attempt@example.invalid"),
    }
    migration = (ROOT / "db/migrations/450_one_attempt_email_outbox.sql").read_text()
    rollback = (
        ROOT / "db/migrations/rollback/450_one_attempt_email_outbox.rollback.sql"
    ).read_text()
    feedback_migration = (ROOT / "db/migrations/451_one_attempt_email_feedback.sql").read_text()
    feedback_rollback = (
        ROOT / "db/migrations/rollback/451_one_attempt_email_feedback.rollback.sql"
    ).read_text()

    async def get_pool():
        return pool

    async def recipient(uid):
        assert uid == owner
        return identity

    monkeypatch.setattr(emails, "get_pool", get_pool)
    monkeypatch.setattr(feedback, "get_pool", get_pool)
    monkeypatch.setattr(emails, "allowed_accounts", lambda: {owner})
    monkeypatch.setattr(
        emails,
        "worker_authority",
        lambda: ("uat", "test-only-attempt-email-worker-secret-32-characters"),
    )
    monkeypatch.setattr(activity, "enabled_for", lambda uid: uid == owner)
    monkeypatch.setattr(marketing, "verified_recipient", recipient)
    action = next(
        row["id"]
        for row in activity_catalog()["actions"]
        if row["proof"] == "client_reported"
        and row["kind"] == "action"
        and not row["id"].startswith("observation:")
    )

    async def choose(revision, enabled=True):
        return await emails.choose(
            owner, enabled=enabled, expected_revision=revision, disclosure=emails.DISCLOSURE
        )

    async def emit(phase, operation, generation):
        return await asyncio.to_thread(
            activity.observe, owner, generation, action, phase, "client_reported", operation
        )

    try:
        async with pool.acquire() as conn:
            await conn.execute(attempt_email_qualification_sql())
            await conn.execute(migration)
            await conn.execute(migration)
            await conn.execute(feedback_migration)
            await conn.execute(feedback_migration)
            await assert_attempt_erasure_qualification(conn)
            await conn.execute("INSERT INTO actor_profiles VALUES($1)", owner)
            await conn.execute("INSERT INTO vault_keys VALUES($1)", owner)
        generation = (await asyncio.to_thread(activity.admission, owner))["generation"]
        assert (await emails.preference(owner))["enabled"] is False
        await emit("returned", "before-choice", generation)
        assert await emails.pending() == []
        selected = await choose(0)
        assert selected["enabled"] and selected["revision"] == 1
        with pytest.raises(marketing.PreferenceConflict):
            await choose(0, False)
        await emit("started", "first-attempt", generation)
        assert await emails.pending() == []
        # Both distinct terminal phases and repeated callback delivery must
        # retain one notification for the same correlated attempt.
        await emit("returned", "first-attempt", generation)
        await emit("failed", "first-attempt", generation)
        assert not await emit("returned", "first-attempt", generation)
        jobs = await emails.pending()
        assert len(jobs) == 1
        delivery = UUID(jobs[0]["id"])
        monkeypatch.setattr(emails, "allowed_accounts", lambda: set())
        assert await emails.pending() == []
        assert await emails.claim(owner, delivery, uuid4()) is None
        # All-UAT admission still uses the same durable preference, claim,
        # duplicate, revocation and uncertain-submission checks below.
        monkeypatch.setattr(emails, "allowed_accounts", lambda: None)
        assert await emails.pending() == jobs
        claims = await asyncio.gather(*(emails.claim(owner, delivery, uuid4()) for _ in range(2)))
        assert sum(item is not None for item in claims) == 1
        claim = next(item for item in claims if item)
        assert claim["phase"] == "returned" and claim["to"] == identity["email"]
        token = claim["unsubscribeUrl"].split("token=")[1]
        with pytest.raises(ValueError):
            await emails.unsubscribe(token[:-1] + ("0" if token[-1] != "0" else "1"))
        assert await emails.claim(owner, delivery, UUID(claim["claimId"])) is None
        assert await emails.settle(owner, delivery, UUID(claim["claimId"]), None)
        assert not await emails.settle(
            owner, delivery, UUID(claim["claimId"]), None, not_submitted=True
        )
        assert not await feedback.apply(submissions=[], bounces=[])
        assert await emails.pending() == []
        assert await emails.claim(owner, delivery, uuid4()) is None
        # Durable positive reconciliation is idempotent; a foreign claim cannot settle.
        assert not await emails.settle(owner, delivery, uuid4(), "provider_fixture")
        assert not await emails.acknowledge(delivery, uuid4(), "provider_fixture")
        assert await emails.settle(owner, delivery, UUID(claim["claimId"]), "provider_fixture")
        assert await emails.settle(owner, delivery, UUID(claim["claimId"]), "provider_fixture")
        assert await emails.acknowledge(delivery, UUID(claim["claimId"]), "provider_fixture")
        binding = {
            "providerId": "provider_fixture",
            "messageId": "<actual-fixture@mail.example.invalid>",
            "recipientHash": identity["email_hash"],
        }
        assert len((await feedback.read())["unbound"]) == 1
        assert not await feedback.apply(
            submissions=[{**binding, "recipientHash": "f" * 64}], bounces=[]
        )
        assert await feedback.apply(submissions=[binding], bounces=[])
        with pytest.raises(ValueError, match="conflict"):
            await feedback.apply(
                submissions=[{**binding, "messageId": "<conflicting@example.invalid>"}], bounces=[]
            )
        # A known unsubmitted rejection may release a current claim, bounded
        # to three reservations. A stale release cannot undo a newer claim.
        await emit("returned", "definite-provider-rejection", generation)
        retry = (await emails.pending())[0]
        old_claim = None
        for _ in range(3):
            current_claim = uuid4()
            assert await emails.claim(owner, UUID(retry["id"]), current_claim)
            if old_claim:
                assert not await emails.settle(
                    owner, UUID(retry["id"]), old_claim, None, not_submitted=True
                )
            assert await emails.settle(
                owner, UUID(retry["id"]), current_claim, None, not_submitted=True
            )
            assert await emails.settle(
                owner, UUID(retry["id"]), current_claim, None, not_submitted=True
            )
            old_claim = current_claim
        assert await emails.pending() == []
        await emit("cancelled", "optout-race", generation)
        stale = (await emails.pending())[0]
        started, resume = asyncio.Event(), asyncio.Event()

        async def delayed_recipient(uid):
            started.set()
            await resume.wait()
            return await recipient(uid)

        monkeypatch.setattr(marketing, "verified_recipient", delayed_recipient)
        racing_claim = asyncio.create_task(emails.claim(owner, UUID(stale["id"]), uuid4()))
        await asyncio.wait_for(started.wait(), 5)
        await emails.unsubscribe(token)
        resume.set()
        assert await racing_claim is None
        monkeypatch.setattr(marketing, "verified_recipient", recipient)
        assert not (await emails.preference(owner))["enabled"]
        assert await emails.claim(owner, UUID(stale["id"]), uuid4()) is None
        assert await emails.pending() == []
        await choose(2)
        await emails.unsubscribe(token)
        assert (await emails.preference(owner))["enabled"]
        assert not await emit("returned", "first-attempt", generation)
        assert await emails.pending() == []
        await emit("blocked", "address-change", generation)
        stale = (await emails.pending())[0]
        identity["email_hash"] = "f" * 64
        assert await emails.claim(owner, UUID(stale["id"]), uuid4()) is None
        identity["email_hash"] = marketing._email_hash(identity["email"])
        await emit("failed", "lost-worker", generation)
        abandoned = (await emails.pending())[0]
        assert await emails.claim(owner, UUID(abandoned["id"]), uuid4())
        await emit("returned", "expired", generation)
        expired = (await emails.pending())[0]
        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE one_attempt_email_outbox SET claimed_at=NOW()-INTERVAL '3 minutes' WHERE id=$1",
                UUID(abandoned["id"]),
            )
            await conn.execute(
                "UPDATE one_attempt_email_outbox SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",
                UUID(expired["id"]),
            )
        assert await emails.pending() == []
        async with pool.acquire() as conn:
            assert (
                await conn.fetchval(
                    "SELECT status FROM one_attempt_email_outbox WHERE id=$1", UUID(abandoned["id"])
                )
                == "uncertain"
            )
            assert (
                await conn.fetchval(
                    "SELECT status FROM one_attempt_email_outbox WHERE id=$1", UUID(expired["id"])
                )
                == "suppressed"
            )
            assert not await conn.fetchval(
                "SELECT has_table_privilege($1,'one_attempt_email_outbox','SELECT')", browser_role
            )
            with pytest.raises(
                asyncpg.PostgresError, match="rollback_refused_nonempty_attempt_email_state"
            ):
                await conn.execute(rollback)
            await conn.execute("ROLLBACK")
            await conn.execute(
                "UPDATE one_product_activity_epochs SET generation=gen_random_uuid() WHERE user_id=$1",
                owner,
            )
            assert not await conn.fetchval(
                "SELECT enabled FROM one_attempt_email_preferences WHERE user_id=$1", owner
            )
            assert (
                await conn.fetchval(
                    "SELECT COUNT(*) FROM one_attempt_email_outbox WHERE user_id=$1", owner
                )
                == 0
            )
        assert not await emit("returned", "late-before-reset", generation)
        # A full tombstone also erases rows before an old application version
        # gets around to deleting identity tables. Phone-orphan intent does not.
        current_revision = (await emails.preference(owner))["revision"]
        await choose(current_revision)
        new_generation = (await asyncio.to_thread(activity.admission, owner))["generation"]
        await emit("returned", "post-reset-choice", new_generation)
        assert len(await emails.pending()) == 1
        # Prove the schema cascades independently of the tombstone trigger.
        # Roll back this probe so the same populated owner still exercises
        # full tombstone erasure and feedback below.
        async with pool.acquire() as conn:
            transaction = conn.transaction()
            await transaction.start()
            try:
                assert await conn.fetchval(
                    "SELECT enabled FROM one_attempt_email_preferences WHERE user_id=$1", owner
                )
                await conn.execute("DELETE FROM actor_profiles WHERE user_id=$1", owner)
                for table in ("one_attempt_email_preferences", "one_attempt_email_outbox"):
                    assert (
                        await conn.fetchval(f"SELECT COUNT(*) FROM {table} WHERE user_id=$1", owner)
                        == 0
                    )
            finally:
                await transaction.rollback()
        assert (await emails.preference(owner))["enabled"]
        assert len(await emails.pending()) == 1
        reset_job = (await emails.pending())[0]
        reset_claim = uuid4()
        assert await emails.claim(owner, UUID(reset_job["id"]), reset_claim)
        assert await emails.settle(
            owner, UUID(reset_job["id"]), reset_claim, "provider_after_reset"
        )
        reset_binding = {
            **binding,
            "providerId": "provider_after_reset",
            "messageId": "<after-reset@example.invalid>",
        }
        assert await feedback.apply(submissions=[reset_binding], bounces=[])
        report = {"messageId": reset_binding["messageId"], "recipientHash": identity["email_hash"]}
        owner_hash = account_deletion_user_hash(owner)
        async with pool.acquire() as conn:
            await conn.execute(
                "INSERT INTO account_deletion_tombstones(user_id_hash,cleanup_intent_kind) VALUES($1,'phone_orphan')",
                owner_hash,
            )
            assert await conn.fetchval(
                "SELECT enabled FROM one_attempt_email_preferences WHERE user_id=$1", owner
            )
            assert not await feedback.apply(submissions=[], bounces=[report])
            await conn.execute(
                "DELETE FROM account_deletion_tombstones WHERE user_id_hash=$1", owner_hash
            )
        assert await feedback.apply(submissions=[], bounces=[{**report, "recipientHash": "f" * 64}])
        assert (await emails.preference(owner))["enabled"]
        await assert_bounce_survives_unrelated_feedback_gap(pool, monkeypatch, owner, report)
        assert await feedback.apply(submissions=[], bounces=[report])
        assert not (await emails.preference(owner))["enabled"]
        revision = (await emails.preference(owner))["revision"]
        assert await feedback.apply(submissions=[], bounces=[report])
        assert (await emails.preference(owner))["revision"] == revision
        with pytest.raises(PermissionError, match="held"):
            await choose(revision)
        async with pool.acquire() as conn:
            with pytest.raises(
                asyncpg.PostgresError, match="rollback_refused_nonempty_attempt_email_feedback"
            ):
                await conn.execute(feedback_rollback)
            await conn.execute("ROLLBACK")
            await conn.execute(
                "DELETE FROM account_deletion_tombstones WHERE user_id_hash=$1", owner_hash
            )
            await conn.execute(
                "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES($1)", owner_hash
            )
            assert (
                await conn.fetchval(
                    "SELECT COUNT(*) FROM one_attempt_email_preferences WHERE user_id=$1", owner
                )
                == 0
            )
            assert (
                await conn.fetchval(
                    "SELECT COUNT(*) FROM one_attempt_email_outbox WHERE user_id=$1", owner
                )
                == 0
            )
        with pytest.raises(PermissionError):
            await choose(0)
        assert (await feedback.read())["oldestAt"] is None
        assert await emails.acknowledge(delivery, UUID(claim["claimId"]), "provider_fixture")
        assert await feedback.apply(submissions=[reset_binding], bounces=[report])
        assert (await feedback.read())["unbound"] == []
        # Empty rollback/replay proves the actual down path without discarding
        # live choices or acceptance receipts.
        from tests.services.plg_subagent_discovery_postgres_cases import (
            assert_subagent_discovery_postgres_cases,
        )

        async with pool.acquire() as conn:
            await conn.execute("DELETE FROM actor_profiles WHERE user_id=$1", owner)
            await conn.execute("DELETE FROM vault_keys WHERE user_id=$1", owner)
            await conn.execute(feedback_rollback)
            await conn.execute(rollback)
            await conn.execute(migration)
            await conn.execute(feedback_migration)
        await assert_subagent_discovery_postgres_cases(pool, monkeypatch)
        async with pool.acquire() as conn:
            # The enclosing observation fixture tests its earlier migrations'
            # down paths independently; remove this empty additive dependant.
            await conn.execute(feedback_rollback)
            await conn.execute(rollback)
    finally:
        await pool.close()


async def _assert_email_permission_lifecycle(url, browser_role, monkeypatch):
    import asyncpg

    from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash

    pool = await asyncpg.create_pool(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=4,
    )

    async def get_pool():
        return pool

    monkeypatch.setattr(marketing, "get_pool", get_pool)
    owner = "permission-owner"
    digest = account_deletion_user_hash(owner)
    identity = {
        "email": "permission@example.invalid",
        "email_hash": marketing._email_hash("permission@example.invalid"),
        "name": "Permission fixture",
        "created_at": datetime.now(timezone.utc),
    }

    async def recipient(uid):
        assert uid == owner
        return identity

    monkeypatch.setattr(marketing, "verified_recipient", recipient)

    async def choose(revision, *, enabled=True, frequency="weekly"):
        return await marketing.choose_preference(
            owner,
            enabled=enabled,
            frequency=frequency,
            expected_revision=revision,
            disclosure_version=marketing.DISCLOSURE_VERSION,
            surface="account",
        )

    try:
        async with pool.acquire() as conn:
            # The output LIMIT must also bound database work across lifetime
            # acknowledged/erased history. Exercise the production SQL plans.
            await conn.execute("""INSERT INTO one_marketing_changes(user_hash,revision,erased,pending,updated_at)
              SELECT 'sha256:'||encode(digest('permission-plan-'||g::text,'sha256'),'hex'),
                1,g<9991,g=10000,NOW()-INTERVAL '2 hours' FROM generate_series(1,10000) g""")
            await conn.execute("ANALYZE one_marketing_changes")
            pending_plan = await conn.fetchval("EXPLAIN (FORMAT JSON) " + marketing.PENDING_SQL)
            reconciliation_plan = await conn.fetchval(
                "EXPLAIN (FORMAT JSON) " + marketing.RECONCILE_SQL, 5
            )
            assert "one_marketing_pending" in pending_plan
            assert "one_marketing_reconcile" in reconciliation_plan
            await conn.execute("DELETE FROM one_marketing_changes")
            # A provisional phone orphan can become a protected established
            # account. Cancelling that intent must not leave erased history
            # that suppresses the owner's later explicit choice. The full
            # account erasure case below must still suppress and block writes.
            await conn.execute(
                """INSERT INTO account_deletion_tombstones(user_id_hash,cleanup_intent_kind)
                VALUES($1,'phone_orphan')""",
                digest,
            )
            await conn.execute(
                """DELETE FROM account_deletion_tombstones
                WHERE user_id_hash=$1 AND cleanup_intent_kind='phone_orphan'""",
                digest,
            )
            await conn.execute("INSERT INTO actor_profiles VALUES($1)", owner)
        # Merely loading a default never creates permission or an enrollment event.
        assert (await marketing.preference(owner))["revision"] == 0
        async with pool.acquire() as conn:
            assert await conn.fetchval("SELECT COUNT(*) FROM one_marketing_preferences") == 0
            assert await conn.fetchval("SELECT COUNT(*) FROM one_marketing_changes") == 0
        simultaneous = await asyncio.gather(
            choose(0), choose(0, frequency="daily"), return_exceptions=True
        )
        assert sum(isinstance(r, marketing.PreferenceConflict) for r in simultaneous) == 1
        selected = next(r for r in simultaneous if isinstance(r, dict))
        assert selected["revision"] == 1
        generation = UUID(selected["generation"])
        batch = (await marketing.pending_changes())["changes"]
        assert len(batch) == 1 and batch[0]["eligible"] and batch[0]["enabled"]
        assert batch[0]["accountId"] == owner and batch[0]["cohort"] == "new"
        assert await marketing.current_permission(owner, generation, identity["email_hash"], 1) == {
            "allowed": True,
            "erased": False,
        }
        await marketing.acknowledge([(digest, 1)])
        changed = await choose(1, frequency="updates")
        assert changed["generation"] == str(generation) and changed["revision"] == 2
        await marketing.acknowledge([(digest, 1)])
        async with pool.acquire() as conn:
            assert await conn.fetchval(
                "SELECT pending FROM one_marketing_changes WHERE user_hash=$1", digest
            )
        # A frequency edit cannot escape a pending unsubscribe or authorize a stale daily send.
        assert not (
            await marketing.current_permission(owner, generation, identity["email_hash"], 1)
        )["allowed"]
        assert (await marketing.revoke_generation(digest, generation))["revoked"]
        assert not (await marketing.preference(owner))["enabled"]
        opted_back_in = await choose(3)
        assert opted_back_in["generation"] != str(generation)
        assert not (await marketing.revoke_generation(digest, generation))["revoked"]
        assert (await marketing.preference(owner))["enabled"]

        # Recipient availability is independent of the canonical choice revision.
        async def unverified(_):
            raise marketing.VerifiedEmailRequired()

        monkeypatch.setattr(marketing, "verified_recipient", unverified)
        unavailable = (await marketing.pending_changes())["changes"][0]
        assert (
            unavailable["enabled"]
            and not unavailable["eligible"]
            and "accountId" not in unavailable
        )
        await marketing.acknowledge([(digest, unavailable["revision"])])
        monkeypatch.setattr(marketing, "verified_recipient", recipient)
        async with pool.acquire() as conn:
            await conn.execute(
                "UPDATE one_marketing_changes SET updated_at=NOW()-INTERVAL '2 hours'"
            )
        recovered = (await marketing.pending_changes())["changes"][0]
        assert recovered["revision"] == unavailable["revision"] and recovered["eligible"]
        async with pool.acquire() as conn:
            rollback = (
                ROOT / "db/migrations/rollback/370_one_marketing_preferences.rollback.sql"
            ).read_text()
            with pytest.raises(
                asyncpg.PostgresError, match="rollback_refused_nonempty_marketing_state"
            ):
                await conn.execute(rollback)
            await conn.execute("ROLLBACK")
            assert not await conn.fetchval(
                "SELECT has_table_privilege($1,'one_marketing_preferences','SELECT')", browser_role
            )
            async with conn.transaction():
                await conn.execute(
                    f'GRANT SELECT ON one_marketing_preferences,one_marketing_changes TO "{browser_role}"'
                )
                await conn.execute(f'SET LOCAL ROLE "{browser_role}"')
                assert await conn.fetchval("SELECT COUNT(*) FROM one_marketing_preferences") == 0
                assert await conn.fetchval("SELECT COUNT(*) FROM one_marketing_changes") == 0
        # A lookup already in flight must not export identity after a committed opt-out or erasure.
        for erase in (False, True):
            started, resume = asyncio.Event(), asyncio.Event()

            async def paused(uid, started=started, resume=resume):
                started.set()
                await resume.wait()
                return await recipient(uid)

            monkeypatch.setattr(marketing, "verified_recipient", paused)
            pull = asyncio.create_task(marketing.pending_changes())
            await asyncio.wait_for(started.wait(), 5)
            if erase:
                async with pool.acquire() as conn:
                    await conn.execute("DELETE FROM actor_profiles WHERE user_id=$1", owner)
            else:
                await choose(4, enabled=False)
            resume.set()
            raced = (await pull)["changes"]
            assert all("accountId" not in r and "email" not in r and "name" not in r for r in raced)
            monkeypatch.setattr(marketing, "verified_recipient", recipient)
            if not erase:
                await choose(5)
        erased = (await marketing.pending_changes())["changes"][0]
        assert erased["erased"] and not erased["enabled"]
        async with pool.acquire() as conn:
            assert await conn.fetchval("SELECT COUNT(*) FROM one_marketing_preferences") == 0
        with pytest.raises(PermissionError):
            await choose(erased["revision"])
        # Replay an empty rollback only in this disposable database; real nonempty state remains protected.
        async with pool.acquire() as conn:
            await conn.execute("DELETE FROM one_marketing_changes")
            await conn.execute(rollback)
            await conn.execute(
                (ROOT / "db/migrations/370_one_marketing_preferences.sql").read_text()
            )
    finally:
        await pool.close()


def _assert_domain_value_receipts(engine, browser_role, generation):
    assert values._calendar_receipt("owner", "proposal", "provider-confirmed", generation)
    assert not values._calendar_receipt("owner", "proposal", "provider-confirmed", generation)
    assert not values._calendar_receipt("other", "proposal", "foreign-generation", generation)
    assert not values._decision_receipt("owner", "not-persisted", generation, "approve")
    with engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO consent_audit VALUES ('request','alias@example.invalid','CONSENT_GRANTED',
          '{"decision_owner_uid":"other","owner_decision":"approve"}',floor(extract(epoch from clock_timestamp())*1000)::bigint)""")
        )
    assert not values._decision_receipt("owner", "request", generation, "approve")
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE consent_audit SET metadata=jsonb_set(metadata,'{decision_owner_uid}','\"owner\"')"
            )
        )
    assert values._decision_receipt("owner", "request", generation, "approve")
    assert not values._decision_receipt("owner", "request", generation, "deny")
    values.record_location_effect_sync(
        user_id="owner", kind="private_share", source_id="grant", generation=generation
    )
    with engine.begin() as conn:
        for query in [outcomes.CALENDAR_SQL, outcomes.NAV_SQL, outcomes.LOCATION_DIRECT_SQL]:
            rows = conn.execute(
                text(query.replace("$1", ":uid").replace("$2", ":since").replace("$3", ":until")),
                {
                    "uid": "owner",
                    "since": datetime.now(timezone.utc) - timedelta(days=7),
                    "until": datetime.now(timezone.utc),
                },
            ).all()
            assert len(rows) == 1
        assert not conn.execute(
            text("SELECT has_table_privilege(:role,'one_product_value_receipts','SELECT')"),
            {"role": browser_role},
        ).scalar()
        conn.exec_driver_sql(f'GRANT SELECT ON one_product_value_receipts TO "{browser_role}"')
        conn.exec_driver_sql(f'SET LOCAL ROLE "{browser_role}"')
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM one_product_value_receipts").scalar() == 0
    with engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO one_product_value_receipts(effect_id,user_id,generation,agent_id,proof)
          SELECT lpad(n::text,64,'0'),'owner',CAST(:generation AS UUID),'agent_calendar','calendar.provider_effect.v1'
          FROM generate_series(1,497) n"""),
            {"generation": generation},
        )
    assert not values._calendar_receipt("owner", "proposal", "over-cap", generation)
    with engine.begin() as conn:
        assert (
            conn.exec_driver_sql("SELECT COUNT(*) FROM one_product_value_receipts").scalar() == 500
        )
        at = datetime.now(timezone.utc)
        query = (
            outcomes.CAPACITY_SQL.replace("$1", ":uid")
            .replace("$2", ":since")
            .replace("$3", ":until")
        )
        assert conn.execute(
            text(query),
            {
                "uid": "owner",
                "since": at + timedelta(microseconds=1),
                "until": at + timedelta(microseconds=2),
            },
        ).scalar()
        conn.exec_driver_sql("DELETE FROM one_product_value_receipts")


async def _assert_canonical_reply_association(url, monkeypatch):
    import asyncpg

    from hushh_mcp.services import gmail_personal_information_request_service as monitor

    pool = await asyncpg.create_pool(
        url.set(drivername="postgresql").render_as_string(hide_password=False),
        min_size=1,
        max_size=1,
    )

    async def get_pool():
        return pool

    monkeypatch.setattr(monitor, "get_pool", get_pool)
    workflow = uuid4()
    try:
        async with pool.acquire() as conn:
            index = await conn.fetchval(
                "SELECT indexdef FROM pg_indexes WHERE schemaname='public' "
                "AND indexname='gmail_personal_information_reply_send_action'"
            )
            assert (
                "(reply_send_action_id)" in index
                and "WHERE (reply_send_action_id IS NOT NULL)" in index
            )
            await conn.execute(
                """INSERT INTO gmail_personal_information_requests
              (workflow_id,user_id,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
              VALUES($1,'owner','inbox-message','thread',repeat('a',64),0.99)""",
                workflow,
            )
            for action, uid, state, thread, scheduled in [
                ("foreign", "other", "sent", "thread", False),
                ("wrong-thread", "owner", "sent", "other-thread", False),
                ("unknown", "owner", "outcome_unknown", "thread", False),
                ("scheduled", "owner", "sent", "thread", True),
                ("correct", "owner", "sent", "thread", False),
            ]:
                await conn.execute(
                    """INSERT INTO gmail_owner_send_actions
                  (action_id,user_id,envelope_hmac,idempotency_hmac,recipient_count,state,expires_at,sent_at,gmail_message_id,gmail_thread_id,send_at)
                  VALUES($1,$2,repeat('a',64),$1,1,$3,NOW()+INTERVAL '1 day',NOW(),'provider-message',$4,
                    CASE WHEN $5 THEN NOW() ELSE NULL END)""",
                    action,
                    uid,
                    state,
                    thread,
                    scheduled,
                )
        service = monitor.PersonalGmailInformationRequestService()
        for action in ["missing", "foreign", "wrong-thread", "unknown", "scheduled", "correct"]:
            result = {"state": "sent", "action_id": action}
            assert (
                await service.record_reply_delivery(
                    user_id="owner", workflow_id=str(workflow), result=result
                )
                == result
            )
            async with pool.acquire() as conn:
                row = await conn.fetchrow(
                    "SELECT status,reply_send_action_id FROM gmail_personal_information_requests WHERE workflow_id=$1",
                    workflow,
                )
                assert (row["status"] == "sent") == (action == "correct")
                assert row["reply_send_action_id"] == ("correct" if action == "correct" else None)
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                outcomes.KYC_SQL,
                "owner",
                datetime.now(timezone.utc) - timedelta(days=7),
                datetime.now(timezone.utc),
            )
            assert [r["action_id"] for r in rows] == ["correct"]
    finally:
        await pool.close()


def _assert_crm_outcome_query(engine):
    now = datetime.now(timezone.utc)
    with engine.begin() as conn:
        for name, before in [("old", True), ("new", False), ("unverified", False)]:
            conn.execute(
                text("""INSERT INTO connected_system_intents
              (intent_id,user_id,system_id,action,status,target,object_type,approval_id,result_class)
              VALUES(:id,'owner','crm','create','succeeded','target','record',:id,'succeeded')"""),
                {"id": name},
            )
            conn.execute(
                text("""INSERT INTO connected_system_audit_events
              (event_id,user_id,system_id,target,object_type,action,intent_id,approval_id,mcp_result_class,readback_result_class,status,created_at)
              VALUES(:id,'owner','crm','target','record','create',:id,:id,'succeeded',:readback,'succeeded',:at)"""),
                {
                    "id": name,
                    "readback": "failed" if name == "unverified" else "succeeded",
                    "at": now - timedelta(days=8) if before else now,
                },
            )
        conn.execute(
            text("""INSERT INTO connected_system_audit_events
          SELECT 'replay-'||n,user_id,system_id,target,object_type,action,record_id,intent_id,approval_id,
            field_names_json,mcp_result_class,readback_result_class,status,metadata_json,NOW()
          FROM connected_system_audit_events CROSS JOIN generate_series(1,1002) n WHERE event_id='old'""")
        )
        query = (
            outcomes.CRM_SQL.replace("$1", ":uid").replace("$2", ":since").replace("$3", ":until")
        )
        rows = conn.execute(
            text(query),
            {"uid": "owner", "since": now - timedelta(days=7), "until": now + timedelta(seconds=1)},
        ).all()
        assert [r.action_id for r in rows] == ["new"]


def _assert_remaining_source_queries(engine):
    from hushh_mcp.services.pkm_mutation_contracts import derive_pkm_mutation_commit_id

    now = datetime.now(timezone.utc)
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql("CREATE TABLE pkm_domain_revisions(revision_id UUID PRIMARY KEY)")
        # Reuse the actual source table definitions, including their field types.
        for name, table in [
            ("098_pkm_v7_recovery_foundation.sql", "pkm_domain_commits"),
            ("030_pkm_cutover.sql", "pkm_events"),
            ("302_wallet_temporary_card_access.sql", "wallet_card_registrations"),
        ]:
            migration = (ROOT / "db/migrations" / name).read_text()
            conn.exec_driver_sql(
                re.search(
                    rf"CREATE TABLE IF NOT EXISTS {table}\s*\(.*?\n\);", migration, re.S
                ).group()
            )
        conn.exec_driver_sql("CREATE TABLE agent_chat_conversations(id UUID PRIMARY KEY)")
        conn.exec_driver_sql(
            "CREATE TABLE one_adk_sessions(app_name TEXT,user_id TEXT,session_id TEXT,created_at TIMESTAMPTZ)"
        )
        for name in [
            "114_one_action_directive_ledger.sql",
            "212_location_command_runtime.sql",
            "216_location_command_membership_receipts.sql",
            "217_location_command_effect_receipts.sql",
            "231_document_review_authority.sql",
            "232_drive_document_sharing.sql",
        ]:
            conn.connection.cursor().execute((ROOT / "db/migrations" / name).read_text())
    with engine.begin() as conn:
        for domain, writer in [
            ("financial", "kai_analysis_completion"),
            ("professional", "career_resume_owner_review"),
            ("wallet", "wallet_card_owner_review"),
        ]:
            plan = "pkm_plan_abcdefghijkl"
            commit = derive_pkm_mutation_commit_id(user_id="owner", domain=domain, plan_id=plan)
            conn.execute(
                text("""INSERT INTO pkm_domain_commits
              (commit_id,user_id,domain,commit_kind,expected_content_revision,expected_manifest_revision,result_content_revision,result_manifest_revision)
              VALUES(CAST(:id AS UUID),'owner',:domain,'mutation',0,0,1,1)"""),
                {"id": commit, "domain": domain},
            )
            conn.execute(
                text("""INSERT INTO pkm_events(user_id,domain,operation_type,metadata)
              VALUES('owner',:domain,'content_write',CAST(:metadata AS JSONB))"""),
                {
                    "domain": domain,
                    "metadata": json.dumps(
                        {
                            "data_version": 1,
                            "provenance": {
                                "authorization_mode": "owner_confirmed",
                                "mutation_plan_id": plan,
                                "confirmation_receipt_id": "confirmed",
                                "writer_id": writer,
                            },
                        }
                    ),
                },
            )
            if domain == "wallet":
                conn.execute(
                    text("""INSERT INTO wallet_card_registrations
                  (owner_user_id,card_id,registration_request_id,state,activated_at,source_commit_id)
                  VALUES('owner',:card,:request,'active',NOW(),CAST(:id AS UUID))"""),
                    {"card": "card_" + str(uuid4()), "request": uuid4(), "id": commit},
                )
        for effect, changed in [("real", True), ("noop", False)]:
            conn.execute(
                text("""INSERT INTO one_action_directive_ledger
              (directive_id,user_id,channel,session_id,action_id,context_revision,action_contract_digest,slots_hmac,state,
               expires_at,command_step,operation_id,effect_request_hmac,effect_receipt,settlement_status,settled_at)
              VALUES(:id,'owner','command',:id,'location.checkout_nearby','revision','digest','hmac','settled',
                NOW()+INTERVAL '1 hour',0,:id,repeat('a',64),CAST(:receipt AS JSONB),'succeeded',NOW())"""),
                {"id": effect, "receipt": json.dumps({"checkout_transitioned": changed})},
            )
        for member_added in [True, False]:
            key = "members-" + str(member_added)
            conn.execute(
                text("""INSERT INTO one_action_directive_ledger
              (directive_id,user_id,channel,session_id,action_id,context_revision,action_contract_digest,slots_hmac,state,
               expires_at,command_step,operation_id,membership_receipts,settlement_status,settlement_reason_code,settled_at)
              VALUES(:id,'owner','command',:id,'location.add_to_circle','revision','digest','hmac','settled',
                NOW()+INTERVAL '1 hour',0,:id,CAST(:receipt AS JSONB),'succeeded','verified_membership_receipts',NOW())"""),
                {
                    "id": key,
                    "receipt": json.dumps(
                        {
                            "0": {
                                "result": {
                                    "addedUserIds": ["person"] if member_added else [],
                                    "skippedUserIds": [] if member_added else ["already-member"],
                                }
                            }
                        }
                    ),
                },
            )
        for kind in ["approved", "automatic", "preexisting"]:
            request, operation = uuid4(), uuid4()
            conn.execute(
                text("""INSERT INTO drive_share_requests
              (request_id,user_id,recipient_user_id,client_request_id,request_envelope,recipient_binding,request_digest)
              VALUES(:id,'owner','recipient',:id,'{}',repeat('a',64),repeat('b',64))"""),
                {"id": request},
            )
            conn.execute(
                text("""INSERT INTO drive_share_reviews
              (request_id,revision,user_id,connection_generation,review_envelope,review_digest,directive_id,decision,expires_at,decided_at)
              VALUES(:id,1,'owner',1,'{}',repeat('a',64),:directive,'approved',NOW()+INTERVAL '1 hour',NOW())"""),
                {"id": request, "directive": None if kind == "automatic" else kind},
            )
            if kind != "automatic":
                conn.execute(
                    text("""INSERT INTO one_action_directive_ledger
                  (directive_id,user_id,channel,action_id,context_revision,action_contract_digest,slots_hmac,resource_binding_hmac,
                   trusted_activation_required,state,expires_at,operation_id,document_request_id,document_request_revision,confirmed_at,consumed_at)
                  VALUES(:kind,'owner','document_review','documents.share_originals','revision',repeat('a',64),repeat('b',64),repeat('c',64),
                    TRUE,'consumed',NOW()+INTERVAL '1 hour',:kind,:request,1,NOW(),NOW())"""),
                    {"kind": kind, "request": request},
                )
            conn.execute(
                text("""INSERT INTO drive_share_permission_operations
              (operation_id,user_id,request_id,review_revision,batch_id,document_id,connection_generation,file_lock_hmac,
               kind,plan_envelope,receipt_envelope,state,settled_at)
              VALUES(:operation,'owner',:request,1,:kind,:document,1,repeat('d',64),'grant','{}','{}',:state,NOW())"""),
                {
                    "operation": operation,
                    "request": request,
                    "kind": kind,
                    "document": uuid4(),
                    "state": "preexisting" if kind == "preexisting" else "succeeded",
                },
            )
        for query, expected in [
            (outcomes.MEMORY_SQL, 3),
            (outcomes.WALLET_SQL, 1),
            (outcomes.LOCATION_SQL, 2),
            (outcomes.DOCUMENTS_SQL, 1),
        ]:
            rows = (
                conn.execute(
                    text(
                        query.replace("$1", ":uid").replace("$2", ":since").replace("$3", ":until")
                    ),
                    {
                        "uid": "owner",
                        "since": now - timedelta(days=7),
                        "until": datetime.now(timezone.utc) + timedelta(seconds=1),
                    },
                )
                .mappings()
                .all()
            )
            assert len(rows) == expected, query
            if query == outcomes.MEMORY_SQL:
                assert all(outcomes.confirmed_memory(row, "owner") for row in rows)


async def _assert_all_account_feature_aggregate(url):
    """Run the actual aggregate SQL on overlapping private, disposable rows."""
    import asyncpg

    from hushh_mcp.services import metrics_feature_observations as features

    conn = await asyncpg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False)
    )
    tx = conn.transaction()
    await tx.start()
    try:
        await conn.execute("SET LOCAL statement_timeout='5s'")
        at = datetime.now(timezone.utc)
        cutoff, since = at + timedelta(seconds=1), at - timedelta(days=7)
        owners = ["feature-a", "feature-b", "feature-excluded"]
        await conn.executemany(
            "INSERT INTO actor_profiles(user_id) VALUES($1)", [(uid,) for uid in owners]
        )
        await conn.executemany(
            "INSERT INTO one_product_activity_epochs(user_id) VALUES($1)",
            [(uid,) for uid in owners],
        )
        generations = dict(
            await conn.fetch(
                "SELECT user_id,generation FROM one_product_activity_epochs WHERE user_id=ANY($1::text[])",
                owners,
            )
        )
        action = "chat:agent_email"
        generic = "observation:one_memory_action:detail_edited"
        catalog = features.activity_catalog()
        descriptors = {row["id"]: row for row in catalog["actions"]}
        reviewed = json.dumps(
            [
                {"action_id": row["id"], "agent_id": row["agentId"], "source": row["proof"]}
                for row in descriptors.values()
            ]
        )
        sequence = 0

        async def emit(
            uid,
            action_id,
            agent,
            phase,
            operation,
            *,
            expired=False,
            old_epoch=False,
            observed=None,
        ):
            nonlocal sequence
            sequence += 1
            observed = observed or at
            await conn.execute(
                """INSERT INTO one_product_activity_observations
              (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at)
              VALUES($1,$2,$3,$4,$5,$6,'client_reported',$7,$8,$9,$10)""",
                f"{sequence:064x}",
                uid,
                uuid4() if old_epoch else generations[uid],
                agent,
                action_id,
                catalog["revision"],
                phase,
                hashlib.sha256(operation.encode()).hexdigest() if operation is not None else None,
                observed,
                at - timedelta(seconds=1) if expired else observed + timedelta(days=7),
            )

        for uid, phase, operation in [
            (owners[0], "started", "one"),
            (owners[0], "returned", "one"),
            (owners[1], "started", "two"),
            (owners[1], "failed", "two"),
            (owners[0], "returned", "three"),
        ]:
            await emit(uid, action, "agent_email", phase, operation)
        for uid in owners[:2]:
            await emit(uid, generic, "agent_personal_information", "returned", None)
        await emit(
            owners[0],
            "observation:one_memory_action:detail_deleted",
            "agent_personal_information",
            "returned",
            None,
        )
        await emit(owners[0], "retired:unknown", "agent_email", "returned", None)
        await emit(owners[0], action, "agent_email", "returned", "expired", expired=True)
        await emit(owners[0], action, "agent_email", "returned", "old", old_epoch=True)
        await emit(owners[2], action, "agent_email", "returned", "excluded")
        await emit(owners[0], action, "agent_email", "returned", "boundary", observed=cutoff)
        raw = json.loads(
            await conn.fetchval(
                features.FEATURE_OBSERVATIONS_SQL, owners[:2], since, cutoff, at, reviewed
            )
        )
        rows, counts, by_agent = features._observations(raw, descriptors, owners[:2])
        assert counts == {
            "sourceRows": 9,
            "unmappedObservations": 1,
            "dailyCappedAccounts": 0,
            "observedAccounts": 2,
            "observations": 8,
            "correlatedAttempts": 3,
        }
        assert by_agent["agent_email"]["observedAccounts"] == 2
        assert sum(v["observedAccounts"] for v in by_agent.values()) == 4
        assert by_agent["agent_personal_information"]["observedAccounts"] == 2
        assert (
            sum(
                row["observedAccounts"]
                for row in rows
                if row["agentId"] == "agent_personal_information"
            )
            == 3
        )
        row = next(row for row in rows if row["actionId"] == action)
        assert row["observedAccounts"] == row["allSourceObservedAccounts"] == 2
        assert row["phases"]["returned"] == {"accounts": 1, "observations": 2}
        assert sum(v["accounts"] for v in row["phases"].values()) == 4
        assert row["attempts"]["returned"] == 2 and row["attempts"]["failed"] == 1
        assert (
            next(row for row in rows if row["actionId"] == generic)["uncorrelatedObservations"] == 2
        )
        assert await conn.fetchval(features.FEATURE_RESULT_COLUMN_SQL) is None
        assert row["results"]["unclassified"] == {"accounts": 2, "observations": 5}
        assert row["results"]["error"] == {"accounts": 0, "observations": 0}
        result_tx = conn.transaction()
        await result_tx.start()
        try:
            await conn.execute("""ALTER TABLE public.one_product_activity_observations
              ADD COLUMN event_result TEXT CHECK(event_result IN ('success','error','expected_error'))""")
            assert await conn.fetchval(features.FEATURE_RESULT_COLUMN_SQL) == "text"
            await conn.execute(
                "UPDATE one_product_activity_observations SET event_result='success' WHERE user_id=ANY($1::text[]) AND action_id=$2",
                owners[:2],
                generic,
            )
            await emit(owners[0], generic, "agent_personal_information", "returned", None)
            await conn.execute(
                "UPDATE one_product_activity_observations SET event_result='error' WHERE event_id=$1",
                f"{sequence:064x}",
            )
            await emit(owners[1], generic, "agent_personal_information", "blocked", None)
            await conn.execute(
                "UPDATE one_product_activity_observations SET event_result='expected_error' WHERE event_id=$1",
                f"{sequence:064x}",
            )
            await emit(owners[0], generic, "agent_personal_information", "returned", None)
            explicit = json.loads(
                await conn.fetchval(
                    features.FEATURE_OBSERVATIONS_WITH_RESULTS_SQL,
                    owners[:2],
                    since,
                    cutoff,
                    at,
                    reviewed,
                )
            )
            explicit_rows, _, _ = features._observations(explicit, descriptors, owners[:2])
            explicit_row = next(value for value in explicit_rows if value["actionId"] == generic)
            assert explicit_row["observedAccounts"] == 2
            assert explicit_row["results"]["success"] == {"accounts": 2, "observations": 2}
            assert sum(v["accounts"] for v in explicit_row["results"].values()) == 5
            assert (
                explicit_row["results"]["error"]
                == explicit_row["results"]["expected_error"]
                == explicit_row["results"]["unclassified"]
                == {"accounts": 1, "observations": 1}
            )
            assert (
                next(value for value in explicit_rows if value["actionId"] == action)["results"][
                    "unclassified"
                ]["observations"]
                == 5
            )
        finally:
            await result_tx.rollback()
        assert await conn.fetchval(features.FEATURE_RESULT_COLUMN_SQL) is None
        assert await conn.fetchval(features.FEATURE_SURFACE_COLUMN_SQL) is None
        surface_tx = conn.transaction()
        await surface_tx.start()
        try:
            expansion_488 = (
                ROOT / "db/migrations/488_one_product_activity_surface.sql"
            ).read_text()
            await conn.execute(expansion_488)
            await conn.execute(expansion_488)
            assert await conn.fetchval(features.FEATURE_SURFACE_COLUMN_SQL) == "text"
            await conn.execute(
                "UPDATE one_product_activity_observations SET surface='chat' "
                "WHERE user_id=$1 AND action_id=$2",
                owners[0],
                generic,
            )
            await emit(owners[0], generic, "agent_personal_information", "returned", None)
            await conn.execute(
                "UPDATE one_product_activity_observations SET surface='voice' WHERE event_id=$1",
                f"{sequence:064x}",
            )
            await emit(owners[1], generic, "agent_personal_information", "returned", None)
            await conn.execute(
                "UPDATE one_product_activity_observations SET surface='direct_ui' WHERE event_id=$1",
                f"{sequence:064x}",
            )
            # One extra NULL-surface row on owners[0] remains unclassified.
            await emit(owners[0], generic, "agent_personal_information", "returned", None)
            with_surfaces = json.loads(
                await conn.fetchval(
                    features.FEATURE_OBSERVATIONS_WITH_SURFACES_SQL,
                    owners[:2],
                    since,
                    cutoff,
                    at,
                    reviewed,
                )
            )
            surface_rows, _, _ = features._observations(
                with_surfaces, descriptors, owners[:2], expect_surfaces=True
            )
            surface_row = next(value for value in surface_rows if value["actionId"] == generic)
            assert surface_row["surfaces"]["chat"] == {"accounts": 1, "observations": 1}
            assert surface_row["surfaces"]["voice"] == {"accounts": 1, "observations": 1}
            assert surface_row["surfaces"]["direct_ui"] == {"accounts": 1, "observations": 1}
            assert surface_row["surfaces"]["unclassified"] == {"accounts": 2, "observations": 2}

            # Regression test for GROUP BY alias shadowing: an unknown future surface
            # text alongside NULL must collapse into ONE 'unclassified' key without
            # duplicate-key collisions in jsonb_object_agg.
            await conn.execute(
                "ALTER TABLE public.one_product_activity_observations "
                "DROP CONSTRAINT one_product_activity_observations_surface_check"
            )
            await emit(owners[1], generic, "agent_personal_information", "returned", None)
            await conn.execute(
                "UPDATE one_product_activity_observations SET surface='future_surface_v2' "
                "WHERE event_id=$1",
                f"{sequence:064x}",
            )
            collapsed = json.loads(
                await conn.fetchval(
                    features.FEATURE_OBSERVATIONS_WITH_SURFACES_SQL,
                    owners[:2],
                    since,
                    cutoff,
                    at,
                    reviewed,
                )
            )
            collapsed_rows, _, _ = features._observations(
                collapsed, descriptors, owners[:2], expect_surfaces=True
            )
            collapsed_row = next(value for value in collapsed_rows if value["actionId"] == generic)
            assert collapsed_row["surfaces"]["unclassified"] == {"accounts": 2, "observations": 3}

            # Combined results + surfaces SQL path (both migration 465 and 488 installed).
            await conn.execute(
                "ALTER TABLE public.one_product_activity_observations "
                "ADD COLUMN event_result TEXT CHECK(event_result IN ('success','error','expected_error'))"
            )
            await conn.execute(
                "UPDATE one_product_activity_observations SET event_result='success' "
                "WHERE user_id=$1 AND action_id=$2 AND surface='chat'",
                owners[0],
                generic,
            )
            combined = json.loads(
                await conn.fetchval(
                    features.FEATURE_OBSERVATIONS_WITH_RESULTS_AND_SURFACES_SQL,
                    owners[:2],
                    since,
                    cutoff,
                    at,
                    reviewed,
                )
            )
            combined_rows, _, _ = features._observations(
                combined, descriptors, owners[:2], expect_surfaces=True
            )
            combined_row = next(value for value in combined_rows if value["actionId"] == generic)
            assert combined_row["results"]["success"] == {"accounts": 1, "observations": 1}
            assert combined_row["surfaces"]["chat"] == {"accounts": 1, "observations": 1}
            assert combined_row["surfaces"]["unclassified"] == {"accounts": 2, "observations": 3}
        finally:
            await surface_tx.rollback()
        assert await conn.fetchval(features.FEATURE_SURFACE_COLUMN_SQL) is None
        # Empty private fixture tables isolate the unchanged native candidate
        # branch, while observations exercise its real expiry-indexed branch.
        for table, column in [
            ("agent_chat_messages", "completed_at"),
            ("pkm_domain_commits", "created_at"),
            ("gmail_owner_send_actions", "sent_at"),
            ("one_product_value_receipts", "occurred_at"),
            ("one_action_directive_ledger", "settled_at"),
            ("connected_system_audit_events", "created_at"),
            ("drive_share_permission_operations", "settled_at"),
        ]:
            await conn.execute(
                f"CREATE TEMP TABLE {table}(user_id TEXT,{column} TIMESTAMPTZ) ON COMMIT DROP"
            )
        await conn.execute("INSERT INTO agent_chat_messages VALUES('native-only',$1)", at)
        candidates = await features._candidates(conn, since, cutoff, at)
        assert candidates == sorted([*owners, "native-only"])
        await conn.execute(
            "INSERT INTO agent_chat_messages SELECT 'sentinel-'||i,$1 FROM generate_series(1,5001) i",
            at,
        )
        with pytest.raises(features.native.AggregateUnavailable, match="bound exceeded"):
            await features._candidates(conn, since, cutoff, at)
        # A daily cap is a limitation indicator, never a claim of complete capture.
        for _i in range(494):
            await emit(owners[0], generic, "agent_personal_information", "returned", None)
        raw = json.loads(
            await conn.fetchval(
                features.FEATURE_OBSERVATIONS_SQL, owners[:2], since, cutoff, at, reviewed
            )
        )
        assert raw["dailyCappedAccounts"] == 1
        # Keep the overflow setup out of domain/retention trigger work. This
        # isolated temporary table has the same bounded projection columns; the
        # positive cases above used the installed private ledger and real epoch.
        await conn.execute("""CREATE TEMP TABLE one_product_activity_observations
          (LIKE public.one_product_activity_observations INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
          ON COMMIT DROP""")
        # The prior public-table query was already prepared on this connection.
        # Reprepare after introducing its isolated temporary overflow table.
        await conn.reload_schema_state()
        # The source-row sentinel must reject a truncation instead of publishing it.
        await conn.execute(
            """INSERT INTO one_product_activity_observations
          (event_id,user_id,generation,agent_id,action_id,catalog_revision,source,phase,operation_key,observed_at,expires_at)
          SELECT lpad(to_hex(i),64,'0'),$1,$2,'agent_email',$3,$4,'client_reported','returned',NULL,$5::timestamptz,$5::timestamptz+INTERVAL '7 days'
          FROM generate_series(10000,110001) i""",
            owners[0],
            generations[owners[0]],
            action,
            catalog["revision"],
            at,
        )
        overflow = json.loads(
            await conn.fetchval(
                features.FEATURE_OBSERVATIONS_SQL, owners[:2], since, cutoff, at, reviewed
            )
        )
        assert overflow["sourceRows"] == 100001
        with pytest.raises(features.native.AggregateUnavailable, match="bound exceeded"):
            features._observations(overflow, descriptors, owners[:2])
    finally:
        await tx.rollback()
        await conn.close()


def _assert_explicit_result_roundtrip(engine, monkeypatch):
    """Actual authenticated DTO -> writer -> old/new/rolled-back PostgreSQL schema."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_firebase_auth_read_only
    from api.routes.one import plg

    with engine.begin() as conn:
        conn.execute(text("INSERT INTO actor_profiles(user_id) VALUES ('result-owner')"))
        conn.execute(text("INSERT INTO vault_keys(user_id) VALUES ('result-owner')"))
    monkeypatch.setattr(activity, "enabled_for", lambda uid: uid == "result-owner")
    monkeypatch.setattr(activity, "DAILY_LIMIT", 500)
    app = FastAPI()
    app.include_router(plg.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "result-owner"
    expansion = (ROOT / "db/migrations/465_one_product_activity_event_result.sql").read_text()
    rollback = (
        ROOT / "db/migrations/rollback/465_one_product_activity_event_result.rollback.sql"
    ).read_text()
    with TestClient(app) as client:
        admission = client.get("/api/one/plg/activity")
        assert admission.status_code == 200
        assert admission.json()["resultVersion"] == 1
        body = {
            "generation": admission.json()["generation"],
            "operationId": "legacy-operation-1234",
            "actionId": "observation:one_memory_action:detail_edited",
            "phase": "returned",
        }
        # New wire, old schema: capture still works without a deployment dependency.
        assert client.post("/api/one/plg/activity", json={**body, "result": "success"}).json() == {
            "recorded": True
        }
        with engine.begin() as conn:
            conn.connection.cursor().execute(expansion)
            conn.connection.cursor().execute(expansion)
            assert (
                conn.execute(
                    text(
                        "SELECT event_result FROM one_product_activity_observations WHERE user_id='result-owner'"
                    )
                ).scalar()
                is None
            )
        # Replaying a legacy receipt must not rewrite its unknown result.
        assert client.post("/api/one/plg/activity", json={**body, "result": "success"}).json() == {
            "recorded": False
        }
        for i, result in enumerate(["success", "error", "expected_error", None, None]):
            payload = {
                **body,
                "operationId": f"result-operation-{i:04d}",
                "phase": "failed" if i in (1, 2, 4) else "returned",
            }
            if result is not None:
                payload["result"] = result
            assert client.post("/api/one/plg/activity", json=payload).json() == {"recorded": True}
            assert client.post(
                "/api/one/plg/activity", json={**payload, "result": "error"}
            ).json() == {"recorded": False}
        assert (
            client.post(
                "/api/one/plg/activity",
                json={**body, "actionId": "calendar.event.create", "result": "success"},
            ).status_code
            == 400
        )
        for invalid in ["PRIVATE_RESULT", {"secret": "PRIVATE_RESULT"}, 1]:
            rejected = client.post("/api/one/plg/activity", json={**body, "result": invalid})
            assert rejected.status_code == 400
            assert "PRIVATE_RESULT" not in rejected.text
        rejected = client.post("/api/one/plg/activity", json={**body, "userId": "PRIVATE_OWNER"})
        assert rejected.status_code == 400 and "PRIVATE_OWNER" not in rejected.text
        with engine.begin() as conn:
            rows = conn.execute(
                text(
                    "SELECT event_result,COUNT(*) FROM one_product_activity_observations WHERE user_id='result-owner' GROUP BY event_result"
                )
            ).all()
            assert dict(rows) == {None: 3, "success": 1, "error": 1, "expected_error": 1}
            with pytest.raises(DBAPIError):
                with conn.begin_nested():
                    conn.execute(
                        text(
                            "UPDATE one_product_activity_observations SET event_result='PRIVATE_RESULT' WHERE user_id='result-owner'"
                        )
                    )
            conn.connection.cursor().execute(rollback)
            conn.connection.cursor().execute(rollback)
        assert client.post(
            "/api/one/plg/activity",
            json={**body, "operationId": "rollback-operation-1234", "result": "success"},
        ).json() == {"recorded": True}


def _assert_surface_roundtrip(engine, monkeypatch):
    """Actual authenticated DTO -> writer -> old/new/rolled-back PostgreSQL surface schema."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_firebase_auth_read_only
    from api.routes.one import plg

    with engine.begin() as conn:
        conn.execute(text("INSERT INTO actor_profiles(user_id) VALUES ('surface-owner')"))
        conn.execute(text("INSERT INTO vault_keys(user_id) VALUES ('surface-owner')"))
    monkeypatch.setattr(activity, "enabled_for", lambda uid: uid == "surface-owner")
    monkeypatch.setattr(activity, "DAILY_LIMIT", 500)
    monkeypatch.delenv("ONE_PLG_ACTIVITY_SURFACE_ADVERTISE", raising=False)
    monkeypatch.delenv("ONE_METRICS_FEATURE_SURFACE_EXPORT", raising=False)
    app = FastAPI()
    app.include_router(plg.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "surface-owner"
    expansion_465 = (ROOT / "db/migrations/465_one_product_activity_event_result.sql").read_text()
    rollback_465 = (
        ROOT / "db/migrations/rollback/465_one_product_activity_event_result.rollback.sql"
    ).read_text()
    expansion_488 = (ROOT / "db/migrations/488_one_product_activity_surface.sql").read_text()
    rollback_488 = (
        ROOT / "db/migrations/rollback/488_one_product_activity_surface.rollback.sql"
    ).read_text()
    with TestClient(app) as client:
        # Rollout guard: default admission omits surfaceVersion until advertised.
        default_admission = client.get("/api/one/plg/activity")
        assert default_admission.status_code == 200
        assert "surfaceVersion" not in default_admission.json()
        monkeypatch.setenv("ONE_PLG_ACTIVITY_SURFACE_ADVERTISE", "true")
        admission = client.get("/api/one/plg/activity")
        assert admission.status_code == 200
        assert admission.json()["surfaceVersion"] == 1
        generation = admission.json()["generation"]
        body = {
            "generation": generation,
            "operationId": "legacy-surface-op-1234",
            "actionId": "observation:one_memory_action:detail_edited",
            "phase": "returned",
        }
        # 1. (supports_result=False, supports_surface=False): pre-488 write succeeds gracefully.
        assert client.post("/api/one/plg/activity", json={**body, "surface": "chat"}).json() == {
            "recorded": True
        }
        with engine.begin() as conn:
            conn.connection.cursor().execute(expansion_488)
            conn.connection.cursor().execute(expansion_488)
            assert (
                conn.execute(
                    text(
                        "SELECT surface FROM one_product_activity_observations "
                        "WHERE user_id='surface-owner'"
                    )
                ).scalar()
                is None
            )
        # Replaying a pre-488 receipt must not overwrite its NULL surface.
        assert client.post("/api/one/plg/activity", json={**body, "surface": "chat"}).json() == {
            "recorded": False
        }

        # 2. (supports_result=False, supports_surface=True): chat, voice, direct_ui, None.
        for i, surface in enumerate(["chat", "voice", "direct_ui", None]):
            payload = {**body, "operationId": f"surface-only-op-{i:04d}"}
            if surface is not None:
                payload["surface"] = surface
            assert client.post("/api/one/plg/activity", json=payload).json() == {"recorded": True}
        assert activity.observe(
            "surface-owner",
            generation,
            "agent:agent_one",
            "returned",
            "execution_observed",
            "surface-exec-voice-0001",
            surface="voice",
        )

        # 3. (supports_result=True, supports_surface=True): both 465 and 488 installed.
        with engine.begin() as conn:
            conn.connection.cursor().execute(expansion_465)
        assert client.post(
            "/api/one/plg/activity",
            json={
                **body,
                "operationId": "result-and-surface-0001",
                "result": "success",
                "surface": "voice",
            },
        ).json() == {"recorded": True}

        # Invalid surfaces rejected with 400 and never reflected.
        for invalid in ["PRIVATE_SURFACE", {"secret": "PRIVATE_SURFACE"}, 1]:
            rejected = client.post("/api/one/plg/activity", json={**body, "surface": invalid})
            assert rejected.status_code == 400
            assert "PRIVATE_SURFACE" not in rejected.text

        with engine.begin() as conn:
            rows = conn.execute(
                text(
                    "SELECT surface, COUNT(*) FROM one_product_activity_observations "
                    "WHERE user_id='surface-owner' GROUP BY surface"
                )
            ).all()
            assert dict(rows) == {None: 2, "chat": 1, "voice": 3, "direct_ui": 1}
            with pytest.raises(DBAPIError):
                with conn.begin_nested():
                    conn.execute(
                        text(
                            "UPDATE one_product_activity_observations "
                            "SET surface='PRIVATE_SURFACE' WHERE user_id='surface-owner'"
                        )
                    )
            # 4. Roll back 488 (idempotently twice) while 465 remains -> (True, False).
            conn.connection.cursor().execute(rollback_488)
            conn.connection.cursor().execute(rollback_488)
        assert client.post(
            "/api/one/plg/activity",
            json={
                **body,
                "operationId": "post-488-rollback-0001",
                "result": "success",
                "surface": "chat",
            },
        ).json() == {"recorded": True}
        with engine.begin() as conn:
            conn.connection.cursor().execute(rollback_465)
