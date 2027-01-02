# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One reply that prepares several cards: what the stream sends and what history gives back."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from google.adk.events import Event, EventActions
from google.adk.flows.llm_flows.functions import merge_parallel_function_response_events
from google.genai import types

from hushh_mcp.agents.email import chat_tools
from hushh_mcp.one_adk import (
    agent_tree,
    email_draft_tool,
    messages_circle_tools,
    pending_email_draft,
)
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output
from hushh_mcp.services import gmail_reply_source_service as reply_source
from hushh_mcp.services import mail_overview
from tests.test_action_card_history import _answer, _connect, _live, _opened, _saved, _user

# The chat screen test replays exactly these bytes, so it can never invent its own cards.
STACKED_CARDS = (
    Path(__file__).resolve().parents[2]
    / "hushh-webapp/__tests__/fixtures/stacked-cards-from-server.json"
)
PEOPLE = {"Priya Nair": "pref-priya", "Asha Rao": "pref-asha"}
FAMILY = {
    "circleId": "00000000-0000-4000-8000-0000000000c1",
    "name": "Family",
    "members": [
        {"userId": "owner", "displayName": "Me", "isSelf": True},
        {"userId": "dev", "displayName": "Dev Rao", "isSelf": False},
    ],
}


@pytest.fixture(autouse=True)
def _prepared_the_same_way_every_time(monkeypatch):
    numbers = iter(range(1, 99))
    chats = [{"peerDisplayName": name, "peerPersonRef": ref} for name, ref in PEOPLE.items()]
    tools = messages_circle_tools
    monkeypatch.setattr(tools, "_admit_owner", lambda context: ("owner", None))
    monkeypatch.setattr(tools, "always_allowed", lambda *_: False)
    monkeypatch.setattr(
        tools, "_load_messages_state", AsyncMock(return_value={"conversations": chats})
    )
    monkeypatch.setattr(
        tools, "_load_circle_chat_state", AsyncMock(return_value={"circles": [FAMILY]})
    )
    monkeypatch.setattr(
        tools, "uuid", SimpleNamespace(uuid4=lambda: UUID(int=next(numbers), version=4))
    )
    monkeypatch.setattr(
        tools, "secrets", SimpleNamespace(token_hex=lambda _: f"{next(numbers):020x}")
    )
    cards = iter(range(1, 99))
    monkeypatch.setattr(
        pending_email_draft, "secrets", SimpleNamespace(token_hex=lambda _: f"{next(cards):032x}")
    )
    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    monkeypatch.setattr(chat_tools, "_admitted_owner", AsyncMock(return_value=("owner", "chat")))
    monkeypatch.setattr(
        chat_tools, "_resolve_offer_gmail_service", AsyncMock(return_value=(None, "account"))
    )
    monkeypatch.setattr(
        chat_tools,
        "current_mail_read_offer",
        lambda *_, **__: SimpleNamespace(
            account="account",
            pod_credential_id=None,
            ordinal_accounts=("default", "default"),
            message_ids=("mail1", "mail2"),
            message_id_at=lambda ordinal: ("mail1", "mail2")[ordinal - 1],
            thread_id_at=lambda ordinal: ("thread-mail1", "thread-mail2")[ordinal - 1],
            account_id_at=lambda ordinal: ("default", "default")[ordinal - 1],
        ),
    )
    monkeypatch.setattr(reply_source, "read_reply_source", _received)
    monkeypatch.setattr(
        reply_source,
        "secrets",
        SimpleNamespace(token_bytes=lambda size: bytes([next(numbers)] * size)),
    )
    monkeypatch.setattr(reply_source, "time", SimpleNamespace(time=lambda: 1_790_000_000))


async def _received(
    *, message_id: str, expected_account: str, **_
) -> reply_source.GmailReplySource:
    """Two emails from one person under one subject, each in its own thread."""
    return reply_source.GmailReplySource(
        account=expected_account,
        message_id=message_id,
        thread_id=f"thread-{message_id}",
        recipient_email="maya@example.test",
        recipient_display="Maya",
        subject="Re: Lunch",
        reply_context=SimpleNamespace(),
        fingerprint="f" * 64,
    )


def _ran(call: str, name: str, result: dict, state: dict) -> Event:
    return Event(
        id=f"event-{call}",
        invocation_id="one",
        author="one",
        actions=EventActions(state_delta=state),
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(id=call, name=name, response=result)
                )
            ],
        ),
    )


async def _message(call: str, name: str, body: str) -> Event:
    state: dict = {}
    result = await messages_circle_tools.propose_send_message(
        name, body, SimpleNamespace(state=state)
    )
    assert result["status"] == "confirmation_required"
    return _ran(call, "propose_send_message", result, state)


async def _circle_message(call: str, body: str) -> Event:
    state: dict = {}
    result = await messages_circle_tools.propose_send_circle_message(
        FAMILY["name"], body, SimpleNamespace(state=state)
    )
    assert result["status"] == "confirmation_required"
    return _ran(call, "propose_send_circle_message", result, state)


def _card(number: int, to: str, subject: str, body: str) -> dict[str, str]:
    """An open email as the app reports it, with the id the reply that opened it gave it."""
    return {"to": to, "subject": subject, "body": body, "cardRef": f"card_{number:032x}"}


async def _email(
    call: str, to: str, subject: str, body: str, *, on_screen: tuple[dict, ...] = (), **said: bool
) -> Event:
    front = {**on_screen[0], "others": list(on_screen[1:])} if on_screen else None
    context = SimpleNamespace(
        state={
            "hussh:user_id": "owner",
            "temp:hussh:email_draft_envelope": True,
            "temp:one_execution_surface": "typed_chat",
            pending_email_draft.STATE_PENDING_EMAIL_DRAFT: (
                pending_email_draft.admit_pending_email_draft({"pendingEmailDraft": front})
            ),
        }
    )
    before = dict(context.state)
    result = await agent_tree.open_gmail_email_draft(
        request=f"Email {to}", tool_context=context, to=to, subject=subject, body=body, **said
    )
    assert result["status"] == "draft_opened"
    state = {key: value for key, value in context.state.items() if key not in before}
    return _ran(call, "open_gmail_email_draft", result, state)


async def _reply_draft(call: str, ordinal: int, body: str) -> Event:
    result = await chat_tools.open_gmail_reply_draft(ordinal, body, SimpleNamespace(state={}))
    assert result["status"] == "draft_opened"
    return _ran(call, "open_gmail_reply_draft", result, {})


def _reply(prepared: list[Event], words: str) -> dict:
    # ADK runs calls made in one step together and stores a single event for them.
    event = merge_parallel_function_response_events(prepared)
    event.id = "event-" + "-".join(
        part.function_response.id for part in event.content.parts if part.function_response
    )
    rows = _opened(_saved([_user("one", "do both"), event, _answer("one", words)]))
    return {
        "live": encode_native_chat_output(event).decode(),
        "say": words,
        "cards": rows[-1]["metadata"]["actionCards"],
    }


async def _replies() -> dict[str, dict]:
    maya = _card(1, "maya@example.test", "Lunch", "Friday at one?")
    sam = _card(2, "sam@example.test", "Invoice", "The invoice is ready.")
    return {
        "twoMessages": _reply(
            [
                await _message("call-priya", "Priya Nair", "See you at 5"),
                await _message("call-asha", "Asha Rao", "Running late"),
            ],
            "Both messages are ready to review.",
        ),
        "messageAndCircle": _reply(
            [
                await _message("call-asha", "Asha Rao", "Running late"),
                await _circle_message("call-family", "Dinner at 8"),
            ],
            "Both are ready to review.",
        ),
        "connectAndMessage": _reply(
            [_connect("one"), await _message("call-asha", "Asha Rao", "Running late")],
            "Neelesh is on Hussh, and the message to Asha is ready.",
        ),
        "twoEmails": _reply(
            [
                await _email("call-maya", "maya@example.test", "Lunch", "Friday at one?"),
                await _email("call-sam", "sam@example.test", "Invoice", "The invoice is ready."),
            ],
            "Both drafts are open.",
        ),
        "movedEmail": _reply(
            [
                await _email(
                    "call-priya",
                    "priya@example.test",
                    "Invoice",
                    "The invoice is ready.",
                    on_screen=(sam, maya),
                    another_email=False,
                )
            ],
            "It goes to Priya now.",
        ),
        "oneMoreEmail": _reply(
            [
                await _email(
                    "call-maya-2",
                    "maya@example.test",
                    "Lunch",
                    "And dinner on Sunday?",
                    another_email=True,
                )
            ],
            "One more for Maya is open.",
        ),
        "twoForMaya": _reply(
            [
                await _email("call-maya", "maya@example.test", "Lunch", "Friday at one?"),
                await _email(
                    "call-again",
                    "maya@example.test",
                    "Lunch",
                    "And dinner on Sunday?",
                    another_email=True,
                ),
            ],
            "Two for Maya are open.",
        ),
        "twoReplies": _reply(
            [
                await _reply_draft("call-first", 1, "Friday works."),
                await _reply_draft("call-second", 2, "Sunday works too."),
            ],
            "Both replies are open.",
        ),
        "shorterReply": _reply(
            [await _reply_draft("call-shorter", 1, "Friday.")], "It is shorter now."
        ),
        "emailAndMessage": _reply(
            [
                await _email("call-maya", "maya@example.test", "Lunch", "Friday at one?"),
                await _message("call-asha", "Asha Rao", "Running late"),
            ],
            "The email and the message are ready to review.",
        ),
    }


@pytest.mark.asyncio
async def test_the_app_replays_what_the_server_really_sends_for_several_cards():
    assert json.loads(STACKED_CARDS.read_text()) == await _replies()


@pytest.mark.asyncio
async def test_two_messages_keep_their_order_and_ids_live_and_after_a_reload():
    event = merge_parallel_function_response_events(
        [
            await _message("call-priya", "Priya Nair", "See you at 5"),
            await _message("call-asha", "Asha Rao", "Running late"),
        ]
    )
    event.id = "event-both"
    live = [frame for frame in _live(event) if frame.get("kind") == "action"]
    [*_, row] = _opened(_saved([_user("one", "do both"), event, _answer("one", "Ready.")]))
    cards = row["metadata"]["actionCards"]

    assert [card["payload"]["recipientName"] for card in live] == ["Priya Nair", "Asha Rao"]
    assert len({card["id"] for card in live}) == 2
    assert [card["id"] for card in cards] == [card["id"] for card in live]


@pytest.mark.asyncio
async def test_the_same_message_prepared_twice_is_one_card():
    first = await _message("call-1", "Asha Rao", "Running late")
    again = await _message("call-2", "Asha Rao", "Running late")
    events = [_user("one", "tell Asha"), first, again, _answer("one", "Ready.")]
    [*_, row] = _opened(_saved(events))
    [card] = row["metadata"]["actionCards"]
    [live] = [frame for frame in _live(again) if frame.get("kind") == "action"]
    assert card["id"] == live["id"]


@pytest.mark.asyncio
async def test_only_a_message_with_its_own_id_comes_back_ready_to_send():
    """Sent twice under one id it is still one message. Without an id it could go out again."""
    sent = await _message("call-asha", "Asha Rao", "Running late")
    [key] = [key for key in sent.actions.state_delta if key.endswith("dm_send")]

    def restored() -> list:
        rows = _opened(_saved([_user("one", "tell Asha"), sent, _answer("one", "Ready.")]))
        return [card["payload"] for card in rows[-1]["metadata"]["actionCards"]]

    assert restored()[0]["payload"]["body"] == "Running late"
    for held in (
        sent.actions.state_delta[key],
        sent.content.parts[0].function_response.response["directive"],
    ):
        held["payload"].pop("clientMessageId", None)
    assert restored() == [None]


@pytest.mark.asyncio
async def test_a_reply_names_the_email_it_answers_the_same_way_every_time():
    """The app overwrites an open reply only when this says it is the same email."""

    async def named(ordinal: int) -> tuple[str, str]:
        event = await _reply_draft("call", ordinal, "Friday works.")
        frame = json.loads(encode_native_chat_output(event).decode().removeprefix("data: "))
        [part] = frame["content"]["parts"]
        sent = part["functionResponse"]["response"]
        return sent["source_mail_ref"], sent["source_id"]

    first, again, other = [await named(ordinal) for ordinal in (1, 1, 2)]
    assert first[0] != again[0]
    assert first[1] == again[1] != other[1]
    assert first[1] == mail_overview.seal_source_id(
        owner_user_id="owner", account="account", message_id="mail1"
    )
