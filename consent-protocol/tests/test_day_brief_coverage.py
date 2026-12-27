"""Coverage describes the data One actually saw, including the brief's own cap."""

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import tools
from hushh_mcp.one_adk import day_brief
from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

NOW = datetime(2026, 12, 25, 8, tzinfo=UTC)


def slot(n):
    start = NOW + timedelta(hours=n)
    return {
        "title": "Interview",
        "start": {"dateTime": start.isoformat()},
        "end": {"dateTime": (start + timedelta(minutes=25)).isoformat()},
        "ical_uid": f"private-{n}",
    }


async def brief(monkeypatch, **evidence):
    read = AsyncMock(return_value={"status": "ok", **evidence})
    monkeypatch.setattr(tools, "day_events", read)
    return await day_brief._calendar(SimpleNamespace(state={}), NOW)


@pytest.mark.parametrize("statuses", [[], ["partial"], ["partial", "unavailable"]])
async def test_missing_pages_are_not_failed_accounts(monkeypatch, statuses):
    result = await brief(
        monkeypatch, complete=False, accounts=[{"status": s} for s in statuses], events=[slot(1)]
    )
    assert result["status"] == "partly_checked"
    assert result["provider_incomplete"]
    assert result.get("calendars_truncated", 0) == statuses.count("partial")
    assert result.get("calendars_not_checked", 0) == statuses.count("unavailable")
    assert len(result["events"]) == 1


@pytest.mark.parametrize("n", [12, 13])
async def test_cap_after_filtering_and_deduplication(monkeypatch, n):
    events = [slot(i) for i in reversed(range(n))]
    events.extend([slot(1), dict(slot(13), self_response_status="declined"), slot(-1)])
    result = await brief(monkeypatch, complete=True, events=events)
    assert result["status"] == ("checked" if n == 12 else "partly_checked")
    assert len(result["events"]) == 12
    assert result.get("events_omitted", 0) == n - 12
    assert "provider_incomplete" not in result
    assert "private-" not in json.dumps(result)


async def test_distinct_interviews_survive_both_orders_without_ids_in_output(monkeypatch):
    a, b = slot(1), dict(slot(1), ical_uid="private-other")
    for events in ([a, b], [b, a]):
        result = await brief(monkeypatch, complete=True, events=events)
        assert [e["same_time_as"] for e in result["events"]] == [["Interview"], ["Interview"]]
        assert "private-" not in json.dumps(result)


@pytest.mark.parametrize(("count", "expected"), [(0, 0), (False, 1), (-1, 1), (None, 1)])
def test_schedule_card_after_projection(count, expected):
    events = [slot(1), slot(1)]
    for row in events:
        del row["ical_uid"]
    [card] = _enriched_tool_a2ui_surfaces(
        "calendar_events", {"status": "ok", "events": events, "schedule_conflict_count": count}
    )
    assert f'"label": "Conflicts", "value": "{expected}"' in json.dumps(card)


def test_day_playbook_fits_progressive_skill_budget():
    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills

    guide = next(s.instructions for s in load_one_domain_skills() if s.name == "how-to-help")
    assert len(guide) <= 6500
    assert "partly_checked" in guide and "voice" in guide.lower()


async def test_tomorrows_all_day_event_has_its_own_date_and_follows_todays_meetings(monkeypatch):
    tomorrow = {
        "title": "Office closed",
        "start": {"date": "2026-12-26"},
        "end": {"date": "2026-12-27"},
    }
    result = await brief(monkeypatch, events=[tomorrow, slot(18), slot(1)])
    assert [row["title"] for row in result["events"]] == ["Interview", "Office closed", "Interview"]
    assert result["events"][1]["time"] == "2026-12-26, all day"
    capped = await brief(monkeypatch, events=[tomorrow, *(slot(i) for i in range(12))])
    assert capped["events_omitted"] == 1
    assert all(row["title"] == "Interview" for row in capped["events"])


async def test_door_partial_coverage_and_row_cap_are_independent(monkeypatch):
    result = await brief(
        monkeypatch,
        coverage_complete=False,
        truncated=True,
        accounts=[{"status": "partial"}, {"status": "unavailable"}],
        events=[slot(i) for i in range(15)],
    )
    assert result["status"] == "partly_checked" and result["provider_incomplete"]
    assert result["events_omitted"] == 3
    assert result["calendars_not_checked"] == result["calendars_truncated"] == 1
