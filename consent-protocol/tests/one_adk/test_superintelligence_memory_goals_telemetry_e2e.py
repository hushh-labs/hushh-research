"""Offline One contract journeys. Only RUN_LIVE_HELIUM_EVAL=1 enables a synthetic live prompt."""

from __future__ import annotations

import asyncio
import logging
import os
import re
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from google.adk.models import Gemini
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.tools import FunctionTool
from google.genai import types as genai_types
from pydantic import ValidationError

from hushh_mcp.consent import scope_generator
from hushh_mcp.consent.answer_scope_resolution import validate_resolved_scopes
from hushh_mcp.hushh_adk import product_activity
from hushh_mcp.one_adk import files_tools, scheduled_one_execution, wiki_recall_tools
from hushh_mcp.one_adk.goal_plan_proposal import goal_plan_proposal_from_result, propose_goal_plan
from hushh_mcp.one_adk.memory_review import MemoryReviewPolicy, run_memory_review
from hushh_mcp.one_adk.memory_review_tools import MemoryReviewSink
from hushh_mcp.one_adk.pod_schedule_proposal import (
    pod_schedule_proposal_from_result,
    propose_pod_schedule,
)
from hushh_mcp.services import pod_memory_document as _memory_documents
from hushh_mcp.services import pod_owner_cloud, pod_scheduled_one
from hushh_mcp.services import product_activity as activity_sink
from hushh_mcp.services.answer_composer import AnswerComposer
from hushh_mcp.services.answer_projection_contract import valid_answer_projection
from hushh_mcp.services.answer_scope_resolver import AnswerScopeResolver
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.email_oss.memory import EmailMemorySession, memory_save_plan_id
from hushh_mcp.services.pkm_scope_availability import PkmScopeAvailabilityResolver
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import record_pod_config
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore
from hushh_mcp.services.pod_goals_projection import write_pod_goals_projection
from hushh_mcp.services.pod_memory_service import build_pod_memory_service
from hushh_mcp.services.pod_scheduled_checkpoint import ScheduledModelBinding
from hushh_mcp.services.pod_scheduled_contracts import (
    ScheduleAccess,
    ScheduleRefused,
    ScheduleRequest,
)
from hushh_mcp.services.pod_scheduled_delivery import ResidentScheduledDelivery
from hushh_mcp.services.pod_scheduled_delivery import logger as delivery_logger
from hushh_mcp.services.pod_scheduled_tasks import ScheduledTasks


@pytest.fixture
def _memory_case(tmp_path, monkeypatch, caplog):
    ids = dict(hushh_id="HA1REVIEW0000001", owner_user_id="synthetic-private-owner")
    key = b"synthetic-vault-key".ljust(32, b"x")
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), key, owner_id=ids["hushh_id"])
    service = build_pod_memory_service(hushh_id=ids["hushh_id"], pod_key=key, log=log)
    monkeypatch.setenv("HUSSH_ID", ids["hushh_id"])
    monkeypatch.setattr(pod_owner_cloud, "pod_owner_user_id", lambda: ids["owner_user_id"])
    monkeypatch.setattr(wiki_recall_tools, "optional_pod_wiki_library", lambda: None)
    monkeypatch.setattr(product_activity, "product_activity_plugins", lambda *_: [])
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    try:
        yield SimpleNamespace(ids=ids, key=key, log=log, service=service)
    finally:
        _memory_documents.clear_deletion_fence_cache(ids["owner_user_id"])


async def _memory_say(case, *lines):
    events = [
        SimpleNamespace(
            author="user",
            invocation_id=f"turn_{i}",
            content=genai_types.Content(role="user", parts=[genai_types.Part.from_text(text=line)]),
        )
        for i, line in enumerate(lines)
    ]
    await case.service.add_session_to_memory(
        SimpleNamespace(user_id=case.ids["hushh_id"], events=events)
    )


def _memory_script(seen, *calls):
    """Replace only the provider. The real Runner dispatches and validates tool calls."""
    steps = iter(calls)

    class _memory_helium(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            seen.append(
                " ".join(part.text or "" for c in llm_request.contents for part in c.parts or [])
            )
            call = next(steps, None)
            part = (
                genai_types.Part(function_call=genai_types.FunctionCall(name=call[0], args=call[1]))
                if call
                else genai_types.Part.from_text(text="done")
            )
            yield LlmResponse(content=genai_types.Content(role="model", parts=[part]))

    return _memory_helium(model="gemini-helium")


async def _memory_review(case, model, *, may_retire=False, budget=15):
    return await run_memory_review(
        memory_service=case.service,
        model=model,
        runtime_provider="gemini",
        runtime_model="gemini-helium",
        reason="close",
        budget_seconds=budget,
        max_records=12,
        session_owner_id=case.ids["hushh_id"],
        policy=MemoryReviewPolicy(
            may_retire=may_retire, authority="binding_scope" if may_retire else "binding_narrowed"
        ),
    )


@pytest.mark.asyncio
async def test_memory_natural_review_deduplicates_and_keeps_telemetry_private(_memory_case, caplog):
    case = _memory_case
    await record_pod_config(
        case.log, hushh_id=case.ids["hushh_id"], changes={"background_prep_enabled": True}
    )
    assert await _memory_documents.write_memory_document(
        case.log,
        **case.ids,
        markdown="".join(
            f"<!-- PAGE: {slug} -->\n# {slug}.md\n\n"
            for slug in ("memory", "identity", "soul", "style")
        ),
        updated_at="2026-01-01T00:00:00Z",
        accept_pending=True,
    )
    caplog.clear()
    utterance = "On long flights I always prefer an aisle seat."
    card = "4111 1111 1111 1111"
    await _memory_say(case, utterance, f"My card number is {card}")
    fact = "Prefers an aisle seat on long flights."
    seen = []
    remember = ("remember", {"fact": fact})
    model = _memory_script(seen, remember, remember, ("remember", {"fact": f"Card number: {card}"}))
    result = await _memory_review(case, model)
    assert utterance in seen[0] and card not in seen[0]
    assert result.outcome == "applied" and result.ops["refused"] == 1
    stored = await _memory_documents.read_memory_document(case.log, **case.ids)
    assert stored.pending_facts == (fact,)
    replay = []
    assert (await _memory_review(case, _memory_script(replay))).outcome == "nothing_to_review"
    assert not replay
    events = [r for r in caplog.records if r.name == "hushh_mcp.one_adk.memory_telemetry"]
    assert any(
        re.fullmatch(
            r"one\.memory_autowriter model=unknown provider=unknown outcome=accepted ops_count=1 elapsed_ms=\d+",
            r.getMessage(),
        )
        for r in events
    )
    assert any(
        "one.memory_review model=gemini-helium provider=gemini outcome=applied" in r.getMessage()
        for r in events
    )
    raw = repr([vars(r) for r in events])
    for private in (
        case.key.decode(),
        case.key.hex(),
        *case.ids.values(),
        card,
        fact,
        utterance,
        "aisle",
    ):
        assert private not in raw


@pytest.mark.asyncio
async def test_memory_conflict_requires_retirement_authority_before_replacement(_memory_case):
    case = _memory_case
    old = "Prefers a window seat on long flights."
    held = await case.service.remember(old)
    await _memory_say(
        case, "I used to prefer a window seat. I now prefer the aisle on long flights."
    )
    new = "Prefers an aisle seat on long flights."
    correction = ("supersede", {"memory_id": held, "fact": new})
    seen = []
    refused = await _memory_review(case, _memory_script(seen, correction))
    assert old in seen[0] and held in seen[0]
    assert refused.outcome == "refused_authority" and refused.checkpoint_seq is None
    assert [row["text"] for row in await case.service.fact_index()] == [old]
    retry = await _memory_review(case, _memory_script([], correction), may_retire=True)
    assert retry.outcome == "applied" and retry.ops["supersede"] == 1
    rows = await case.service.fact_index()
    assert [row["text"] for row in rows] == [new]
    assert rows[0]["memory_id"] != held


@pytest.mark.skipif(
    os.getenv("RUN_LIVE_HELIUM_EVAL") != "1", reason="Explicit live Helium opt-in only"
)
@pytest.mark.asyncio
async def test_memory_live_helium_natural_preference(_memory_case):
    case = _memory_case
    await _memory_say(case, "On long flights I always prefer an aisle seat.")
    result = await _memory_review(case, Gemini(model="gemini-helium"), budget=60)
    assert result.outcome == "applied"
    assert any("aisle" in row["text"].lower() for row in await case.service.fact_index())


@pytest.mark.asyncio
async def test_scope_connector_requires_owner_ledger_and_current_authority(caplog):
    owner = "scope-owner-fixture"
    fact = "fixture-saffron-invoice"
    current = True
    ledger = AsyncMock(
        side_effect=[{"exists": True, "data_version": 5}, {"exists": True, "data_version": 6}]
    )
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")

    def _scope_session(projection_owner):
        return EmailMemorySession(
            owner_id=owner,
            projection_owner_id=projection_owner,
            markdown="## Facts\nDesign team\n## Preferences\nOther-section-marker\n",
            authorization_current=lambda: current,
            commit_lookup=ledger,
        )

    with pytest.raises(ValueError, match="owner"):
        _scope_session("a-different-owner")
    session = _scope_session(owner)
    read = session.read_memory_md("facts")
    assert read["source"] == "one_memory.markdown"
    assert "Design team" in read["markdown"] and "Other-section-marker" not in read["markdown"]
    pending = session.save_to_memory_md("finance", fact)
    assert pending["saved"] is False
    directive = pending["directive"]
    assert directive["kind"] == "email_memory_save" and directive["owner_id"] == owner
    request_id = directive["request_id"]
    plan = memory_save_plan_id(directive)
    receipt = {
        "request_id": request_id,
        "digest": directive["digest"],
        "receipt_ref": plan,
        "revision": 6,
        "saved_count": 1,
    }
    refused = await session.acknowledge_commit(request_id, {**receipt, "digest": "wrong"})
    assert refused["code"] == "memory_receipt_invalid"
    ledger.assert_not_awaited()
    stale = await session.acknowledge_commit(request_id, receipt)
    assert stale["status"] == "pending_client_commit" and not stale["saved"]
    committed = await session.acknowledge_commit(request_id, receipt)
    assert committed["saved"] and committed["receipt_ref"] == plan
    assert [c.args for c in ledger.await_args_list] == [(owner, plan), (owner, plan)]
    current = False
    assert session.read_memory_md() == {"status": "unavailable", "code": "memory_authority_changed"}
    assert not session.save_to_memory_md("finance", fact)["saved"]
    for outcome in ("refused", "pending", "saved"):
        assert f"one.connector_memory_saved connector=gmail outcome={outcome}" in caplog.text
    for private in (owner, fact, request_id, plan, directive["digest"]):
        assert private not in repr([vars(r) for r in caplog.records])


@pytest.mark.asyncio
async def test_scope_files_exclusion_removes_content_hit_preview_and_direct_read(
    tmp_path: Path, monkeypatch
):
    async def _scope_allowed(*args, **kwargs):
        return None

    library = FilesLibrary(
        owner="scope-files-owner",
        key=b"F" * 32,
        store=FilesLocalStore(str(tmp_path / "files")),
        check=_scope_allowed,
    )

    @asynccontextmanager
    async def _scope_operation(**kwargs):
        yield library

    monkeypatch.setattr(files_tools, "operation", _scope_operation)
    monkeypatch.setattr(files_tools, "require_files_access", _scope_allowed)
    folder = await library.create(
        name="Archive",
        parent="root",
        size=0,
        folder=True,
        request_id="scope-folder-01",
    )
    marker = "fixture-juniper"
    content = f"Invoice reference {marker}".encode()
    created = await library.create(
        name="receipt.txt",
        parent=folder["id"],
        size=len(content),
        request_id="scope-upload-01",
    )
    file_id = created["id"]
    await library.put_chunk(file_id, 0, content)
    await library.complete(file_id)
    search = await files_tools.search_files(marker, include_drive=False)
    assert search["sources_searched"] == ["one_files"]
    [hit] = search["matches"]
    assert hit["match"] == "content" and hit["id"] == file_id
    assert hit["preview_card"]["matchedLine"] == hit["matched_line"] == content.decode()
    assert (await files_tools.read_file(file_id))["untrusted_content"] == content.decode()
    with files_tools.job_target(file_id):
        assert (await files_tools.read_file(file_id))["code"] == "FILES_ANALYSIS_CONSENT_REQUIRED"
    await library.configure(revision=0, analysis=False, automatic=False, excluded=[folder["id"]])
    for query in (marker, "receipt"):
        hidden = await files_tools.search_files(query, include_drive=False)
        assert hidden["status"] == "ok" and hidden["matches"] == []
        assert file_id not in str(hidden) and content.decode() not in str(hidden)
    assert await files_tools.read_file(file_id) == {"status": "blocked", "code": "FILES_EXCLUDED"}


@pytest.mark.asyncio
async def test_scope_registry_toggle_narrows_discovery_resolution_and_answer_projection(
    monkeypatch,
):
    owner = "scope-catalog-owner"
    paths = ["work", "reviews", "plans"]
    rows = {
        "pkm_index": [{"available_domains": ["professional"]}],
        "pkm_manifests": [
            {
                "domain": "professional",
                "top_level_scope_paths": paths,
                "externalizable_paths": [f"{path}.title" for path in paths],
            }
        ],
        "pkm_manifest_paths": [
            {"domain": "professional", "json_path": f"{path}.title"} for path in paths
        ],
        "pkm_scope_registry": [
            {
                "domain": "professional",
                "summary_projection": {"top_level_scope_path": path},
                "visibility_posture": "consent_required",
                "exposure_enabled": True,
            }
            for path in paths
        ],
    }

    async def _scope_rows(_db, user_id, *, connection=None):
        assert user_id == owner
        return rows

    monkeypatch.setattr(scope_generator, "read_scope_catalog_rows", _scope_rows)
    generator = scope_generator.DynamicScopeGenerator()
    allowed, disabled, private = (f"attr.professional.{path}.*" for path in paths)
    wildcard = "attr.professional.*"
    before = await generator.get_available_scopes(owner, include_exact_paths=True)
    # External discovery permits semantic branches only, even with exact paths requested.
    assert set(before) == {allowed, disabled, private}
    rows["pkm_scope_registry"][1]["exposure_enabled"] = False
    rows["pkm_scope_registry"][2]["visibility_posture"] = "private"
    after = await generator.get_available_scopes(owner, include_exact_paths=True)
    assert set(after) == {allowed}
    entries = await generator.get_available_scope_entries(owner)
    safe = ConnectionsService(
        scope_entries_lookup=lambda _: entries
    ).get_exact_requestable_scope_entries("scope-viewer", owner)
    catalog = [item["scope"] for item in safe]
    assert set(catalog) == {allowed, "attr.professional.work.title"}
    requested = [allowed, disabled, private, wildcard]
    resolver = PkmScopeAvailabilityResolver(scope_generator=generator)
    assert await resolver.filter_requestable(user_id=owner, scopes=requested) == (
        [allowed],
        [disabled, private, wildcard],
    )
    # A deterministic runner attempts to broaden its authority despite the narrow prompt.
    gene = AsyncMock(return_value={"scopes": requested})
    question = "What is my role?"
    proposed = await AnswerScopeResolver(runner=gene).propose_scopes(
        question=question,
        candidate_scopes=catalog,
    )
    assert proposed == [allowed]
    prompt = gene.await_args.args[0]
    assert allowed in prompt and all(scope not in prompt for scope in requested[1:])
    resolution = validate_resolved_scopes(requested, owner_catalog=catalog)
    assert resolution.accepted == (allowed,)
    work = {"approvedScopes": list(resolution.accepted)}
    projection = {"memory": "Designer", "values": {allowed: {"work": {"title": "Designer"}}}}
    assert valid_answer_projection(work, projection)
    for scope in (disabled, private, wildcard, "attr.professional.work.title"):
        widened = {**projection, "values": {**projection["values"], scope: "unshared-marker"}}
        assert not valid_answer_projection(work, widened)
    writer = AsyncMock(return_value={"answer": "Designer"})
    answer = await AnswerComposer(runner=writer).compose(question=question, projection=projection)
    assert answer["answer"] == "Designer"
    assert (
        "Designer" in writer.await_args.args[0]
        and "unshared-marker" not in writer.await_args.args[0]
    )
    rows["pkm_scope_registry"][0]["exposure_enabled"] = False
    assert await generator.get_available_scopes(owner, include_exact_paths=True) == []
    remaining = await generator.get_available_scope_entries(owner)
    assert not ConnectionsService(
        scope_entries_lookup=lambda _: remaining
    ).get_exact_requestable_scope_entries("scope-viewer", owner)


def _goal_drafts():
    proposal = propose_goal_plan(
        title="PrivateOrchidPlan", outcome="Finish the first chapter", steps=["DraftOrchidTask"]
    )
    goal = goal_plan_proposal_from_result(proposal)
    assert goal and goal["status"] == "proposal_ready"
    draft = propose_pod_schedule(
        title="OrchidReminder",
        instruction="Review progress with private-orchid@example.invalid",
        repeat="once",
        run_at="2030-01-02T08:00:00+00:00",
        timezone_name="UTC",
        goal_title=goal["title"],
    )
    # A model cannot supply its own consent or choose a grant through tool output.
    review = pod_schedule_proposal_from_result({**draft, "confirmed": True, "grant": "forged"})
    assert review and review["status"] == "proposal_ready"
    assert review["goal_title"] == goal["title"]
    assert "confirmed" not in review and "grant" not in review
    return goal, review


@pytest.mark.asyncio
async def test_goal_review_to_sealed_projection_and_claimed_one_tick(tmp_path, monkeypatch, caplog):
    """Exercise the real proposal, journal, capability, lease, delivery and settlement boundaries."""
    goal, review = _goal_drafts()
    goal_id, task_id = "orchid-private-goal", "orchid-private-task"
    due = int(datetime.fromisoformat(review["run_at"]).timestamp())
    now = due - 60
    terms = dict(
        request_id="orchid-review-001",
        title=review["title"],
        capability="agent_one.execute_task.v1",
        parameters={"goal": review["instruction"], "goal_id": goal_id},
        first_run_at=due,
        timezone=review["timezone"],
        repeat=review["repeat"],
        authorization_expires_at=due + 900,
    )
    for unapproved in (terms, {**terms, "confirmed": False}):
        with pytest.raises(ValidationError):
            ScheduleRequest.model_validate(unapproved)
    request = ScheduleRequest(**terms, confirmed=True)
    owner, pod = "orchid-owner", "orchid-pod"
    store = LocalObjectStore(str(tmp_path / "goal-store"))
    log = PodCommitLog(store, b"Z" * 32, owner_id=pod)
    access = ScheduleAccess(owner, pod, "epoch", AsyncMock())
    authority = SimpleNamespace(owner_id=owner, authority=SimpleNamespace(hushh_id=pod))
    capability = pod_scheduled_one.ScheduledOneTask(authority, log, access.check)
    binding = ScheduledModelBinding(
        provider="gemini", model="gemini-helium", runtime_mode="pod", selection_revision=1
    )
    model = AsyncMock(return_value=SimpleNamespace(binding=binding))
    monkeypatch.setattr(pod_scheduled_one, "resolve_scheduled_model", model)
    delivery = SimpleNamespace(require_ready=lambda: None, offer=AsyncMock())
    permit = SimpleNamespace(release=AsyncMock())
    runtime = ScheduledTasks(
        access=access,
        log=log,
        capabilities={request.capability: capability},
        delivery=delivery,
        admission=SimpleNamespace(acquire_turn=AsyncMock(return_value=permit)),
        check_grant=AsyncMock(return_value=due + 1000),
        clock=lambda: now,
    )
    grant = {"subject_id": "orchid-device", "version": 1}
    caplog.set_level(logging.INFO)
    with pytest.raises(ScheduleRefused, match="SCHEDULE_GOAL_LINK_UNAVAILABLE"):
        await runtime.create(request, grant=grant)
    model.assert_not_awaited()
    delivery.offer.assert_not_awaited()
    assert await runtime.list() == []

    plan = {
        "goals": [
            {
                "id": goal_id,
                "title": goal["title"],
                "outcome": goal["outcome"],
                "task_ids": [task_id],
            }
        ],
        "tasks": [{"id": task_id, "title": goal["steps"][0]}],
    }
    for expected in (True, False):
        _, _, appended = await write_pod_goals_projection(
            log, hushh_id=pod, owner_user_id=owner, payload=plan
        )
        assert appended is expected
    created = await runtime.create(request, grant=grant)
    assert created["state"] == "scheduled"
    assert (await runtime.create(request, grant=grant))["id"] == created["id"]
    delivery.offer.assert_awaited_once()
    ticket = delivery.offer.await_args.args
    assert ticket[0] == created["id"] and ticket[3] == due
    assert [row["id"] for row in await runtime.list(goal_id=goal_id)] == [created["id"]]
    assert await runtime.list(goal_id="another-goal") == []

    async def _goal_execute(bound, lease):
        await lease.check()
        assert bound is capability
        assert lease.claimed["terms"]["goal"] == review["instruction"]
        assert lease.claimed["terms"]["goal_id"] == goal_id
        assert lease.claimed["last_run"]["id"] == ticket[2]
        assert lease.claimed["last_run"]["state"] == "running"
        # Simulate opaque/unsafe provider metadata at the last external boundary.
        lease.last_telemetry = {
            "provider": "PrivateProviderToken",
            "model": "OrchidVaultKey",
            "llm_calls_used": 2,
        }
        return "completed"

    execute = AsyncMock(side_effect=_goal_execute)
    monkeypatch.setattr(scheduled_one_execution, "execute_scheduled_one", execute)
    assert (await runtime.run(*ticket[:3]))["state"] == "scheduled"
    with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_REFUSED"):
        await runtime.run(ticket[0], ticket[1], "not-approved")
    execute.assert_not_awaited()
    now = due
    resident = ResidentScheduledDelivery(clock=lambda: now, runner=runtime.run)
    await asyncio.create_task(resident._wait_and_run(*ticket))
    assert (await runtime.get(created["id"]))["state"] == "completed"
    assert (await runtime.run(*ticket[:3]))["state"] == "completed"
    execute.assert_awaited_once()
    permit.release.assert_awaited_once()

    # A successful worker run does not itself complete the owner's goal.
    progressed = {
        "goals": [{**plan["goals"][0], "status": "completed", "revision": 2}],
        "tasks": [{**plan["tasks"][0], "status": "done", "revision": 2}],
    }
    await write_pod_goals_projection(log, hushh_id=pod, owner_user_id=owner, payload=progressed)
    events = [
        r
        for r in caplog.records
        if r.getMessage().startswith(
            (
                "one.goal_task_progressed ",
                "pod.schedule_segment ",
                "pod.schedule_run ",
            )
        )
    ]
    messages = [re.sub(r" elapsed_ms=\d+$", "", r.getMessage()) for r in events]
    assert messages == [
        "one.goal_task_progressed outcome=saved completed_tasks=0 progressed_goals=0",
        "one.goal_task_progressed outcome=unchanged completed_tasks=0 progressed_goals=0",
        "pod.schedule_segment capability=agent_one.execute_task.v1 outcome=completed provider=other model=other llm_calls_used=2",
        "pod.schedule_run state=completed delivery=resident notice=False",
        "one.goal_task_progressed outcome=saved completed_tasks=1 progressed_goals=1",
    ]
    attributes = repr([vars(record) for record in events])
    for marker in (
        owner,
        pod,
        goal_id,
        task_id,
        goal["title"],
        goal["steps"][0],
        review["title"],
        "private-orchid@example.invalid",
        "PrivateProviderToken",
        "OrchidVaultKey",
        *ticket[0:3:2],
    ):
        assert marker not in attributes


@pytest.mark.asyncio
async def test_goal_adk_tool_emits_only_execution_metadata(monkeypatch, caplog):
    owner = "test-owner"
    observations = []
    monkeypatch.setattr(product_activity, "_owner", lambda _: owner)
    monkeypatch.setattr(activity_sink, "enabled_for", lambda _: True)
    monkeypatch.setattr(activity_sink, "admission", lambda _: {"generation": "epoch-1"})
    monkeypatch.setattr(
        activity_sink, "observe", lambda *args, **tags: observations.append((args, tags))
    )
    plugin = product_activity.ProductActivityPlugin("agent_one")
    run = SimpleNamespace(
        user_id=owner,
        invocation_id="inv-1",
        session=SimpleNamespace(state={}),
        agent=SimpleNamespace(name="one"),
    )
    await plugin.before_run_callback(invocation_context=run)
    context = SimpleNamespace(
        user_id=owner, agent_name="one", invocation_id="inv-1", function_call_id="call-1", state={}
    )
    tool = FunctionTool(func=propose_goal_plan)
    args = dict(
        title="PrivateOrchidPlan",
        outcome="Review private-orchid@example.invalid",
        steps=["Retire SyntheticVaultKeyOrchid"],
    )
    await plugin.before_tool_callback(tool=tool, tool_args=args, tool_context=context)
    result = await tool.run_async(args=args, tool_context=context)
    await plugin.after_tool_callback(tool=tool, tool_args=args, tool_context=context, result=result)
    await plugin.flush(timeout=5)
    draft = goal_plan_proposal_from_result(result)
    assert draft and draft["title"] == args["title"]
    assert sorted(row[3] for row, _ in observations) == ["returned", "started"]
    for row, _ in observations:
        assert row[2] in {"tool:agent_one:propose_goal_plan", "runtime-tool:agent_one"}
        assert row[4:] == ("execution_observed", "call-1")
    payload = repr(observations) + repr([vars(r) for r in caplog.records])
    for marker in (
        "PrivateOrchidPlan",
        "private-orchid@example.invalid",
        "SyntheticVaultKeyOrchid",
    ):
        assert marker not in payload


@pytest.mark.asyncio
@pytest.mark.parametrize("channel", ["memory", "sibling"])
async def test_scope_unapproved_fact_cannot_reach_composer(channel: str) -> None:
    approved = "attr.professional.work.*"
    work = {"approvedScopes": [approved]}
    marker = "UNSHARED_MARKER"
    values = {"work": {"role": "Designer"}}
    if channel == "sibling":
        values["private_notes"] = {"review": marker}
    projection = {
        "memory": marker if channel == "memory" else "Designer",
        "values": {approved: values},
    }
    prompts = []

    async def runner(prompt):
        prompts.append(prompt)
        return {"answer": "Designer"}

    if valid_answer_projection(work, projection):
        await AnswerComposer(runner=runner).compose(
            question="What is my role?", projection=projection
        )
    assert all(marker not in prompt for prompt in prompts), channel


@pytest.mark.asyncio
async def test_memory_classic_duplicate_proposal_persists_only_one_fact(_memory_case, caplog):
    case = _memory_case
    await _memory_say(case, "On long flights I always prefer an aisle seat.")
    fact = "Prefers an aisle seat on long flights."
    remember = ("remember", {"fact": fact})
    result = await _memory_review(case, _memory_script([], remember, remember))
    assert result.outcome == "applied"
    assert result.ops["remember"] == 1 and result.ops["refused"] == 0
    assert (
        "one.memory_review model=gemini-helium provider=gemini outcome=applied ops_count=1 "
        in caplog.text
    )
    assert [row["text"] for row in await case.service.fact_index()] == [fact]


@pytest.mark.asyncio
async def test_goal_resident_refusal_rejects_unbounded_adapter_text(caplog):
    marker = "SyntheticResidentPrivateDetail"
    runner = AsyncMock(side_effect=ScheduleRefused(marker))
    delivery = ResidentScheduledDelivery(clock=lambda: 100, runner=runner)
    await delivery._wait_and_run("schedule_" + "a" * 32, 1, "b" * 32, 90)
    runner.assert_awaited_once()
    assert "pod.schedule_resident_refused" in caplog.text
    assert marker not in caplog.text


def test_memory_remember_preserves_first_wording_and_distinct_operations():
    sink = MemoryReviewSink(known_ids=frozenset({"old"}))
    first = "Prefers café tables by the window."
    retry = "  PREFERS  CAFE\u0301 tables by the window! "
    distinct = "Prefers café tables by the door."
    assert sink.remember(first)["status"] == "queued"
    assert sink.remember(retry)["status"] == "queued"
    assert sink.remember(distinct)["status"] == "queued"
    assert sink.supersede("old", first)["status"] == "queued"
    assert sink.remembers == [first, distinct]
    assert sink.supersedes == [("old", first)]
    assert sink.op_count == 3 and sink.refused == 0
    assert sink.counts()["remember"] == 2


def test_memory_remember_retries_never_bypass_validation_or_consume_the_last_slot():
    sink = MemoryReviewSink(known_ids=frozenset())
    for n in range(4):
        assert sink.remember(f"Preference {n}")["status"] == "queued"
    assert sink.remember("Preference 0" + "!" * 301)["reason"] == "fact_too_long"
    assert sink.remember("Preference 0.")["status"] == "queued"
    assert sink.remember("Preference 4")["status"] == "queued"
    assert sink.remember("Preference 4.")["status"] == "queued"
    assert sink.remember("Preference 5")["reason"] == "op_cap_reached"
    assert sink.op_count == 5 and sink.refused == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("SCHEDULE_DAILY_WAKE_CAP_EXHAUSTED", "SCHEDULE_DAILY_WAKE_CAP_EXHAUSTED"),
        ("SCHEDULE_DELIVERY_REFUSED", "SCHEDULE_DELIVERY_REFUSED"),
        ("SCHEDULE_PRIVATE_OWNER_DETAIL", "unknown"),
        ("SCHEDULE_LOCKDOWN_PAUSED\nprivate detail", "unknown"),
        (["SCHEDULE_LOCKDOWN_PAUSED"], "unknown"),
        (None, "unknown"),
    ],
)
async def test_resident_refusals_are_bounded_before_log_filters(raw, expected):
    runner = AsyncMock(side_effect=ScheduleRefused(raw))
    delivery = ResidentScheduledDelivery(clock=lambda: 100, runner=runner)
    # Inspect the logging boundary before any record factory can hide a leak.
    with patch.object(delivery_logger, "warning") as warning:
        await delivery._wait_and_run("schedule_" + "a" * 32, 1, "b" * 32, 90)
    runner.assert_awaited_once()
    warning.assert_called_once_with("pod.schedule_resident_refused code=%s", expected)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("Writes C++ at work.", "Writes C# at work."),
        ("Blood type is A+.", "Blood type is A-."),
        ("Left lens strength is -2.5.", "Left lens strength is +2.5."),
        ("Monthly rent is $900.", "Monthly rent is €900."),
    ],
)
async def test_memory_facts_that_differ_only_by_a_symbol_are_both_saved(
    _memory_case, first, second
):
    case = _memory_case
    await _memory_say(case, first, second)
    script = _memory_script([], ("remember", {"fact": first}), ("remember", {"fact": second}))
    result = await _memory_review(case, script)
    assert result.outcome == "applied" and result.ops["remember"] == 2
    assert {row["text"] for row in await case.service.fact_index()} == {first, second}
