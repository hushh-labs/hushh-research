"""A meeting request names several people; One keeps the ones it found (UAT-20, UAT-21)."""

from types import SimpleNamespace

import pytest

from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.agents.calendar.guest_resolution import guest_question
from hushh_mcp.one_adk import email_draft_recipients
from hushh_mcp.one_adk.person_lookup import CONNECTIONS, DIRECTORY, PersonLookup

ROWS = [{"displayName": "Asha", "email": "asha@example.com", "publicPersonRef": "asha"}]


def _context() -> SimpleNamespace:
    return SimpleNamespace(state={"hussh:user_id": "owner"})


@pytest.mark.asyncio
async def test_keeps_found_attendees_and_reports_the_rest_in_one_result(monkeypatch):
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: ROWS)
    emails, follow_up = await calendar_tools._resolve_calendar_connection_attendees(
        _context(), None, ["Asha", "Bo", "Cy"]
    )
    assert emails == []
    assert follow_up is not None
    assert [(person["name"], person["status"]) for person in follow_up["people"]] == [
        ("Asha", "matched_unique"),
        ("Bo", "not_found"),
        ("Cy", "not_found"),
    ]
    assert follow_up["message"] == "Ready to invite: Asha. Not ready yet: Bo, Cy."
    assert "Keep the time, length and every guest" in follow_up["next_step"]
    assert "Never ask again for someone already found" in follow_up["next_step"]


@pytest.mark.asyncio
async def test_lookup_outage_offers_a_retry_without_a_code(monkeypatch):
    def unavailable(_owner: str) -> list:
        raise TimeoutError("synthetic")

    monkeypatch.setattr(email_draft_recipients, "_active_connections", unavailable)
    _, follow_up = await calendar_tools._resolve_calendar_connection_attendees(
        _context(), None, ["Asha"]
    )
    assert follow_up is not None
    assert follow_up["reason_code"] == "recipient_lookup_unavailable"
    assert follow_up["people"][0]["status"] == "search_unavailable_or_timeout"
    assert "recipient_lookup_unavailable" not in follow_up["message"]
    assert "try again" in follow_up["next_step"] and "Never show" in follow_up["next_step"]


def test_a_directory_outage_never_blames_the_owners_connections():
    missing = PersonLookup(
        "Bo",
        "search_unavailable_or_timeout",
        searched=(CONNECTIONS,),
        unavailable=(DIRECTORY,),
    )
    question = guest_question([missing])
    assert question is not None
    assert "connections" not in question["message"].lower()
    assert (
        question["message"] == "Other people you can search on Hussh couldn't be checked just now."
    )
    failed = PersonLookup(
        "Bo", "search_unavailable_or_timeout", searched=(), unavailable=(CONNECTIONS,)
    )
    assert "connections" in (guest_question([failed]) or {})["message"]


@pytest.mark.asyncio
async def test_everyone_found_needs_no_question(monkeypatch):
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: ROWS)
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
