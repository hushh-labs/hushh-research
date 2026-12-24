"""The Calendar review boundary through One's real ADK tools. No model or provider network."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.one_adk import email_draft_recipients
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from tests.agents.test_calendar_request_scope import call, chat

pytestmark = pytest.mark.usefixtures("calendar_participants")

CASES = {
    # case: (guests in the owner's words, tool arguments, invited guests or None)
    "incomplete": ("Alex, Taylor, Robin and Drew", {"attendee_names": ["Alex", "Taylor"]}, None),
    "preselected": ("Robin", {"attendees": ["robin1@example.org"]}, None),
    "bare_duplicate": ("Robin", {"attendee_names": ["Robin"]}, None),
    "complete": ("Alex and Taylor", {"attendee_names": ["Alex", "Taylor"]}, 2),
}


@pytest.mark.parametrize("case", list(CASES))
async def test_review_appears_only_when_every_guest_is_settled(monkeypatch, case):
    # Real ADK request and plan validation; provider I/O and the model are replaced.
    validator = GoogleCalendarService(db=SimpleNamespace(), connections=SimpleNamespace())
    rows = [
        {"displayName": name, "email": f"{handle}@example.org", "publicPersonRef": handle}
        for name, handle in [
            ("Robin Lee", "robin1"),
            ("Robin Lee", "robin2"),
            ("Alex", "alex"),
            ("Taylor", "taylor"),
        ]
    ]
    monkeypatch.setattr(email_draft_recipients, "_active_connections", Mock(return_value=rows))
    names, args, invited = CASES[case]
    reviewed = []

    async def validate(*, user_id, action, payload, **_kwargs):
        plan = validator._validate_plan(action=action, payload=payload)
        reviewed.append(len(plan["attendees"]))
        return {"proposal_id": "synthetic", "expires_at": "2099-11-06T00:00:00Z", "plan": plan}

    service = SimpleNamespace(propose=AsyncMock(side_effect=validate), execute=AsyncMock())
    responses, session, _ = await chat(
        monkeypatch,
        f"Prepare a meeting with {names} on Nov 6, 2099 at 9 AM IST for 30 minutes. Review only.",
        [
            [
                call(
                    "propose_calendar_event",
                    title=f"Call with {names}",
                    start_at="2099-11-06T09:00:00+05:30",
                    end_at="2099-11-06T09:30:00+05:30",
                    **args,
                )
            ]
        ],
        service,
        ["create"],
    )
    status = responses[-1].response["status"]
    card = bool(session.state.get("hussh:pending_directive:calendar"))
    service.execute.assert_not_awaited()
    if invited is None:
        assert (status, card, reviewed) == ("input_required", False, [])
    else:
        assert (status, card, reviewed) == ("confirmation_required", True, [invited])
