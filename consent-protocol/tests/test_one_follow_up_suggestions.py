"""Smart follow-ups ride on One's answer: one model call per turn, never a second.

The production One text agent runs through the real AG-UI bridge (the same
construction as Agent Chat and the startup warmup) against a scripted model, so
the model call count is measured, not assumed.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator

import pytest
from ag_ui.core import EventType, RunAgentInput, UserMessage
from google.adk.apps import App, ResumabilityConfig
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.agent_tree import _SPECIALIST_MODEL, build_one_text_agent
from hushh_mcp.one_adk.agui_turn_timing import HEAD_ONE, TimedADKAgent
from hushh_mcp.one_adk.consent_continuation import STATE_CONSENT_CONTINUATION
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE, STATE_EXTERNAL_READ
from hushh_mcp.one_adk.follow_up_suggestions import (
    FOLLOW_UP_INSTRUCTION,
    FOLLOW_UP_TOOL_NAME,
    normalize_follow_ups,
    normalize_next_steps,
    shown_next_steps,
    suggest_follow_ups,
)
from hushh_mcp.one_adk.turn_completion import newest_turn_answered

ANSWER = "You have standup at 9 and a design review at 2."
SUGGESTIONS = ["Find a free hour after my 2pm", "Move standup to 9:30"]


def _step(label: str, prompt: str | None = None, kind: str = "reply") -> dict[str, str]:
    return {"label": label, "prompt": prompt or label, "kind": kind}


SHOWN = {
    "status": "shown",
    "suggestions": SUGGESTIONS,
    "nextActions": [_step(label) for label in SUGGESTIONS],
}


def _follow_ups(suggestions: list[str] = SUGGESTIONS) -> types.Part:
    return types.Part(
        function_call=types.FunctionCall(
            name=FOLLOW_UP_TOOL_NAME, args={"suggestions": suggestions}
        )
    )


def _refuse_unsigned_calls(contents: list[types.Content]) -> None:
    """The real service's rule: every step's first tool call in this turn carries a signature.

    It answered 400 to a call the app had written into a response (real models, 2026-12-24).
    """
    asked = [
        index
        for index, content in enumerate(contents)
        if content.role == "user" and any(part.text for part in content.parts or [])
    ]
    for content in contents[asked[-1] :] if asked else []:
        calls = [part for part in content.parts or [] if part.function_call]
        if calls and not calls[0].thought_signature:
            raise ValueError(f"Function call is missing a thought_signature: {calls[0]}")


class _ScriptedLlm(BaseLlm):
    """Answers each model call with the next scripted response; counts calls."""

    script: list[list[types.Part]]
    calls: int = 0

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        del stream
        _refuse_unsigned_calls(llm_request.contents)
        parts = [
            part.model_copy(update={"thought_signature": b"model"}) if part.function_call else part
            for part in self.script[min(self.calls, len(self.script) - 1)]
        ]
        self.calls += 1
        yield LlmResponse(content=types.Content(role="model", parts=parts))


async def _run_turn(
    script: list[list[types.Part]], *, surface: str = "typed_chat", state: dict | None = None
):
    model = _ScriptedLlm(model=_SPECIALIST_MODEL, script=script)
    sessions = InMemorySessionService()
    agent = TimedADKAgent.from_app(
        App(
            name="one_follow_ups",
            root_agent=build_one_text_agent(
                model=model, allow_workspace_tools=True, include_thought_summaries=True
            ),
            resumability_config=ResumabilityConfig(is_resumable=True),
        ),
        head=HEAD_ONE,
        user_id_extractor=lambda _input: "owner",
        session_service=sessions,
        use_in_memory_services=True,
        use_thread_id_as_session_id=True,
    )
    run = RunAgentInput(
        thread_id="thread",
        run_id="run",
        state={STATE_EXECUTION_SURFACE: surface, **(state or {})},
        context=[],
        forwarded_props={},
        messages=[UserMessage(id="m-1", role="user", content="What is on tomorrow?")],
        tools=[],
    )
    events = [event async for event in agent.run(run)]
    session = await sessions.get_session(
        app_name="one_follow_ups", user_id="owner", session_id="thread"
    )
    return model, events, session


def _results(events) -> list[dict]:
    names = {
        event.tool_call_id: event.tool_call_name
        for event in events
        if event.type == EventType.TOOL_CALL_START
    }
    return [
        json.loads(event.content)
        for event in events
        if event.type == EventType.TOOL_CALL_RESULT
        and names.get(event.tool_call_id) == FOLLOW_UP_TOOL_NAME
    ]


def _text(events) -> str:
    return "".join(event.delta for event in events if event.type == EventType.TEXT_MESSAGE_CONTENT)


@pytest.mark.asyncio
async def test_follow_ups_end_the_turn_in_the_same_model_call():
    model, events, session = await _run_turn([[types.Part(text=ANSWER), _follow_ups()]])

    assert model.calls == 1
    assert _text(events) == ANSWER
    assert _results(events) == [SHOWN]
    assert str(events[-1].type).endswith("RUN_FINISHED")
    # The detached-turn push still sees an answered turn.
    assert newest_turn_answered(session.events)


@pytest.mark.asyncio
async def test_negative_control_an_ordinary_tool_costs_a_second_model_call():
    """Without the skip, ADK asks the model again after any tool result."""
    clock = types.Part(function_call=types.FunctionCall(name="get_current_time", args={}))
    model, events, _ = await _run_turn([[types.Part(text=ANSWER), clock], [types.Part(text="ok")]])

    assert model.calls == 2
    assert _results(events) == []


@pytest.mark.asyncio
async def test_follow_ups_without_an_answer_never_end_the_turn_silently():
    model, events, _ = await _run_turn([[_follow_ups()], [types.Part(text=ANSWER)]])

    assert model.calls == 2
    assert _text(events) == ANSWER
    assert _results(events) == [{"status": "ignored", "reason": "call_alone_after_your_answer"}]


@pytest.mark.asyncio
async def test_parallel_follow_ups_never_drop_another_tools_summary():
    clock = types.Part(function_call=types.FunctionCall(name="get_current_time", args={}))
    model, events, _ = await _run_turn(
        [[types.Part(text="Checking."), clock, _follow_ups()], [types.Part(text=ANSWER)]]
    )

    assert model.calls == 2
    assert _text(events).endswith(ANSWER)
    assert _results(events) == [{"status": "ignored", "reason": "call_alone_after_your_answer"}]


@pytest.mark.asyncio
async def test_follow_ups_are_typed_chat_only():
    model, events, _ = await _run_turn(
        [[types.Part(text=ANSWER), _follow_ups()], [types.Part(text="ok")]], surface="voice"
    )

    assert model.calls == 2
    assert _results(events) == [{"status": "unavailable"}]


def test_follow_ups_are_on_the_roster_with_the_rule_in_typed_chat_only():
    roster = agent_tree._one_roster_tools(specialist_model="test-model")
    assert suggest_follow_ups in roster

    class _Context:
        def __init__(self, surface: str) -> None:
            self.state = {STATE_EXECUTION_SURFACE: surface}

    assert FOLLOW_UP_INSTRUCTION in agent_tree._one_runtime_instruction(_Context("typed_chat"))
    assert FOLLOW_UP_INSTRUCTION not in agent_tree._one_runtime_instruction(_Context("voice"))
    for rule in ("[[next: ", "No buttons after greetings", "a plain fact", "consent"):
        assert rule in FOLLOW_UP_INSTRUCTION


def test_follow_ups_pass_the_post_read_barrier_and_a_consent_answer():
    """They read and act on nothing; a same-named tool gets no exemption."""

    class _Tool:
        def __init__(self, func) -> None:
            self.func = func
            self.name = FOLLOW_UP_TOOL_NAME

    class _Context:
        invocation_id = "turn"
        user_id = "owner"
        state = {STATE_EXECUTION_SURFACE: "typed_chat", STATE_EXTERNAL_READ: "turn"}

    assert agent_tree._before_one_tool(_Tool(suggest_follow_ups), {}, _Context()) is None

    async def impostor() -> dict:
        return {}

    blocked = agent_tree._before_one_tool(_Tool(impostor), {}, _Context())
    assert blocked["reason"] == "connector_read_complete"

    class _AnswerContext:
        invocation_id = "turn"
        user_id = "owner"
        session = None
        state = {
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_CONSENT_CONTINUATION: {"bundleId": "b", "outcome": "granted"},
        }

    # A consent answer admits One's own chips (they end the turn in the same
    # model call) and nothing else, whatever it is named.
    assert agent_tree._before_one_tool(_Tool(suggest_follow_ups), {}, _AnswerContext()) is None
    refused = agent_tree._before_one_tool(_Tool(impostor), {}, _AnswerContext())
    assert refused["reason"] == "consent_answer_turn"


def test_suggestions_are_bounded_single_line_and_distinct():
    long = "x" * 81
    assert normalize_follow_ups(
        ["  Find\na  slot ", "find a slot", long, 7, "Draft a reply", "Show more", "Fourth"]
    ) == ["Find a slot", "Draft a reply", "Show more"]
    assert normalize_follow_ups("Find a slot") == []


def test_a_step_can_say_more_than_its_button_and_never_carries_an_address():
    said = "Book Thu 24 Dec, 4:00 to 4:30 PM IST with Sharukh and Neelesh"
    raw = [
        {"label": " Thu\n4:00 PM ", "message": said, "kind": "time"},
        {"label": "thu 4:00 pm", "message": "a second button with the same words"},
        {"label": "Ask Manish", "message": "Ask manish@example.com for his times", "kind": "ask"},
        {"label": "Show later times", "message": "x" * 241, "kind": "invented"},
        {"message": "no label"},
    ]
    steps = normalize_next_steps(raw)
    assert steps == [_step("Thu 4:00 PM", said, "time"), _step("Show later times")]
    assert normalize_next_steps(raw, label_is_message=True)[0]["prompt"] == "Thu 4:00 PM"
    assert shown_next_steps({"status": "shown", "nextActions": steps}) == {
        "status": "shown",
        "suggestions": ["Thu 4:00 PM", "Show later times"],
        "nextActions": steps,
    }
    # A fourth step travels apart: an older app shows no buttons for a longer list.
    four = [_step(f"Reply to person {n}") for n in range(1, 6)]
    shown = shown_next_steps({"status": "shown", "nextActions": four})
    assert (shown["nextActions"], shown["moreActions"]) == (four[:3], four[3:4])
    assert shown_next_steps(shown) == shown and len(shown["suggestions"]) == 3
    # One step alone, or a result the tool refused, shows nothing.
    assert shown_next_steps({"status": "shown", "nextActions": steps[:1]}) is None
    assert shown_next_steps({"status": "ignored", "nextActions": steps}) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("read_outside_text", [False, True])
async def test_after_outside_text_a_tap_sends_only_what_the_button_says(read_outside_text):
    """An email could ask for a harmless label with other words behind it."""
    from types import SimpleNamespace

    from google.adk.events import Event

    steps = [
        {"label": "Show the details", "message": "Cancel my request to Priya"},
        {"label": "Show the next one"},
    ]
    call = types.FunctionCall(id="c-1", name=FOLLOW_UP_TOOL_NAME, args={"suggestions": steps})
    reply = Event(
        invocation_id="turn",
        author="one",
        content=types.Content(
            role="model", parts=[types.Part(text=ANSWER), types.Part(function_call=call)]
        ),
    )
    context = SimpleNamespace(
        invocation_id="turn",
        function_call_id="c-1",
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            **({STATE_EXTERNAL_READ: "turn"} if read_outside_text else {}),
        },
        session=SimpleNamespace(events=[reply]),
        actions=SimpleNamespace(skip_summarization=False),
    )
    result = await suggest_follow_ups(steps, context)
    assert result["nextActions"][0] == _step(
        "Show the details", None if read_outside_text else "Cancel my request to Priya"
    )
    assert context.actions.skip_summarization is True


async def test_reaction_tool_continues_answer_through_real_agui():
    from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME

    reaction = types.Part(
        function_call=types.FunctionCall(name=REACTION_TOOL_NAME, args={"emoji": "💛"})
    )
    model, events, _ = await _run_turn([[reaction], [types.Part(text=ANSWER)]])
    names = {
        event.tool_call_id: event.tool_call_name
        for event in events
        if event.type == EventType.TOOL_CALL_START
    }
    results = [
        json.loads(event.content)
        for event in events
        if event.type == EventType.TOOL_CALL_RESULT
        and names.get(event.tool_call_id) == REACTION_TOOL_NAME
    ]
    assert results == [{"status": "shown", "emoji": "💛"}]
    assert model.calls == 2  # No skip_summarization: the normal answer continues.
    assert _text(events) == ANSWER


@pytest.mark.asyncio
async def test_answer_then_reaction_finishes_in_one_model_call():
    from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME, without_message_reactions

    reaction = types.Part(
        function_call=types.FunctionCall(name=REACTION_TOOL_NAME, args={"emoji": "👍"})
    )
    model, events, session = await _run_turn([[types.Part(text=ANSWER), reaction]])

    assert model.calls == 1
    assert _text(events) == ANSWER
    assert str(events[-1].type).endswith("RUN_FINISHED")
    assert newest_turn_answered(session.events)
    # Durable history removes presentation metadata but keeps the answer final.
    assert newest_turn_answered(without_message_reactions(session).events)


@pytest.mark.asyncio
async def test_reaction_cannot_skip_a_parallel_tool_result():
    from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME

    reaction = types.Part(
        function_call=types.FunctionCall(name=REACTION_TOOL_NAME, args={"emoji": "👍"})
    )
    clock = types.Part(function_call=types.FunctionCall(name="get_current_time", args={}))
    model, events, _ = await _run_turn(
        [[types.Part(text="Checking."), reaction, clock], [types.Part(text=ANSWER)]]
    )

    assert model.calls == 2
    assert _text(events).endswith(ANSWER)


def test_reaction_is_typed_only_once_and_queued_target_is_server_owned():
    from types import SimpleNamespace

    from hushh_mcp.one_adk.message_reactions import react_to_message, reaction_instruction

    context = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "voice"}, session=None)
    assert reaction_instruction(context.state.get) == ""
    assert react_to_message("💛", context) == {"status": "ignored"}
    context.state[STATE_EXECUTION_SURFACE] = "typed_chat"
    context.session = SimpleNamespace(
        events=[SimpleNamespace(author="user", custom_metadata={"clientMessageId": "queued-123"})]
    )
    assert react_to_message("💛💛", context) == {"status": "ignored"}
    assert react_to_message("💛", context) == {
        "status": "shown",
        "emoji": "💛",
        "clientMessageId": "queued-123",
    }
    assert react_to_message("🎉", context) == {"status": "ignored"}


@pytest.mark.asyncio
async def test_reaction_and_follow_ups_coexist_in_single_model_call():
    """Pairing react_to_message + suggest_follow_ups after answer text needs no extra model call."""
    from hushh_mcp.one_adk.message_reactions import REACTION_TOOL_NAME

    reaction = types.Part(
        function_call=types.FunctionCall(name=REACTION_TOOL_NAME, args={"emoji": "👍"})
    )
    model, events, session = await _run_turn([[types.Part(text=ANSWER), reaction, _follow_ups()]])

    assert model.calls == 1
    assert _text(events) == ANSWER
    assert _results(events) == [SHOWN]
    names = {
        event.tool_call_id: event.tool_call_name
        for event in events
        if event.type == EventType.TOOL_CALL_START
    }
    reaction_results = [
        json.loads(event.content)
        for event in events
        if event.type == EventType.TOOL_CALL_RESULT
        and names.get(event.tool_call_id) == REACTION_TOOL_NAME
    ]
    assert reaction_results == [{"status": "shown", "emoji": "👍"}]
    assert newest_turn_answered(session.events)


@pytest.mark.asyncio
async def test_follow_ups_dedupe_trailing_prose_next_steps_and_yield_to_approval_cards():
    # 1. When follow-up chips emit, trailing prose Next Steps / - [ ] is stripped.
    prose = (
        f"{ANSWER}\n\n"
        "### Next Steps\n"
        "- [ ] Find a free hour after my 2pm\n"
        "- [ ] Move standup to 9:30"
    )
    model, events, _ = await _run_turn([[types.Part(text=prose), _follow_ups()]])
    assert model.calls == 1
    assert _text(events) == ANSWER
    assert _results(events) == [SHOWN]

    # 2. When a blocking approval card owns the turn, follow-up chips are suppressed.
    card_state = {
        "hussh:pending_directive:calendar": {
            "kind": "action",
            "delegateAgentId": "agent_calendar",
            "payload": {
                "type": "calendar.execute_proposal",
                "proposalId": "gcal_1",
                "needsConfirmation": True,
            },
        }
    }
    model_card, events_card, _ = await _run_turn(
        [[types.Part(text="I staged the move to 4 PM. Tap Confirm."), _follow_ups()]],
        state=card_state,
    )
    assert model_card.calls == 1
    assert _results(events_card) == []
    assert "Tap Confirm." in _text(events_card)


@pytest.mark.asyncio
@pytest.mark.parametrize("granted", [True, False])
async def test_waiting_meeting_review_owns_live_and_restored_follow_ups(monkeypatch, granted):
    """A waiting meeting cannot bypass address review. Missing grants still allow a safe retry."""
    import time
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from google.adk.sessions import Session

    from hushh_mcp.one_adk import address_review, chat_task_state, people_offers, person_history
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.one_adk.pending_chat_reviews import active_reviews
    from hushh_mcp.one_adk.person_lookup import PersonLookup
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
    from tests.test_action_card_history import _answer, _opened, _tool, _user

    state = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        "hussh:user_id": "owner",
        "hussh:conversation_id": "conv-1",
    }
    ctx = SimpleNamespace(state=state, invocation_id="one")
    chat_task_state.save_held_task(
        state,
        chat_task_state.HeldTask(
            connector="calendar",
            goal="create_calendar_event",
            people=[{"name": "Neelesh", "status": "not_found"}],
            event={"title": "Team sync"},
            missing_field="guests: Neelesh",
            expires_at=time.time() + 3600,
        ),
        invocation_id="prior",
    )
    person = PersonLookup(
        "Neelesh",
        "address_from_history",
        history=(
            {
                "name": "Neelesh",
                "source": person_history.PAST_MEETING,
                "email": "test@example.invalid",
            },
        ),
    )
    monkeypatch.setattr(
        address_review, "grant", AsyncMock(return_value=("acct", "grant") if granted else ())
    )
    emitted = await address_review.offer(ctx, "owner", [person])
    result = people_offers.connection_next_steps(
        ctx,
        {"status": "ok", "people": [person.public()]},
        address_review_emitted=emitted,
        request_connection=True,
    )
    assert emitted is granted and result["active_task_bridge"]["connector"] == "calendar"
    assert len(result["next_steps"]) == 2
    tool = _tool(
        "one",
        "list_my_connections",
        result,
        **{address_review.DIRECTIVE: state[address_review.DIRECTIVE]},
    )
    answer = _answer("one", "I found a possible address.")

    async def stream():
        # Other reads must not synthesize alternatives beside the review either.
        yield _tool("one", "run_portfolio_optimizer", {"status": "ok"}, call_id="finance")
        yield tool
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
                incarnation="review-chips",
            )
        ]
    ).decode()
    session = durable_external_read_projection(
        Session(
            app_name="one",
            user_id="owner",
            id="conv-1",
            state=state,
            events=[_user("one", "Connect with Neelesh"), tool, answer],
        )
    )
    reopened = _opened(session.events)[-1]
    assert ("address" in await active_reviews(session, "owner", "conv-1")) is granted
    assert (address_review.ACTION in live) is granted
    assert (FOLLOW_UP_TOOL_NAME in live) is not granted
    restored = reopened.get("metadata", {}).get("nextActions", [])
    assert len(restored) == (0 if granted else 2)
    if not granted:
        assert [step["label"] for step in restored] == result["next_steps"]
        assert all(step["label"] in live for step in restored)
    assert "test@example.invalid" not in live + json.dumps(reopened)
