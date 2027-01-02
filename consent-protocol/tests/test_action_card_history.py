# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""A card One offered is still there after a reload, a relock or a dropped stream."""

from __future__ import annotations

import json
import re
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import pytest
from google.adk.events import Event, EventActions
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk.action_card_history import turn_action_cards
from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
from hushh_mcp.one_adk.goal_plan_proposal import propose_goal_plan
from hushh_mcp.one_adk.history_descriptors import _safe_agent_history_metadata
from hushh_mcp.one_adk.history_projection import _call_providers, project_conversation_history
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output
from hushh_mcp.one_adk.people_offers import CONNECT_DIRECTIVE
from hushh_mcp.one_adk.pod_schedule_proposal import propose_pod_schedule
from hushh_mcp.one_adk.text_runtime import _event_text

PERSON = {
    "personRef": f"cp1.{'n' * 80}",
    "name": "Neelesh Rao",
    "relationship": "none",
}


def _user(turn: str, text: str) -> Event:
    return Event(
        id=f"u-{turn}",
        invocation_id=turn,
        author="user",
        content=types.Content(role="user", parts=[types.Part(text=text)]),
    )


def _answer(turn: str, text: str) -> Event:
    return Event(
        id=f"a-{turn}",
        invocation_id=turn,
        author="one",
        content=types.Content(role="model", parts=[types.Part(text=text)]),
    )


def _tool(turn: str, name: str, response: dict, call_id: str | None = None, **state) -> Event:
    return Event(
        id=f"t-{turn}-{name}",
        invocation_id=turn,
        author="one",
        actions=EventActions(state_delta=state),
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id=call_id or f"call-{turn}", name=name, response=response
                    )
                )
            ],
        ),
    )


def test_only_the_newest_answer_brings_its_next_steps_back():
    def shown(turn: str) -> Event:
        steps = [
            {"label": f"{turn} 4 PM", "prompt": f"Book {turn} 4 PM", "kind": "time"},
            {"label": f"{turn} 5 PM", "prompt": f"Book {turn} 5 PM", "kind": "time"},
        ]
        return _tool(turn, "suggest_follow_ups", {"status": "shown", "nextActions": steps})

    events = []
    for turn in ("one", "two"):
        events += [_user(turn, "find a time"), _answer(turn, f"Times for {turn}."), shown(turn)]
    rows = _project(events)
    offered = {
        row["content"]: [
            step["prompt"] for step in (row.get("metadata") or {}).get("nextActions", [])
        ]
        for row in rows
        if row["role"] == "assistant"
    }
    assert offered == {"Times for one.": [], "Times for two.": ["Book two 4 PM", "Book two 5 PM"]}


def _goal(title: str) -> dict:
    proposal = propose_goal_plan(title, f"Finish {title}", ["Start", "Finish"])
    assert proposal["status"] == "proposal_ready"
    return proposal


def _connect(turn: str, **payload) -> Event:
    return _tool(
        turn,
        "resolve_people",
        {"people": []},
        **{
            CONNECT_DIRECTIVE: {
                "kind": "action",
                "payload": {
                    "actionId": "connect.send_request",
                    "slots": {
                        "person": PERSON["name"],
                        "people": [PERSON],
                        "resume": False,
                        "otherQuestion": False,
                    },
                    "needsConfirmation": True,
                    "trustedActivationRequired": False,
                    **payload,
                },
            }
        },
    )


def _project(events: list[Event]) -> list[dict]:
    def words(event: Event) -> tuple[str, None]:
        return "\n".join(p.text for p in event.content.parts if p.text), None

    return project_conversation_history(events, "conv", 50, project_event=words)["messages"]


def _cards(message: dict) -> list[dict]:
    return (message.get("metadata") or {}).get("actionCards") or []


def _live(event: Event) -> list[dict]:
    """What the open stream sent for the same event."""
    out = []
    for frame in encode_native_chat_output(event).decode().split("\n\n"):
        if "data: " in frame:
            out.append(json.loads(frame.split("data: ", 1)[1]))
    return out


def test_every_goal_draft_comes_back_on_its_own_reply() -> None:
    events = []
    for turn, title in (("t1", "Run 5 km"), ("t2", "Read 12 books"), ("t3", "Learn piano")):
        events += [
            _user(turn, f"Help me {title}"),
            _tool(turn, "propose_goal_plan", _goal(title)),
            _answer(turn, "Review the steps on the card to save it."),
        ]
    messages = _project(events)

    assert [message["role"] for message in messages] == ["user", "assistant"] * 3
    titles = [_cards(message)[0]["payload"]["title"] for message in messages[1::2]]
    assert titles == ["Run 5 km", "Read 12 books", "Learn piano"]
    assert len({_cards(message)[0]["id"] for message in messages[1::2]}) == 3


def test_a_staged_goal_draft_keeps_its_stages_after_a_reload() -> None:
    draft = propose_goal_plan(
        "Buy a laptop",
        "Own a laptop within budget",
        [],
        stages=[
            {"name": "Pick", "timing": "Week 1", "steps": [{"title": "Compare", "owner": "one"}]}
        ],
        zone_id="money",
        goal_kind="buying",
    )
    assert draft["status"] == "proposal_ready"
    events = [_user("t1", "Help me buy a laptop"), _tool("t1", "propose_goal_plan", draft)]

    saved = _cards(_project([*events, _answer("t1", "Review it on the card.")])[-1])[0]["payload"]
    assert {key: saved[key] for key in ("stages", "zone_id", "goal_kind", "steps")} == {
        key: draft[key] for key in ("stages", "zone_id", "goal_kind", "steps")
    }


def test_a_card_has_the_same_id_live_and_after_a_reload() -> None:
    goal = _tool("t1", "propose_goal_plan", _goal("Run 5 km"))
    connect = _connect("t2")
    messages = _project([_user("t1", "goal"), goal, _answer("t1", "Here is a plan.")])
    [part] = _live(goal)[0]["content"]["parts"]
    assert part["functionResponse"]["id"] == _cards(messages[1])[0]["id"]

    messages = _project([_user("t2", "connect"), connect, _answer("t2", "Send a request?")])
    [directive] = [frame for frame in _live(connect) if frame.get("payload", {}).get("actionId")]
    [card] = _cards(messages[1])
    assert card["payload"] == directive and card["id"] == directive["id"]


def test_a_turn_that_ended_before_its_words_still_shows_its_card() -> None:
    messages = _project([_user("t1", "goal"), _tool("t1", "propose_goal_plan", _goal("Run 5 km"))])
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert _cards(messages[1])[0]["payload"]["title"] == "Run 5 km"
    assert "holdsActionCard" not in json.dumps(messages)


def test_an_unreadable_card_says_so_instead_of_vanishing() -> None:
    broken = _tool("t1", "propose_goal_plan", {"status": "proposal_ready", "title": 7})
    messages = _project([_user("t1", "goal"), broken, _answer("t1", "It is on the card.")])
    [card] = _cards(messages[1])
    assert card["payload"] is None
    [part] = _live(broken)[0]["content"]["parts"]
    assert part["functionResponse"]["response"] == {"status": "card_unavailable"}
    # A tool that offered nothing has no card to miss.
    refused = _tool("t1", "propose_goal_plan", {"status": "invalid_proposal"})
    assert turn_action_cards([refused], latest=True) == []


def test_only_the_newest_reply_brings_back_a_card_that_reaches_someone() -> None:
    schedule = propose_pod_schedule(
        "Morning note", "Return one line", "daily", "2027-01-13T09:00:00+05:30", "Asia/Kolkata"
    )
    for name, event in (
        ("connect", _connect("t1")),
        ("schedule", _tool("t1", "propose_pod_schedule", schedule)),
    ):
        newest = [_user("t1", name), event, _answer("t1", "On the card.")]
        assert len(_cards(_project(newest)[1])) == 1, name
        moved_on = [*newest, _user("t2", "leave them out"), _answer("t2", "Okay.")]
        assert all(
            card["tool"] == "app_record" for row in _project(moved_on) for card in _cards(row)
        ), name


def test_people_the_server_never_resolved_do_not_come_back() -> None:
    slots = {"person": "Asha", "people": [{**PERSON, "personRef": "made-up"}]}
    forged = _connect("t1", slots={**slots, "resume": False, "otherQuestion": False})
    cards = turn_action_cards([forged], latest=True)
    assert [(card["tool"], card["payload"]) for card in cards] == [("app_action", None)]
    assert "made-up" not in json.dumps([cards, _live(forged)])


@pytest.mark.parametrize(
    ("tool", "response", "told"),
    [
        ("propose_location_action", {"status": "proposal_ready", "type": 7}, "app_action"),
        (
            "propose_information_request",
            {"status": "proposal_ready", "size": float("inf")},
            "app_action",
        ),
        ("open_gmail_reply_draft", {"status": "draft_opened", "body": "no thread"}, "mail_draft"),
    ],
)
def test_every_kind_of_card_that_cannot_be_shown_says_so(tool, response, told) -> None:
    [frame] = _live(_tool("t1", tool, response))
    [part] = frame["content"]["parts"]
    assert part["functionResponse"] == {"name": told, "response": {"status": "card_unavailable"}}
    # The same tool without an offer has no card to miss.
    assert _live(_tool("t1", tool, {"status": "failed", "body": "x"})) == []


@pytest.mark.parametrize("asked", [False, None])
def test_an_action_that_ran_by_itself_never_returns_as_a_card(asked) -> None:
    ran = _connect("t1", needsConfirmation=asked)
    assert turn_action_cards([ran], latest=True) == []


def test_an_action_other_than_connect_returns_only_as_something_to_ask_for_again() -> None:
    message = _connect("t1", actionId="messages.send_direct", slots={"body": "private words"})
    cards = turn_action_cards([message], latest=True)
    assert [card["payload"] for card in cards] == [None]
    assert "private words" not in json.dumps(cards)


def test_mail_words_never_leave_the_turn_that_wrote_them() -> None:
    draft = _tool(
        "t1",
        "open_gmail_email_draft",
        {"status": "draft_opened", "draft": {"to": "a@example.com", "body": "private words"}},
    )
    messages = _project([_user("t1", "email"), draft, _answer("t1", "Your draft is ready.")])
    assert _cards(messages[1]) == [{"id": "call-t1", "tool": "mail_draft", "payload": None}]
    assert "private words" not in json.dumps(messages) and "example.com" not in json.dumps(messages)


def test_a_goal_saved_in_its_own_turn_is_not_offered_again() -> None:
    draft = _tool("t1", "propose_goal_plan", _goal("Run 5 km"))
    saved = _tool(
        "t1",
        "propose_goal_plan",
        {
            **_goal("Run 5 km"),
            "status": "save_requested",
            "type": "goals.direct_save",
            "draft_id": str(uuid5(NAMESPACE_URL, "hussh:goal:owner:t1")),
        },
        "call-save",
    )
    assert len(turn_action_cards([draft], latest=True)) == 1
    assert turn_action_cards([draft, saved], latest=True) == []


def test_a_partial_event_never_makes_a_card() -> None:
    event = _tool("t1", "propose_goal_plan", _goal("Run 5 km"))
    event.partial = True
    assert turn_action_cards([event], latest=True) == []


# The chat screen test opens exactly these bytes, so it can never invent its own card id.
CONNECTOR_CARD = (
    Path(__file__).resolve().parents[2]
    / "hushh-webapp/__tests__/fixtures/connector-card-from-server.json"
)


def _offered_gmail(call_id: str = "adk-gmail-1") -> Event:
    return _tool(
        "one",
        "manage_connector",
        {"status": "connect_required", "provider": "gmail"},
        call_id,
    )


def _saved(events: list[Event]) -> list[Event]:
    session = Session(id="conv-1", app_name="one", user_id="owner", events=events)
    return durable_external_read_projection(session).events


def _opened(events: list[Event]) -> list[dict]:
    """The rows the chat history route returns."""
    providers = _call_providers(events)
    return project_conversation_history(
        events,
        "conv-1",
        50,
        project_event=lambda event: (
            _event_text(event),
            _safe_agent_history_metadata(event, set(), providers),
        ),
    )["messages"]


def _card_ids(value) -> set[str]:
    return set(re.findall(r'"surfaceId": "([^"]+)"', json.dumps(value)))


def test_a_connector_card_has_the_same_id_live_saved_and_saved_again() -> None:
    offered = _offered_gmail()
    live = encode_native_chat_output(offered).decode()
    saved = _saved([_user("one", "connect gmail"), offered, _answer("one", "Connect Gmail here.")])
    again = _saved(saved)

    ids = _card_ids(_live(offered))
    assert len(ids) == 1
    assert _card_ids(_opened(saved)) == _card_ids(_opened(again)) == ids
    assert len(again[1].custom_metadata["a2uiHistorySurfaces"]) == 1
    # The id reaches this device, so it must not say which account the card is about.
    assert not any("gmail" in card for card in ids)

    rows = [
        {key: row.get(key) for key in ("id", "role", "content", "metadata")}
        for row in _opened(again)
    ]
    assert json.loads(CONNECTOR_CARD.read_text()) == {"live": live, "messages": rows}


def test_two_connector_offers_never_share_an_id() -> None:
    first, second = (_card_ids(_live(_offered_gmail(call))) for call in ("adk-1", "adk-2"))
    assert first and second and not first & second


def test_a_chat_saved_before_stable_ids_keeps_one_connector_card() -> None:
    offered = _offered_gmail()
    [current] = _saved([offered])[0].custom_metadata["a2uiHistorySurfaces"]
    old = json.loads(json.dumps(current))
    old["createSurface"]["surfaceId"] = "connector_gmail_abcdefabcdef"
    offered.custom_metadata = {"a2uiHistorySurfaces": [old]}
    assert _saved([offered])[0].custom_metadata["a2uiHistorySurfaces"] == [current]


def test_a_settled_card_never_leaves_an_empty_reply_behind() -> None:
    """A goal saved in a turn with no words has a receipt already, not a blank row."""
    saved = _tool(
        "t1",
        "propose_goal_plan",
        {
            **_goal("Run 5 km"),
            "status": "save_requested",
            "type": "goals.direct_save",
            "draft_id": str(uuid5(NAMESPACE_URL, "hussh:goal:owner:t1")),
        },
    )
    drafted = _tool("t1", "propose_goal_plan", _goal("Run 5 km"), call_id="draft")
    rows = _project([_user("t1", "save it"), drafted, saved])
    assert [row["content"] for row in rows] == ["save it"]
    # A card nobody can use any more leaves no blank reply either.
    replaced = [
        _user("t1", "connect"),
        _connect("t1"),
        _user("t2", "leave it"),
        _answer("t2", "Ok."),
    ]
    assert [row["content"] for row in _project(replaced)] == ["connect", "leave it", "Ok."]


def test_a_drive_offer_under_an_email_answer_survives_a_reload_and_keeps_no_link() -> None:
    """The card comes back with its id; the file the email linked to is not in the chat."""
    file_id = "1NotesLaunchSyncAbCdEfGhIjKlMnOpQr"
    files = [{"title": "Launch notes", "kind": "document", "file_id": file_id}]
    structured = {"connector": "mail", "status": "ok"}
    mail = _tool(
        "one",
        "ask_email_agent",
        {"status": "ok", "structured": structured, "drive_links_detected": files},
        "adk-mail",
    )
    card = _tool(
        "one", "manage_connector", {"status": "connect_required", "provider": "drive"}, "adk-d"
    )
    saved = _saved([_user("one", "what did they say"), mail, card, _answer("one", "Notes are in.")])
    [row] = [row for row in _opened(_saved(saved)) if row["role"] == "assistant"]
    assert _card_ids(row) == _card_ids(_live(card)) and len(_card_ids(row)) == 1
    assert "Connect Google Drive" in json.dumps(row)
    # Neither the saved chat nor the live stream carries the link or its title.
    for kept in (*(event.model_dump_json() for event in saved), json.dumps(_live(mail))):
        assert file_id not in kept and "Launch notes" not in kept


def test_past_review_has_display_labels_but_no_authority():
    event = _connect("t1")
    rows = _project([_user("t1", "find"), event, _answer("t1", "Found."), _user("t2", "hi")])
    [summary] = _cards(rows[1])
    assert summary["tool"] == "app_record"
    assert summary["payload"] == {"names": [PERSON["name"]]}
    assert "personRef" not in json.dumps(summary)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "text",
    ["Tap Review address to reveal it.", "Tap **Send request**.", "Pulsa el botón de contacto."],
)
async def test_no_connection_button_instruction_survives_a_missing_control(text):
    """Only lookup facts survive a missing, stale or unrenderable control."""
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.one_adk.output_privacy import public_text
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    receipt = _tool(
        "one",
        "list_my_connections",
        {"status": "ok", "people": [{"name": "Ankit", "status": "address_from_history"}]},
    )
    answer = _answer("one", text)

    async def stream():
        yield receipt
        yield answer.model_copy(update={"partial": True})
        yield answer

    live = b"".join(
        [
            frame
            async for frame in native_chat_frames(
                stream,
                owner_id="owner",
                conversation_id="conv-1",
                require_access=AsyncMock(),
                settle=AsyncMock(),
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="people-guard",
            )
        ]
    )
    assert b"possible address" in live and b"Tap" not in live and b"Pulsa" not in live

    def opened(*tools):
        saved = _saved([_user("one", text), *tools, answer])
        return project_conversation_history(
            saved, "conv-1", 20, project_event=lambda e: (public_text(e), None)
        )["messages"]

    reopened = opened(receipt)
    assert reopened[0]["content"] == text
    assert "possible address" in reopened[-1]["content"] and text not in reopened[-1]["content"]


@pytest.mark.asyncio
async def test_mixed_tool_turn_keeps_real_results_without_authenticating_a_missing_button():
    """Only signed-in tool results may describe a connection or companion action."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from google.adk.models import LlmResponse

    from hushh_mcp.one_adk.closing_line import closing_line_after_model
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    tools = [
        _tool(
            "one",
            "calendar_events",
            {
                "status": "ok",
                "events": [{"title": "Planning", "local_start_at": "2099-11-06T22:00:00Z"}],
            },
        ),
        _tool(
            "one",
            "list_my_connections",
            {"status": "ok", "people": [{"name": "Ankit", "status": "address_from_history"}]},
        ),
        _tool(
            "one",
            "propose_send_message",
            {"status": "confirmation_required", "sent": False, "body": "sensitive"},
        ),
        _tool(
            "one",
            "gmail_list_needs_reply",
            {"status": "ok", "untrusted_external_content": [{"subject": "hidden"}]},
        ),
    ]
    unsafe = "Planning is at 10 PM. Pulsa el botón de contacto."
    answer = _answer("one", unsafe)
    ctx = SimpleNamespace(
        state={"temp:one_execution_surface": "typed_chat"},
        invocation_id="one",
        session=SimpleNamespace(events=tools),
    )
    reply = LlmResponse(content=answer.content.model_copy(deep=True))
    closing_line_after_model(ctx, reply)
    checked = answer.model_copy(
        update={"content": reply.content, "custom_metadata": reply.custom_metadata}
    )

    async def stream():
        for event in tools:
            yield event
        yield answer.model_copy(update={"partial": True})
        yield answer

    live = b"".join(
        [
            frame
            async for frame in native_chat_frames(
                stream,
                owner_id="owner",
                conversation_id="conv-1",
                require_access=AsyncMock(),
                settle=AsyncMock(),
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="mixed-guard",
            )
        ]
    ).decode()

    def restored(event):
        return _opened(_saved([_user("one", "Check my day"), *tools, event]))[-1]["content"]

    for projected in (live, reply.content.parts[0].text, restored(checked)):
        assert "Planning is at 10 PM" in projected and "one email" in projected
        assert "drafted a message" in projected and "possible address" in projected
        assert (
            "Pulsa" not in projected and "sensitive" not in projected and "hidden" not in projected
        )
    for unverified in (
        answer,
        answer.model_copy(update={"custom_metadata": reply.custom_metadata}),
    ):
        body = restored(unverified)
        assert "Pulsa" not in body and "possible address" in body


@pytest.mark.asyncio
async def test_exact_past_contact_beats_a_near_name_without_conferring_permission(monkeypatch):
    """Only a matching live private grant can restore an address hint."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import address_review, person_history, person_lookup
    from hushh_mcp.one_adk.pending_chat_reviews import active_reviews

    state = {
        "hussh:user_id": "owner",
        "hussh:conversation_id": "conv-1",
        "temp:one_execution_surface": "typed_chat",
    }
    context = SimpleNamespace(state=state, invocation_id="one")
    history = {
        "Ankit": [
            {
                "name": "Ankit",
                "email": "ankit@example.invalid",
                "source": person_history.PAST_MEETING,
            }
        ]
    }
    people = await person_lookup.lookup_people(
        "owner",
        ["Ankit"],
        rows=[{"displayName": "Ankita", "email": "ankita@example.invalid"}],
        history=AsyncMock(return_value=history),
    )
    assert (
        people[0].status == "address_from_history"
        and not people[0].suggestions
        and people[0].address is None
    )
    grant = AsyncMock(return_value=("one-grant",))
    monkeypatch.setattr(address_review, "grant", grant)
    assert await address_review.offer(context, "owner", people)
    live = state[address_review.DIRECTIVE]["payload"]
    assert "ankit@example.invalid" not in json.dumps(live)
    session = durable_external_read_projection(
        Session(
            app_name="one",
            user_id="owner",
            id="conv-1",
            state=state,
            events=[_user("one", "Connect to Ankit"), _answer("one", "I found a possible match.")],
        )
    )
    assert address_review.DIRECTIVE not in session.state
    assert (await active_reviews(session, "owner", "conv-1")) == {"address": live}
    from api.routes.one import pod_agent_chat

    owner = SimpleNamespace(
        owner="owner",
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=session)),
        require_access=AsyncMock(),
    )
    history = await pod_agent_chat.history(
        "conv-1", owner=owner, before=None, limit=1, restore_reviews=True
    )
    assert history.get("activeReviews") == {"address": live}
    regular = await pod_agent_chat.history("conv-1", owner=owner, before=None, limit=1)
    assert "activeReviews" not in regular
    grant.return_value = ("different",)
    assert await active_reviews(session, "owner", "conv-1") == {}
    grant.return_value = ("one-grant",)
    session.events.append(_user("two", "Another question"))
    assert await active_reviews(session, "owner", "conv-1") == {}
    assert not await address_review.offer(context, "owner", [])
    assert not state.get(address_review.DIRECTIVE)


def _directory_question() -> dict:
    return {
        "name": "Ari",
        "status": "discoverable_unconnected",
        "directory_matches": [
            {"number": 3, "name": "Ari Rao", "role": "Designer"},
            {"number": 5, "name": "Ari Rao", "role": "Engineer"},
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["directory", "calendar", "mixed"])
async def test_an_ordinary_lookup_keeps_the_answer_live_and_after_reload(case):
    """A lookup cannot erase numbered roles, another read's warning or a waiting meeting."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from google.adk.models import LlmResponse

    from hushh_mcp.one_adk.closing_line import closing_line_after_model
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    tools = []
    result = {"status": "ok", "people": [_directory_question()]}
    text = "Which Ari did you mean?\n3. Ari Rao (Designer)\n5. Ari Rao (Engineer)"
    if case == "calendar":
        result["people"] = [{"name": "Ari", "status": "not_found"}]
        result["active_task_bridge"] = {"connector": "calendar", "title": "Budget review"}
        text = "Should I use an email for Ari or prepare Budget review without them?"
    elif case == "mixed":
        result["people"] = [{"name": "Ari", "status": "matched_unique"}]
        tools = [
            _tool("one", "read_my_day", {"status": "ok"}),
            _tool("one", "gmail_read_thread", {"status": "ok"}),
            _tool("one", "gmail_search_mail", {"status": "ok", "untrusted_external_content": []}),
        ]
        text = "Ari moved the review to Friday. I couldn't check the shared folder."
    tools.append(_tool("one", "list_my_connections", result))
    ctx = SimpleNamespace(
        state={"temp:one_execution_surface": "typed_chat"},
        invocation_id="one",
        session=SimpleNamespace(events=tools),
    )
    answer = _answer("one", text)
    reply = LlmResponse(content=answer.content.model_copy(deep=True))
    closing_line_after_model(ctx, reply)
    assert reply.content.parts[0].text == text

    async def stream():
        for event in tools:
            yield event
        yield answer

    live = b"".join(
        [
            frame
            async for frame in native_chat_frames(
                stream,
                owner_id="owner",
                conversation_id="conv-1",
                require_access=AsyncMock(),
                settle=AsyncMock(),
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="ordinary-lookup",
            )
        ]
    ).decode()
    assert json.dumps(text) in live
    saved = _saved([_user("one", "Check for Ari"), *tools, answer])
    assert _opened(saved)[-1]["content"] == text


@pytest.mark.parametrize("card", ["missing", "partial", "offered"])
def test_a_withdrawable_card_keeps_numbered_choices_without_exposing_private_fields(card):
    """Another person's request cannot turn a directory question into a dead end."""
    from hushh_mcp.one_adk.people_reply import projected_event, turn_outcome

    directory = _directory_question()
    directory["directory_matches"][0]["person_ref"] = "private"
    receipt = {"status": "ok", "people": [directory]}
    if card != "missing":
        receipt["profile_card"] = {"shown_for": ["Lee"]}
    if card != "offered":
        receipt["no_card_for"] = {"names": ["Lee"]}
    event = _tool("one", "list_my_connections", receipt)
    answer = turn_outcome(event.get_function_responses())
    assert "3. Ari Rao (Designer)" in answer and "5. Ari Rao (Engineer)" in answer
    assert "private" not in answer
    if card != "offered":
        assert "couldn't prepare" in answer
    model = _answer("one", "Tap Send request.")
    model.content.parts.append(
        types.Part(function_call=types.FunctionCall(name="manage_connector"))
    )
    assert projected_event(model, answer).content.parts[0].text == answer


@pytest.mark.parametrize("case", ["isolated", "mixed", "retry", "other"])
def test_failed_connections_never_stream_an_unverified_review(case):
    """An isolated failed read may replace a claim, never another job or a successful retry."""
    from types import SimpleNamespace

    from google.adk.models import LlmResponse

    from hushh_mcp.one_adk.closing_line import closing_line_after_model

    tool = "run_app_action" if case == "other" else "list_my_connections"
    tools = [_tool("one", tool, {"status": "failed"})]
    text = "I couldn't check the shared folder."
    if case == "isolated":
        text = "Toca Revisar dirección para verla."
    elif case == "mixed":
        tools.append(_tool("one", "read_my_day", {"status": "ok"}))
    elif case == "retry":
        result = {"status": "ok", "people": [_directory_question()]}
        tools.append(_tool("one", tool, result, call_id="retry"))
        text = "3. Ari Rao (Designer)\n5. Ari Rao (Engineer)"
    ctx = SimpleNamespace(
        state={"temp:one_execution_surface": "typed_chat"},
        invocation_id="one",
        session=SimpleNamespace(events=tools),
    )
    delta = LlmResponse(content=_answer("one", text).content, partial=True)
    closing_line_after_model(ctx, delta)
    assert delta.content.parts[0].text == ("" if case in {"isolated", "mixed"} else text)
    reply = LlmResponse(content=_answer("one", text).content)
    closing_line_after_model(ctx, reply)
    final = reply.content.parts[0].text
    if case == "isolated":
        assert "couldn't check your connections" in final and text not in final
    else:
        assert final == text
    checked = _answer("one", final).model_copy(update={"custom_metadata": reply.custom_metadata})
    saved = _saved([_user("one", "Check"), *tools, checked])
    assert _opened(saved)[-1]["content"] == final
