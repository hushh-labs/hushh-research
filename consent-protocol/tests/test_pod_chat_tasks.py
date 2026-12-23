"""Private Pod task lifecycle against the encrypted log and the real ADK runner."""

import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionProjection,
    PodAdkSessionRepository,
)
from hushh_mcp.services import pod_chat_tasks as tasks
from hushh_mcp.services.pod_chat_task_journal import (
    Approve,
    ChatTaskProjection,
    Confirm,
    Control,
    Propose,
    Refused,
    Status,
    Steer,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from tests.helpers.chat_keys import bound_request_chat_key
from tests.test_one_external_read_boundary import _Model
from tests.test_pod_chat_inspection import APP, _message


@pytest.fixture
async def owner(tmp_path, monkeypatch):
    monkeypatch.setenv("ONE_CHAT_TASKS_ENABLED", "1")
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), b"k" * 32, owner_id="pod")
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=log)
    check = AsyncMock()
    sessions = EncryptedAdkSessionService(
        repository=PodAdkSessionRepository(projection=projection, require_access=check)
    )
    with bound_request_chat_key("owner"):
        for chat in ("A", "B"):
            session = Session(
                app_name=APP,
                user_id="owner",
                id=chat,
                state={"hussh:consent_invocations:bundle": ["shared"]},
                events=[
                    _message("first", "user", "question in " + chat),
                    _message("shared", "one", "hidden shared answer"),
                ],
            )
            assert await sessions.commit_complete_snapshot(session, create=True)
        yield SimpleNamespace(
            projection=projection,
            owner="owner",
            hushh_id="pod",
            sessions=sessions,
            require_access=check,
            log=log,
            claims={"scopes": ["pkm.read", "pod.act"]},
        )


def fixture_model(monkeypatch, sources):
    model = _Model(
        [
            [
                types.Part(
                    function_call=types.FunctionCall(
                        name="finish_task",
                        args={
                            "outcome": "answer",
                            "text": "private draft",
                            "source_message_ids": sources,
                        },
                    )
                )
            ]
        ]
    )
    monkeypatch.setattr(tasks, "owner_model", lambda _: model)
    return model


@pytest.mark.parametrize("scope", ["save_note", "read_chat", "create_task"])
async def test_confirm_owner_task_and_recover_receipts(owner, monkeypatch, scope):
    model = fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    command = Propose(
        **key,
        operation="propose",
        child_conversation_id="B",
        request="private request",
        scope=scope,
    )
    [proposal] = await service.execute(command)
    assert await service.execute(command) == [proposal]
    assert not model._advertised
    confirm = Confirm(**key, operation="confirm", revision=1)
    [answer] = await service.execute(confirm)
    assert answer.state in {"pending_review", "completed"}, answer
    assert model._advertised == [{"finish_task"}]
    assert "question in B" in model._user_texts[0]
    assert "hidden shared" not in model._user_texts[0]
    assert "question in A" not in model._user_texts[0]
    with pytest.raises(Refused):
        await service.execute(confirm)
    if scope != "read_chat":
        assert answer.pending_review.note == "private draft" and not answer.verified
        approval = Approve(
            **key,
            operation="approve",
            revision=answer.revision,
            proposal_id=answer.pending_review.proposal_id,
        )
        with pytest.raises(Refused):
            await service.execute(approval.model_copy(update={"proposal_id": "gchat_" + "x" * 32}))
        with monkeypatch.context() as ctx:
            ctx.setattr(owner, "claims", {"scopes": ["pkm.read"]})
            with pytest.raises(Refused):
                await service.execute(approval)
        [answer] = await service.execute(approval)
        with pytest.raises(Refused):
            await service.execute(approval)
    assert answer.verified and answer.state == "completed" and answer.result == "private draft"
    owner.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
    restarted = tasks.ChatTasks(owner, "A")
    assert await restarted.execute(
        Control(**key, operation="reconcile", revision=answer.revision)
    ) == [answer]
    assert await restarted.execute(Status(operation="status", conversation_id="A")) == [answer]
    rows = await owner.log.replay()
    if scope == "create_task":
        assert len([row for row in rows if row["kind"] == "pod_tasks_v1"]) == 1
        assert (await restarted.personal.get_task("owner", answer.effect_id))[
            "title"
        ] == "private draft"
        assert await restarted.personal.get_task("foreign", answer.effect_id) is None
    assert "private draft" not in json.dumps([row for row in rows if row["kind"] != "pod_tasks_v1"])
    for chat in ("A", "B"):
        session = await restarted.session(chat)
        events = [e for e in session.events if e.id.startswith("task-")]
        assert len(events) == 1 and events[0].content is None


@pytest.mark.parametrize("interrupted_chat", ["A", "B"])
@pytest.mark.parametrize("restart", [False, True])
async def test_repair_interrupted_receipts_without_repeating_effect(
    owner, monkeypatch, interrupted_chat, restart
):
    model = fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    await service.execute(
        Propose(
            **key,
            operation="propose",
            request="Plan",
            scope="create_task",
            child_conversation_id="B",
        )
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    approve = Approve(
        **key,
        operation="approve",
        revision=review.revision,
        proposal_id=review.pending_review.proposal_id,
    )
    append = owner.sessions.append_event_once

    async def interrupted(**kwargs):
        if kwargs["session_id"] == interrupted_chat:
            raise OSError("receipt interrupted")
        return await append(**kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(owner.sessions, "append_event_once", interrupted)
        with pytest.raises(OSError, match="receipt interrupted"):
            await service.execute(approve)

    if restart:
        owner.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
        owner.sessions = EncryptedAdkSessionService(
            repository=PodAdkSessionRepository(
                projection=owner.projection, require_access=owner.require_access
            )
        )
        service = tasks.ChatTasks(owner, "A")

    async def receipts(chat):
        return [e for e in (await service.session(chat)).events if e.id.startswith("task-")]

    [done] = await service.execute(Status(operation="status", conversation_id="A"))
    assert done.state == "completed" and done.verified and done.effect_id
    assert len(await receipts("A")) == (0 if interrupted_chat == "A" else 1)
    assert not await receipts("B")
    with pytest.raises(Refused):
        await service.execute(Control(**key, operation="reconcile", revision=review.revision))
    create = AsyncMock()
    monkeypatch.setattr(tasks.PodCommitLogTasksStore, "create_task", create)
    repair = Control(**key, operation="reconcile", revision=done.revision)
    assert await service.execute(repair) == [done]
    assert await service.execute(repair) == [done]
    create.assert_not_awaited()
    assert model._advertised == [{"finish_task"}]
    assert len([r for r in await owner.log.replay() if r["kind"] == "pod_tasks_v1"]) == 1
    for chat in ("A", "B"):
        [event] = await receipts(chat)
        assert (
            event.content is None
            and event.custom_metadata["chat_task"]["revision"] == done.revision
        )


async def test_owner_app_route_strict_control_no_secret_echo(owner):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from api.routes.one.pod_chat_tasks import command_owner_context, router

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[command_owner_context] = lambda: owner
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        path = "/api/one/pod/chat-tasks"
        key = dict(conversation_id="A", task_id=str(uuid4()))
        invalid = await client.post(
            path,
            json=dict(
                **key,
                operation="confirm",
                revision=1,
                owner_id="foreign",
                runtimeCredential="secret-value",
            ),
        )
        assert invalid.status_code == 422 and "secret-value" not in invalid.text
        assert invalid.headers["cache-control"] == "no-store"
        proposal = await client.post(
            path,
            json=dict(**key, operation="propose", request="Draft a plan", child_title="Spring"),
        )
        assert proposal.status_code == 200, proposal.text
        assert proposal.json()["tasks"][0]["new_chat"]
        assert proposal.json()["tasks"][0]["child_title"] == "Spring"
        override = await client.post(
            path, json=dict(**key, operation="confirm", revision=1, child_title="Override")
        )
        assert override.status_code == 422
        stale = await client.post(path, json=dict(**key, operation="cancel", revision=2))
        assert stale.status_code == 409
        cancelled = await client.post(path, json=dict(**key, operation="cancel", revision=1))
        assert cancelled.json()["tasks"][0]["state"] == "cancelled"
        assert (
            await owner.sessions.get_session(
                app_name=APP,
                user_id="owner",
                session_id=proposal.json()["tasks"][0]["child_conversation_id"],
            )
            is None
        )


async def test_inflight_steering_fences_old_attempt_then_cancel(owner, monkeypatch):
    import asyncio

    fixture_model(monkeypatch, [])
    entered = asyncio.Event()
    release = asyncio.Event()

    async def blocked(**kwargs):
        entered.set()
        await release.wait()
        await kwargs["check"]()
        pytest.fail("Late result should be fenced")

    monkeypatch.setattr(tasks, "run_chat_task", blocked)
    key = dict(conversation_id="A", task_id=uuid4())
    service = tasks.ChatTasks(owner, "A")
    [proposal] = await service.execute(Propose(**key, operation="propose", request="Draft a plan"))
    first = asyncio.create_task(service.execute(Confirm(**key, operation="confirm", revision=1)))
    other = tasks.ChatTasks(owner, "A")
    try:
        await asyncio.wait_for(entered.wait(), 3)
        [active] = await other.execute(Status(operation="status", conversation_id="A"))
        assert active.state == "running" and active.attempt == 1
        assert (await other.session(proposal.child_conversation_id)).state[
            "hussh:chat_task_id"
        ] == str(proposal.task_id)
        [steered] = await other.execute(
            Steer(**key, operation="steer", revision=active.revision, request="Make it short")
        )
        assert steered.state == "proposed" and steered.request == "Make it short"
    finally:
        release.set()
        with pytest.raises(Refused):
            await first
    [cancelled] = await other.execute(Control(**key, operation="cancel", revision=steered.revision))
    assert cancelled.state == "cancelled" and not cancelled.verified
    with pytest.raises(Refused):
        await other.execute(Confirm(**key, operation="confirm", revision=cancelled.revision))


@pytest.mark.parametrize("scope", ["save_note", "create_task"])
async def test_gateway_lost_response_reconciles_without_dispatch(owner, monkeypatch, scope):
    fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    await service.execute(
        Propose(**key, operation="propose", request="Note", child_conversation_id="B", scope=scope)
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    port, method = (
        (service.proposals, "save_checkpoint_note")
        if scope == "save_note"
        else (tasks.PodCommitLogTasksStore, "create_task")
    )
    save = getattr(port, method)

    async def lost_response(*args, **kwargs):
        assert await save(*args, **kwargs)
        raise TimeoutError

    monkeypatch.setattr(port, method, lost_response)
    [unknown] = await service.execute(
        Approve(
            **key,
            operation="approve",
            proposal_id=review.pending_review.proposal_id,
            revision=review.revision,
        )
    )
    assert unknown.state == "unknown" and not unknown.verified
    owner.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
    restarted = tasks.ChatTasks(owner, "A")
    [verified] = await restarted.execute(
        Control(**key, operation="reconcile", revision=unknown.revision)
    )
    assert verified.verified and verified.result == "private draft"
    kind = "pod_action_proposal_settled_v1" if scope == "save_note" else "pod_tasks_v1"
    assert sum(row["kind"] == kind for row in await owner.log.replay()) == 1


async def test_expiry_foreign_owner_and_invalid_source(owner, monkeypatch):
    from hushh_mcp.services import pod_chat_task_journal as journal

    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    for child in ("A", "missing"):
        with pytest.raises(Refused):
            await service.execute(
                Propose(**key, operation="propose", request="Read", child_conversation_id=child)
            )
    [proposal] = await service.execute(
        Propose(**key, operation="propose", request="Read", child_conversation_id="B")
    )
    with monkeypatch.context() as ctx:
        ctx.setattr(journal, "now_ms", lambda: proposal.expires_at_ms)
        with pytest.raises(Refused):
            await service.execute(Confirm(**key, operation="confirm", revision=1))
        [expired] = await service.execute(Status(operation="status", conversation_id="A"))
        assert expired.state == "expired"
    with monkeypatch.context() as ctx:
        ctx.setattr(owner, "owner", "foreign")
        with pytest.raises((Refused, PermissionError, RuntimeError)):
            await service.execute(Status(operation="status", conversation_id="A"))
    fixture_model(monkeypatch, ["shared-one"])
    [failed] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    assert failed.state == "failed" and not failed.verified and not failed.result


async def test_parent_adk_proposes_only_and_cannot_propose_after_inspection(owner, monkeypatch):
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService

    from hushh_mcp.one_adk import agent_tree, queued_input
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.pod_chat_tools import PodChatSessionAccess, pod_chat_session_scope
    from tests.test_pod_chat_inspection import _context

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSHH_ONE_TOOL_SCOPING_ENABLED", "1")

    def call(name, **args):
        return types.Part(function_call=types.FunctionCall(name=name, args=args))

    proposal = call(
        "propose_chat_task", request="Prepare a plan", scope="read_chat", child_conversation_id="B"
    )
    model = _Model(
        [
            [call("inspect_chat", conversation_id="B", view="messages")],
            [proposal],
            [types.Part(text="Please confirm the destination.")],
            [proposal],
            [types.Part(text="Review your chat task.")],
        ]
    )
    agent = agent_tree.build_one_text_agent(model=model, include_client_receipt_tools=False)
    agent.instruction = "Fixture root."
    identity = dict(user_id="owner", session_id="A")
    sessions = InMemorySessionService()
    await sessions.create_session(app_name=APP, **identity)
    access = PodChatSessionAccess(
        "owner",
        owner.sessions,
        owner.require_access,
        propose_task=lambda **kw: PodChatContext._propose_task(owner, **kw),
    )
    async with Runner(agent=agent, app_name=APP, session_service=sessions) as runner:
        with pod_chat_session_scope(access):
            for run_id, prompt in (("run-1", "Read B"), ("run-2", "Please delegate to B")):
                async with queued_input.run_scope("owner", "A", run_id, accepting=False) as run:
                    try:
                        events = [
                            e
                            async for e in runner.run_async(
                                **identity,
                                new_message=types.Content(
                                    role="user", parts=[types.Part(text=prompt)]
                                ),
                                state_delta=_context().state,
                            )
                        ]
                    finally:
                        queued_input.settle(run)
                replies = {r.name: r.response for e in events for r in e.get_function_responses()}
                assert "propose_chat_task" in model._advertised[0]
                assert replies["propose_chat_task"]["status"] == (
                    "blocked" if run_id == "run-1" else "proposed"
                ), replies
    [task] = await tasks.ChatTasks(owner, "A").execute(
        Status(operation="status", conversation_id="A")
    )
    assert task.state == "proposed" and task.attempt == 0 and not task.verified


async def test_worker_loss_and_rollout_gate(owner, monkeypatch):
    from hushh_mcp.services import pod_chat_task_journal as journal

    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    command = Propose(**key, operation="propose", request="Plan", child_conversation_id="B")
    monkeypatch.delenv("ONE_CHAT_TASKS_ENABLED")
    for env in ("uat", "production"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", env)
        with pytest.raises(Refused):
            await service.execute(command)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    [task] = await service.execute(command)
    await service.log.advance(task, state="running", attempt=1, lease_until_ms=journal.now_ms() - 1)
    owner.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
    restarted = tasks.ChatTasks(owner, "A")
    [unknown] = await restarted.execute(Status(operation="status", conversation_id="A"))
    assert unknown.state == "unknown" and not unknown.verified
    with pytest.raises(Refused):
        await restarted.execute(Confirm(**key, operation="confirm", revision=unknown.revision))
    [failed] = await restarted.execute(
        Control(**key, operation="reconcile", revision=unknown.revision)
    )
    assert failed.state == "failed" and failed.attempt == 1 and not failed.verified


async def test_two_concurrent_approvals_have_one_effect(owner, monkeypatch):
    import asyncio

    fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    await service.execute(
        Propose(
            **key,
            operation="propose",
            request="Plan",
            child_conversation_id="B",
            scope="create_task",
        )
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    approval = Approve(
        **key,
        operation="approve",
        revision=review.revision,
        proposal_id=review.pending_review.proposal_id,
    )
    results = await asyncio.gather(
        *(tasks.ChatTasks(owner, "A").execute(approval) for _ in range(2)), return_exceptions=True
    )
    assert sum(isinstance(value, Refused) for value in results) == 1
    assert sum(isinstance(value, list) and value[0].verified for value in results) == 1
    assert sum(row["kind"] == "pod_tasks_v1" for row in await owner.log.replay()) == 1


async def test_parallel_children_reserve_slots_without_blocking_stop_or_status(owner, monkeypatch):
    import asyncio

    from hushh_mcp.services.pod_chat_task_journal import Busy

    fixture_model(monkeypatch, [])
    active = set()
    entered = asyncio.Event()
    stopped = asyncio.Event()

    async def blocked(**kwargs):
        active.add(kwargs["request"])
        if len(active) == 2:
            entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            active.discard(kwargs["request"])
            stopped.set()

    monkeypatch.setattr(tasks, "run_chat_task", blocked)
    owner.projection.chat_tasks.capacity = 2
    service = tasks.ChatTasks(owner, "A")
    keys = [dict(conversation_id="A", task_id=uuid4()) for _ in range(3)]
    for index, key in enumerate(keys):
        await service.execute(Propose(**key, operation="propose", request=str(index)))

    def confirm(index):
        return service.execute(Confirm(**keys[index], operation="confirm", revision=1))

    running = [asyncio.create_task(confirm(i)) for i in (0, 1)]
    try:
        await asyncio.wait_for(entered.wait(), 3)
        with pytest.raises(Busy):
            await confirm(2)
        snapshot = await service.execute(Status(operation="status", conversation_id="A"))
        assert sorted(t.state for t in snapshot) == ["proposed", "running", "running"]
        [cancelled] = await service.execute(Control(**keys[0], operation="cancel", revision=2))
        assert cancelled.state == "cancelled"
        await asyncio.wait_for(stopped.wait(), 3)
        with pytest.raises(Refused):
            await running[0]
        assert active == {"1"}
        assert len(owner.projection.chat_tasks.active) == 1
    finally:
        for child in running:
            child.cancel()
        await asyncio.gather(*running, return_exceptions=True)
    assert not owner.projection.chat_tasks.active


@pytest.mark.parametrize("configured,capacity", [("invalid", 0), ("-1", 0), ("0", 0), ("1", 1)])
def test_pod_task_capacity(monkeypatch, configured, capacity):
    monkeypatch.setenv("ONE_CHAT_TASKS_MAX_ACTIVE", configured)
    assert ChatTaskProjection().capacity == capacity


async def test_reviewed_new_chat_title_is_sealed_and_never_reapplied(owner, monkeypatch):
    from pydantic import ValidationError

    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    fixture_model(monkeypatch, [])
    for bad in ("   ", "A\nB", "A" * 161):
        with pytest.raises(ValidationError):
            Propose(**key, operation="propose", request="Plan", child_title=bad)
    command = Propose(**key, operation="propose", request="Plan", child_title="  Project Harbor  ")
    with pytest.raises(Refused):
        await service.execute(command.model_copy(update={"child_conversation_id": "B"}))
    [proposal] = await service.execute(command)
    assert proposal.public()["child_title"] == "Project Harbor"
    with pytest.raises(Refused):
        await service.execute(command.model_copy(update={"child_title": "Another project"}))
    scope = dict(app_name=APP, user_id="owner", session_id=proposal.child_conversation_id)
    assert await owner.sessions.get_session(**scope) is None
    owner.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
    restarted = tasks.ChatTasks(owner, "A")
    assert await restarted.execute(command) == [proposal]
    [completed] = await restarted.execute(Confirm(**key, operation="confirm", revision=1))
    assert completed.verified
    assert (await owner.sessions.get_session(**scope)).state[
        "hussh:thread_title"
    ] == "Project Harbor"
    assert "Project Harbor" not in json.dumps(await owner.log.replay())
    await owner.sessions.set_title(**scope, title="Final label")
    assert await restarted.execute(command) == [completed]
    assert (await owner.sessions.get_session(**scope)).state["hussh:thread_title"] == "Final label"


async def test_reconfirm_new_chat_never_inherits_later_messages(owner, monkeypatch):
    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    fixture_model(monkeypatch, [])
    [proposal] = await service.execute(
        Propose(**key, operation="propose", request="Make a note", scope="save_note")
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    child = await service.session(proposal.child_conversation_id)
    await owner.sessions.append_event(child, _message("later", "user", "private unrelated answer"))
    current = await service.session(proposal.child_conversation_id)
    assert "private unrelated answer" in str(tasks._excerpts(current, None))
    [revised] = await service.execute(
        Steer(**key, operation="steer", revision=review.revision, request="Make a shorter note")
    )
    model = fixture_model(monkeypatch, [])
    [again] = await service.execute(Confirm(**key, operation="confirm", revision=revised.revision))
    assert again.state == "pending_review"
    assert "private unrelated answer" not in model._user_texts[0]


@pytest.mark.parametrize("operation", ["cancel", "reconcile"])
async def test_terminal_receipt_before_child_creation(owner, operation):
    from hushh_mcp.services.pod_chat_task_journal import now_ms

    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    [task] = await service.execute(Propose(**key, operation="propose", request="Draft"))
    lease = now_ms() + (60000 if operation == "cancel" else -1000)
    running = await service.log.advance(task, state="running", attempt=1, lease_until_ms=lease)
    [terminal] = await service.execute(
        Control(**key, operation=operation, revision=running.revision)
    )
    assert terminal.state == ("cancelled" if operation == "cancel" else "failed")
    assert await service.execute(
        Control(**key, operation="reconcile", revision=terminal.revision)
    ) == [terminal]
    assert (
        await owner.sessions.get_session(
            app_name=APP, user_id="owner", session_id=task.child_conversation_id
        )
        is None
    )
    events = (await service.session("A")).events
    assert len([e for e in events if e.id.startswith("task-")]) == 1


async def test_cancel_after_child_was_deleted(owner, monkeypatch):
    fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(task_id=uuid4(), conversation_id="A")
    await service.execute(
        Propose(
            **key, operation="propose", request="Plan", scope="save_note", child_conversation_id="B"
        )
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    await owner.sessions.delete_session(app_name=APP, user_id="owner", session_id="B")
    [stopped] = await service.execute(Control(**key, operation="cancel", revision=review.revision))
    assert stopped.state == "cancelled"
    assert await service.execute(
        Control(**key, operation="reconcile", revision=stopped.revision)
    ) == [stopped]
    assert await owner.sessions.get_session(app_name=APP, user_id="owner", session_id="B") is None


@pytest.mark.parametrize("scope", [None, {}, [], "unrecognized"])
def test_history_omits_malformed_or_unknown_completion_scope(scope):
    from hushh_mcp.one_adk.chat_task import receipt_text

    event = SimpleNamespace(
        content=None,
        author="one",
        id="task-sample-3",
        invocation_id="task-sample-3",
        custom_metadata={
            "chat_task": {
                "conversation_id": "parent",
                "task_id": "sample",
                "revision": 3,
                "state": "completed",
                "verified": True,
                "scope": scope,
            }
        },
    )
    assert receipt_text(event, "parent") == ""


async def _review_personal(owner, monkeypatch):
    fixture_model(monkeypatch, ["first-user"])
    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    await service.execute(
        Propose(
            **key,
            operation="propose",
            request="Plan",
            child_conversation_id="B",
            scope="create_task",
        )
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    return service, Approve(
        **key,
        operation="approve",
        revision=review.revision,
        proposal_id=review.pending_review.proposal_id,
    )


async def _expired_approval(owner, monkeypatch):
    from hushh_mcp.services import pod_chat_task_journal as journal

    later = journal.now_ms() + 31000
    monkeypatch.setattr(journal, "now_ms", lambda: later)
    restarted = SimpleNamespace(**vars(owner))
    restarted.projection = PodAdkSessionProjection(owner_id="owner", hushh_id="pod", log=owner.log)
    recovery = tasks.ChatTasks(restarted, "A")
    [unknown] = await recovery.execute(Status(operation="status", conversation_id="A"))
    assert unknown.state == "unknown" and not unknown.verified
    return recovery, Control(
        conversation_id="A",
        task_id=unknown.task_id,
        operation="reconcile",
        revision=unknown.revision,
    )


@pytest.mark.parametrize("boundary", ["before_claim", "after_claim", "after_effect", "removed"])
async def test_personal_crash_boundaries(owner, monkeypatch, boundary):
    import asyncio

    service, approval = await _review_personal(owner, monkeypatch)
    append = owner.log.append

    async def interrupt(kind, payload, **kwargs):
        claim = kind == "pod_action_proposal_settled_v1" and payload["status"] == "executing"
        if claim and boundary == "before_claim":
            raise asyncio.CancelledError
        result = await append(kind, payload, **kwargs)
        if (claim and boundary == "after_claim") or (
            kind == "pod_tasks_v1" and boundary in {"after_effect", "removed"}
        ):
            raise asyncio.CancelledError
        return result

    with monkeypatch.context() as ctx:
        ctx.setattr(owner.log, "append", interrupt)
        with pytest.raises(asyncio.CancelledError):
            await service.execute(approval)
    recovery, command = await _expired_approval(owner, monkeypatch)
    if boundary == "removed":
        effect_id = tasks.reviewed_task_id(approval.proposal_id)
        assert await recovery.personal.remove_task("owner", effect_id)
        [unresolved] = await recovery.execute(command)
        assert unresolved.state == "unknown" and not unresolved.verified
        assert await recovery.personal.get_task("owner", effect_id) is None
        return

    [result] = await recovery.execute(command)
    created = boundary == "after_effect"
    assert result.state == ("completed" if created else "failed")
    assert result.verified is created and result.pending_review is None
    assert bool(result.effect_id) is created
    with pytest.raises(Refused):
        await recovery.execute(approval)
    assert sum(r["kind"] == "pod_tasks_v1" for r in await owner.log.replay()) == int(created)


@pytest.mark.parametrize("writer_wins", [True, False])
async def test_personal_recovery_fences_delayed_append(owner, monkeypatch, writer_wins):
    import asyncio

    service, approval = await _review_personal(owner, monkeypatch)
    append = owner.log.append
    waiting, resume = asyncio.Event(), asyncio.Event()

    async def delay(kind, payload, **kwargs):
        if kind == "pod_tasks_v1":
            waiting.set()
            await resume.wait()
        return await append(kind, payload, **kwargs)

    monkeypatch.setattr(owner.log, "append", delay)
    writer = asyncio.create_task(service.execute(approval))
    try:
        await asyncio.wait_for(waiting.wait(), timeout=5)
        recovery, command = await _expired_approval(owner, monkeypatch)
        if writer_wins:
            # Pause recovery after it observed absence but before it can publish failure.
            put = recovery.log.put

            async def race(*args, **kwargs):
                resume.set()
                await asyncio.gather(writer, return_exceptions=True)
                return await put(*args, **kwargs)

            with monkeypatch.context() as ctx:
                ctx.setattr(recovery.log, "put", race)
                with pytest.raises(Refused):
                    await recovery.execute(command)
        [result] = await recovery.execute(command)
    finally:
        resume.set()
        outcome = await asyncio.gather(writer, return_exceptions=True)
    assert sum(r["kind"] == "pod_tasks_v1" for r in await owner.log.replay()) == int(writer_wins)
    assert result.state == ("completed" if writer_wins else "failed")
    assert result.verified is writer_wins
    assert isinstance(outcome[0], Refused)


@pytest.mark.parametrize("legacy", [True, False])
async def test_personal_recovery_requires_authoritative_absence(owner, monkeypatch, legacy):
    service, _ = await _review_personal(owner, monkeypatch)
    status = Status(operation="status", conversation_id="A")
    [review] = await service.execute(status)
    await service.log.advance(review, state="saving", lease_until_ms=1, fenced_create=not legacy)
    recovery, command = await _expired_approval(owner, monkeypatch)
    if legacy:
        [outcome] = await recovery.execute(command)
        assert outcome.state == "unknown"
    else:
        with monkeypatch.context() as ctx:
            ctx.setattr(recovery.personal, "get_task", AsyncMock(return_value=None))
            fold = owner.log.fold_since

            async def unreadable_history(cursor, visit):
                if cursor is None:  # only the complete read that could prove absence
                    raise TimeoutError
                return await fold(cursor, visit)

            ctx.setattr(owner.log, "fold_since", unreadable_history)
            with pytest.raises(TimeoutError):
                await recovery.execute(command)
    [unresolved] = await recovery.execute(status)
    assert unresolved.state == "unknown" and not unresolved.verified
    assert unresolved.revision == command.revision
    assert "fenced_create" not in unresolved.public()
    assert not any(row["kind"] == "pod_tasks_v1" for row in await owner.log.replay())


async def test_personal_recovery_reads_a_history_longer_than_the_replay_limit(owner, monkeypatch):
    service, _ = await _review_personal(owner, monkeypatch)
    [review] = await service.execute(Status(operation="status", conversation_id="A"))
    await service.log.advance(review, state="saving", lease_until_ms=1, fenced_create=True)
    recovery, command = await _expired_approval(owner, monkeypatch)
    # One byte stands in for a history far longer than the bounded replay allows.
    monkeypatch.setitem(type(owner.log).replay_since.__kwdefaults__, "max_bytes", 1)
    [outcome] = await recovery.execute(command)
    assert outcome.state == "failed" and not outcome.verified


@pytest.mark.parametrize("recover", [False, True])
async def test_personal_removal_after_read(owner, monkeypatch, recover):
    import asyncio

    service, command = await _review_personal(owner, monkeypatch)
    effect_id = tasks.reviewed_task_id(command.proposal_id)
    if recover:
        with monkeypatch.context() as ctx:
            ctx.setattr(service.personal, "get_task", AsyncMock(side_effect=asyncio.CancelledError))
            with pytest.raises(asyncio.CancelledError):
                await service.execute(command)
        service, command = await _expired_approval(owner, monkeypatch)

    get = service.personal.get_task

    async def remove_after_read(owner_id, task_id):
        row = await get(owner_id, task_id)
        assert row and task_id == effect_id
        assert await service.personal.remove_task(owner_id, task_id)
        return row

    monkeypatch.setattr(service.personal, "get_task", remove_after_read)
    if recover:
        with pytest.raises(Refused):
            await service.execute(command)
    else:
        [result] = await service.execute(command)
        assert result.state == "unknown"
    [current] = await service.execute(Status(operation="status", conversation_id="A"))
    assert current.state == "unknown" and not current.verified and not current.effect_id
    assert await get("owner", effect_id) is None


@pytest.mark.parametrize("hidden", [False, True])
async def test_existing_confirm_requires_visible_history(owner, monkeypatch, hidden):
    child = Session(
        app_name=APP,
        user_id="owner",
        id="empty",
        state={"hussh:consent_invocations:bundle": ["shared"]},
        events=[_message("shared", "one", "private")] if hidden else [],
    )
    assert await owner.sessions.commit_complete_snapshot(child, create=True)
    service = tasks.ChatTasks(owner, "A")
    key = dict(conversation_id="A", task_id=uuid4())
    model = fixture_model(monkeypatch, [])
    await service.execute(
        Propose(**key, operation="propose", request="Read", child_conversation_id="empty")
    )
    [result] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    assert not model._user_texts
    assert result.state == "failed" and not result.verified and not result.pending_review


async def _review_note(service, monkeypatch, new_chat):
    fixture_model(monkeypatch, [] if new_chat else ["first-user"])
    key = dict(conversation_id="A", task_id=uuid4())
    await service.execute(
        Propose(
            **key,
            operation="propose",
            request="Plan",
            child_conversation_id=None if new_chat else "B",
            scope="save_note",
        )
    )
    [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
    return key, review


@pytest.mark.parametrize(
    ("new_chat", "sources"),
    [
        (False, []),
        (False, ["first-user", "first-user"]),
        (False, ["shared-one"]),
        (False, ["parent-only-user"]),
        (True, ["first-user"]),
    ],
)
async def test_approval_rejects_invalid_sources(owner, monkeypatch, new_chat, sources):
    service = tasks.ChatTasks(owner, "A")
    parent = await service.session("A")
    await owner.sessions.append_event(parent, _message("parent-only", "user", "Parent"))
    key, review = await _review_note(service, monkeypatch, new_chat)
    invalid = await service.log.advance(review, source_message_ids=sources)
    with pytest.raises(Refused):
        await service.execute(
            Approve(
                **key,
                operation="approve",
                revision=invalid.revision,
                proposal_id=invalid.pending_review.proposal_id,
            )
        )
    assert await service.execute(Status(operation="status", conversation_id="A")) == [invalid]


@pytest.mark.parametrize("new_chat", [True, False])
async def test_approval_preserves_reviewed_sources_after_later_turns(owner, monkeypatch, new_chat):
    service = tasks.ChatTasks(owner, "A")
    sources = [] if new_chat else ["first-user"]
    key, review = await _review_note(service, monkeypatch, new_chat)
    child = await service.session(review.child_conversation_id)
    for i in range(7):
        await owner.sessions.append_event(child, _message(f"later{i}", "user", "Later"))
    current = await service.session(review.child_conversation_id)
    assert "first-user" not in str(tasks._excerpts(current, None))
    [saved] = await service.execute(
        Approve(
            **key,
            operation="approve",
            revision=review.revision,
            proposal_id=review.pending_review.proposal_id,
        )
    )
    assert saved.state == "completed" and saved.verified and saved.source_message_ids == sources


async def test_a_task_never_reads_or_saves_what_the_owner_deleted(owner, monkeypatch):
    from hushh_mcp.services import pod_memory_document as memory

    child = await tasks.ChatTasks(owner, "A").session("B")
    await owner.sessions.append_event(
        child, _message("later", "user", "Zephyrine launches Tuesday")
    )

    def delete(fact):
        fence = memory._compute_next_deletion_fence(
            hushh_id="pod",
            owner_user_id="owner",
            previous_record={"markdown": f"- {fact}"},
            next_markdown=None,
        )
        memory._cache_deletion_fence(fence)

    service = tasks.ChatTasks(owner, "A")
    try:
        delete("Zephyrine launches Tuesday")
        model = fixture_model(monkeypatch, ["first-user"])
        key = dict(task_id=uuid4(), conversation_id="A")
        await service.execute(
            Propose(
                **key,
                operation="propose",
                child_conversation_id="B",
                request="private request",
                scope="save_note",
            )
        )
        # While the deletions cannot be read the task waits, and the owner can confirm it again.
        known = memory.get_cached_deletion_fence(owner_user_id="owner")
        memory._cache_deletion_fence(replace(known, unreadable=True))
        with pytest.raises(Refused):
            await service.execute(Confirm(**key, operation="confirm", revision=1))
        assert not model._user_texts
        memory._cache_deletion_fence(known)
        [review] = await service.execute(Confirm(**key, operation="confirm", revision=1))
        assert "question in B" in model._user_texts[0]
        assert "Zephyrine" not in model._user_texts[0]
        # Its source is deleted between the review and the approval.
        delete("question in B")
        with pytest.raises(Refused):
            await service.execute(
                Approve(
                    **key,
                    operation="approve",
                    revision=review.revision,
                    proposal_id=review.pending_review.proposal_id,
                )
            )
    finally:
        memory.clear_deletion_fence_cache()


async def test_exact_task_lookup_reads_only_requested_owner_row_after_history_limit(
    owner, monkeypatch
):
    service = tasks.ChatTasks(owner, "A")
    ids = [uuid4() for _ in range(51)]
    for key in ids:
        row = tasks.Task(
            operation="propose",
            conversation_id="A",
            task_id=key,
            request="Plan",
            owner_id=owner.owner,
            pod_id=owner.hushh_id,
            child_conversation_id="B",
            new_chat=False,
            expires_at_ms=0,
            state="cancelled",
        )
        await service.log.put(row)
    status = Status(operation="status", conversation_id="A")
    recent = await service.execute(status)
    assert len(recent) == 50 and ids[0] not in {row.task_id for row in recent}
    read = Mock(wraps=service.log.open)
    monkeypatch.setattr(service.log, "open", read)
    [earlier] = await service.execute(status.model_copy(update={"task_id": ids[0]}))
    assert earlier.task_id == ids[0] and read.call_count == 1
    with pytest.raises(Refused):
        await service.execute(status.model_copy(update={"task_id": uuid4()}))
    with pytest.raises(Refused):
        await tasks.ChatTasks(owner, "B").execute(
            Status(operation="status", conversation_id="B", task_id=ids[0])
        )
