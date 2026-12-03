"""One reads the change feed: statuses and times only, refreshed first, and honest about gaps."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from hushh_mcp.agents.calendar import tools
from tests.services.test_calendar_sync import BINDING, _Calendar, _Db, _event

OWNER = "user-1"


class _Service(_Calendar):
    """Sync's fake Google, shaped like the calendar service One's read tools receive."""

    def __init__(self, db: _Db) -> None:
        super().__init__()
        self.db = db
        self.connections = SimpleNamespace(account_id="default", read_grant_binding=self._binding)

    async def _binding(self, **_: object) -> tuple[str, ...]:
        return BINDING


def _context(zone: str = "UTC") -> SimpleNamespace:
    return SimpleNamespace(
        state={"hussh:user_id": OWNER, "hussh:timezone": zone, "hussh:conversation_id": "c-1"}
    )


def _world(monkeypatch) -> _Service:
    service = _Service(_Db())
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: service)
    return service


def test_it_refreshes_the_feed_then_reports_statuses_and_times_without_content(monkeypatch) -> None:
    service = _world(monkeypatch)
    service.put(_event("a"), _event("b", hour=11))

    result = asyncio.run(tools.calendar_changes(_context()))

    assert result["status"] == "ok" and result["refreshed"] == "ready"
    assert result["change_seq"] == 1 and result["complete"] is True
    assert result["counts"] == {"confirmed": 2}
    assert result["window"] == {
        "start_at": "2030-10-14T10:00:00Z",
        "end_at": "2030-10-14T11:30:00Z",
    }
    assert {c["start_at"] for c in result["changes"]} == {
        "2030-10-14T10:00:00Z",
        "2030-10-14T11:00:00Z",
    }
    leaked = json.dumps(result)
    for secret in (
        "Secret title",
        "Secret description",
        "Secret place",
        "private@example.com",
        "calendar.google.com",
    ):
        assert secret not in leaked


def test_a_moved_meeting_shows_its_new_time_and_a_cancelled_one_keeps_the_time_it_had(
    monkeypatch,
) -> None:
    service = _world(monkeypatch)
    service.put(_event("a"), _event("b", hour=11))
    asyncio.run(tools.calendar_changes(_context()))
    moved = _event("a", hour=15)
    moved["etag"] = '"a-2"'
    service.put(moved)
    service.delete("b")

    result = asyncio.run(tools.calendar_changes(_context()))

    assert result["refreshed"] == "ready" and result["change_seq"] == 2
    by_status = {
        c["status"]: c for c in result["changes"] if c["start_at"] != "2030-10-14T10:00:00Z"
    }
    assert by_status["confirmed"]["start_at"] == "2030-10-14T15:00:00Z"
    assert by_status["cancelled"]["start_at"] == "2030-10-14T11:00:00Z"
    assert result["counts"]["cancelled"] == 1


def test_times_are_also_given_in_the_display_zone(monkeypatch) -> None:
    service = _world(monkeypatch)
    service.put(_event("a"))

    result = asyncio.run(tools.calendar_changes(_context("Asia/Kolkata"), time_zone="Asia/Kolkata"))

    assert result["changes"][0]["local_start_at"] == "2030-10-14T15:30:00+05:30"
    assert result["display_time_zone"] == "Asia/Kolkata"


def test_without_a_refresh_it_answers_from_the_record_and_never_calls_google(monkeypatch) -> None:
    service = _world(monkeypatch)
    service.put(_event("a"))
    asyncio.run(tools.calendar_changes(_context()))
    service.requests.clear()

    result = asyncio.run(tools.calendar_changes(_context(), refresh=False))

    assert service.requests == [] and result["refreshed"] == "skipped"
    assert result["change_seq"] == 1 and len(result["changes"]) == 1


def test_a_calendar_that_was_never_synced_reports_an_empty_feed(monkeypatch) -> None:
    _world(monkeypatch)

    result = asyncio.run(tools.calendar_changes(_context(), refresh=False))

    assert result["status"] == "ok" and result["change_seq"] == 0
    assert result["changes"] == [] and result["window"] is None


def test_a_busy_or_failed_refresh_still_answers_from_what_is_recorded_and_says_so(
    monkeypatch,
) -> None:
    service = _world(monkeypatch)
    service.put(_event("a"))
    asyncio.run(tools.calendar_changes(_context()))

    # Another run holds the cursor.
    far = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    service.db.conn.execute(
        "UPDATE calendar_sync_cursors SET state = 'syncing', lease_until = ?", (far,)
    )
    busy = asyncio.run(tools.calendar_changes(_context()))
    assert busy["refreshed"] == "busy" and len(busy["changes"]) == 1

    # The provider is down.
    service.db.conn.execute("UPDATE calendar_sync_cursors SET state = 'ready', lease_until = NULL")
    service.fail_on_page = 0
    failed = asyncio.run(tools.calendar_changes(_context()))
    assert failed["refreshed"] == "failed" and failed["status"] == "ok"
    assert len(failed["changes"]) == 1


def test_it_says_when_recent_runs_held_more_changes_than_it_returned(monkeypatch) -> None:
    service = _world(monkeypatch)
    service.put(*[_event(f"e{index}", hour=8 + index) for index in range(6)])

    result = asyncio.run(tools.calendar_changes(_context(), limit=3))

    assert len(result["changes"]) == 3
    assert result["complete"] is False and result["earlier_changes"] is False


def test_it_says_when_older_runs_exist_beyond_the_window_it_looked_at(monkeypatch) -> None:
    service = _world(monkeypatch)
    service.put(_event("first"))
    asyncio.run(tools.calendar_changes(_context()))
    for index in range(4):
        service.put(_event(f"x{index}", hour=9 + index))
        asyncio.run(tools.calendar_changes(_context()))

    result = asyncio.run(tools.calendar_changes(_context(), limit=3, refresh=False))

    assert result["complete"] is True and result["earlier_changes"] is True
    assert len(result["changes"]) == 3


def test_a_hosted_pod_answers_only_from_its_owner_cloud_agent(monkeypatch) -> None:
    _world(monkeypatch)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: True
    )

    result = asyncio.run(tools.calendar_changes(_context()))

    assert result["status"] == "unavailable" and "owner-cloud" in result["message"]
