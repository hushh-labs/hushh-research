"""Memory that is resolved but never written to, and never readable, is not memory.

This is the seventh time a component in this repo passed every test it had and had
never executed — and the second time on this exact subsystem.

The first pass wired `memory_service=_resolve_pod_memory_service()` into the Runner
and I reported persistent pod memory as working. It was not. ADK does **not**
auto-populate a memory service; something has to call `add_session_to_memory`, and
nothing did. There was also no memory tool in One's roster, so nothing could read it
either. The sealed commit log, the per-owner derived key and the hydrate-on-first-use
replay were all real, all tested, and a pod forgot everything anyway.

The lesson the repo already wrote down, applied to itself: assert the CALL, not the
components. Every test here fails if the join is removed, and none of them can be
satisfied by the machinery merely existing.
"""

from __future__ import annotations

import ast
import logging
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_ONE_ADK = Path(__file__).resolve().parents[1] / "hushh_mcp" / "one_adk"
_TEXT_RUNTIME = _ONE_ADK / "text_runtime.py"
_AGENT_TREE = _ONE_ADK / "agent_tree.py"


def _awaited_method_names(source: Path) -> set[str]:
    """Every method name this module actually awaits, read from the AST."""
    names: set[str] = set()
    for node in ast.walk(ast.parse(source.read_text())):
        if isinstance(node, ast.Await) and isinstance(node.value, ast.Call):
            attr = getattr(node.value.func, "attr", None)
            if attr:
                names.add(attr)
    return names


def test_the_turn_actually_writes_to_memory() -> None:
    """The defect, stated directly.

    Passing a memory service to the Runner reads as "memory is wired" and is not.
    A pod that never writes has an empty store to hydrate forever, so the replay
    machinery runs correctly over nothing.
    """
    assert "add_session_to_memory" in _awaited_method_names(_TEXT_RUNTIME), (
        "no code path awaits add_session_to_memory — the memory service is resolved, "
        "handed to the Runner, and never written to, which is exactly the state this "
        "subsystem was already found in once"
    )


def _memory_roster(monkeypatch, resolved):
    from hushh_mcp.one_adk.agent_tree import _SPECIALIST_MODEL, build_one_text_agent
    from hushh_mcp.one_adk.turn_warmup import _WarmupLlm

    resolver = Mock(return_value=resolved)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_memory_service.resolve_pod_memory_service", resolver
    )
    agent = build_one_text_agent(model=_WarmupLlm(model=_SPECIALIST_MODEL))
    resolver.assert_called_once_with()
    return {getattr(tool, "name", "") for tool in agent.tools}


def test_a_memory_tool_is_bound_so_the_agent_can_read_it(monkeypatch) -> None:
    """Writing without reading is a log nobody consults.

    `load_memory` rather than `preload_memory` on purpose: the north star requires
    that "the agent evolved" be an assertion rather than a vibe, and that only an
    observed recall TOOL CALL proves it — a model can produce a plausible answer by
    guessing. Auto-injection would make the claim unfalsifiable.
    """
    assert "load_memory" in _memory_roster(monkeypatch, object())


def test_the_memory_tool_is_pod_conditional(monkeypatch) -> None:
    """A memory tool with no service behind it is a tool that always fails.

    `resolve_pod_memory_service` returns None on the hub by construction, so binding
    the tool unconditionally would make One offer to recall and then error — worse
    than not offering. The binding must sit behind the same two conditions the
    service itself checks.
    """
    assert "load_memory" not in _memory_roster(monkeypatch, None)


def test_the_write_is_guarded_so_a_memory_failure_cannot_lose_an_answer() -> None:
    """By the time the turn commits, the person already has their answer.

    Raising here would take a delivered answer away to report a bookkeeping problem.
    Memory must degrade to a memoryless turn, never to a failed one.
    """
    source = _TEXT_RUNTIME.read_text()
    index = source.find("add_session_to_memory")
    assert index != -1
    window = source[max(0, index - 700) : index + 500]
    assert "try:" in window and "except" in window, (
        "the memory write is unguarded — a storage hiccup would fail a turn whose "
        "answer was already produced"
    )


def test_the_write_happens_after_the_empty_response_guard() -> None:
    """A turn that produced nothing visible is not an interaction worth remembering.

    Writing it would fill an owner's sealed log with failures that never reached
    them, and those replay on every future cold start.
    """
    source = _TEXT_RUNTIME.read_text()
    empty_guard = source.find("OneTextEmptyResponseError(")
    write = source.find("add_session_to_memory")
    assert empty_guard != -1 and write != -1
    assert empty_guard < write, (
        "memory is written before the empty-response guard, so failed turns would be "
        "committed to the owner's durable log"
    )


def test_pod_sessions_are_keyed_by_the_agents_identity() -> None:
    """The live failure, pinned: pod memory is owner-scoped to the HusshID, and ADK
    hands the SESSION's user_id to `search_memory` -- so a pod session keyed by the
    person's Firebase uid trips the isolation guard on the very first recall
    (observed on the founder's pod, 2026-08-25: "this pod serves 'ha1_…', asked for
    'NH2O…'"). The runner therefore keys the session by `session_owner_id` when a
    pod supplies it, while STATE_USER_ID keeps carrying the person's uid to tools.
    """
    source = _TEXT_RUNTIME.read_text()
    assert 'session_key = str(session_owner_id or "").strip() or clean_user_id' in source
    assert source.count("user_id=session_key,") >= 3, (
        "create_session, run_async and the memory-commit get_session must all use "
        "the session key, or ADK loses the session / memory search gets the wrong owner"
    )
    assert "STATE_USER_ID: clean_user_id," in source, (
        "the person's uid must keep reaching tools via session state; only the "
        "session KEY changes on a pod"
    )


def test_the_pod_turn_passes_the_pods_own_identity() -> None:
    """The join, asserted at the caller: pod_turn reads the pod's own HUSSH_ID and
    hands it to the runner as the session owner. Remove either half and the pod is
    back to keying memory searches by the Firebase uid."""
    pod_turn = Path(__file__).resolve().parents[1] / "api" / "routes" / "one" / "pod_turn.py"
    source = pod_turn.read_text()
    assert '(os.environ.get("HUSSH_ID") or "").strip() or None' in source
    assert "session_owner_id=pod_own_id," in source


# -- the learning loop: the review is invoked by the runtime, and by nothing else ---

_MEMORY_REVIEW = _ONE_ADK / "memory_review.py"
_POD_MEMORY_ROUTE = Path(__file__).resolve().parents[1] / "api" / "routes" / "one" / "pod_memory.py"
_POD_SERVER = Path(__file__).resolve().parents[1] / "pod_server.py"


def _called_names(source: Path) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(ast.parse(source.read_text())):
        if isinstance(node, ast.Call):
            func = node.func
            name = getattr(func, "attr", None) or getattr(func, "id", None)
            if name:
                names.add(name)
    return names


def test_the_turn_catches_up_the_review_before_answering() -> None:
    """Decision 3 (2026-09-10): review on close plus catch-up on the next message.
    The catch-up is awaited inside the turn, before the runner starts, on the same
    model object; a runtime that resolves the review module but never awaits it
    is the "wired, never called" defect this file exists to catch."""
    assert "_catch_up_memory_review" in _awaited_method_names(_TEXT_RUNTIME) or (
        "_catch_up_memory_review" in _called_names(_TEXT_RUNTIME)
    )
    source = _TEXT_RUNTIME.read_text()
    catch_up = source.find("catch_up_review = await _catch_up_memory_review(")
    run_async = source.find("runner.run_async(")
    assert catch_up != -1 and run_async != -1
    assert catch_up < run_async, "the catch-up must land before the answer is generated"
    # The SAME model object, not a second _runtime_model call inside the review.
    assert "model=model_object," in source[catch_up : catch_up + 400]
    assert "run_memory_review" in _awaited_method_names(_TEXT_RUNTIME) or (
        "run_memory_review" in _called_names(_TEXT_RUNTIME)
    )


def test_the_review_agent_holds_only_its_four_typed_tools() -> None:
    """One stays the only routing head. The reviewer has no product roster."""
    source = _MEMORY_REVIEW.read_text()
    assert 'include_contents="none"' in source
    assert "memory_service=None" in source, "the review must not write raw transcript back"
    tools = (_ONE_ADK / "memory_review_tools.py").read_text()
    for name in ("def remember(", "def supersede(", "def forget(", "def propose_pkm_fact("):
        assert name in tools
    for forbidden in ("open_screen", "run_app_action", "ask_email_agent", "load_memory"):
        assert forbidden not in tools and forbidden not in source


def test_propose_pkm_fact_never_writes_pkm() -> None:
    """A proposal is a prompt directive the owner confirms; no PKM engine is touched."""
    tools = (_ONE_ADK / "memory_review_tools.py").read_text()
    review = _MEMORY_REVIEW.read_text()
    for name in ("commit_domain_mutation", "PodPkmStore", "pkm_sqlite_engine", "pod_pkm_resolver"):
        assert name not in tools and name not in review
    assert 'PKM_MEMORY_PROPOSAL_TYPE = "pkm_memory_proposal"' in tools


def test_the_close_route_is_mounted_and_reviews_on_the_conversations_model() -> None:
    route = _POD_MEMORY_ROUTE.read_text()
    assert "/conversation/{conversation_id}/close" in route
    assert "_validate_consent" in _called_names(_POD_MEMORY_ROUTE)
    assert "run_memory_review" in _awaited_method_names(_POD_MEMORY_ROUTE) or ("review(" in route)
    assert "_runtime_model" in route, "the close builds the model through the turn's own builder"
    server = _POD_SERVER.read_text()
    assert "pod_memory_router," in server


@pytest.mark.parametrize("status", ["completed", "locked_down", "budget_exhausted"])
async def test_tick_logs_only_job_outcomes(monkeypatch, caplog, status) -> None:
    from api.routes.one import pod_maintenance
    from hushh_mcp.services import scheduler_identity

    email = "scheduler@example.invalid"
    verify = Mock(return_value=SimpleNamespace(email=email))
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", verify)
    monkeypatch.setenv("HUSSH_POD_TICK_AUDIENCE", "tick-audience")
    monkeypatch.setenv("HUSSH_POD_TICK_ALLOWED_EMAILS", email)
    monkeypatch.setattr(
        pod_maintenance, "memory_bank_rebuild_job", AsyncMock(return_value={"outcome": "rebuilt"})
    )
    monkeypatch.setattr(pod_maintenance, "gmail_notification_job", AsyncMock(return_value={}))
    monkeypatch.setattr(
        pod_maintenance, "background_prep_job", AsyncMock(return_value={"status": status})
    )
    with caplog.at_level(logging.INFO, logger=pod_maintenance.logger.name):
        result = await pod_maintenance.pod_tick(request=None, authorization="Bearer test")

    verify.assert_called_once_with(
        authorization_header="Bearer test", audience="tick-audience", allowed_emails=(email,)
    )
    assert result["backgroundPrep"]["status"] == status
    assert [r.getMessage() for r in caplog.records if r.name == pod_maintenance.logger.name] == [
        f"pod_maintenance.tick memory_bank_rebuild=rebuilt background_prep={status}"
    ]


@pytest.mark.parametrize(
    ("error", "event"),
    [
        (TimeoutError, "pod_chat.catch_up_review_timeout timeout_s=55.0"),
        (RuntimeError, "pod_chat.catch_up_review_failed kind=RuntimeError"),
    ],
)
async def test_catch_up_diagnostics_exclude_owner(monkeypatch, caplog, error, event) -> None:
    from hushh_mcp.one_adk import pod_chat_memory, text_runtime

    context = SimpleNamespace(
        hushh_id="private-pod-id", owner="private-owner-id", require_access=AsyncMock()
    )
    review = AsyncMock(side_effect=error(context.owner))
    monkeypatch.setattr(text_runtime, "_catch_up_memory_review", review)
    memory = pod_chat_memory.PodChatMemory(context, object())
    with caplog.at_level(logging.INFO, logger=pod_chat_memory.logger.name):
        task = memory._schedule_catch_up_memory_review(model=None, provider="test", model_id="test")
        assert task is not None
        await task

    assert review.await_args.kwargs["session_owner_id"] == context.hushh_id
    assert task.get_name() == "pod_catch_up_review"
    assert [r.getMessage() for r in caplog.records if r.name == pod_chat_memory.logger.name] == [
        event
    ]
