"""Real grant rotation and stale-work checks on an isolated test PostgreSQL cluster."""

import contextlib
import hashlib
import importlib.util
import uuid
from pathlib import Path
from unittest.mock import AsyncMock

import asyncpg
import pytest
import sqlalchemy

from hushh_mcp.services import gmail_personal_information_request_service as monitor
from hushh_mcp.services.feed_source_context import _mail_projection
from tests.services.test_external_connector_lifecycle_postgres import (
    connector_postgres_url as connector_postgres_url,
)

MIGRATIONS = Path(__file__).resolve().parents[2] / "db" / "migrations"


# Frozen set_preference SQL from the 26.12.5 service (8ad5c7d4e8). Keep these
# independent of the current writer, including its omission of both grant fields.
LEGACY_REENABLE = """
    UPDATE gmail_personal_information_request_preferences
    SET monitoring_enabled = TRUE,
        monitoring_enabled_at = NOW(),
        monitoring_generation = $2,
        classifier_policy_version = $4,
        monitor_history_id = $3,
        monitor_cursor = NULL,
        monitor_message_offset = 0,
        initial_inbox_scan_completed_at = NULL,
        initial_inbox_cursor = NULL,
        initial_inbox_backfill_completed_at = NULL,
        scan_lease_id = NULL,
        scan_lease_expires_at = NULL,
        updated_at = NOW()
    WHERE user_id = $1
"""
LEGACY_INSERT = """
    INSERT INTO gmail_personal_information_request_preferences (
        user_id, monitoring_enabled, monitoring_enabled_at,
        monitoring_generation, monitor_history_id, monitor_message_offset,
        classifier_policy_version,
        initial_inbox_scan_completed_at, initial_inbox_cursor,
        initial_inbox_backfill_completed_at
    ) VALUES ($1, TRUE, NOW(), $2, $3, 0, $4, NULL, NULL, NULL)
"""
LEGACY_DISABLE = """
    UPDATE gmail_personal_information_request_preferences
    SET monitoring_enabled = FALSE,
        monitoring_enabled_at = NULL,
        monitoring_generation = monitoring_generation
            + CASE WHEN monitoring_enabled THEN 1 ELSE 0 END,
        monitor_history_id = NULL,
        monitor_cursor = NULL,
        monitor_message_offset = 0,
        initial_inbox_scan_completed_at = NULL,
        initial_inbox_cursor = NULL,
        initial_inbox_backfill_completed_at = NULL,
        scan_lease_id = NULL,
        scan_lease_expires_at = NULL,
        updated_at = NOW()
    WHERE user_id = $1
"""

EXPAND = (MIGRATIONS / "503_gmail_request_monitor_expand.sql").read_text()
RETAIN = (MIGRATIONS / "rollback/503_gmail_request_monitor_expand.rollback.sql").read_text()


async def _exercise_dark_expansion(pool, conn):
    # Hold a reader on the second ALTER target. Failure must roll back the first
    # ALTER too. Retry only after the reader has drained.
    async with pool.acquire() as reader, reader.transaction():
        await reader.fetchval("SELECT count(*) FROM gmail_personal_information_requests")
        with pytest.raises(asyncpg.LockNotAvailableError):
            async with conn.transaction():
                await conn.execute("SET LOCAL lock_timeout = '100ms'")
                await conn.execute(EXPAND)
    assert not await conn.fetchval("""
        SELECT EXISTS (SELECT FROM pg_attribute
          WHERE attrelid = 'gmail_personal_information_request_preferences'::regclass
            AND attname IN ('monitor_mail_generation', 'monitor_subject_sha256'))
    """)

    await conn.execute("""
        INSERT INTO gmail_personal_information_request_scan_states
          (user_id,gmail_message_id,source_hmac) VALUES ('uncertain','msg',repeat('a',64))
    """)
    await conn.execute(EXPAND)
    await conn.execute(LEGACY_INSERT, "legacy", 1, "first", 2)
    await conn.execute(LEGACY_DISABLE, "legacy")
    await conn.execute(LEGACY_REENABLE, "legacy", 3, "second", 2)
    await conn.execute("UPDATE kai_gmail_connections SET google_sub='Z' WHERE user_id='uncertain'")
    await conn.execute(EXPAND)
    with pytest.raises(asyncpg.RaiseError, match="Retain columns"):
        await conn.execute(RETAIN)
    rows = await conn.fetch("""
        SELECT user_id, monitoring_enabled, monitoring_generation, monitor_history_id,
               monitor_mail_generation, monitor_subject_sha256
        FROM gmail_personal_information_request_preferences ORDER BY user_id
    """)
    assert list(map(tuple, rows)) == [
        ("legacy", True, 3, "second", None, None),
        ("uncertain", True, 1, None, None, None),
    ]
    assert (
        await conn.fetchval("""
        SELECT count(*) FROM gmail_personal_information_requests
        WHERE user_id='uncertain' AND NOT monitor_retired
    """)
        == 3
    )
    assert (
        await conn.fetchval("""
        SELECT count(*) FROM gmail_personal_information_request_scan_states
        WHERE user_id='uncertain'
    """)
        == 1
    )


async def _feed_shows_request(conn, user_id, workflow_id):
    joins, _, required = _mail_projection(lambda table: table.startswith("gmail_personal"), {})
    # The Feed runs this text through SQLAlchemy, where a stray colon becomes a parameter.
    query = f"""SELECT {required["mail_information_request_detected"]}
        FROM (SELECT $1::text user_id, $2::text source_row_id,
              'mail_information_request_detected'::text event_type) f {" ".join(joins)}"""
    assert not sqlalchemy.text(query).compile().params
    return await conn.fetchval(query, user_id, workflow_id)


async def _assert_unbound_opt_in_reads_and_authorizes_nothing(conn, monkeypatch):
    """The new version may serve before the strict step, next to rows 26.12.5 left behind."""
    gmail = AsyncMock()
    gmail.verify_personal_monitor_subject.return_value = "Z"
    gmail.capture_personal_inbox_monitor_history_id.return_value = "history-Z"
    service = monitor.PersonalGmailInformationRequestService(gmail_service=gmail)
    transaction = conn.transaction()
    await transaction.start()
    try:
        # One connection, so the service sees this test's uncommitted rows.
        shared = AsyncMock()
        shared.acquire = lambda: contextlib.nullcontext(conn)
        monkeypatch.setattr(monitor, "get_pool", AsyncMock(return_value=shared))
        await conn.execute("""
            ALTER TABLE gmail_personal_information_requests
              ADD COLUMN IF NOT EXISTS reply_send_action_id text
        """)
        old = str(
            await conn.fetchval("""
                SELECT workflow_id FROM gmail_personal_information_requests
                WHERE user_id='uncertain' AND status='detected'
            """)
        )
        assert not await service.is_open_workflow(user_id="uncertain", workflow_id=old)
        with pytest.raises(monitor.PersonalGmailInformationRequestError) as refused:
            await service._validated_workflow_source(user_id="uncertain", workflow_id=old)
        assert refused.value.status_code == 404
        shown = await service.get_preference(user_id="uncertain")
        assert not shown["monitoring_enabled"] and shown["needs_restart"]
        assert (await service.list_workflows(user_id="uncertain"))["total_count"] == 0
        assert not await service._claim_enabled_users(max_users=10)
        with pytest.raises(monitor.PersonalGmailInformationRequestError):
            await service.refresh_candidate_scopes(user_id="uncertain", workflow_id=old)

        # An opt-in turned off with a request still open must not revive it either.
        await conn.execute("""
            UPDATE gmail_personal_information_request_preferences
            SET monitoring_enabled=false, monitoring_enabled_at=NULL WHERE user_id='uncertain'
        """)

        # Turning it on again binds the current grant without turning it off first.
        grant = str(
            await conn.fetchval("""
                SELECT followup_read_generation FROM kai_gmail_connections
                WHERE user_id='uncertain'
            """)
        )
        shown = await service.set_preference(
            user_id="uncertain", enabled=True, mailbox_grant_revision=grant
        )
        assert shown["monitoring_enabled"] and not shown["needs_restart"]
        assert not await service.is_open_workflow(user_id="uncertain", workflow_id=old)
        state = await service._monitor_state(user_id="uncertain")
        assert state["monitor_history_id"] == "history-Z"
        # A second tap keeps the bound opt-in as it is.
        await service.set_preference(
            user_id="uncertain", enabled=True, mailbox_grant_revision=grant
        )
        assert await service._monitor_state(user_id="uncertain") == state

        new = str(
            await conn.fetchval("""
                INSERT INTO gmail_personal_information_requests
                  (workflow_id,user_id,status,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
                VALUES (gen_random_uuid(),'uncertain','detected','new','thread',repeat('d',64),0.95)
                RETURNING workflow_id
            """)
        )
        assert await service.is_open_workflow(user_id="uncertain", workflow_id=new)
        assert not await service.is_open_workflow(user_id="legacy", workflow_id=new)
        assert await _feed_shows_request(conn, "uncertain", new)
        async with conn.transaction():
            await conn.execute("""
                UPDATE kai_gmail_connections SET scope_csv='openid' WHERE user_id='uncertain'
            """)
            assert not await service.is_open_workflow(user_id="uncertain", workflow_id=new)
        # No reset trigger exists yet. A changed grant must close the request by itself.
        await conn.execute(
            "UPDATE kai_gmail_connections SET revoked=true WHERE user_id='uncertain'"
        )
        assert not await service.is_open_workflow(user_id="uncertain", workflow_id=new)
        assert not (await service.get_preference(user_id="uncertain"))["monitoring_enabled"]
        assert not await _feed_shows_request(conn, "uncertain", new)
    finally:
        await transaction.rollback()


async def _assert_strict_writer_boundary(conn, user_id):
    with pytest.raises(asyncpg.CheckViolationError) as error:
        await conn.execute(LEGACY_INSERT, user_id, 1, "stale", 2)
    assert error.value.constraint_name == "gmail_request_monitor_grant_required"


@pytest.fixture(scope="module")
def dark_stage_schema():
    script = MIGRATIONS.parents[2] / "scripts/ops/dark_stage_schema.py"
    spec = importlib.util.spec_from_file_location("dark_stage_schema", script)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _test_pool(url):
    return asyncpg.create_pool(
        host=url.host or url.query.get("host"),
        port=int(url.port or url.query["port"]),
        user=url.username,
        password=url.password,
        database=url.database,
        min_size=1,
        max_size=3,
    )


@pytest.mark.asyncio
async def test_dark_preparation_requires_applied_source_and_actual_erasure_repair(
    connector_postgres_url, dark_stage_schema
):
    target = "a" * 40
    db = MIGRATIONS.parent
    verify = dark_stage_schema.verify_preparation
    async with _test_pool(connector_postgres_url) as pool, pool.acquire() as conn:
        transaction = conn.transaction()
        await transaction.start()
        try:
            await conn.execute((db / "foundations/schema_migrations_v2.sql").read_text())
            await conn.execute("""
                CREATE TABLE actor_profiles(user_id text PRIMARY KEY);
                CREATE TABLE one_referral_attributions(id uuid PRIMARY KEY);
                CREATE FUNCTION install_account_deletion_write_guards() RETURNS void
                    LANGUAGE sql AS 'SELECT NULL::void';
            """)
            await conn.execute(next(MIGRATIONS.glob("500_*.sql")).read_text())
            for name in dark_stage_schema.TAIL:
                if name != dark_stage_schema.STRICT:
                    await conn.execute(
                        """
                        INSERT INTO schema_migrations
                        (migration_id, filename, checksum_sha256, status, applied_at, deploy_sha)
                        VALUES ($1, $2, $3, 'applied', now(), $4)
                    """,
                        name[:3],
                        name,
                        hashlib.sha256((MIGRATIONS / name).read_bytes()).hexdigest(),
                        target,
                    )
            with pytest.raises(ValueError, match="501 erasure"):
                await verify(conn, db, target)
            await conn.execute(next(MIGRATIONS.glob("501_*.sql")).read_text())
            await verify(conn, db, target)
            with pytest.raises(ValueError, match="ledger"):
                await verify(conn, db, "b" * 40)
            # 26.12.9 prepared 495-503 while dark. Its record stands for those rows only.
            prior = dark_stage_schema.PRIOR_DARK_SHA
            assert prior == "b137804cbe0e682d97392237aa84706e16042e1c"
            earlier = "UPDATE schema_migrations SET deploy_sha='{}' WHERE migration_id<'504'"
            lineage = conn.transaction()
            await lineage.start()
            await conn.execute(earlier.format(prior))
            await verify(conn, db, target)
            # 26.12.10 prepared 504. Its record stands for that row only.
            push = dark_stage_schema.PRIOR_PUSH_SHA
            assert push == "41dc3d8a223ae3f1caf65098923f5c39922f91ff"
            carried = conn.transaction()
            await carried.start()
            await conn.execute(
                "UPDATE schema_migrations SET deploy_sha=$1 WHERE migration_id='504'", push
            )
            await verify(conn, db, target)
            # 505 through 509 must still be attested to this exact application.
            with pytest.raises(ValueError, match="ledger"):
                await verify(conn, db, "b" * 40)
            await conn.execute(earlier.format(push))
            with pytest.raises(ValueError, match="ledger"):
                await verify(conn, db, target)
            await carried.rollback()
            # 26.12.13 prepared 505-508 together. Its record stands only for the whole group.
            grown = dark_stage_schema.PRIOR_EXPANSION_SHA
            assert grown == "e653a9cca60be7d814222fd38fcfea2d74ca1b17"
            for ids, accepted in (
                (["505", "506", "507", "508"], True),
                (["505", "506", "507"], False),
                (["504", "505", "506", "507", "508"], False),
                (["503", "505", "506", "507", "508"], False),
            ):
                savepoint = conn.transaction()
                await savepoint.start()
                await conn.execute(
                    "UPDATE schema_migrations SET deploy_sha=$1 WHERE migration_id = ANY($2::text[])",
                    grown,
                    ids,
                )
                if accepted:
                    await verify(conn, db, target)
                else:
                    with pytest.raises(ValueError, match="ledger"):
                        await verify(conn, db, target)
                await savepoint.rollback()
            for change in (
                "UPDATE schema_migrations SET deploy_sha='{prior}' WHERE migration_id='505'",
                "UPDATE schema_migrations SET deploy_sha=NULL WHERE migration_id='506'",
                "UPDATE schema_migrations SET checksum_sha256=repeat('0',64) WHERE migration_id='507'",
                "DELETE FROM schema_migrations WHERE migration_id='507'",
                "UPDATE schema_migrations SET deploy_sha='{prior}' WHERE migration_id='508'",
                "UPDATE schema_migrations SET deploy_sha=NULL WHERE migration_id='508'",
                "UPDATE schema_migrations SET checksum_sha256=repeat('0',64) WHERE migration_id='508'",
                "DELETE FROM schema_migrations WHERE migration_id='508'",
                "UPDATE schema_migrations SET deploy_sha='{prior}' WHERE migration_id='509'",
                "UPDATE schema_migrations SET deploy_sha=NULL WHERE migration_id='509'",
                "DELETE FROM schema_migrations WHERE migration_id='509'",
                "UPDATE schema_migrations SET deploy_sha='{prior}' WHERE migration_id='504'",
                "UPDATE schema_migrations SET deploy_sha=repeat('c',40) WHERE migration_id='504'",
                "UPDATE schema_migrations SET deploy_sha=NULL WHERE migration_id='504'",
                "DELETE FROM schema_migrations WHERE migration_id='504'",
                "UPDATE schema_migrations SET checksum_sha256=repeat('0',64) WHERE migration_id='503'",
                "UPDATE schema_migrations SET checksum_sha256=repeat('0',64) WHERE migration_id='504'",
                "UPDATE schema_migrations SET deploy_sha=repeat('c',40) WHERE migration_id='503'",
                "UPDATE schema_migrations SET deploy_sha=NULL WHERE migration_id='503'",
                "UPDATE schema_migrations SET deploy_sha='{target}' WHERE migration_id='503'",
                "UPDATE schema_migrations SET status='failed' WHERE migration_id='503'",
            ):
                savepoint = conn.transaction()
                await savepoint.start()
                await conn.execute(change.format(prior=prior, target=target))
                with pytest.raises(ValueError, match="ledger"):
                    await verify(conn, db, target)
                await savepoint.rollback()
            await conn.execute(earlier.format("c" * 40))
            with pytest.raises(ValueError, match="ledger"):
                await verify(conn, db, target)
            await lineage.rollback()
            for change in (
                "UPDATE schema_migrations SET status='failed' WHERE migration_id='501'",
                "DELETE FROM schema_migrations WHERE migration_id='501'",
                "UPDATE schema_migrations SET migration_id='497' WHERE migration_id='503'",
                "UPDATE schema_migrations SET checksum_sha256=repeat('0',64) WHERE migration_id='496'",
            ):
                savepoint = conn.transaction()
                await savepoint.start()
                await conn.execute(change)
                with pytest.raises(ValueError, match="ledger"):
                    await verify(conn, db, target)
                await savepoint.rollback()
        finally:
            await transaction.rollback()


@pytest.mark.asyncio
async def test_calendar_preflight_requires_global_link_uniqueness(
    connector_postgres_url, dark_stage_schema
):
    preflight = dark_stage_schema.preflight_496
    async with _test_pool(connector_postgres_url) as pool, pool.acquire() as conn:
        transaction = conn.transaction()
        await transaction.start()
        try:
            await conn.execute("""
                CREATE TABLE actor_profiles(user_id text PRIMARY KEY);
                INSERT INTO actor_profiles VALUES ('a'), ('b');
            """)
            await conn.execute(next(MIGRATIONS.glob("492_*.sql")).read_text())
            await conn.execute("""
                INSERT INTO calendar_booking_records(user_id, kind, record_id, sealed)
                VALUES ('a','link','shared','x'), ('b','schedule','shared','y');
            """)
            assert await preflight(conn, require_installed=False) is None
            with pytest.raises(ValueError):
                await preflight(conn, require_installed=True)

            # Expiration does not exempt a row from the actual 496 index.
            await conn.execute("""
                INSERT INTO calendar_booking_records(user_id, kind, record_id, sealed, retire_at)
                VALUES ('b','link','shared','z',now() - interval '1 day')
            """)
            with pytest.raises(ValueError):
                await preflight(conn, require_installed=False)
            await conn.execute("DELETE FROM calendar_booking_records WHERE retire_at IS NOT NULL")

            # IF NOT EXISTS would silently accept these unrelated or weaker indexes.
            for ddl in (
                "CREATE UNIQUE INDEX calendar_booking_link_code ON actor_profiles (user_id)",
                """CREATE UNIQUE INDEX calendar_booking_link_code
                   ON calendar_booking_records (record_id) WHERE kind = 'schedule'""",
                """CREATE UNIQUE INDEX calendar_booking_link_code
                   ON calendar_booking_records (user_id, record_id) WHERE kind = 'link'""",
                """CREATE INDEX calendar_booking_link_code
                   ON calendar_booking_records (record_id) WHERE kind = 'link'""",
            ):
                await conn.execute(ddl)
                with pytest.raises(ValueError):
                    await preflight(conn, require_installed=False)
                await conn.execute("DROP INDEX calendar_booking_link_code")

            await conn.execute(next(MIGRATIONS.glob("496_*.sql")).read_text())
            assert await preflight(conn, require_installed=True) is None
            assert await preflight(conn, require_installed=False) is None
        finally:
            await transaction.rollback()


@pytest.mark.asyncio
async def test_replacing_mailbox_invalidates_the_entire_monitor(
    connector_postgres_url, monkeypatch, dark_stage_schema
):
    async with _test_pool(connector_postgres_url) as pool:
        async with pool.acquire() as conn:
            await conn.execute("""
                CREATE TABLE vault_keys(user_id text PRIMARY KEY);
                INSERT INTO vault_keys VALUES ('owner'), ('legacy'), ('uncertain');
                CREATE TABLE kai_gmail_connections(
                    user_id text PRIMARY KEY, google_sub text, status text DEFAULT 'connected',
                    revoked bool DEFAULT false, connected_at timestamptz DEFAULT now(),
                    token_updated_at timestamptz DEFAULT now(),
                    scope_csv text DEFAULT 'https://www.googleapis.com/auth/gmail.readonly'
                );
                CREATE TABLE google_calendar_additional_accounts(
                    provider_subject text, status text, revoked_at timestamptz);
            """)
            for number in (192, 193, 194, 195, 220, 237, 238, 442):
                sql = next(MIGRATIONS.glob(f"{number}_*.sql")).read_text()
                await conn.execute(
                    sql.replace("SELECT install_account_deletion_write_guards();", "")
                )
            await conn.execute("""
                INSERT INTO kai_gmail_connections(user_id, google_sub)
                VALUES ('owner','A'), ('legacy','X'), ('uncertain','Y');
                INSERT INTO gmail_personal_information_request_preferences
                  (user_id,monitoring_enabled,monitoring_enabled_at,monitoring_generation)
                VALUES ('uncertain',true,now() - interval '1 hour',1);
            """)
            await conn.execute("""
                INSERT INTO gmail_personal_information_requests
                  (workflow_id,user_id,status,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
                SELECT gen_random_uuid(),'uncertain',state,state,'thread',repeat('c',64),0.95
                FROM unnest(ARRAY['detected','sent','ignored']) state;
            """)
            activity_query = """
                SELECT workflow_id,status,updated_at FROM gmail_personal_information_requests
                WHERE user_id='uncertain' AND status IN ('sent','ignored') ORDER BY status
            """
            terminal = await conn.fetch(activity_query)
            await _exercise_dark_expansion(pool, conn)
            async with conn.transaction():
                await dark_stage_schema.verify_expansion(conn)
            await _assert_unbound_opt_in_reads_and_authorizes_nothing(conn, monkeypatch)
            migration = next(MIGRATIONS.glob("497_*.sql")).read_text()
            await conn.execute(migration)
            async with conn.transaction():
                with pytest.raises(ValueError):
                    await dark_stage_schema.verify_expansion(conn)
            await _assert_strict_writer_boundary(conn, "owner")
            monkeypatch.setattr(monitor, "get_pool", AsyncMock(return_value=pool))
            gmail = AsyncMock()
            gmail.verify_personal_monitor_subject.return_value = "A"
            gmail.capture_personal_inbox_monitor_history_id.return_value = "history-A"
            service = monitor.PersonalGmailInformationRequestService(gmail_service=gmail)
            assert (await service.get_preference(user_id="legacy"))["monitoring_enabled"]
            assert not (await service.get_preference(user_id="uncertain"))["monitoring_enabled"]

            async def needs_restart(user_id):
                return (await service.get_preference(user_id=user_id))["needs_restart"]

            assert await needs_restart("uncertain")
            assert not await needs_restart("legacy")  # Kept, so nothing to explain.
            assert not await needs_restart("owner")  # Never turned on.
            assert len(terminal) == 2 and await conn.fetch(activity_query) == terminal
            assert (
                await conn.fetchval("""
                SELECT status FROM gmail_personal_information_requests
                WHERE user_id='uncertain' AND gmail_message_id='detected' AND monitor_retired
            """)
                == "blocked"
            )
            for view in ("active", "activity"):
                assert (await service.list_workflows(user_id="uncertain", view=view))[
                    "total_count"
                ] == 0
            epoch = (
                "SELECT followup_read_generation FROM kai_gmail_connections WHERE user_id='owner'"
            )
            grant = str(await conn.fetchval(epoch))
            await service.set_preference(
                user_id="owner", enabled=True, mailbox_grant_revision=grant
            )
            before = await service._monitor_state(user_id="owner")
            assert before["monitor_history_id"] == "history-A"
            await conn.execute("""
                INSERT INTO gmail_personal_information_request_scan_states
                  (user_id,gmail_message_id,source_hmac) VALUES ('owner','msg', repeat('a',64));
                INSERT INTO gmail_personal_information_requests
                  (workflow_id,user_id,status,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
                VALUES (gen_random_uuid(),'owner','detected','msg','thread',repeat('b',64),0.95);
                UPDATE kai_gmail_connections SET token_updated_at=now() WHERE user_id='owner';
            """)
            await conn.execute(migration)
            assert await service._monitor_state(user_id="owner") == before
            listed = await service.list_workflows(user_id="owner")
            assert listed["total_count"] == 1
            old_id = listed["workflows"][0]["workflow_id"]
            await conn.execute("""
                UPDATE kai_gmail_connections SET status='disconnected', revoked=true WHERE user_id='owner';
                UPDATE kai_gmail_connections SET status='connected', revoked=false,google_sub='B' WHERE user_id='owner';
            """)
            assert not (await service.get_preference(user_id="owner"))["monitoring_enabled"]
            assert await needs_restart("owner")
            assert (await service.list_workflows(user_id="owner"))["total_count"] == 0
            assert not await conn.fetchval(
                "SELECT count(*) FROM gmail_personal_information_request_scan_states"
            )
            assert not await conn.fetchval(
                "SELECT monitor_history_id FROM gmail_personal_information_request_preferences WHERE user_id='owner'"
            )
            assert not any(
                r["user_id"] == "owner" for r in await service._claim_enabled_users(max_users=10)
            )
            with pytest.raises(monitor.PersonalGmailInformationRequestError):
                await service.set_preference(
                    user_id="owner", enabled=True, mailbox_grant_revision=grant
                )
            gmail.verify_personal_monitor_subject.return_value = "B"
            gmail.capture_personal_inbox_monitor_history_id.return_value = "history-B"
            await service.set_preference(
                user_id="owner",
                enabled=True,
                mailbox_grant_revision=str(await conn.fetchval(epoch)),
            )
            assert not await needs_restart("owner")
            assert not await service._record_scan_state(
                user_id="owner",
                gmail_message_id="msg",
                source_hmac="a" * 64,
                expected_generation=before["monitoring_generation"],
            )
            assert (await service._monitor_state(user_id="owner"))[
                "monitor_history_id"
            ] == "history-B"
            assert not await service.is_open_workflow(user_id="owner", workflow_id=old_id)
            assert (await service.list_workflows(user_id="owner", view="activity"))[
                "total_count"
            ] == 0
            monkeypatch.setattr(monitor.GmailReceiptsService, "_require_hub_content", AsyncMock())
            monkeypatch.setattr(
                service,
                "_classify",
                AsyncMock(
                    return_value=monitor._Classification(True, 0.95, ("Name",), ("identity",))
                ),
            )
            monkeypatch.setattr(service, "_candidate_scopes", AsyncMock(return_value=[]))
            monkeypatch.setattr(monitor, "_source_fingerprint", lambda _: "d" * 64)

            async def record():
                return await service._classify_and_record(
                    user_id="owner",
                    message={"id": "msg", "threadId": "thread-B"},
                    expected_generation=(await service._monitor_state(user_id="owner"))[
                        "monitoring_generation"
                    ],
                )

            new_id = await record()
            assert new_id and new_id != old_id and await record() is None
            assert await service.is_open_workflow(user_id="owner", workflow_id=new_id)
            await conn.execute(
                "UPDATE kai_gmail_connections SET followup_read_generation=$1 WHERE user_id='owner'",
                uuid.uuid4(),
            )
            assert not (await service.get_preference(user_id="owner"))["monitoring_enabled"]
            await conn.execute("DELETE FROM kai_gmail_connections WHERE user_id='legacy'")
            assert not (await service.get_preference(user_id="legacy"))["monitoring_enabled"]
            await service.set_preference(
                user_id="owner",
                enabled=True,
                mailbox_grant_revision=str(await conn.fetchval(epoch)),
            )
            assert await record()
            await conn.execute(next((MIGRATIONS / "rollback").glob("497_*.sql")).read_text())
            assert await conn.fetch(activity_query) == terminal
            assert not await conn.fetchval(
                "SELECT EXISTS(SELECT FROM gmail_personal_information_requests WHERE status='detected')"
            )
            assert not await conn.fetchval(
                "SELECT bool_or(monitoring_enabled) FROM gmail_personal_information_request_preferences"
            )
            await conn.execute(migration)
            # Canonical installs run 497 first. Expansion must preserve strict enforcement.
            await conn.execute(EXPAND)
            await conn.execute("INSERT INTO vault_keys VALUES ('late')")
            await _assert_strict_writer_boundary(conn, "late")
            assert await conn.fetch(activity_query) == terminal
            assert (await service.list_workflows(user_id="uncertain", view="activity"))[
                "total_count"
            ] == 0
            # Their own choice to turn it off is never described as ours, even if
            # the mailbox connection changes later.
            assert await needs_restart("uncertain")
            await service.set_preference(user_id="uncertain", enabled=False)
            assert not await needs_restart("uncertain")
            await conn.execute(
                "UPDATE kai_gmail_connections SET google_sub='Q' WHERE user_id='uncertain'"
            )
            assert not await needs_restart("uncertain")
