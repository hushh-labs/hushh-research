"""Offer-and-hold: a hold is one private busy event, acknowledged before it is reported."""

from __future__ import annotations

import copy
import json
import re
import sqlite3
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote

import pytest

from hushh_mcp.services.calendar_holds import (
    CalendarHoldService,
    drain_due_holds,
    hold_hours,
    hold_identity,
    organizer_digest,
)
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

MIGRATION = Path(__file__).parents[2] / "db" / "migrations" / "473_calendar_holds.sql"
OWNER = "owner"
ORGANIZER = "Organizer@Example.com"
START = "2030-10-14T10:00:00Z"
END = "2030-10-14T10:30:00Z"
# Same columns and constraints as the Postgres migration, in SQLite's types.
SCHEMA = """
CREATE TABLE calendar_holds (
  hold_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL, provider_event_id TEXT NOT NULL, source_calendar_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL, organizer_hash TEXT NOT NULL, start_at TEXT NOT NULL,
  end_at TEXT NOT NULL, review_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'creating'
    CHECK (state IN ('creating','active','releasing','uncertain','released','expired','confirmed','failed')),
  state_reason TEXT, confirmed_event_id TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, settled_at TEXT, CHECK (end_at > start_at), UNIQUE (user_id, review_id)
);
"""


_ANY_ARRAY = re.compile(r"=\s*ANY\(CAST\(:(\w+) AS TEXT\[\]\)\)")


def _as_sqlite(sql: str) -> str:
    """Postgres `= ANY(CAST(:x AS TEXT[]))` as SQLite's membership test over a JSON array."""
    return _ANY_ARRAY.sub(r"IN (SELECT value FROM json_each(:\1))", sql)


def _bind(value: object) -> object:
    if isinstance(value, datetime):
        return value.isoformat()
    return json.dumps(value) if isinstance(value, (list, tuple)) else value


class _Db:
    def __init__(self) -> None:
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.lock = threading.Lock()

    def execute_raw(self, sql: str, params: dict[str, object]) -> SimpleNamespace:
        bound = {k: _bind(v) for k, v in params.items()}
        with self.lock:
            cursor = self.conn.execute(_as_sqlite(sql), bound)
            rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
            self.conn.commit()
        return SimpleNamespace(data=rows)

    def row(self, hold_id: str) -> dict[str, object]:
        return dict(
            self.conn.execute(
                "SELECT * FROM calendar_holds WHERE hold_id = ?", (hold_id,)
            ).fetchone()
        )


class _Clock:
    def __init__(self) -> None:
        self.now = datetime(2030, 10, 10, 9, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now


def _missing() -> GoogleConnectionError:
    return GoogleConnectionError(
        "Calendar event was not found", status_code=404, reason_code="calendar_not_found"
    )


def _refusal(reason: str, status: int = 403) -> GoogleConnectionError:
    return GoogleConnectionError("refused", status_code=status, reason_code=reason)


class _Calendar:
    """A Calendar that keeps events, rejects duplicate ids and can be told to fail."""

    def __init__(self, account_id: str = "default") -> None:
        self.connections = SimpleNamespace(account_id=account_id)
        self.events: dict[tuple[str, str], dict[str, object]] = {}
        self.calls: list[dict[str, object]] = []
        self.failures: dict[str, list[Exception]] = {}
        self.invitations: list[dict[str, object]] = []

    def held(self) -> dict[tuple[str, str], dict[str, object]]:
        """Events created as holds; the invitation they were offered against is not one."""
        return {key: value for key, value in self.events.items() if key[1] != "original"}

    def fail(self, method: str, *errors: Exception) -> None:
        self.failures[method] = list(errors)

    @staticmethod
    def _target(path: str) -> tuple[str, str | None]:
        match = re.fullmatch(r"/calendars/([^/]+)/events(?:/([^/]+))?", path)
        assert match, path
        return unquote(match.group(1)), unquote(match.group(2)) if match.group(2) else None

    async def _request(self, **kwargs: object) -> dict[str, object]:
        self.calls.append(copy.deepcopy(kwargs))
        method = str(kwargs["method"])
        queue = self.failures.get(method)
        if queue:
            raise queue.pop(0)
        calendar, event_id = self._target(str(kwargs["path"]))
        if method == "POST":
            payload = copy.deepcopy(kwargs["payload"])
            key = (calendar, str(payload["id"]))
            if key in self.events:
                raise _refusal("calendar_event_exists", 409)
            self.events[key] = payload
            return copy.deepcopy(payload)
        key = (calendar, str(event_id))
        if key not in self.events:
            raise _missing()
        if method == "DELETE":
            del self.events[key]
            return {}
        return copy.deepcopy(self.events[key])

    async def list_events(self, **kwargs: object) -> dict[str, object]:
        self.calls.append({"method": "LIST", **kwargs})
        return {"events": copy.deepcopy(self.invitations)}

    def writes(self, method: str) -> list[dict[str, object]]:
        return [call for call in self.calls if call["method"] == method]


@pytest.fixture
def world():
    db, clock, calendar = _Db(), _Clock(), _Calendar()
    service = CalendarHoldService(calendar=calendar, db=db, clock=clock)
    return SimpleNamespace(db=db, clock=clock, calendar=calendar, service=service)


async def _hold(world, review_id: str = "review-1", **overrides):
    # The invitation this hold was offered against is still on the owner's calendar.
    world.calendar.events.setdefault(
        ("primary", "original"), {"id": "original", "status": "confirmed"}
    )
    values = dict(
        user_id=OWNER,
        review_id=review_id,
        binding=("b",),
        source_calendar_id="primary",
        source_event_id="original",
        title="Partner  meeting",
        organizer_email=ORGANIZER,
        start_at=START,
        end_at=END,
        time_zone="UTC",
    )
    return await world.service.create(**{**values, **overrides})


def _invitation(**overrides):
    event = {
        "id": "new-meeting",
        "status": "confirmed",
        "organizer": {"email": ORGANIZER.lower()},
        "start": {"dateTime": START},
        "end": {"dateTime": END},
        "attendees": [{"email": "owner@example.com", "self": True, "response_status": "accepted"}],
    }
    return {**event, **overrides}


async def test_a_hold_is_one_private_busy_event_without_guests_and_is_reported_only_once_acknowledged(
    world,
):
    hold = await _hold(world)
    assert hold["state"] == "active" and hold["calendar_id"] == "primary"
    assert hold["expires_at"] == "2030-10-11T09:00:00Z", "visible 24 hour default"
    (post,) = world.calendar.writes("POST")
    assert post["access"] == "manage" and post["params"] == {"sendUpdates": "none"}
    payload = post["payload"]
    assert payload["id"] == hold["hold_id"] == hold_identity(OWNER, "default", "review-1")
    assert re.fullmatch(r"[a-v0-9]{32}", payload["id"]), "a valid Google event id"
    assert payload["visibility"] == "private" and payload["transparency"] == "opaque"
    assert "attendees" not in payload and payload["reminders"] == {
        "useDefault": False,
        "overrides": [],
    }
    assert payload["summary"] == "Hold: Partner meeting"
    assert payload["extendedProperties"]["private"] == {"hushhHold": hold["hold_id"]}
    row = world.db.row(hold["hold_id"])
    assert (
        row["organizer_hash"] == organizer_digest(ORGANIZER)
        and ORGANIZER.lower() not in str(row).lower()
    )
    assert set(hold) == {
        "hold_id",
        "invitation",
        "state",
        "reason",
        "calendar_id",
        "start_at",
        "end_at",
        "expires_at",
    }
    # The owner's own invitation is named so the screen can show which reply is waiting.
    assert hold["invitation"] == {"calendar_id": "primary", "event_id": "original"}


async def test_confirming_the_same_review_twice_never_makes_a_second_hold(world):
    first = await _hold(world)
    second = await _hold(world)
    assert second == first
    assert len(world.calendar.writes("POST")) == 1 and len(world.calendar.held()) == 1


async def test_a_provider_refusal_is_a_failed_hold_and_is_never_retried_by_a_replay(world):
    world.calendar.fail("POST", _refusal("calendar_permission_required"))
    failed = await _hold(world)
    assert failed["state"] == "failed" and failed["reason"] == "calendar_permission_required"
    assert await _hold(world) == failed
    assert len(world.calendar.writes("POST")) == 1 and not world.calendar.held()


async def test_an_unanswered_create_is_uncertain_and_is_settled_by_reading_not_by_creating_again(
    world,
):
    world.calendar.fail("POST", _refusal("calendar_unavailable", 503))
    uncertain = await _hold(world)
    assert uncertain["state"] == "uncertain"
    # The request actually landed at Google after the timeout.
    world.calendar.events[("primary", uncertain["hold_id"])] = {
        "id": uncertain["hold_id"],
        "status": "confirmed",
        "start": {"dateTime": START},
        "end": {"dateTime": END},
        "extendedProperties": {"private": {"hushhHold": uncertain["hold_id"]}},
    }
    settled = await _hold(world)
    assert settled["state"] == "active"
    assert len(world.calendar.writes("POST")) == 1


async def test_an_uncertain_create_that_never_landed_fails_only_after_the_grace_period(world):
    world.calendar.fail("POST", _refusal("calendar_timeout", 504))
    uncertain = await _hold(world)
    await world.service.reconcile(user_id=OWNER, binding=("b",))
    assert world.db.row(uncertain["hold_id"])["state"] == "uncertain", (
        "a late create may still land"
    )
    world.clock.now += timedelta(minutes=3)
    await world.service.reconcile(user_id=OWNER, binding=("b",))
    row = world.db.row(uncertain["hold_id"])
    assert (row["state"], row["state_reason"]) == ("failed", "not_created")


async def test_a_duplicate_answer_for_this_hold_is_an_acknowledgement_and_for_another_event_a_failure(
    world,
):
    mine = hold_identity(OWNER, "default", "review-1")
    world.calendar.fail("POST", _refusal("calendar_event_exists", 409))
    world.calendar.events[("primary", mine)] = {
        "id": mine,
        "status": "confirmed",
        "start": {"dateTime": START},
        "end": {"dateTime": END},
        "extendedProperties": {"private": {"hushhHold": mine}},
    }
    assert (await _hold(world))["state"] == "active"
    other = hold_identity(OWNER, "default", "review-2")
    world.calendar.fail("POST", _refusal("calendar_event_exists", 409))
    world.calendar.events[("primary", other)] = {
        "id": other,
        "status": "confirmed",
        "start": {"dateTime": START},
        "end": {"dateTime": END},
    }
    failed = await _hold(world, review_id="review-2")
    assert (failed["state"], failed["reason"]) == ("failed", "event_id_in_use")


async def test_an_answer_that_is_not_exactly_the_hold_is_not_reported_as_one(world):
    original = world.calendar._request

    async def wrong_time(**kwargs):
        result = await original(**kwargs)
        if kwargs["method"] == "POST":
            result["end"] = {"dateTime": "2030-10-14T11:00:00Z"}
        return result

    world.calendar._request = wrong_time
    assert (await _hold(world))["state"] == "uncertain"


async def test_an_answer_that_has_guests_is_never_reported_as_a_hold(world):
    original = world.calendar._request

    async def with_guest(**kwargs):
        result = await original(**kwargs)
        if kwargs["method"] == "POST":
            result["attendees"] = [{"email": "someone@example.com"}]
        return result

    world.calendar._request = with_guest
    assert (await _hold(world))["state"] == "uncertain"


async def test_withdrawing_removes_the_event_without_notifying_anyone_and_a_replay_does_nothing(
    world,
):
    hold = await _hold(world)
    released = await world.service.release(
        user_id=OWNER, hold_id=hold["hold_id"], reason="withdrawn", binding=("b",)
    )
    assert (released["state"], released["reason"]) == ("released", "withdrawn")
    (delete,) = world.calendar.writes("DELETE")
    assert delete["params"] == {"sendUpdates": "none"} and not world.calendar.held()
    again = await world.service.release(
        user_id=OWNER, hold_id=hold["hold_id"], reason="withdrawn", binding=("b",)
    )
    assert again["state"] == "released" and len(world.calendar.writes("DELETE")) == 1


async def test_a_hold_google_already_lost_is_released_and_one_it_cannot_remove_stays_visible(world):
    gone = await _hold(world, review_id="review-1")
    del world.calendar.events[("primary", gone["hold_id"])]
    assert (
        await world.service.release(user_id=OWNER, hold_id=gone["hold_id"], reason="withdrawn")
    )["state"] == "released"
    stuck = await _hold(world, review_id="review-2")
    world.calendar.fail("DELETE", _refusal("calendar_unavailable", 503))
    pending = await world.service.release(
        user_id=OWNER, hold_id=stuck["hold_id"], reason="withdrawn"
    )
    assert pending["state"] == "releasing", "never shown as released while the event still exists"
    assert ("primary", stuck["hold_id"]) in world.calendar.events
    await world.service.reconcile(user_id=OWNER)
    assert world.db.row(stuck["hold_id"])["state"] == "released" and not world.calendar.held()


async def test_a_lost_grant_leaves_the_hold_visible_instead_of_pretending_it_was_removed(world):
    hold = await _hold(world)
    world.calendar.fail("GET", _refusal("calendar_reauthorization_required", 401))
    result = await world.service.release(user_id=OWNER, hold_id=hold["hold_id"], reason="withdrawn")
    assert (result["state"], result["reason"]) == ("uncertain", "grant_unavailable")
    assert ("primary", hold["hold_id"]) in world.calendar.events


async def test_release_never_deletes_an_event_that_is_not_this_hold(world):
    hold = await _hold(world)
    world.calendar.events[("primary", hold["hold_id"])]["extendedProperties"] = {"private": {}}
    result = await world.service.release(user_id=OWNER, hold_id=hold["hold_id"], reason="withdrawn")
    assert (result["state"], result["reason"]) == ("released", "not_this_hold")
    assert not world.calendar.writes("DELETE") and world.calendar.held()


async def test_an_owner_cannot_release_another_owners_or_account_holds(world):
    hold = await _hold(world)
    with pytest.raises(GoogleConnectionError):
        await world.service.release(
            user_id="someone-else", hold_id=hold["hold_id"], reason="withdrawn"
        )
    other_account = CalendarHoldService(calendar=_Calendar("work"), db=world.db, clock=world.clock)
    with pytest.raises(GoogleConnectionError):
        await other_account.release(user_id=OWNER, hold_id=hold["hold_id"], reason="withdrawn")
    assert world.db.row(hold["hold_id"])["state"] == "active"


async def test_an_expired_hold_is_removed_when_the_owner_next_looks_and_by_the_scheduler(world):
    first = await _hold(world, review_id="review-1")
    world.clock.now += timedelta(hours=23)
    assert [item["state"] for item in await world.service.reconcile(user_id=OWNER)] == ["active"]
    world.clock.now += timedelta(hours=2)
    assert await world.service.reconcile(user_id=OWNER) == []
    row = world.db.row(first["hold_id"])
    assert (row["state"], row["state_reason"]) == (
        "expired",
        "expired",
    ) and not world.calendar.held()
    second = await _hold(world, review_id="review-2")
    world.clock.now += timedelta(hours=25)
    counts = await drain_due_holds(
        db=world.db, service_for=lambda user, account: world.calendar, clock=world.clock
    )
    assert counts == {"owners": 1, "failed": 0}
    assert world.db.row(second["hold_id"])["state"] == "expired"


async def test_one_owners_failure_does_not_stop_the_scheduler_for_the_others(world):
    await _hold(world, review_id="review-1")
    mine = CalendarHoldService(calendar=world.calendar, db=world.db, clock=world.clock)
    other = await mine.create(
        user_id="second-owner",
        review_id="review-9",
        binding=None,
        source_calendar_id="primary",
        source_event_id="e",
        title="t",
        organizer_email=ORGANIZER,
        start_at=START,
        end_at=END,
        time_zone="UTC",
    )
    world.clock.now += timedelta(hours=30)

    def service_for(user: str, _account: str):
        if user == OWNER:
            raise RuntimeError("no connection")
        return world.calendar

    counts = await drain_due_holds(db=world.db, service_for=service_for, clock=world.clock)
    assert counts == {"owners": 2, "failed": 1}
    assert world.db.row(other["hold_id"])["state"] == "expired"


async def test_the_organizers_own_accepted_invitation_for_exactly_that_time_confirms_and_clears_the_hold(
    world,
):
    hold = await _hold(world)
    world.calendar.events[("primary", "original")] = {"id": "original", "status": "confirmed"}
    world.calendar.invitations = [
        _invitation(
            attendees=[{"email": "o@example.com", "self": True, "response_status": "needsAction"}]
        )
    ]
    assert [item["state"] for item in await world.service.reconcile(user_id=OWNER)] == ["active"], (
        "not yet accepted"
    )
    world.calendar.invitations = [_invitation()]
    assert await world.service.reconcile(user_id=OWNER) == []
    row = world.db.row(hold["hold_id"])
    assert (row["state"], row["confirmed_event_id"]) == ("confirmed", "new-meeting")
    assert not world.calendar.events.get(("primary", hold["hold_id"])), (
        "exactly one meeting remains"
    )


@pytest.mark.parametrize(
    "change",
    [
        {"organizer": {"email": "someone.else@example.com"}},
        {"start": {"dateTime": "2030-10-14T10:15:00Z"}},
        {"end": {"dateTime": "2030-10-14T11:00:00Z"}},
        {"status": "cancelled"},
        {"id": "hold-itself"},
    ],
)
async def test_nothing_else_confirms_a_hold(world, change):
    hold = await _hold(world)
    world.calendar.events[("primary", "original")] = {"id": "original", "status": "confirmed"}
    world.calendar.invitations = [
        _invitation(**({"id": hold["hold_id"]} if change == {"id": "hold-itself"} else change))
    ]
    assert [item["state"] for item in await world.service.reconcile(user_id=OWNER)] == ["active"]


async def test_the_organizer_cancelling_the_original_invitation_releases_the_hold(world):
    hold = await _hold(world)
    world.calendar.events[("primary", "original")] = {"id": "original", "status": "cancelled"}
    assert await world.service.reconcile(user_id=OWNER) == []
    assert world.db.row(hold["hold_id"])["state_reason"] == "organizer_cancelled"
    assert not world.calendar.events.get(("primary", hold["hold_id"]))


def test_the_hold_length_is_configurable_and_defaults_to_twenty_four_hours(monkeypatch):
    monkeypatch.delenv("CALENDAR_HOLD_HOURS", raising=False)
    assert hold_hours() == 24
    for value, expected in (("48", 48), ("0", 24), ("500", 24), ("abc", 24)):
        monkeypatch.setenv("CALENDAR_HOLD_HOURS", value)
        assert hold_hours() == expected


def test_the_test_schema_matches_the_migration_column_for_column():
    sql = MIGRATION.read_text()
    body = sql[sql.index("CREATE TABLE") : sql.index(");")]
    migration = {m.group(1) for m in re.finditer(r"^\s{2}([a-z_]+) [A-Z]", body, re.MULTILINE)}
    fake = {m.group(1) for m in re.finditer(r"(?:^|[,(])\s*([a-z_]+) TEXT", SCHEMA)}
    assert migration == fake
    assert "UNIQUE (user_id, review_id)" in sql and "ON DELETE CASCADE" in sql


async def test_a_confirmation_that_arrives_after_expiry_changes_nothing(world):
    hold = await _hold(world)
    world.clock.now += timedelta(hours=25)
    await world.service.reconcile(user_id=OWNER)
    assert world.db.row(hold["hold_id"])["state"] == "expired"
    removed = len(world.calendar.writes("DELETE"))

    world.calendar.invitations = [_invitation()]  # the organizer answers a day late
    for _ in range(2):
        await world.service.reconcile(user_id=OWNER)

    row = world.db.row(hold["hold_id"])
    assert row["state"] == "expired" and row["confirmed_event_id"] is None
    assert len(world.calendar.writes("DELETE")) == removed, "nothing is removed or created twice"
    assert len(world.calendar.writes("POST")) == 1


def test_new_holds_can_be_switched_off_by_name_and_only_by_a_clear_off_value(monkeypatch):
    from hushh_mcp.services.calendar_holds import holds_enabled

    monkeypatch.delenv("CALENDAR_HOLDS_ENABLED", raising=False)
    assert holds_enabled() is True
    for off in ("0", "false", "FALSE", "off", " no "):
        monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", off)
        assert holds_enabled() is False, off
    for other in ("1", "true", "yes", "maybe", ""):
        monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", other)
        assert holds_enabled() is True, other
