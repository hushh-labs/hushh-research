# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Offline Helium contracts. The sealed Pod copy is the sole input after app lock."""

import logging
import re
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import memory_page_tools as wiki
from hushh_mcp.one_adk.core_files_tools import PodCommitLogCoreFilesStore
from hushh_mcp.one_adk.memory_review import MemoryReviewPolicy, run_memory_review
from hushh_mcp.one_adk.memory_telemetry import (
    classify_wiki_projection_error,
    record_connector_memory_saved,
    record_goal_task_progressed,
    record_memory_event,
    record_wiki_projection_event,
    safe_model,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services import pod_memory_service
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import record_pod_config

CORE = "".join(
    f"<!-- PAGE: {slug} -->\n# {slug}.md\n\n" for slug in ("memory", "identity", "soul", "style")
)
FACT = "Likes masala chai, no sugar."
DOC = CORE + "<!-- PAGE: food | folder: preferences -->\n# Beverages\n- " + FACT + "\n"
CLAIM = "wcl_84e8bfbf85f771ae"  # App memory-v3 fixture.
OWNER = {"hushh_id": "hid-private", "owner_user_id": "owner-private"}


def test_only_removed_body_contributes_to_fence():
    def entries(before):
        return store._compute_next_deletion_fence(
            **OWNER, previous_record={"markdown": before}, next_markdown=CORE
        ).entries

    expected = entries(FACT)
    assert expected and all(isinstance(e, store.DeletionFenceEntry) for e in expected)
    assert entries(DOC) == expected
    assert entries(DOC.replace("Beverages", "Flowers").replace("food", "garden")) == expected


@pytest.fixture
def log(tmp_path, monkeypatch):
    sealed = PodCommitLog(LocalObjectStore(str(tmp_path)), b"x" * 32, owner_id=OWNER["hushh_id"])
    monkeypatch.setenv("HUSSH_ID", OWNER["hushh_id"])
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: sealed)
    yield sealed
    store.clear_deletion_fence_cache(OWNER["owner_user_id"])


@pytest.mark.asyncio
async def test_helium_locked_app_mirror_and_telemetry(log, caplog):
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    source = {"name": "private-menu.txt", "compiled_at": "2026-01-01T00:00:00Z"}
    assert await store.write_memory_document(
        log,
        **OWNER,
        markdown=DOC,
        updated_at=source["compiled_at"],
        provenance={"uploads": [{**source, "fact_ids": [CLAIM]}]},
    )
    assert await PodCommitLogCoreFilesStore(log).list_overrides(OWNER["owner_user_id"]) == {}
    await record_pod_config(
        log, hushh_id=OWNER["hushh_id"], changes={"background_prep_enabled": True}
    )
    background = await store.read_memory_document(log, **OWNER, background=True)
    assert background is not None and background.markdown == DOC
    locked = SimpleNamespace(state={STATE_USER_ID: OWNER["owner_user_id"]})
    hit = (await wiki.search_wiki("chai", locked))["results"][0]
    page = await wiki.read_wiki_page(hit["page_id"], locked)
    assert page["claims"][0]["claim_id"] == CLAIM
    trace = await wiki.trace_claim(CLAIM, locked)
    assert trace["page_id"] == hit["page_id"]
    assert trace["sources"] == [{"kind": "uploaded_document", **source}]
    foreign = SimpleNamespace(state={STATE_USER_ID: "other-private"})
    assert (await wiki.trace_claim(CLAIM, foreign))["status"] != "ok"

    assert await store.write_memory_document(
        log,
        **OWNER,
        markdown=DOC.replace("masala chai", "oolong tea"),
        updated_at="2026-01-02T00:00:00Z",
    )
    stale = SimpleNamespace(state={**locked.state, "hussh:pkm_context": DOC})
    for context in (locked, stale):
        assert (await wiki.trace_claim(CLAIM, context))["status"] == "absent"
        assert (await wiki.search_wiki("chai", context))["status"] == "absent"
    assert (await wiki.search_wiki("oolong", locked))["status"] == "ok"
    assert not await store.write_memory_document(
        log, **OWNER, markdown=DOC, updated_at=source["compiled_at"]
    )
    await record_pod_config(
        log, hushh_id=OWNER["hushh_id"], changes={"session_only_lockdown": True}
    )
    restricted = await store.read_memory_document(log, **OWNER, background=True)
    assert restricted is not None and restricted.markdown is None and restricted.uploads == ()
    await log.fence_for_erasure(owner_id=OWNER["hushh_id"], attempt_id="attempt-private")
    assert (await wiki.search_wiki("oolong", locked))["status"] == "unavailable"

    events = [m for m in caplog.messages if m.startswith("one.")]
    assert all(
        re.fullmatch(
            r"one\.(memory_autowriter|wiki_recall|core_files_sync) model=unknown provider=unknown "
            r"outcome=(ok|accepted|stale|absent|unavailable) ops_count=[01] elapsed_ms=\d+",
            m,
        )
        for m in events
    )
    assert sum("wiki_recall" in m and "outcome=ok ops_count=1" in m for m in events) == 4
    assert sum("memory_autowriter" in m and "outcome=accepted" in m for m in events) == 2
    assert any("outcome=stale ops_count=0" in m for m in events)
    assert any("core_files_sync" in m for m in events)


@pytest.mark.asyncio
async def test_review_labels_only_actual_helium_and_never_logs_arbitrary_labels(caplog):
    caplog.set_level(logging.INFO)
    for model, provider in (("gemini-helium", "gemini"), ("private-model", "private-provider")):
        await run_memory_review(
            memory_service=None,
            model=None,
            runtime_provider=provider,
            runtime_model=model,
            reason="close",
            budget_seconds=1,
            max_records=1,
            session_owner_id="private-owner",
            policy=MemoryReviewPolicy(authority="private-authority"),
        )
    assert (
        "one.memory_review model=gemini-helium provider=gemini outcome=disabled ops_count=0"
        in caplog.text
    )
    assert (
        "one.memory_review model=other provider=other outcome=disabled ops_count=0" in caplog.text
    )
    assert "private-" not in caplog.text


@pytest.mark.asyncio
async def test_failed_mirror_preserves_refusal_and_closes_unknown_labels(log, caplog):
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    with pytest.raises(store.MemoryDocumentRefused, match="MEMORY_DOCUMENT_INVALID"):
        await store.write_memory_document(
            log, **OWNER, markdown="private-markdown", updated_at="2026-01-02T00:00:00Z"
        )
    record_memory_event("wiki_recall", "private-outcome", 0, 1)
    assert "outcome=failed ops_count=0" in caplog.text
    assert "outcome=unknown ops_count=0" in caplog.text
    assert "private-" not in caplog.text


@pytest.mark.asyncio
async def test_telemetry_failure_cannot_discard_an_accepted_write(monkeypatch):
    from hushh_mcp.one_adk import memory_telemetry

    def broken_adapter(*_args):
        raise RuntimeError("telemetry unavailable")

    monkeypatch.setattr(memory_telemetry.logger, "info", broken_adapter)

    @memory_telemetry.measure_memory_operation("memory_autowriter")
    async def accepted():
        return True

    assert await accepted() is True


@pytest.mark.parametrize(
    ("raw_model", "raw_provider", "expected_model", "expected_provider"),
    [
        ("gemini-helium", "gemini", "gemini-helium", "gemini"),
        ("models/gemini-helium-001", "vertex", "gemini-helium", "vertex"),
        ("gemini-4-hydrogen", "gemini", "gemini-4-hydrogen", "gemini"),
        (
            "publishers/google/models/gemini-4-hydrogen-preview",
            "vertex",
            "gemini-4-hydrogen",
            "vertex",
        ),
        ("puppy-one", "puppy", "puppy-one", "puppy"),
        ("/private/local/qwen3-8b-q4.gguf", "puppy", "puppy-one", "puppy"),
        ("azure-openai", "azure_openai", "azure-openai", "azure_openai"),
        ("private-corp-gpt5-deployment", "azure_openai", "azure-openai", "azure_openai"),
        ("private-corp-gpt5-deployment", "azure-openai", "azure-openai", "azure_openai"),
        ("private-model", "private-provider", "other", "other"),
        ("", "", "unknown", "unknown"),
    ],
)
def test_safe_model_classifies_canonical_families_without_leaking_custom_names(
    caplog, raw_model, raw_provider, expected_model, expected_provider
):
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    assert safe_model(raw_model, raw_provider) == expected_model
    record_memory_event(
        "memory_autowriter",
        "applied",
        1,
        12,
        model=raw_model,
        provider=raw_provider,
    )
    assert (
        f"one.memory_autowriter model={expected_model} provider={expected_provider} "
        "outcome=applied ops_count=1 elapsed_ms=12"
    ) in caplog.text
    assert "private-" not in caplog.text
    assert "qwen3" not in caplog.text


@pytest.mark.asyncio
async def test_wiki_projection_connector_and_goal_counters_are_content_free_and_fail_safe(
    tmp_path, caplog, monkeypatch
):
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import memory_telemetry
    from hushh_mcp.services import pod_goals_projection as goals
    from hushh_mcp.services.email_oss.memory import EmailMemorySession, memory_save_plan_id
    from hushh_mcp.services.pod_files.storage import FilesLocalStore
    from hushh_mcp.services.wiki_memory.contracts import WikiRefused
    from hushh_mcp.services.wiki_memory.library import WikiLibrary
    from hushh_mcp.services.wiki_memory.writer import CaptureEventInput, WikiKnowledgeWriter

    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")

    # 1. Error bucket classification strips arbitrary text.
    assert classify_wiki_projection_error(None) == "none"
    assert classify_wiki_projection_error("WIKI_PKM_INVENTORY_INCOMPLETE") == (
        "WIKI_PKM_INVENTORY_INCOMPLETE"
    )
    assert classify_wiki_projection_error(WikiRefused("WIKI_CONFLICT", 409)) == "WIKI_CONFLICT"
    assert classify_wiki_projection_error("WIKI_PKM_CUSTOM_FUTURE") == "WIKI_PKM_SYNC_FAILED"
    assert classify_wiki_projection_error("private-secret-message") == "WIKI_UNKNOWN_ERROR"

    # 2. Wiki writer emits zero-PII materialized/retracted counts on capture + withdrawal.
    async def _allowed() -> None:
        return None

    library = WikiLibrary(
        owner="private-owner",
        key=b"k" * 32,
        store=FilesLocalStore(str(tmp_path / "wiki")),
        check=_allowed,
        account_generation=1,
        library_id="private-lib",
    )
    writer = WikiKnowledgeWriter(library)
    cap_res = await writer.capture_events(
        [
            CaptureEventInput(
                conversation_id="private-conv-1",
                event_id="evt-1",
                role="user",
                content="private-user-fact Prefers espresso in Seattle.",
            )
        ]
    )
    assert cap_res["status"] == "saved" and len(cap_res["saved_claim_ids"]) == 1
    await writer.withdraw_capture(conversation_id="private-conv-1")

    # 3. Gmail connector memory ack emits saved + refused counters without fact text.
    lookup = AsyncMock(return_value={"exists": True, "data_version": 9})
    email_session = EmailMemorySession(
        owner_id="private-owner",
        projection_owner_id="private-owner",
        markdown="# memory.md\n\n## Facts\n",
        authorization_current=lambda: True,
        commit_lookup=lookup,
    )
    pending = email_session.save_to_memory_md("finance", "private-invoice-note on Fridays.")
    directive = pending["directive"]
    bad = await email_session.acknowledge_commit(directive["request_id"], {"request_id": "bad"})
    assert bad["code"] == "memory_receipt_invalid"
    committed = await email_session.acknowledge_commit(
        directive["request_id"],
        {
            "request_id": directive["request_id"],
            "digest": directive["digest"],
            "receipt_ref": memory_save_plan_id(directive),
            "revision": 9,
            "saved_count": 1,
        },
    )
    assert committed["saved"] is True

    # 4. Goals snapshot save emits newly completed task/goal deltas without titles or IDs.
    goals_log = PodCommitLog(LocalObjectStore(str(tmp_path / "goals")), b"G" * 32, owner_id="pod_g")
    await goals.save_goals_snapshot(
        goals_log,
        hushh_id="pod_g",
        owner_user_id="private-owner",
        payload={
            "goals": [
                {
                    "id": "private-goal-1",
                    "title": "private-title",
                    "status": "active",
                    "revision": 1,
                }
            ],
            "tasks": [
                {
                    "id": "private-task-1",
                    "title": "private-step",
                    "status": "pending",
                    "revision": 1,
                }
            ],
        },
    )
    await goals.save_goals_snapshot(
        goals_log,
        hushh_id="pod_g",
        owner_user_id="private-owner",
        payload={
            "goals": [
                {
                    "id": "private-goal-1",
                    "title": "private-title",
                    "status": "completed",
                    "revision": 2,
                }
            ],
            "tasks": [
                {"id": "private-task-1", "title": "private-step", "status": "done", "revision": 2}
            ],
        },
    )
    await goals.clear_pod_goals_projection(
        goals_log, hushh_id="pod_g", owner_user_id="private-owner"
    )

    assert (
        "one.wiki_projection outcome=saved materialized=1 candidate=0 conflicted=0 retracted=0 error_code=none"
        in caplog.text
    )
    assert (
        "one.wiki_projection outcome=withdrawn materialized=0 candidate=0 conflicted=0 retracted=1 error_code=none"
        in caplog.text
    )
    assert "one.connector_memory_saved connector=gmail outcome=refused ops_count=0" in caplog.text
    assert "one.connector_memory_saved connector=gmail outcome=saved ops_count=1" in caplog.text
    assert (
        "one.goal_task_progressed outcome=saved completed_tasks=1 progressed_goals=1" in caplog.text
    )
    assert (
        "one.goal_task_progressed outcome=cleared completed_tasks=0 progressed_goals=0"
        in caplog.text
    )
    assert "private-" not in caplog.text

    # 5. Broken logging sink can never raise out of telemetry helpers.
    monkeypatch.setattr(
        memory_telemetry.logger, "info", lambda *_a: (_ for _ in ()).throw(OSError())
    )
    record_wiki_projection_event(outcome="saved", materialized_count=1)
    record_connector_memory_saved(connector="plaid", outcome="saved", ops_count=2)
    record_goal_task_progressed(outcome="saved", completed_tasks=1, progressed_goals=1)


@pytest.mark.asyncio
async def test_review_capture_deduplicates_without_rewriting_provenance(log, caplog):
    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    assert await store.append_reviewed_memory_fact(log, **OWNER, fact=FACT) is None
    assert "outcome=absent ops_count=0" in caplog.text
    source = {
        "name": "private-menu.txt",
        "compiled_at": "2026-01-01T00:00:00Z",
        "fact_ids": [CLAIM],
    }
    assert await store.write_memory_document(
        log,
        **OWNER,
        markdown=DOC,
        updated_at=source["compiled_at"],
        accept_pending=True,
        provenance={"uploads": [source], "first_saved": {CLAIM: "2026-01-01"}},
    )
    await record_pod_config(
        log, hushh_id=OWNER["hushh_id"], changes={"background_prep_enabled": True}
    )
    caplog.clear()
    original = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    assert await store.append_reviewed_memory_fact(log, **OWNER, fact=FACT) == CLAIM
    assert await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY) == original

    fact = "calendar: Prefers meetings before noon."
    claim = await store.append_reviewed_memory_fact(log, **OWNER, fact=fact)
    assert claim == wiki.memory_claim_id(fact)
    captured = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    assert await store.append_reviewed_memory_fact(log, **OWNER, fact=fact.upper()) == claim
    assert await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY) == captured
    doc = await store.read_memory_document(log, **OWNER)
    assert doc is not None and doc.pending_facts == (fact,)
    assert doc.uploads == (source,) and doc.first_saved == {CLAIM: "2026-01-01"}

    await record_pod_config(
        log, hushh_id=OWNER["hushh_id"], changes={"session_only_lockdown": True}
    )
    with pytest.raises(store.MemoryDocumentRefused, match="MEMORY_BACKGROUND_DISABLED"):
        await store.append_reviewed_memory_fact(log, **OWNER, fact=fact)
    assert await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY) == captured
    events = [line for line in caplog.messages if line.startswith("one.memory_autowriter ")]
    assert len(events) == 4
    assert sum("outcome=unchanged ops_count=0" in line for line in events) == 2
    assert sum("outcome=accepted ops_count=1" in line for line in events) == 1
    assert sum("outcome=refused ops_count=0" in line for line in events) == 1
    assert not any(value in line for line in events for value in (CLAIM, fact, "private", "noon"))


@pytest.mark.asyncio
async def test_review_capture_failure_propagates_without_telemetry_content(
    log, monkeypatch, caplog
):
    from unittest.mock import AsyncMock

    caplog.set_level(logging.INFO, logger="hushh_mcp.one_adk.memory_telemetry")
    monkeypatch.setattr(log, "require_open", AsyncMock(side_effect=RuntimeError("private reason")))
    with pytest.raises(RuntimeError, match="private reason"):
        await store.append_reviewed_memory_fact(log, **OWNER, fact=FACT)
    assert "outcome=failed ops_count=0" in caplog.text
    assert "private" not in caplog.text and FACT not in caplog.text
