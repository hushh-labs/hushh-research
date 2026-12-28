"""Actual registered One capability and sealed scheduler; scripted provider only."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.runtime_providers.model_catalog import text_model_label
from hushh_mcp.services.pod_scheduled_model import ScheduledModel
from hushh_mcp.services.pod_scheduled_one import ScheduledOneTask
from tests.test_adk_specialist_chat_services import _ScriptedModel
from tests.test_mcp_review_service import harness as harness
from tests.test_pod_scheduled_authority import admitted_task as admitted_task
from tests.test_pod_scheduled_authority import hub_key as hub_key
from tests.test_pod_scheduled_continuation_postgres import (
    _actual_one_catalog,
)
from tests.test_pod_scheduled_continuation_postgres import (
    checkpoint_task as checkpoint_task,
)
from tests.test_pod_scheduled_continuation_postgres import (
    db as db,
)
from tests.test_pod_scheduled_continuation_postgres import (
    pg as pg,
)
from tests.test_pod_scheduled_continuation_postgres import (
    task_hub as task_hub,
)
from tests.test_pod_scheduled_tasks import schedule_request


@pytest.fixture
def one_scheduler(admitted_task, monkeypatch):
    from hushh_mcp import runtime_settings
    from hushh_mcp.one_adk import agent_tree, pod_custody_mcp
    from hushh_mcp.services import pod_memory_service, pod_owner_cloud

    task = admitted_task
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "synthetic-owner-project")
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv(
        "HUSSH_POD_KMS_KEY",
        "projects/synthetic-owner-project/locations/global/keyRings/owner/cryptoKeys/pod",
    )
    monkeypatch.delenv("HUSSH_POD_KEY_VAULT_KEY", raising=False)
    monkeypatch.delenv("HUSSH_POD_DEV_INFERENCE_BRIDGE_JSON", raising=False)
    monkeypatch.delenv("AZURE_OPENAI_ENDPOINT", raising=False)
    monkeypatch.delenv("AZURE_OPENAI_DEPLOYMENT", raising=False)
    monkeypatch.setattr(pod_owner_cloud, "owner_cloud_agent", lambda: True)
    monkeypatch.setattr(runtime_settings, "pod_user_adc_enabled", lambda: True)
    monkeypatch.setattr(agent_tree, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_memory_service, "resolve_pod_memory_service", lambda: None)
    monkeypatch.setattr(pod_custody_mcp, "custody_configurations", AsyncMock(return_value=[]))
    monkeypatch.setattr(pod_custody_mcp, "custody_configuration_admissions", lambda _: {})
    cap = ScheduledOneTask(task.invocation.grants, task.world.log, task.authority.require_held)
    task.runtime.capabilities["agent_one.execute_task.v1"] = cap
    permit = SimpleNamespace(release=AsyncMock())
    task.runtime.admission = SimpleNamespace(acquire_turn=AsyncMock(return_value=permit))
    task.runtime.runner.admission = task.runtime.admission
    return SimpleNamespace(task=task, cap=cap, permit=permit)


async def _create(world, **overrides):
    task = world.task
    created = await task.runtime.create(
        schedule_request(
            **{
                "request_id": "actual-one-task",
                "capability": "agent_one.execute_task.v1",
                "parameters": {"goal": "Complete this synthetic task."},
                "first_run_at": task.clock[0] + 1,
                "authorization_expires_at": task.clock[0] + 500,
                **overrides,
            }
        ),
        grant={"subject_id": task.subject.subject_id, "version": 1},
    )
    task.clock[0] += 2
    return created, task.runtime.delivery.offer.call_args.args[:3]


@pytest.mark.parametrize("outcome,state", [("completed", "completed"), ("blocked", "needs_review")])
async def test_actual_one_task_claim_runs_to_native_terminal_once(
    one_scheduler, monkeypatch, outcome, state
):
    world = one_scheduler
    model = _ScriptedModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={
                                    "outcome": outcome,
                                    "summary": "Synthetic task completed.",
                                },
                            )
                        )
                    ],
                )
            )
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)
    created, delivery = await _create(world)
    result = await world.task.runtime.run(*delivery)
    assert result["last_run"]["state"] == ("completed" if outcome == "completed" else "failed")
    assert result["state"] == state
    assert model._calls == 1
    assert (await world.task.runtime.run(*delivery))["state"] == state
    assert model._calls == 1
    rows, _ = await world.task.runtime.journal.snapshot()
    checkpoint = rows[created["id"]]["checkpoint"]
    assert any(event["output"] for event in checkpoint["session"]["events"])
    assert "pod-task:" not in str(checkpoint)
    task_list = await world.task.runtime.list()
    assert "Synthetic task completed." not in str(task_list)
    body = {"result_for": created["id"], "occurrence_id": result["last_run"]["id"]}
    response = await _owner_request(
        world, world.task.session_token, monkeypatch, "", body, method="GET"
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "result": {"outcome": outcome, "summary": "Synthetic task completed."}
    }
    refused = await _owner_request(
        world,
        world.task.session_token,
        monkeypatch,
        "",
        {**body, "occurrence_id": "0" * 32},
        method="GET",
    )
    assert refused.status_code == 404
    anonymous = await _owner_request(world, "not-an-owner", monkeypatch, "", body, method="GET")
    assert anonymous.status_code == 401
    world.permit.release.assert_awaited_once()


@pytest.mark.parametrize("correction", ["finish_task", "propose_scheduled_checkpoint_note"])
async def test_recurring_agent_occurrences_keep_their_exact_owner_results(
    one_scheduler, monkeypatch, correction
):
    from google.genai.errors import ClientError

    world = one_scheduler
    first_at = world.task.clock[0] + 120
    summaries = ["Manual rehearsal result.", "Regular rehearsal result."]
    replies = [
        LlmResponse(
            content=types.Content(
                role="model",
                parts=[
                    types.Part(
                        function_call=types.FunctionCall(
                            name="finish_task", args={"outcome": "completed", "summary": summary}
                        )
                    )
                ],
            )
        )
        for summary in summaries
    ]

    class RehearsalModel(_ScriptedModel):
        attempts: int = 0

        async def generate_content_async(self, llm_request, stream=False):
            self.attempts += 1
            calling = llm_request.config.tool_config.function_calling_config
            assert not calling.allowed_function_names
            if self.attempts == 2:
                assert calling.mode == "ANY"
                raise ClientError(400, {"error": {"code": 400, "status": "INVALID_ARGUMENT"}})
            if self.attempts == 3:
                assert calling.mode == "AUTO"
                yield LlmResponse(
                    finish_reason=types.FinishReason.STOP,
                    content=types.Content(
                        role="model", parts=[types.Part(text="Cello, sheet music.")]
                    ),
                )
                return
            assert calling.mode == ("ANY" if self.attempts == 1 else "AUTO")
            if self.attempts == 4 and correction != "finish_task":
                yield LlmResponse(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name=correction, args={"label": "Unexpected", "note": "No"}
                                )
                            )
                        ],
                    )
                )
                return
            async for response in super().generate_content_async(llm_request, stream=stream):
                yield response

    model = RehearsalModel(replies)
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)
    created, _ = await _create(world, repeat="daily", first_run_at=first_at)
    runtime = world.task.runtime
    await runtime.control(
        created["id"],
        created["revision"],
        "run_now",
        confirmed=True,
        caller_grant={"subject_id": world.task.subject.subject_id, "version": 1},
    )
    first = await runtime.run(*runtime.delivery.offer.call_args.args[:3])
    assert first["next_run_at"] == first_at
    assert first["state"] == "scheduled"
    rows, _ = await runtime.journal.snapshot()
    assert "checkpoint" not in rows[created["id"]]
    world.task.clock[0] = first_at
    if correction != "finish_task":
        with pytest.raises(ClientError):
            await runtime.run(*runtime.delivery.offer.call_args.args[:3])
        assert model.attempts == 4
        rows, _ = await runtime.journal.snapshot()
        row = rows[created["id"]]
        assert row["last_run"]["state"] == "outcome_uncertain"
        assert not (row.get("checkpoint") or {}).get("pending")
        return
    second = await runtime.run(*runtime.delivery.offer.call_args.args[:3])
    assert model.attempts == 4
    assert first["last_run"]["id"] != second["last_run"]["id"]
    for occurrence, summary in zip((first, second), summaries, strict=True):
        response = await _owner_request(
            world,
            world.task.session_token,
            monkeypatch,
            "",
            {"result_for": created["id"], "occurrence_id": occurrence["last_run"]["id"]},
            method="GET",
        )
        assert response.status_code == 200, response.text
        assert response.json() == {"result": {"outcome": "completed", "summary": summary}}
    task_list = await runtime.list()
    assert all(summary not in str(task_list) for summary in summaries)

    restarted_token, _ = await _cold_restart(world, incarnation="next-serving-incarnation")
    read_runtime = world.task.runtime
    before, sequence = await read_runtime.journal.snapshot()
    for occurrence, summary in zip((first, second), summaries, strict=True):
        query = {"result_for": created["id"], "occurrence_id": occurrence["last_run"]["id"]}
        reply = await _owner_request(world, restarted_token, monkeypatch, "", query, method="GET")
        assert reply.status_code == 200, reply.text
        assert reply.json() == {"result": {"outcome": "completed", "summary": summary}}
    assert await read_runtime.journal.snapshot() == (before, sequence)

    from tests.test_pod_session_authority import Subject, _binding

    metadata_reader = Subject("schedule-metadata-reader", "web")
    metadata_token, _ = await world.task.world.admit(
        metadata_reader, _binding(metadata_reader, scopes=["pod.status"])
    )
    denied = await _owner_request(
        world,
        metadata_token,
        monkeypatch,
        "",
        {"result_for": created["id"], "occurrence_id": first["last_run"]["id"]},
        method="GET",
    )
    assert denied.status_code in {401, 403}


async def _park_native_review(one_scheduler, checkpoint_task, task_hub, monkeypatch):
    from hushh_mcp.one_adk import pod_custody_mcp
    from hushh_mcp.services import pod_hub_client
    from tests.test_mcp_turn_scope import configuration

    world = one_scheduler
    native, _unused_scope, connector = _actual_one_catalog(checkpoint_task, task_hub, monkeypatch)
    await native.runner.close()
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: native.model)
    record = configuration()
    monkeypatch.setattr(pod_custody_mcp, "custody_configurations", AsyncMock(return_value=[record]))
    monkeypatch.setattr(
        pod_custody_mcp,
        "custody_configuration_admissions",
        lambda _: {connector: lambda current: None},
    )
    monkeypatch.setattr(
        pod_hub_client, "PodHubClient", lambda: SimpleNamespace(post=task_hub.client.post)
    )
    created, delivery = await _create(world)
    parked = await world.task.runtime.run(*delivery)
    assert parked["state"] == parked["last_run"]["state"] == "needs_review"
    native.provider.assert_not_awaited()
    return native, connector, created, parked


async def _retained_review(world, created, parked):
    from hushh_mcp.one_adk.scheduled_session_projection import pending_confirmations

    rows, _ = await world.task.runtime.journal.snapshot()
    row = rows[created["id"]]
    checkpoint = row["checkpoint"]
    handle, marker = next(
        iter(
            pending_confirmations(
                checkpoint["session"],
                checkpoint["pending"],
                "scheduled_" + parked["last_run"]["id"],
            ).items()
        )
    )
    return handle, marker, checkpoint["pending"][handle]


def _confirmed(task_hub, connector, handle, marker, pending):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduledContinuation

    review = pending["review"]
    response = task_hub.client.post(
        f"/api/connectors/{connector}/mcp/confirm",
        json={
            "podReview": review["podReview"],
            "directiveId": review["directiveId"],
            "confirmed": True,
        },
    )
    assert response.status_code == 200
    return ScheduledContinuation(
        handle,
        marker,
        {
            "directiveId": review["directiveId"],
            "connectorId": connector,
            "toolName": pending["tool_name"],
            "pendingHandle": handle,
            "receipt": response.json()["receipt"],
        },
    )


async def _continue(world, parked, continuation):
    return await world.task.runtime.runner.continue_review(
        parked["id"],
        parked["revision"],
        parked["last_run"]["id"],
        continuation,
        caller_check=world.task.authority.require_held,
        caller_grant={"subject_id": world.task.subject.subject_id, "version": 1},
    )


async def test_worker_parks_native_review_and_continues_the_same_occurrence_once(
    one_scheduler, checkpoint_task, task_hub, monkeypatch
):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = one_scheduler
    native, connector, created, parked = await _park_native_review(
        world, checkpoint_task, task_hub, monkeypatch
    )
    handle, marker, pending = await _retained_review(world, created, parked)
    continuation = _confirmed(task_hub, connector, handle, marker, pending)
    result = await world.task.runtime.runner.continue_review(
        parked["id"],
        parked["revision"],
        parked["last_run"]["id"],
        continuation,
        caller_check=world.task.authority.require_held,
        caller_grant={"subject_id": world.task.subject.subject_id, "version": 1},
    )
    assert result["state"] == "completed"
    assert result["last_run"]["id"] == parked["last_run"]["id"]
    assert result["last_run"]["claim_id"] != parked["last_run"]["claim_id"]
    native.provider.assert_awaited_once()
    assert world.permit.release.await_count == 2
    with pytest.raises(ScheduleRefused):
        await _continue(world, parked, continuation)
    native.provider.assert_awaited_once()


async def _cold_restart(world, *, incarnation: str | None = None):
    from hushh_mcp.services.pod_scheduled_authority import ScheduledGrantAuthority
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleAccess, ScheduledTasks

    task = world.task
    old, task.authority = task.authority, await task.world.boot()
    assert task.authority.epoch > old.epoch
    token, claims = await task.authority.renew(task.session_token)
    grants = ScheduledGrantAuthority(
        task.authority, claims["user_id"], task.authority.require_held, clock=lambda: task.clock[0]
    )
    world.cap = ScheduledOneTask(grants, task.world.log, task.authority.require_held)
    task.runtime = ScheduledTasks(
        access=ScheduleAccess(
            claims["user_id"],
            claims["hushh_id"],
            incarnation or task.runtime.access.incarnation,
            task.authority.require_held,
        ),
        log=task.world.log,
        capabilities={"agent_one.execute_task.v1": world.cap},
        delivery=task.runtime.delivery,
        admission=task.runtime.admission,
        check_grant=grants.check_grant,
        clock=lambda: task.clock[0],
    )
    return token, claims


async def _owner_request(world, token, monkeypatch, operation, body, *, method="POST"):
    import httpx
    from fastapi import FastAPI

    from api.middlewares.pod_ingress import PodIngressPolicy
    from api.routes.one import pod_scheduled_tasks, pod_session

    monkeypatch.setattr(pod_session, "pod_mode", lambda: True)
    monkeypatch.setattr(pod_session, "active_session_authority", lambda: world.task.authority)
    monkeypatch.setattr(pod_scheduled_tasks, "active_scheduled_tasks", lambda: world.task.runtime)
    app = FastAPI()
    app.add_middleware(PodIngressPolicy)
    app.include_router(pod_scheduled_tasks.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="https://pod.example"
    ) as client:
        response = await client.request(
            method,
            "/api/one/pod/tasks" + ("/" + operation if operation else ""),
            **({"params": body} if method == "GET" else {"json": body}),
            headers={"Authorization": "Bearer " + token},
        )
    assert response.headers["Cache-Control"] == "no-store, private"
    return response


async def test_cold_restart_requires_rebound_owner_confirmation_before_one_effect(
    one_scheduler, checkpoint_task, task_hub, monkeypatch
):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = one_scheduler
    native, connector, created, parked = await _park_native_review(
        world, checkpoint_task, task_hub, monkeypatch
    )
    handle, marker, pending = await _retained_review(world, created, parked)
    old_confirmation = _confirmed(task_hub, connector, handle, marker, pending)
    token, claims = await _cold_restart(world)
    with pytest.raises(ScheduleRefused, match="SCHEDULE_REVIEW_REBIND_REQUIRED"):
        await _continue(world, parked, old_confirmation)
    native.provider.assert_not_awaited()

    body = {
        "schedule_id": parked["id"],
        "revision": parked["revision"],
        "occurrence_id": parked["last_run"]["id"],
    }
    assert parked["review_available"] is True
    assert handle not in str(parked)
    wrong_revision = await _owner_request(
        world, token, monkeypatch, "review", {**body, "revision": parked["revision"] + 1}
    )
    assert wrong_revision.status_code == 409
    refused = await _owner_request(world, "not-an-owner", monkeypatch, "review", body)
    assert refused.status_code == 401
    response = await _owner_request(world, token, monkeypatch, "review", body)
    assert response.status_code == 200, response.text
    replacement = response.json()
    assert replacement["review"]["directiveId"] != pending["review"]["directiveId"]
    assert replacement["review"]["pendingHandle"] == handle
    assert replacement["review"]["expiresAt"] == pending["review"]["expiresAt"]
    assert replacement["review"]["podReview"]["epoch"] == world.task.authority.epoch
    refreshed = await world.task.runtime.get(parked["id"])
    assert refreshed["revision"] == replacement["revision"]
    with pytest.raises(ScheduleRefused, match="SCHEDULE_REVIEW_TERMS_CHANGED"):
        await _continue(world, refreshed, old_confirmation)
    native.provider.assert_not_awaited()
    _, _, pending = await _retained_review(world, created, refreshed)
    continuation = _confirmed(task_hub, connector, handle, marker, pending)
    body.update(
        revision=refreshed["revision"],
        pending_handle=handle,
        confirmation_id=marker,
        approval=continuation.approval,
    )
    response = await _owner_request(world, token, monkeypatch, "continue", body)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["state"] == "completed"
    assert result["last_run"]["id"] == parked["last_run"]["id"]
    native.provider.assert_awaited_once()


@pytest.mark.parametrize("exit_kind", ["success", "failure", "cancellation"])
async def test_owner_review_drops_its_private_credential_on_every_exit(
    harness, monkeypatch, exit_kind
):
    import asyncio
    from contextlib import nullcontext

    from hushh_mcp.one_adk import governed_mcp_toolset, mcp_review_service
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret

    monkeypatch.setattr(mcp_review_service, "pod_mode", lambda: False)
    monkeypatch.setattr(governed_mcp_toolset, "HOSTED_WORKSPACE_MCP_ENROLLED", True)
    expected = (
        nullcontext()
        if exit_kind == "success"
        else pytest.raises(RuntimeError if exit_kind == "failure" else asyncio.CancelledError)
    )
    reference = ""
    with expected:
        async with mcp_review_service.review_tool(
            **{key: value for key, value in harness.request.items() if key != "arguments"}
        ) as (context, _):
            reference = context.state["hussh:consent_token"]
            assert resolve_request_secret(reference) == harness.request["token"]["token"]
            if exit_kind == "failure":
                raise RuntimeError("Synthetic review failure")
            if exit_kind == "cancellation":
                raise asyncio.CancelledError
    assert reference and resolve_request_secret(reference) == ""
    harness.created[0].close.assert_awaited_once()


async def test_scheduled_private_work_refuses_debug_logging_before_custody(
    one_scheduler, monkeypatch, caplog
):
    import logging

    from hushh_mcp.one_adk import pod_custody_mcp

    _, delivery = await _create(one_scheduler)
    build = Mock(side_effect=AssertionError("Private processing must refuse before model creation"))
    monkeypatch.setattr(ScheduledModel, "build", build)
    caplog.set_level(logging.DEBUG, logger="openai")
    with pytest.raises(ValueError, match="content logging"):
        await one_scheduler.task.runtime.run(*delivery)
    pod_custody_mcp.custody_configurations.assert_not_awaited()
    build.assert_not_called()


async def test_fleet_alias_change_cannot_change_an_approved_scheduled_model(
    one_scheduler, monkeypatch
):
    from hushh_mcp.runtime_providers import gemini_config
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    model = ["first-model"]
    monkeypatch.setattr(gemini_config, "resolve_fleet_model_name", lambda _: model[0])
    _, delivery = await _create(one_scheduler)
    model[0] = "second-model"
    build = Mock(side_effect=AssertionError("Changed model must not be constructed"))
    monkeypatch.setattr(ScheduledModel, "build", build)
    with pytest.raises(ScheduleRefused, match="SCHEDULE_MODEL_CHANGED"):
        await one_scheduler.task.runtime.run(*delivery)
    build.assert_not_called()


async def test_sleeping_scheduled_run_hydrates_wiki_memory_and_goals_with_zero_checkpoint_residue(
    one_scheduler, monkeypatch
):
    from hushh_mcp.one_adk import request_secrets, text_runtime, wiki_recall_tools
    from hushh_mcp.services import pod_memory_service
    from hushh_mcp.services.pod_goals_projection import write_pod_goals_projection

    world = one_scheduler
    log = world.task.world.log
    owner_uid = world.task.runtime.access.owner_id
    from hushh_mcp.one_adk.core_files_tools import PodCommitLogCoreFilesStore

    saved = await PodCommitLogCoreFilesStore(log).put_override(
        owner_uid, "style", "Always lead with the checkpoint date."
    )
    assert saved["persisted"]

    pod_id = world.task.runtime.access.pod_id

    await write_pod_goals_projection(
        log,
        hushh_id=pod_id,
        owner_user_id=owner_uid,
        payload={
            "goals": [
                {
                    "id": "goal_q1_launch",
                    "title": "Close Q1 design partner pilot",
                    "outcome": "Signed pilot receipt and onboarding complete",
                    "status": "active",
                    "target_date": "2027-01-31",
                    "task_ids": ["todo_step_1", "todo_step_2"],
                    "revision": 2,
                    "updated_at": "2026-12-10T10:00:00Z",
                },
                {"id": "goal_unrelated", "title": "Order supplies for a different project"},
            ],
            "tasks": [
                {
                    "id": "todo_step_1",
                    "title": "Send security architecture brief",
                    "status": "done",
                    "due_at": None,
                    "revision": 1,
                    "updated_at": "2026-12-10T09:00:00Z",
                },
                {
                    "id": "todo_step_2",
                    "title": "Confirm Thursday walkthrough agenda",
                    "status": "pending",
                    "due_at": "2026-12-12T17:00:00Z",
                    "revision": 1,
                    "updated_at": "2026-12-10T10:00:00Z",
                },
            ],
            "source_updated_at": "2026-12-10T10:00:00Z",
        },
    )

    synthetic_memory = SimpleNamespace(search_memory=AsyncMock())
    monkeypatch.setattr(pod_memory_service, "resolve_pod_memory_service", lambda: synthetic_memory)
    monkeypatch.setattr(
        text_runtime,
        "_memory_digest",
        AsyncMock(return_value="Prefers concise morning briefings before 8am."),
    )
    monkeypatch.setattr(
        wiki_recall_tools,
        "read_fenced_pod_wiki_hot_digest",
        AsyncMock(
            return_value="CORE FILES HOT DIGEST: soul.md calm clarity; memory.md cello owner."
        ),
    )
    monkeypatch.setattr(
        wiki_recall_tools,
        "read_pod_wiki_migration_state",
        AsyncMock(return_value="not_started"),
    )

    captured_system_instructions: list[str] = []
    captured_contents_text: list[str] = []
    minted_refs: list[str] = []
    original_store = request_secrets.store_request_secret

    def tracking_store(secret: str) -> str:
        ref = original_store(secret)
        minted_refs.append(ref)
        return ref

    monkeypatch.setattr(request_secrets, "store_request_secret", tracking_store)

    class InspectingModel(_ScriptedModel):
        async def generate_content_async(self, llm_request, stream=False):
            captured_system_instructions.append(str(llm_request.config.system_instruction or ""))
            parts_text = "\n".join(
                str(getattr(part, "text", "") or "")
                for content in (llm_request.contents or [])
                for part in (getattr(content, "parts", None) or [])
            )
            captured_contents_text.append(parts_text)
            async for response in super().generate_content_async(llm_request, stream=stream):
                yield response

    model = InspectingModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={
                                    "outcome": "completed",
                                    "summary": "Prepared Thursday walkthrough checklist.",
                                },
                            )
                        )
                    ],
                )
            )
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)

    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    with pytest.raises(ScheduleRefused, match="SCHEDULE_GOAL_LINK_UNAVAILABLE"):
        await _create(world, parameters={"goal": "Prepare a brief.", "goal_id": "unknown_goal"})
    created, delivery = await _create(
        world, parameters={"goal": "Prepare a brief.", "goal_id": "goal_q1_launch"}
    )
    assert await world.task.runtime.list(goal_id="goal_unrelated") == []
    [linked] = await world.task.runtime.list(goal_id="goal_q1_launch")
    assert linked["id"] == created["id"]
    assert "goal_id" not in linked
    result = await world.task.runtime.run(*delivery)
    assert result["last_run"]["state"] == "completed"
    assert len(captured_system_instructions) == 1
    assert len(captured_contents_text) == 1
    # Tier 0 system_instruction remains immutable for Vertex prefix caching,
    # while Tier 3 dynamic context carries Core Files, Memory, and Agent-Custody Goals.
    assert "Close Q1 design partner pilot" not in captured_system_instructions[0]
    prompt_seen = captured_contents_text[0]
    assert "Always lead with the checkpoint date." in prompt_seen
    assert "Always lead with the checkpoint date." not in captured_system_instructions[0]
    assert "CORE FILES HOT DIGEST: soul.md calm clarity" in prompt_seen
    assert "Prefers concise morning briefings before 8am." in prompt_seen
    assert "Close Q1 design partner pilot" in prompt_seen
    assert "Confirm Thursday walkthrough agenda" in prompt_seen
    assert "Order supplies for a different project" not in prompt_seen
    assert "steps=1/2" in prompt_seen

    # Zero-residue proof: neither ephemeral request secrets nor decrypted digests persist in checkpoint.
    assert minted_refs
    for ref in minted_refs:
        assert request_secrets.resolve_request_secret(ref) == ""
    rows, _ = await world.task.runtime.journal.snapshot()
    serialized_checkpoint = str(rows[created["id"]]["checkpoint"])
    assert "Always lead with the checkpoint date." not in serialized_checkpoint
    assert "Close Q1 design partner pilot" not in serialized_checkpoint
    assert "Prefers concise morning briefings" not in serialized_checkpoint
    assert "CORE FILES HOT DIGEST" not in serialized_checkpoint
    assert "one_secret_ref:" not in serialized_checkpoint


@pytest.mark.asyncio
async def test_scheduled_run_reads_the_one_memory_copy_instead_of_the_pods_old_memory(
    one_scheduler, monkeypatch
):
    from hushh_mcp.one_adk import text_runtime, wiki_recall_tools
    from hushh_mcp.services import pod_memory_service
    from hushh_mcp.services.pod_memory_document import write_memory_document

    world = one_scheduler
    assert await write_memory_document(
        world.task.world.log,
        hushh_id=world.task.runtime.access.pod_id,
        owner_user_id=world.task.runtime.access.owner_id,
        markdown=(
            "<!-- PAGE: memory -->\n# memory.md\n- Prefers window seats\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n"
        ),
        updated_at="2026-12-19T10:00:00.000Z",
    )
    old_memory = Mock(side_effect=AssertionError("old pod memory must not be opened"))
    old_read = AsyncMock(side_effect=AssertionError("old pod memory must not be read"))
    monkeypatch.setattr(pod_memory_service, "resolve_pod_memory_service", old_memory)
    monkeypatch.setattr(wiki_recall_tools, "optional_pod_wiki_library", old_memory)
    monkeypatch.setattr(wiki_recall_tools, "read_fenced_pod_wiki_hot_digest", old_read)
    monkeypatch.setattr(text_runtime, "_memory_digest", old_read)

    seen: list[tuple[str, set[str]]] = []

    class InspectingModel(_ScriptedModel):
        async def generate_content_async(self, llm_request, stream=False):
            text = "\n".join(
                str(getattr(part, "text", "") or "")
                for content in (llm_request.contents or [])
                for part in (getattr(content, "parts", None) or [])
            )
            seen.append((text, set(llm_request.tools_dict)))
            async for response in super().generate_content_async(llm_request, stream=stream):
                yield response

    finish = types.FunctionCall(
        name="finish_task", args={"outcome": "completed", "summary": "Synthetic brief is ready."}
    )
    model = InspectingModel(
        [LlmResponse(content=types.Content(role="model", parts=[types.Part(function_call=finish)]))]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)

    created, delivery = await _create(world)
    result = await world.task.runtime.run(*delivery)

    assert result["last_run"]["state"] == "completed"
    [(prompt, tools)] = seen
    assert "Prefers window seats" in prompt
    # The page lookup is offered; opening either older store raises above.
    assert {"search_wiki", "read_wiki_page", "trace_claim"} <= tools
    assert "load_memory" not in tools
    rows, _ = await world.task.runtime.journal.snapshot()
    assert "Prefers window seats" not in str(rows[created["id"]]["checkpoint"])


async def test_goals_projection_enforces_plane_c_secret_guard_owner_isolation_and_lockdown(
    tmp_path,
):
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from hushh_mcp.services.pod_config import record_pod_config
    from hushh_mcp.services.pod_goals_projection import (
        GoalsProjectionValidationError,
        clear_pod_goals_projection,
        read_pod_goals_projection,
        write_pod_goals_projection,
    )

    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "goals_log")), b"G" * 32, owner_id="ha1_owner"
    )

    synthetic_sec_id = "sec_" + ("01234567" * 2)
    synthetic_api_key = "sk-" + ("a1b2" * 7)
    synthetic_pan = "4532" + " 0151" + " 1283" + " 0366"
    for forbidden_outcome in (
        f"Use vault password {synthetic_sec_id} to sign in",
        f"API key {synthetic_api_key}",
        f"Charge card {synthetic_pan} automatically",
    ):
        with pytest.raises(GoalsProjectionValidationError) as exc_info:
            await write_pod_goals_projection(
                log,
                hushh_id="ha1_owner",
                owner_user_id="uid_owner",
                payload={
                    "goals": [
                        {
                            "id": "goal_bad",
                            "title": "Unsafe secret leak",
                            "outcome": forbidden_outcome,
                        }
                    ],
                    "tasks": [],
                },
            )
        assert exc_info.value.code == "GOALS_PROJECTION_SECRET_REFUSED"

    valid_payload = {
        "goals": [
            {
                "id": "goal_clean",
                "title": "Run half marathon",
                "outcome": "Finish under two hours",
                "status": "active",
                "target_date": "2027-05-15",
                "task_ids": ["todo_1"],
                "revision": 1,
                "updated_at": "2026-12-10T10:00:00Z",
            }
        ],
        "tasks": [
            {
                "id": "todo_1",
                "title": "Complete 10km tempo run",
                "status": "pending",
                "due_at": None,
                "revision": 1,
                "updated_at": "2026-12-10T10:00:00Z",
            }
        ],
        "source_updated_at": "2026-12-10T10:00:00Z",
    }
    _, first_ts, appended_first = await write_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", payload=valid_payload, now_ms=1000
    )
    assert appended_first is True
    assert first_ts == 1000

    # Idempotent replay does not bloat commit log.
    _, second_ts, appended_second = await write_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", payload=valid_payload, now_ms=2000
    )
    assert appended_second is False
    assert second_ts == 1000

    # Foreign user_id never sees owner's plan.
    foreign_plan, _ = await read_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_other", background=False
    )
    assert foreign_plan is None

    # Session-only lockdown immediately suppresses background reads while foreground owner read remains intact.
    await record_pod_config(log, hushh_id="ha1_owner", changes={"session_only_lockdown": True})
    locked_bg, _ = await read_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", background=True
    )
    assert locked_bg is None
    fg_plan, _ = await read_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", background=False
    )
    assert fg_plan is not None and len(fg_plan.goals) == 1

    await clear_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", now_ms=3000
    )
    cleared_fg, cleared_ts = await read_pod_goals_projection(
        log, hushh_id="ha1_owner", owner_user_id="uid_owner", background=False
    )
    assert cleared_fg is not None and cleared_fg.goals == [] and cleared_ts == 3000


def test_staging_admits_scheduled_worker_while_production_stays_off_by_default(monkeypatch):
    from fastapi.testclient import TestClient

    from hushh_mcp.services import scheduler_identity
    from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
        SandboxEdgeGatewayManager,
        create_sandbox_edge_gateway_app,
    )
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        sandbox_scheduled_delivery_enabled,
    )

    class _NoClaim:
        def create_and_wait_claim(self, **_kwargs):
            raise AssertionError("Production must refuse before claiming a sandbox")

        def delete_claim(self, _name: str) -> None:
            return None

    monkeypatch.delenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", raising=False)
    assert sandbox_scheduled_delivery_enabled("dev") is True
    assert sandbox_scheduled_delivery_enabled("development") is True
    assert sandbox_scheduled_delivery_enabled("uat") is True
    assert sandbox_scheduled_delivery_enabled("production") is False

    edge = "https://sandbox-edge.example.test"
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_kwargs: None)

    prod_mgr = SandboxEdgeGatewayManager(
        claim_client=_NoClaim(),
        master_seed=b"p" * 32,
        deploy_env="production",
        pod_url_base=edge,
        schedule_worker_email="hussh-sandbox-task-worker@hushh-pda.iam.gserviceaccount.com",
    )
    with TestClient(create_sandbox_edge_gateway_app(prod_mgr, enable_reaper=False)) as prod_client:
        prod_res = prod_client.post(
            "/u/owner-a/api/one/pod/tasks/worker",
            headers={"Authorization": "Bearer synthetic"},
        )
        assert prod_res.status_code == 403
        assert prod_res.json()["detail"]["code"] == "SCHEDULE_WORKER_REFUSED"

    uat_mgr = SandboxEdgeGatewayManager(
        claim_client=_NoClaim(),
        master_seed=b"u" * 32,
        deploy_env="uat",
        pod_url_base=edge,
        schedule_worker_email="hussh-sandbox-task-worker@hushh-pda-uat.iam.gserviceaccount.com",
    )
    uat_wake = AsyncMock(side_effect=TimeoutError)
    monkeypatch.setattr(uat_mgr, "ensure_owner_lease", uat_wake)
    with TestClient(create_sandbox_edge_gateway_app(uat_mgr, enable_reaper=False)) as uat_client:
        uat_res = uat_client.post(
            "/u/owner-a/api/one/pod/tasks/worker",
            headers={"Authorization": "Bearer synthetic"},
        )
        assert uat_res.status_code == 503
        uat_wake.assert_awaited_once_with("owner-a")


def test_provider_recovery_preserves_explicit_tool_restrictions():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk.scheduled_one_execution import _AccessPlugin

    config = types.FunctionCallingConfig(mode="ANY", allowed_function_names=["finish_task"])
    request = LlmRequest(
        config=types.GenerateContentConfig(
            tool_config=types.ToolConfig(function_calling_config=config)
        )
    )
    assert not _AccessPlugin._allow_automatic_choice(request)
    assert request.config.tool_config.function_calling_config == config


async def test_provider_recovery_refuses_to_call_again_when_adk_budget_is_exhausted(monkeypatch):
    from google.adk.models.llm_request import LlmRequest
    from google.genai.errors import ClientError

    from hushh_mcp.one_adk import scheduled_one_agent
    from hushh_mcp.one_adk.scheduled_one_execution import _AccessPlugin

    model = Mock()
    plugin = _AccessPlugin(AsyncMock(), gemini_model=model)
    count = Mock(side_effect=RuntimeError("budget exhausted"))
    context = SimpleNamespace(
        agent_name="one", _invocation_context=SimpleNamespace(increment_llm_call_count=count)
    )
    monkeypatch.setattr(scheduled_one_agent, "admitted_scheduled_surface", lambda _: True)
    request = LlmRequest(
        config=types.GenerateContentConfig(
            tool_config=types.ToolConfig(
                function_calling_config=types.FunctionCallingConfig(mode="ANY")
            )
        )
    )
    with pytest.raises(RuntimeError, match="budget exhausted"):
        await plugin.on_model_error_callback(
            callback_context=context,
            llm_request=request,
            error=ClientError(400, {"error": {"code": 400, "status": "INVALID_ARGUMENT"}}),
        )
    count.assert_called_once_with()
    model.generate_content_async.assert_not_called()


async def test_scheduled_gmail_send_requires_receipt_and_delivers_once(one_scheduler, monkeypatch):
    from hushh_mcp.one_adk import workspace_mcp_tools
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailConnection, PodGmailMailboxActions
    from hushh_mcp.services.pod_scheduled_authority import scheduled_tool_owner

    world = one_scheduler

    async def owner(context, provider):
        assert provider == "gmail"
        return await scheduled_tool_owner(context)

    monkeypatch.setattr(workspace_mcp_tools, "_owner", owner)
    monkeypatch.setattr(
        PodGmailMailboxActions,
        "_credential",
        lambda self, *_: SimpleNamespace(credential_id="synthetic", account_subject="synthetic"),
    )
    monkeypatch.setattr(PodGmailMailboxActions, "assert_modify_ready", AsyncMock())
    monkeypatch.setattr(
        PodGmailConnection, "get_modify_access_token", AsyncMock(return_value="synthetic-token")
    )
    send = AsyncMock(return_value={"status": "sent", "message_id": "synthetic-send"})
    monkeypatch.setattr(PodGmailMailboxActions, "_deliver", send)
    draft = {
        "to": ["review@example.test"],
        "subject": "Meeting prep",
        "body": "Review the project agenda.",
    }
    tool_name = "propose_scheduled_gmail_send"
    model = _ScriptedModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="scheduled_gmail_send", name=tool_name, args=draft
                            )
                        )
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={
                                    "outcome": "completed",
                                    "summary": "Sent the approved email.",
                                },
                            )
                        )
                    ],
                )
            ),
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)
    created, delivery = await _create(
        world,
        parameters={"goal": "Send the meeting brief to review@example.test after one-time review."},
    )
    parked = await world.task.runtime.run(*delivery)
    assert parked["state"] == "needs_review"
    send.assert_not_awaited()
    handle, marker, pending = await _retained_review(world, created, parked)
    review_input = {
        "schedule_id": parked["id"],
        "revision": parked["revision"],
        "occurrence_id": parked["last_run"]["id"],
    }
    approval = {
        "proposalId": pending["review"]["proposalId"],
        "connectorId": "gmail",
        "toolName": tool_name,
        "pendingHandle": handle,
        "receipt": "a" * 43,
    }
    resume_input = {
        **review_input,
        "pending_handle": handle,
        "confirmation_id": marker,
        "approval": approval,
    }
    forged = await _owner_request(
        world, world.task.session_token, monkeypatch, "continue", resume_input
    )
    assert forged.status_code == 409
    send.assert_not_awaited()

    reviewed = await _owner_request(
        world, world.task.session_token, monkeypatch, "review", review_input
    )
    assert reviewed.status_code == 200
    payload = reviewed.json()
    assert payload["review"]["arguments"] == draft
    approval["receipt"] = payload["review"]["receipt"]
    resume_input["revision"] = payload["revision"]
    approved = await _owner_request(
        world, world.task.session_token, monkeypatch, "continue", resume_input
    )
    assert approved.status_code == 200
    assert approved.json()["last_run"]["id"] == review_input["occurrence_id"]
    assert approved.json()["state"] == "completed"
    send.assert_awaited_once()
    exact = send.await_args.args[1]["draft"]
    assert {key: exact[key] for key in draft} == draft

    replay = await _owner_request(
        world, world.task.session_token, monkeypatch, "continue", resume_input
    )
    assert replay.status_code == 409
    send.assert_awaited_once()


async def test_first_party_scheduled_action_parks_rebinds_across_cold_restart_and_runs_once(
    one_scheduler, monkeypatch
):
    from google.genai.errors import ClientError

    from hushh_mcp.one_adk.scheduled_one_agent import build_scheduled_one_agent

    world = one_scheduler
    monkeypatch.delenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", raising=False)
    prod_agent = build_scheduled_one_agent(model=_ScriptedModel([]), environment="production")
    assert not any(
        (getattr(t, "name", None) or getattr(t, "__name__", ""))
        == "propose_scheduled_checkpoint_note"
        for t in prod_agent.tools
    )

    secret_note = "Confirm Thursday pilot design walkthrough milestones"

    class CheckpointModel(_ScriptedModel):
        rejected: bool = False

        async def generate_content_async(self, llm_request, stream=False):
            mode = llm_request.config.tool_config.function_calling_config.mode
            if not self.rejected:
                assert mode == "ANY"
                self.rejected = True
                raise ClientError(400, {"error": {"code": 400, "status": "INVALID_ARGUMENT"}})
            if self._calls == 0:
                assert mode == "AUTO"
                assert "propose_scheduled_checkpoint_note" in llm_request.tools_dict
            async for response in super().generate_content_async(llm_request, stream=stream):
                yield response

    model = CheckpointModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="call_checkpoint_note_1",
                                name="propose_scheduled_checkpoint_note",
                                args={
                                    "note": secret_note,
                                    "label": "Morning Goal Check",
                                },
                            )
                        )
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={
                                    "outcome": "completed",
                                    "summary": "Recorded the approved Morning Goal Check note.",
                                },
                            )
                        )
                    ],
                )
            ),
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)
    created, delivery = await _create(
        world,
        parameters={"goal": "Prepare a reviewed Morning Goal Check note for one-time approval."},
    )
    parked = await world.task.runtime.run(*delivery)
    assert parked["state"] == parked["last_run"]["state"] == "needs_review"
    assert parked["review_available"] is True

    handle, marker, pending = await _retained_review(world, created, parked)
    rows, _ = await world.task.runtime.journal.snapshot()
    # Session event projection redacts raw tool arguments; only sealed pending holds them.
    assert secret_note not in str(rows[created["id"]]["checkpoint"]["session"])
    assert pending["review"]["reviewKind"] == "pod_action_v1"
    proposal_id = pending["review"]["proposalId"]
    assert proposal_id.startswith("gsbx_")

    # Negative control 1: /continue without calling /review first fails closed (no receipt minted).
    forged_continue = await _owner_request(
        world,
        world.task.session_token,
        monkeypatch,
        "continue",
        {
            "schedule_id": parked["id"],
            "revision": parked["revision"],
            "occurrence_id": parked["last_run"]["id"],
            "pending_handle": handle,
            "confirmation_id": marker,
            "approval": {
                "proposalId": proposal_id,
                "connectorId": "hussh_sandbox",
                "toolName": "propose_scheduled_checkpoint_note",
                "pendingHandle": handle,
                "receipt": "a" * 43,
            },
        },
    )
    assert forged_continue.status_code == 409

    # Authenticated /review mints the initial epoch-bound receipt.
    review_req = {
        "schedule_id": parked["id"],
        "revision": parked["revision"],
        "occurrence_id": parked["last_run"]["id"],
    }
    first_review_res = await _owner_request(
        world, world.task.session_token, monkeypatch, "review", review_req
    )
    assert first_review_res.status_code == 200, first_review_res.text
    first_review = first_review_res.json()
    assert first_review["review"]["reviewKind"] == "pod_action_v1"
    assert first_review["review"]["proposalId"] == proposal_id
    assert first_review["review"]["arguments"] == {
        "label": "Morning Goal Check",
        "note": secret_note,
    }
    pre_restart_receipt = first_review["review"]["receipt"]
    pre_restart_revision = first_review["revision"]

    # Negative control 2: Cold restart advances epoch and invalidates pre-restart receipt.
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    token, _claims = await _cold_restart(world)
    resumed = CheckpointModel(model._steps)
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: resumed)
    stale_continue = await _owner_request(
        world,
        token,
        monkeypatch,
        "continue",
        {
            "schedule_id": parked["id"],
            "revision": pre_restart_revision,
            "occurrence_id": parked["last_run"]["id"],
            "pending_handle": handle,
            "confirmation_id": marker,
            "approval": {
                "proposalId": proposal_id,
                "connectorId": "hussh_sandbox",
                "toolName": "propose_scheduled_checkpoint_note",
                "pendingHandle": handle,
                "receipt": pre_restart_receipt,
            },
        },
    )
    assert stale_continue.status_code == 409
    assert stale_continue.json()["detail"]["code"] == "SCHEDULE_REVIEW_REBIND_REQUIRED"

    # Re-opening /review at the new epoch rebinds without extending expiresAt.
    rebound_res = await _owner_request(
        world,
        token,
        monkeypatch,
        "review",
        {**review_req, "revision": pre_restart_revision},
    )
    assert rebound_res.status_code == 200, rebound_res.text
    rebound = rebound_res.json()
    assert rebound["review"]["expiresAt"] == pending["review"]["expiresAt"]
    assert rebound["review"]["receipt"] != pre_restart_receipt

    # Allow once resumes and completes the exact occurrence once.
    continue_body = {
        "schedule_id": parked["id"],
        "revision": rebound["revision"],
        "occurrence_id": parked["last_run"]["id"],
        "pending_handle": handle,
        "confirmation_id": marker,
        "approval": {
            "proposalId": proposal_id,
            "connectorId": "hussh_sandbox",
            "toolName": "propose_scheduled_checkpoint_note",
            "pendingHandle": handle,
            "receipt": rebound["review"]["receipt"],
        },
    }
    # A full replay may take longer than a lease renewal. Simulate a concurrent
    # append during every such replay, plus an unrelated tail before approval.
    log = world.task.runtime.journal.log
    replay = log.replay

    async def slow_replay():
        records = await replay()
        await log.append("chat_turn_v1", {"text": "concurrent append"})
        return records

    from hushh_mcp.services.pod_action_proposals import PodActionProposalStore

    snapshot = PodActionProposalStore._snapshot

    async def proposal_snapshot(store, source):
        with monkeypatch.context() as active:
            active.setattr(source, "replay", slow_replay)
            return await snapshot(store, source)

    await log.append("chat_turn_v1", {"text": "newer than the last proposal"})
    with monkeypatch.context() as busy:
        busy.setattr(PodActionProposalStore, "_snapshot", proposal_snapshot)
        done_res = await _owner_request(world, token, monkeypatch, "continue", continue_body)
    assert done_res.status_code == 200, done_res.text
    settled = done_res.json()
    assert settled["state"] == "completed"
    assert settled["last_run"]["id"] == parked["last_run"]["id"]

    # Replay of the consumed receipt fails closed.
    replay_res = await _owner_request(world, token, monkeypatch, "continue", continue_body)
    assert replay_res.status_code == 409

    records = await world.task.runtime.journal.log.replay()
    note_writes = [
        record
        for record in records
        if record["kind"] == "pod_action_proposal_settled_v1"
        and record["payload"].get("checkpoint_occurrence") == parked["last_run"]["id"]
    ]
    assert [record["payload"]["proposalId"] for record in note_writes] == [proposal_id]

    result_res = await _owner_request(
        world,
        token,
        monkeypatch,
        "",
        {"result_for": parked["id"], "occurrence_id": parked["last_run"]["id"]},
        method="GET",
    )
    assert result_res.status_code == 200
    assert result_res.json() == {
        "result": {
            "outcome": "completed",
            "summary": "Recorded the approved Morning Goal Check note.",
            "checkpoint_notes": [
                {"id": proposal_id, "label": "Morning Goal Check", "note": secret_note}
            ],
        }
    }


async def test_shared_daily_background_wake_budget_pauses_excess_unattended_runs_and_resets_next_utc_day(
    one_scheduler, monkeypatch
):
    from datetime import UTC, datetime

    from hushh_mcp.services import pod_specialist_runtime
    from hushh_mcp.services.pod_background_prep import (
        SCHEDULED_GOAL_SURFACE,
        count_wakes_for_day,
        record_wake_budget_spend,
    )
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND, PodConfig

    world = one_scheduler
    monkeypatch.setattr(
        pod_specialist_runtime, "time", SimpleNamespace(time=lambda: float(world.task.clock[0]))
    )
    log = world.task.world.log
    pod_id = world.task.runtime.access.pod_id

    day_1 = datetime.fromtimestamp(float(world.task.clock[0]), tz=UTC).strftime("%Y-%m-%d")
    baseline = await count_wakes_for_day(log, hushh_id=pod_id, day_key=day_1)
    cap = baseline + 2
    await log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": pod_id, "config": PodConfig(background_daily_wake_cap=cap).as_dict()},
    )
    await record_wake_budget_spend(
        log,
        hushh_id=pod_id,
        day_key=day_1,
        surfaces=(SCHEDULED_GOAL_SURFACE,),
        now_s=float(world.task.clock[0]),
    )
    assert await count_wakes_for_day(log, hushh_id=pod_id, day_key=day_1) == baseline + 1

    model = _ScriptedModel(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={"outcome": "completed", "summary": "Run 1 done."},
                            )
                        )
                    ],
                )
            ),
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task",
                                args={"outcome": "completed", "summary": "Next UTC day run done."},
                            )
                        )
                    ],
                )
            ),
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)

    # Next wake of the UTC day reaches cap (baseline + 2) and completes.
    _, first_delivery = await _create(world, request_id="wake-cap-1")
    first_out = await world.task.runtime.run(*first_delivery)
    assert first_out["state"] == "completed"
    assert model._calls == 1
    assert await count_wakes_for_day(log, hushh_id=pod_id, day_key=day_1) == cap

    # Subsequent wake on the same UTC day exceeds cap and pauses cleanly without calling the model.
    capped_task, capped_delivery = await _create(world, request_id="wake-cap-2")
    capped_out = await world.task.runtime.run(*capped_delivery)
    assert capped_out["state"] == "paused"
    assert model._calls == 1

    # Advancing to the next UTC day (+86,400s) resets the daily budget cleanly.
    world.task.clock[0] += 86_400
    next_day_task, next_delivery = await _create(
        world,
        request_id="wake-cap-next-day",
        first_run_at=world.task.clock[0] + 1,
        authorization_expires_at=world.task.clock[0] + 500,
    )
    next_out = await world.task.runtime.run(*next_delivery)
    assert next_out["id"] == next_day_task["id"]
    assert next_out["state"] == "completed"
    assert model._calls == 2


@pytest.mark.parametrize(
    "accept,outcome,expected",
    [(True, "completed", True), (False, "completed", False), (True, "blocked", False)],
)
async def test_sealed_scheduled_discovery_once(
    one_scheduler, monkeypatch, accept, outcome, expected
):
    from hushh_mcp.services import pod_pkm_resolver
    from hushh_mcp.services.pod_memory_document import read_memory_document, write_memory_document

    task = one_scheduler.task
    owner = dict(hushh_id=task.runtime.access.pod_id, owner_user_id=task.runtime.access.owner_id)
    fact = "travel: Prefers window seats"
    # The discovery is unavailable at startup and present only after execution.
    current_grounding = AsyncMock(side_effect=[None, fact])
    monkeypatch.setattr(pod_pkm_resolver, "local_grounding", current_grounding)
    assert await write_memory_document(
        task.world.log,
        **owner,
        markdown="<!-- PAGE: memory -->\n<!-- PAGE: identity -->\n<!-- PAGE: soul -->\n",
        updated_at="2026-12-19T10:00:00.000Z",
        accept_pending=accept,
    )
    finish = types.FunctionCall(name="finish_task", args={"outcome": outcome, "summary": fact})
    model = _ScriptedModel(
        [
            LlmResponse(
                content=types.Content(role="model", parts=[types.Part(function_call=finish)])
            ),
            LlmResponse(
                finish_reason=types.FinishReason.STOP,
                content=types.Content(
                    role="model", parts=[types.Part(text='{"index":0,"confidence":0.72}')]
                ),
            ),
        ]
    )
    monkeypatch.setattr(ScheduledModel, "build", lambda _self: model)
    _, delivery = await _create(one_scheduler)
    run = await task.runtime.run(*delivery)
    assert run["last_run"]["state"] == ("completed" if outcome == "completed" else "failed")
    await task.runtime.run(*delivery)
    assert model._calls == (2 if expected else 1)
    assert current_grounding.await_count == (2 if expected else 1)
    document = await read_memory_document(task.world.log, **owner, background=True)
    assert document.pending_facts == ((fact,) if expected else ())
    assert document.markdown.count(fact) == int(expected)


@pytest.mark.parametrize("change", ["edited", "completed", "deleted"])
async def test_approving_again_follows_an_edited_goal_and_refuses_one_no_longer_active(
    one_scheduler, monkeypatch, change
):
    from types import SimpleNamespace

    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    goals = [SimpleNamespace(id="goal_q1_launch", status="active", title="Launch in March")]
    read = AsyncMock(side_effect=lambda *_, **__: (SimpleNamespace(goals=goals), 1))
    monkeypatch.setattr("hushh_mcp.services.pod_goals_projection.read_pod_goals_projection", read)
    terms = await one_scheduler.cap.prepare(
        {"goal": "Prepare a brief.", "goal_id": "goal_q1_launch"}
    )
    if change == "edited":
        goals[0].title = "Launch in June"
        assert await one_scheduler.cap.renew(terms) == terms
        return
    if change == "completed":
        goals[0].status = "completed"
    else:
        goals.clear()
    with pytest.raises(ScheduleRefused, match="SCHEDULE_GOAL_LINK_UNAVAILABLE"):
        await one_scheduler.cap.renew(terms)


async def test_a_held_schedule_still_lists_when_its_model_cannot_be_named(
    one_scheduler, monkeypatch
):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = one_scheduler
    created, _ = await _create(world, repeat="daily")
    await _cold_restart(world, incarnation="next-serving-incarnation")
    monkeypatch.setattr(
        ScheduledOneTask,
        "approval_model",
        AsyncMock(side_effect=ScheduleRefused("SCHEDULE_MODEL_UNAVAILABLE")),
    )
    shown = {row["id"]: row for row in await world.task.runtime.list()}[created["id"]]
    assert shown["approval_needed"] is True
    assert "approval_model" not in shown


async def test_an_updated_agent_continues_a_goal_only_after_the_owner_approves_it_again(
    one_scheduler, monkeypatch
):
    world = one_scheduler
    clock = world.task.clock
    monkeypatch.setattr(ScheduledOneTask, "_manifest_version", staticmethod(lambda: "1.0.0"))
    created, _ = await _create(world, repeat="daily", authorization_expires_at=clock[0] + 3 * 86400)
    monkeypatch.setattr(ScheduledOneTask, "_manifest_version", staticmethod(lambda: "1.0.1"))
    token, _ = await _cold_restart(world, incarnation="next-serving-incarnation")
    shown = await world.task.runtime.get(created["id"])
    assert (shown["state"], shown["approval_needed"]) == ("needs_review", True)
    # The owner sees which model it will run on before approving, not after.
    renewed = await world.cap.renew(
        (await world.task.runtime.journal.snapshot())[0][created["id"]]["terms"]
    )
    assert shown["approval_model"] == text_model_label(renewed["model_binding"]["model"])
    listed = {row["id"]: row for row in await world.task.runtime.list()}
    assert listed[created["id"]]["approval_model"] == shown["approval_model"]
    body = {
        "schedule_id": created["id"],
        "revision": shown["revision"],
        "operation": "approve_again",
        "confirmed": True,
    }
    stranger = await _owner_request(world, "not-an-owner", monkeypatch, "control", body)
    assert stranger.status_code == 401
    unconfirmed = await _owner_request(
        world, token, monkeypatch, "control", {**body, "confirmed": False}
    )
    assert unconfirmed.json()["detail"]["code"] == "SCHEDULE_APPROVAL_REQUIRED"
    response = await _owner_request(world, token, monkeypatch, "control", body)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "scheduled"
    assert "approval_model" not in response.json()
    rows, _ = await world.task.runtime.journal.snapshot()
    terms = rows[created["id"]]["terms"]
    assert (terms["goal"], terms["agent_version"]) == ("Complete this synthetic task.", "1.0.1")
    # The renewed terms are the ones a run checks before it starts.
    await world.cap.model_for(terms, world.task.authority.require_held)


async def test_approving_again_accepts_a_newer_model_but_never_another_ai_choice():
    from hushh_mcp.services.pod_scheduled_checkpoint import ScheduledModelBinding
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from hushh_mcp.services.pod_scheduled_model import require_same_ai_choice

    approved = {
        "provider": "gemini",
        "model": "older-default",
        "runtime_mode": "vertex",
        "selection_revision": 3,
        "destination": {"project": "owner-project"},
    }
    current = ScheduledModelBinding(**approved)
    require_same_ai_choice(approved, current.model_copy(update={"model": "newer-default"}))
    for change in (
        {"provider": "openai"},
        {"selection_revision": 4},
        {"runtime_mode": "api"},
        {"destination": {"project": "another-project"}},
    ):
        with pytest.raises(ScheduleRefused, match="SCHEDULE_MODEL_CHANGED"):
            require_same_ai_choice(approved, current.model_copy(update=change))
    with pytest.raises(ScheduleRefused, match="SCHEDULE_TERMS_CHANGED"):
        require_same_ai_choice(None, current)
