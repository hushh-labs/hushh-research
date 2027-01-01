"""Decline and offer a time with a hold: the hold comes first, the decline and Mail follow."""

from __future__ import annotations

import asyncio
import copy
import json
import re
import sqlite3
import threading
from datetime import UTC, datetime
from types import SimpleNamespace
from urllib.parse import unquote

import pytest

from hushh_mcp.runtime_settings import clear_runtime_settings_caches
from hushh_mcp.services.calendar_holds import CalendarHoldService
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

BINDING = ("owner", "calendar", "provider-sub", "connected-at", "grant-generation")
SCHEMA = """
CREATE TABLE calendar_attendance_reviews (
  review_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'prepared',
  result_json TEXT, expires_at TEXT NOT NULL, created_at TEXT
);
CREATE TABLE calendar_holds (
  hold_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL, provider_event_id TEXT NOT NULL, source_calendar_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL, organizer_hash TEXT NOT NULL, start_at TEXT NOT NULL,
  end_at TEXT NOT NULL, review_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'creating',
  state_reason TEXT, confirmed_event_id TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, settled_at TEXT, UNIQUE (user_id, review_id)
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
    """Both ledgers on SQLite; NOW() and jsonb are the only Postgres words they use."""

    def __init__(self) -> None:
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.create_function("NOW", 0, lambda: datetime.now(UTC).isoformat())
        self.lock = threading.Lock()

    def execute_raw(self, sql: str, params: dict[str, object]) -> SimpleNamespace:
        bound = {k: _bind(v) for k, v in params.items()}
        with self.lock:
            cursor = self.conn.execute(_as_sqlite(sql.replace("AS jsonb", "AS TEXT")), bound)
            rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
            self.conn.commit()
        return SimpleNamespace(data=rows)

    def holds(self) -> list[dict[str, object]]:
        return [dict(r) for r in self.conn.execute("SELECT * FROM calendar_holds")]


class _Connections:
    account_id = "default"

    async def read_calendar_grant_identity(self, **_: object):
        from hushh_mcp.services.google_calendar_meeting_grant import CalendarGrantIdentity

        return CalendarGrantIdentity(
            user_id="owner", account_id="default", provider_subject="provider-sub", binding=BINDING
        )

    async def status(self, **_: object) -> dict[str, object]:
        return {"google_email": "owner@example.com", "connected": True, "access_level": "manage"}

    async def read_grant_binding(self, **_: object) -> tuple[str, ...]:
        return BINDING


class _Calendar:
    _merged_busy_intervals = GoogleCalendarService._merged_busy_intervals
    _reject_new_conflicts = staticmethod(GoogleCalendarService._reject_new_conflicts)

    def __init__(self) -> None:
        self.connections = _Connections()
        self.calls: list[dict[str, object]] = []
        self.refuse: dict[str, Exception] = {}
        self.busy: list[dict[str, str]] = []
        self.events: dict[str, dict[str, object]] = {
            "event/id": {
                "id": "event/id",
                "etag": '"reviewed"',
                "summary": "Partner meeting",
                "status": "confirmed",
                "organizer": {"email": "organizer@example.com"},
                "start": {"dateTime": "2030-10-14T10:00:00Z"},
                "end": {"dateTime": "2030-10-14T11:00:00Z"},
                "attendees": [
                    {
                        "email": "organizer@example.com",
                        "organizer": True,
                        "responseStatus": "accepted",
                    },
                    {"email": "owner@example.com", "self": True, "responseStatus": "needsAction"},
                ],
            }
        }

    async def _check_read_binding(self, user_id: str, binding: tuple[str, ...]) -> None:
        if binding != BINDING:
            raise GoogleConnectionError("Calendar connection changed", status_code=409)

    async def _request(self, **kwargs: object) -> dict[str, object]:
        self.calls.append(copy.deepcopy(kwargs))
        method = str(kwargs["method"])
        if method in self.refuse:
            raise self.refuse[method]
        match = re.fullmatch(r"/calendars/[^/]+/events(?:/([^/]+))?", str(kwargs["path"]))
        assert match, kwargs["path"]
        event_id = unquote(match.group(1)) if match.group(1) else None
        if method == "POST":
            event = copy.deepcopy(kwargs["payload"])
            self.events[str(event["id"])] = event
            return copy.deepcopy(event)
        if event_id not in self.events:
            raise GoogleConnectionError(
                "Calendar event was not found", status_code=404, reason_code="calendar_not_found"
            )
        if method == "DELETE":
            del self.events[event_id]
            return {}
        if method == "PATCH":
            self.events[event_id]["attendees"][1].update(kwargs["payload"]["attendees"][0])
        return copy.deepcopy(self.events[event_id])

    async def freebusy(self, **kwargs: object) -> dict[str, object]:
        return {"calendars": {"primary": {"busy": self.busy}}}

    def order(self) -> list[str]:
        return [
            str(call["method"])
            for call in self.calls
            if call["method"] in {"POST", "PATCH", "DELETE"}
        ]


class _Mail:
    def __init__(self) -> None:
        self.sends: list[dict[str, object]] = []
        self.gmail_service = SimpleNamespace(send_grant_identity=self._sender)

    async def _sender(self, **_: object):
        return {
            "google_sub": "provider-sub",
            "grant_generation": 1,
            "account_label": "Connected Mail",
        }

    async def prepare(self, **kwargs: object) -> dict[str, object]:
        self.drafts = copy.deepcopy(kwargs)
        return {
            "action_id": "mail-review",
            "sender_token": "sender-token",
            "sender_label": "Connected Mail",
        }

    async def execute(self, **kwargs: object) -> dict[str, object]:
        self.sends.append(copy.deepcopy(kwargs))
        return {"state": "sent"}


@pytest.fixture
def flow(monkeypatch):
    calendar, db, mail = _Calendar(), _Db(), _Mail()
    service = CalendarScheduleService(calendar=calendar, db=db, mail=mail)
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://one.example.com")
    clear_runtime_settings_caches()

    async def inventory(*_args, **_kwargs):
        return [{"id": "primary", "primary": True}]

    monkeypatch.setattr(service, "_included_calendars", inventory)
    return SimpleNamespace(service=service, calendar=calendar, db=db, mail=mail)


def _review(flow, **overrides):
    values = dict(
        user_id="owner",
        event_id="event/id",
        offer_times=True,
        exact_time=True,
        send_message=True,
        message="Please move our call.",
        date="2030-10-15",
        time_zone="Asia/Kolkata",
        start_time="10:00",
        end_time="10:30",
        hold=True,
    )
    return asyncio.run(flow.service.review(**{**values, **overrides}))


def _confirm(flow, review):
    return asyncio.run(
        flow.service.confirm(
            user_id="owner", review_id=review["review_id"], review_token=review["review_token"]
        )
    )


def test_the_hold_is_reserved_before_the_decline_and_the_organizer_hears_about_it_once(flow):
    review = _review(flow)
    assert review["hold"] == {"hours": 24} and "holding this time for 24 hours" in review["message"]
    assert not flow.calendar.order(), "reviewing changes nothing"
    result = _confirm(flow, review)
    assert flow.calendar.order() == ["POST", "PATCH"], "reserve first, then decline"
    assert (result["calendar"], result["email"]) == ("declined", "sent")
    assert (
        result["hold"]["state"] == "active" and result["hold"]["start_at"] == "2030-10-15T04:30:00Z"
    )
    (hold,) = flow.db.holds()
    assert hold["state"] == "active" and hold["source_event_id"] == "event/id"
    post = next(call for call in flow.calendar.calls if call["method"] == "POST")
    assert post["params"] == {"sendUpdates": "none"} and "attendees" not in post["payload"]
    assert len(flow.mail.sends) == 1
    assert _confirm(flow, review) == result, "a replay settles to the same answer"
    assert flow.calendar.order() == ["POST", "PATCH"] and len(flow.mail.sends) == 1


def test_a_hold_that_cannot_be_placed_stops_everything_before_any_decline_or_mail(flow):
    flow.calendar.refuse["POST"] = GoogleConnectionError(
        "no", status_code=403, reason_code="calendar_permission_required"
    )
    result = _confirm(flow, _review(flow))
    assert result["calendar"] == "failed" and result["email"] == "not_sent"
    assert "nothing was declined or sent" in result["calendar_error"]
    assert result["hold"]["state"] == "failed"
    assert flow.calendar.order() == ["POST"] and not flow.mail.sends
    assert flow.calendar.events["event/id"]["attendees"][1]["responseStatus"] == "needsAction"


def test_a_decline_that_definitely_did_not_happen_gives_the_time_back(flow):
    flow.calendar.refuse["PATCH"] = GoogleConnectionError(
        "no", status_code=403, reason_code="calendar_permission_required"
    )
    result = _confirm(flow, _review(flow))
    assert result["calendar"] == "failed" and not flow.mail.sends
    assert (result["hold"]["state"], result["hold"]["reason"]) == ("released", "not_declined")
    assert flow.calendar.order() == ["POST", "PATCH", "DELETE"]
    assert not [key for key in flow.calendar.events if key != "event/id"]


def test_a_decline_whose_outcome_is_unknown_keeps_the_hold_instead_of_guessing(flow):
    flow.calendar.refuse["PATCH"] = GoogleConnectionError(
        "down", status_code=503, reason_code="calendar_unavailable"
    )
    result = _confirm(flow, _review(flow))
    assert result["calendar"] == "unknown" and not flow.mail.sends
    assert result["hold"]["state"] == "active"
    assert "DELETE" not in flow.calendar.order()


def test_a_hold_is_only_offered_with_one_exact_free_time_and_a_decline(flow):
    for overrides in ({"exact_time": False}, {"offer_times": False}, {"mail_only_retry": True}):
        with pytest.raises(GoogleConnectionError):
            _review(flow, **overrides)
    flow.calendar.busy = [{"start": "2030-10-15T04:30:00Z", "end": "2030-10-15T05:00:00Z"}]
    with pytest.raises(GoogleConnectionError) as busy:
        _review(flow)
    assert busy.value.reason_code == "calendar_hold_conflict" and busy.value.status_code == 409
    assert not flow.calendar.order() and not flow.db.holds()


def test_without_a_hold_the_offer_is_exactly_what_it_was(flow):
    review = _review(flow, hold=False)
    assert "hold" not in review and "holding" not in review["message"]
    result = _confirm(flow, review)
    assert "hold" not in result and flow.calendar.order() == ["PATCH"] and not flow.db.holds()


def test_switching_new_holds_off_refuses_a_hold_at_review_and_changes_nothing(flow, monkeypatch):
    monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", "false")
    with pytest.raises(GoogleConnectionError) as refused:
        _review(flow)
    assert (
        refused.value.reason_code == "calendar_hold_unavailable"
        and refused.value.status_code == 409
    )
    assert not flow.calendar.order() and not flow.db.holds()
    plain = _review(flow, hold=False)  # the same offer without a hold still works
    assert "hold" not in plain and _confirm(flow, plain)["calendar"] == "declined"


def test_a_hold_switched_off_after_review_stops_before_any_decline_or_mail(flow, monkeypatch):
    review = _review(flow)
    monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", "off")
    result = _confirm(flow, review)
    assert result["calendar"] == "failed" and result["email"] == "not_sent"
    assert "nothing was declined or sent" in result["calendar_error"]
    assert not flow.calendar.order() and not flow.mail.sends and not flow.db.holds()
    assert flow.calendar.events["event/id"]["attendees"][1]["responseStatus"] == "needsAction"


def test_switching_holds_off_never_stops_cleanup_of_holds_already_placed(flow, monkeypatch):
    from datetime import timedelta

    other = copy.deepcopy(flow.calendar.events["event/id"])
    other["id"] = "another"
    flow.calendar.events["another"] = other
    placed = _confirm(flow, _review(flow))["hold"]
    second = _confirm(flow, _review(flow, event_id="another", date="2030-10-16"))["hold"]
    assert {placed["state"], second["state"]} == {"active"}
    monkeypatch.setenv("CALENDAR_HOLDS_ENABLED", "false")

    def service(hours: int = 0) -> CalendarHoldService:
        return CalendarHoldService(
            calendar=flow.calendar,
            db=flow.db,
            clock=lambda: datetime.now(UTC) + timedelta(hours=hours),
        )

    released = asyncio.run(
        service().release(
            user_id="owner", hold_id=placed["hold_id"], reason="withdrawn", binding=BINDING
        )
    )
    assert released["state"] == "released" and placed["hold_id"] not in flow.calendar.events
    asyncio.run(service(25).reconcile(user_id="owner", binding=BINDING))
    states = {row["hold_id"]: row["state"] for row in flow.db.holds()}
    assert states[second["hold_id"]] == "expired" and second["hold_id"] not in flow.calendar.events
