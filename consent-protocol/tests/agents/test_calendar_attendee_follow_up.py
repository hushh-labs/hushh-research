"""A meeting request names several people; One keeps the ones it found (UAT-20, UAT-21)."""

from types import SimpleNamespace

import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.one_adk import email_draft_recipients

CONNECTIONS = {"Asha": "asha@example.com"}


async def _fake_resolve(user_id: str, *, recipient_names: str = "", **_: str) -> dict:
    names = [name.strip() for name in recipient_names.split(",") if name.strip()]
    for name in names:
        if name not in CONNECTIONS:
            return {"status": "recipient_not_found", "name": name, "message": "not found"}
    return {
        "status": "ok",
        "to": ", ".join(CONNECTIONS[name] for name in names),
        "recipients": [{"name": name, "role": "to"} for name in names],
    }


def _context() -> SimpleNamespace:
    return SimpleNamespace(state={"hussh:user_id": "owner"})


@pytest.mark.asyncio
async def test_keeps_found_attendees_and_asks_only_for_the_rest(monkeypatch):
    monkeypatch.setattr(email_draft_recipients, "resolve_draft_recipients", _fake_resolve)
    emails, follow_up = await calendar_tools._resolve_calendar_connection_attendees(
        _context(), None, ["Asha", "Bo", "Cy"]
    )
    assert emails == []
    assert follow_up is not None
    assert follow_up["found_attendees"] == ["Asha"]
    assert follow_up["missing_attendees"] == ["Bo", "Cy"]
    assert follow_up["message"] == (
        "Found Asha in your connections. Still need an email address for Bo, Cy."
    )
    assert "Never ask again for someone already found" in follow_up["next_step"]


@pytest.mark.asyncio
async def test_lookup_outage_offers_a_retry_without_a_code(monkeypatch):
    async def unavailable(user_id: str, **_: str) -> dict:
        return {"status": "recipient_lookup_unavailable", "message": "unavailable"}

    monkeypatch.setattr(email_draft_recipients, "resolve_draft_recipients", unavailable)
    _, follow_up = await calendar_tools._resolve_calendar_connection_attendees(
        _context(), None, ["Asha"]
    )
    assert follow_up is not None
    assert "recipient_lookup_unavailable" not in follow_up["message"]
    assert "try again" in follow_up["next_step"] and "Never show" in follow_up["next_step"]


@pytest.mark.asyncio
async def test_everyone_found_needs_no_question(monkeypatch):
    monkeypatch.setattr(email_draft_recipients, "resolve_draft_recipients", _fake_resolve)
    emails, follow_up = await calendar_tools._resolve_calendar_connection_attendees(
        _context(), ["guest@example.org"], ["Asha"]
    )
    assert follow_up is None
    assert emails == ["guest@example.org", "asha@example.com"]


@pytest.mark.parametrize(
    "tool", [calendar_tools.propose_calendar_event, calendar_tools.propose_calendar_reschedule]
)
def test_booking_tools_tell_one_to_invite_people_by_name(tool):
    """UAT-20: One asked for an email because no model-facing contract named attendee_names."""
    from google.adk.tools.function_tool import FunctionTool

    description = FunctionTool(tool)._get_declaration().description
    assert "attendee_names" in description
    assert "connections" in description


def test_owner_calendar_cue_names_people_by_name_without_contacts():
    from hushh_mcp.one_adk import prompt_kernel

    surface = prompt_kernel.STATE_EXECUTION_SURFACE
    cue = prompt_kernel._build_mail_calendar_cue(
        lambda key: "typed_chat" if key == surface else None,
        mail_admitted=False,
        providers=frozenset({"calendar"}),
        timezone_val="UTC",
        include_clock=False,
        pinned_instant=None,
        is_owner_pod=True,
    )
    assert "attendee_names" in cue
