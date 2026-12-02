"""Offer-and-hold (473) and durable sync (474) together on real PostgreSQL.

Both migrations are applied in release order and replayed, rolled back independently,
constrained, erased with the account, and driven through the real services on one
shared event store: a hold becomes an index fact without content, one scheduler tick
settles an expired hold while the sync cursor refreshes, and concurrent runs never
double-work. Runs when ONE_COMMAND_TEST_DATABASE_URL points at the isolated test
server; every test uses its own schema.
"""

from __future__ import annotations

import asyncio
import copy
import os
import re
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.exc import IntegrityError

from hushh_mcp.services.calendar_holds import (
    CalendarHoldService,
    drain_due_holds,
    hold_identity,
)
from hushh_mcp.services.calendar_sync import CalendarSyncService, drain_due_cursors
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from tests.helpers.isolated_postgres import is_isolated_command_url

MIGRATIONS = Path(__file__).resolve().parents[1] / "db" / "migrations"
HOLDS, SYNC = "473_calendar_holds.sql", "474_calendar_sync.sql"
HOLDS_BACK, SYNC_BACK = "473_calendar_holds.rollback.sql", "474_calendar_sync.rollback.sql"
OWNER, OTHER = "pg-owner", "pg-other"
ORGANIZER = "Organizer@Example.com"
START, END = "2030-10-14T10:00:00Z", "2030-10-14T10:30:00Z"
BINDING = ("pg-owner", "calendar", "sub", "at", "generation-1")


def _apply(engine: Engine, name: str, *, rollback: bool = False) -> None:
    folder = MIGRATIONS / "rollback" if rollback else MIGRATIONS
    with engine.begin() as connection:
        connection.exec_driver_sql((folder / name).read_text())


def _tables(engine: Engine) -> set[str]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"
            )
        )
        return {row[0] for row in rows}


@pytest.fixture
def engine() -> Iterator[Engine]:
    url = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not url:
        pytest.skip("An isolated PostgreSQL database is required.")
    assert is_isolated_command_url(make_url(url)), "not an admitted disposable test server"
    sqlalchemy_url = url.replace("postgresql://", "postgresql+psycopg2://", 1)
    schema = "calendar_it_" + uuid4().hex[:12]
    admin = create_engine(sqlalchemy_url)
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    scoped = create_engine(sqlalchemy_url, connect_args={"options": f"-csearch_path={schema}"})
    with scoped.begin() as connection:
        # The two things every user-keyed migration expects the release chain to provide.
        connection.exec_driver_sql("CREATE TABLE actor_profiles (user_id TEXT PRIMARY KEY)")
        connection.exec_driver_sql(
            "CREATE FUNCTION install_account_deletion_write_guards() RETURNS void "
            "LANGUAGE sql AS 'SELECT'"
        )
        connection.execute(
            text("INSERT INTO actor_profiles (user_id) VALUES (:a), (:b)"), {"a": OWNER, "b": OTHER}
        )
    try:
        yield scoped
    finally:
        scoped.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        admin.dispose()


@pytest.fixture
def migrated(engine: Engine) -> Engine:
    _apply(engine, HOLDS)
    _apply(engine, SYNC)
    return engine


class _PgDb:
    """The `execute_raw` port the Calendar services use, on a real connection pool."""

    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    def execute_raw(self, sql: str, params: dict[str, object] | None = None) -> SimpleNamespace:
        with self.engine.begin() as connection:
            result = connection.execute(text(sql), params or {})
            rows = [dict(row._mapping) for row in result] if result.returns_rows else []
        return SimpleNamespace(data=rows)

    def rows(self, sql: str, **params: object) -> list[dict[str, object]]:
        return self.execute_raw(sql, params).data


class _Clock:
    def __init__(self) -> None:
        self.now = datetime(2030, 10, 10, 9, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


class _Google:
    """One event store behind both services: inserts, reads, deletes, sync tokens, invitations."""

    def __init__(self) -> None:
        self.connections = SimpleNamespace(account_id="default", read_grant_binding=self._binding)
        self.events: dict[str, dict[str, object]] = {}
        self.version = 0
        self.log: list[tuple[int, dict[str, object]]] = []
        self.invitations: list[dict[str, object]] = []
        self.deletes = 0
        self.gate: asyncio.Event | None = None

    async def _binding(self, **_: object) -> tuple[str, ...]:
        return BINDING

    def _record(self, event: dict[str, object]) -> None:
        self.version += 1
        self.log.append((self.version, copy.deepcopy(event)))

    def seed(self, event: dict[str, object]) -> None:
        self.events[str(event["id"])] = copy.deepcopy(event)
        self._record(event)

    async def _request(self, **kwargs: object) -> dict[str, object]:
        method, path = str(kwargs["method"]), str(kwargs["path"])
        match = re.fullmatch(r"/calendars/([^/]+)/events(?:/([^/]+))?", path)
        assert match, path
        event_id = unquote(match.group(2)) if match.group(2) else None
        if event_id is None and method == "GET":
            if self.gate is not None:
                await self.gate.wait()
            params = dict(kwargs["params"])  # type: ignore[arg-type]
            since = (
                int(str(params.get("syncToken", "tok-0")).removeprefix("tok-"))
                if params.get("syncToken")
                else 0
            )
            items = (
                [copy.deepcopy(e) for v, e in self.log if v > since]
                if since
                else [copy.deepcopy(e) for e in self.events.values()]
            )
            return {"items": items, "nextSyncToken": f"tok-{self.version}", "timeZone": "UTC"}
        if method == "POST":
            payload = copy.deepcopy(kwargs["payload"])  # type: ignore[arg-type]
            if str(payload["id"]) in self.events:
                raise GoogleConnectionError(
                    "exists", status_code=409, reason_code="calendar_event_exists"
                )
            payload.update(etag='"1"', updated="2030-10-10T09:00:00.000Z", status="confirmed")
            self.events[str(payload["id"])] = payload
            self._record(payload)
            return copy.deepcopy(payload)
        if event_id not in self.events:
            raise GoogleConnectionError("gone", status_code=404, reason_code="calendar_not_found")
        if method == "DELETE":
            del self.events[str(event_id)]
            self.deletes += 1
            self._record({"id": event_id, "status": "cancelled"})
            return {}
        return copy.deepcopy(self.events[str(event_id)])

    async def list_events(self, **_: object) -> dict[str, object]:
        return {"events": copy.deepcopy(self.invitations)}


def _original() -> dict[str, object]:
    return {
        "id": "original",
        "status": "confirmed",
        "summary": "Partner meeting",
        "etag": '"0"',
        "updated": "2030-10-09T08:00:00.000Z",
        "start": {"dateTime": "2030-10-14T09:00:00Z"},
        "end": {"dateTime": "2030-10-14T09:30:00Z"},
    }


async def _offer(holds: CalendarHoldService, review_id: str = "review-1") -> dict[str, object]:
    return await holds.create(
        user_id=OWNER,
        review_id=review_id,
        binding=BINDING,
        source_calendar_id="primary",
        source_event_id="original",
        title="Partner meeting",
        organizer_email=ORGANIZER,
        start_at=START,
        end_at=END,
        time_zone="UTC",
    )


# -- migrations ---------------------------------------------------------------------


def test_both_migrations_apply_in_release_order_and_replay_without_error(engine: Engine) -> None:
    for _ in range(2):  # every deploy replays the whole chain
        _apply(engine, HOLDS)
        _apply(engine, SYNC)
    assert {"calendar_holds", "calendar_sync_cursors", "calendar_event_index"} <= _tables(engine)


def test_each_rollback_removes_only_its_own_tables_and_the_chain_reapplies(
    migrated: Engine,
) -> None:
    _apply(migrated, SYNC_BACK, rollback=True)
    assert _tables(migrated) >= {"calendar_holds"}
    assert not {"calendar_sync_cursors", "calendar_event_index"} & _tables(migrated)
    _apply(migrated, HOLDS_BACK, rollback=True)
    assert not {"calendar_holds", "calendar_sync_cursors", "calendar_event_index"} & _tables(
        migrated
    )
    _apply(migrated, HOLDS)
    _apply(migrated, SYNC)
    assert {"calendar_holds", "calendar_sync_cursors", "calendar_event_index"} <= _tables(migrated)


def test_sync_rollback_leaves_holds_and_their_rows_untouched(migrated: Engine) -> None:
    db = _PgDb(migrated)
    db.execute_raw(
        "INSERT INTO calendar_holds (hold_id, user_id, calendar_id, provider_event_id, "
        "source_calendar_id, source_event_id, organizer_hash, start_at, end_at, review_id, expires_at) "
        "VALUES ('h1', :u, 'primary', 'h1', 'primary', 'e', 'x', :s, :e, 'r1', :x)",
        {
            "u": OWNER,
            "s": datetime(2030, 10, 14, 10, tzinfo=UTC),
            "e": datetime(2030, 10, 14, 11, tzinfo=UTC),
            "x": datetime(2030, 10, 15, tzinfo=UTC),
        },
    )
    _apply(migrated, SYNC_BACK, rollback=True)
    assert db.rows("SELECT hold_id FROM calendar_holds") == [{"hold_id": "h1"}]


# -- constraints and erasure --------------------------------------------------------


def _insert_hold(db: _PgDb, **overrides: object) -> None:
    values: dict[str, object] = {
        "id": "h-1",
        "user": OWNER,
        "review": "r-1",
        "state": "active",
        "start": datetime(2030, 10, 14, 10, tzinfo=UTC),
        "end": datetime(2030, 10, 14, 11, tzinfo=UTC),
    }
    values.update(overrides)
    db.execute_raw(
        "INSERT INTO calendar_holds (hold_id, user_id, calendar_id, provider_event_id, source_calendar_id, "
        "source_event_id, organizer_hash, start_at, end_at, review_id, state, expires_at) VALUES "
        "(:id, :user, 'primary', :id, 'primary', 'e', 'x', :start, :end, :review, :state, :start)",
        values,
    )


def test_holds_refuse_unknown_states_reversed_times_and_a_second_hold_for_one_review(
    migrated: Engine,
) -> None:
    db = _PgDb(migrated)
    _insert_hold(db)
    with pytest.raises(IntegrityError):
        _insert_hold(db, id="h-2", state="holding")
    with pytest.raises(IntegrityError):
        _insert_hold(db, id="h-3", review="r-3", end=datetime(2030, 10, 14, 9, tzinfo=UTC))
    with pytest.raises(IntegrityError):
        _insert_hold(db, id="h-4")  # the same owner and review again
    _insert_hold(db, id="h-5", user=OTHER)  # another owner's review is independent
    assert len(db.rows("SELECT 1 FROM calendar_holds")) == 2


def test_sync_state_refuses_unknown_cursor_states_and_a_duplicate_index_identity(
    migrated: Engine,
) -> None:
    db = _PgDb(migrated)
    with pytest.raises(IntegrityError):
        db.execute_raw(
            "INSERT INTO calendar_sync_cursors (user_id, calendar_id, state) VALUES (:u, 'primary', 'wedged')",
            {"u": OWNER},
        )
    row = {"u": OWNER, "g": 1, "e": "evt", "s": 1}
    insert = (
        "INSERT INTO calendar_event_index (user_id, calendar_id, generation, event_id, change_seq, status) "
        "VALUES (:u, 'primary', :g, :e, :s, 'confirmed')"
    )
    db.execute_raw(insert, row)
    with pytest.raises(IntegrityError):
        db.execute_raw(insert, row)
    db.execute_raw(insert, {**row, "g": 2})  # a new generation holds the same event again


def test_erasing_an_account_removes_its_holds_cursors_and_index_and_nobody_elses(
    migrated: Engine,
) -> None:
    db = _PgDb(migrated)
    for user in (OWNER, OTHER):
        _insert_hold(db, id=f"hold-{user}", user=user, review=f"review-{user}")
        db.execute_raw(
            "INSERT INTO calendar_sync_cursors (user_id, calendar_id) VALUES (:u, 'primary')",
            {"u": user},
        )
        db.execute_raw(
            "INSERT INTO calendar_event_index (user_id, calendar_id, generation, event_id, change_seq, status) "
            "VALUES (:u, 'primary', 1, 'evt', 1, 'confirmed')",
            {"u": user},
        )
    db.execute_raw("DELETE FROM actor_profiles WHERE user_id = :u", {"u": OWNER})
    for table in ("calendar_holds", "calendar_sync_cursors", "calendar_event_index"):
        left = {row["user_id"] for row in db.rows(f"SELECT DISTINCT user_id FROM {table}")}  # noqa: S608
        assert left == {OTHER}, table


# -- the services together ----------------------------------------------------------


async def test_a_hold_becomes_a_contentless_index_fact_and_its_removal_is_a_cancelled_fact(
    migrated: Engine,
) -> None:
    db, clock, google = _PgDb(migrated), _Clock(), _Google()
    google.seed(_original())
    holds = CalendarHoldService(calendar=google, db=db, clock=clock)
    sync = CalendarSyncService(calendar=google, db=db, clock=clock)

    first = await sync.sync(user_id=OWNER, binding=BINDING)
    assert (first["state"], first["full"], first["changed"]) == ("ready", True, 1)

    hold = await _offer(holds)
    assert hold["state"] == "active" and hold["hold_id"] == hold_identity(
        OWNER, "default", "review-1"
    )
    second = await sync.sync(user_id=OWNER, binding=BINDING)
    assert (second["state"], second["full"], second["changed"]) == ("ready", False, 1)

    index = {row["event_id"]: row for row in db.rows("SELECT * FROM calendar_event_index")}
    assert set(index) == {"original", hold["hold_id"]}
    held = index[str(hold["hold_id"])]
    assert held["status"] == "confirmed" and held["transparency"] == "opaque"
    assert held["start_at"] == datetime(2030, 10, 14, 10, tzinfo=UTC)
    everything = " ".join(str(value) for row in index.values() for value in row.values())
    assert (
        "Partner" not in everything
        and "Hold:" not in everything
        and "example.com" not in everything.lower()
    )

    await holds.release(
        user_id=OWNER, hold_id=str(hold["hold_id"]), reason="withdrawn", binding=BINDING
    )
    clock.now += timedelta(minutes=11)
    await sync.sync(user_id=OWNER, binding=BINDING)
    cancelled = {row["event_id"]: row for row in db.rows("SELECT * FROM calendar_event_index")}[
        str(hold["hold_id"])
    ]
    assert cancelled["status"] == "cancelled"
    assert cancelled["start_at"] == datetime(2030, 10, 14, 10, tzinfo=UTC), (
        "a removed event keeps its times"
    )


async def test_one_scheduler_tick_settles_an_expired_hold_while_the_cursor_refreshes(
    migrated: Engine,
) -> None:
    db, clock, google = _PgDb(migrated), _Clock(), _Google()
    google.seed(_original())
    holds = CalendarHoldService(calendar=google, db=db, clock=clock)
    sync = CalendarSyncService(calendar=google, db=db, clock=clock)
    await sync.sync(user_id=OWNER, binding=BINDING)
    hold = await _offer(holds)
    await sync.sync(user_id=OWNER, binding=BINDING)

    clock.now += timedelta(hours=25)
    settled, refreshed = await asyncio.gather(
        drain_due_holds(db=db, service_for=lambda *_: google, clock=clock),
        drain_due_cursors(db=db, service_for=lambda *_: google, clock=clock),
    )
    assert settled == {"owners": 1, "failed": 0}
    assert refreshed["failed"] == 0 and refreshed["forgotten"] == 0
    row = db.rows(
        "SELECT state, settled_at FROM calendar_holds WHERE hold_id = :h", h=hold["hold_id"]
    )[0]
    assert row["state"] == "expired" and row["settled_at"] is not None
    assert str(hold["hold_id"]) not in google.events and google.deletes == 1

    # The next refresh learns about the removal; nothing is created twice.
    clock.now += timedelta(minutes=11)
    await drain_due_cursors(db=db, service_for=lambda *_: google, clock=clock)
    index = {
        r["event_id"]: r["status"]
        for r in db.rows("SELECT event_id, status FROM calendar_event_index")
    }
    assert index[str(hold["hold_id"])] == "cancelled"


async def test_the_organizers_accepted_invitation_leaves_one_meeting_and_clears_the_hold(
    migrated: Engine,
) -> None:
    db, clock, google = _PgDb(migrated), _Clock(), _Google()
    google.seed(_original())
    holds = CalendarHoldService(calendar=google, db=db, clock=clock)
    hold = await _offer(holds)

    google.invitations = [
        {
            "id": "new-meeting",
            "status": "confirmed",
            "organizer": {"email": ORGANIZER.lower()},
            "start": {"dateTime": START},
            "end": {"dateTime": END},
            "attendees": [
                {"email": "owner@example.com", "self": True, "response_status": "accepted"}
            ],
        }
    ]
    for _ in range(2):  # a duplicate reconcile must not act twice
        await holds.reconcile(user_id=OWNER, binding=BINDING)
    row = db.rows(
        "SELECT state, confirmed_event_id FROM calendar_holds WHERE hold_id = :h", h=hold["hold_id"]
    )[0]
    assert row["state"] == "confirmed" and row["confirmed_event_id"] == "new-meeting"
    assert google.deletes == 1 and str(hold["hold_id"]) not in google.events


async def test_a_run_in_flight_blocks_an_overlapping_run_and_one_review_makes_one_hold(
    migrated: Engine,
) -> None:
    db, clock, google = _PgDb(migrated), _Clock(), _Google()
    google.seed(_original())
    sync = CalendarSyncService(calendar=google, db=db, clock=clock)

    google.gate = asyncio.Event()
    running = asyncio.create_task(sync.sync(user_id=OWNER, binding=BINDING))
    for _ in range(100):  # wait until the first run holds the cursor
        if db.rows("SELECT 1 FROM calendar_sync_cursors WHERE state = 'syncing'"):
            break
        await asyncio.sleep(0.02)
    overlapping = await asyncio.gather(
        *(sync.sync(user_id=OWNER, binding=BINDING) for _ in range(3))
    )
    assert [run["state"] for run in overlapping] == ["busy"] * 3
    google.gate.set()
    assert (await running)["state"] == "ready"
    assert len(db.rows("SELECT 1 FROM calendar_event_index")) == 1, (
        "the overlapping runs wrote nothing"
    )

    holds = CalendarHoldService(calendar=google, db=db, clock=clock)
    offers = await asyncio.gather(*(_offer(holds) for _ in range(4)))
    assert {offer["hold_id"] for offer in offers} == {hold_identity(OWNER, "default", "review-1")}
    assert len(db.rows("SELECT 1 FROM calendar_holds")) == 1
    assert len([e for e in google.events if e != "original"]) == 1, (
        "one provider event for one review"
    )
