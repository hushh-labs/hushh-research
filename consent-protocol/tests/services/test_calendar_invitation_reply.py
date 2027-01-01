"""A direct, Calendar-only reply: one etag-guarded write, never an unconfirmed clash, never twice."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
from hushh_mcp.services.google_connection_service import GoogleConnectionError

pytestmark = pytest.mark.usefixtures("shared_hub_owner")


def _availability(state: str) -> dict:
    return {
        "conflicts": [{"title": "Client call"}] if state == "busy" else [],
        "unchecked": [],
        "availability": {
            "state": state,
            "complete": state != "unknown",
            "accounts": [],
            "suggested_openings": [],
        },
    }


def _replier(log: list, *, own: str = "needsAction", state: str = "busy", answer=None):
    service = CalendarScheduleService.__new__(CalendarScheduleService)

    async def request(**kwargs):
        log.append(("request", kwargs))
        sent = kwargs["payload"]["attendees"][0]
        if answer is not None:
            return {"attendees": answer}
        return {
            "attendees": [
                {
                    "email": "me@example.com",
                    "responseStatus": sent["responseStatus"],
                    **({"comment": sent["comment"]} if "comment" in sent else {}),
                }
            ]
        }

    service.calendar = SimpleNamespace(_check_read_binding=AsyncMock(), _request=request)

    async def read_binding(user_id):
        return ("binding",)

    async def event(user_id, event_id, calendar_id, binding, status):
        raw = {
            "id": event_id,
            "etag": "e1",
            "attendees": [{"email": "me@example.com", "self": True, "responseStatus": own}],
        }
        patch = {"attendees": [{"email": "me@example.com", "responseStatus": status}]}
        return raw, patch, "me@example.com"

    async def availability(**kwargs):
        log.append(("availability", None))
        return _availability(state)

    service._read_binding = read_binding  # type: ignore[method-assign]
    service._event = event  # type: ignore[method-assign]
    service._invitation_availability = availability  # type: ignore[method-assign]
    return service


async def test_a_decline_is_one_etag_guarded_calendar_write_that_carries_the_reason():
    log: list = []
    result = await _replier(log).respond_direct(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status="declined",
        time_zone="UTC",
        reason="  I have another   commitment. ",
    )
    assert result == {
        "calendar": "declined",
        "email": "not_sent",
        "calendar_error": None,
        "email_error": None,
    }
    ((_, sent),) = log
    assert sent["method"] == "PATCH" and sent["headers"] == {"If-Match": "e1"}
    assert sent["params"] == {"sendUpdates": "all"}
    assert sent["payload"]["attendees"][0]["comment"] == "I have another commitment."


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("declined", "accepted"),
        ("accepted", "declined"),
        ("accepted", "tentative"),
        ("declined", "declined"),
        ("accepted", "accepted"),
        ("tentative", "tentative"),
    ],
)
async def test_a_meeting_cannot_reopen_or_repeat_a_reply_even_with_a_new_note(before, after):
    log: list = []
    with pytest.raises(GoogleConnectionError) as refused:
        await _replier(log, own=before).respond_direct(
            user_id="owner",
            event_id="inv",
            calendar_id="primary",
            response_status=after,
            time_zone="UTC",
            reason="Out that day" if after == "declined" else "",
            allow_change=True,
        )
    assert refused.value.status_code == 409
    assert refused.value.reason_code == "calendar_invitation_already_responded"
    assert log == []


async def test_accepting_a_clash_needs_the_owner_to_say_so_and_a_free_time_does_not():
    log: list = []
    service = _replier(log)
    with pytest.raises(GoogleConnectionError) as refused:
        await service.respond_direct(
            user_id="owner",
            event_id="inv",
            calendar_id="primary",
            response_status="accepted",
            time_zone="UTC",
        )
    assert refused.value.reason_code == "calendar_conflict_unconfirmed"
    assert [name for name, _ in log] == ["availability"]  # every calendar checked, nothing written
    confirmed = await service.respond_direct(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status="accepted",
        time_zone="UTC",
        accept_conflicts=True,
    )
    assert confirmed["calendar"] == "accepted"
    free_log: list = []
    free = await _replier(free_log, state="free").respond_direct(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status="accepted",
        time_zone="UTC",
    )
    assert free["calendar"] == "accepted"
    assert [name for name, _ in free_log] == ["availability", "request"]


async def test_a_write_google_does_not_confirm_is_reported_unknown_never_as_done():
    answer = [{"email": "me@example.com", "responseStatus": "needsAction"}]
    result = await _replier([], answer=answer).respond_direct(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status="declined",
        time_zone="UTC",
    )
    assert result["calendar"] == "unknown" and "did not confirm" in result["calendar_error"]


@pytest.mark.parametrize("after", ["accepted", "declined"])
async def test_the_owner_can_give_a_final_answer_after_maybe(after):
    log: list = []
    result = await _replier(log, own="tentative").respond_direct(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status=after,
        time_zone="UTC",
        accept_conflicts=True,
    )
    assert result["calendar"] == after
    assert [name for name, _ in log] == ["request"]


async def test_a_refused_write_can_be_retried_while_google_still_has_maybe():
    service = _replier([], own="tentative")
    service.calendar._request = AsyncMock(
        side_effect=[
            GoogleConnectionError("Limited", status_code=429),
            {"attendees": [{"email": "me@example.com", "responseStatus": "declined"}]},
        ]
    )
    reply = dict(
        user_id="owner",
        event_id="inv",
        calendar_id="primary",
        response_status="declined",
        time_zone="UTC",
    )
    assert (await service.respond_direct(**reply))["calendar"] == "failed"
    assert (await service.respond_direct(**reply))["calendar"] == "declined"
    assert service.calendar._request.await_count == 2
