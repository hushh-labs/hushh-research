"""A whole series answered from the Invitations tab, and an all-day invitation offered another day."""

import copy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest
from fastapi import HTTPException

from api.routes.one import calendar_workspace as hub
from api.routes.one import pod_calendar_invitations as doors
from hushh_mcp.services import calendar_rsvp_batch as batch
from hushh_mcp.services.calendar_holds import CalendarHoldService, at_held_time, organizer_digest
from hushh_mcp.services.calendar_invitation_review import (
    digest,
    event_mail_ref,
    review_invitations,
    review_ref,
    series_review,
)
from hushh_mcp.services.calendar_schedule_service import (
    CalendarScheduleService,
    local_day_window,
    proposed_time_paragraph,
    whole_local_day,
)
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.pod_connector_harness import OWNER_UID
from tests.test_pod_calendar_invitation_offers import OFFER_DAY, served  # noqa: F401
from tests.test_pod_calendar_invitations import WINDOW, _digest

EMAIL = "owner@example.test"
BINDING = ("person", "calendar", "grant")


def _series(**over):
    return {
        "id": "i1",
        "calendar_id": "primary",
        "etag": "v1",
        "can_respond": True,
        "response_status": "needsAction",
        "recurring_event_id": "s1",
        "series_available": True,
        "master_revision": digest("v1"),
        "review_ref": digest("ref"),
        "review_revision": digest("revision"),
        "conflicts": [],
        **over,
    }


def _snapshot(*events):
    return {
        **WINDOW,
        "events": list(events),
        "account_email": EMAIL,
        "complete": True,
        "unreadable_calendars": [],
    }


class _Log:
    def __init__(self):
        self.rows = []

    async def replay(self):
        return self.rows.copy()

    async def append(self, kind, payload, expected_seq=None):
        self.rows.append(
            {"seq": len(self.rows) + 1, "kind": kind, "payload": copy.deepcopy(payload)}
        )


def _calendar(events, writes):
    answered = {}

    async def provider(**kw):
        target = kw["path"].split("/")[-1]
        if target == "events":  # The series alone: no date was ever answered on its own.
            return {"items": [{"id": kw["params"]["iCalUID"]}]}
        if kw["method"] == "GET":
            series = target.startswith("s")
            mine = answered.get(target if series else "s1", "needsAction")
            return {
                "id": target,
                "etag": "v1",
                "attendees": [{"email": EMAIL, "responseStatus": mine}],
                **({"recurrence": ["RRULE:FREQ=DAILY"], "iCalUID": target} if series else {}),
                **({} if series or target == "once" else {"recurringEventId": "s1"}),
            }
        await kw["before_write"]()
        writes.append(target)
        answered[target] = kw["payload"]["attendees"][0]["responseStatus"]
        return {"id": target, "attendees": kw["payload"]["attendees"]}

    return SimpleNamespace(
        _read_binding=AsyncMock(return_value=BINDING),
        invitations=AsyncMock(return_value=_snapshot(*events)),
        attendance_patch=CalendarScheduleService.attendance_patch,
        calendar=SimpleNamespace(
            _request=provider,
            connections=SimpleNamespace(status=AsyncMock(return_value={"google_email": EMAIL})),
        ),
    )


async def test_a_signed_series_row_answers_the_whole_series_with_one_write_and_no_reason():
    event, writes = _series(), []
    schedule = _calendar([event], writes)
    review = await series_review(schedule, "person", "default", _snapshot(event))
    (row,) = review["rows"]

    def request(**over):
        reply = {**row, "response": "declined", "scope": "series", **over}
        return doors.InvitationBatch(
            **WINDOW, card=review["card"], chat=review["chat"], items=[reply]
        )

    result = await batch.execute(_Log(), "person", request(), schedule, AsyncMock())
    assert result["results"][0]["status"] == "declined"
    # The master is written once. No single date is.
    assert writes == ["s1"]
    # Another owner, another account and a changed row are all refused before any write.
    with pytest.raises(batch.ReviewRefused):
        await batch.execute(_Log(), "someone-else", request(), schedule, AsyncMock())
    moved = request()
    moved.account_id = "a" * 32
    with pytest.raises(batch.ReviewRefused):
        await batch.execute(_Log(), "person", moved, schedule, AsyncMock())
    with pytest.raises(batch.ReviewRefused):
        await batch.execute(
            _Log(), "person", request(revision=digest("other")), schedule, AsyncMock()
        )
    assert writes == ["s1"]


class _Google:
    """One series and one of its dates, as Google keeps them between requests."""

    def __init__(self):
        self.mine, self.etag, self.patches, self.told = {"responseStatus": "needsAction"}, 1, [], []
        self.fails, self.listed, self.series_etag = None, None, None
        self.series_answer, self.cancelled = None, False

    async def __call__(self, **kw):
        target = kw["path"].split("/")[-1]
        if target == "events":  # The series alone: no date was ever answered on its own.
            return {"items": [{"id": kw["params"]["iCalUID"]}]}
        if kw["method"] == "PATCH":
            assert kw["headers"] == {"If-Match": f"v{self.etag}"}
            await kw["before_write"]()
            self.patches.append(target)
            self.told.append(kw["params"]["sendUpdates"])
            if self.fails:
                raise self.fails
            (sent,) = kw["payload"]["attendees"]
            self.mine = {k: v for k, v in sent.items() if k != "email"}
            self.etag += 1
        return {
            "id": target,
            "etag": self.series_etag
            if self.series_etag and target.startswith("s")
            else f"v{self.etag}",
            "status": "cancelled" if self.cancelled else "confirmed",
            "attendees": [
                {
                    "email": EMAIL,
                    **self.mine,
                    **(
                        {"responseStatus": self.series_answer}
                        if self.series_answer and target.startswith("s")
                        else {}
                    ),
                }
            ],
            **(
                {"recurrence": ["RRULE:FREQ=DAILY"], "iCalUID": target}
                if target.startswith("s")
                else {"recurringEventId": "s1"}
            ),
        }


async def test_maybe_keeps_each_week_visible_but_signs_the_series_once():
    schedule = _calendar([], [])
    schedule.calendar._check_read_binding = AsyncMock()
    schedule.calendar.get_event = AsyncMock(
        return_value={
            "id": "s1",
            "etag": "v1",
            "recurrence": ["RRULE:FREQ=WEEKLY"],
            "attendees": [{"email": EMAIL, "response_status": "tentative"}],
        }
    )
    start = datetime(2030, 10, 14, 10, tzinfo=UTC)
    window = _snapshot()
    window.update(start_at=start.isoformat(), end_at=(start + timedelta(days=14)).isoformat())
    for week in range(2):
        day = start + timedelta(weeks=week)
        event = _series(
            id=f"i{week + 1}",
            title="Standup",
            start={"dateTime": day.isoformat()},
            end={"dateTime": (day + timedelta(minutes=30)).isoformat()},
            response_status="tentative",
        )
        for key in ("review_ref", "review_revision", "series_available", "master_revision"):
            event.pop(key)
        window["events"].append(event)
    snapshot = await review_invitations(schedule, window, "person", BINDING)
    first, second = snapshot["events"]
    assert (first["id"], second["id"]) == ("i1", "i2")
    assert first["next_time"] != second["next_time"]
    assert first["can_respond"] and second["can_respond"] and snapshot["pending_count"] == 0
    assert not second["series_available"] and "review_ref" not in second
    review = await series_review(schedule, "person", "default", snapshot, single=True)
    assert review["total"] == 1 and review["rows"][0]["ref"] == first["review_ref"]
    schedule.calendar.get_event.assert_awaited_once()


def _replies(google):
    """One card and its door, on a calendar that remembers what was written to it."""
    schedule = _calendar([], [])
    schedule.calendar._request = google
    schedule.calendar._check_read_binding = AsyncMock()
    log = _Log()

    async def snapshot():
        state = google.mine["responseStatus"]
        event = _series(
            title="Standup",
            start={"dateTime": WINDOW["start_at"]},
            end={"dateTime": WINDOW["end_at"]},
            etag=google.listed or f"v{google.etag}",
            response_status=state,
        )
        for key in ("review_ref", "review_revision", "series_available", "master_revision"):
            event.pop(key)
        schedule.calendar.get_event = AsyncMock(
            return_value={
                "id": "s1",
                "etag": event["etag"],
                "recurrence": ["RRULE:FREQ=DAILY"],
                "attendees": [{"email": EMAIL, "response_status": state}],
            }
        )
        return await review_invitations(schedule, _snapshot(event), "person", BINDING)

    async def ask(row, card, **over):
        schedule.invitations.return_value = await snapshot()
        reply = {**row, "response": "declined", "scope": "series", **over}
        request = doors.InvitationBatch(
            **WINDOW, card=card, chat="calendar-invitations", items=[reply]
        )
        done = await batch.execute(log, "person", request, schedule, AsyncMock())
        return done["results"][0]

    async def card():
        fresh = await snapshot()
        assert fresh["pending_count"] == int(google.mine["responseStatus"] == "needsAction")
        review = await series_review(schedule, "person", "default", fresh)
        return review["rows"][0], review["card"]

    return ask, card, log


@pytest.mark.parametrize("scope", ["series", "instance"])
@pytest.mark.parametrize("answer", ["accepted", "declined", "tentative"])
async def test_a_sent_card_cannot_reopen_a_reply_or_undo_it(scope, answer):
    google = _Google()
    ask, card, log = _replies(google)
    row, name = await card()
    sent = await ask(row, name, scope=scope, response=answer, note="Thanks")
    assert sent["status"] == answer and "undo_until" not in sent
    with pytest.raises(batch.ReviewRefused) as refused:
        await ask(row, name, scope=scope, response="needsAction", attempt=1)
    assert refused.value.status == 409
    assert await ask(row, name, scope=scope, response="accepted", attempt=1) == sent
    assert google.mine == {"responseStatus": answer, "comment": "Thanks"}
    assert google.patches == ["s1" if scope == "series" else "i1"] and google.told == ["all"]
    view = doors.InvitationList(**WINDOW, review_card=name, review_chat="calendar-invitations")
    (kept,) = await batch.restore_receipts(log, "person", view, [])
    assert kept == sent


@pytest.mark.parametrize("scope", ["series", "instance"])
@pytest.mark.parametrize("answer", ["accepted", "declined"])
async def test_a_fresh_maybe_review_can_finalize_only_the_requested_scope(scope, answer):
    google = _Google()
    ask, card, _ = _replies(google)
    row, name = await card()
    assert (await ask(row, name, response="tentative"))["status"] == "tentative"
    fresh, second = await card()
    assert fresh["revision"] != row["revision"]
    assert (await ask(fresh, second, response="tentative"))["status"] == "changed"
    fresh, third = await card()
    assert (await ask(fresh, third, response=answer, scope=scope))["status"] == answer
    assert google.patches == ["s1", "s1" if scope == "series" else "i1"]
    assert google.mine["responseStatus"] == answer


@pytest.mark.parametrize("changed", ["series finalized", "cancelled", "answered elsewhere"])
async def test_a_maybe_card_cannot_overwrite_a_new_answer_or_cancellation(changed):
    google = _Google()
    google.mine["responseStatus"] = "tentative"
    ask, card, _ = _replies(google)
    row, name = await card()
    if changed == "series finalized":
        google.series_answer = "accepted"
    elif changed == "cancelled":
        google.cancelled = True
    else:
        google.mine["responseStatus"] = "accepted"
    assert (await ask(row, name))["status"] == "changed"
    assert not google.patches


@pytest.mark.parametrize("changed", ["the event", "its series"])
async def test_a_reply_never_lands_on_an_event_changed_since_the_list_was_read(changed):
    google = _Google()
    ask, card, _ = _replies(google)
    row, name = await card()
    if changed == "the event":
        google.etag, google.listed = 2, "v1"
    else:
        google.series_etag = "v2"
    scope = "instance" if changed == "the event" else "series"
    assert (await ask(row, name, scope=scope))["status"] == "changed"
    assert google.patches == []


async def test_a_failed_final_reply_can_be_retried_before_the_review_expires(monkeypatch):
    google = _Google()
    google.mine["responseStatus"] = "tentative"
    ask, card, _ = _replies(google)
    row, name = await card()
    google.fails = GoogleConnectionError("Busy", status_code=429)
    failed = await ask(row, name)
    assert failed["status"] == "failed" and "undo_until" not in failed
    assert google.mine["responseStatus"] == "tentative"
    google.fails = None
    now = batch.time.time
    monkeypatch.setattr(batch.time, "time", lambda: now() + 1801)
    with pytest.raises(batch.ReviewRefused):
        await ask(row, name, attempt=1)
    monkeypatch.setattr(batch.time, "time", now)
    assert (await ask(row, name, attempt=1))["status"] == "declined"
    assert google.patches == ["s1", "s1"]


@pytest.mark.parametrize(
    "change",
    [
        {"series_available": False},
        {"response_status": "accepted"},
        {"can_respond": False},
        {"review_revision": None},
    ],
)
async def test_only_an_answerable_verified_series_is_signed(change):
    schedule = _calendar([], [])
    assert await series_review(schedule, "person", "default", _snapshot(_series(**change))) is None
    # A list with no series never asks for the login again.
    schedule._read_binding.assert_not_awaited()


async def test_an_invitation_to_one_date_is_signed_for_the_inbox_and_answered_once():
    once = _series(id="once", recurring_event_id=None, series_available=False)
    once |= {"review_ref": review_ref(once), "review_revision": digest("once")}
    unread = {**_series(series_available=False), "review_ref": digest("unread")}
    writes = []
    schedule = _calendar([_series(), once], writes)
    snapshot = _snapshot(once, unread, _series())
    review = await series_review(schedule, "person", "default", snapshot, single=True)
    # The series the tab needs comes first. One whose series could not be read is not answered by date.
    assert [row["ref"] for row in review["rows"]] == [_series()["review_ref"], once["review_ref"]]
    reply = {**review["rows"][1], "response": "accepted", "scope": "instance"}
    asked = doors.InvitationBatch(**WINDOW, card=review["card"], chat=review["chat"], items=[reply])
    log = _Log()
    first = await batch.execute(log, "person", asked, schedule, AsyncMock())
    assert first["results"][0]["status"] == "accepted" and "undo_until" not in first["results"][0]
    # A second tap, or the same request sent again, writes nothing more.
    assert await batch.execute(log, "person", asked, schedule, AsyncMock()) == first
    assert writes == ["once"]


async def test_a_login_that_changed_leaves_the_list_readable_without_series_replies():
    schedule = _calendar([], [])
    schedule._read_binding.side_effect = GoogleConnectionError("changed", status_code=409)
    assert await series_review(schedule, "person", "default", _snapshot(_series())) is None


async def test_the_private_list_carries_the_series_row_and_no_provider_id(served, monkeypatch):  # noqa: F811
    times = {"start": {"dateTime": WINDOW["start_at"]}, "end": {"dateTime": WINDOW["end_at"]}}
    event = {**_series(), "title": "Standup", "ical_uid": "real@google.com", **times}
    event["start"]["timeZone"] = "UTC"
    snapshot = _snapshot(event)
    monkeypatch.setattr(served.schedule, "invitations", AsyncMock(return_value=snapshot))
    listed = await doors.run_invitations(doors.InvitationList(**WINDOW))
    (row,) = listed["review"]["rows"]
    assert row["ref"] == listed["events"][0]["review_ref"]
    assert set(row) == {"ref", "revision", "proof"} and "s1" not in str(listed["review"])
    # Its email in the Inbox finds it by this name, never by the id in the file.
    assert listed["events"][0]["mail_ref"] == event_mail_ref(OWNER_UID, event)
    assert "real@google.com" not in str(listed)


@pytest.mark.parametrize("from_chat", [False, True])
async def test_the_shared_list_signs_for_the_tab_and_leaves_a_chat_card_alone(
    monkeypatch, from_chat
):
    schedule = _calendar([], [])
    monkeypatch.setattr(hub, "_selected_schedule", lambda _account: schedule)
    monkeypatch.setattr(
        hub, "invitation_response_with_portraits", AsyncMock(return_value=_snapshot(_series()))
    )
    monkeypatch.setattr(hub, "restore_receipts", AsyncMock(return_value=[]))
    monkeypatch.setattr(hub, "SqlReplyLedger", lambda *_: None)
    monkeypatch.setattr(hub, "admit_hub_content", AsyncMock())
    card = {"review_card": "1" * 10 + "." + "a" * 24, "review_chat": "chat"} if from_chat else {}
    data = await hub.invitations(
        hub.CalendarInvitationsWindow(**WINDOW, **card), hub.Response(), "person"
    )
    assert ("review" in data) is not from_chat
    assert ("receipts" in data) is from_chat


def _day(date=OFFER_DAY, zone="UTC"):
    start, end = local_day_window(date, zone)
    return {"offer_start": start.isoformat(), "offer_end": end.isoformat()}


async def test_an_all_day_invitation_is_offered_one_whole_day_held_until_midnight(served):  # noqa: F811
    draft = await doors.run_invitation_draft(
        doors.InvitationDraft(**WINDOW, id=_digest(), reason="Travelling", **_day())
    )
    assert ", all day (UTC). Please confirm" in draft["body"]
    assert "I am holding this day for 24 hours." in draft["body"]
    assert "minutes" not in draft["body"] and "00:00" not in draft["body"]
    # The double stands in for the real reader, which is given the day as 00:00 to 24:00.
    seen = {}

    async def proposed(**kw):
        seen.update(kw)
        return {
            "start_at": f"{OFFER_DAY}T00:00:00Z",
            "end_at": _day()["offer_end"].replace("+00:00", "Z"),
            "conflicts": [],
        }

    served.schedule._proposed_time = proposed
    result = await doors.run_invitation_offer(
        doors.InvitationOffer(**WINDOW, id=_digest(), reason="Travelling", **_day())
    )
    assert (seen["date"], seen["start_time"], seen["end_time"]) == (OFFER_DAY, "00:00", "24:00")
    assert result["calendar"] == "declined" and result["hold"]["state"] == "active"


async def test_only_one_exact_day_passes_the_length_limit(served):  # noqa: F811
    start, end = (datetime.fromisoformat(value) for value in _day().values())
    for first, last in (
        (start + timedelta(hours=1), end + timedelta(hours=1)),
        (start, end + timedelta(days=1)),
        (start, end - timedelta(hours=1)),
    ):
        with pytest.raises(HTTPException) as refused:
            await doors.run_invitation_offer(
                doors.InvitationOffer(
                    **WINDOW,
                    id=_digest(),
                    offer_start=first.isoformat(),
                    offer_end=last.isoformat(),
                )
            )
        assert refused.value.status_code == 422
    assert served.schedule.replies == []


def test_a_day_is_whole_in_its_own_zone_through_a_clock_change():
    zone = "America/Chicago"
    for date, hours in (("2030-03-10", 23), ("2030-11-03", 25), ("2030-07-01", 24)):
        start, end = local_day_window(date, zone)
        assert end - start == timedelta(hours=hours) and whole_local_day(start, end, zone)
        assert not whole_local_day(start, end, "UTC")
    timed = proposed_time_paragraph(
        "2030-07-01T15:00:00Z", "2030-07-01T15:30:00Z", 30, "UTC", hold=True
    )
    assert "30 minutes" in timed and "I am holding this time for" in timed


@pytest.mark.parametrize(
    "zone", ["America/Chicago", "Asia/Kolkata", "Pacific/Auckland", "Pacific/Honolulu", "UTC"]
)
def test_a_held_day_is_confirmed_by_that_day_only(zone):
    start = datetime(2030, 7, 1, tzinfo=ZoneInfo(zone)).astimezone(UTC)
    end = datetime(2030, 7, 2, tzinfo=ZoneInfo(zone)).astimezone(UTC)

    def all_day(first, last):
        return {"start": {"date": first}, "end": {"date": last}}

    assert at_held_time(all_day("2030-07-01", "2030-07-02"), start, end)
    for wrong in (
        all_day("2030-06-30", "2030-07-01"),
        all_day("2030-07-02", "2030-07-03"),
        all_day("2030-07-01", "2030-07-03"),
    ):
        assert not at_held_time(wrong, start, end)
    # A half-hour hold is never confirmed by an all-day event around it.
    assert not at_held_time(
        all_day("2030-07-01", "2030-07-02"), start, start + timedelta(minutes=30)
    )
    event = {
        "id": "new",
        "organizer": {"email": "maya@example.com"},
        "attendees": [{"self": True, "response_status": "accepted"}],
        **all_day("2030-07-01", "2030-07-02"),
    }
    row = {
        "provider_event_id": "hold",
        "organizer_hash": organizer_digest("maya@example.com"),
        "start_at": start,
        "end_at": end,
    }
    assert CalendarHoldService._confirms(event, row)
    assert not CalendarHoldService._confirms({**event, "attendees": []}, row)


@pytest.mark.parametrize("reason", ["", "Travelling that week"])
async def test_a_calendar_only_decline_keeps_an_optional_reason_and_never_writes_mail(
    monkeypatch, reason
):
    from hushh_mcp.services.calendar_attendance_confirmation import require_rsvp_review
    from tests.services.test_calendar_attendance_service import _service

    service, calendar, _db, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"
    payload = hub.CalendarRsvpReview(
        event_id="event/id", response_status="declined", time_zone="UTC", decline_reason=reason
    )
    review = await service.review(
        user_id="owner",
        review_kind="rsvp",
        **payload.model_dump(exclude={"account_id"}, exclude_none=True),
    )
    plan = service._open(review["review_token"], "calendar-review-v1")
    require_rsvp_review(plan, review_id=review["review_id"], account_id="default")
    assert plan["decline_reason"] == reason and plan["response_status"] == "declined"
    assert review["message"] is None and not mail.sends
