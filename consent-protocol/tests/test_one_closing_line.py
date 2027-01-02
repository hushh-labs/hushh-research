"""One closes an answer with a line; the person sees buttons or a Connect card, never the line."""

from __future__ import annotations

from collections.abc import AsyncGenerator
from types import SimpleNamespace

import pytest
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.one_adk.closing_line import _HELD, closing_line_after_model
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.workspace_toolsets import STATE_MISSING_WORKSPACE_PROVIDERS
from tests.test_one_follow_up_suggestions import _results, _run_turn, _text

ANSWER = "Two things are open today."
LINE = "[[next: Draft the reply to Asha | Show me tomorrow]]"
CHOICES = ["Draft the reply to Asha", "Show me tomorrow"]


def _call(name: str, **args) -> types.Part:
    return types.Part(function_call=types.FunctionCall(name=name, args=args))


def _response(*parts: types.Part, partial: bool = False) -> LlmResponse:
    return LlmResponse(content=types.Content(role="model", parts=list(parts)), partial=partial)


def _after(
    response: LlmResponse, *, surface: str = "typed_chat", run: str = "run", missing: tuple = ()
) -> LlmResponse:
    state = {STATE_EXECUTION_SURFACE: surface, STATE_MISSING_WORKSPACE_PROVIDERS: list(missing)}
    context = SimpleNamespace(state=state, invocation_id=run)
    assert closing_line_after_model(context, response) is None
    return response


def _words(response: LlmResponse) -> str:
    return "".join(part.text or "" for part in response.content.parts)


def _calls(response: LlmResponse) -> list[tuple[str, dict]]:
    calls = [part.function_call for part in response.content.parts if part.function_call]
    return [(call.name, dict(call.args or {})) for call in calls]


@pytest.mark.asyncio
async def test_the_line_becomes_buttons_in_the_same_model_call():
    model, events, session = await _run_turn([[types.Part(text=f"{ANSWER}\n\n{LINE}")]])

    assert model.calls == 1
    assert _text(events) == ANSWER
    assert [step["label"] for step in _results(events)[0]["nextActions"]] == CHOICES
    saved = " ".join(
        part.text or ""
        for event in session.events
        if event.content
        for part in event.content.parts or []
    )
    assert "[[next" not in saved


@pytest.mark.asyncio
async def test_a_streamed_line_is_never_shown(monkeypatch):
    """The words arrive in small pieces, so the line is held back before it is complete."""
    whole = f"{ANSWER}\n\n{LINE}"

    async def streamed(self, llm_request: LlmRequest, stream: bool = False) -> AsyncGenerator:
        del llm_request, stream
        self.calls += 1
        for start in range(0, len(whole), 4):
            yield _response(types.Part(text=whole[start : start + 4]), partial=True)
        yield _response(types.Part(text=whole))

    from tests import test_one_follow_up_suggestions as harness

    monkeypatch.setattr(harness._ScriptedLlm, "generate_content_async", streamed)
    model, events, _ = await _run_turn([[]])

    assert model.calls == 1
    assert _text(events).strip() == ANSWER
    assert [step["label"] for step in _results(events)[0]["nextActions"]] == CHOICES
    assert not _HELD


@pytest.mark.asyncio
async def test_a_line_with_one_usable_choice_ends_the_turn_without_buttons():
    model, events, _ = await _run_turn(
        [[types.Part(text=f"{ANSWER}\n[[next: Show me tomorrow | {'x' * 200}]]")]]
    )

    assert model.calls == 1
    assert _text(events) == ANSWER
    assert _results(events)[0]["status"] == "ignored"


def test_ordinary_brackets_still_stream():
    shown = [
        _words(_after(_response(types.Part(text=piece), partial=True), run="brackets"))
        for piece in ("See [", "1] and [[ne", "ws]] and [[con", "tents]] today")
    ]
    assert "".join(shown) == "See [1] and [[news]] and [[contents]] today"
    _after(
        _response(types.Part(text="See [1] and [[news]] and [[contents]] today")), run="brackets"
    )
    assert not _HELD


@pytest.mark.parametrize(
    "cut", ["[[next: Draft the reply | Show", "[[NEXT: Draft the reply | Show"]
)
def test_a_cut_off_line_never_reaches_the_person(cut):
    response = _after(_response(types.Part(text=f"{ANSWER}\n{cut}")))
    assert _words(response) == ANSWER


def test_voice_gets_the_words_without_the_line_or_a_call():
    response = _after(_response(types.Part(text=f"{ANSWER}\n{LINE}")), surface="voice")
    assert _words(response) == ANSWER
    assert _calls(response) == []


def test_a_line_beside_a_real_tool_is_dropped():
    """One is still working, so what comes next is not known yet."""
    response = _after(
        _response(types.Part(text=f"Checking.\n{LINE}"), _call("calendar_events", days=1))
    )
    assert _words(response) == "Checking."
    assert _calls(response) == [("calendar_events", {"days": 1})]


def test_the_models_own_call_is_not_repeated():
    own = _call("suggest_follow_ups", suggestions=["One", "Two"])
    response = _after(_response(types.Part(text=f"{ANSWER}\n{LINE}"), own))
    assert _words(response) == ANSWER
    assert _calls(response) == [("suggest_follow_ups", {"suggestions": ["One", "Two"]})]


def test_a_reaction_beside_the_answer_keeps_both():
    response = _after(
        _response(types.Part(text=f"{ANSWER}\n{LINE}"), _call("react_to_message", emoji="👍"))
    )
    assert _calls(response) == [
        ("react_to_message", {"emoji": "👍"}),
        ("suggest_follow_ups", {"suggestions": CHOICES}),
    ]


def test_an_answer_without_a_line_is_untouched():
    response = _after(_response(types.Part(text=ANSWER)))
    assert _words(response) == ANSWER
    assert _calls(response) == []


@pytest.mark.parametrize("asked", ["gmail", "Gmail | calendar", "calendar|gmail| gmail"])
def test_a_missing_account_gets_its_connect_card(asked):
    text = f"Connecting Gmail lets me find who is waiting on you.\n[[connect: {asked}]]"
    response = _after(_response(types.Part(text=text)), missing=("gmail",))
    assert _words(response) == "Connecting Gmail lets me find who is waiting on you."
    assert _calls(response) == [("manage_connector", {"provider": "gmail"})]


@pytest.mark.parametrize(
    ("asked", "missing"),
    [("gmail", ()), ("gmail", ("calendar",)), ("stripe", ("gmail",)), ("", ("gmail",))],
)
def test_no_card_for_an_account_this_turn_did_not_find_missing(asked, missing):
    response = _after(
        _response(types.Part(text=f"{ANSWER}\n[[connect: {asked}]]")), missing=missing
    )
    assert _words(response) == ANSWER
    assert _calls(response) == []


def test_a_connect_card_stands_alone():
    response = _after(
        _response(types.Part(text=f"{ANSWER}\n[[connect: gmail | drive]]\n{LINE}")),
        missing=("gmail", "drive"),
    )
    assert _words(response) == ANSWER
    assert [name for name, _ in _calls(response)] == ["manage_connector", "manage_connector"]


def test_the_models_own_connect_card_is_not_repeated():
    own = _call("manage_connector", provider="gmail")
    response = _after(
        _response(types.Part(text=f"{ANSWER}\n[[connect: gmail]]"), own), missing=("gmail",)
    )
    assert _calls(response) == [("manage_connector", {"provider": "gmail"})]


def test_redundant_trailing_prose_next_steps_stripped_when_chips_emitted():
    prose = (
        f"{ANSWER}\n\n"
        "### Next Steps\n"
        "- [ ] Draft the reply to Asha\n"
        "- [ ] Show me tomorrow\n\n"
        f"{LINE}"
    )
    response = _after(_response(types.Part(text=prose)))
    assert _words(response) == ANSWER
    assert "### Next Steps" not in _words(response)
    assert "- [ ]" not in _words(response)
    assert _calls(response) == [("suggest_follow_ups", {"suggestions": CHOICES})]


def test_follow_up_chips_suppressed_when_blocking_approval_card_owns_turn():
    state = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        "hussh:pending_directive:calendar": {
            "kind": "action",
            "delegateAgentId": "agent_calendar",
            "payload": {
                "type": "calendar.execute_proposal",
                "proposalId": "gcal_1",
                "needsConfirmation": True,
            },
        },
    }
    ctx = SimpleNamespace(state=state, invocation_id="inv-card")
    response = _response(
        types.Part(text=f"I prepared the move to 4 PM. Tap Confirm.\n{LINE}"),
        _call("suggest_follow_ups", suggestions=CHOICES),
    )
    assert closing_line_after_model(ctx, response) is None
    assert _calls(response) == []
    assert "Tap Confirm." in _words(response)


def test_unbacked_button_reference_is_stripped_when_card_not_emitted():
    response = _after(
        _response(types.Part(text="I found Neelesh in a past meeting. Tap Review address."))
    )
    assert _words(response) == "I found Neelesh in a past meeting."
    assert "Review address" not in _words(response)


def _private_connection_context():
    from google.adk.events import Event

    state = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        "hussh:user_id": "owner",
        "hussh:conversation_id": "one",
    }
    result = types.Part.from_function_response(
        name="list_my_connections",
        response={"status": "ok", "people": [{"name": "Ankit", "status": "address_from_history"}]},
    )
    prior = Event(author="one", invocation_id="request", content=types.Content(parts=[result]))
    return SimpleNamespace(
        state=state, invocation_id="request", session=SimpleNamespace(events=[prior])
    )


def test_a_private_connection_answer_cannot_stream_an_unsupported_control():
    """Claims about actions cannot outlive the receipt that allowed them."""
    ctx = _private_connection_context()
    for chunk in ("Tap Re", "view address", " to reveal it."):
        response = _response(types.Part(text=chunk), partial=True)
        closing_line_after_model(ctx, response)
        assert not _words(response)
    response = _response(types.Part(text="Tap Review address to reveal it."))
    closing_line_after_model(ctx, response)
    assert "Ankit" in _words(response) and "Review address" not in _words(response)
    ctx.invocation_id = "other"
    different = _response(types.Part(text="A new topic."))
    closing_line_after_model(ctx, different)
    assert _words(different) == "A new topic."


@pytest.mark.parametrize("live", [True, False])
def test_projected_answer_only_suppresses_choices_beside_a_live_review(live):
    """A live private review owns the choice even on a server-projected answer."""
    from hushh_mcp.one_adk import address_review, people_reply

    ctx = _private_connection_context()
    slots = {
        "choices": [{"id": "a" * 32, "hint": "Private mailbox"}],
        "expires": int(address_review.now()) + (90 if live else -90),
    }
    ctx.state[address_review.DIRECTIVE] = {
        "kind": "action",
        "payload": {"actionId": address_review.ACTION, "needsConfirmation": True, "slots": slots},
    }
    response = _response(
        types.Part(text=f"Tap Review address.\n{LINE}"),
        _call("suggest_follow_ups", suggestions=CHOICES),
    )
    closing_line_after_model(ctx, response)
    assert "Ankit" in _words(response) and "Tap Review address" not in _words(response)
    assert people_reply.was_projected(response, _words(response))
    assert _calls(response) == ([] if live else [("suggest_follow_ups", {"suggestions": CHOICES})])


@pytest.mark.parametrize(
    ("missing", "expected"),
    [
        (["gmail"], ("manage_connector", {"provider": "gmail"})),
        ([], ("suggest_follow_ups", {"suggestions": CHOICES})),
    ],
)
def test_projected_answer_keeps_the_verified_closing_prompt(missing, expected):
    """Only a verified missing account can replace the requested follow-ups."""
    from google.adk.utils.content_utils import SKIP_THOUGHT_SIGNATURE_VALIDATOR

    from hushh_mcp.one_adk import people_reply

    ctx = _private_connection_context()
    ctx.state[STATE_MISSING_WORKSPACE_PROVIDERS] = missing
    response = _response(
        types.Part(text=f"Tap Review address.\n[[connect: gmail|calendar]]\n{LINE}")
    )
    closing_line_after_model(ctx, response)
    assert "Ankit" in _words(response) and "[[" not in _words(response)
    assert people_reply.was_projected(response, _words(response))
    assert _calls(response) == [expected]
    assert response.content.parts[-1].thought_signature == SKIP_THOUGHT_SIGNATURE_VALIDATOR


@pytest.mark.parametrize(
    ("payload", "allowed"),
    [
        ({"draft": {"allow_send": False}, "allow_send": True}, {"save_draft"}),
        ({"draft_only": True, "draft": {"allow_send": True}}, {"save_draft"}),
        ({"pending_confirmation": True}, set()),
        ({"draft": {"depends_on": "pending"}}, set()),
        ({"allow_send": True}, {"save_draft", "send"}),
    ],
)
def test_draft_guidance_cannot_expand_a_pending_or_restricted_action(payload, allowed):
    """Keep the same access limit across ADK output and a restored directive."""
    from google.adk.events import Event

    from hushh_mcp.one_adk import reply_card_reconciler as cards

    part = types.Part.from_function_response(
        name="open_gmail_email_draft", response={"status": "draft_opened", **payload}
    )
    event = Event(author="one", invocation_id="request", content=types.Content(parts=[part]))
    state = {
        "hussh:pending_directive:gmail_email_draft": {
            "payload": {"kind": "gmail_email_draft", **payload}
        }
    }
    assert cards.collect_event_emitted_actions(event) == allowed
    assert cards.collect_waiting_state_actions(state) == allowed
    assert cards.has_blocking_review_card_in_event(event, []) is bool(allowed)
