"""Synthetic Calendar/Meet/Drive authority and selected-day regression tests."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Response

from api.routes.one import calendar_workspace
from hushh_mcp.services import calendar_meeting_artifacts as artifacts_module
from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService, local_day_window
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import (
    CalendarGrantIdentity,
    GoogleConnectionError,
)
from tests.helpers.calendar_meeting_artifact_fixtures import freeze_meeting_clock

BINDING = ("owner", "calendar", "google-subject", "stamp", "generation", "revision")
GRANT = CalendarGrantIdentity("owner", "default", "google-subject", BINDING)
EVENT = {
    "id": "event",
    "summary": "Review",
    "iCalUID": "review-uid",
    "start": {"dateTime": "2026-10-14T10:00:00Z"},
    "end": {"dateTime": "2026-10-14T11:00:00Z"},
    "conferenceData": {
        "conferenceId": "abc-defg-hij",
        "conferenceSolution": {"key": {"type": "hangoutsMeet"}},
    },
}
RECORD = {
    "name": "conferenceRecords/a",
    "startTime": "2026-10-14T10:05:00Z",
    "endTime": "2026-10-14T10:55:00Z",
}


def setup(account_id="default"):
    grant = CalendarGrantIdentity("owner", account_id, "google-subject", BINDING)
    calendar = SimpleNamespace(
        connections=SimpleNamespace(
            read_calendar_grant_identity=AsyncMock(return_value=grant),
            access_token=AsyncMock(return_value="synthetic-token"),
            status=AsyncMock(return_value={"google_email": "selected@example.test"}),
        ),
        _check_read_binding=AsyncMock(),
        _event_summary=GoogleCalendarService._event_summary,
        _request=AsyncMock(return_value=EVENT),
        list_events=AsyncMock(return_value={"events": [], "next_page_token": None}),
    )
    schedule = SimpleNamespace(
        calendar=calendar,
        _read_binding=AsyncMock(return_value=BINDING),
        _included_calendars=AsyncMock(return_value=[{"id": "primary", "access_role": "owner"}]),
        _seal=CalendarScheduleService._seal,
        _open=CalendarScheduleService._open,
    )
    insights = CalendarInsightsService(schedule, account_id=account_id)
    insights.events = AsyncMock(
        return_value=(
            [{**GoogleCalendarService._event_summary(EVENT), "calendar_id": "primary"}],
            True,
        )
    )
    drive = SimpleNamespace(
        get_file_facts=AsyncMock(), get_metadata=AsyncMock(), read_live_bytes=AsyncMock()
    )
    return (
        insights,
        artifacts_module.CalendarMeetingArtifacts(insights=insights, drive=drive),
        drive,
    )


def run(coroutine):
    return asyncio.run(coroutine)


@pytest.fixture(autouse=True)
def shared_placement(monkeypatch):
    freeze_meeting_clock(monkeypatch)
    monkeypatch.setattr(calendar_workspace, "admit_hub_content", AsyncMock())


@pytest.mark.parametrize("date,expired", [("2026-09-15", False), ("2026-09-14", True)])
def test_provider_retention_keeps_its_thirty_day_boundary(monkeypatch, date, expired):
    insights, _, _ = setup()
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {"https://www.googleapis.com/auth/drive.meet.readonly"}
        ),
    )
    result = run(insights.library(user_id="owner", date=date, time_zone="UTC"))
    assert ("provider_retention" in result["limitations"]) is expired
    assert result["complete"] is (not expired)


def test_sparse_pages_continue_past_twelve_candidates(monkeypatch):
    insights, _, _ = setup()
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {"https://www.googleapis.com/auth/drive.meet.readonly"}
        ),
    )
    events = [
        {
            **GoogleCalendarService._event_summary({**EVENT, "iCalUID": f"uid-{i}"}),
            "id": str(i),
            "calendar_id": "primary",
        }
        for i in range(13)
    ]
    insights.calendar.list_events.return_value = {"events": events, "next_page_token": None}

    async def detail(_self, **kwargs):
        return {
            "complete": True,
            "discovery": "checked",
            "artifacts": [{"kind": "notes", "state": "available"}]
            if kwargs["event_id"] == "12"
            else [],
        }

    monkeypatch.setattr(artifacts_module.CalendarMeetingArtifacts, "detail", detail)
    first = run(insights.library(user_id="owner", date="2026-10-14", time_zone="UTC"))
    assert len(first["meetings"]) == 12 and first["next_cursor"] and not first["complete"]
    assert first["calendar_complete"] is False
    second = run(
        insights.library(
            user_id="owner", date="2026-10-14", time_zone="UTC", cursor=first["next_cursor"]
        )
    )
    assert [row["id"] for row in second["meetings"]] == ["12"]
    assert second["next_cursor"] is None and second["complete"]
    assert second["calendar_complete"] is True


def test_library_keeps_recording_notes_both_and_neither(monkeypatch):
    insights, _, _ = setup()
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {"https://www.googleapis.com/auth/drive.meet.readonly"}
        ),
    )
    events = [
        {
            **GoogleCalendarService._event_summary({**EVENT, "iCalUID": f"uid-{index}"}),
            "id": str(index),
            "calendar_id": "primary",
            "title": f"Meeting {index}",
        }
        for index in range(4)
    ]
    insights.calendar.list_events.return_value = {"events": events, "next_page_token": None}
    eligible = {"0": ["recording"], "1": ["notes"], "2": ["recording", "notes"]}
    calls = []

    async def detail(_self, **kwargs):
        calls.append(kwargs["event_id"])
        return {
            "complete": True,
            "discovery": "checked",
            "artifacts": [
                {"kind": kind, "state": "available"}
                for kind in eligible.get(kwargs["event_id"], [])
            ],
        }

    monkeypatch.setattr(artifacts_module.CalendarMeetingArtifacts, "detail", detail)
    result = run(insights.library(user_id="owner", date="2026-10-14", time_zone="UTC"))
    assert {row["id"]: row["artifact_kinds"] for row in result["meetings"]} == {
        "0": ["recording"],
        "1": ["notes"],
        "2": ["notes", "recording"],
        "3": [],
    }
    assert calls == ["0", "1", "2", "3"]
    assert result["complete"] is True


def test_attendee_without_meet_link_checks_shared_files_on_the_selected_civil_day(monkeypatch):
    insights, _, _ = setup("second")
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {artifacts_module.CALENDAR_MEET_DRIVE_READ_SCOPE}
        ),
    )
    event = {
        **GoogleCalendarService._event_summary(EVENT),
        "conference_id": None,
        "artifact_refs": [],
        "attendees": [{"email": "selected@example.test", "self": True}],
    }
    insights.calendar.list_events.return_value = {"events": [event], "next_page_token": None}
    detail = AsyncMock(
        return_value={
            "complete": True,
            "discovery": "checked",
            "artifacts": [{"kind": "recording", "state": "available"}],
        }
    )
    monkeypatch.setattr(artifacts_module.CalendarMeetingArtifacts, "detail", detail)
    result = run(
        insights.library(user_id="owner", date="2026-10-16", days=3, time_zone="Asia/Kolkata")
    )
    assert result["meetings"][0]["artifact_kinds"] == ["recording"]
    assert detail.await_args.kwargs["date"] == "2026-10-14"
    assert detail.await_args.kwargs["time_zone"] == "Asia/Kolkata"
    assert detail.await_args.kwargs["content"] is False


def test_five_meetings_keep_two_available_and_three_unavailable(monkeypatch):
    insights, _, _ = setup()
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {"https://www.googleapis.com/auth/drive.meet.readonly"}
        ),
    )
    events = [
        {
            **GoogleCalendarService._event_summary({**EVENT, "iCalUID": f"meeting-{index}"}),
            "id": str(index),
            "title": f"Meeting {index}",
        }
        for index in range(5)
    ]
    # A regular timed meeting without any linked file or Meet record remains visible.
    events[4] = {**events[4], "conference_id": None, "artifact_refs": []}
    insights.calendar.list_events.return_value = {"events": events, "next_page_token": None}

    async def detail(_self, **kwargs):
        states = {
            "0": ("checked", [{"kind": "recording", "state": "available"}]),
            "1": (
                "checked",
                [
                    {"kind": "notes", "state": "available"},
                    {"kind": "recording", "state": "resource_denied"},
                ],
            ),
            "2": ("processing", []),
            "3": ("checked", [{"kind": "recording", "state": "resource_denied"}]),
        }
        discovery, found = states[kwargs["event_id"]]
        return {
            "complete": discovery == "checked" and all(a["state"] == "available" for a in found),
            "discovery": discovery,
            "artifacts": found,
        }

    monkeypatch.setattr(artifacts_module.CalendarMeetingArtifacts, "detail", detail)
    result = run(insights.library(user_id="owner", date="2026-10-14", time_zone="UTC"))
    assert len(result["meetings"]) == 5
    assert result["calendar_complete"] is True
    assert sum(bool(row["artifact_kinds"]) for row in result["meetings"]) == 2
    assert {row["id"]: row["file_state"] for row in result["meetings"]} == {
        "0": "available",
        "1": "available",
        "2": "processing",
        "3": "access_required",
        "4": "unknown",
    }
    assert result["meeting_file_access"] == "ready"


def test_cursor_is_bound_to_account_day_and_grant(monkeypatch):
    insights, _, _ = setup()
    monkeypatch.setattr(
        artifacts_module,
        "inspect_token",
        AsyncMock(
            return_value=artifacts_module.MEET_SCOPES
            | {"https://www.googleapis.com/auth/drive.meet.readonly"}
        ),
    )
    events = [
        {
            **GoogleCalendarService._event_summary({**EVENT, "iCalUID": f"uid-{i}"}),
            "id": str(i),
            "calendar_id": "primary",
        }
        for i in range(13)
    ]
    insights.calendar.list_events.return_value = {"events": events, "next_page_token": None}
    monkeypatch.setattr(
        artifacts_module.CalendarMeetingArtifacts,
        "detail",
        AsyncMock(return_value={"complete": True, "discovery": "checked", "artifacts": []}),
    )
    cursor = run(insights.library(user_id="owner", date="2026-10-14", time_zone="UTC"))[
        "next_cursor"
    ]
    assert cursor
    range_cursor = run(
        insights.library(user_id="owner", date="2026-10-14", days=14, time_zone="UTC")
    )["next_cursor"]
    with pytest.raises(GoogleConnectionError, match="Calendar or search changed"):
        run(
            insights.library(
                user_id="owner", date="2026-10-14", time_zone="UTC", cursor=range_cursor
            )
        )
    with pytest.raises(GoogleConnectionError):
        run(insights.library(user_id="owner", date="2026-10-15", time_zone="UTC", cursor=cursor))
    insights.calendar.connections.read_calendar_grant_identity.return_value = CalendarGrantIdentity(
        "owner", "default", "google-subject", BINDING + ("changed",)
    )
    with pytest.raises(GoogleConnectionError):
        run(insights.library(user_id="owner", date="2026-10-14", time_zone="UTC", cursor=cursor))


def test_detail_occurrence_without_ical_uid_uses_calendar_id():
    insights, _, _ = setup()
    raw = {key: value for key, value in EVENT.items() if key != "iCalUID"}
    insights.calendar._request.return_value = raw
    occurrence = insights._occurrence_id_for_event(raw, "primary")
    grant, event = run(
        insights.raw_event(
            user_id="owner", calendar_id="primary", event_id="event", occurrence_id=occurrence
        )
    )
    assert grant.account_id == "default" and event["id"] == "event"


def test_dst_day_windows_are_civil_days():
    spring = local_day_window("2026-03-08", "America/New_York")
    fall = local_day_window("2026-11-01", "America/New_York")
    assert (spring[1] - spring[0]).total_seconds() == 23 * 3600
    assert (fall[1] - fall[0]).total_seconds() == 25 * 3600


@pytest.mark.parametrize("download_allowed", [True, False])
def test_provider_file_action_rechecks_download_capability(monkeypatch, download_allowed):
    detail = {
        "artifacts": [
            {
                "file_id": "exact-file-id",
                "kind": "notes",
                "state": "available",
                "can_download": download_allowed,
                "url": "https://docs.google.com/document/d/exact-file-id/edit",
                "pdf_export_url": "https://docs.google.com/document/d/exact-file-id/export?format=pdf",
                "mime_type": "application/vnd.google-apps.document",
            }
        ]
    }
    monkeypatch.setattr(
        calendar_workspace,
        "_artifacts",
        lambda _: SimpleNamespace(detail=AsyncMock(return_value=detail)),
    )
    payload = calendar_workspace.CalendarMeetingDownload(
        account_id="default",
        calendar_id="primary",
        event_id="event",
        file_id="exact-file-id",
        expected_grant="a" * 64,
        occurrence_id="b" * 64,
        date="2026-10-14",
        time_zone="UTC",
    )
    if download_allowed:
        result = run(calendar_workspace.meeting_download(payload, Response(), "owner"))
        assert result["format"] == "pdf" and result["url"].endswith("format=pdf")
    else:
        with pytest.raises(HTTPException) as error:
            run(calendar_workspace.meeting_download(payload, Response(), "owner"))
        assert error.value.status_code == 403
    opened = run(calendar_workspace.meeting_open(payload, Response(), "owner"))
    assert opened["format"] == "open"


@pytest.mark.parametrize(
    "kind,mime,url",
    [
        ("recording", "video/mp4", "https://drive.google.com/uc?id=recording-file&export=download"),
        ("notes", "text/plain", "https://drive.google.com/uc?id=plain-note-file&export=download"),
    ],
)
def test_full_original_provider_download_never_returns_preview_text(monkeypatch, kind, mime, url):
    detail = AsyncMock(
        return_value={
            "artifacts": [
                {
                    "file_id": "exact-file-id",
                    "kind": kind,
                    "state": "available",
                    "can_download": True,
                    "mime_type": mime,
                    "download_url": url,
                    "text": "shortened preview text",
                }
            ]
        }
    )
    monkeypatch.setattr(
        calendar_workspace, "_artifacts", lambda account_id: SimpleNamespace(detail=detail)
    )
    payload = calendar_workspace.CalendarMeetingDownload(
        account_id="calendar-2",
        calendar_id="primary",
        event_id="event",
        expected_grant="a" * 64,
        occurrence_id="b" * 64,
        date="2026-10-14",
        time_zone="UTC",
        file_id="exact-file-id",
    )
    result = run(calendar_workspace.meeting_download(payload, Response(), "owner"))
    assert result == {"url": url, "format": "original"}
    detail.assert_awaited_once_with(
        user_id="owner",
        calendar_id="primary",
        event_id="event",
        expected_grant="a" * 64,
        occurrence_id="b" * 64,
        date="2026-10-14",
        time_zone="UTC",
        expected_account_email=None,
        content=False,
    )


def test_download_fails_if_owner_leaves_shared_placement_during_file_check(monkeypatch):
    monkeypatch.setattr(
        calendar_workspace,
        "_artifacts",
        lambda _account: SimpleNamespace(
            detail=AsyncMock(
                return_value={
                    "artifacts": [
                        {
                            "file_id": "note-file-id",
                            "kind": "notes",
                            "state": "available",
                            "can_download": True,
                            "mime_type": "application/vnd.google-apps.document",
                            "pdf_export_url": "https://docs.google.com/document/d/note/export?format=pdf",
                        }
                    ]
                }
            )
        ),
    )
    monkeypatch.setattr(
        calendar_workspace,
        "admit_hub_content",
        AsyncMock(side_effect=HTTPException(409, "Private placement")),
    )
    payload = calendar_workspace.CalendarMeetingDownload(
        account_id="default",
        calendar_id="primary",
        event_id="event",
        file_id="note-file-id",
        expected_grant="a" * 64,
        occurrence_id="b" * 64,
        date="2026-10-14",
        time_zone="UTC",
    )
    with pytest.raises(HTTPException) as error:
        run(calendar_workspace.meeting_download(payload, Response(), "owner"))
    assert error.value.status_code == 409


@pytest.mark.parametrize(
    "availability,expected",
    [
        ({"recording": "available"}, "available"),
        ({"recording": "processing", "notes": "resource_denied"}, "processing"),
        ({"recording": "permission_required", "notes": "resource_denied"}, "permission_required"),
        ({"recording": "account_mismatch"}, "account_mismatch"),
        ({"recording": "resource_denied", "notes": "provider_configuration"}, "access_required"),
        ({"recording": "provider_policy"}, "provider_policy"),
        # Provider configuration is not retryable; it must never read as temporary.
        ({"recording": "provider_configuration"}, "provider_configuration"),
        (
            {"recording": "provider_configuration", "notes": "temporarily_unavailable"},
            "provider_configuration",
        ),
        ({"recording": "temporarily_unavailable"}, "temporarily_unavailable"),
        ({"recording": "unavailable", "notes": "meet_discovery_denied"}, "unknown"),
        ({}, "unknown"),
    ],
)
def test_row_state_keeps_provider_conditions_distinct(availability, expected):
    from hushh_mcp.services.calendar_meeting_library import _row_file_state

    kinds = [kind for kind, state in availability.items() if state == "available"]
    assert _row_file_state({"artifact_kinds": kinds, "availability": availability}) == expected


def _calendars(*roles):
    return [{"id": f"cal-{i}", "access_role": role} for i, role in enumerate(roles)]


def test_every_calendar_is_read_together_rather_than_one_after_another():
    from datetime import UTC, datetime

    entered, both_started = [], asyncio.Event()

    async def list_events(**kwargs):
        entered.append(kwargs["calendar_id"])
        if len(entered) == 2:
            both_started.set()
        # Read one after another, the second calendar would never start and this would time out.
        await asyncio.wait_for(both_started.wait(), 1)
        return {"events": [], "next_page_token": None}

    calendar = SimpleNamespace(list_events=list_events, _check_read_binding=AsyncMock())
    schedule = SimpleNamespace(
        calendar=calendar,
        _read_binding=AsyncMock(return_value=BINDING),
        _included_calendars=AsyncMock(return_value=_calendars("owner", "reader")),
    )
    now = datetime(2026, 10, 14, tzinfo=UTC)
    events, complete = run(
        CalendarInsightsService(schedule).events(user_id="owner", start=now, end=now)
    )
    assert (events, complete) == ([], True)
    assert sorted(entered) == ["cal-0", "cal-1"]


def _history(roles, *, pending_receipts=None, order=None, events=None):
    from hushh_mcp.services.calendar_meeting_history import calendar_history

    async def list_events(**kwargs):
        if order is not None:
            order.append("pages")
        return {"events": events or [], "next_page_token": None}

    schedule = SimpleNamespace(
        calendar=SimpleNamespace(list_events=list_events),
        _included_calendars=AsyncMock(return_value=_calendars(*roles)),
    )
    return run(
        calendar_history(
            schedule,
            owner="owner",
            binding=BINDING,
            day="2026-10-14",
            zone="UTC",
            query="",
            offset=0,
            receipts=[],
            present=lambda event: event,
            pending_receipts=pending_receipts,
        )
    )


def test_a_calendar_that_only_shares_free_busy_does_not_make_history_look_partial():
    assert _history(["owner", "freeBusyReader"])["complete"] is True
    # Negative control: a calendar that is readable in principle but absent from this answer still counts.
    assert _history(["owner", "none"])["complete"] is False


def test_cancellation_receipts_load_while_the_calendar_pages_are_read():
    order = []

    async def receipts():
        order.append("receipts")
        return [], False

    result = _history(["owner"], pending_receipts=receipts(), order=order)
    # Receipts ran, and a receipt store that could not answer still marks the history as partial.
    assert sorted(order) == ["pages", "receipts"]
    assert result["complete"] is False


def test_past_meetings_leave_out_holidays_birthdays_and_status_entries():
    from hushh_mcp.services.calendar_meeting_history import calendar_history

    holiday = "en.indian#holiday@group.v.calendar.google.com"

    def entry(event_id, event_type="default", **extra):
        return {
            "id": event_id,
            "start": {"date": "2026-10-12"},
            "end": {"date": "2026-10-13"},
            "status": "confirmed",
            "event_type": event_type,
            **extra,
        }

    async def list_events(**kwargs):
        calendar_id = kwargs["calendar_id"]
        listed = (
            [entry("diwali")]
            if calendar_id == holiday
            else [
                entry("offsite"),
                entry("birthday", "birthday"),
                entry("desk", "workingLocation"),
                entry("away", "outOfOffice"),
                entry("focus", "focusTime"),
                entry("flight", "fromGmail"),
            ]
        )
        return {
            "events": [{**item, "calendar_id": calendar_id} for item in listed],
            "next_page_token": None,
        }

    schedule = SimpleNamespace(
        calendar=SimpleNamespace(list_events=list_events),
        _included_calendars=AsyncMock(
            return_value=[
                {"id": "owner@example.test", "access_role": "owner", "primary": True},
                {"id": holiday, "access_role": "reader"},
            ]
        ),
    )
    result = run(
        calendar_history(
            schedule,
            owner="owner",
            binding=BINDING,
            day="2026-10-14",
            zone="UTC",
            query="",
            offset=0,
            receipts=[],
            present=lambda event: event,
        )
    )
    assert [meeting["id"] for meeting in result["meetings"]] == ["offsite"]


def test_history_page_cap_is_not_a_provider_failure():
    events = [
        {
            **GoogleCalendarService._event_summary(EVENT),
            "id": str(i),
            "calendar_id": "cal-0",
            "attendees": [{"email": "guest@example.test"}],
        }
        for i in range(201)
    ]
    page = _history(["owner"], events=events)
    assert len(page["meetings"]) == 200
    assert page["page_limited"] and not page["complete"]
    assert not _history(["owner", "none"], events=events).get("page_limited")
