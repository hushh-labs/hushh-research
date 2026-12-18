"""Hussh Shared short-term memory: one background LLM summary, last ten messages verbatim."""

import asyncio
import math
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.adk.models.llm_request import LlmRequest
from google.adk.sessions import Session
from google.genai import types
from pydantic import ValidationError

from hushh_mcp.one_adk import chat_memory as stm
from hushh_mcp.one_adk import rolling_horizon
from hushh_mcp.services.chat_memory_manager import RewriteMemoryRequest


def _event(turn, author, text=None, part=None, suffix=""):
    role = "user" if author == "user" else "model"
    return Event(
        id=f"{turn}-{author}{suffix}",
        author=author,
        invocation_id=f"turn-{turn}",
        content=types.Content(role=role, parts=[part or types.Part(text=text)]),
    )


def _exchange(turn, text=""):
    return [
        _event(turn, "user", f"question {turn} {text}"),
        _event(turn, "one", f"answer {turn} {text}"),
    ]


def _tool_events(turn, size):
    call = types.Part(function_call=types.FunctionCall(id=f"c{turn}", name="read", args={}))
    reply = types.Part(
        function_response=types.FunctionResponse(
            id=f"c{turn}", name="read", response={"rows": "x" * size}
        )
    )
    return [
        _event(turn, "one", part=call, suffix="-call"),
        _event(turn, "one", part=reply, suffix="-result"),
    ]


def _session(events, shared=True, **state):
    state = {**state, **({stm.SHARED_CHAT_KEY: True} if shared else {})}
    return Session(id="chat", app_name="one", user_id="owner", events=events, state=state)


def _history(turns, text=""):
    """``turns`` finished exchanges and the person's new message."""
    events = [event for turn in range(turns) for event in _exchange(turn, text)]
    return [*events, _event(turns, "user", "newest question")]


def _context(session, service=None, invocation="now"):
    invocation_context = SimpleNamespace(
        session=session, session_service=service, agent=SimpleNamespace(model=object())
    )
    return SimpleNamespace(
        session=session,
        state=session.state,
        invocation_id=invocation,
        get_invocation_context=lambda: invocation_context,
    )


def _request(session):
    return LlmRequest(
        model="gemini-4-hydrogen",
        contents=[event.content.model_copy(deep=True) for event in session.events],
    )


def _texts(request):
    return [part.text for content in request.contents for part in content.parts if part.text]


def test_summary_is_due_at_forty_messages_and_keeps_ten_word_for_word():
    assert stm.shared_summary_boundary(_session(_history(19))) is None  # 39 messages
    session = _session(_history(20)[:-1])  # 40 messages
    boundary = stm.shared_summary_boundary(session)
    assert len(session.events) - boundary == 10
    snapshot = stm.summary_snapshot(session, boundary=boundary)
    assert len(snapshot["messages"]) == 30
    assert snapshot["messages"][-1]["content"].startswith("answer 14")


def test_summary_is_due_at_24k_tokens_of_chat_text():
    # 7 exchanges; each message is ~1,750 tokens, so 14 messages pass 24k.
    long = "word " * 1_400
    session = _session(_history(7, long)[:-1])
    boundary = stm.shared_summary_boundary(session)
    assert boundary == 4
    short = _session(_history(7, "word " * 1_000)[:-1])
    assert stm.shared_summary_boundary(short) is None


def test_tools_thoughts_and_memory_never_count():
    events = []
    for turn in range(12):
        user, answer = _exchange(turn)
        thought = types.Part(text="y" * 50_000, thought=True)
        events += [
            user,
            _event(turn, "one", "Let me look.", suffix="-note"),
            *_tool_events(turn, 200_000),
            _event(turn, "one", part=thought, suffix="-thought"),
            answer,
        ]
    session = _session(events)
    assert len(stm._chat_messages(session.events)) == 24
    assert stm.shared_summary_boundary(session) is None


def test_one_huge_recent_message_does_not_restart_a_summary_every_turn():
    events = _history(5)
    events[-1] = _event(5, "user", "z" * 400_000)
    assert stm.shared_summary_boundary(_session(events)) is None


def test_old_digest_is_off_for_hussh_shared_only(monkeypatch):
    monkeypatch.setattr(stm, "_schedule", lambda *_: True)
    state = {rolling_horizon.ROLLING_THREAD_DIGEST_STATE_KEY: "old digest text"}
    shared = _session(_history(30), **state)
    request = _request(shared)
    rolling_horizon.compact_horizon_before_model(_context(shared), request)
    assert len(request.contents) == 61
    assert "old digest text" not in str(_texts(request))

    pod = _session(_history(30), shared=False, **state)
    request = _request(pod)
    rolling_horizon.compact_horizon_before_model(_context(pod), request)
    assert len(request.contents) < 61
    assert "old digest text" in str(_texts(request))


def test_old_tool_output_is_still_trimmed_for_hussh_shared():
    events = []
    for turn in range(14):
        user, answer = _exchange(turn)
        events += [user, *_tool_events(turn, 9_000), answer]
    session = _session(events)
    request = _request(session)
    rolling_horizon.compact_horizon_before_model(_context(session), request)
    responses = [
        part.function_response.response
        for content in request.contents
        for part in content.parts
        if part.function_response
    ]
    assert responses[0]["compacted_historical_tool_output"] is True
    assert "compacted_historical_tool_output" not in responses[-1]


def test_private_pod_and_on_device_policy_is_unchanged(monkeypatch):
    scheduled = []
    monkeypatch.setattr(stm, "_schedule", lambda _c, snapshot: scheduled.append(snapshot) or True)
    pod = _session(_history(40), shared=False)
    stm.chat_memory_before_model(_context(pod), _request(pod))
    assert scheduled == []  # Far below 75% of the model window, so nothing is due.
    # The classic snapshot still keeps four user turns.
    snapshot = stm.summary_snapshot(pod)
    assert snapshot["messages"][-1]["content"].startswith("answer 36")


def test_usage_heavy_turn_never_triggers_a_shared_summary(monkeypatch):
    scheduled = []
    monkeypatch.setattr(stm, "_schedule", lambda *_: scheduled.append(1) or True)
    session = _session(_history(3))
    context = _context(session)
    stm.chat_memory_before_model(context, _request(session))
    stm.chat_memory_after_model(
        context,
        SimpleNamespace(
            partial=False, usage_metadata=SimpleNamespace(prompt_token_count=1_000_000)
        ),
    )
    assert scheduled == []


def test_first_summary_of_a_very_long_chat_stays_within_one_call():
    messages = [{"role": "user", "content": "a" * 150_000} for _ in range(5)]
    assert len(stm._newest_within(messages, stm._SHARED_SUMMARY_INPUT_CHARS)) == 2
    assert len(stm._newest_within(messages[:1], 10)) == 1


@pytest.mark.asyncio
async def test_summary_runs_in_background_once_per_turn_then_replaces_old_messages(monkeypatch):
    session = _session(_history(20))
    committed = {}

    async def commit(*, checkpoint, expected_checkpoint, **_identity):
        committed.update(checkpoint=checkpoint, expected=expected_checkpoint)
        return True

    service = SimpleNamespace(commit_chat_summary=AsyncMock(side_effect=commit))
    release = asyncio.Event()
    calls = []

    async def generate(*, snapshot, **_kwargs):
        calls.append(snapshot)
        await release.wait()
        return stm.SummaryResult(summary="Planning a trip to Goa.", cutoff=snapshot["cutoff"])

    monkeypatch.setattr(stm, "generate_summary", generate)
    context = _context(session, service)
    request = _request(session)
    stm.chat_memory_before_model(context, request)
    # The reply goes ahead at once with the full recent chat.
    assert calls == [] and len(request.contents) == 41
    assert session.state[stm.USAGE_KEY]["summaryPending"] is True
    release.set()
    await asyncio.gather(*stm._PENDING.values())
    await asyncio.sleep(0)
    # A later model step in the same turn must not buy a second summary.
    stm.chat_memory_before_model(context, _request(session))
    assert not stm._PENDING and len(calls) == 1
    assert committed["expected"] is None

    # Next turn: the summary stands in for everything before the last ten messages.
    session.state[stm.CHECKPOINT_KEY] = committed["checkpoint"]
    session.events.extend([_event(20, "one", "answer 20"), _event(21, "user", "and now?")])
    request = _request(session)
    stm.chat_memory_before_model(_context(session, service, "next"), request)
    texts = _texts(request)
    assert texts[0].endswith("Planning a trip to Goa.")
    kept = [event.content.parts[0].text for event in session.events[-(len(texts) - 1) :]]
    assert texts[1:] == kept and len(kept) >= 10
    assert len(calls) == 1

    # The following summary folds only new messages into the previous one.
    session.events.extend(event for turn in range(22, 37) for event in _exchange(turn))
    boundary = stm.shared_summary_boundary(session)
    snapshot = stm.summary_snapshot(session, boundary=boundary)
    assert snapshot["previousSummary"] == "Planning a trip to Goa."
    assert not any(row["content"].startswith("question 1 ") for row in snapshot["messages"])


def test_long_term_memory_request_has_no_place_for_the_summary():
    fields = set(RewriteMemoryRequest.model_fields)
    assert not {name for name in fields if "summary" in name.lower()}
    with pytest.raises(ValidationError, match="extra"):
        RewriteMemoryRequest.model_validate({"conversation_summary": "Planning a trip to Goa."})


def test_hub_route_marks_shared_chat_and_drops_the_digest_hook(monkeypatch):
    import inspect

    from api.routes.one import agent_chat, pod_agent_chat

    assert "SHARED_CHAT_KEY: True" in inspect.getsource(agent_chat._extract_state)
    assert "post_turn_hook" not in inspect.getsource(agent_chat)
    assert stm.SHARED_CHAT_KEY not in inspect.getsource(pod_agent_chat)
    assert "SHARED_CHAT_KEY" not in inspect.getsource(pod_agent_chat)
    assert math.isclose(stm.SHARED_SUMMARY_TOKENS, 24_000)
