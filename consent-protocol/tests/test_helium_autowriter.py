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
from hushh_mcp.one_adk.memory_telemetry import record_memory_event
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
