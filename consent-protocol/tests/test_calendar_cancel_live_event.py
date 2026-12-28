"""A cancellation names the event as Calendar holds it now, and never needs a reason."""

import pytest

from hushh_mcp.agents.calendar import tools
from tests import pod_connector_harness as h
from tests.test_pod_actions import EVENTS, OWNER_SESSION, _client, agent  # noqa: F401


def _event(start, end, title="Lunch"):
    return {
        "id": "evt1",
        "etag": '"version"',
        "summary": title,
        "attendees": [],
        "start": start,
        "end": end,
    }


LISTED = _event({"dateTime": "2026-12-28T16:00:00Z"}, {"dateTime": "2026-12-28T16:30:00Z"})
MOVED = _event(
    {"dateTime": "2026-12-29T18:00:00Z"}, {"dateTime": "2026-12-29T18:30:00Z"}, "Late lunch"
)


async def _cancel(google, live, **args):
    google.on("GET", EVENTS, {"items": [LISTED]})
    google.on("GET", f"{EVENTS}/evt1", live)
    google.on("DELETE", f"{EVENTS}/evt1", {})
    context = h.tool_context(**{"hussh:timezone": "America/Los_Angeles"})
    assert (await tools.calendar_summary(context))["status"] == "ok"
    return await tools.propose_calendar_cancellation(context, event_id="evt1", **args)


@pytest.mark.parametrize("reason", [None, "", "  "])
async def test_a_moved_event_is_named_at_its_new_time_without_asking_why(agent, reason):  # noqa: F811
    _log, _tokens, google = agent
    result = await _cancel(google, MOVED, reason=reason)
    assert result["status"] == "confirmation_required", result
    assert result["event_now"] == {
        "title": "Late lunch",
        "date": "Tue, Dec 29",
        "time": "10:00 AM - 10:30 AM PST",
    }
    assert "event_now" in result["message"]
    assert "reason" not in result["directive"]["payload"]["summary"].casefold()
    # Still only a review: the owner's tap is what cancels it, once.
    assert google.calls("DELETE", f"{EVENTS}/evt1") == []
    with _client() as client:
        confirmed = client.post(
            f"/api/one/pod/actions/{result['proposal_id']}/confirm", headers=OWNER_SESSION
        )
    assert confirmed.status_code == 200, confirmed.json()
    assert len(google.calls("DELETE", f"{EVENTS}/evt1")) == 1


async def test_a_reason_the_owner_gave_is_kept_in_their_words(agent):  # noqa: F811
    _log, _tokens, google = agent
    result = await _cancel(google, MOVED, reason=" Ari is unwell ")
    assert result["status"] == "confirmation_required"
    assert result["plan"]["cancel_reason"] == "Ari is unwell"


async def test_an_all_day_event_is_named_by_its_days(agent):  # noqa: F811
    _log, _tokens, google = agent
    live = _event({"date": "2026-12-30"}, {"date": "2027-01-01"}, "Offsite")
    result = await _cancel(google, live)
    assert result["event_now"] == {
        "title": "Offsite",
        "date": "Wed, Dec 30 to Thu, Dec 31",
        "time": "All day",
    }


def test_the_tool_text_never_asks_for_a_reason():
    text = " ".join((tools.propose_calendar_cancellation.__doc__ or "").split())
    assert "``reason`` is optional" in text and "do not ask for it" in text
    assert "event_now" in text
