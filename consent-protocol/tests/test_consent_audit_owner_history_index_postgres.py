"""Exercise the concurrent audit index, catalog validation, and recovery on PostgreSQL."""

from pathlib import Path

import asyncpg
import pytest

from db.migration_authority import (
    MigrationMode,
    apply_manifest_entries,
    build_manifest_entries,
    manifest_checksum,
)
from tests.test_information_subscriptions_postgres import subscription_db as subscription_db

ROOT = Path(__file__).resolve().parents[1] / "db"
INDEX = "idx_consent_audit_owner_issued_id"
UP = ROOT / "migrations/509_consent_audit_owner_history_index.sql"
DOWN = ROOT / "migrations/rollback/509_consent_audit_owner_history_index.rollback.sql"


VALIDATE = ROOT / "migrations/510_validate_consent_audit_owner_history_index.sql"
UNDO_VALIDATION = (
    ROOT / "migrations/rollback/510_validate_consent_audit_owner_history_index.rollback.sql"
)


def _audit_ddl():
    legacy = (ROOT / "legacy/init_legacy_schema.sql").read_text()
    return legacy[
        legacy.index("CREATE TABLE IF NOT EXISTS consent_audit (") : legacy.index(
            "-- NOTIFY on consent_audit"
        )
    ]


def test_owner_history_seek_is_bounded_on_sparse_tied_ledger(subscription_db):
    with subscription_db.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(_audit_ddl())
        # Hundreds of other owners' events between each target owner's records.
        # All target events fall into only three timestamp buckets.
        conn.exec_driver_sql("""
            INSERT INTO consent_audit(token_id,user_id,agent_id,scope,action,issued_at)
            SELECT 'fixture', CASE WHEN mod(n,100)=0 THEN 'sparse' ELSE 'owner-'||mod(n,91) END,
                   'agent','scope','SUBSCRIPTION_FLOW',div(n,40000)
              FROM generate_series(1,110000) n
        """)
        conn.exec_driver_sql("ANALYZE public.consent_audit")
        for _ in range(2):
            conn.exec_driver_sql(UP.read_text())
        oid = conn.exec_driver_sql(
            "SELECT 'public.idx_consent_audit_owner_issued_id'::regclass::oid"
        ).scalar_one()
        assert conn.exec_driver_sql("""
            SELECT indisvalid AND indisready AND indislive
                AND pg_get_indexdef(indexrelid) =
                  'CREATE INDEX idx_consent_audit_owner_issued_id ON public.consent_audit USING btree (user_id, issued_at DESC, id DESC)'
              FROM pg_index WHERE indexrelid = 'public.idx_consent_audit_owner_issued_id'::regclass
        """).scalar_one()
        for clock, cursor in ((None, None), (1, 56100)):
            # Match the application's first-page and continuation predicates, projection
            # and lookahead. Sorts/ranking higher in the plan only receive this window.
            plan = conn.exec_driver_sql(
                """
                EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
                WITH candidates AS MATERIALIZED (
                    SELECT id, action, agent_id, scope, issued_at, metadata
                    FROM public.consent_audit WHERE user_id = 'sparse'
                      AND (issued_at,id) <= (coalesce(%s::bigint,9223372036854775807),
                                              coalesce(%s::bigint,9223372036854775807))
                      AND id IS DISTINCT FROM %s::bigint
                    ORDER BY issued_at DESC, id DESC LIMIT 257
                )
                SELECT * FROM candidates
            """,
                (clock, cursor, cursor),
            ).scalar_one()[0]["Plan"]
            (window,) = plan["Plans"]
            (seek,) = window["Plans"]
            assert window["Node Type"] == "Limit" and window["Actual Rows"] == 257
            assert seek["Index Name"] == INDEX and seek["Node Type"] == "Index Scan"
            assert seek["Actual Rows"] == 257 and seek["Actual Loops"] == 1
            assert seek.get("Rows Removed by Filter", 0) <= 1
            assert "user_id" in seek["Index Cond"]
            if cursor is not None:
                assert "issued_at" in seek["Index Cond"] and "id" in seek["Index Cond"]
        for _ in range(2):
            conn.exec_driver_sql(DOWN.read_text())
        assert (
            conn.exec_driver_sql(
                "SELECT to_regclass('public.idx_consent_audit_owner_issued_id')"
            ).scalar_one()
            is None
        )
        assert conn.exec_driver_sql("SELECT count(*) FROM consent_audit").scalar_one() == 110000
        conn.exec_driver_sql(UP.read_text())
        assert (
            conn.exec_driver_sql(
                "SELECT 'public.idx_consent_audit_owner_issued_id'::regclass::oid"
            ).scalar_one()
            != oid
        )


@pytest.mark.parametrize("bad_index", ["interrupted", "wrong-order"])
async def test_ledger_rejects_noop_build_until_index_is_repaired(subscription_db, bad_index):
    dsn = subscription_db.url.set(drivername="postgresql").render_as_string(hide_password=False)
    conn = await asyncpg.connect(dsn)
    try:
        await conn.execute(_audit_ddl())
        if bad_index == "interrupted":
            # A writer holds the concurrent build at its wait-for-writers phase,
            # after PostgreSQL commits the catalog stub. No catalog flags are edited.
            with subscription_db.begin() as writer:
                writer.exec_driver_sql("LOCK TABLE public.consent_audit IN ROW EXCLUSIVE MODE")
                await conn.execute("SET lock_timeout = '250ms'")
                with pytest.raises(asyncpg.LockNotAvailableError):
                    await conn.execute(UP.read_text())
                await conn.execute("RESET lock_timeout")
        else:
            await conn.execute(
                "CREATE INDEX idx_consent_audit_owner_issued_id "
                "ON public.consent_audit (user_id, issued_at DESC, id ASC)"
            )
        valid = await conn.fetchval(
            "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)", INDEX
        )
        assert valid is (bad_index == "wrong-order")
        entries = build_manifest_entries(ROOT / "migrations", (UP.name, VALIDATE.name))
        await conn.execute((ROOT / "foundations/schema_migrations_v2.sql").read_text())
        # This isolated database covers only the two pending migrations.
        await conn.execute(
            "INSERT INTO schema_migrations(migration_id,filename,checksum_sha256,status,baseline_through) "
            "VALUES('baseline:508','test-baseline',$1,'baseline',508)",
            manifest_checksum(()),
        )
        receipts = (
            "SELECT migration_id, status FROM schema_migrations WHERE migration_id IN ('509','510')"
        )
        for _ in range(2):
            with pytest.raises(asyncpg.RaiseError, match="invalid or incompatible"):
                await apply_manifest_entries(conn, entries, mode=MigrationMode.LEDGER)
            assert dict(await conn.fetch(receipts)) == {"509": "applied", "510": "failed"}
        await conn.execute(UNDO_VALIDATION.read_text())
        await conn.execute(DOWN.read_text())
        assert await conn.fetchval("SELECT to_regclass($1)", INDEX) is None
        await conn.execute(UP.read_text())
        assert await apply_manifest_entries(conn, entries, mode=MigrationMode.LEDGER) == (
            VALIDATE.name,
        )
        assert dict(await conn.fetch(receipts)) == {"509": "applied", "510": "applied"}
        assert await apply_manifest_entries(conn, entries, mode=MigrationMode.LEDGER) == ()
    finally:
        await conn.close()
