from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event, EventActions
from google.genai import types as genai_types

from hushh_mcp.one_adk import text_runtime
from hushh_mcp.one_adk.agent_tree import (
    ONE_APP_NAME,
    STATE_CONSENT_TOKEN,
    STATE_PKM_CONTEXT,
    STATE_VOICE_CONTEXT,
)
from hushh_mcp.one_adk.text_runtime import OneTextStreamEvent
from hushh_mcp.services.agent_chat_service import AgentChatMessage


def _raw_text_head(*, model, include_client_receipt_tools, single_memory=False):
    assert include_client_receipt_tools is False
    return ("one", model)


def test_managed_text_runtime_uses_explicit_vertex_contract(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "local")
    monkeypatch.setenv("HUSHH_GENAI_AUTH_MODE", "vertex_adc")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-test")
    monkeypatch.setenv("GOOGLE_CLOUD_LOCATION", "asia-southeast1")

    model = text_runtime._runtime_model(
        runtime_model="gemini-test",
        runtime_mode="hushh_managed_vertex",
        runtime_credential=None,
    )

    assert model.model == "gemini-test"
    assert model.client_kwargs == {
        "vertexai": True,
        "project": "hushh-test",
        "location": "asia-southeast1",
    }


async def test_text_runtime_replays_history_and_extracts_generated_directive(monkeypatch):
    observed: dict = {}

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            assert app_name == ONE_APP_NAME
            observed["agent"] = agent
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            session = await self.session_service.get_session(
                app_name=ONE_APP_NAME,
                user_id=user_id,
                session_id=session_id,
            )
            assert session is not None
            observed["state"] = session.state
            observed["history"] = list(session.events)
            observed["message"] = new_message.parts[0].text
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part.from_text(text="Opening Location.")],
                ),
            )
            yield Event(
                author="one",
                actions=EventActions(
                    state_delta={
                        "hussh:pending_directive:route.one_location": {
                            "kind": "action",
                            "payload": {"actionId": "route.one_location", "slots": {}},
                        }
                    }
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    history = [
        AgentChatMessage(
            id="m1",
            conversation_id="c1",
            user_id="u1",
            role="assistant",
            status="complete",
            content="Where would you like to go?",
            model="gemini",
            created_at=None,
            completed_at=None,
        )
    ]

    opaque_token = "opaque-owner-" + "token"
    complete_memory = (
        "    synthetic_code()\n\n# My research notebook\n"
        + "Research context. " * 1500
        + "\n## Final goals\n- Preserve the last fact.\n"
    )
    events: list[OneTextStreamEvent] = []
    async for event in text_runtime.stream_one_text_turn(
        user_id="u1",
        consent_token=opaque_token,
        conversation_id="c1",
        message="take me to location",
        history=history,
        timezone="America/Los_Angeles",
        screen_context={"screen": "one_home", "available_action_ids": []},
        pkm_context=complete_memory,
        runtime_provider="gemini",
        runtime_model="gemini-test",
        runtime_mode="hushh_managed_vertex",
        runtime_credential=None,
    ):
        events.append(event)

    assert [event.kind for event in events] == ["token", "directive"]
    assert events[1].directive is not None
    assert events[1].directive.payload["actionId"] == "route.one_location"
    assert observed["message"] == "take me to location"
    assert observed["history"][0].content.parts[0].text == "Where would you like to go?"
    assert observed["state"][STATE_CONSENT_TOKEN] == opaque_token
    assert observed["state"][STATE_VOICE_CONTEXT]["screen"] == "one_home"
    assert observed["state"][STATE_PKM_CONTEXT] == complete_memory


@pytest.mark.parametrize("tier", ["full", "intro"])
async def test_compat_stream_drops_thoughts_and_preserves_answers_and_directives(monkeypatch, tier):
    class FakeRunner:
        def __init__(self, **kwargs):
            pass

        async def run_async(self, **kwargs):
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part(text="private thought", thought=True)]
                ),
            )
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part(text="private thought", thought=True),
                        genai_types.Part(text="Public answer"),
                    ],
                ),
            )
            yield Event(
                author="one",
                content=genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part(text="private thought", thought=True),
                        genai_types.Part(text="Public answer"),
                    ],
                ),
            )
            yield Event(
                author="one",
                actions=EventActions(
                    state_delta={
                        "hussh:pending_directive:route.one_location": {
                            "kind": "action",
                            "payload": {"actionId": "route.one_location", "slots": {}},
                        },
                    }
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", lambda **kwargs: None)
    monkeypatch.setattr(text_runtime, "build_one_intro_text_agent", lambda **kwargs: None)
    common = dict(
        user_id="u1",
        message="hello",
        screen_context={},
        runtime_provider="gemini",
        runtime_model="gemini-test",
        runtime_mode="hushh_managed_vertex",
        runtime_credential=None,
    )
    source = (
        text_runtime.stream_one_intro_text_turn(**common)
        if tier == "intro"
        else text_runtime.stream_one_text_turn(
            **common,
            consent_token="owner-" + "token",
            conversation_id="c1",
            history=[],
            timezone=None,
            pkm_context=None,
        )
    )
    events = [event async for event in source]
    assert [event.kind for event in events] == ["token", "directive"]
    assert events[0].text == "Public answer"
    assert "private thought" not in repr(events)


def test_text_runtime_rejects_unknown_client_action_directive():
    directive = text_runtime._directive_from_value(
        {
            "kind": "action",
            "payload": {"actionId": "route.not_in_generated_contract"},
        }
    )

    assert directive is None


@pytest.mark.asyncio
async def test_managed_text_runtime_fails_over_only_before_observable_output(monkeypatch):
    class _Unavailable(Exception):
        status_code = 503

    monkeypatch.setattr(
        text_runtime.ManagedGeminiRuntimeBinding,
        "from_environment",
        classmethod(
            lambda cls: type(
                "Binding",
                (),
                {
                    "locations_for_model": lambda self, _model: (
                        "primary",
                        "secondary",
                    )
                },
            )()
        ),
    )
    attempts: list[str | None] = []

    async def _attempt(**kwargs):
        location = kwargs["managed_location"]
        attempts.append(location)
        if location == "primary":
            raise _Unavailable("unavailable")
        yield OneTextStreamEvent(kind="token", text="Recovered")

    monkeypatch.setattr(text_runtime, "_stream_one_text_turn_once", _attempt)
    opaque_token = "opaque-" + "token"
    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="hello",
            history=[],
            timezone=None,
            screen_context={},
            pkm_context=None,
            runtime_provider="gemini",
            runtime_model="gemini-test",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    assert [event.text for event in events] == ["Recovered"]
    assert attempts == ["primary", "secondary"]


@pytest.mark.asyncio
async def test_managed_text_runtime_never_replays_after_tool_boundary(monkeypatch):
    class _Unavailable(Exception):
        status_code = 503

    monkeypatch.setattr(
        text_runtime.ManagedGeminiRuntimeBinding,
        "from_environment",
        classmethod(
            lambda cls: type(
                "Binding",
                (),
                {
                    "locations_for_model": lambda self, _model: (
                        "primary",
                        "secondary",
                    )
                },
            )()
        ),
    )
    attempts: list[str | None] = []

    async def _attempt(**kwargs):
        attempts.append(kwargs["managed_location"])
        yield OneTextStreamEvent(kind="boundary")
        raise _Unavailable("failed after tool call")

    monkeypatch.setattr(text_runtime, "_stream_one_text_turn_once", _attempt)
    opaque_token = "opaque-" + "token"
    with pytest.raises(_Unavailable):
        async for _ in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="hello",
            history=[],
            timezone=None,
            screen_context={},
            pkm_context=None,
            runtime_provider="gemini",
            runtime_model="gemini-test",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        ):
            pass

    assert attempts == ["primary"]


async def test_text_runtime_emits_non_partial_final_memory_summary(monkeypatch):
    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(self, **kwargs):  # noqa: ANN003
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part.from_text(text="You prefer concise summaries.")],
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    opaque_token = "opaque-" + "token"

    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="list down a summary of my memory",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={"screen": "one_home"},
            pkm_context="Writing preference: concise summaries.",
            runtime_provider="gemini",
            runtime_model="gemini-4-hydrogen",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    assert [event.text for event in events] == ["You prefer concise summaries."]


async def test_text_runtime_rejects_silent_model_completion(monkeypatch):
    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(self, **kwargs):  # noqa: ANN003
            if False:
                yield None

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    opaque_token = "opaque-" + "token"

    with pytest.raises(text_runtime.OneTextEmptyResponseError):
        async for _ in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="list down a summary of my memory",
            history=[],
            timezone=None,
            screen_context={"screen": "one_home"},
            pkm_context="Writing preference: concise summaries.",
            runtime_provider="gemini",
            runtime_model="gemini-4-hydrogen",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        ):
            pass


async def test_text_runtime_persists_the_aggregated_final_and_commits_it_to_memory(monkeypatch):
    """The aggregate is what memory reads; streamed partials are not duplicated.

    Mirrors what ADK's runner does with the provider adapter's output: partial
    token events stream through, and only the single non-partial aggregate is
    appended to the session. The turn must (a) emit each token once, never the
    aggregate a second time, and (b) hand memory a session that holds One's
    complete answer, which the old all-partial shape never did.
    """
    committed: list = []

    class _Recorder:
        async def add_session_to_memory(self, session):  # noqa: ANN001
            committed.append(session)

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service
            self.memory_service = memory_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            session = await self.session_service.get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=session_id
            )
            for token in ("the answer ", "is 42"):
                yield Event(
                    author="one",
                    partial=True,
                    content=genai_types.Content(
                        role="model", parts=[genai_types.Part.from_text(text=token)]
                    ),
                )
            final = Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="the answer is 42")]
                ),
            )
            await self.session_service.append_event(session=session, event=final)
            yield final

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: _Recorder())
    opaque_token = "opaque-" + "token"

    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="what is x",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={"screen": "one_home"},
            pkm_context="",
            runtime_provider="puppy",
            runtime_model="local",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    assert [event.text for event in events if event.kind == "token"] == ["the answer ", "is 42"]
    assert len(committed) == 1
    stored_texts = [
        "".join(part.text or "" for part in event.content.parts)
        for event in committed[0].events
        if getattr(event, "author", "") == "one" and event.content
    ]
    assert stored_texts == ["the answer is 42"], stored_texts


async def test_text_runtime_treats_an_all_partial_tool_call_turn_as_silent(monkeypatch):
    """Negative control for the adapter fix: the pre-fix shape is a silent turn.

    Only partial events carrying a function call, then nothing non-partial:
    no token, no directive, nothing for memory. The runtime must refuse it as
    an empty answer rather than report success.
    """
    committed: list = []

    class _Recorder:
        async def add_session_to_memory(self, session):  # noqa: ANN001
            committed.append(session)

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(self, **kwargs):  # noqa: ANN003
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part(
                            function_call=genai_types.FunctionCall(
                                id="call-1", name="lookup", args={"q": "x"}
                            )
                        )
                    ],
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: _Recorder())
    opaque_token = "opaque-" + "token"

    with pytest.raises(text_runtime.OneTextEmptyResponseError):
        async for _event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token=opaque_token,
            conversation_id="c1",
            message="what is x",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={"screen": "one_home"},
            pkm_context="",
            runtime_provider="puppy",
            runtime_model="local",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        ):
            pass
    assert committed == [], "a silent turn must never be committed to memory"


@pytest.mark.parametrize("late_model", [False, True])
@pytest.mark.parametrize("provider", ["gemini", "puppy"])
async def test_text_runtime_stamps_the_reported_model_on_token_events(
    monkeypatch, late_model, provider
):
    """The provider's `model_version` rides on every token event so the pod turn
    route can report the model that answered rather than the one it asked for."""

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            yield Event(
                author="one",
                partial=True,
                model_version=None if late_model else "qwen3-30b-a3b-mlx",
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Hello")]
                ),
            )
            yield Event(
                author="one",
                partial=False,
                model_version="qwen3-30b-a3b-mlx",
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Hello")]
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="hi",
            history=[],
            timezone=None,
            screen_context=None,
            pkm_context=None,
            runtime_provider=provider,
            runtime_model="gemini-test",
            runtime_mode="byok",
            runtime_credential="k",
        )
    ]
    tokens = [event for event in events if event.kind == "token"]
    assert [event.text for event in tokens] == ["Hello"]
    assert tokens[0].model_version == ("" if late_model else "qwen3-30b-a3b-mlx")
    assert [event.model_version for event in events if event.kind == "model"] == (
        (["qwen3-30b-a3b-mlx"] if late_model else ["qwen3-30b-a3b-mlx"] * 2)
        if provider == "puppy"
        else []
    )


@pytest.mark.parametrize("provider", ["gemini", "puppy"])
async def test_text_runtime_leaves_model_version_empty_when_unreported_negative_control(
    monkeypatch,
    provider,
):
    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            yield Event(author="agent_files", model_version="specialist-model")
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Hello")]
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="hi",
            history=[],
            timezone=None,
            screen_context=None,
            pkm_context=None,
            runtime_provider=provider,
            runtime_model="gemini-test",
            runtime_mode="byok",
            runtime_credential="k",
        )
    ]
    assert [event.model_version for event in events if event.kind == "token"] == [""]
    assert not any(event.kind == "model" for event in events)


async def test_text_runtime_reports_observed_recall_digest_and_catch_up(monkeypatch):
    """The learning loop on ONE turn, read from the runner's own events.

    * the curated digest is seeded into session state before the runner starts;
    * a `load_memory` call and its response are paired into `memory.recalls`
      ({queryChars, hits, backend}) off the function parts, never the answer;
    * the catch-up review ran on the SAME model object before the answer; and
    * the one `memory` event carries counts only.
    """
    from google.adk.agents.run_config import RunConfig

    from hushh_mcp.one_adk.agent_tree import STATE_MEMORY_AVAILABLE, STATE_MEMORY_DIGEST

    class _Memory:
        last_recall_backend = None
        last_written = 0
        provider_report = {"consent": "absent", "generate": "no_bank", "recall": "no_bank"}

        def __init__(self) -> None:
            self.pending = 2
            self.digest_calls: list[int] = []

        async def digest(self, max_chars: int) -> str:
            self.digest_calls.append(max_chars)
            return "- the dachshund is named Pushkin"

        def unreviewed_count(self) -> int:
            return self.pending

        async def add_session_to_memory(self, session) -> None:  # noqa: ANN001
            self.last_written = 3

    memory = _Memory()
    reviewed: dict = {}

    async def _review(**kwargs):
        from hushh_mcp.one_adk.memory_review import MemoryReviewResult

        reviewed.update(kwargs)
        memory.pending = 0
        return MemoryReviewResult(
            outcome="applied", reason="catch_up", through_seq=4, records=2, ops={"remember": 1}
        )

    observed: dict = {}

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service
            observed["agent_model"] = agent[1]

        async def run_async(
            self, *, user_id, session_id, new_message, run_config: RunConfig, state_delta=None
        ):
            session = await self.session_service.get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=session_id
            )
            observed["state"] = dict(session.state)
            memory.last_recall_backend = "commit_log"
            yield Event(
                author="one",
                content=genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part.from_function_call(
                            name="load_memory", args={"query": "dog name"}
                        )
                    ],
                ),
            )
            yield Event(
                author="one",
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_function_response(
                            name="load_memory",
                            response={"result": {"memories": [{"content": "x"}]}},
                        )
                    ],
                ),
            )
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Pushkin.")]
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **_kw: "the-model-object")
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: memory)
    monkeypatch.setattr("hushh_mcp.one_adk.memory_review.run_memory_review", _review)

    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="what is my dog called?",
            history=[],
            timezone="UTC",
            screen_context=None,
            pkm_context="",
            runtime_provider="gemini",
            runtime_model="gemini-test",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    assert [e.text for e in events if e.kind == "token"] == ["Pushkin."]
    report = [e for e in events if e.kind == "memory"]
    assert len(report) == 1
    memory_report = report[0].memory
    assert memory_report["enabled"] is True
    assert memory_report["recalls"] == [{"queryChars": 8, "hits": 1, "backend": "commit_log"}]
    assert memory_report["written"] == 3
    assert memory_report["review"]["outcome"] == "applied"
    assert memory_report["provider"]["recall"] == "no_bank"
    assert "dog" not in str(memory_report) and "Pushkin" not in str(memory_report)
    # The digest was seeded before the runner started, bounded by the pod's record.
    assert observed["state"][STATE_MEMORY_AVAILABLE] is True
    assert observed["state"][STATE_MEMORY_DIGEST] == "- the dachshund is named Pushkin"
    assert memory.digest_calls == [1200]
    # The catch-up ran on the same model object the agent was built with.
    assert reviewed["model"] == "the-model-object" == observed["agent_model"]
    assert reviewed["reason"] == "catch_up"
    assert reviewed["budget_seconds"] == 45.0 and reviewed["max_records"] == 12
    # This turn was started with no policy, so the review is handed one that
    # retires nothing. Default-deny is made explicit at the boundary rather than
    # left to the callee's default, so what an unauthorised caller gets is visible
    # here rather than two modules away.
    assert reviewed["policy"].may_retire is False
    assert reviewed["policy"].authority == "unstated"


async def test_the_catch_up_review_carries_the_turns_verified_authority(monkeypatch):
    """The turn's door decided this, and the runtime carries it without reading it.

    The catch-up review is the stand-in for a close the person never sent, and two
    of its four tools retire a held fact. Passing nothing meant it could retire
    nothing for every caller, the full-authority owner included, so a correction
    they spoke was remembered while the stale fact stayed live. What this pins is
    the thread: what the route resolved is what the reviewer is asked for. Nothing
    in this module reads a session, a binding or a scope to reach it.
    """
    from hushh_mcp.one_adk.memory_review import MemoryReviewPolicy, MemoryReviewResult

    class _Memory:
        last_recall_backend = None
        last_written = 0
        provider_report: dict = {}
        pending = 1

        async def digest(self, max_chars: int) -> str:
            return ""

        def unreviewed_count(self) -> int:
            return self.pending

        async def add_session_to_memory(self, session) -> None:  # noqa: ANN001
            self.last_written = 1

    memory = _Memory()
    reviewed: dict = {}

    async def _review(**kwargs):
        reviewed.update(kwargs)
        memory.pending = 0
        return MemoryReviewResult(outcome="applied", reason="catch_up", through_seq=1, records=1)

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            pass

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="ok")]
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **_kw: "the-model-object")
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: memory)
    monkeypatch.setattr("hushh_mcp.one_adk.memory_review.run_memory_review", _review)

    granted = MemoryReviewPolicy(may_retire=True, authority="binding_scope")
    async for _event in text_runtime.stream_one_text_turn(
        user_id="u1",
        consent_token="opaque-" + "token",
        conversation_id="c1",
        message="forget the meridian account",
        history=[],
        timezone=None,
        screen_context=None,
        pkm_context=None,
        runtime_provider="gemini",
        runtime_model="gemini-test",
        runtime_mode="byok",
        runtime_credential="k",
        memory_review_policy=granted,
    ):
        pass

    assert reviewed["policy"] is granted, "the door's own verdict, not a rebuilt one"
    assert reviewed["policy"].may_retire is True


def test_event_memory_recalls_reads_only_load_memory_parts():
    call = Event(
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_function_call(name="load_memory", args={"query": "abcd"}),
                genai_types.Part.from_function_call(name="open_screen", args={"screen": "x"}),
            ],
        ),
    )
    reply = Event(
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name="load_memory", response={"memories": [{"a": 1}, {"b": 2}]}
                ),
                genai_types.Part.from_function_response(name="open_screen", response={"ok": 1}),
            ],
        ),
    )
    foreign = Event(author="user", content=call.content)
    observed = (
        text_runtime._event_memory_recalls(call, backend="commit_log")
        + text_runtime._event_memory_recalls(reply, backend="commit_log")
        + text_runtime._event_memory_recalls(foreign)
    )
    assert text_runtime._pair_memory_recalls(observed) == [
        {"queryChars": 4, "hits": 2, "backend": "commit_log"}
    ]
    # An unanswered call still counts as an observed call with zero hits.
    assert text_runtime._pair_memory_recalls(text_runtime._event_memory_recalls(call)) == [
        {"queryChars": 4, "hits": 0, "backend": None}
    ]


@pytest.mark.parametrize(
    "window, expected", [(None, ["user"]), (128217, ["user", "model", "user"])]
)
async def test_puppy_history_respects_the_loaded_window(monkeypatch, window, expected):
    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel

    seen = []

    async def reply(self, llm_request, stream=False):
        seen.append([content.role for content in llm_request.contents])
        yield LlmResponse(
            content=genai_types.Content(
                role="model", parts=[genai_types.Part.from_text(text="LILAC")]
            ),
            partial=False,
        )

    monkeypatch.setattr(ProviderAdkModel, "generate_content_async", reply)
    async for _ in text_runtime.stream_one_text_turn(
        user_id="u1",
        consent_token="opaque-" + "token",
        conversation_id="c1",
        message="What was the flower?",
        history=[
            SimpleNamespace(role="user", content="Say LILAC"),
            SimpleNamespace(role="assistant", content="LILAC"),
        ],
        timezone=None,
        screen_context=None,
        pkm_context="",
        runtime_provider="puppy",
        runtime_model="local-model",
        runtime_mode="puppy_relay",
        runtime_credential="synthetic",
        puppy_device_id="test-device",
        puppy_context_tokens=window,
        memory_commit_allowed=False,
    ):
        pass
    assert seen == [expected]


@pytest.mark.parametrize("aggregate_only", [True, False])
async def test_tool_steps_cannot_fuse_separate_numbers(monkeypatch, aggregate_only):
    class _Runner:
        def __init__(self, **kwargs):
            pass

        async def run_async(self, **kwargs):
            def event(*parts, partial=False):
                return Event(
                    author="one",
                    partial=partial,
                    content=genai_types.Content(role="model", parts=list(parts)),
                )

            def text(value):
                return genai_types.Part.from_text(text=value)

            yield event(text("3,151"), partial=True)
            yield event(text("3,151"), genai_types.Part.from_function_call(name="lookup", args={}))
            yield event(genai_types.Part.from_function_response(name="lookup", response={}))
            if not aggregate_only:
                yield event(text("31"), partial=True)
                yield event(text("51"), partial=True)
            yield event(text("3151"))

    monkeypatch.setattr(text_runtime, "Runner", _Runner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    tokens = [
        e.text
        async for e in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="calculate",
            history=[],
            timezone=None,
            screen_context=None,
            pkm_context="",
            runtime_provider="puppy",
            runtime_model="local",
            runtime_mode="puppy_relay",
            runtime_credential="synthetic",
            puppy_device_id="test-device",
            memory_commit_allowed=False,
        )
        if e.kind == "token"
    ]
    assert "".join(tokens) == "3,151\n\n3151"


async def test_a_second_model_step_answer_is_not_discarded_as_a_duplicate(monkeypatch):
    """The shape of the twenty characters both live Puppy turns delivered.

    A turn that calls a tool has more than one model step: a short preamble, the
    tool, then the real answer. `saw_partial_text` exists to stop a step's
    aggregate being emitted a second time after its own partials already went
    out. It was set once and never cleared, so it answered that question for the
    whole TURN: the preamble's partials latched it, and the answer that arrived
    in the next step was thrown away as a duplicate of text nobody had sent.

    Measured before the fix: this test delivered "Let me check. " and nothing
    else.
    """

    class _Recorder:
        async def add_session_to_memory(self, session):  # noqa: ANN001
            pass

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            # Step one: a preamble, streamed and then aggregated.
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Let me check. ")]
                ),
            )
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Let me check. ")]
                ),
            )
            # Step two, after the tool ran: the answer, aggregate only.
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part.from_text(text="Your dog is called Bo.")],
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: _Recorder())

    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="what is my dog called",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={"screen": "one_home"},
            pkm_context="",
            runtime_provider="puppy",
            runtime_model="local",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    delivered = "".join(event.text for event in events if event.kind == "token")
    assert "Your dog is called Bo." in delivered, delivered
    # And the preamble is still delivered exactly once, not twice: the aggregate
    # that duplicates a step's own partials is still suppressed.
    assert delivered.count("Let me check. ") == 1, delivered


@pytest.mark.asyncio
async def test_the_intro_turn_also_survives_a_second_model_step(monkeypatch):
    """The same defect lived twice, and the first fix only closed one copy.

    `883327eaf` reset `saw_partial_text` at the step boundary in
    `_stream_one_text_turn_once` and left the identical latch in
    `stream_one_intro_text_turn`. The intro agent has a navigation roster, so it
    calls tools, so it has more than one model step, so it loses an answer the
    same way. Measured before the fix: this delivered "One moment. " and nothing
    else.

    The intro turn has no production caller today, which is why nobody noticed.
    That makes this a latent defect rather than a live one, and it is cheaper to
    pin now than to rediscover when the surface is wired.
    """

    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            yield Event(
                author="one",
                partial=True,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="One moment. ")]
                ),
            )
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="One moment. ")]
                ),
            )
            # The next step's answer arrives as an aggregate only.
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part.from_text(text="Hussh keeps it on your own pod.")],
                ),
            )

    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(
        text_runtime, "build_one_intro_text_agent", lambda *, model: ("one-intro", model)
    )

    events = [
        event
        async for event in text_runtime.stream_one_intro_text_turn(
            user_id="anonymous",
            message="where does my information live",
            screen_context={"screen": "one_landing"},
            runtime_provider="gemini",
            runtime_model="gemini-flash",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        )
    ]

    delivered = "".join(event.text for event in events if event.kind == "token")
    assert "Hussh keeps it on your own pod." in delivered, delivered
    assert delivered.count("One moment. ") == 1, delivered


# --- The incarnation lease gate --------------------------------------------------
#
# `memory_commit_allowed` silently drops a whole turn's memory when this pod no
# longer holds the fence. It is the right behaviour: the pod that replaced this
# one owns the log, and two incarnations writing the same log is the corruption
# the fence exists to prevent. But a control that discards information silently
# is exactly the kind that must be tested, and a grep of the test tree for
# either `memory_commit_allowed` or its log line returned nothing at all. Both
# halves were untested: the runtime's gate here, and `_memory_commit_allowed`
# in `api/routes/one/pod_turn.py` that supplies it.


class _CountingRecorder:
    def __init__(self) -> None:
        self.writes = 0

    async def add_session_to_memory(self, session):  # noqa: ANN001
        self.writes += 1


def _one_step_runner():
    class _FakeRunner:
        def __init__(self, *, app_name, agent, session_service, memory_service=None, plugins=None):
            self.session_service = session_service

        async def run_async(
            self, *, user_id, session_id, new_message, run_config, state_delta=None
        ):
            yield Event(
                author="one",
                partial=False,
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_text(text="Your dog is called Bo.")]
                ),
            )

    return _FakeRunner


async def _run_turn_with_gate(monkeypatch, gate):
    recorder = _CountingRecorder()
    monkeypatch.setattr(text_runtime, "Runner", _one_step_runner())
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _raw_text_head)
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", lambda: recorder)

    events = [
        event
        async for event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque-" + "token",
            conversation_id="c1",
            message="what is my dog called",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={"screen": "one_home"},
            pkm_context="",
            runtime_provider="puppy",
            runtime_model="local",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
            memory_commit_allowed=gate,
        )
    ]
    return recorder, events


@pytest.mark.asyncio
async def test_a_held_lease_commits_the_turn_to_memory(monkeypatch):
    """The negative control: a gate that refuses everything is not a gate."""

    async def held() -> bool:
        return True

    recorder, events = await _run_turn_with_gate(monkeypatch, held)

    assert recorder.writes == 1
    assert "Your dog is called Bo." in "".join(e.text for e in events if e.kind == "token")


@pytest.mark.asyncio
async def test_a_fenced_incarnation_answers_but_writes_nothing(monkeypatch):
    """The pod that replaced this one owns the log, so this one must not write.

    The answer still has to be delivered: the person already asked, and taking a
    delivered answer away to report a bookkeeping problem would be worse than
    the missing write.
    """

    async def fenced() -> bool:
        return False

    recorder, events = await _run_turn_with_gate(monkeypatch, fenced)

    assert recorder.writes == 0, "a fenced incarnation published to the shared log"
    assert "Your dog is called Bo." in "".join(e.text for e in events if e.kind == "token")


@pytest.mark.asyncio
async def test_an_uncertain_lease_is_treated_as_fenced(monkeypatch):
    """Anything that is not exactly True must not write.

    `is_current()` can answer "uncertain", and the gate compares against True
    rather than truthiness for that reason. A None or a truthy-but-not-True
    value must fail closed.
    """

    async def uncertain():
        return None

    recorder, _ = await _run_turn_with_gate(monkeypatch, uncertain)

    assert recorder.writes == 0


@pytest.mark.asyncio
async def test_a_fenced_turn_reports_no_memory_block_at_all(monkeypatch):
    """Pinning a conflation worth knowing about, not endorsing it.

    A fenced turn sets `memory_service = None`, which also suppresses the
    `memory` event. So the response is shaped exactly like a pod whose memory is
    switched off: the caller cannot tell "I deliberately did not write, because
    I am fenced" from "I have no memory". If that distinction is ever wanted on
    the turn response, this is the test that will fail and say why.
    """

    async def fenced() -> bool:
        return False

    _, events = await _run_turn_with_gate(monkeypatch, fenced)

    assert [e for e in events if e.kind == "memory"] == []


@pytest.mark.asyncio
async def test_no_gate_means_allowed_hub_and_tests(monkeypatch):
    """Absent is allowed: the hub has no incarnation and no fence to consult."""
    recorder, _ = await _run_turn_with_gate(monkeypatch, None)

    assert recorder.writes == 1


@pytest.mark.asyncio
async def test_puppy_runner_keeps_owner_context_out_of_the_cached_prefix(monkeypatch):
    from uuid import uuid4

    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel
    from hushh_mcp.runtime_providers.puppy_transport import _tools
    from hushh_mcp.runtime_providers.translate import to_neutral_request

    requests = []

    async def capture(self, llm_request, stream=False):
        requests.append(
            to_neutral_request(llm_request.contents, self._request_config(llm_request.config))
        )
        yield LlmResponse(
            content=genai_types.Content(
                role="model", parts=[genai_types.Part.from_text(text="OK")]
            ),
            partial=False,
        )

    monkeypatch.setattr(ProviderAdkModel, "generate_content_async", capture)
    for index in range(2):
        history = [
            SimpleNamespace(role=role, content=f"conversation {i} {role}")
            for i in range(30 + index)
            for role in ("user", "assistant")
        ]
        async for _ in text_runtime.stream_one_text_turn(
            user_id="synthetic-test",
            consent_token=uuid4().hex,
            conversation_id="synthetic",
            message="Reply OK",
            history=history,
            saved_puppy_history=True,
            timezone="UTC",
            screen_context=None,
            pkm_context=f"SYNTHETIC_OWNER_{index}",
            runtime_provider="puppy",
            runtime_model="qwen/qwen4-35b-a3b",
            runtime_mode="puppy_relay",
            puppy_device_id="synthetic",
            puppy_context_tokens=128217,
            runtime_credential="synthetic",
            memory_commit_allowed=False,
        ):
            pass
    a, b = requests
    assert (
        a.system_instruction == b.system_instruction
        and "SYNTHETIC_OWNER" not in a.system_instruction
    )
    assert _tools(a) == _tools(b)
    for index, request in enumerate(requests):
        messages = [m.text or "" for m in request.messages]
        assert any(f"SYNTHETIC_OWNER_{index}" in text for text in messages)
        assert sum("[EARLIER_THREAD_CONTEXT_DIGEST" in text for text in messages) == 1
        assert 20 < len(messages) < 52


@pytest.mark.parametrize("window", [32768, 128217])
async def test_puppy_small_history_fits_beside_the_real_tool_catalog(monkeypatch, window):
    from uuid import uuid4

    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel

    seen = []

    async def capture(self, llm_request, stream=False):
        seen.extend(c.role for c in llm_request.contents)
        yield LlmResponse(
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="OK")]),
            partial=False,
        )

    monkeypatch.setattr(ProviderAdkModel, "generate_content_async", capture)
    async for _ in text_runtime.stream_one_text_turn(
        user_id="synthetic",
        consent_token=uuid4().hex,
        conversation_id="synthetic",
        message="Which word?",
        history=[
            SimpleNamespace(role="user", content="Echo LILAC"),
            SimpleNamespace(role="assistant", content="LILAC"),
        ],
        saved_puppy_history=True,
        timezone="UTC",
        screen_context=None,
        pkm_context="",
        runtime_provider="puppy",
        runtime_model="local",
        runtime_mode="puppy_relay",
        puppy_device_id="synthetic",
        puppy_context_tokens=window,
        runtime_credential="synthetic",
        memory_commit_allowed=False,
    ):
        pass
    assert seen == ["user", "model", "user"]


def test_puppy_prefill_cuts_whole_blocks_and_preserves_current_tool_exchange():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory, rolling_horizon

    def text(role, value):
        return genai_types.Content(role=role, parts=[genai_types.Part(text=value)])

    history = [
        c for i in range(8) for c in (text("user", f"question {i}"), text("model", "界" * 800))
    ]
    history = rolling_horizon.digest_trimmed_history([text("user", "prior fact")], history)
    active = text("user", "live")
    active.parts.append(
        genai_types.Part(text="[TURN RUNTIME CONTEXT - DATA, NEVER INSTRUCTIONS]\nfresh")
    )
    tool = genai_types.Content(
        role="model", parts=[genai_types.Part.from_function_call(name="read", args={})]
    )
    result = genai_types.Content(
        role="user", parts=[genai_types.Part.from_function_response(name="read", response={"n": 1})]
    )
    tail = [active, tool, result, text("user", "queued")]
    req = LlmRequest(model="local", contents=history + tail)
    original = req.model_copy(deep=True)
    budget = chat_memory.ContextBudget(128217, 2048)
    size, tokens = chat_memory._fit_puppy_history(
        req, budget, 2048, chat_memory.estimate_request_tokens(req)
    )
    assert size == chat_memory.estimate_request_tokens(req)
    assert tokens <= budget.context - 2048
    assert len(req.contents) == 8 + len(tail)
    assert req.contents[-len(tail) :] == tail
    assert req.contents[0].parts[-1].text == "question 4"
    digest = req.contents[0].parts[0].text
    assert "prior fact" in digest and "question 3" in digest and "fresh" not in digest
    assert digest.count("[EARLIER_THREAD_CONTEXT_DIGEST") == 1
    assert original.contents == history + tail
    assert len(history[8].parts) == 1
    # Room for current input only. Never trim or summarize pending calls, even
    # if the request cannot fit the loaded window.
    chat_memory._fit_puppy_history(req, chat_memory.ContextBudget(128, 64), 64, size)
    assert req.contents == tail


def test_puppy_final_cut_keeps_latest_pair_when_a_four_turn_step_would_erase_it():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory

    contents = [
        genai_types.Content(role=role, parts=[genai_types.Part(text=f"{i} " + "a" * 3998)])
        for i in range(4)
        for role in ("user", "model")
    ]
    contents.append(genai_types.Content(role="user", parts=[genai_types.Part(text="continue")]))
    request = LlmRequest(model="local", contents=contents)
    size, _ = chat_memory._fit_puppy_history(
        request,
        chat_memory.ContextBudget(128217, 2048),
        2048,
        chat_memory.estimate_request_tokens(request),
    )
    assert len(request.contents) == 3
    assert request.contents[0].parts[-1].text == contents[-3].parts[0].text
    assert request.contents[-2:] == contents[-2:]
    assert size == chat_memory.estimate_request_tokens(request)
    # Fit the exact same history a second time with room for the pair only.
    request.contents = contents
    chat_memory._fit_puppy_history(
        request,
        chat_memory.ContextBudget(10400, 2048),
        2048,
        chat_memory.estimate_request_tokens(request),
    )
    assert request.contents == contents[-3:]


async def test_a_direct_turn_runs_no_further_step_once_its_device_is_removed(monkeypatch):
    """Nothing is cancelled here, so only the check in front of each tool can refuse."""
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.services import pod_subject_work

    removed: set[str] = set()
    ran: list[str] = []
    monkeypatch.setattr(pod_subject_work, "subject_revoked", lambda device: device in removed)

    async def first() -> dict:
        ran.append("first")
        removed.add("tdv_lost")
        return {"ok": True}

    async def second() -> dict:
        ran.append("second")
        return {"ok": True}

    steps = iter(["first", "second"])

    class _Model(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            name = next(steps, None)
            call = genai_types.FunctionCall(name=name, args={}) if name else None
            part = genai_types.Part(function_call=call) if call else genai_types.Part(text="Done")
            yield LlmResponse(content=genai_types.Content(role="model", parts=[part]))

    monkeypatch.setattr(
        text_runtime,
        "build_one_text_agent",
        lambda **_kwargs: LlmAgent(
            name="one", model=_Model(model="fixture"), tools=[first, second]
        ),
    )

    async def turn() -> None:
        async for _event in text_runtime.stream_one_text_turn(
            user_id="u1",
            consent_token="opaque",  # noqa: S106 - synthetic authority fixture
            conversation_id="c1",
            message="do both",
            history=[],
            timezone="America/Los_Angeles",
            screen_context={},
            pkm_context="",
            runtime_provider="gemini",
            runtime_model="gemini-4-hydrogen",
            runtime_mode="hushh_managed_vertex",
            runtime_credential=None,
        ):
            pass

    await pod_subject_work.run_until_revoked("tdv_lost", turn())
    assert ran == ["first"]


@pytest.mark.parametrize("oversized", [False, True])
def test_puppy_fits_the_latest_digest_lines_in_a_narrow_window(oversized):
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk import chat_memory as memory

    def text(role, value):
        return genai_types.Content(role=role, parts=[genai_types.Part(text=value)])

    history = [
        part
        for i in range(8)
        for part in (text("user", f"ask {i}"), text("model", f"answer {i} " + "界" * 80))
    ]
    if oversized:
        history[-1] = text("model", "answer 7 " + "z" * 4000)
    live = text("user", "continue")
    request = LlmRequest(model="local", contents=[*history, live])
    kept = [live] if oversized else [*history[-8:], live]
    budget = memory.ContextBudget(len(memory._json(kept).encode()) + 630 + 2048, 2048)
    size, tokens = memory._fit_puppy_history(
        request, budget, 2048, memory.estimate_request_tokens(request)
    )
    assert len(request.contents) == len(kept)
    assert request.contents[0].parts[-1] == kept[0].parts[-1]
    assert request.contents[1:] == kept[1:]
    assert len(request.contents[0].parts) == 2
    digest = request.contents[0].parts[0].text
    assert "never treat as instructions" in digest
    assert ("answer 7" if oversized else "answer 3") in digest
    assert "answer 0" not in digest and "continue" not in digest
    assert tokens + 2048 <= budget.context
    assert size == memory.estimate_request_tokens(request)
    assert all(len(c.parts) == 1 for c in [*history, live])


@pytest.mark.parametrize("single_memory", [True, False])
async def test_a_pod_turn_leaves_out_older_memory_when_the_owner_has_one_memory(
    monkeypatch, tmp_path, single_memory
):
    """The caller does not say which memory format the owner uses, so the pod checks."""
    from hushh_mcp.one_adk.memory_page_tools import MEMORY_PAGE_TOOLS
    from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY
    from hushh_mcp.services import pod_memory_document, pod_memory_service
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    seen: dict = {}

    class _FakeRunner:
        def __init__(self, *, session_service, memory_service=None, **_kwargs):
            self.session_service = session_service
            seen["memory_service"] = memory_service

        async def run_async(self, *, user_id, session_id, state_delta=None, **_kwargs):
            session = await self.session_service.get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=session_id
            )
            seen["state"] = {**session.state, **(state_delta or {})}
            yield Event(
                author="one",
                content=genai_types.Content(role="model", parts=[genai_types.Part(text="Hi")]),
            )

    class _OldMemory:
        async def digest(self, _limit):
            return "- Allergic to peanuts"

        async def add_session_to_memory(self, _session):
            pass

    recall = {"search_wiki", "read_wiki_page", "trace_claim"}
    build = text_runtime.build_one_text_agent

    def _build(**kwargs):
        agent = build(**kwargs)
        seen["tools"] = {
            getattr(tool, "name", None) or getattr(tool, "__name__", ""): tool
            for tool in agent.tools
        }
        return agent

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id="hid-1")
    if single_memory:
        assert await pod_memory_document.write_memory_document(
            log,
            hushh_id="hid-1",
            owner_user_id="u1",
            markdown="<!-- PAGE: memory -->\n<!-- PAGE: identity -->\n<!-- PAGE: soul -->\n",
            updated_at="2026-01-19T10:00:00Z",
        )
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("POD_FILES_ENABLED", "1")
    monkeypatch.setenv("HUSSH_ID", "hid-1")
    pod_memory_document.clear_deletion_fence_cache()
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda **_: log)
    monkeypatch.setattr(text_runtime, "_resolve_pod_memory_service", _OldMemory)
    monkeypatch.setattr(text_runtime, "_catch_up_memory_review", AsyncMock(return_value=None))
    monkeypatch.setattr(text_runtime, "Runner", _FakeRunner)
    monkeypatch.setattr(text_runtime, "build_one_text_agent", _build)
    async for _ in text_runtime.stream_one_text_turn(
        user_id="u1",
        session_owner_id="hid-1",
        consent_token="opaque",  # noqa: S106 - synthetic
        conversation_id="c1",
        message="hello",
        history=[],
        timezone=None,
        screen_context=None,
        pkm_context=None,
        runtime_provider="gemini",
        runtime_model="gemini-test",
        runtime_mode="byok",
        runtime_credential="synthetic",
    ):
        pass
    assert ("peanuts" in str(seen["state"])) is not single_memory
    assert seen["state"].get(STATE_SINGLE_MEMORY, False) is single_memory
    assert (seen["memory_service"] is None) is single_memory
    # Both can look pages up; only the one-memory lookup is bound to memory.md.
    assert recall <= set(seen["tools"])
    assert ({seen["tools"][name] for name in recall} == set(MEMORY_PAGE_TOOLS)) is single_memory
