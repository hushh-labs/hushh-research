"""Presence qualification: real PostgreSQL union, replay and owner boundaries."""

# ruff: noqa: F811 -- imported shared PostgreSQL fixture

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from hushh_mcp.services import one_referral_presence_service as presence
from tests.test_one_referral_lifecycle_postgres import (
    ROOT,
    _actor,
    _invite,
    _start_activity_period,
)
from tests.test_one_referral_lifecycle_postgres import (
    db as referral_database,  # noqa: F401 -- existing isolated PostgreSQL fixture
)

pytestmark = pytest.mark.db


@pytest.fixture
def scenario(referral_database, monkeypatch):
    db = referral_database
    with db.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.connection.cursor().execute(
            (ROOT / "db/migrations/481_one_referral_presence.sql").read_text()
        )
    _actor(db, "referrer")
    _start_activity_period(db, monkeypatch)
    _invite(db, "referrer", "alice")
    with db.begin() as conn:
        start = conn.execute(
            text("SELECT date_trunc('second',clock_timestamp())+INTERVAL '1 second'")
        )
        origin = start.scalar_one()
    clock = [origin]

    @contextmanager
    def connection():
        with db.begin() as conn:
            yield conn

    monkeypatch.setattr(presence, "get_db_connection", connection)
    monkeypatch.setattr(presence, "_server_now", lambda _: clock[0])
    session = uuid4()

    def beat(seconds, sequence, *, uid="alice", client=session, foreground=True, interaction=True):
        clock[0] = origin + timedelta(seconds=seconds)
        return presence.record_presence(
            uid,
            client_session_id=client,
            sequence=sequence,
            foreground=foreground,
            recent_interaction=interaction,
        )

    return db, beat, origin


def test_first_beat_zero_and_exactly_900_server_seconds_are_ready(scenario):
    db, beat, origin = scenario
    assert beat(0, 0)["credited_seconds"] == 0
    for index in range(1, 30):
        result = beat(index * 30, index)
        assert result["credited_seconds"] == index * 30, result
        assert not result["qualified_by_presence"]
    result = beat(900, 30)
    assert result["credited_seconds"] == 900
    assert result["qualified_by_presence"]
    assert result["ready_at"] == (origin + timedelta(seconds=900)).isoformat()
    assert beat(930, 31)["status"] == "ready"
    with db.begin() as conn:
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_activity_receipts")).scalar() == 0
        )
        assert (
            conn.execute(
                text("SELECT COUNT(*) FROM one_referral_score_events WHERE user_id='alice'")
            ).scalar()
            == 0
        )


def test_replayed_and_out_of_order_sequences_cannot_advance_time(scenario):
    _, beat, _ = scenario
    beat(0, 10)
    assert beat(30, 11)["credited_seconds"] == 30
    assert beat(60, 10)["status"] == "replayed"
    assert beat(60, 11)["credited_seconds"] == 30
    assert beat(65, 12)["credited_seconds"] == 60  # cap at 30 for the 35-second gap


def test_overlapping_devices_count_wall_clock_once(scenario):
    _, beat, _ = scenario
    other = uuid4()
    beat(0, 0)
    beat(0, 0, client=other)
    assert beat(30, 1)["credited_seconds"] == 30
    assert beat(40, 1, client=other)["credited_seconds"] == 40
    assert beat(60, 2)["credited_seconds"] == 60
    assert beat(70, 2, client=other)["credited_seconds"] == 70


def test_union_fills_an_earlier_gap_without_losing_or_duplicating_seconds(scenario):
    _, beat, _ = scenario
    other = uuid4()
    beat(0, 0)
    beat(5, 0, client=other)
    beat(10, 1)
    beat(20, 2, foreground=False)
    beat(30, 3)
    assert beat(35, 1, client=other)["credited_seconds"] == 35


def test_background_idle_long_gap_and_first_return_do_not_earn(scenario):
    _, beat, _ = scenario
    beat(0, 0)
    assert beat(30, 1, interaction=False)["credited_seconds"] == 30
    assert beat(60, 2, foreground=False)["credited_seconds"] == 30
    assert beat(90, 3)["credited_seconds"] == 30
    assert beat(120, 4, interaction=False)["credited_seconds"] == 60
    assert beat(181, 5, interaction=False)["credited_seconds"] == 60
    assert beat(210, 6)["credited_seconds"] == 60
    assert beat(240, 7, interaction=False)["credited_seconds"] == 90
    assert beat(331, 8)["credited_seconds"] == 90
    assert beat(361, 9)["credited_seconds"] == 120


@pytest.mark.parametrize("field,value", [("phone_verified", False), ("setup_completed", False)])
def test_phone_and_setup_are_required_before_any_time_is_recorded(scenario, field, value):
    db, beat, _ = scenario
    table = "actor_identity_cache" if field == "phone_verified" else "vault_keys"
    with db.begin() as conn:
        conn.execute(
            text(f"UPDATE {table} SET {field}=:value WHERE user_id='alice'"), {"value": value}
        )
    assert beat(0, 0)["status"] == "not_eligible"
    assert beat(900, 1)["credited_seconds"] == 0
    with db.begin() as conn:
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_presence_progress")).scalar() == 0
        )


def test_nonreferred_or_tombstoned_owner_cannot_create_presence(scenario):
    db, beat, _ = scenario
    _actor(db, "outsider")
    assert beat(0, 0, uid="outsider")["status"] == "not_referred"
    with db.begin() as conn:
        conn.execute(
            text("""INSERT INTO account_deletion_tombstones VALUES
          ('sha256:'||encode(sha256(convert_to('alice','UTF8')),'hex'))""")
        )
    assert beat(0, 0)["status"] == "not_referred"


def test_qualification_window_is_exclusive(scenario):
    db, beat, origin = scenario
    with db.begin() as conn:
        conn.execute(
            text("""UPDATE one_referral_relationships
          SET created_at=:origin-INTERVAL '7 days'+INTERVAL '31 seconds'
          WHERE referred_user_id='alice'"""),
            {"origin": origin},
        )
    beat(0, 0)
    assert beat(30, 1)["credited_seconds"] == 30
    assert beat(31, 2)["status"] == "outside_window"
    assert beat(60, 3)["credited_seconds"] == 30


def test_client_session_id_is_scoped_to_authenticated_owner(scenario):
    db, beat, _ = scenario
    _invite(db, "referrer", "bob")
    beat(0, 0)
    beat(30, 1)
    assert beat(30, 1, uid="bob")["credited_seconds"] == 0
    assert beat(60, 2, uid="bob")["credited_seconds"] == 30


def test_session_restart_pool_is_bounded_and_stale_slots_can_be_reused(scenario):
    db, beat, _ = scenario
    for _ in range(presence.MAX_SESSIONS):
        assert beat(0, 0, client=uuid4())["recorded"]
    assert beat(0, 0, client=uuid4())["status"] == "session_limit"
    assert beat(91, 0, client=uuid4())["recorded"]
    with db.begin() as conn:
        assert (
            conn.execute(
                text(
                    "SELECT COUNT(*) FROM one_agent_engagement_sessions WHERE presence_period_id IS NOT NULL"
                )
            ).scalar()
            == presence.MAX_SESSIONS
        )


def test_concurrent_devices_and_replayed_sequences_never_double_credit(scenario):
    _, beat, _ = scenario
    first, second = uuid4(), uuid4()
    beat(0, 0, client=first)
    beat(0, 0, client=second)
    beat(30, 1, client=first)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(
                lambda client: presence.record_presence(
                    "alice",
                    client_session_id=client,
                    sequence=1,
                    foreground=True,
                    recent_interaction=True,
                ),
                [first, second, first, second],
            )
        )
    assert all(result["credited_seconds"] == 30 for result in results)
    assert sum(result["recorded"] for result in results) == 1


def test_readiness_survives_later_reconciliation_after_the_deadline(scenario):
    db, beat, origin = scenario
    with db.begin() as conn:
        conn.execute(
            text("""UPDATE one_referral_relationships
          SET created_at=:origin-INTERVAL '7 days'+INTERVAL '901 seconds'
          WHERE referred_user_id='alice'"""),
            {"origin": origin},
        )
    for index in range(31):
        beat(index * 30, index)
    result = beat(1200, 31)
    assert result["qualified_by_presence"]
    assert result["ready_at"] == (origin + timedelta(seconds=900)).isoformat()


def test_new_period_cannot_reuse_old_referral_presence(scenario, monkeypatch):
    db, beat, _ = scenario
    beat(0, 0)
    beat(30, 1)
    _start_activity_period(db, monkeypatch, period_id="next-period")
    assert beat(60, 2)["status"] == "not_referred"
    with db.begin() as conn:
        assert (
            conn.execute(
                text("SELECT credited_active_seconds FROM one_referral_presence_progress")
            ).scalar()
            == 30
        )


def test_replay_preserves_progress_and_owner_deletion_cascades(scenario):
    db, beat, _ = scenario
    beat(0, 0)
    beat(30, 1)
    with db.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        for _ in range(2):
            conn.connection.cursor().execute(
                (ROOT / "db/migrations/481_one_referral_presence.sql").read_text()
            )
    assert beat(60, 2)["credited_seconds"] == 60
    with pytest.raises(DBAPIError), db.begin() as conn:
        conn.execute(text("UPDATE one_referral_presence_progress SET covered_intervals='{}'"))
    with pytest.raises(DBAPIError), db.begin() as conn:
        conn.execute(text("DELETE FROM one_referral_presence_progress"))
    with db.begin() as conn:
        conn.execute(text("DELETE FROM one_referral_relationships WHERE referred_user_id='alice'"))
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_presence_progress")).scalar() == 0
        )
        assert (
            conn.execute(
                text(
                    "SELECT COUNT(*) FROM one_agent_engagement_sessions WHERE presence_period_id IS NOT NULL"
                )
            ).scalar()
            == 0
        )


@pytest.mark.parametrize(
    "overrides",
    [
        {"sequence": True},
        {"sequence": -1},
        {"sequence": 2**63},
        {"foreground": "true"},
        {"recent_interaction": 1},
        {"client_session_id": "invalid"},
    ],
)
def test_protocol_rejects_coerced_flags_and_invalid_replay_identifiers(overrides):
    payload = {
        "client_session_id": uuid4(),
        "sequence": 0,
        "foreground": True,
        "recent_interaction": True,
    }
    with pytest.raises(ValueError):
        presence.record_presence("owner", **(payload | overrides))
