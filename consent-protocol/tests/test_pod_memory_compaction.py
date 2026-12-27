# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Compaction of the read projection may change placement, never ownership or evidence."""

import logging

import pytest

from hushh_mcp.one_adk.memory_page_tools import MemoryDocumentPages, memory_claim_id
from hushh_mcp.services.pod_memory_compaction import compact_memory_index

_CORE = "<!-- PAGE: memory -->\n# memory.md\n"
_OTHER = "<!-- PAGE: identity | owner -->\n# identity.md\n- Owner text\n"
_DETAILS = "".join(f"- 項目 {i}\n  - 同じ行\n" for i in range(150))
_TOPIC = "<!-- PAGE: more-facts | folder: notes -->\n# More facts\n- Older record\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["", _TOPIC])
async def test_compact_read_preserves_claims_sources_and_links(prefix, caplog):
    code = "```text\n- Do not move\n```\n"
    original = prefix + _CORE + code + _DETAILS + _OTHER
    with caplog.at_level(logging.INFO, logger="hushh_mcp.services.pod_memory_compaction"):
        compacted = compact_memory_index(original)
    events = [r.message for r in caplog.records if r.message.startswith("one.wiki_compaction")]
    assert len(events) == 1
    assert (
        events[0]
        .removeprefix("one.wiki_compaction outcome=projected moved_blocks_count=")
        .isdigit()
    )
    claim = memory_claim_id("項目 0")
    upload = {"name": "notes.md", "compiled_at": "2026-12-24", "fact_ids": [claim]}
    view = MemoryDocumentPages(compacted, [upload], {claim: "2026-12-20"})
    by_slug = {page["slug"]: page for page in view.pages}
    memory = by_slug["memory"]
    assert len(memory["body"].encode()) <= 2000
    assert code in memory["body"] and "項目 149" in memory["body"]
    assert _OTHER in compacted
    assert compacted.count("  - 同じ行") == 150
    assert {line for line in compacted.splitlines() if line.startswith("- ")} == {
        line for line in original.splitlines() if line.startswith("- ")
    }
    topic = by_slug["more-facts"]
    assert memory["links"] == [{"target_page_id": topic["page_id"], "relation": "relates_to"}]
    traced = await view.trace_claim(claim)
    assert traced["page_id"] == topic["page_id"]
    assert traced["claim"]["observed_at"] == "2026-12-20"
    assert traced["sources"][0]["name"] == "notes.md"
    assert compact_memory_index(compacted) == compacted


def test_model_counter_includes_link_and_keeps_exact_limit():
    at_limit = _CORE + "- " + "語" * (2000 - len("# memory.md\n- "))
    assert compact_memory_index(at_limit, count_tokens=len) == at_limit
    result = compact_memory_index(at_limit + "\n- New", count_tokens=len)
    assert MemoryDocumentPages(result).pages[0]["body"] == "# memory.md\n- New\n[[more-facts]]"


@pytest.mark.parametrize(
    "document",
    [
        "<!-- PAGE: memory | owner -->\n" + _DETAILS,
        _CORE + _DETAILS + _TOPIC.replace("notes", "notes | owner"),
        _CORE + _DETAILS + _TOPIC.replace("notes", "travel"),
        _CORE + _DETAILS + _CORE,
        _CORE + "Handwritten " * 220 + "\n- Another fact",
    ],
)
def test_protected_ambiguous_or_unmovable_pages_never_partially_move(document):
    assert compact_memory_index(document) == document


@pytest.mark.asyncio
async def test_sealed_read_projects_without_persisting_or_resurrecting_deleted_details(tmp_path):
    from hushh_mcp.services import pod_memory_document as store
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    owner = {"hushh_id": "compact", "owner_user_id": "compact-owner"}
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id=owner["hushh_id"])
    original = (
        _CORE
        + "- Retired office in Oslo\n"
        + _DETAILS
        + _OTHER
        + "<!-- PAGE: soul -->\n# soul.md\n"
    )
    claim = memory_claim_id("Retired office in Oslo")
    upload = {"name": "office.md", "compiled_at": "2026-01-01", "fact_ids": [claim]}
    assert await store.write_memory_document(
        log,
        **owner,
        markdown=original,
        updated_at="2026-01-01T12:00:00Z",
        provenance={"uploads": [upload], "first_saved": {claim: "2026-01-01"}},
    )
    sealed = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    read = await store.read_memory_document(log, **owner)
    assert read.markdown == compact_memory_index(original)
    assert read.uploads[0]["fact_ids"] == [claim]
    assert read.first_saved[claim] == "2026-01-01"
    assert await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY) == sealed
    assert await store.write_memory_document(
        log,
        **owner,
        markdown=original.replace("- Retired office in Oslo\n", ""),
        updated_at="2026-01-01T12:01:00Z",
    )
    read = await store.read_memory_document(log, **owner)
    assert "Retired office" not in read.markdown and "[[more-facts]]" in read.markdown
    assert not read.uploads and claim not in read.first_saved
    store.clear_deletion_fence_cache(owner["owner_user_id"])
