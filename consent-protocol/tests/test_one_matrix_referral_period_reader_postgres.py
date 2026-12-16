"""Pinned cross-repo SQL installs atomically under existing ownership only."""

import asyncio
import hashlib
import os
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from db.migration_authority import (
    MigrationMode,
    _replay_sql,
    apply_manifest_entries,
    build_manifest_entries,
)

MIGRATIONS = Path(__file__).resolve().parents[1] / "db/migrations"
NAME = "483_one_matrix_referral_period_reader.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
PAYLOAD = (
    SQL.encode("utf-8")
    .split(
        b"-- BEGIN EXACT MATRIX SOURCE (UTF-8 LF; hash covers only the bytes between markers)\n", 1
    )[1]
    .split(b"-- END EXACT MATRIX SOURCE\n", 1)[0]
)


def test_reviewed_matrix_source_is_byte_exact_and_uses_canonical_transaction_owner():
    assert len(PAYLOAD) == 15129
    assert hashlib.sha256(PAYLOAD).hexdigest() == (
        "b7fe862e87f8998b95259124e765ed5d53ce1bbddcfba79e03a74e4136dc30a9"
    )
    entry = build_manifest_entries(MIGRATIONS, (NAME,))[0]
    assert entry.transactional
    assert _replay_sql(entry) == SQL
    # The migration adds no top-level transaction that could escape ledger control.
    assert "\nBEGIN;" not in SQL and "\nCOMMIT;" not in SQL


@pytest.fixture
def matrix_db():
    url = os.getenv("REFERRAL_TEST_DATABASE_URL") or os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not url:
        pytest.skip("A disposable PostgreSQL URL is required")
    database = "matrix483_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.exec_driver_sql(f'CREATE DATABASE "{database}"')
    engine = create_engine(make_url(url).set(database=database))
    try:
        yield engine
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.exec_driver_sql(f'DROP DATABASE "{database}"')
        admin.dispose()


def _install(connection):
    _source_stubs(connection)
    connection.connection.cursor().execute(PAYLOAD.decode())


def _source_stubs(connection):
    connection.exec_driver_sql("""
      CREATE TABLE one_referral_leaderboard_snapshots(snapshot_id uuid,generated_at timestamptz,period_id text);
      CREATE TABLE one_referral_relationships(scoring_period_id text);
      CREATE TABLE one_referral_scoring_periods(period_id text);
      CREATE VIEW one_referral_active_period AS SELECT NULL::text period_id,NULL::timestamptz starts_at WHERE FALSE;
    """)
    for name in (
        "one_referral_leaderboard_snapshot_entries",
        "one_referral_display_handles",
        "one_referral_attributions",
        "account_generations",
        "account_deletion_tombstones",
        "actor_profiles",
        "vault_keys",
        "connections",
        "connection_requests",
        "trusted_connections",
        "actor_identity_cache",
        "marketplace_public_profiles",
        "ria_profiles",
    ):
        connection.exec_driver_sql(f"CREATE TABLE {name}(id integer)")


def _metadata(connection):
    return connection.execute(
        text("""
      SELECT oid,proowner,proacl::text,pg_get_functiondef(oid) FROM pg_proc
      WHERE pronamespace='metrics_dashboard'::regnamespace ORDER BY oid
    """)
    ).fetchall()


@pytest.mark.db
def test_replay_preserves_oids_owners_acls_and_definitions(matrix_db):
    with matrix_db.begin() as connection:
        _install(connection)
        connection.exec_driver_sql(
            "GRANT EXECUTE ON FUNCTION metrics_dashboard.referral_rankings(integer,uuid) TO pg_read_all_data"
        )
        before = _metadata(connection)
        entry = build_manifest_entries(MIGRATIONS, (NAME,))[0]
        connection.connection.cursor().execute(_replay_sql(entry))
        connection.connection.cursor().execute(_replay_sql(entry))
        assert _metadata(connection) == before


@pytest.mark.db
@pytest.mark.parametrize("successor", [None, "lf", "crlf"])
def test_canonical_asyncpg_replay_installs_one_atomic_batch_and_replays(matrix_db, successor):
    import asyncpg

    async def replay():
        url = matrix_db.url
        connection = await asyncpg.connect(
            user=url.username,
            password=url.password,
            host=url.host,
            port=url.port,
            database=url.database,
        )
        try:
            with matrix_db.begin() as setup:
                _source_stubs(setup)
            source = _matrix_successor() if successor else PAYLOAD.decode()
            if successor == "crlf":
                source = source.replace("\n", "\r\n")
            await connection.execute(source)
            with matrix_db.connect() as check:
                installed = _metadata(check)
            entries = build_manifest_entries(MIGRATIONS, (NAME,))
            for _ in range(2):
                assert await apply_manifest_entries(
                    connection,
                    entries,
                    mode=MigrationMode.REPLAY,
                ) == (NAME,)
            assert (
                await connection.fetchval("SELECT COUNT(*) FROM one_referral_scoring_periods") == 0
            )
            with matrix_db.connect() as check:
                assert _metadata(check) == installed
            if successor:
                return
            # An error after the payload still rolls the entire simple-query
            # batch back. No outer BEGIN/COMMIT can escape canonical ownership.
            before = await connection.fetchval(
                "SELECT pg_get_functiondef('metrics_dashboard.referral_identities(text[])'::regprocedure)"
            )
            with pytest.raises(Exception, match="negative control"):
                await connection.execute(
                    SQL
                    + "\nALTER FUNCTION metrics_dashboard.referral_identities(text[]) IMMUTABLE; DO $$ BEGIN RAISE EXCEPTION 'negative control'; END $$;"
                )
            assert (
                await connection.fetchval(
                    "SELECT pg_get_functiondef('metrics_dashboard.referral_identities(text[])'::regprocedure)"
                )
                == before
            )
        finally:
            await connection.close()

    asyncio.run(replay())


@pytest.mark.db
@pytest.mark.parametrize("damage", ["missing", "unapproved", "public_execute"])
def test_preflight_refuses_partial_unknown_or_exposed_projection_without_changes(matrix_db, damage):
    with matrix_db.begin() as connection:
        _install(connection)
        if damage == "missing":
            connection.exec_driver_sql(
                "DROP FUNCTION metrics_dashboard.referral_identities(text[])"
            )
        elif damage == "unapproved":
            connection.exec_driver_sql(
                "CREATE OR REPLACE FUNCTION metrics_dashboard.referral_identities(requested_owners text[]) RETURNS TABLE(owner_user_id text,identity_uid text) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ BEGIN RETURN; END $$"
            )
        else:
            connection.exec_driver_sql(
                "GRANT EXECUTE ON FUNCTION metrics_dashboard.referral_rankings(integer,uuid) TO PUBLIC"
            )
        before = _metadata(connection)
    with pytest.raises(Exception, match="483 .*approved"):
        with matrix_db.begin() as connection:
            connection.connection.cursor().execute(SQL)
    with matrix_db.connect() as connection:
        assert _metadata(connection) == before


@pytest.mark.db
def test_schema_create_does_not_substitute_for_function_ownership(matrix_db):
    with matrix_db.begin() as connection:
        _install(connection)
        connection.exec_driver_sql(
            "GRANT USAGE,CREATE ON SCHEMA metrics_dashboard TO pg_read_all_data"
        )
        before = _metadata(connection)
    with pytest.raises(Exception, match="immediately inherited ownership"):
        with matrix_db.begin() as connection:
            connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_data")
            connection.connection.cursor().execute(SQL)
    with matrix_db.connect() as connection:
        assert _metadata(connection) == before


@pytest.mark.db
def test_existing_owner_still_needs_schema_create(matrix_db):
    with matrix_db.begin() as connection:
        connection.exec_driver_sql("CREATE SCHEMA metrics_dashboard")
        connection.exec_driver_sql(
            f'GRANT CREATE ON DATABASE "{matrix_db.url.database}" TO pg_read_all_data'
        )
        connection.exec_driver_sql("GRANT USAGE,CREATE ON SCHEMA public TO pg_read_all_data")
        connection.exec_driver_sql(
            "GRANT USAGE,CREATE ON SCHEMA metrics_dashboard TO pg_read_all_data"
        )
        connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_data")
        _install(connection)
    with matrix_db.begin() as connection:
        connection.exec_driver_sql(
            "REVOKE CREATE ON SCHEMA metrics_dashboard FROM pg_read_all_data"
        )
    with pytest.raises(Exception, match="schema/database CREATE"):
        with matrix_db.begin() as connection:
            connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_data")
            connection.connection.cursor().execute(SQL)


@pytest.mark.db
@pytest.mark.parametrize("role,allowed", [("pg_monitor", True), ("session_user", False)])
def test_only_established_immediately_inherited_owner_can_replace(matrix_db, role, allowed):
    # Built-in pg_monitor inherits pg_read_all_settings. No test or migration
    # creates a role, changes membership or borrows an alternate live identity.
    with matrix_db.begin() as connection:
        connection.exec_driver_sql("CREATE SCHEMA metrics_dashboard")
        connection.exec_driver_sql(
            f'GRANT CREATE ON DATABASE "{matrix_db.url.database}" TO pg_read_all_settings,pg_monitor'
        )
        connection.exec_driver_sql("GRANT USAGE,CREATE ON SCHEMA public TO pg_read_all_settings")
        connection.exec_driver_sql(
            "GRANT USAGE,CREATE ON SCHEMA metrics_dashboard TO pg_read_all_settings,pg_monitor"
        )
        connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_settings")
        _install(connection)
    with matrix_db.connect() as connection:
        before = _metadata(connection)
    if allowed:
        with matrix_db.begin() as connection:
            connection.exec_driver_sql(f"SET LOCAL ROLE {role}")
            connection.connection.cursor().execute(SQL)
    else:
        with pytest.raises(Exception, match="immediately inherited ownership"):
            with matrix_db.begin() as connection:
                # The cluster's administrator need not be named postgres.
                # Its broad power still does not establish inherited ownership.
                connection.exec_driver_sql("SET LOCAL ROLE NONE")
                connection.connection.cursor().execute(SQL)
    with matrix_db.connect() as connection:
        assert _metadata(connection) == before


@pytest.mark.db
@pytest.mark.parametrize(
    "denied,filtered",
    [
        ("one_referral_active_period", False),
        ("one_referral_scoring_periods", False),
        ("one_referral_attributions", False),
        ("actor_profiles", False),
        ("actor_profiles", True),
    ],
)
def test_preserved_owner_denied_source_fails_before_replacement(matrix_db, denied, filtered):
    with matrix_db.begin() as connection:
        _source_stubs(connection)
        connection.exec_driver_sql("CREATE SCHEMA metrics_dashboard")
        connection.exec_driver_sql(
            f'GRANT CREATE ON DATABASE "{matrix_db.url.database}" TO pg_read_all_settings'
        )
        connection.exec_driver_sql(
            "GRANT USAGE,CREATE ON SCHEMA metrics_dashboard TO pg_read_all_settings"
        )
        connection.exec_driver_sql(
            "GRANT SELECT ON ALL TABLES IN SCHEMA public TO pg_read_all_settings"
        )
        if filtered:
            connection.exec_driver_sql(f"ALTER TABLE {denied} ENABLE ROW LEVEL SECURITY")
        else:
            connection.exec_driver_sql(f"REVOKE SELECT ON {denied} FROM pg_read_all_settings")
        connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_settings")
        connection.connection.cursor().execute(PAYLOAD.decode())
    with matrix_db.connect() as connection:
        before = _metadata(connection)
        source_acl = connection.execute(
            text("SELECT relacl::text FROM pg_class WHERE oid=CAST(:source AS regclass)"),
            {"source": denied},
        ).scalar()
    with pytest.raises(
        Exception, match="filtered source reads" if filtered else "lacks required source SELECT"
    ):
        with matrix_db.begin() as connection:
            connection.exec_driver_sql("SET LOCAL ROLE pg_read_all_settings")
            connection.connection.cursor().execute(SQL)
    with matrix_db.connect() as connection:
        assert _metadata(connection) == before
        assert (
            connection.execute(
                text("SELECT relacl::text FROM pg_class WHERE oid=CAST(:source AS regclass)"),
                {"source": denied},
            ).scalar()
            == source_acl
        )


@pytest.mark.db
def test_rollback_refuses_to_discard_existing_projection(matrix_db):
    with matrix_db.begin() as connection:
        _install(connection)
        before = _metadata(connection)
    down = (MIGRATIONS / "rollback" / NAME.replace(".sql", ".rollback.sql")).read_text()
    with pytest.raises(Exception, match="rollback refused"):
        with matrix_db.begin() as connection:
            connection.connection.cursor().execute(down)
    with matrix_db.connect() as connection:
        assert _metadata(connection) == before


def _matrix_successor():
    # Only the viewer changed in Matrix b69d7e2f. Reassemble the exact release.
    marker = b"CREATE OR REPLACE FUNCTION metrics_dashboard.referral_rankings_for_viewer("
    viewer = (Path(__file__).parent / "fixtures/matrix_483_viewer.sql").read_bytes()
    source = PAYLOAD.split(marker, 1)[0] + viewer
    assert hashlib.sha256(source).hexdigest() == (
        "94439b46c0d7d8d0133c5d44c4aa19df527022b4ba3414cc4f2d8624448c5b1e"
    )
    return source.decode()


def test_483_execution_rejects_changed_history_and_ledger_checksum():
    from dataclasses import replace

    from db.migration_authority import MigrationAuthorityError
    from db.private_agent_adoption import execution_sql

    entry = build_manifest_entries(MIGRATIONS, (NAME,))[0]
    for invalid in (replace(entry, sql=SQL + " "), replace(entry, checksum_sha256="0" * 64)):
        with pytest.raises(MigrationAuthorityError, match="Matrix reader adoption source"):
            execution_sql(invalid)


@pytest.mark.db
@pytest.mark.parametrize(
    "damage", [None, "public", "settings", "partial", "body", "missing", "mixed"]
)
def test_matrix_successor_survives_or_fails_closed(matrix_db, damage):
    from db.private_agent_adoption import execution_sql

    with matrix_db.begin() as connection:
        _source_stubs(connection)
        source = _matrix_successor()
        if damage == "mixed":
            marker = "CREATE OR REPLACE FUNCTION metrics_dashboard.referral_rankings_for_viewer("
            prefix, viewer = source.split(marker)
            source = prefix + marker + viewer.replace("\n", "\r\n")
        if damage == "body":
            source = source.replace("verification-required", "unrecognized")
        connection.connection.cursor().execute(source)
        if damage == "public":
            connection.exec_driver_sql(
                "GRANT EXECUTE ON FUNCTION metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text) TO PUBLIC"
            )
        elif damage == "settings":
            connection.exec_driver_sql(
                "ALTER FUNCTION metrics_dashboard.referral_rankings(integer,uuid) SECURITY INVOKER"
            )
        elif damage == "partial":
            connection.exec_driver_sql(
                "ALTER FUNCTION metrics_dashboard.referral_identities(text[]) COST 101"
            )
        elif damage == "missing":
            connection.exec_driver_sql(
                "DROP FUNCTION metrics_dashboard.referral_identities(text[])"
            )
        before = _metadata(connection)
    entry = build_manifest_entries(MIGRATIONS, (NAME,))[0]
    for replay in (None, _replay_sql):
        sql = execution_sql(entry, replay=replay)
        if damage:
            with pytest.raises(Exception, match="483 .*approved"):
                with matrix_db.begin() as connection:
                    connection.connection.cursor().execute(sql)
        else:
            with matrix_db.begin() as connection:
                connection.connection.cursor().execute(sql)
        with matrix_db.connect() as connection:
            assert _metadata(connection) == before
