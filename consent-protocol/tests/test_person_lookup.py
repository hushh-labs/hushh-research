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
    agent_tree,
    choice_answer,
    email_draft_recipients,
    email_draft_tool,
    email_recipient_offer,
    person_lookup,
    tool_scoping,
)
from tests.agents.calendar_participants import ones_question, spoken
from tests.helpers.choice_reader import ChoiceReader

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
    monkeypatch.setattr(choice_answer, "_ask", ChoiceReader())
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
    assert missing.searched == ("connections", "people_on_hussh")

    world.side_effect = TimeoutError("synthetic")
    [unknown] = await person_lookup.lookup_people(OWNER, ["Zed"], directory_names=["Zed"])
    assert unknown.status == "search_unavailable_or_timeout"
    assert unknown.unavailable == ("people_on_hussh",)
    assert unknown.searched == ("connections",) and not unknown.unchecked


async def test_only_saved_task_addresses_need_no_roster_and_do_not_claim_it(monkeypatch):
    """A settled recipient is reusable for this task without rereading connections."""
    roster = AsyncMock()
    monkeypatch.setattr(person_lookup, "active_connections", roster)
    held = {"ankit": {"name": "Ankit", "email": "ankit@example.com", "connection": False}}
    [found] = await person_lookup.lookup_people(OWNER, ["Ankit"], settled=held)
    assert found.address == held["ankit"]["email"]
    assert found.public()["searched"] == [person_lookup.THIS_CHAT]
    roster.assert_not_awaited()

    # A settled connection still needs a live check and cannot survive revocation.
    held["ankit"]["connection"] = True
    roster.return_value = []
    [gone] = await person_lookup.lookup_people(OWNER, ["Ankit"], settled=held)
    assert gone.status == "not_found" and gone.address is None
    roster.assert_awaited_once_with(OWNER)


async def test_a_name_the_owner_did_not_say_never_leaves_the_roster(world):
    [person] = await person_lookup.lookup_people(OWNER, ["Dev"], directory_names=[])
    assert person.status == "not_found" and person.searched == ("connections",)
    assert person.unchecked == ("people_on_hussh",) and not person.unavailable
    world.assert_not_called()


def _said(*texts, surface="typed_chat", scope="inherit"):
    events = [
        SimpleNamespace(
            author="user",
            invocation_id=f"turn-{index}",
            content=types.Content(role="user", parts=[types.Part(text=text)]),
        )
        for index, text in enumerate(texts)
    ]
    context = SimpleNamespace(
        state={"temp:one_execution_surface": surface},
        invocation_id=events[-1].invocation_id,
        user_content=events[-1].content,
        session=SimpleNamespace(events=events),
    )
    person_lookup.apply_people_scope(context, scope)
    return context


@pytest.mark.parametrize(
    ("text", "scope", "allowed"),
    [
        ("find Lani", "inherit", True),
        ("meet Lani outside work hours", "inherit", True),
        ("find Lani in my connections, nowhere else", "connections", False),
        ("sirf mere connections mein Lani ko dhoondo", "connections", False),
        ("I meant Lani, only in my Hussh connections", "connections", False),
        ("look for Lani in my connections only", "connections", False),
        ("search only my connections on Hussh for Lani", "connections", False),
        ("find Lani, but don't search the directory", "no_directory", False),
        ("find Lani, not outside my connections", "connections", False),
        ("is Lani in the directory, not just my connections", "anywhere", True),
        ("is Lani one of my connections?", "inherit", True),
    ],
)
def test_the_owners_limit_on_where_to_look_is_kept_in_code(text, scope, allowed):
    """Enforce One's typed scope without interpreting the owner's wording in the host."""
    context = _said(text, scope=scope)
    assert person_lookup.owner_said(context, ["Lani"]) == (["Lani"] if allowed else [])
    assert person_lookup.owner_said(context, ["Invented"]) == []


@pytest.mark.parametrize(
    ("follow_up", "scope", "allowed"),
    [
        ("what about Lani?", "inherit", False),
        ("ok check the directory for Lani", "anywhere", True),
        ("look for Lani outside my connections", "anywhere", True),
    ],
)
def test_only_a_later_owner_turn_can_lift_the_limit(follow_up, scope, allowed):
    earlier = _said("only my connections please", scope="connections")
    person_lookup.apply_people_scope(earlier, "anywhere")
    assert person_lookup.connections_only(earlier)
    context = _said("only my connections please", follow_up)
    context.state = earlier.state
    person_lookup.apply_people_scope(context, scope)
    assert person_lookup.owner_said(context, ["Lani"]) == (["Lani"] if allowed else [])


@pytest.mark.parametrize("taint", ["external_read", "continuation"])
async def test_untrusted_content_cannot_lift_a_thread_limit(world, past, taint):
    """A hidden or externally influenced turn cannot switch on additional sources."""
    from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXTERNAL_READ

    first = _said("my connections only", scope="connections")
    context = _said("my connections only", "find Jhumma")
    context.state = first.state
    if taint == "external_read":
        context.state[STATE_EXTERNAL_READ] = context.invocation_id
    else:
        context.state[STATE_CONNECTOR_CONTINUATION] = {"provider": "calendar"}
    person_lookup.apply_people_scope(context, "anywhere")
    await _look(context, "Jhumma")
    world.assert_not_called()
    past.assert_not_awaited()


async def test_owner_words_enforce_connections_only_when_people_scope_omitted(
    monkeypatch, world, past
):
    """A missed optional people_scope argument must never widen an explicit owner limit."""
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=(OWNER, None))
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=world), list_connections=lambda **_: ROSTER
        ),
    )
    context = _said("Only search my connections for Sam, not the directory")
    assert person_lookup.search_scope(context) == "connections"
    assert person_lookup.connections_only(context)
    assert person_lookup.owner_said(context, ["Sam"]) == []

    # Model calls list_my_connections with NO people_scope argument -> still connections-only.
    result = await action_tools.list_my_connections(context, query="Sam")
    assert result["people"][0]["unchecked"] == [person_lookup.DIRECTORY]
    world.assert_not_called()
    past.assert_not_awaited()

    # Same-turn lift attempt cannot override the owner's own narrowing words.
    person_lookup.apply_people_scope(context, "anywhere")
    assert person_lookup.connections_only(context)

    # Unrelated "outside" phrasing still does not false-positive without a limit.
    open_context = _said("meet Sam outside work hours")
    assert person_lookup.search_scope(open_context) == "anywhere"
    assert person_lookup.owner_said(open_context, ["Sam"]) == ["Sam"]


@pytest.mark.parametrize("surface", ["voice", "live_voice"])
async def test_voice_surface_enforces_narrowing_from_typed_scope_and_owner_words(
    monkeypatch, world, past, surface
):
    """Narrowing works on non-typed surfaces, whether from people_scope or owner words."""
    directory_candidates = Mock(return_value=([], True))
    monkeypatch.setattr(action_tools, "_directory_candidates", directory_candidates)
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=(OWNER, None))
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=world), list_connections=lambda **_: ROSTER
        ),
    )

    # 1. Explicit people_scope="connections" on voice must narrow even with neutral text.
    typed_voice = _said("find Sam", surface=surface, scope="connections")
    assert person_lookup.search_scope(typed_voice) == "connections"
    assert person_lookup.connections_only(typed_voice)
    with pytest.raises(action_tools.ConsentLifecycleError) as refused:
        action_tools._resolve_person_for_information(
            SimpleNamespace(list_connections=lambda user_id: []), OWNER, "Sam", typed_voice
        )
    assert refused.value.code == "PERSON_NOT_FOUND"
    directory_candidates.assert_not_called()

    # 2. Owner words on voice enforce narrowing even when model omits people_scope.
    spoken_voice = _said("Only search my connections for Sam, not the directory", surface=surface)
    assert person_lookup.search_scope(spoken_voice) == "connections"
    assert person_lookup.connections_only(spoken_voice)
    result = await action_tools.list_my_connections(spoken_voice, query="Sam")
    assert result["people"][0]["unchecked"] == [person_lookup.DIRECTORY]
    world.assert_not_called()
    past.assert_not_awaited()


async def test_word_floor_and_voice_narrowing_persist_on_later_turns(world, past):
    """A connections-only limit from words or voice persists onto follow-up turns."""
    # Case A: First turn narrowed via owner words with NO people_scope passed (and tool called).
    first = _said("Only search my connections for Sam, not the directory")
    assert person_lookup.connections_only(first)
    follow_up = _said("Only search my connections for Sam, not the directory", "what about Jhumma?")
    follow_up.state = first.state
    person_lookup.apply_people_scope(follow_up, "inherit")
    assert person_lookup.search_scope(follow_up) == "connections"
    [person] = await _look(follow_up, "Jhumma")
    assert person.unchecked == (person_lookup.DIRECTORY,)
    world.assert_not_called()
    past.assert_not_awaited()

    # Case B: First turn never called a lookup tool; follow-up still inherits the word floor.
    uncalled_follow_up = _said(
        "Only search my connections for Sam, not the directory", "what about Jhumma?"
    )
    assert person_lookup.search_scope(uncalled_follow_up) == "connections"
    assert person_lookup.owner_said(uncalled_follow_up, ["Jhumma"]) == []

    # Case C: Voice narrowing persists onto a subsequent voice turn.
    voice_first = _said("find Sam", surface="voice", scope="connections")
    voice_later = _said("find Sam", "what about Jhumma?", surface="voice")
    voice_later.state = voice_first.state
    person_lookup.apply_people_scope(voice_later, "inherit")
    assert person_lookup.search_scope(voice_later) == "connections"
    assert person_lookup.connections_only(voice_later)


async def test_explicit_lift_in_untainted_typed_chat_and_refusal_when_tainted_or_voice(world, past):
    """Untainted typed_chat lifts cleanly; voice and tainted turns cannot; later words re-narrow."""
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXTERNAL_READ

    first = _said("Only search my connections for Sam, not the directory")
    assert person_lookup.connections_only(first)

    # Voice cannot lift a connections-only limit.
    voice_lift = _said(
        "Only search my connections for Sam, not the directory",
        "ok check the directory for Dev",
        surface="voice",
    )
    voice_lift.state = {**first.state, "temp:one_execution_surface": "voice"}
    person_lookup.apply_people_scope(voice_lift, "anywhere")
    assert person_lookup.connections_only(voice_lift)

    # Tainted typed_chat cannot lift a connections-only limit.
    tainted_lift = _said(
        "Only search my connections for Sam, not the directory",
        "ok check the directory for Dev",
    )
    tainted_lift.state = {**first.state, STATE_EXTERNAL_READ: tainted_lift.invocation_id}
    person_lookup.apply_people_scope(tainted_lift, "anywhere")
    assert person_lookup.connections_only(tainted_lift)

    # Untainted typed_chat lifts cleanly and persists on a neutral follow-up turn.
    lifted = _said(
        "Only search my connections for Sam, not the directory",
        "ok check the directory for Dev",
    )
    lifted.state = dict(first.state)
    person_lookup.apply_people_scope(lifted, "anywhere")
    assert person_lookup.search_scope(lifted) == "anywhere"
    assert not person_lookup.connections_only(lifted)
    assert person_lookup.owner_said(lifted, ["Dev"]) == ["Dev"]
    [dev] = await _look(lifted, "Dev")
    assert dev.status == "discoverable_unconnected"
    assert world.called

    neutral_after_lift = _said(
        "Only search my connections for Sam, not the directory",
        "ok check the directory for Dev",
        "what about Nalia?",
    )
    neutral_after_lift.state = lifted.state
    assert person_lookup.search_scope(neutral_after_lift) == "anywhere"

    # A later narrowing after a lift enforces the limit again even without people_scope.
    renarrowed = _said(
        "Only search my connections for Sam, not the directory",
        "ok check the directory for Dev",
        "what about Nalia?",
        "actually only search my connections for Raj",
    )
    renarrowed.state = neutral_after_lift.state
    assert person_lookup.search_scope(renarrowed) == "connections"
    assert person_lookup.connections_only(renarrowed)


async def test_connect_retry_inherits_scope_until_an_explicit_later_expansion(world, past):
    """A connect retry inherits the prior owner limit, including on a later untainted typed turn."""
    from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXTERNAL_READ

    # 1. Same turn cannot lift via a connection request (neither word floor nor stored scope).
    same_turn = _said("Only search my connections for Dev", scope="connections")
    person_lookup.apply_people_scope(same_turn, "inherit")
    assert person_lookup.search_scope(same_turn) == "connections"
    assert person_lookup.connections_only(same_turn)

    # 2. Later typed turn that repeats the limit cannot lift via a connection request.
    repeated_limit = _said(
        "Only search my connections for Sam",
        "Connect with Dev, only in my connections",
    )
    repeated_limit.state = dict(same_turn.state)
    person_lookup.apply_people_scope(repeated_limit, "inherit")
    assert person_lookup.search_scope(repeated_limit) == "connections"
    assert person_lookup.connections_only(repeated_limit)

    # 3. Voice turn cannot lift via a connection request.
    voice_connect = _said(
        "Only search my connections for Sam",
        "Connect with Dev",
        surface="voice",
    )
    voice_connect.state = {**same_turn.state, "temp:one_execution_surface": "voice"}
    person_lookup.apply_people_scope(voice_connect, "inherit")
    assert person_lookup.search_scope(voice_connect) == "connections"
    assert person_lookup.connections_only(voice_connect)

    # 4. External-read tainted or connector-continuation turn cannot lift via a connection request.
    tainted_connect = _said("Only search my connections for Sam", "Connect with Dev")
    tainted_connect.state = {**same_turn.state, STATE_EXTERNAL_READ: tainted_connect.invocation_id}
    person_lookup.apply_people_scope(tainted_connect, "inherit")
    assert person_lookup.search_scope(tainted_connect) == "connections"
    await _look(tainted_connect, "Dev")
    world.assert_not_called()
    past.assert_not_awaited()

    cont_connect = _said("Only search my connections for Sam", "Connect with Dev")
    cont_connect.state = {**same_turn.state, STATE_CONNECTOR_CONTINUATION: {"provider": "calendar"}}
    person_lookup.apply_people_scope(cont_connect, "inherit")
    assert person_lookup.search_scope(cont_connect) == "connections"

    # 5. A later retry alone cannot lift either the word floor or stored scope.
    word_only_connect = _said("Only search my connections for Sam", "Connect with Dev")
    assert person_lookup.connections_only(word_only_connect)
    person_lookup.apply_people_scope(word_only_connect, "inherit")
    assert person_lookup.search_scope(word_only_connect) == "connections"

    later_connect = _said("Only search my connections for Sam", "Connect with Dev")
    later_connect.state = dict(same_turn.state)
    person_lookup.apply_people_scope(later_connect, "inherit")
    assert person_lookup.search_scope(later_connect) == "connections"
    await _look(later_connect, "Dev")
    world.assert_not_called()
    past.assert_not_awaited()

    # 6. The owner can still explicitly ask to search outside their roster.
    expanded = _said(
        "Only search my connections for Sam", "Connect with Dev", "Search the directory for Dev too"
    )
    expanded.state = dict(later_connect.state)
    person_lookup.apply_people_scope(expanded, "anywhere")
    assert person_lookup.search_scope(expanded) == "anywhere"
    assert not person_lookup.connections_only(expanded)
    [dev] = await _look(expanded, "Dev")
    assert dev.status == "discoverable_unconnected"
    assert world.called


def test_a_directory_selection_cannot_override_a_later_roster_limit():
    """An older picker handle must match an active connection by identity, not just name."""
    context = _said("find Lani")
    context.session.id = "chat"
    action_tools._remember_information_person(context, OWNER, "original", "Lani", "Lani")
    later = _said("find Lani", "my connections only")
    later.state = context.state
    later.session.id = "chat"
    person_lookup.apply_people_scope(later, "connections")
    row = {"displayName": "Lani", "publicPersonRef": "other"}
    service = SimpleNamespace(list_connections=lambda user_id: [row])
    with pytest.raises(action_tools.ConsentLifecycleError) as refused:
        action_tools._resolve_person_for_information(service, OWNER, "Lani", later)
    assert refused.value.code == "PERSON_NOT_FOUND"
    row["publicPersonRef"] = "original"
    assert action_tools._resolve_person_for_information(service, OWNER, "Lani", later) == (
        "original",
        "Lani",
    )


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
    context = _said(text, scope="connections")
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
    calendar_context = chat.context(text)
    person_lookup.apply_people_scope(calendar_context, "connections")
    calendar = await guest_review.review_guests(
        calendar_context, user_id=OWNER, action="create", attendee_names=["Lani"]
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
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=world), list_connections=lambda **_: ROSTER
        ),
    )
    result = await action_tools.list_my_connections(_said("do you know Dev?"), query="Dev")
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


# --- Taking a numbered email choice ----------------------------------------------------


class Mail:
    """One typed conversation with the real draft tool: owner words, then One's call."""

    def __init__(self, monkeypatch):
        from hushh_mcp.one_adk.mail_instruction import STATE_EMAIL_DRAFT_ENVELOPE

        monkeypatch.setattr(
            email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="unavailable")
        )
        self.turn = 0
        self.state = {
            "hussh:user_id": OWNER,
            "hussh:conversation_id": "chat",
            "temp:one_execution_surface": "typed_chat",
            STATE_EMAIL_DRAFT_ENVELOPE: True,
        }

    async def say(self, text, *calls):
        """Every call One makes in this turn. Returns the last result."""
        self.turn += 1
        context = SimpleNamespace(
            state=self.state,
            user_content=types.Content(role="user", parts=[types.Part(text=text)]),
            invocation_id=f"turn-{self.turn}",
            session=SimpleNamespace(id="s", events=[]),
        )
        for fields in calls:
            result = await agent_tree.open_gmail_email_draft(
                text, context, subject="Hi", body="Hello", **fields
            )
            if result["status"] != "draft_opened":
                assert "@" not in json.dumps(result)
                assert "email address" not in result["message"]
        return result


@pytest.fixture
def mail(monkeypatch, world):
    return Mail(monkeypatch)


BO = {"recipient_names": "Bo"}
HOME, WORK = "bo.home@example.com", "bo@work.example"


async def test_an_ambiguous_email_offers_buttons_and_the_owner_takes_one(mail):
    asked = await mail.say("Email Bo", BO)
    [bo] = asked["people"]
    assert [step["label"] for step in asked["next_steps"]] == [
        f"{choice['name']}, {choice['mailbox_hint']}" for choice in bo["choices"]
    ]
    assert not any("number" in choice for choice in bo["choices"])
    assert len({choice["mailbox_hint"] for choice in bo["choices"]}) == 2
    done = await mail.say("2", {**BO, "recipient_choices": "2"})
    assert (done["status"], done["envelope"]["to"]) == ("draft_opened", WORK)


@pytest.mark.parametrize(
    ("answer", "fields", "to"),
    [
        ("1", {"recipient_choices": "1"}, HOME),
        ("2", {**BO, "recipient_choices": "2"}, WORK),
        # One may leave the number out, or pass the full name it was shown.
        ("2", BO, WORK),
        ("1", {"recipient_names": "Bo Reed"}, HOME),
        ("option 2 please", {**BO, "recipient_choices": "#2"}, WORK),
        ("the second one", {**BO, "recipient_choices": "2"}, WORK),
        ("the work one", {**BO, "recipient_choices": "2"}, WORK),
        ("not 2, use 1", {**BO, "recipient_choices": "1"}, HOME),
        ("both", {**BO, "recipient_choices": "1, 2"}, f"{HOME}, {WORK}"),
    ],
)
async def test_every_casual_answer_opens_the_draft_first_time(mail, answer, fields, to):
    await mail.say("Email Bo", BO)
    done = await mail.say(answer, fields)
    assert (done["status"], done["envelope"]["to"]) == ("draft_opened", to)


async def test_an_offered_ref_works_like_its_number(mail):
    await mail.say("Email Bo", BO)
    [_first, second] = email_recipient_offer._entries(SimpleNamespace(state=mail.state), OWNER)
    done = await mail.say("2", {**BO, "recipient_choices": second["ref"]})
    assert done["envelope"]["to"] == WORK


@pytest.mark.parametrize("choice", ["1", "2"])
async def test_one_cannot_take_a_choice_for_the_owner(mail, choice):
    """Not in the turn that asked, and not when the owner answered something else."""
    guess = {**BO, "recipient_choices": choice}
    asked = await mail.say("Email Bo", BO, guess, {"recipient_choices": choice})
    assert asked["status"] == "recipient_choice_needed"
    again = await mail.say("make it shorter", guess, {"recipient_choices": choice})
    assert again["status"] == "recipient_choice_needed"
    assert len(again["next_steps"]) == 2
    done = await mail.say(choice, guess)
    assert done["envelope"]["to"] == (HOME if choice == "1" else WORK)


async def test_a_wrong_number_from_one_never_beats_the_owners(mail):
    await mail.say("Email Bo", BO)
    done = await mail.say("2", {**BO, "recipient_choices": "1"})
    assert done["envelope"]["to"] == WORK


@pytest.mark.parametrize("passed", ["1,2", "2, 1", "1 2"])
@pytest.mark.parametrize(
    ("answer", "to"),
    [
        ("1", HOME),
        ("the first one", HOME),
        ("option 1 please", HOME),
        ("2", WORK),
        ("the work one", WORK),
    ],
)
async def test_one_choice_from_the_owner_is_never_two_people(mail, answer, to, passed):
    await mail.say("Email Bo", BO)
    for fields in ({"recipient_choices": passed}, {**BO, "recipient_choices": passed}):
        done = await mail.say(answer, fields)
        assert (done["status"], done["envelope"]["to"]) == ("draft_opened", to)
        await mail.say("Email Bo", BO)


@pytest.mark.parametrize("passed", ["1,2", "2", "1"])
async def test_a_reply_that_refuses_one_number_addresses_only_the_other(mail, passed):
    """The owner's pick is used, whichever numbers One passes with it."""
    await mail.say("Email Bo", BO)
    done = await mail.say("not 2, use 1", {**BO, "recipient_choices": passed})
    assert (done["status"], done["envelope"]["to"]) == ("draft_opened", HOME)


async def test_one_cannot_address_everyone_unasked(mail):
    every = {**BO, "recipient_choices": "1,2"}
    asked = await mail.say("Email Bo", BO, every, {"recipient_choices": "1,2"})
    assert asked["status"] == "recipient_choice_needed"
    again = await mail.say("yes, make it shorter", every)
    assert again["status"] == "recipient_choice_needed"
    done = await mail.say("1 and 2", every)
    assert done["envelope"]["to"] == f"{HOME}, {WORK}"


async def test_two_open_people_keep_their_numbers_and_settle_one_at_a_time(monkeypatch, mail):
    rows = [
        *ROSTER,
        {"displayName": "Raj Rao", "email": "raj@one.example", "publicPersonRef": "raj1"},
        {"displayName": "Raj Rao", "email": "raj@two.example", "publicPersonRef": "raj2"},
    ]
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: rows)
    both = {"recipient_names": "Bo", "cc_names": "Raj"}
    asked = await mail.say("Email Bo and copy Raj", both)
    assert [step["label"].split(",")[0] for step in asked["next_steps"]] == [
        "Bo Reed",
        "Bo Reed",
        "Raj Rao",
        "Raj Rao",
    ]
    half = await mail.say("1", {**both, "recipient_choices": "1"})
    assert half["status"] == "recipient_choice_needed"
    [raj, bo] = half["people"]
    assert [step["label"][:7] for step in half["next_steps"]] == ["Raj Rao", "Raj Rao"]
    assert len(raj["choices"]) == 2 and bo["status"] == "settled"
    done = await mail.say("4", {**both, "recipient_choices": "4"})
    # The copy stays a copy, and Bo is not asked about twice.
    assert (done["envelope"]["to"], done["envelope"]["cc"]) == (HOME, "raj@two.example")


async def test_buttons_are_only_for_what_this_reply_asks(monkeypatch, mail):
    rows = [
        *ROSTER,
        {"displayName": "Raj Rao", "email": "raj@one.example", "publicPersonRef": "raj1"},
        {"displayName": "Raj Rao", "email": "raj@two.example", "publicPersonRef": "raj2"},
    ]
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: rows)
    await mail.say("Email Bo", BO)
    asked = await mail.say("Email Raj", {"recipient_names": "Raj"})
    assert [step["label"][:7] for step in asked["next_steps"]] == ["Raj Rao", "Raj Rao"]
    # Someone on Hussh is numbered with the rest, so buttons would leave them out.
    mixed = await mail.say("Email Bo and Dev", {"recipient_names": "Bo, Dev"})
    assert "next_steps" not in mixed
    [bo, dev] = mixed["people"]
    assert dev["directory_matches"] and all(one["number"] for one in bo["choices"])


async def test_a_choice_belongs_to_its_own_request_and_connection(monkeypatch, mail):
    await mail.say("Email Bo", BO)
    await mail.say("1", {**BO, "recipient_choices": "1"})
    # That draft opened, so the next email to Bo asks again.
    fresh = await mail.say("Email Bo about the 2 invoices", BO, {**BO, "recipient_choices": "2"})
    assert fresh["status"] == "recipient_choice_needed"
    # Someone who is no longer a connection can't be taken.
    left = [row for row in ROSTER if row["email"] != WORK]
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: left)
    gone = await mail.say("2", {"recipient_choices": "2"})
    assert gone["status"] == "invalid_recipient" and "envelope" not in gone


def test_two_mailboxes_that_look_alike_get_different_hints():
    person = person_lookup.PersonLookup(
        "Bo",
        "ambiguous",
        choices=(
            {"name": "Bo Reed", "email": "bo.reed11@example.com"},
            {"name": "Bo Reed", "email": "bo.reed24@example.com"},
        ),
    )
    shown = email_recipient_offer.without_addresses(person)["choices"]
    assert [c["mailbox_hint"] for c in shown] == ["b…11 (example.com)", "b…24 (example.com)"]


# --- One order of sources, for every surface -------------------------------------------

PAST = {
    "Jhumma": [{"name": "Jhumma Roy", "email": "jhumma@past.example", "source": "past_meeting"}]
}


@pytest.fixture
def past(monkeypatch):
    """The owner's own past meetings, mail and contacts, as one synthetic read."""
    read = AsyncMock(side_effect=lambda _c, _o, names: {n: PAST[n] for n in names if n in PAST})
    monkeypatch.setattr("hushh_mcp.one_adk.people_context.past_addresses", read)
    return read


def _asked_past(past):
    return [name for call in past.await_args_list for name in call.args[2]]


async def _look(context, *names):
    from hushh_mcp.one_adk.people_context import reach

    return await person_lookup.lookup_people(OWNER, list(names), **reach(context, OWNER, names))


@pytest.mark.parametrize(
    ("limit", "scope", "directory", "history"),
    [
        ("", "inherit", True, True),
        (", no directory", "no_directory", False, True),
        (", only in my connections", "connections", False, False),
        (", no one outside my connections", "connections", False, False),
        (", mutuals only", "mutuals", True, False),
    ],
)
async def test_each_limit_decides_which_sources_are_asked(
    world, past, limit, scope, directory, history
):
    [person] = await _look(_said(f"find Jhumma{limit}", scope=scope), "Jhumma")
    assert world.called is directory
    assert bool(_asked_past(past)) is history
    assert (person.status == "address_from_history") is history
    if not directory:
        assert person.unchecked == (person_lookup.DIRECTORY,)


async def test_mutuals_only_never_shows_a_stranger(monkeypatch, world):
    rows = [
        {"name": "Dev Kumar", "relationship": "none", "mutualConnections": 0},
        {"name": "Dev Patel", "relationship": "none", "mutualConnections": 2},
    ]
    world.side_effect = lambda *_a, **_k: {"projection": {"status": "observed", "items": rows}}
    [person] = await _look(_said("find Dev, only my mutuals", scope="mutuals"), "Dev")
    assert [p["name"] for p in person.directory] == ["Dev Patel"]
    # Without the counts nobody can be ruled in or out, so it is not an answer.
    for row in rows:
        row.pop("mutualConnections")
    [person] = await _look(_said("find Dev, only my mutuals", scope="mutuals"), "Dev")
    assert person.status == "search_unavailable_or_timeout"


async def test_a_mutual_connection_is_listed_before_a_stranger(world):
    rows = [
        {"name": "Dev Kumar", "relationship": "none", "mutualConnections": 0},
        {"name": "Dev Patel", "relationship": "none", "mutualConnections": 2},
    ]
    world.side_effect = lambda *_a, **_k: {"projection": {"status": "observed", "items": rows}}
    [person] = await _look(_said("find Dev"), "Dev")
    assert [p["name"] for p in person.directory] == ["Dev Patel", "Dev Kumar"]


async def test_a_connection_is_never_replaced_by_an_old_address(world, past):
    PAST_ARI = {"Ari": [{"name": "Ari", "email": "ari@old.example", "source": "past_email"}]}
    past.side_effect = lambda *_a: PAST_ARI
    [ari] = await _look(_said("email Ari"), "Ari")
    assert (ari.status, ari.address, ari.history) == ("matched_unique", "ari@example.com", ())
    past.assert_not_awaited()


async def test_a_connections_limit_overrides_an_older_recipient_address(world, past):
    """An earlier task cannot expand the owner's new limit on available sources."""
    from hushh_mcp.one_adk.people_context import remember_person

    context = _said("find Lani, only in my connections", scope="connections")
    remember_person(context, OWNER, "Lani", "lani@example.com")
    [lani] = await _look(context, "Lani")
    assert lani.address is None and lani.searched == (person_lookup.CONNECTIONS,)
    world.assert_not_called()
    past.assert_not_awaited()


async def test_a_name_the_owner_did_not_say_reads_no_history(world, past):
    [person] = await _look(_said("email the team"), "Jhumma")
    assert person.status == "not_found" and _asked_past(past) == []


async def test_a_people_question_shows_where_an_old_address_is_from_and_not_the_address(
    world, past
):
    people = await action_tools._connection_query_people(
        _said("do you know Jhumma"), OWNER, ROSTER, "Jhumma"
    )
    [row] = people[0]["past_addresses"]
    assert row["source"] == "past_meeting" and row["mailbox_hint"] == "j… (past.example)"
    assert "jhumma@" not in json.dumps(people)


def test_no_people_reply_may_claim_someone_is_not_on_hussh():
    """The rule every surface shares. Refusals written in code follow it too."""
    assert "Never say someone is not on Hussh" in person_lookup.PLAIN_REPLY
    lookup = SimpleNamespace(
        list_connections=lambda user_id: [], search_directory=lambda *a, **k: {"items": []}
    )
    for text, scope, said in [
        (
            "find Roop's address",
            "inherit",
            "couldn't find Roop in your connections or among people",
        ),
        (
            "find Roop's address, only my connections",
            "connections",
            "only checked your connections",
        ),
    ]:
        with pytest.raises(action_tools.ConsentLifecycleError) as refused:
            action_tools._resolve_person_for_information(
                lookup, OWNER, "Roop", _said(text, scope=scope)
            )
        message = str(refused.value)
        assert said in message
        assert "directory" not in message.lower() and "not on Hussh" not in message


# --- An email to someone known only from the owner's own past ---------------------------

JHUMMA = {"recipient_names": "Jhumma"}
OLD = "jhumma@past.example"


class RealMail(Mail):
    """The same chat with its earlier turns kept, as a real session keeps them."""

    events: list = []

    async def say(self, text, *calls):
        self.turn += 1
        content = types.Content(role="user", parts=[types.Part(text=text)])
        turn = f"turn-{self.turn}"
        context = SimpleNamespace(
            state=self.state,
            user_content=content,
            invocation_id=turn,
            session=SimpleNamespace(id="s", events=self.events),
        )
        result = None
        for fields in calls:
            result = await agent_tree.open_gmail_email_draft(
                text, context, subject="Hi", body="Hello", **fields
            )
            if result["status"] != "draft_opened":
                assert "@" not in json.dumps(result)
        event = SimpleNamespace(author="user", invocation_id=turn, content=content)
        self.events = [*self.events, event]
        if question := ones_question(result):
            self.events = [*self.events, spoken(question, turn)]
        return result


@pytest.fixture
def real_mail(monkeypatch, world, past):
    return RealMail(monkeypatch)


# What Hydrogen did (passed only the name) and what Helium did (passed an address it had read).
FROM_EACH_MODEL = [JHUMMA, {"to": OLD}, {"to": f"Jhumma <{OLD}>"}]


@pytest.mark.parametrize("fields", FROM_EACH_MODEL)
async def test_no_model_drafts_to_an_old_address_before_the_owner_takes_it(real_mail, fields):
    asked = await real_mail.say("email Jhumma the notes", fields)
    assert asked["status"] in {"recipient_not_found", "recipient_choice_needed"}
    [person] = asked["people"]
    assert person["status"] == "address_from_history"
    # The saved chat holds a reference, never an address the owner has not taken.
    assert OLD not in json.dumps(real_mail.state)
    [offered] = person["past_addresses"]
    assert offered["mailbox_hint"] == "j… (past.example)"
    labels = [step["label"] for step in asked["next_steps"]]
    assert labels == ["Use j… (past.example)", "Use a different address"]
    # A second call in the same turn is the model answering itself.
    again = await real_mail.say("make it shorter", fields)
    assert again["status"] != "draft_opened"


@pytest.mark.parametrize("first", FROM_EACH_MODEL)
@pytest.mark.parametrize("then", [*FROM_EACH_MODEL, {**JHUMMA, "recipient_choices": "1"}])
@pytest.mark.parametrize("answer", ["1", "yes", "haan"])
async def test_either_model_can_finish_what_the_other_asked(real_mail, first, then, answer):
    await real_mail.say("email Jhumma the notes", first)
    done = await real_mail.say(answer, then)
    assert (done["status"], done["envelope"]["to"].split("<")[-1].strip(">")) == (
        "draft_opened",
        OLD,
    )
    # Settled for this chat: the next email to the same person asks nothing.
    more = await real_mail.say("email Jhumma again", JHUMMA)
    assert (more["status"], more["envelope"]["to"]) == ("draft_opened", OLD)


async def test_the_source_can_be_named_instead_of_a_number(real_mail, past):
    rows = [*PAST["Jhumma"], {"name": "Jhumma", "email": "jh@mail.example", "source": "past_email"}]
    past.side_effect = lambda *_a: {"Jhumma": rows}
    asked = await real_mail.say("email Jhumma", JHUMMA)
    assert len(asked["next_steps"]) == len(asked["people"][0]["past_addresses"]) == 2
    done = await real_mail.say("use the past meeting email", JHUMMA)
    assert done["envelope"]["to"] == OLD


@pytest.mark.parametrize("answer", ["no", "make it shorter", "wait, not that one"])
async def test_anything_else_never_takes_the_old_address(real_mail, answer):
    await real_mail.say("email Jhumma", JHUMMA)
    for fields in FROM_EACH_MODEL:
        assert (await real_mail.say(answer, fields))["status"] != "draft_opened"


OK_EDITS = [
    "ok make it shorter",
    "sure make it more formal",
    "ok, change subject to sync",
    "okay move to 7",
    "yes make it shorter",
    "fine, mention the meeting",
    "ok make the email shorter",
    "alright cut it to 1 line",
    "ok make the first line about Jhumma",
]


@pytest.mark.parametrize("edit", OK_EDITS)
@pytest.mark.parametrize("fields", [*FROM_EACH_MODEL, {**JHUMMA, "recipient_choices": "1"}])
async def test_an_edit_that_starts_with_ok_takes_no_recipient(real_mail, edit, fields):
    await real_mail.say("email Jhumma the notes", JHUMMA)
    assert (await real_mail.say(edit, fields))["status"] == "recipient_choice_needed" or (
        await real_mail.say(edit, fields)
    )["status"] == "recipient_not_found"
    assert not any(e.get("chosen") for e in _offer(real_mail))
    assert OLD not in json.dumps(real_mail.state)
    # A real answer afterwards still opens the draft.
    assert (await real_mail.say("1", fields))["envelope"]["to"].strip(">").endswith(OLD)


@pytest.mark.parametrize("source", ["past_meeting", "past_email", "google_contacts"])
@pytest.mark.parametrize(
    "answer",
    [
        "Is that her email?",
        "is that her email",
        "No, skip Jhumma, send the email",
        "No, skip Jhumma, send the invite",
        "Wait, is that her email?",
        "Make it 6, send the email",
        "send the email",
        "send it to Jhumma",
        "maybe use that",
        "use that?",
    ],
)
async def test_only_an_explicit_yes_takes_a_suggested_recipient(real_mail, past, source, answer):
    past.side_effect = lambda *_a: {"Jhumma": [{**PAST["Jhumma"][0], "source": source}]}
    await real_mail.say("email Jhumma the notes", JHUMMA)
    for fields in (*FROM_EACH_MODEL, {**JHUMMA, "recipient_choices": "1"}):
        assert (await real_mail.say(answer, fields))["status"] != "draft_opened"
    from hushh_mcp.one_adk.people_context import settled_people

    assert not settled_people(SimpleNamespace(state=real_mail.state), OWNER)
    assert OLD not in json.dumps(real_mail.state)


def _offer(mail):
    return email_recipient_offer._entries(SimpleNamespace(state=mail.state), OWNER)


@pytest.mark.parametrize("field", ["cc", "bcc"])
async def test_a_note_to_self_confirms_nobody_else(monkeypatch, real_mail, field):
    monkeypatch.setattr(
        "hushh_mcp.agents.email.chat_tools.resolve_owner_gmail_address",
        lambda _owner: "me@own.example",
    )
    alone = await real_mail.say("email myself the notes", {"to_self": True, "to": ""})
    assert (alone["status"], alone["envelope"]["to"]) == ("draft_opened", "me@own.example")
    copied = {"to_self": True, "to": "", field: "unconfirmed@example.com"}
    asked = await real_mail.say("email myself the notes", copied)
    assert asked["status"] == "recipient_choice_needed" and "envelope" not in asked
    [person] = asked["people"]
    assert person["past_addresses"][0]["mailbox_hint"] == "u… (example.com)"
    done = await real_mail.say("yes", copied)
    assert (done["envelope"]["to"], done["envelope"][field]) == (
        "me@own.example",
        "unconfirmed@example.com",
    )


@pytest.mark.parametrize("first", [JHUMMA, {**JHUMMA, "to": "bob@new.example"}])
async def test_a_contact_and_a_typed_address_open_one_draft(monkeypatch, real_mail, past, first):
    """The contact's address is good for this draft and is never kept as a settled person."""
    from hushh_mcp.one_adk.people_context import settled_people

    grant = ("credential", "subject", "1", "contacts.readonly")
    monkeypatch.setattr("hushh_mcp.one_adk.person_history.contacts_grant", lambda: grant)
    past.side_effect = lambda *_a: {"Jhumma": [{**PAST["Jhumma"][0], "source": "google_contacts"}]}
    asked = await real_mail.say("email Jhumma and bob@new.example the notes", first)
    assert asked["status"] != "draft_opened"
    done = await real_mail.say(
        "1", {"to": "bob@new.example", "recipient_names": "Jhumma", "recipient_choices": "1"}
    )
    assert done["status"] == "draft_opened"
    assert set(done["envelope"]["to"].split(", ")) == {"bob@new.example", OLD}
    context = SimpleNamespace(state=real_mail.state)
    assert not settled_people(context, OWNER) and OLD not in json.dumps(real_mail.state)


async def test_a_contact_one_passes_back_is_still_a_contact(monkeypatch, real_mail, past):
    """Offered again under another name, it must not turn into an address the chat may keep."""
    from hushh_mcp.one_adk.people_context import settled_people

    grant = ("credential", "subject", "1", "contacts.readonly")
    monkeypatch.setattr("hushh_mcp.one_adk.person_history.contacts_grant", lambda: grant)
    renamed = {**PAST["Jhumma"][0], "email": "jr@past.example", "source": "google_contacts"}
    past.side_effect = lambda *_a: {"Jhumma": [renamed]}
    await real_mail.say("email Jhumma the notes", JHUMMA)
    await real_mail.say("2", {"to": "jr@past.example"})
    assert {entry["source"] for entry in _offer(real_mail)} == {"google_contacts"}
    done = await real_mail.say("yes", {"to": "jr@past.example"})
    assert done["status"] == "draft_opened"
    assert not settled_people(SimpleNamespace(state=real_mail.state), OWNER)


@pytest.mark.parametrize("edit", OK_EDITS)
@pytest.mark.parametrize("choice", ["", "1", "2"])
async def test_an_edit_never_picks_between_connections(mail, edit, choice):
    await mail.say("Email Bo", BO)
    asked = await mail.say(edit, {**BO, "recipient_choices": choice})
    assert asked["status"] in {"recipient_choice_needed", "recipient_ambiguous"}


ROBINS = [
    {"displayName": "Robin Chen", "email": "rc@example.com", "connectionId": "c1"},
    {"displayName": "Robin Park", "email": "rp@example.com", "connectionId": "c2"},
]
ONES_OWN_PICK = [
    {"recipient_choices": "1"},
    {"recipient_names": "Robin", "recipient_choices": "1"},
    {"recipient_names": "Robin Chen"},
    {"to": "rc@example.com"},
    {"to": "Robin Chen <rc@example.com>"},
]


@pytest.mark.parametrize("fields", ONES_OWN_PICK)
async def test_one_cannot_settle_two_names_on_an_edit(monkeypatch, mail, fields):
    """Two different full names let One's own pick stand, though the owner only sent an edit."""
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _owner: ROBINS)
    await mail.say("Email Robin", {"recipient_names": "Robin"})
    for edit in ("ok make it shorter", "make it more formal"):
        assert (await mail.say(edit, fields))["status"] == "recipient_choice_needed"
    done = await mail.say("chen", fields)
    assert (done["status"], done["envelope"]["to"].split("<")[-1].strip(">")) == (
        "draft_opened",
        "rc@example.com",
    )


@pytest.mark.parametrize(
    "answer",
    [
        "yes",
        "use that",
        "1",
        "the past meeting one",
        "yes use that email and make it shorter",
        "use that one but make it formal",
        "ok use the past meeting email",
        "yes that's her",
    ],
)
@pytest.mark.parametrize("fields", FROM_EACH_MODEL)
async def test_a_clear_yes_still_takes_the_only_suggestion(real_mail, answer, fields):
    await real_mail.say("email Jhumma the notes", JHUMMA)
    done = await real_mail.say(answer, fields)
    assert done["status"] == "draft_opened" and OLD in done["envelope"]["to"]


@pytest.mark.parametrize("where", ["to", "recipient_names", "recipient_choices"])
async def test_an_opaque_reference_needs_the_owners_answer_too(real_mail, where):
    asked = await real_mail.say("email Jhumma", JHUMMA)
    ref = asked["people"][0]["past_addresses"][0]["address_ref"]
    assert ref.startswith("pa_") and OLD not in json.dumps(asked)
    assert (await real_mail.say("ok make it shorter", {where: ref}))["status"] != "draft_opened"
    assert (await real_mail.say("yes", {where: ref}))["envelope"]["to"] == OLD


@pytest.mark.parametrize(
    ("reply", "opens"),
    [
        # One answered the edit in words and asked again. This happened on both real models.
        ("Shorter now. Reply 1 to use Jhumma Roy (`j… (past.example)`) from a meeting.", True),
        ("Shorter now. Want a warmer sign-off?", False),
        ("Shorter now. Send it to Bo (`b… (past.example)`)?", False),
    ],
)
@pytest.mark.parametrize("answer", ["use that one", "yes"])
async def test_a_yes_counts_after_one_asks_again_in_words(real_mail, reply, opens, answer):
    await real_mail.say("email Jhumma the notes", JHUMMA)
    await real_mail.say("ok make it shorter")
    content = types.Content(role="model", parts=[types.Part(text=reply)])
    turn = f"turn-{real_mail.turn}"
    spoken = SimpleNamespace(author="one", invocation_id=turn, content=content, partial=False)
    real_mail.events = [*real_mail.events, spoken]
    done = await real_mail.say(answer, {**JHUMMA, "recipient_choices": "1"})
    assert (done["status"] == "draft_opened") is opens


@pytest.mark.parametrize(
    ("reply", "opens"),
    [
        ("Should I keep it short?", False),
        ("I found Jhumma (`j… (past.example)`) in a past meeting. Should I keep it short?", False),
        ("I found Jhumma (`j… (past.example)`) in a past meeting. Use that?", True),
    ],
)
@pytest.mark.parametrize("answer", ["yes", "ok", "use that"])
@pytest.mark.parametrize("fields", FROM_EACH_MODEL)
async def test_a_yes_to_another_question_takes_no_recipient(
    real_mail, reply, opens, answer, fields
):
    await real_mail.say("email Jhumma the notes", JHUMMA)
    real_mail.events = [*real_mail.events[:-1], spoken(reply, f"turn-{real_mail.turn}")]
    done = await real_mail.say(answer, fields)
    assert (done["status"] == "draft_opened") is opens


async def test_an_address_the_owner_types_wins(real_mail):
    await real_mail.say("email Jhumma", JHUMMA)
    typed = "jhumma@new.example"
    done = await real_mail.say(f"use {typed}", {"to": typed})
    assert (done["status"], done["envelope"]["to"]) == ("draft_opened", typed)
