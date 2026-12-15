"""Calendar gaps are used only as proposal windows, never as booking authority."""

import pytest

from hushh_mcp.services.mail_proposals import options, valid

NOW = {"date": "2026-12-11", "timezone": "Asia/Kolkata"}


@pytest.mark.asyncio
async def test_free_time_is_local_and_the_whole_slot_must_fit():
    async def windows(day, zone):
        assert zone == NOW["timezone"]
        return [
            {"start_at": day + "T04:30:00Z", "end_at": day + "T04:45:00Z"},
            {"start_at": day + "T08:30:00Z", "end_at": day + "T09:00:00Z"},
        ]

    labels = await options(NOW, windows)
    assert labels == ["Mon 14 Dec 14:00 IST", "Tue 15 Dec 14:00 IST"]
    assert not valid("Sorry we missed each other. What time works?", labels)
    assert not valid(" or ".join(labels), labels)
    assert valid("Sorry we missed each other. Could we try " + " or ".join(labels) + "?", labels)


@pytest.mark.asyncio
async def test_calendar_unavailable_and_busy_are_different():
    async def denied(*args):
        raise PermissionError

    async def busy(*args):
        return []

    assert len(await options(NOW, denied)) == 2
    assert await options(NOW, busy) == []
