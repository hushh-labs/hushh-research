"""One status per named person, in every order, with outages never read as absence."""

from __future__ import annotations

import json
from itertools import permutations
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.genai import types

from hushh_mcp.one_adk import (
    action_tools,
    email_draft_recipients,
    email_draft_tool,
    person_lookup,
    tool_scoping,
)

OWNER = "synthetic-owner"
ROSTER = [
    {"displayName": "Ari Vale", "email": "ari@example.com", "publicPersonRef": "ari"},
    {"displayName": "Bo Reed", "email": "bo.home@example.com", "publicPersonRef": "bo1"},
    {"displayName": "Bo Reed", "email": "bo@work.example", "publicPersonRef": "bo2"},
]


@pytest.fixture
def world(monkeypatch):
    """A synthetic roster and a signed directory reader. No network, no database."""
    directory = Mock(
        side_effect=lambda _kind, _owner, *, command: {
            "projection": {
                "status": "observed",
                "items": [
                    {"name": name, "relationship": "none", "email": "leak@example.net"}
                    for name in ("Dev Kumar", "Nalia Shore")
                    if name[:3].lower() == command["query"][:3].lower()
                ],
                "hasMore": False,
            }
        }
    )
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: ROSTER)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(client=SimpleNamespace(read=directory)),
    )
    return directory


@pytest.mark.parametrize("order", list(permutations(["Ari", "Bo", "Dev"])))
async def test_every_guest_order_returns_the_same_complete_result(world, order):
    people = await person_lookup.lookup_people(OWNER, list(order), directory_names=order)

    assert [person.name for person in people] == list(order)
    by_name = {person.name: person.public() for person in people}
    assert by_name["Ari"]["status"] == "matched_unique"
    assert by_name["Bo"]["status"] == "ambiguous"
    assert {choice["email"] for choice in by_name["Bo"]["choices"]} == {
        "bo.home@example.com",
        "bo@work.example",
    }
    assert by_name["Dev"]["status"] == "discoverable_unconnected"
    assert by_name["Dev"]["directory_matches"] == [{"name": "Dev Kumar", "relationship": "none"}]
    assert "leak@example.net" not in str(by_name)


async def test_similar_missing_and_unavailable_are_three_different_answers(world):
    similar, missing = await person_lookup.lookup_people(
        OWNER, ["Nalya", "Zed"], directory_names=["Nalya", "Zed"]
    )
    assert similar.status == "similar_name_needs_clarification"
    assert similar.suggestions[0]["name"] == "Nalia Shore"
    assert missing.status == "not_found"
    assert missing.searched == ("connections", "hussh_directory")

    world.side_effect = TimeoutError("synthetic")
    [unknown] = await person_lookup.lookup_people(OWNER, ["Zed"], directory_names=["Zed"])
    assert unknown.status == "search_unavailable_or_timeout"
    assert unknown.unavailable == ("hussh_directory",)
    assert unknown.searched == ("connections",) and not unknown.unchecked


async def test_a_name_the_owner_did_not_say_never_leaves_the_roster(world):
    [person] = await person_lookup.lookup_people(OWNER, ["Dev"], directory_names=[])
    assert person.status == "not_found" and person.searched == ("connections",)
    assert person.unchecked == ("hussh_directory",) and not person.unavailable
    world.assert_not_called()


def _said(*texts, surface="typed_chat"):
    events = [
        SimpleNamespace(
            author="user",
            invocation_id=f"turn-{index}",
            content=types.Content(role="user", parts=[types.Part(text=text)]),
        )
        for index, text in enumerate(texts)
    ]
    return SimpleNamespace(
        state={"temp:one_execution_surface": surface},
        invocation_id=events[-1].invocation_id,
        user_content=events[-1].content,
        session=SimpleNamespace(events=events),
    )


@pytest.mark.parametrize(
    ("texts", "allowed"),
    [
        (["find Lani"], True),
        (["I meant Lani, only in my Hussh connections"], False),
        (["look for Lani in my connections only"], False),
        (["search only my connections on Hussh for Lani"], False),
        (["find Lani, but don't search the directory"], False),
        (["find Lani, not outside my connections"], False),
        # The limit stays until the owner lifts it.
        (["only my connections please", "what about Lani?"], False),
        (["only my connections please", "ok check the directory for Lani"], True),
        (["only my connections please", "look for Lani outside my connections"], True),
        (["is Lani in the directory, not just my connections"], True),
        (["is Lani one of my connections?"], True),
    ],
)
def test_the_owners_limit_on_where_to_look_is_kept_in_code(texts, allowed):
    context = _said(*texts)
    assert person_lookup.owner_said(context, ["Lani"]) == (["Lani"] if allowed else [])
    assert person_lookup.owner_said(context, ["Invented"]) == []


def test_a_roster_name_that_is_an_address_never_matches():
    rows = [{"displayName": "dev@example.com", "email": "dev@example.com"}]
    assert person_lookup.match_connection(rows, "Dev").status == "not_found"


@pytest.mark.parametrize(
    ("said", "status"),
    [
        ("Ros", "matched_unique"),
        ("Nali", "similar_name_needs_clarification"),
        ("Nalia", "matched_unique"),
        ("Nalia Sho", "matched_unique"),
    ],
)
def test_a_short_form_matches_but_one_missing_letter_is_asked_about(said, status):
    rows = [
        {"displayName": "Rosalind Jay", "email": "ros@example.com"},
        {"displayName": "Nalia Shore", "email": "nalia@example.com"},
    ]
    person = person_lookup.match_connection(rows, said)
    assert person.status == status
    if status != "matched_unique":
        assert person.suggestions == ({"name": "Nalia Shore", "source": "connections"},)


@pytest.mark.parametrize("connected", [True, False])
def test_an_information_request_asks_about_a_close_name_too(monkeypatch, connected):
    row = {"displayName": "Nalia Shore", "publicPersonRef": "nalia"}
    service = SimpleNamespace(list_connections=lambda user_id: [row] if connected else [])
    monkeypatch.setattr(action_tools, "_directory_candidates", lambda *_args: ([row], True))
    with pytest.raises(action_tools.InformationPersonAmbiguous) as asked:
        action_tools._resolve_person_for_information(service, OWNER, "Nali")
    assert asked.value.candidates == [row]
    found = action_tools._resolve_person_for_information(service, OWNER, "Nalia")
    assert found == ("nalia", "Nalia Shore")


@pytest.mark.parametrize("name", ["Rosalind", "Ros Jay"])
def test_an_information_request_never_searches_a_name_one_made_up(monkeypatch, name):
    searched = Mock(return_value=([{"displayName": "Rosalind Jay", "publicPersonRef": "r"}], True))
    monkeypatch.setattr(action_tools, "_directory_candidates", searched)
    service = SimpleNamespace(list_connections=lambda user_id: [])
    context = _said("share Ros's address with me")
    with pytest.raises(action_tools.ConsentLifecycleError) as refused:
        action_tools._resolve_person_for_information(service, OWNER, name, context)
    assert refused.value.code == "PERSON_NOT_FOUND"
    searched.assert_not_called()
    found = action_tools._resolve_person_for_information(service, OWNER, "Ros", context)
    assert found == ("r", "Rosalind Jay")
    assert searched.call_args.args[-1] == "Ros"


NARROW = [
    "Find Lani. No one outside my connections",
    "Find Lani. No need to check the directory",
    "Find Lani, there is no reason to look beyond my connections",
    "Lani please, nobody outside my network",
    "Lani, you needn't search the directory",
    "Lani. Not the directory",
    "Lani, the directory isn't needed",
]


@pytest.mark.parametrize("text", NARROW)
async def test_one_limit_holds_on_every_surface(monkeypatch, world, text):
    """General, Calendar, Email and Information read the same decision."""
    from hushh_mcp.agents.calendar import guest_review
    from tests.agents.test_calendar_guest_review import Chat

    directory = Mock(return_value=([], True))
    monkeypatch.setattr(action_tools, "_directory_candidates", directory)
    context = _said(text)
    general = await action_tools._connection_query_people(context, OWNER, ROSTER, "Lani")
    fields = {**dict.fromkeys(email_draft_tool._FIELD_LIMITS, ""), "recipient_names": "Lani"}
    refusal = await email_draft_tool.draft_envelope(OWNER, fields, {})
    allowed = person_lookup.owner_said(context, ["Lani"])
    email = await email_draft_tool.with_people(OWNER, refusal, ["Lani"], directory_names=allowed)
    with pytest.raises(action_tools.ConsentLifecycleError):
        action_tools._resolve_person_for_information(
            SimpleNamespace(list_connections=lambda user_id: []), OWNER, "Lani", context
        )
    chat = Chat(monkeypatch)
    chat.reader.people[text] = ["Lani"]
    calendar = await guest_review.review_guests(
        chat.context(text), user_id=OWNER, action="create", attendee_names=["Lani"]
    )
    world.assert_not_called()
    directory.assert_not_called()
    for people in (general, email["people"], calendar.question["people"]):
        assert people[0]["unchecked"] == [person_lookup.DIRECTORY]


async def test_an_email_refusal_never_carries_an_address_one_could_pass_back(world):
    fields = {**dict.fromkeys(email_draft_tool._FIELD_LIMITS, ""), "recipient_names": "Bo"}
    envelope = await email_draft_tool.draft_envelope(OWNER, fields, {})
    result = await email_draft_tool.with_people(OWNER, envelope, ["Bo"], directory_names=[])
    [bo] = result["people"]
    assert bo["status"] == "ambiguous" and len(bo["choices"]) == 2
    assert "@" not in json.dumps(result)
    assert len({choice["mailbox_hint"] for choice in bo["choices"]}) == 2


async def test_email_refusal_covers_everyone_named(world):
    fields = dict.fromkeys(email_draft_tool._FIELD_LIMITS, "")
    fields["recipient_names"] = "Dev, Bo and Ari"
    names = email_draft_tool.draft_names(fields)
    envelope = await email_draft_tool.draft_envelope(OWNER, fields, {})
    result = await email_draft_tool.with_people(OWNER, envelope, names, directory_names=names)
    assert result["status"] == envelope["status"]
    assert {person["name"]: person["status"] for person in result["people"]} == {
        "Dev": "discoverable_unconnected",
        "Bo": "ambiguous",
        "Ari": "matched_unique",
    }


async def test_people_question_reports_an_unconnected_hussh_member(monkeypatch, world):
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=(OWNER, None))
    )
    monkeypatch.setattr(person_lookup, "owner_said", lambda _context, names: names)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=world), list_connections=lambda **_: ROSTER
        ),
    )
    result = await action_tools.list_my_connections(SimpleNamespace(state={}), query="Dev")
    assert result["connections"] == []
    assert result["people"][0]["status"] == "discoverable_unconnected"


def test_information_lookup_separates_an_outage_from_nobody_found():
    statuses = []
    for response in ({"items": [], "hasMore": False}, TimeoutError("synthetic timeout")):
        lookup = Mock()
        lookup.list_connections.return_value = []
        lookup.search_directory.side_effect = [response]
        with pytest.raises(action_tools.ConsentLifecycleError) as err:
            action_tools._resolve_person_for_information(lookup, OWNER, "Nali")
        statuses.append(
            action_tools._information_person_error(err.value, SimpleNamespace(state={}), OWNER)
        )
    assert [item["status"] for item in statuses] == ["not_found", "search_unavailable_or_timeout"]


@pytest.mark.parametrize("owner_cloud", [True, False])
def test_contacts_is_offered_only_where_policy_allows_it(monkeypatch, owner_cloud):
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.owner_cloud_agent", lambda: owner_cloud)
    tool = tool_scoping.build_load_tools()
    result = tool(["contacts"])
    assert ("- contacts:" in tool.__doc__) is owner_cloud
    assert ("contacts" in result["available"]) is owner_cloud
    assert ("contacts" in result["tools"]) is owner_cloud
    assert result["status"] == ("ok" if owner_cloud else "unavailable_here")
