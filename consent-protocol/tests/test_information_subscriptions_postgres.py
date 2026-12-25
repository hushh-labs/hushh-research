"""Information Subscription storage, on real PostgreSQL.

Migration 505 runs twice on the same database, as every replay deploy does,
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
MIGRATION = ROOT / "db" / "migrations" / "505_information_subscriptions.sql"
TOMBSTONES = ROOT / "db" / "migrations" / "201_account_deletion_tombstones.sql"
ROLLBACK = ROOT / "db" / "migrations" / "rollback" / "505_information_subscriptions.rollback.sql"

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
