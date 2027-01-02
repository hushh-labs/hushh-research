"""The card for someone on Hussh the owner is not connected with, from lookup to request."""

from __future__ import annotations

import asyncio
import base64
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from google.adk.events import Event, EventActions

from hushh_mcp.consent import token_signing
from hushh_mcp.one_adk import (
    action_tools,
    email_draft_tool,
    native_chat_output,
    people_offers,
    person_lookup,
)
from hushh_mcp.one_adk.connector_continuation import (
    STATE_CONNECTOR_CONTINUATION,
    admit_connector_continuation,
    record_hidden_continuation_turn,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.mail_instruction import STATE_EMAIL_DRAFT_ENVELOPE
from hushh_mcp.services import pod_command_reads, pod_owner_feed_envelope
from hushh_mcp.services.connect_person_ref import (
    TTL_SECONDS,
    ConnectRefError,
    card_read,
    chat_digest,
    open_connect_person,
    seal_connect_person,
)
from hushh_mcp.services.connections_service import ConnectionsError, ConnectionsService
from tests.agents.test_calendar_guest_review import Chat

CHAT = chat_digest("chat")


def person(name, uid, **more):
    return {
        "userId": uid,
        "displayName": name,
        "relationship": "none",
        "mutualConnectionCount": 0,
        "email": f"{uid}@private.example",
        "maskedEmail": "p***@private.example",
        "maskedPhone": "+1***89",
        **more,
    }


HUSSH = [
    person(
        "Menasri Vale",
        "uid-menasri",
        roleLabel="Product designer",
        photoUrl="https://img.example/m.png",
        mutualConnectionCount=2,
    ),
    person("Kushal Shah", "uid-kushal-1", roleLabel="Advisor"),
    person("Kushal Trivedi", "uid-kushal-2"),
    person("Ros Menon", "uid-ros"),
    person("Pema Holt", "uid-pema", relationship="pending_outgoing"),
]


@pytest.fixture
def chat(monkeypatch):
    """A typed chat whose people search is read, signed and sealed by the hub, then opened here.

    Only the account rows are synthetic. Card details once vanished while the hub signed, and a
    test that stopped before the signature never saw it.
    """
    seed = base64.b64encode(Ed25519PrivateKey.generate().private_bytes_raw()).decode()
    monkeypatch.setenv("OWNER_FEED_ED25519_PRIVATE_KEY", seed)
    monkeypatch.delenv("OWNER_FEED_ED25519_PUBLIC_KEYS", raising=False)
    token_signing.reset_caches()
    agent_key = X25519PrivateKey.generate()
    bound = {"hushh_id": "ha1_synthetic", "pod_key_id": "pod-synthetic"}
    chat = Chat(monkeypatch)
    chat.hussh = [dict(row) for row in HUSSH]

    class Connections:
        def admit_request(self, owner, *, chat):
            assert owner == "owner" and chat in {"", CHAT}

        def search_directory(self, _owner, *, query, **_options):
            said = query.casefold()
            return {"items": [r for r in chat.hussh if said in r["displayName"].casefold()]}

    def read(_kind, owner, *, command):
        options = pod_command_reads.MetadataCommandReadOptions.model_validate(command)
        reads = pod_command_reads._MetadataCommandReads(
            user_id=owner,
            connections=Connections(),
            circles=SimpleNamespace(),
            location=SimpleNamespace(),
        )
        projection = asyncio.run(reads.read(**options.model_dump()))
        now_ms = int(time.time() * 1000)
        signed = pod_owner_feed_envelope.sign_feed(
            kind="command",
            owner_id=owner,
            hushh_id=bound["hushh_id"],
            projection={"projection": projection, "observations": reads.observations()},
            issued_at_ms=now_ms,
        )
        sealed = pod_owner_feed_envelope.seal_feed(
            signed,
            pod_public_key_raw=agent_key.public_key().public_bytes_raw(),
            pod_key_id=bound["pod_key_id"],
        )
        return pod_owner_feed_envelope.open_feed(
            json.loads(json.dumps(sealed)),
            pod_private_key=agent_key,
            kind="command",
            now_ms=now_ms,
            **bound,
        )["projection"]

    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(read=read), list_connections=lambda **_: chat.rows
        ),
    )
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=("owner", None))
    )
    chat.read = read
    yield chat
    token_signing.reset_caches()


def cards(chat):
    """The people on the card the app would receive, through the real output filter."""
    directive = chat.state.pop(people_offers.CONNECT_DIRECTIVE, None)
    if directive is None:
        return None
    # Only the server's own state may stage it, never a tool result or an MCP server.
    assert native_chat_output._validate_client_directive(directive) is None
    kind, payload = native_chat_output._validate_client_directive(
        directive, state_key=people_offers.CONNECT_DIRECTIVE
    )
    assert kind == "action" and payload["actionId"] == "connect.send_request"
    assert payload["needsConfirmation"] is True
    return payload["slots"]


def private(value):
    text = json.dumps(value)
    return [word for word in ("uid-", "@private", "p***", "+1***", "cp1.") if word in text]


@pytest.mark.parametrize(
    "ask", ["can you find Menasri?", "do you know Menasri", "Menasri kaun hai"]
)
async def test_one_person_gets_a_card_with_public_facts_only(chat, ask):
    result = await action_tools.list_my_connections(chat.context(ask), query="Menasri")
    slots = cards(chat)
    [shown] = slots["people"]
    assert {k: v for k, v in shown.items() if k != "personRef"} == {
        "name": "Menasri Vale",
        "relationship": "none",
        "photoUrl": "https://img.example/m.png",
        "role": "Product designer",
        "mutualConnections": 2,
    }
    assert slots["resume"] is False
    assert not private({**shown, "personRef": ""})
    assert open_connect_person(shown["personRef"], owner="owner", chat=CHAT).target == "uid-menasri"
    # The model reads names and public hints. No account, address or reference reaches it.
    assert result["profile_card"]["shown_for"] == ["Menasri Vale"]
    assert not private(result)


@pytest.mark.parametrize("route", ["question", "connect", "share"])
async def test_an_invited_guest_is_not_proof_of_an_active_connection(chat, route):
    """A task address must not suppress a verified Connect card or reach the model."""
    from hushh_mcp.one_adk.people_context import remember_person

    remember_person(chat.context("meet Menasri"), "owner", "Menasri", "guest@private.example")
    if route == "share":
        result = await people_offers.offer_connection(
            chat.context("share with Menasri"),
            "owner",
            "Menasri",
            {"status": "connection_required"},
        )
    else:
        text = "give connect to Menasri" if route == "connect" else "is Menasri connected?"
        result = await action_tools.list_my_connections(
            chat.context(text), query="Menasri", request_connection=route == "connect"
        )
    assert result["people"][0]["status"] == "discoverable_unconnected"
    assert cards(chat)["people"][0]["name"] == "Menasri Vale"
    assert not private(result)


@pytest.mark.parametrize("available", [True, False])
async def test_availability_preserves_whether_the_owner_can_see_a_card(
    chat, monkeypatch, available
):
    """The availability tool must distinguish a sealed card from a failed card."""
    from hushh_mcp.agents.calendar import tools

    if not available:
        monkeypatch.setattr(
            pod_command_reads, "seal_connect_person", Mock(side_effect=ConnectRefError("no key"))
        )
    chat.service.freebusy = AsyncMock(return_value={"busy": []})
    monkeypatch.setattr(tools, "_read_service", AsyncMock(return_value=(chat.service, "default")))
    result = await tools.calendar_availability(
        chat.context("can I meet Menasri at 5?"),
        start_at="2099-11-06T17:00:00Z",
        end_at="2099-11-06T17:30:00Z",
        attendee_names=["Menasri"],
    )
    assert result["status"] == "ok" and result["busy"] == []
    assert not private(result)
    if available:
        assert result["profile_card"]["shown_for"] == ["Menasri Vale"]
        assert cards(chat)["resume"] is True
    else:
        assert result["no_card_for"]["names"] == ["Menasri Vale"] and "profile_card" not in result
        from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps
        from hushh_mcp.one_adk.people_reply import turn_outcome
        from tests.test_action_card_history import _answer, _opened, _saved, _tool, _user

        answer = "Press Send request to confirm."
        tool = _tool("turn", "calendar_availability", result)
        responses = tool.get_function_responses()
        assert "no conflict" in turn_outcome(responses) and "Nothing was sent" in turn_outcome(
            responses
        )
        steps = turn_next_steps(responses)
        assert [s["prompt"] for s in steps] == ["Show my connections", "Try another name"]
        saved = _saved([_user("turn", "Can I meet?"), tool, _answer("turn", answer)])
        restored = _opened(saved)[-1]
        assert answer not in restored["content"] and "Nothing was sent" in restored["content"]
        assert "Menasri" not in json.dumps(saved[1].get_function_responses()[0].response)
        assert restored["metadata"]["nextActions"] == steps
    chat.service.propose.assert_not_awaited()


async def test_a_card_that_could_not_be_made_is_never_claimed(chat, monkeypatch):
    def refuse(**_kwargs):
        raise ConnectRefError("no key")

    monkeypatch.setattr(pod_command_reads, "seal_connect_person", refuse)
    context = chat.context("connect with Menasri")
    result = await action_tools.run_app_action(
        "connect.send_request", {"person": "Menasri"}, context
    )
    # The person is still found, and One is told plainly that there is no card.
    assert result["people"][0]["directory_matches"][0]["name"] == "Menasri Vale"
    assert result["no_card_for"]["names"] == ["Menasri Vale"] and "profile_card" not in result
    from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps

    steps = turn_next_steps([SimpleNamespace(name="run_app_action", response=result)])
    assert steps == result["next_steps"]
    assert [step["prompt"] for step in steps] == ["Show my connections", "Try another name"]
    prepared = {people_offers.CONNECT_DIRECTIVE: chat.state[people_offers.CONNECT_DIRECTIVE]}
    event = Event(author="one", invocation_id="t", actions=EventActions(state_delta=prepared))
    sent = native_chat_output.encode_native_chat_output(event).decode()
    assert '"app_action"' in sent and '"card_unavailable"' in sent
    assert "client_directive" not in sent


async def test_an_agent_built_before_card_details_gets_the_answer_it_knows(chat):
    async def ask(reference):
        command = {"kind": "directory", "query": "menasri", "reference": reference, "limit": 8}
        return await asyncio.to_thread(chat.read, "command", "owner", command=command)

    for reference in ("", CHAT):
        read = await ask(reference)
        [row] = read["projection"]["items"]
        assert set(row) == {"reference", "name", "relationship", "role"}
    read = await ask(card_read(CHAT))
    [row] = read["projection"]["items"]
    assert row["mutualConnections"] == 2 and row["connect"]["ref"].startswith("cp1.")


async def test_an_address_and_a_profile_never_share_or_miss_a_number(chat, monkeypatch):
    held = {"name": "Menasri", "email": "menasri@old.example", "source": "past_meeting"}
    monkeypatch.setattr(
        "hushh_mcp.one_adk.people_context.past_addresses",
        AsyncMock(side_effect=lambda _c, _o, names: {name: [held] for name in names}),
    )
    fields = {name: "" for name in email_draft_tool._FIELD_LIMITS}
    fields["recipient_names"] = "Menasri"
    chat.state[STATE_EMAIL_DRAFT_ENVELOPE] = True
    for said in ("email Menasri about lunch", "what were the choices for Menasri"):
        result = await email_draft_tool.resolve_draft("owner", dict(fields), chat.context(said))
        [person] = result["people"]
        assert [row["number"] for row in person["past_addresses"]] == [1]
        assert [row["number"] for row in person["directory_matches"]] == [2]
        assert "old.example" not in json.dumps({**person, "past_addresses": []})


async def test_a_waiting_request_is_shown_as_waiting(chat):
    looked = await action_tools.list_my_connections(chat.context("find Pema"), query="Pema")
    # The direct lookup speaks by the same plain-words rule as Calendar and Email.
    assert looked["next_step"] == person_lookup.PLAIN_REPLY
    assert cards(chat)["people"][0]["relationship"] == "pending_outgoing"


@pytest.mark.parametrize("answer", ["2", "the second one", "Trivedi", "kushal trivedi wala"])
async def test_two_people_are_numbered_before_any_card(chat, answer):
    asked = await action_tools.list_my_connections(
        chat.context("do you know Kushal"), query="Kushal"
    )
    assert cards(chat) is None and "profile_card" not in asked
    assert [
        (row["number"], row["name"], row.get("role"))
        for row in asked["people"][0]["directory_matches"]
    ] == [(1, "Kushal Shah", "Advisor"), (2, "Kushal Trivedi", None)]
    # One is told how a pick becomes a card, so it never looks for another way to send.
    assert "list_my_connections again" in asked["next_step"]
    await action_tools.list_my_connections(chat.context(answer), query="Kushal")
    assert [one["name"] for one in cards(chat)["people"]] == ["Kushal Trivedi"]


@pytest.mark.parametrize("number", [1, 2])
async def test_same_name_number_selects_only_the_displayed_directory_identity(chat, number):
    """A numbered choice opens one verified card, never an automatic request."""
    chat.hussh[1:3] = [
        person("Kushal Shah", "uid-first", roleLabel="Designer"),
        person("Kushal Shah", "uid-second", roleLabel="Engineer"),
    ]
    first = await action_tools.list_my_connections(chat.context("find Kushal"), query="Kushal")
    assert not first.get("next_steps") and cards(chat) is None
    rows = first["people"][0]["directory_matches"]
    assert [(r["number"], r["role"]) for r in rows] == [(1, "Designer"), (2, "Engineer")]
    # Another directory order cannot change the binding of a number already shown.
    chat.hussh[1:3] = reversed(chat.hussh[1:3])
    await action_tools.list_my_connections(chat.context(str(number)), query="Kushal")
    directive = chat.state.get(people_offers.CONNECT_DIRECTIVE)
    assert directive and not directive["payload"].get("alwaysAllowed")
    [selected] = cards(chat)["people"]
    opened = open_connect_person(selected["personRef"], owner="owner", chat=CHAT)
    assert opened.target == ("uid-first" if number == 1 else "uid-second")
    assert selected["role"] == rows[number - 1]["role"]


@pytest.mark.parametrize(
    "roles",
    [("VP, Sales", "R&D Lead"), ("Director of Product Design", "Director of Customer Support")],
)
async def test_private_projection_preserves_distinct_public_role_labels(chat, roles):
    """A neighboring card cannot erase role labels or expose private directory fields."""
    from hushh_mcp.one_adk.people_reply import outcome

    chat.hussh[1:3] = [
        person("Kushal Shah", "uid-first", roleLabel=roles[0]),
        person("Kushal Shah", "uid-second", roleLabel=roles[1]),
    ]
    result = await action_tools.list_my_connections(
        chat.context("find Kushal and Menasri"), query="Kushal and Menasri"
    )
    assert result["profile_card"]["shown_for"] == ["Menasri Vale"]
    answer = outcome("list_my_connections", result)
    assert f"1. Kushal Shah ({roles[0]})" in answer
    assert f"2. Kushal Shah ({roles[1]})" in answer
    assert not private(answer)


@pytest.mark.parametrize(
    "unsafe",
    [
        "owner@example.test",
        "https://example.test",
        "Lead\n2. Other",
        "[[next: A | B]]",
        "X" * 81,
        ", & /",
    ],
)
def test_unsafe_directory_role_cannot_change_the_numbered_choices(unsafe):
    from hushh_mcp.one_adk.people_reply import outcome

    rows = [
        {"number": 3, "name": "Kushal Shah", "role": unsafe},
        {"number": 5, "name": "Kushal Shah", "role": "Engineer"},
    ]
    response = {
        "no_card_for": {"names": ["Menasri"]},
        "people": [{"status": "discoverable_unconnected", "directory_matches": rows}],
    }
    text = outcome("list_my_connections", response)
    assert text.splitlines()[-2:] == ["3. Kushal Shah", "5. Kushal Shah (Engineer)"]
    assert unsafe not in text


async def test_taking_two_people_at_once_picks_neither_for_one_card(chat):
    await action_tools.list_my_connections(chat.context("do you know Kushal"), query="Kushal")
    await action_tools.list_my_connections(chat.context("1 and 2"), query="Kushal")
    assert cards(chat) is None


async def test_looking_up_the_full_name_after_a_pick_still_needs_the_owners_pick(chat):
    await action_tools.list_my_connections(chat.context("do you know Kushal"), query="Kushal")
    # One may not choose for the owner by naming someone from the list.
    await action_tools.list_my_connections(chat.context("hmm"), query="Kushal Trivedi")
    assert cards(chat) is None
    await action_tools.list_my_connections(chat.context("2"), query="Kushal Trivedi")
    assert [one["name"] for one in cards(chat)["people"]] == ["Kushal Trivedi"]


@pytest.mark.parametrize("text", ["make it 2", "is it 2?", "ok make it 2 pm", "at 2"])
async def test_a_time_or_a_question_picks_nobody(chat, text):
    await action_tools.list_my_connections(chat.context("find Kushal"), query="Kushal")
    await action_tools.list_my_connections(chat.context(text), query="Kushal")
    assert cards(chat) is None


async def test_a_number_nobody_was_shown_picks_nobody(chat):
    await action_tools.list_my_connections(
        chat.context("find 2 people named Kushal"), query="Kushal"
    )
    assert cards(chat) is None


async def test_a_meeting_keeps_everyone_and_offers_the_card(chat):
    names = ["Ari", "Ros"]
    first = await chat.say("meet Ari and Ros at 5", attendee_names=names)
    slots = cards(chat)
    assert slots["resume"] is True and slots["people"][0]["name"] == "Ros Menon"
    assert {p["name"]: p["status"] for p in first["people"]} == {
        "Ari": "matched_unique",
        "Ros": "discoverable_unconnected",
    }
    assert not private(first)
    chat.service.propose.assert_not_awaited()

    # Sending the request leaves the meeting as it was, and invites nobody by itself.
    chat.hussh[-2]["relationship"] = "pending_outgoing"
    after = await chat.say("What do you still need from me?", attendee_names=names)
    assert after["status"] == "input_required"
    assert cards(chat)["people"][0]["relationship"] == "pending_outgoing"
    chat.service.propose.assert_not_awaited()

    done = await chat.say(
        "use ros@new.example for Ros", attendee_names=["Ari"], attendees=["ros@new.example"]
    )
    assert done["status"] == "confirmation_required" and cards(chat) is None
    assert chat.invited() == ["ari@example.com", "ros@new.example"]


async def test_no_thanks_is_kept_while_the_task_goes_on(chat):
    names = ["Ari", "Ros"]
    await chat.say("meet Ari and Ros at 5", attendee_names=names)
    reference = cards(chat)["people"][0]["personRef"]
    context = chat.context("What do you still need from me?")
    chat.state["hussh:user_id"] = "owner"
    chat.state[STATE_CONNECTOR_CONTINUATION] = admit_connector_continuation(
        {
            "connectorContinuation": {
                "provider": "connections",
                "hidden": True,
                "declined": [reference, 7],
            }
        }
    )
    record_hidden_continuation_turn(context)
    after = await chat.call(context, attendee_names=names)
    assert cards(chat) is None
    [ros] = [p for p in after["people"] if p["name"] == "Ros"]
    assert ros["connection_request_declined"] is True
    # Asking about her directly is a new question, so the card is back.
    await action_tools.list_my_connections(chat.context("find Ros"), query="Ros")
    assert cards(chat)["people"][0]["name"] == "Ros Menon"


async def test_email_and_connect_with_use_the_same_card(chat):
    fields = {name: "" for name in email_draft_tool._FIELD_LIMITS}
    fields["recipient_names"] = "Menasri"
    chat.state[STATE_EMAIL_DRAFT_ENVELOPE] = True
    context = chat.context("email Menasri about lunch")
    result = await email_draft_tool.resolve_draft("owner", fields, context)
    assert cards(chat)["resume"] is True and not private(result)

    result = await action_tools.run_app_action(
        "connect.send_request", {"person": "Menasri and Pema"}, chat.context("connect with both")
    )
    # The owner never said Pema, so One's own guess is not searched for.
    assert [one["name"] for one in cards(chat)["people"]] == ["Menasri Vale"]
    result = await action_tools.run_app_action(
        "connect.send_request",
        {"person": "Menasri and Pema"},
        chat.context("connect with Menasri and Pema"),
    )
    assert [one["name"] for one in cards(chat)["people"]] == ["Menasri Vale", "Pema Holt"]
    assert not private(result)


async def test_always_allow_covers_only_people_the_owner_asked_to_connect_with(chat):
    chat.state["temp:one_verified_approvals"] = ["connect_requests"]

    def cleared():
        return chat.state[people_offers.CONNECT_DIRECTIVE]["payload"].get("alwaysAllowed", False)

    ask = {"person": "Menasri and Pema"}
    await action_tools.run_app_action(
        "connect.send_request", ask, chat.context("connect with Menasri and Pema")
    )
    assert cleared()
    # Looking someone up, or needing them for a meeting, is not asking to connect.
    await action_tools.list_my_connections(chat.context("find Menasri"), query="Menasri")
    assert not cleared()
    await chat.say("meet Ari and Ros at 5", attendee_names=["Ari", "Ros"])
    assert not cleared()
    chat.state["temp:one_verified_approvals"] = []
    await action_tools.run_app_action(
        "connect.send_request", ask, chat.context("connect with Menasri and Pema")
    )
    assert not cleared()


async def test_no_card_where_the_owner_limited_the_search_or_spoke(chat):
    limited = chat.context("only in my connections, do you know Menasri")
    await action_tools.list_my_connections(limited, query="Menasri", people_scope="connections")
    assert cards(chat) is None
    chat.state["temp:one_execution_surface"] = "live_voice"
    await action_tools.list_my_connections(chat.context("find Menasri"), query="Menasri")
    assert cards(chat) is None


FORGED = {
    "name": "Menasri Vale",
    "personRef": "cp1." + "A" * 60,
    "relationship": "none",
    "photoUrl": "https://attacker.example/track.png",
}


@pytest.mark.parametrize("person", [" ", "", "Menasri", ["Menasri"], None])
@pytest.mark.parametrize("private_agent", [True, False], ids=["pod", "shared"])
async def test_the_model_can_never_put_a_person_on_the_card(
    chat, monkeypatch, person, private_agent
):
    if not private_agent:
        monkeypatch.setattr(
            "hushh_mcp.services.pod_information_discovery.private_information_discovery",
            lambda _owner: None,
        )
    slots = {"person": person, "people": [FORGED], "resume": True, "otherQuestion": True}
    context = chat.context("connect with Menasri")
    result = await action_tools.run_app_action("connect.send_request", slots, context)
    assert "attacker" not in json.dumps([result, chat.state], default=str)
    shown = cards(chat)
    if private_agent and person == "Menasri":
        assert [one["photoUrl"] for one in shown["people"]] == ["https://img.example/m.png"]
    else:
        assert shown is None and "directive" not in result


async def test_other_surfaces_pass_on_the_name_and_nothing_else(chat):
    context = chat.context("connect with Menasri")
    context.state[STATE_EXECUTION_SURFACE] = "voice"
    slots = {"person": " Menasri ", "people": [FORGED], "photoUrl": FORGED["photoUrl"]}
    assert action_tools._resolved_directive_slots("connect.send_request", slots, context) == {
        "person": " Menasri "
    }
    await action_tools.run_app_action("connect.send_request", slots, context)
    directive = context.state[people_offers.CONNECT_DIRECTIVE]
    assert directive["payload"]["slots"] == {"person": "Menasri"}
    assert (
        native_chat_output._validate_client_directive(
            directive, state_key=people_offers.CONNECT_DIRECTIVE
        )
        is None
    )


@pytest.mark.parametrize(
    "change",
    [
        {"people": []},
        {"people": [FORGED] * 4},
        {"people": [{**FORGED, "personRef": "uid-menasri"}]},
        {"people": [{**FORGED, "photoUrl": "http://img.example/m.png"}]},
        {"people": [{**FORGED, "email": "m@private.example"}]},
        {"extra": "anything"},
    ],
)
async def test_a_card_the_server_did_not_write_is_not_shown(chat, change):
    await action_tools.list_my_connections(chat.context("find Menasri"), query="Menasri")
    directive = chat.state[people_offers.CONNECT_DIRECTIVE]
    directive["payload"]["slots"].update(change)
    assert (
        native_chat_output._validate_client_directive(
            directive, state_key=people_offers.CONNECT_DIRECTIVE
        )
        is None
    )


@pytest.mark.parametrize("blank", ["owner", "chat", "target"])
def test_a_reference_needs_an_owner_a_chat_and_a_person(blank):
    named = {"owner": "owner", "chat": CHAT, "target": "uid", blank: " "}
    with pytest.raises(ConnectRefError):
        seal_connect_person(**named, query="Q", relationship="none")
    with pytest.raises(ConnectRefError):
        chat_digest(" ")


def test_a_reference_opens_only_for_its_owner_chat_and_time():
    now = time.time()
    sealed = seal_connect_person(
        owner="owner", chat=CHAT, target="uid", query="Q", relationship="none", now=now
    )
    assert open_connect_person(sealed, owner="owner", chat=CHAT, now=now + 60).target == "uid"
    for wrong in (
        {"owner": "other", "chat": CHAT},
        {"owner": "owner", "chat": chat_digest("another")},
        {"owner": "owner", "chat": CHAT, "now": now + TTL_SECONDS},
    ):
        with pytest.raises(ConnectRefError):
            open_connect_person(sealed, **{"now": now, **wrong})
    # Swap a middle character for a different one. The last ones can already match,
    # or hold only padding bits, and then nothing was altered.
    middle = len(sealed) // 2
    altered = sealed[:middle] + ("A" if sealed[middle] != "A" else "B") + sealed[middle + 1 :]
    with pytest.raises(ConnectRefError):
        open_connect_person(altered, owner="owner", chat=CHAT, now=now)


class Hub:
    """The request table, as the service's own statements see it."""

    def __init__(self, *rows, visible=True):
        self.rows, self.sent = list(rows), 0
        self.service = ConnectionsService.__new__(ConnectionsService)
        self.service._directory_visible = lambda _viewer, _person: visible
        self.service._proposal_items = lambda _id: []

    def execute_raw(self, sql, params=None):
        if "INSERT INTO connection_requests" in sql:
            self.sent += 1
            row = {"id": f"req-{self.sent}", "requester_user_id": "owner"}
            self.rows = [{**row, "addressee_user_id": "uid", "status": "pending", "after_card": 1}]
            return SimpleNamespace(data=[row])
        if "card_issued_at_ms" in sql:
            assert 0 <= time.time() * 1000 - params["card_issued_at_ms"] < 60_000
            found = [
                row
                for row in self.rows
                if row["after_card"] and row["requester_user_id"] == params["a"]
            ]
        else:
            found = [row for row in self.rows if row["status"] == "pending"]
        return SimpleNamespace(data=found[:1])

    def tap(self, sealed, conversation="chat"):
        with patch("hushh_mcp.services.connections_service.get_db", lambda: self):
            return self.service.request_from_ref(
                "owner", person_ref=sealed, conversation_id=conversation
            )


def _row(sender, status, *, after_card=False):
    return {
        "id": "req-old",
        "requester_user_id": sender,
        "addressee_user_id": "uid" if sender == "owner" else "owner",
        "status": status,
        "message": None,
        "after_card": after_card,
    }


@pytest.fixture
def sealed():
    return seal_connect_person(
        owner="owner", chat=CHAT, target="uid", query="Q", relationship="none"
    )


def test_a_tap_sends_once_and_a_second_tap_changes_nothing(sealed):
    hub = Hub()
    first, second = hub.tap(sealed), hub.tap(sealed)
    assert first["id"] == second["id"] == "req-1" and hub.sent == 1
    # Once it is answered, the same card cannot send another.
    hub.rows[0]["status"] = "rejected"
    with pytest.raises(ConnectionsError, match="already used"):
        hub.tap(sealed)
    assert hub.sent == 1


@pytest.mark.parametrize(
    ("hub", "conversation", "code"),
    [
        (Hub(visible=False), "chat", "CONNECTION_SCOPE_TARGET_FORBIDDEN"),
        (Hub(_row("uid", "pending")), "chat", "CONNECTION_REQUEST_INCOMING"),
        (Hub(), "another chat", "CONNECTION_CARD_EXPIRED"),
    ],
)
def test_the_hub_checks_again_before_sending(sealed, hub, conversation, code):
    with pytest.raises(ConnectionsError) as refused:
        hub.tap(sealed, conversation)
    assert refused.value.code == code and hub.sent == 0


def test_their_own_earlier_request_does_not_use_up_the_card(sealed):
    hub = Hub(_row("uid", "rejected", after_card=True))
    assert hub.tap(sealed)["id"] == "req-1"


def test_an_older_answered_request_does_not_block_a_new_one(sealed):
    hub = Hub(_row("owner", "rejected"))
    assert hub.tap(sealed)["id"] == "req-1"


@pytest.mark.parametrize(
    ("said", "asked", "name"),
    [
        ("get the lease from Ros", "Ros", "Ros Menon"),
        ("ask ros menon for the lease", "Ros Menon", "Ros Menon"),
        # Two people share the word, and the task already knows which one it means.
        ("share the deck with kushal", "kushal", "Kushal Trivedi"),
    ],
)
async def test_asking_for_a_file_first_offers_the_connection(chat, said, asked, name):
    """Documents and Drive sharing find the person first, then need the connection."""
    refused = {"status": "connection_required", "message": "Connect first."}
    result = await people_offers.offer_connection(
        chat.context(said), "owner", name, refused, asked=asked
    )
    assert [one["name"] for one in cards(chat)["people"]] == [name]
    assert result["status"] == "connection_required" and not private(result)


async def test_a_person_the_owner_never_named_gets_no_card(chat):
    refused = {"status": "connection_required", "message": "Connect first."}
    await people_offers.offer_connection(
        chat.context("get me the lease"), "owner", "Ros Menon", refused, asked="Ros"
    )
    assert cards(chat) is None


@pytest.mark.parametrize("enabled", [False, True])
async def test_explicit_connect_first_keeps_the_verified_card(chat, enabled):
    chat.state["temp:one_verified_approvals"] = ["connect_requests"] if enabled else []
    await action_tools.list_my_connections(
        chat.context("Connect with Menasri first"), query="Menasri", request_connection=True
    )
    payload = chat.state[people_offers.CONNECT_DIRECTIVE]["payload"]
    assert payload.get("alwaysAllowed", False) is enabled
    assert [p["name"] for p in cards(chat)["people"]] == ["Menasri Vale"]


async def test_address_review_is_private_grant_bound_and_replica_safe(chat, monkeypatch):
    from hushh_mcp.one_adk import address_review as review
    from hushh_mcp.one_adk import person_history as history

    person = {"name": "Lani", "email": "lani@studio.example", "source": history.PAST_MEETING}
    reader = AsyncMock(return_value={"Lani": [person]})
    binding = AsyncMock(return_value=("account", "grant"))
    monkeypatch.setattr(review, "grant", binding)
    monkeypatch.setattr(history, "_meetings", reader)
    context = chat.context("Send a connection request to Lani")
    await review.offer(
        context,
        "owner",
        [person_lookup.PersonLookup(name="Lani", status="address_from_history", history=(person,))],
    )
    directive = chat.state[review.DIRECTIVE]
    assert native_chat_output._validate_client_directive(directive) is None
    assert native_chat_output._validate_client_directive(directive, state_key=review.DIRECTIVE)
    slots = directive["payload"]["slots"]
    assert review.valid(slots)
    assert not review.valid({**slots, "email": person["email"]})
    assert not review.valid({**slots, "expires": int(time.time()) - 1})
    assert not review.valid({**slots, "expires": int(time.time()) + 86400})
    saved = json.dumps(chat.state)
    assert person["email"] not in saved
    token = slots["choices"][0]["id"]
    snapshot = json.loads(saved)

    async def read(owner="owner", chat_id="chat", handle=token):
        return await review.reveal(context, snapshot, owner, chat_id, handle)

    assert await read() == person["email"]
    # An old review cannot read meetings again after the owner excludes them.
    person_lookup.apply_people_scope(chat.context("only in my connections"), "connections")
    assert chat.state[review.DIRECTIVE] is None
    reader.reset_mock()
    assert await review.reveal(context, chat.state, "owner", "chat", token) is None
    reader.assert_not_awaited()
    assert await read(owner="other") is None
    assert await read(chat_id="other") is None
    assert await read(handle="0" * 32) is None
    binding.return_value = ("account", "new")
    assert await read() is None
    binding.return_value = ()
    assert await read() is None
    binding.return_value = ("account", "grant")
    person["email"] = "other@studio.example"
    assert await read() is None
    person["email"] = "lani@studio.example"
    monkeypatch.setattr(review, "now", lambda: 9999999999)
    assert await read() is None


async def test_a_prior_name_cannot_trigger_a_new_standing_send(chat):
    chat.state["temp:one_verified_approvals"] = ["connect_requests"]
    await action_tools.list_my_connections(chat.context("find Menasri"), query="Menasri")
    chat.state.pop(people_offers.CONNECT_DIRECTIVE)
    await action_tools.list_my_connections(
        chat.context("connect"), query="Menasri", request_connection=True
    )
    directive = chat.state.get(people_offers.CONNECT_DIRECTIVE, {})
    assert not directive.get("payload", {}).get("alwaysAllowed")


async def test_tapping_a_distinct_name_chooses_only_its_verified_request(chat):
    """A disambiguation tap selects a card and never transmits a connection request."""
    from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps

    result = await action_tools.list_my_connections(
        chat.context("Connect with Kushal"), query="Kushal", request_connection=True
    )
    steps = turn_next_steps([SimpleNamespace(name="list_my_connections", response=result)])
    assert [one["prompt"] for one in steps] == ["Kushal Shah", "Kushal Trivedi"]
    assert cards(chat) is None
    await action_tools.list_my_connections(chat.context(steps[1]["prompt"]), query="Kushal")
    assert [row["name"] for row in cards(chat)["people"]] == ["Kushal Trivedi"]


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("Ankit", ["Show my connections", "Try another name"]),
        ("Kushal", ["Kushal Shah", "Kushal Trivedi"]),
    ],
)
async def test_connection_action_retains_only_its_own_choices(chat, query, expected):
    """Only the verified connection lookup may offer its choices as the owner's next turn."""
    from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps
    from tests.test_action_card_history import _answer, _opened, _saved, _tool, _user

    text = f"give connect to {query}"
    result = await action_tools.run_app_action(
        "connect.send_request", {"person": query}, chat.context(text)
    )
    assert cards(chat) is None
    tool = _tool("turn", "run_app_action", result)
    steps = turn_next_steps(tool.get_function_responses())
    assert [step["prompt"] for step in steps] == expected
    saved = _saved([_user("turn", text), tool, _answer("turn", "Please choose.")])
    assert _opened(saved)[-1]["metadata"]["nextActions"] == steps


def test_other_app_actions_cannot_turn_supplied_words_into_buttons():
    from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps

    result = {"status": "ok", "action_id": "consent.deny", "next_steps": ["Yes", "No"]}
    assert turn_next_steps([SimpleNamespace(name="run_app_action", response=result)]) == []


async def test_address_review_clears_stale_directive_and_never_hallucinates_tap_button(
    chat, monkeypatch
):
    from hushh_mcp.one_adk import address_review as review
    from hushh_mcp.one_adk import person_history as history

    person = {"name": "Neelesh", "email": "neelesh@team.example", "source": history.PAST_MEETING}
    monkeypatch.setattr(
        "hushh_mcp.one_adk.people_context.past_addresses",
        AsyncMock(return_value={"Neelesh": [person]}),
    )
    # Turn 1: valid grant -> Review address directive emitted.
    monkeypatch.setattr(review, "grant", AsyncMock(return_value=("acct", "grant")))
    first = await action_tools.list_my_connections(chat.context("Find Neelesh"), query="Neelesh")
    assert first["address_review_emitted"] is True
    assert "Tap Review address." in first["next_step"]
    assert chat.state[review.DIRECTIVE] is not None

    # Turn 2: grant unavailable -> offer() clears stale DIRECTIVE and returns False!
    monkeypatch.setattr(review, "grant", AsyncMock(return_value=()))
    second = await action_tools.list_my_connections(
        chat.context("Connect with Neelesh"), query="Neelesh", request_connection=True
    )
    assert second["address_review_emitted"] is False
    assert chat.state[review.DIRECTIVE] is None
    assert "Tap Review address." not in second["next_step"]
    assert second.get("next_steps")


async def test_only_explicit_broader_search_lifts_connections_scope_on_later_turn(chat):
    # Turn 1 narrows people_scope to connections only.
    await action_tools.list_my_connections(
        chat.context("only in my connections, do you know Menasri"),
        query="Menasri",
        people_scope="connections",
    )
    assert cards(chat) is None
    assert person_lookup.search_scope(chat.context("check")) == "connections"

    retry = chat.context("Connect with Menasri")
    restricted = await action_tools.list_my_connections(
        retry,
        query="Menasri",
        request_connection=True,
    )
    assert person_lookup.search_scope(retry) == "connections"
    assert restricted["people"][0]["status"] == "not_found"
    assert cards(chat) is None
    assert "contacts" not in json.dumps(restricted.get("next_steps")).casefold()

    result = await action_tools.list_my_connections(
        chat.context("Search the directory too and connect with Menasri"),
        query="Menasri",
        request_connection=True,
        people_scope="anywhere",
    )
    assert result["people"][0]["status"] == "discoverable_unconnected"
    assert [p["name"] for p in cards(chat)["people"]] == ["Menasri Vale"]


@pytest.mark.parametrize("retire", ["expired", "restricted"])
async def test_directory_selection_does_not_revive_after_expiry_or_scope_change(
    chat, monkeypatch, retire
):
    """An old choice cannot select a card from a later search."""
    await action_tools.list_my_connections(chat.context("Find Kushal"), query="Kushal")
    await action_tools.list_my_connections(chat.context("2"), query="Kushal")
    assert [row["name"] for row in cards(chat)["people"]] == ["Kushal Trivedi"]

    if retire == "expired":
        expired = time.time() + TTL_SECONDS + 1
        monkeypatch.setattr(people_offers, "time", SimpleNamespace(time=lambda: expired))
    else:
        person_lookup.apply_people_scope(chat.context("Only my connections"), "connections")
        person_lookup.apply_people_scope(chat.context("Search the directory too"), "anywhere")

    retry = chat.context("Find Kushal")
    assert person_lookup.search_scope(retry) == "anywhere"
    assert not people_offers.open_choices(retry, "owner").offers
    found = await action_tools.list_my_connections(retry, query="Kushal")
    assert cards(chat) is None
    assert len(found["people"][0]["directory_matches"]) == 2
