"""Durable incremental sync: the cursor moves only after every page is applied."""

from __future__ import annotations

import copy
import json
import re
import sqlite3
import threading
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from hushh_mcp.services.calendar_sync import (
    _COLUMNS,
    _UPSERT_EVENT,
    LEASE,
    MAX_PAGES,
    CalendarSyncService,
    drain_due_cursors,
    index_row,
)
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

OWNER = "owner"
BINDING = ("owner", "calendar", "sub", "at", "generation-1")
SCHEMA = """
CREATE TABLE calendar_sync_cursors (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL DEFAULT 'default', calendar_id TEXT NOT NULL,
  sync_token TEXT, generation INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','syncing','ready','failed','gone')),
  grant_digest TEXT, change_seq INTEGER NOT NULL DEFAULT 0, lease_until TEXT, last_attempt_at TEXT,
  last_success_at TEXT, last_full_sync_at TEXT, failure_reason TEXT, created_at TEXT, updated_at TEXT,
  PRIMARY KEY (user_id, account_id, calendar_id)
);
CREATE TABLE calendar_event_index (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL DEFAULT 'default', calendar_id TEXT NOT NULL,
  generation INTEGER NOT NULL, event_id TEXT NOT NULL, change_seq INTEGER NOT NULL, etag TEXT,
  provider_updated TEXT, status TEXT NOT NULL, start_at TEXT, end_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0, time_zone TEXT, recurring_event_id TEXT, original_start TEXT,
  is_recurring_master INTEGER NOT NULL DEFAULT 0, transparency TEXT, ical_uid_digest TEXT,
  PRIMARY KEY (user_id, account_id, calendar_id, generation, event_id)
);
"""


class _Db:
    def __init__(self) -> None:
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.lock = threading.Lock()

    def execute_raw(self, sql: str, params: dict[str, object]) -> SimpleNamespace:
        bound = {k: v.isoformat() if isinstance(v, datetime) else v for k, v in params.items()}
        with self.lock:
            cursor = self.conn.execute(sql, bound)
            rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
            self.conn.commit()
        return SimpleNamespace(data=rows)

    def rows(self, table: str = "calendar_event_index") -> list[dict[str, object]]:
        order = "event_id" if table == "calendar_event_index" else "calendar_id"
        return [dict(r) for r in self.conn.execute(f"SELECT * FROM {table} ORDER BY {order}")]

    def cursor(self) -> dict[str, object]:
        return dict(self.conn.execute("SELECT * FROM calendar_sync_cursors").fetchone())


class _Clock:
    def __init__(self) -> None:
        self.now = datetime(2030, 10, 10, 9, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


def _event(identity: str, *, hour: int = 10, title: str = "Secret title", **extra):
    return {
        "id": identity,
        "etag": f'"{identity}-1"',
        "status": "confirmed",
        "summary": title,
        "description": "Secret description",
        "location": "Secret place",
        "attendees": [{"email": "private@example.com"}],
        "organizer": {"email": "organizer@example.com"},
        "htmlLink": "https://calendar.google.com/secret",
        "updated": "2030-10-09T08:00:00.000Z",
        "iCalUID": f"{identity}@google.com",
        "start": {"dateTime": f"2030-10-14T{hour:02d}:00:00Z"},
        "end": {"dateTime": f"2030-10-14T{hour:02d}:30:00Z"},
        **extra,
    }


class _Calendar:
    """Google's events.list with sync tokens: pages, deletions stubs and expiry."""

    def __init__(self, page_size: int = 2) -> None:
        self.connections = SimpleNamespace(account_id="default")
        self.page_size = page_size
        self.version = 0
        self.events: dict[str, dict[str, object]] = {}
        self.log: list[tuple[int, dict[str, object]]] = []
        self.requests: list[dict[str, object]] = []
        self.expired = False
        self.fail_on_page: int | None = None
        self.endless = False
        self.gone = False
        self.zone = "UTC"

    def put(self, *events: dict[str, object]) -> None:
        self.version += 1
        for event in events:
            self.events[str(event["id"])] = copy.deepcopy(event)
            self.log.append((self.version, copy.deepcopy(event)))

    def delete(self, identity: str) -> None:
        self.version += 1
        self.events.pop(identity, None)
        self.log.append((self.version, {"id": identity, "status": "cancelled"}))

    async def _request(self, **kwargs: object) -> dict[str, object]:
        self.requests.append(copy.deepcopy(kwargs))
        params = dict(kwargs["params"])
        if self.gone:
            raise GoogleConnectionError("gone", status_code=404, reason_code="calendar_not_found")
        token = params.get("syncToken")
        if token and (self.expired or not str(token).startswith("tok-")):
            raise GoogleConnectionError(
                "expired", status_code=404, reason_code="calendar_not_found"
            )
        if token:
            since = int(str(token).removeprefix("tok-"))
            items = [copy.deepcopy(item) for version, item in self.log if version > since]
        else:
            items = [copy.deepcopy(item) for item in self.events.values()]
        start = int(str(params.get("pageToken", "page-0")).removeprefix("page-"))
        page_number = start // self.page_size
        if self.fail_on_page is not None and page_number == self.fail_on_page:
            raise GoogleConnectionError("down", status_code=503, reason_code="calendar_unavailable")
        chunk = items[start : start + self.page_size]
        response: dict[str, object] = {"items": chunk, "timeZone": self.zone}
        if self.endless or start + self.page_size < len(items):
            response["nextPageToken"] = f"page-{start + self.page_size}"
        else:
            response["nextSyncToken"] = f"tok-{self.version}"
        return response


@pytest.fixture
def world():
    db, clock, calendar = _Db(), _Clock(), _Calendar()
    service = CalendarSyncService(calendar=calendar, db=db, clock=clock)
    return SimpleNamespace(db=db, clock=clock, calendar=calendar, service=service)


async def _sync(world, **overrides):
    return await world.service.sync(user_id=OWNER, binding=BINDING, **overrides)


async def test_a_first_sync_reads_every_page_and_only_then_stores_the_cursor(world):
    world.calendar.put(_event("a"), _event("b", hour=11), _event("c", hour=12))
    outcome = await _sync(world)
    assert (outcome["state"], outcome["full"], outcome["changed"]) == ("ready", True, 3)
    pages = [r for r in world.calendar.requests if r["params"].get("timeMin")]
    assert len(world.calendar.requests) == 2, "three events, two per page"
    assert pages and "syncToken" not in world.calendar.requests[0]["params"]
    assert world.calendar.requests[1]["params"]["pageToken"] == "page-2"
    cursor = world.db.cursor()
    assert (cursor["state"], cursor["sync_token"], cursor["change_seq"]) == ("ready", "tok-1", 1)
    assert [r["event_id"] for r in world.db.rows()] == ["a", "b", "c"]


async def test_the_next_sync_asks_only_for_what_changed_and_keeps_identity_and_revisions(world):
    world.calendar.put(_event("a"), _event("b", hour=11))
    await _sync(world)
    world.calendar.requests.clear()
    moved = _event("a", hour=15)
    moved["etag"] = '"a-2"'
    world.calendar.put(moved, _event("d", hour=9))
    world.calendar.delete("b")
    outcome = await _sync(world)
    assert (outcome["state"], outcome["full"], outcome["changed"]) == ("ready", False, 3)
    assert world.calendar.requests[0]["params"]["syncToken"] == "tok-1"
    assert "timeMin" not in world.calendar.requests[0]["params"]
    rows = {r["event_id"]: r for r in world.db.rows()}
    assert rows["a"]["start_at"].startswith("2030-10-14T15:00") and rows["a"]["etag"] == '"a-2"'
    assert rows["a"]["provider_updated"].startswith("2030-10-09T08:00")
    assert rows["b"]["status"] == "cancelled" and rows["b"]["start_at"].startswith(
        "2030-10-14T11:00"
    ), "a cancelled stub keeps the times it had"
    assert rows["d"]["status"] == "confirmed"
    assert world.db.cursor()["change_seq"] == 2 and world.db.cursor()["sync_token"] == "tok-3"


async def test_changes_since_names_exactly_what_changed_after_a_point(world):
    world.calendar.put(_event("a"), _event("b", hour=11))
    await _sync(world)
    world.calendar.put(_event("c", hour=12))
    world.calendar.delete("a")
    await _sync(world)
    after_first = await world.service.changes_since(user_id=OWNER, since=1)
    assert after_first["change_seq"] == 2 and after_first["complete"] is True
    assert {(c["event_id"], c["status"]) for c in after_first["changes"]} == {
        ("c", "confirmed"),
        ("a", "cancelled"),
    }
    assert (await world.service.changes_since(user_id=OWNER, since=2))["changes"] == []
    assert (await world.service.changes_since(user_id="nobody", since=0))["changes"] == []
    limited = await world.service.changes_since(user_id=OWNER, since=0, limit=1)
    assert len(limited["changes"]) == 1 and limited["complete"] is False


async def test_recurring_series_exceptions_all_day_events_and_time_zones_are_kept_as_facts(world):
    world.calendar.zone = "Asia/Kolkata"
    master = _event("series", recurrence=["RRULE:FREQ=WEEKLY"], transparency="opaque")
    exception = _event(
        "series_20301021",
        hour=14,
        recurringEventId="series",
        originalStartTime={"dateTime": "2030-10-21T10:00:00Z"},
    )
    holiday = {
        "id": "holiday",
        "status": "confirmed",
        "summary": "x",
        "etag": '"h"',
        "start": {"date": "2030-10-14"},
        "end": {"date": "2030-10-15"},
        "transparency": "transparent",
    }
    world.calendar.put(master, exception, holiday)
    await _sync(world)
    rows = {r["event_id"]: r for r in world.db.rows()}
    assert (
        rows["series"]["is_recurring_master"] == 1 and rows["series"]["recurring_event_id"] is None
    )
    assert rows["series_20301021"]["recurring_event_id"] == "series"
    assert rows["series_20301021"]["original_start"].startswith("2030-10-21T10:00")
    assert rows["holiday"]["all_day"] == 1 and rows["holiday"]["time_zone"] == "Asia/Kolkata"
    assert rows["holiday"]["start_at"].startswith("2030-10-13T18:30"), (
        "midnight in the calendar's own zone"
    )
    assert rows["holiday"]["transparency"] == "transparent"


async def test_no_event_content_is_ever_stored(world):
    world.calendar.put(_event("a"), _event("b", hour=11))
    await _sync(world)
    dump = json.dumps([world.db.rows(), world.db.rows("calendar_sync_cursors")], default=str)
    for private in (
        "Secret title",
        "Secret description",
        "Secret place",
        "private@example.com",
        "organizer@example.com",
        "calendar.google.com/secret",
        "a@google.com",
    ):
        assert private not in dump
    assert set(world.db.rows()[0]) == {
        "user_id",
        "account_id",
        "calendar_id",
        "generation",
        "event_id",
        "change_seq",
        "etag",
        "provider_updated",
        "status",
        "start_at",
        "end_at",
        "all_day",
        "time_zone",
        "recurring_event_id",
        "original_start",
        "is_recurring_master",
        "transparency",
        "ical_uid_digest",
    }
    assert index_row(_event("a"), "UTC")["ical_uid_digest"] != "a@google.com"


async def test_an_interrupted_first_sync_stores_no_cursor_and_hides_what_it_applied(world):
    world.calendar.put(_event("a"), _event("b", hour=11), _event("c", hour=12))
    world.calendar.fail_on_page = 1
    outcome = await _sync(world)
    assert (outcome["state"], outcome["reason"]) == ("failed", "calendar_unavailable")
    cursor = world.db.cursor()
    assert (
        cursor["sync_token"] is None and cursor["change_seq"] == 0 and cursor["state"] == "failed"
    )
    assert (await world.service.changes_since(user_id=OWNER, since=0))["changes"] == [], (
        "nothing is visible until complete"
    )
    world.calendar.fail_on_page = None
    again = await _sync(world)
    assert (again["state"], again["changed"]) == ("ready", 3)
    assert len(world.db.rows()) == 3, "repeating the run never duplicates"
    assert world.db.cursor()["sync_token"] == "tok-1"


async def test_an_interrupted_incremental_sync_repeats_the_same_changes_without_loss(world):
    world.calendar.put(_event("a"))
    await _sync(world)
    world.calendar.put(_event("b", hour=11), _event("c", hour=12), _event("d", hour=13))
    world.calendar.fail_on_page = 1
    assert (await _sync(world))["state"] == "failed"
    assert world.db.cursor()["sync_token"] == "tok-1", "the token did not move on a partial run"
    world.calendar.fail_on_page = None
    done = await _sync(world)
    assert (done["state"], done["changed"]) == ("ready", 3)
    assert {
        c["event_id"]
        for c in (await world.service.changes_since(user_id=OWNER, since=1))["changes"]
    } == {"b", "c", "d"}
    assert world.db.cursor()["sync_token"] == "tok-2"


async def test_a_token_the_provider_no_longer_honours_triggers_one_clean_full_resync(world):
    world.calendar.put(_event("a"), _event("b", hour=11))
    await _sync(world)
    generation = world.db.cursor()["generation"]
    world.calendar.delete("b")
    world.calendar.put(_event("e", hour=16))
    world.calendar.expired = True
    outcome = await _sync(world)
    assert (outcome["state"], outcome["full"]) == ("ready", True)
    cursor = world.db.cursor()
    assert cursor["generation"] == generation + 1
    assert [r["event_id"] for r in world.db.rows()] == ["a", "e"], (
        "the old generation is gone, b with it"
    )
    assert all(r["generation"] == cursor["generation"] for r in world.db.rows())
    assert cursor["last_full_sync_at"] is not None


async def test_a_calendar_that_is_gone_is_forgotten_not_retried_forever(world):
    world.calendar.put(_event("a"))
    await _sync(world)
    world.calendar.gone = True
    assert (await _sync(world))["state"] == "gone"
    assert world.db.rows() == [] and world.db.cursor()["state"] == "gone"
    assert (await _sync(world))["state"] == "gone"


async def test_a_run_with_more_pages_than_allowed_never_advances_the_cursor(world):
    world.calendar.endless = True
    world.calendar.put(_event("a"))
    outcome = await _sync(world)
    assert (outcome["state"], outcome["reason"]) == ("failed", "calendar_sync_incomplete")
    assert len(world.calendar.requests) == MAX_PAGES and world.db.cursor()["sync_token"] is None


async def test_only_one_run_holds_a_cursor_and_an_abandoned_lease_is_taken_over(world):
    world.calendar.put(_event("a"))
    await world.service._claim(OWNER, "primary", "digest")
    assert (await _sync(world))["state"] == "busy"
    world.clock.now += LEASE + timedelta(seconds=1)
    assert (await _sync(world))["state"] == "ready"


async def test_a_different_google_login_never_inherits_the_previous_index(world):
    world.calendar.put(_event("a"), _event("b", hour=11))
    await _sync(world)
    world.calendar.events.clear()
    world.calendar.put(_event("z", hour=17))
    outcome = await world.service.sync(
        user_id=OWNER, binding=("owner", "calendar", "other-sub", "at", "g")
    )
    assert (outcome["state"], outcome["full"]) == ("ready", True)
    assert [r["event_id"] for r in world.db.rows()] == ["z"]


async def test_purge_forgets_this_account_and_leaves_others(world):
    world.calendar.put(_event("a"))
    await _sync(world)
    other = CalendarSyncService(calendar=_Calendar(), db=world.db, clock=world.clock)
    other.calendar.connections.account_id = "work"
    other.calendar.put(_event("w"))
    await other.sync(user_id=OWNER, binding=BINDING)
    await world.service.purge(OWNER)
    assert [r["account_id"] for r in world.db.rows()] == ["work"]
    assert [
        c["account_id"]
        for c in map(dict, world.db.conn.execute("SELECT * FROM calendar_sync_cursors"))
    ] == ["work"]


async def test_the_scheduler_refreshes_due_cursors_forgets_lost_grants_and_isolates_failures(world):
    world.calendar.put(_event("a"))
    await _sync(world)
    calendar = world.calendar

    async def binding(**_):
        return BINDING

    calendar.connections.read_grant_binding = binding
    calendar.put(_event("b", hour=11))
    skipped = await drain_due_cursors(
        db=world.db, service_for=lambda u, a: calendar, clock=world.clock
    )
    assert skipped == {"cursors": 0, "failed": 0, "forgotten": 0}, "attempted a moment ago"
    world.clock.now += timedelta(minutes=11)
    done = await drain_due_cursors(
        db=world.db, service_for=lambda u, a: calendar, clock=world.clock
    )
    assert done == {"cursors": 1, "failed": 0, "forgotten": 0}
    assert world.db.cursor()["change_seq"] == 2

    world.clock.now += timedelta(minutes=11)

    def broken(_user, _account):
        raise RuntimeError("no connection")

    assert (await drain_due_cursors(db=world.db, service_for=broken, clock=world.clock))[
        "failed"
    ] == 1

    async def lost(**_):
        return None

    calendar.connections.read_grant_binding = lost
    world.clock.now += timedelta(minutes=11)
    forgotten = await drain_due_cursors(
        db=world.db, service_for=lambda u, a: calendar, clock=world.clock
    )
    assert forgotten["forgotten"] == 1 and world.db.rows() == []


async def test_disconnecting_forgets_the_accounts_sync_data_and_a_failure_never_blocks_it(world):
    from hushh_mcp.services.google_connection_service import GoogleConnectionService

    world.calendar.put(_event("a"))
    await _sync(world)
    holder = SimpleNamespace(db=world.db)
    await GoogleConnectionService._forget_calendar_sync(holder, user_id=OWNER, account_id="default")
    assert world.db.rows() == [] and world.db.rows("calendar_sync_cursors") == []

    class _Broken:
        def execute_raw(self, *_args, **_kwargs):
            raise RuntimeError("database down")

    await GoogleConnectionService._forget_calendar_sync(
        SimpleNamespace(db=_Broken()), user_id=OWNER, account_id="default"
    )


def test_the_written_upsert_names_every_indexed_column_once_and_keeps_known_times():
    head, update = _UPSERT_EVENT.split(" DO UPDATE SET ")
    insert, conflict = head.split(" ON CONFLICT ")
    assert conflict == "(user_id, account_id, calendar_id, generation, event_id)"
    columns = insert.split("(", 1)[1].split(") VALUES", 1)[0].replace(" ", "").split(",")
    marks = insert.rsplit("VALUES (", 1)[1].rstrip(") ").replace(" ", "").split(",")
    fixed = ["user_id", "account_id", "calendar_id", "generation", "event_id", "change_seq"]
    assert columns[:6] == fixed and columns[6:] == list(_COLUMNS)
    assert [m.lstrip(":") for m in marks[:6]] == [
        "user_id",
        "account",
        "calendar_id",
        "generation",
        "event_id",
        "seq",
    ]
    assert [m.lstrip(":") for m in marks[6:]] == list(_COLUMNS)
    assigned = re.findall(r"(\w+) = ", update)
    assert assigned == ["change_seq", *_COLUMNS]
    for name in ("start_at", "end_at", "time_zone", "original_start"):
        assert f"{name} = COALESCE(excluded.{name}, calendar_event_index.{name})" in update
