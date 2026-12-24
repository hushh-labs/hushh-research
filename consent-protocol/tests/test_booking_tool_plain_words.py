"""Booking link tools describe links in plain words, never their field names."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.agents.calendar import booking_tools
from hushh_mcp.services.calendar_availability_rules import EventType

FIELD_NAMES = tuple(EventType.model_fields)


def _ctx() -> SimpleNamespace:
    return SimpleNamespace(
        state={
            "hussh:user_id": "owner",
            "hussh:timezone": "UTC",
            "temp:one_execution_surface": "typed_chat",
        },
        invocation_id="booking-turn",
    )


@pytest.fixture
def broker(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    request = AsyncMock()
    monkeypatch.setattr(booking_tools, "calendar_booking_request", request)
    monkeypatch.setattr(booking_tools, "calendar_turn_refusal", AsyncMock(return_value=None))
    monkeypatch.setattr(booking_tools, "require_action", AsyncMock(return_value=None))
    monkeypatch.setattr(booking_tools, "calendar_untrusted_read", lambda _ctx: False)
    return request


def _leaks(result: dict) -> list[str]:
    text = json.dumps(result)
    return [name for name in FIELD_NAMES if f'"{name}"' in text or f"{name}:" in text]


@pytest.mark.asyncio
async def test_a_one_time_link_proposal_is_described_in_plain_words(broker: AsyncMock) -> None:
    event = EventType(max_uses=1, duration_minutes=45, minimum_notice_minutes=120)
    broker.return_value = {"id": "review", "event": event.model_dump(mode="json")}

    result = await booking_tools.propose_calendar_booking_link(_ctx(), settings=event)

    assert result["link"] == {
        "Title": "30 Min Meeting",
        "Length": "45 minutes",
        "Meeting": "Google Meet",
        "Uses": "Works for one booking",
        "Notice": "At least 2 hours ahead",
        "Booking window": "Up to 30 days ahead",
    }
    assert _leaks(result) == []


@pytest.mark.asyncio
async def test_listed_links_are_described_in_plain_words(broker: AsyncMock) -> None:
    event = EventType(requires_owner_confirmation=True, is_active=False)
    broker.return_value = {
        "links": [
            {"id": "link-1", "event": event.model_dump(mode="json"), "url": "https://x.test/b"}
        ],
        "bookings": [],
    }

    result = await booking_tools.calendar_booking_links(_ctx())

    (link,) = result["links"]
    assert link["link"]["Approval"] == "You approve each booking"
    assert link["link"]["Status"] == "Paused"
    assert link["link"]["Uses"] == "Can be booked more than once"
    assert _leaks(result) == []


def test_the_leak_check_catches_raw_settings() -> None:
    assert _leaks({"event": {"max_uses": 1}}) == ["max_uses"]
