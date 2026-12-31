"""Information Subscription storage, on real PostgreSQL.

Migration 507 runs twice on the same database, as every replay deploy does,
and leaves the same table. The CHECKs refuse what the domain model refuses.
Account deletion's own statement removes the rows on both sides, as owner and
as subscriber, and leaves every other account's rows alone. A deleted account
cannot come back as either side of a new subscription.
"""

import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, IntegrityError

from hushh_mcp.services.account_service import AccountService

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "db" / "migrations" / "507_information_subscriptions.sql"
TOMBSTONES = ROOT / "db" / "migrations" / "201_account_deletion_tombstones.sql"
ROLLBACK = ROOT / "db" / "migrations" / "rollback" / "507_information_subscriptions.rollback.sql"

DELETED = "subscription-pg-deleted"
OTHER_OWNER = "subscription-pg-other-owner"
OTHER_SUBSCRIBER = "subscription-pg-other-subscriber"
NOW = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def subscription_db():
    source = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not source:
        pytest.skip("Isolated PostgreSQL server required")
    url = make_url(source).set(drivername="postgresql+psycopg2")
    assert url.host in {"127.0.0.1", "localhost"}
    assert url.username == url.database == "command_test"
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    name = "information_subscriptions_test_" + uuid.uuid4().hex
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    engine = create_engine(url.set(database=name))
    try:
        yield engine
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        admin.dispose()


def _apply(engine, path: Path) -> None:
    # Run the file as psql would: no parameters, so a literal % stays literal.
    raw = engine.raw_connection()
    try:
        with raw.cursor() as cursor:
            cursor.execute(path.read_text(encoding="utf-8"))
        raw.commit()
    finally:
        raw.close()


def _audit_ddl() -> str:
    legacy = (ROOT / "db/legacy/init_legacy_schema.sql").read_text()
    return legacy[
        legacy.index("CREATE TABLE IF NOT EXISTS consent_audit (") : legacy.index(
            "-- NOTIFY on consent_audit"
        )
    ]


def _shape(engine) -> tuple:
    with engine.connect() as connection:
        columns = connection.execute(
            text(
                "SELECT column_name, data_type, is_nullable, column_default "
                "FROM information_schema.columns "
                "WHERE table_name = 'information_subscriptions' ORDER BY ordinal_position"
            )
        ).all()
        checks = connection.execute(
            text(
                "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint "
                "WHERE conrelid = 'public.information_subscriptions'::regclass ORDER BY conname"
            )
        ).all()
        indexes = connection.execute(
            text(
                "SELECT indexname, indexdef FROM pg_indexes "
                "WHERE tablename = 'information_subscriptions' ORDER BY indexname"
            )
        ).all()
    return tuple(columns), tuple(checks), tuple(indexes)


def _insert(connection, owner: str, subscriber: str, **overrides) -> None:
    row = {
        "owner": owner,
        "subscriber": subscriber,
        "piece": "pkm:financial/holdings",
        "scope": "attr.financial.*",
        "cadence": "monthly",
        "starts": NOW,
        "ends": NOW + timedelta(days=30),
        "price": 499,
        "currency": "USD",
        "request": "req_" + uuid.uuid4().hex,
        "token": "token_" + uuid.uuid4().hex,
        **overrides,
    }
    connection.execute(
        text(
            """
            INSERT INTO public.information_subscriptions (
              owner_user_id, subscriber_id, piece_ref, scope, cadence,
              term_starts_at, term_ends_at, price_amount_cents, price_currency,
              consent_request_id, consent_token
            ) VALUES (
              :owner, :subscriber, :piece, :scope, :cadence,
              :starts, :ends, :price, :currency, :request, :token
            )
            """
        ),
        row,
    )


def test_migration_replays_to_the_same_table(subscription_db):
    _apply(subscription_db, MIGRATION)
    first = _shape(subscription_db)
    _apply(subscription_db, MIGRATION)

    assert _shape(subscription_db) == first
    columns, checks, _indexes = first
    assert len(columns) == 17
    assert "information_subscriptions_price_range" in {name for name, _ in checks}


@pytest.mark.parametrize(
    "overrides",
    [
        {"price": 100_000_001},
        {"price": -1},
        {"cadence": "yearly"},
        {"currency": "usd"},
        {"ends": NOW},
    ],
)
def test_checks_refuse_what_the_domain_refuses(subscription_db, overrides):
    _apply(subscription_db, MIGRATION)
    with pytest.raises(IntegrityError), subscription_db.begin() as connection:
        _insert(connection, OTHER_OWNER, OTHER_SUBSCRIBER, **overrides)


def test_self_subscription_is_refused_by_the_table(subscription_db):
    _apply(subscription_db, MIGRATION)
    with pytest.raises(IntegrityError), subscription_db.begin() as connection:
        _insert(connection, OTHER_OWNER, OTHER_OWNER)


def test_account_deletion_removes_both_sides_and_nothing_else(subscription_db):
    _apply(subscription_db, MIGRATION)
    with subscription_db.begin() as connection:
        _insert(connection, DELETED, OTHER_SUBSCRIBER)  # granted as owner
        _insert(connection, OTHER_OWNER, DELETED)  # held as subscriber
        _insert(connection, OTHER_OWNER, OTHER_SUBSCRIBER)  # someone else's

    statement = AccountService()._delete_by_user_queries["information_subscriptions"]
    with subscription_db.begin() as connection:
        connection.execute(statement, {"user_id": DELETED})

    with subscription_db.connect() as connection:
        left = connection.execute(
            text("SELECT owner_user_id, subscriber_id FROM public.information_subscriptions")
        ).all()
    assert left == [(OTHER_OWNER, OTHER_SUBSCRIBER)]


@pytest.mark.parametrize("side", ["owner", "subscriber"])
def test_a_deleted_account_cannot_start_a_new_subscription_on_either_side(subscription_db, side):
    with subscription_db.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE actor_profiles (user_id TEXT PRIMARY KEY);"
            "CREATE TABLE vault_keys (user_id TEXT PRIMARY KEY);"
            "CREATE TABLE consent_audit_receipts (id BIGSERIAL PRIMARY KEY, subject_id TEXT);"
        )
    _apply(subscription_db, TOMBSTONES)
    _apply(subscription_db, MIGRATION)
    _apply(subscription_db, MIGRATION)
    with subscription_db.begin() as connection:
        connection.execute(text("INSERT INTO actor_profiles VALUES (:u)"), {"u": DELETED})
        connection.execute(text("DELETE FROM actor_profiles WHERE user_id = :u"), {"u": DELETED})

    owner, subscriber = (DELETED, OTHER_SUBSCRIBER) if side == "owner" else (OTHER_OWNER, DELETED)
    with pytest.raises(DBAPIError, match="deleted"), subscription_db.begin() as connection:
        _insert(connection, owner, subscriber)

    column = "owner_user_id" if side == "owner" else "subscriber_id"
    with subscription_db.begin() as connection:
        _insert(connection, OTHER_OWNER, OTHER_SUBSCRIBER)
    with pytest.raises(DBAPIError, match="deleted"), subscription_db.begin() as connection:
        connection.execute(
            text(f"UPDATE public.information_subscriptions SET {column} = :u"),
            {"u": DELETED},
        )


def test_rollback_drops_the_table_and_the_migration_applies_again(subscription_db):
    _apply(subscription_db, MIGRATION)
    _apply(subscription_db, ROLLBACK)
    with subscription_db.connect() as connection:
        gone = connection.execute(
            text("SELECT to_regclass('public.information_subscriptions')")
        ).scalar()
    assert gone is None
    _apply(subscription_db, MIGRATION)
    assert len(_shape(subscription_db)[0]) == 17


@pytest.mark.asyncio
async def test_shopping_transparency_pages_bound_owner_scope_and_event_history(
    subscription_db, monkeypatch
):
    """Filtering, cursor boundaries and preview limits are applied by the production queries."""
    import json

    import asyncpg

    from hushh_mcp.consent.subscriptions import SubscriptionError
    from hushh_mcp.services import information_subscription_service as subscriptions
    from hushh_mcp.services.information_subscription_service import (
        InformationSubscriptionService,
        PostgresSubscriptionStore,
    )

    # Use the release's existing ledger table/indexes and 507 subscription schema.
    # 508 adds an account-erasure hook, without changing either read projection.
    _apply(subscription_db, MIGRATION)
    with subscription_db.begin() as conn:
        conn.exec_driver_sql(_audit_ddl())
        for number in range(3):
            _insert(
                conn, "shopper", f"merchant-{number}", scope="attr.shopping.preferences.product"
            )
        _insert(conn, "shopper", "other-scope")
        _insert(conn, "other-shopper", "merchant", scope="attr.shopping.preferences.product")
        ids = (
            conn.exec_driver_sql(
                "SELECT subscription_id FROM information_subscriptions WHERE owner_user_id='shopper' "
                "AND scope = 'attr.shopping.preferences.product' ORDER BY created_at DESC, subscription_id DESC"
            )
            .scalars()
            .all()
        )
        for user, count in [("shopper", 7), ("other-shopper", 2)]:
            for i in range(count):
                conn.execute(
                    text(
                        "INSERT INTO consent_audit(token_id,user_id,action,agent_id,scope,issued_at,metadata) "
                        "VALUES ('receipt',:user,'SUBSCRIPTION_FLOW','merchant','attr.shopping.preferences.product',"
                        ":clock,CAST(:metadata AS jsonb))"
                    ),
                    {
                        "user": user,
                        "clock": 2_000_000 + i,
                        "metadata": json.dumps(
                            {
                                "subscription_id": str(ids[0]),
                                "consent_request_id": "consent",
                                "piece_ref": "pkm:shopping/preferences.product",
                            }
                        ),
                    },
                )
    dsn = subscription_db.url.set(drivername="postgresql").render_as_string(hide_password=False)
    pool = await asyncpg.create_pool(dsn, min_size=1, max_size=1)

    class IsolatedStore(PostgresSubscriptionStore):
        async def _pool(self):
            return pool

    service = InformationSubscriptionService(store=IsolatedStore())
    try:
        # A 508 installation and an incorrectly shaped index must never trigger
        # a lifetime ledger scan. The same app starts serving after the index is ready.
        for index_sql in (
            None,
            "CREATE INDEX idx_consent_audit_owner_issued_id ON consent_audit(user_id)",
        ):
            if index_sql:
                await pool.execute(index_sql)
            with pytest.raises(SubscriptionError) as unavailable:
                await service.shopping_report_page("shopper", None, 2)
            assert unavailable.value.code == "SHOPPING_HISTORY_UNAVAILABLE"
            assert unavailable.value.status_code == 503
        await pool.execute("DROP INDEX idx_consent_audit_owner_issued_id")
        await pool.execute(
            "CREATE INDEX idx_consent_audit_owner_issued_id "
            "ON consent_audit(user_id, issued_at DESC, id DESC)"
        )
        initial = await pool.fetchval("SHOW statement_timeout")
        monkeypatch.setattr(subscriptions, "_SHOPPING_READ_TIMEOUT_MS", 100)
        # A real table lock cancels the page query. Both tables exercise their distinct read.
        for table in ("information_subscriptions", "consent_audit"):
            with subscription_db.begin() as blocker:
                blocker.exec_driver_sql(f"LOCK TABLE public.{table} IN ACCESS EXCLUSIVE MODE")
                with pytest.raises(SubscriptionError) as failure:
                    await service.shopping_report_page("shopper", None, 2)
                assert (
                    failure.value.code == "SHOPPING_HISTORY_BUSY"
                    and failure.value.status_code == 503
                )
                with pytest.raises(SubscriptionError) as history_failure:
                    await service.shopping_flow_page("shopper", ids[0], None, 2)
                assert history_failure.value.code == "SHOPPING_HISTORY_BUSY"
            # A one-slot pool guarantees this checks the same physical connection.
            assert await pool.fetchval("SHOW statement_timeout") == initial
        monkeypatch.undo()

        # An empty physical subscription page still advances to older owner records.
        with subscription_db.begin() as writer:
            writer.exec_driver_sql(
                "UPDATE information_subscriptions SET created_at = created_at + interval '1 day' WHERE subscriber_id='other-scope'"
            )
        first = await service.shopping_report_page("shopper", None, 1)
        assert first["report"] == [] and first["next_cursor"]
        collected = []
        page = first
        cursors = set()
        while page["next_cursor"]:
            assert page["next_cursor"] not in cursors
            cursors.add(page["next_cursor"])
            page = await service.shopping_report_page("shopper", page["next_cursor"], 1)
            collected.extend(page["report"])
        assert [item["subscription"]["subscription_id"] for item in collected] == list(
            map(str, ids)
        )
        row = collected[0]
        assert [event["event_id"] for event in row["flows"]] == [7, 6, 5]
        assert row["next_flow_cursor"] == 5
        history = await service.shopping_flow_page("shopper", ids[0], 5, 2)
        assert [event["event_id"] for event in history["flows"]] == [4, 3]
        assert history["next_cursor"] == 3
        assert collected[1]["flows"] == []
        with pytest.raises(SubscriptionError) as forged:
            await service.shopping_flow_page("shopper", ids[0], 8, 1)
        assert forged.value.code == "INVALID_CURSOR"
        # Append equal-time, non-flow owner records. They occupy a whole physical page.
        # Backdate one eligible receipt so ID magnitude alone cannot determine chronology.
        with subscription_db.begin() as writer:
            writer.exec_driver_sql(
                "INSERT INTO consent_audit(token_id,user_id,action,agent_id,scope,issued_at) SELECT 'test','shopper','OTHER','merchant','public',3000000 FROM generate_series(1,2)"
            )
            writer.exec_driver_sql("UPDATE consent_audit SET issued_at=0 WHERE id=7")
        monkeypatch.setattr(subscriptions, "_SHOPPING_AUDIT_WINDOW", 2)
        preview = await service.shopping_report_page("shopper", first["next_cursor"], 1)
        record = preview["report"][0]
        assert record["flows"] == [] and record["next_flow_cursor"] == 10
        cursor = record["next_flow_cursor"]
        found = []
        seen = set()
        while cursor is not None:
            assert cursor not in seen
            seen.add(cursor)
            result = await service.shopping_flow_page("shopper", ids[0], cursor, 1)
            found.extend(event["event_id"] for event in result["flows"])
            cursor = result["next_cursor"]
        assert found == [6, 5, 4, 3, 2, 1, 7]
    finally:
        await pool.close()


@pytest.mark.asyncio
async def test_live_flow_query_seeks_in_the_owner_index_on_first_and_deep_pages(subscription_db):
    """The real application query must avoid a global time scan even with heavily mixed owners."""
    import asyncio
    import json
    from contextlib import asynccontextmanager

    import asyncpg

    from hushh_mcp.services.information_subscription_service import PostgresSubscriptionStore

    with subscription_db.begin() as connection:
        connection.exec_driver_sql(_audit_ddl())
        connection.exec_driver_sql(
            "CREATE INDEX idx_consent_audit_owner_issued_id "
            "ON consent_audit(user_id, issued_at DESC, id DESC)"
        )
        connection.exec_driver_sql("""
            INSERT INTO consent_audit(token_id, user_id, agent_id, scope, action, issued_at)
            SELECT 'fixture', 'owner-' || mod(i,16), 'merchant', 'public', 'OTHER', i/128
            FROM generate_series(1,160000) i
        """)
        connection.exec_driver_sql("ANALYZE consent_audit")

    dsn = subscription_db.url.set(drivername="postgresql").render_as_string(hide_password=False)
    conn = await asyncpg.connect(dsn)

    class ObservedStore(PostgresSubscriptionStore):
        @asynccontextmanager
        async def _shopping_read(self):
            yield conn

    try:
        for cursor in (None, 32129):
            calls = []
            with conn.query_logger(calls.append):
                rows, frontier = await ObservedStore().flow_page("owner-1", ["absent"], cursor, 4)
                await asyncio.sleep(0)  # asyncpg schedules query log callbacks on the event loop.
            assert rows == [] and frontier is not None
            query = next(call for call in calls if "WITH candidates AS MATERIALIZED" in call.query)
            plan = json.loads(
                await conn.fetchval("EXPLAIN (ANALYZE, FORMAT JSON) " + query.query, *query.args)
            )[0]["Plan"]
            candidates = next(n for n in plan["Plans"] if n.get("Subplan Name") == "CTE candidates")
            assert candidates["Node Type"] == "Limit" and candidates["Actual Rows"] == 257
            (seek,) = [
                node
                for node in candidates["Plans"]
                if node.get("Parent Relationship") != "InitPlan"
            ]
            assert seek["Index Name"] == "idx_consent_audit_owner_issued_id"
            assert seek["Actual Rows"] == 257 and seek.get("Rows Removed by Filter", 0) == 0
    finally:
        await conn.close()
