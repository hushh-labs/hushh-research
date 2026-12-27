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

    from api.routes.one import agent_chat

    assert "SHARED_CHAT_KEY: True" in inspect.getsource(agent_chat._extract_state)
    assert "post_turn_hook" not in inspect.getsource(agent_chat)
    assert math.isclose(stm.SHARED_SUMMARY_TOKENS, 24_000)


class _Row:
    def __init__(self, data):
        self.data = data


class _SmallStore:
    """One encrypted chat row with a small size limit, as the sandbox's store has."""

    max_sealed_bytes = 256 * 1024

    def __init__(self):
        self.row = None

    async def create(self, *, session, ciphertext, iv, tag, algorithm, **_):
        return self._put(session, 1, ciphertext, iv, tag, algorithm)

    async def get(self, **_):
        return _Row([dict(self.row)] if self.row else [])

    async def replace(self, *, session, revision, ciphertext, iv, tag, algorithm, **_):
        if self.row["revision"] != revision:
            return _Row([])
        return self._put(session, revision + 1, ciphertext, iv, tag, algorithm)

    def _put(self, session, revision, ciphertext, iv, tag, algorithm):
        self.row = {
            "session_id": session,
            "revision": revision,
            "payload_ciphertext": ciphertext,
            "payload_iv": iv,
            "payload_tag": tag,
            "payload_algorithm": algorithm,
        }
        return _Row([{"revision": revision}])


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_chars", [200, 4_000])
async def test_summary_survives_when_a_long_chat_outgrows_its_storage(tool_chars):
    from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
    from hushh_mcp.services.chat_key import (
        RequestChatKey,
        bind_request_chat_key,
        bind_request_chat_key_owner,
    )

    identity = {"app_name": "one", "user_id": "owner", "session_id": "chat"}
    with bind_request_chat_key(RequestChatKey(b"k" * 32)):
        bind_request_chat_key_owner("owner")
        service = EncryptedAdkSessionService(repository=_SmallStore())
        await service.create_session(**identity)
        trimmed = folds = 0
        for turn in range(160):
            session = await service.get_session(**identity)
            for event in (
                _event(turn, "user", f"question {turn} " + "q" * 150),
                *_tool_events(turn, tool_chars),
                _event(turn, "one", f"answer {turn} " + "a" * 900),
            ):
                await service.append_event(session, event)
            session = await service.get_session(**identity)
            trimmed = session.state.get("hussh:compacted_prefix_events") or trimmed
            if folds:
                assert stm.summary_coverage(session), f"summary lost at turn {turn}"
            boundary = stm.shared_summary_boundary(session)
            if boundary is None:
                continue
            snapshot = stm.summary_snapshot(session, boundary=boundary)
            # Every new summary builds on the last one, never from a blank start.
            assert snapshot["previousSummary"] == ("" if not folds else f"fold {folds}")
            folds += 1
            checkpoint = {
                key: snapshot[key] for key in ("version", "cutoff", "prefixDigest", "consentDigest")
            }
            assert await service.commit_chat_summary(
                **identity,
                expected_checkpoint=snapshot["expected"],
                checkpoint={**checkpoint, "summary": f"fold {folds}"},
            )
        assert trimmed and folds >= 3


def test_digest_returns_only_when_no_summary_could_be_made_for_a_long_time():
    def sent(session):
        request = _request(session)
        rolling_horizon.compact_horizon_before_model(_context(session), request)
        return len(request.contents)

    waiting = _session(_history(30))
    assert sent(waiting) == len(waiting.events)
    stuck = _session(_history(60))
    assert sent(stuck) < len(stuck.events)
    boundary = stm.shared_summary_boundary(stuck)
    snapshot = stm.summary_snapshot(stuck, boundary=boundary)
    stuck.state[stm.CHECKPOINT_KEY] = {**snapshot, "summary": "what was said"}
    assert sent(stuck) == len(stuck.events)


@pytest.mark.asyncio
async def test_a_long_summary_is_clipped_instead_of_thrown_away(monkeypatch):
    commit = AsyncMock(return_value=True)
    result = stm.SummaryResult(summary="s" * 30_000, cutoff="c")
    monkeypatch.setattr(stm, "generate_summary", AsyncMock(return_value=result))
    snapshot = dict.fromkeys(("version", "cutoff", "prefixDigest", "consentDigest", "expected"))
    identity = {"app_name": "one", "user_id": "owner", "session_id": "chat"}
    service = SimpleNamespace(commit_chat_summary=commit)
    await stm._summarize(service, identity, object(), snapshot)
    assert len(commit.await_args.kwargs["checkpoint"]["summary"]) == 16_000


@pytest.mark.asyncio
async def test_chat_stm_emits_telemetry_for_applied_stale_and_failed_commits(monkeypatch, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    snapshot = dict.fromkeys(("version", "cutoff", "prefixDigest", "consentDigest", "expected"))
    identity = {"app_name": "one", "user_id": "private-owner", "session_id": "private-chat"}
    result = stm.SummaryResult(summary="private-summary-content", cutoff="c")
    monkeypatch.setattr(stm, "generate_summary", AsyncMock(return_value=result))

    # 1. Committed STM update with Hydrogen model attribution
    applied_service = SimpleNamespace(commit_chat_summary=AsyncMock(return_value=True))
    await stm._summarize(
        applied_service,
        identity,
        SimpleNamespace(model="gemini-4-hydrogen", provider="gemini"),
        snapshot,
    )

    # 2. CAS conflict / stale commit with local Puppy model attribution
    stale_service = SimpleNamespace(commit_chat_summary=AsyncMock(return_value=False))
    await stm._summarize(
        stale_service,
        identity,
        SimpleNamespace(model="private-local.gguf", provider="puppy"),
        snapshot,
    )

    # 3. Failed summary generation with Azure OpenAI attribution
    monkeypatch.setattr(stm, "generate_summary", AsyncMock(side_effect=RuntimeError("private-err")))
    await stm._summarize(
        applied_service,
        identity,
        SimpleNamespace(model="private-azure-deploy", provider="azure_openai"),
        snapshot,
    )

    assert (
        "one.chat_stm model=gemini-4-hydrogen provider=gemini outcome=applied ops_count=1"
        in caplog.text
    )
    assert "one.chat_stm model=puppy-one provider=puppy outcome=stale ops_count=0" in caplog.text
    assert (
        "one.chat_stm model=azure-openai provider=azure_openai outcome=failed ops_count=0"
        in caplog.text
    )
    assert "private-" not in caplog.text
