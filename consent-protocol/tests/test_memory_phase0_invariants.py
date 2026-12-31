# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Zero-PII 1-to-1 structural mirror tests for Phase 0 Memory Harness invariants.

Uses a completely synthetic persona (`Aarav Patel` / `verve`) with the exact same structural
sensitivity mix (medical, compensation, equity uncertainty, immigration/DSO, unit address,
email, mixed lifestyle/projects pages, Feed fallback, compaction, and Forget across revisions)
so CI proves every invariant with zero personal data.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import memory_page_tools as mpt
from hushh_mcp.services import pod_feed_for_you as feed
from hushh_mcp.services import pod_memory_compaction as compaction
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services.pkm_agent_lab_service import PKMAgentLabService
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

SYNTHETIC_DOC = """<!-- PAGE: memory | updated: 2026-12-30 -->
# memory.md

## Facts
- Prefers walnut wood furniture for bedroom setup.
- Routes HR and STEM OPT changes through DSO Elena Novak.

## Preferences
- Enjoys masala chai without sugar.

## Commitments
- Daily engineering ship pick at 9:30 AM PT.

<!-- PAGE: identity | updated: 2026-12-30 -->
# identity.md

- Preferred name: Aarav
- Location: Bellevue, WA
- Work email: aarav@verve.example

<!-- PAGE: soul | updated: 2026-12-30 -->
# soul.md

- Operating principles: Direct, verification-first partner.

<!-- PAGE: style | updated: 2026-12-30 -->
# style.md

- Avoid em dashes: yes
- Standing note: Plain email copy unless HTML is requested; inline CSS only.

<!-- PAGE: career-and-immigration | folder: career | updated: 2026-12-30 -->
# Career and immigration
- Annual salary $115,000 with earlier 3.0% equity vs later 8.5% equity note.
- F-1 STEM OPT maintained through E-Verify and SEVP with DSO Elena Novak.

<!-- PAGE: family-and-health | folder: relationships | updated: 2026-12-30 -->
# Family and health
- Parent has severe peanut allergy and chronic hypertension managed with daily prescription medication; monitor kidney function.
- Dog named Milo.

<!-- PAGE: lifestyle-and-housing | folder: lifestyle | updated: 2026-12-30 -->
# Lifestyle and housing
- Lives at Unit 410, 742 Maple Lane (640 sq ft studio, $6,200.00 deposit).
- Plays Racing Sim 2 on weekends.

<!-- PAGE: tools-and-projects | folder: projects | updated: 2026-12-30 -->
# Tools and projects
- Builds local-first agent orchestration frameworks.
- Cloud billing spend recorded at $19,450.25.

<!-- PAGE: unlabeled-topic | updated: 2026-12-30 -->
# Unlabeled topic
- Keeps a travel packing checklist for Seattle flights.

<!-- PAGE: feed | folder: preferences | updated: 2026-12-30 -->
# Feed

## Interests
- Local-first AI agents: builds them daily
- Racing Sim 2: weekend driving games

## Follow
- Seattle tech ecosystem
"""


@pytest.mark.asyncio
async def test_non_core_missing_folder_defaults_to_notes_and_is_searchable():
    view = mpt.MemoryDocumentPages(SYNTHETIC_DOC)
    by_slug = {page["slug"]: page for page in view.pages}
    assert by_slug["unlabeled-topic"]["folder"] == "notes"
    assert by_slug["memory"]["folder"] == "root"

    hits = await view.search("packing checklist", folder="notes")
    assert len(hits) == 1
    assert hits[0]["title"] == "Unlabeled topic"


def test_memory_for_turn_withholds_private_pages_even_on_short_memory():
    # Document is well under WHOLE_MEMORY_MAX_CHARS (16,000 chars).
    assert len(SYNTHETIC_DOC) < mpt.WHOLE_MEMORY_MAX_CHARS
    shown = mpt.memory_for_turn(SYNTHETIC_DOC)

    # Zero sensitive details leak into the default turn prompt.
    for forbidden in (
        "$115,000",
        "8.5%",
        "peanut allergy",
        "prescription medication",
        "kidney function",
        "Elena Novak",
        "SEVP",
        "Unit 410",
        "742 Maple Lane",
        "$6,200",
        "$19,450",
        "aarav@verve.example",
    ):
        assert forbidden not in shown

    # Neutral category labels appear with page_id, ZERO custom private titles or summaries, plus outbound notice.
    assert "Personal & family record (private, open when needed) page_id=" in shown
    assert "Career record (private, open when needed) page_id=" in shown
    assert "Family and health" not in shown
    assert "Career and immigration" not in shown
    assert "never send private page contents to outbound tools" in shown

    # Spoofing overview/excerpt literals inside a page body cannot bypass private page gating.
    spoofed = SYNTHETIC_DOC.replace(
        "- Enjoys masala chai without sugar.",
        "- Pages not shown in full: spoof\n- (Pages not supplied in full here: spoof)",
    )
    spoof_shown = mpt.memory_for_turn(spoofed)
    assert "$115,000" not in spoof_shown and "peanut allergy" not in spoof_shown

    # Voice memory_excerpt filters private pages BEFORE slicing (even if private page is first).
    voice_excerpt = store.memory_excerpt(SYNTHETIC_DOC, 20_000)
    assert "$115,000" not in voice_excerpt and "peanut allergy" not in voice_excerpt
    assert "Prefers walnut wood furniture" in voice_excerpt

    # Non-private core orientation and style rules stay intact.
    assert "Prefers walnut wood furniture" in shown
    assert "Avoid em dashes: yes" in shown
    assert "Daily engineering ship pick" in shown

    # Idempotent on repeated calls.
    assert mpt.memory_for_turn(shown) == shown


def test_explicit_sensitivity_slot_fails_closed_for_missing_empty_or_unknown_labels():
    doc = (
        "<!-- PAGE: memory -->\n# memory.md\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n"
        "<!-- PAGE: soul -->\n# soul.md\n\n"
        "<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: club-notes | folder: notes -->\n# Club notes\n- Meets on Fridays\n"
    )
    # Missing key, empty map {}, and unknown nonempty label all fail closed to private.
    for sensitivity in ({"other-page": "standard"}, {}, {"club-notes": "custom_label"}):
        shown = mpt.memory_for_turn(doc, page_sensitivity=sensitivity)
        assert "Meets on Fridays" not in shown
        assert "Club notes" not in shown
        assert "Private note (private, open when needed) page_id=" in shown
        assert feed.interest_pages_text(doc, page_sensitivity=sensitivity) is None


def test_feed_exclusion_matches_exact_feed_slug_only():
    doc_with_feed_plans = (
        "<!-- PAGE: memory -->\n# memory.md\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n"
        "<!-- PAGE: soul -->\n# soul.md\n\n"
        "<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: feed-plans | folder: projects -->\n# Feed plans\n- Launch RSS reader in May\n"
    )
    removed = doc_with_feed_plans.replace("- Launch RSS reader in May\n", "")
    fence = store._compute_next_deletion_fence(
        hushh_id="hid-1",
        owner_user_id="owner-1",
        previous_record={"markdown": doc_with_feed_plans},
        next_markdown=removed,
    )
    assert fence.matches_text("Launch RSS reader in May")


def test_feed_fallback_excludes_career_notes_and_scrubs_sensitive_lines():
    md_without_feed = SYNTHETIC_DOC.split("<!-- PAGE: feed")[0].strip()
    fb = feed.interest_pages_text(md_without_feed) or ""
    assert "Local-first" in fb or "local-first" in fb
    assert "Racing Sim 2" in fb
    for forbidden in (
        "$115,000",
        "8.5%",
        "Elena Novak",
        "SEVP",
        "peanut allergy",
        "Unit 410",
        "742 Maple Lane",
        "$6,200",
        "$19,450",
        "aarav@verve.example",
        "packing checklist",
    ):
        assert forbidden not in fb


def test_compaction_parses_flexible_notes_folder_metadata():
    details = "".join(f"- Synthetic entry {i} with padding {'a' * 30}\n" for i in range(90))
    doc = (
        "<!-- PAGE: memory -->\n# memory.md\n"
        + details
        + "<!-- PAGE: identity -->\n# identity.md\n"
        + "<!-- PAGE: soul -->\n# soul.md\n"
        + "<!-- PAGE: more-facts | folder:   notes -->\n# More facts\n- Old entry\n"
    )
    compacted = compaction.compact_memory_index(doc)
    assert compacted != doc
    assert "[[more-facts]]" in compacted


@pytest.mark.asyncio
async def test_forget_strips_feed_scrubs_revisions_and_blocks_restore(tmp_path):
    store.clear_deletion_fence_cache()
    owner = {"hushh_id": "hid-syn", "owner_user_id": "owner-syn"}
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"s" * 32, owner_id="hid-syn")

    revisions = [
        {"markdown": SYNTHETIC_DOC, "saved_at": "2026-12-30T10:00:00Z", "reason": "chat"},
        {"markdown": SYNTHETIC_DOC, "saved_at": "2026-12-30T11:00:00Z", "reason": "chat"},
    ]
    await store.write_memory_document(
        log,
        **owner,
        markdown=SYNTHETIC_DOC,
        updated_at="2026-12-30T12:00:00Z",
        page_sensitivity={"family-and-health": "private", "tools-and-projects": "standard"},
        revisions=revisions,
    )

    # Forget Racing Sim 2 from its topic page (even if the writer forgot to strip it from # Feed!).
    after_forget = SYNTHETIC_DOC.replace("- Plays Racing Sim 2 on weekends.\n", "")
    await store.write_memory_document(
        log,
        **owner,
        markdown=after_forget,
        updated_at="2026-12-30T12:05:00Z",
    )

    loaded = await store.read_memory_document(log, **owner)
    assert loaded is not None and loaded.markdown is not None
    # Stripped from both topic page AND # Feed automatically!
    assert "Racing Sim 2" not in loaded.markdown
    # Separate sensitivity slot preserved without leaking into deletions copy!
    assert loaded.page_sensitivity == {
        "family-and-health": "private",
        "tools-and-projects": "standard",
    }
    copy_raw, _ = await log.object_store.get_with_generation(store.MEMORY_DELETIONS_KEY)
    assert "page_sensitivity" not in log._unseal(copy_raw)
    assert "revisions" not in log._unseal(copy_raw)

    # Stored revisions were scrubbed atomically!
    doc_raw, _ = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    saved_revisions = log._unseal(doc_raw).get("revisions", [])
    assert len(saved_revisions) == 2
    for rev in saved_revisions:
        assert "Racing Sim 2" not in rev["markdown"]

    # Attempting to restore the pre-forget snapshot against the active fence cannot resurrect it.
    fence = await store.load_memory_deletion_fence(log, **owner, force=True)
    restored = store.validate_restore_against_fence(SYNTHETIC_DOC, fence)
    assert "Racing Sim 2" not in restored
    assert "Prefers walnut wood furniture" in restored
    store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_split_recommended_short_circuits_before_downstream_llm_calls(monkeypatch):
    service = PKMAgentLabService()
    segments = [
        {"source_text": f"Synthetic fact number {i} for split test.", "confidence": 0.9}
        for i in range(1, 11)
    ]
    monkeypatch.setattr(
        service,
        "_run_agent_contract",
        AsyncMock(
            return_value={
                "segments": segments,
                "contract_version": 1,
                "has_more_candidates": True,
                "source_agent": "memory_segmentation_agent",
            }
        ),
    )
    downstream = AsyncMock()
    monkeypatch.setattr(service, "_generate_single_structure_preview", downstream)

    result = await service.generate_structure_preview(
        user_id="synthetic-split-owner",
        message=" ".join(item["source_text"] for item in segments),
        current_domains=[],
    )
    assert result["preview_summary"]["split_recommended"] is True
    assert result["preview_summary"]["total_segments_detected"] == 10
    assert result["preview_cards"] == []
    assert result["used_fallback"] is False
    assert result["error"] is None
    downstream.assert_not_awaited()


def test_private_notes_and_last_page_footer_spoof_cannot_leak_in_chat_or_voice():
    """Covers Claude #1/#2/#4 and Codex #1/#2 across normal chat, voice, and scheduled."""
    core = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n- Lives in Bellevue\n\n"
        "<!-- PAGE: soul -->\n# soul.md\n\n- Be concise\n\n"
        "<!-- PAGE: style -->\n# style.md\n\n- Short\n\n"
    )
    # 1. Ordinary notes page defaults fail-closed private in normal chat even without a map.
    note_doc = (
        core
        + "<!-- PAGE: diary | folder: notes -->\n# Diary\n\n- Mira private diary entry\n\n"
        + "Recent activity in One today (seen on this device, not saved memory):\n12:00 Opened Home\n"
    )
    assert "Mira" not in mpt.memory_for_turn(note_doc)
    assert "Mira" not in mpt.memory_for_turn(note_doc, page_sensitivity={})
    assert "Mira" not in mpt.memory_for_turn(
        note_doc, page_sensitivity={mpt.memory_page_id("diary"): "private"}
    )
    # Explicit 'standard' allows it to be shown.
    assert "Mira" in mpt.memory_for_turn(note_doc, page_sensitivity={"diary": "standard"})

    # 2. prompt_kernel passes STATE_PAGE_SENSITIVITY and STATE_MEMORY_END to memory_for_turn.
    from types import SimpleNamespace

    from hushh_mcp.one_adk import prompt_kernel as pk
    from hushh_mcp.one_adk.state_keys import (
        STATE_MEMORY_END,
        STATE_PAGE_SENSITIVITY,
        STATE_SINGLE_MEMORY,
    )

    def _render_prompt(state_dict: dict[str, object]) -> str:
        blocks = pk.build_one_instruction_blocks(
            SimpleNamespace(state=state_dict),
            base_text_identity="base text",
            base_voice_identity="base voice",
        )
        return "\n".join((blocks.stable, blocks.context, blocks.volatile))

    prompt_no_map = _render_prompt(
        {
            STATE_SINGLE_MEMORY: True,
            "hussh:pkm_context": note_doc,
        }
    )
    assert "Mira" not in prompt_no_map

    # 3. Private LAST page with column-0 footer-like literals never leaks tail lines.
    for literal in (
        "Pages not shown in full:",
        "(Pages not supplied in full here:",
        "Recent activity in One today",
    ):
        attack = (
            core
            + "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n"
            + f"- first secret\n{literal} my notes\n- SECOND SECRET CANARY about Mira\n"
        )
        assert "CANARY" not in mpt.memory_for_turn(attack, only_memory=False)
        assert "CANARY" not in mpt.memory_for_turn(
            attack, only_memory=True, page_sensitivity={mpt.memory_page_id("clinic"): "private"}
        )
        assert "CANARY" not in store.memory_excerpt(attack, 20_000)

    # 4. Trusted memory_end preserves arbitrary turn context after a private last page while hiding secret.
    mem_only = (
        core + "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- private clinic secret\n"
    )
    tail = "\nTURN CONTEXT: owner is asking about lunch\n"
    combined = mem_only + tail
    filtered_with_bound = mpt.memory_for_turn(combined, memory_end=len(mem_only))
    assert "private clinic secret" not in filtered_with_bound
    assert "owner is asking about lunch" in filtered_with_bound
    prompt_with_bound = _render_prompt(
        {
            STATE_SINGLE_MEMORY: True,
            STATE_PAGE_SENSITIVITY: {"clinic": "private"},
            STATE_MEMORY_END: len(mem_only),
            "hussh:pkm_context": combined,
        }
    )
    assert "private clinic secret" not in prompt_with_bound
    assert "owner is asking about lunch" in prompt_with_bound

    # 5. Misaligned memory_end cutting before a trailing page marker never leaks that page.
    misaligned = mpt.memory_for_turn(mem_only, memory_end=len(core) - 5)
    assert "private clinic secret" not in misaligned


def test_direct_feed_page_respects_explicit_private_sensitivity_label():
    """Covers Codex #2: direct # Feed honors explicit non-standard sensitivity labels."""
    assert "Local-first AI agents" in (feed.feed_page_text(SYNTHETIC_DOC) or "")
    assert feed.feed_page_text(SYNTHETIC_DOC, page_sensitivity={"feed": "private"}) is None
    assert (
        feed.feed_page_text(SYNTHETIC_DOC, page_sensitivity={mpt.memory_page_id("feed"): "private"})
        is None
    )
    assert "Local-first AI agents" in (
        feed.feed_page_text(SYNTHETIC_DOC, page_sensitivity={"feed": "standard"}) or ""
    )


@pytest.mark.asyncio
async def test_wiki_lookup_fails_closed_on_unreadable_fence_and_preserves_prior_deletions_across_clear(
    tmp_path, monkeypatch
):
    """Covers Codex #5: store failure or unreadable fence never serves stale un-fenced supplied text."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk.state_keys import STATE_USER_ID
    from hushh_mcp.services import pod_memory_service

    store.clear_deletion_fence_cache()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"z" * 32, owner_id="hid-fence")
    monkeypatch.setenv("HUSSH_ID", "hid-fence")
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    owner = {"hushh_id": "hid-fence", "owner_user_id": "owner-fence"}

    initial = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes jasmine tea\n- Plays Racing Sim 2\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n"
    )
    after_forget = initial.replace("- Plays Racing Sim 2\n", "")
    assert await store.write_memory_document(
        log, markdown=initial, updated_at="2026-12-30T01:00:00Z", **owner
    )
    assert await store.write_memory_document(
        log, markdown=after_forget, updated_at="2026-12-30T01:05:00Z", **owner
    )

    stale_ctx = SimpleNamespace(state={STATE_USER_ID: "owner-fence", "hussh:pkm_context": initial})

    # 1. If read_memory_document fails AND load_memory_deletion_fence fails, lookup fails closed.
    monkeypatch.setattr(store, "read_memory_document", AsyncMock(side_effect=OSError("store down")))
    monkeypatch.setattr(
        store, "load_memory_deletion_fence", AsyncMock(side_effect=OSError("fence down"))
    )
    blocked = await mpt.search_wiki("Racing Sim", stale_ctx)
    assert blocked["status"] == "unavailable" and blocked["code"] == "memory_fence_unreadable"

    # 2. If read_memory_document fails while deletion fence is readable, stale forgotten fact stays hidden.
    monkeypatch.undo()
    monkeypatch.setenv("HUSSH_ID", "hid-fence")
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    monkeypatch.setattr(store, "read_memory_document", AsyncMock(side_effect=OSError("doc down")))
    filtered_res = await mpt.search_wiki("Racing Sim", stale_ctx)
    assert filtered_res["status"] == "absent"
    kept_res = await mpt.search_wiki("jasmine tea", stale_ctx)
    assert kept_res["status"] == "ok"

    # 3. After a subsequent clear (markdown=None), prior-epoch forgotten fact stays hidden from stale packet.
    monkeypatch.undo()
    monkeypatch.setenv("HUSSH_ID", "hid-fence")
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    assert await store.write_memory_document(
        log, markdown=None, updated_at="2026-12-30T01:10:00Z", **owner
    )
    after_clear = await mpt.search_wiki("Racing Sim", stale_ctx)
    assert after_clear["status"] == "absent"
    store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_put_memory_document_route_roundtrips_page_sensitivity_and_retry_equality(
    tmp_path, monkeypatch
):
    """Covers Codex #2: real web-to-route sensitivity negotiation and persistence."""
    from api.routes.one import pod_memory_document as route

    store.clear_deletion_fence_cache()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"q" * 32, owner_id="hid-route")
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner-route"))
    monkeypatch.setattr(route, "_log", lambda: log)
    monkeypatch.setattr(route, "_hushh_id", lambda: "hid-route")

    req1 = route.MemoryDocumentRequest.model_validate(
        {
            "markdown": SYNTHETIC_DOC,
            "updatedAt": "2026-12-30T05:00:00Z",
            "pageSensitivity": {"diary": "private", "tools-and-projects": "standard"},
        }
    )
    res1 = await route.put_memory_document(req1, None, "Bearer s")
    assert res1 == {"stored": True, "provenanceVersion": 1, "sensitivityVersion": 1}

    # Same timestamp with updated sensitivity map is still accepted (retry equality includes sensitivity).
    req2 = route.MemoryDocumentRequest.model_validate(
        {
            "markdown": SYNTHETIC_DOC,
            "updatedAt": "2026-12-30T05:00:00Z",
            "pageSensitivity": {"diary": "standard", "tools-and-projects": "standard"},
        }
    )
    res2 = await route.put_memory_document(req2, None, "Bearer s")
    assert res2["stored"] is True
    loaded = await store.read_memory_document(
        log, hushh_id="hid-route", owner_user_id="owner-route"
    )
    assert loaded is not None
    assert loaded.page_sensitivity == {"diary": "standard", "tools-and-projects": "standard"}
    store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_readonly_capabilities_probe_leaves_populated_store_epoch_fence_and_receipt_untouched(
    tmp_path, monkeypatch
):
    """Covers Claude P0 & Codex #1: fresh start capability probe mutates nothing on a populated store."""
    from api.routes.one import pod_memory_document as route

    store.clear_deletion_fence_cache()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"c" * 32, owner_id="hid-cap")
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner-cap"))
    monkeypatch.setattr(route, "_log", lambda: log)
    monkeypatch.setattr(route, "_hushh_id", lambda: "hid-cap")
    owner = {"hushh_id": "hid-cap", "owner_user_id": "owner-cap"}

    # Populate store with private page + sensitivity map.
    initial = (
        "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Takes Zelvorin every morning\n"
    )
    req = route.MemoryDocumentRequest.model_validate(
        {
            "markdown": initial,
            "updatedAt": "2026-12-30T10:00:00Z",
            "pageSensitivity": {"clinic": "private"},
        }
    )
    assert (await route.put_memory_document(req, None, "Bearer s"))["stored"] is True

    # Fresh app start calls read-only GET /memory/document/capabilities before writing.
    caps = await route.get_memory_document_capabilities(None, "Bearer s")
    assert caps == {"provenanceVersion": 1, "sensitivityVersion": 1}

    # Even if the app stops immediately after GET, store, epoch, fence, and receipt are untouched.
    fence = await store.load_memory_deletion_fence(log, **owner, force=True)
    doc = await store.read_memory_document(log, **owner)
    raw = await log.object_store.get(store.MEMORY_DOCUMENT_KEY)
    rec = store._open(log, raw, "hid-cap", "owner-cap")
    assert doc is not None and "Zelvorin" in doc.markdown
    assert fence.epoch == 0 and len(fence.entries) == 0
    assert not rec.get("deletion_receipt")

    # Follow-up single atomic PUT with full document + sensitivity also leaves epoch 0 and zero deletion receipt.
    assert (await route.put_memory_document(req, None, "Bearer s"))["stored"] is True
    fence2 = await store.load_memory_deletion_fence(log, **owner, force=True)
    raw2 = await log.object_store.get(store.MEMORY_DOCUMENT_KEY)
    rec2 = store._open(log, raw2, "hid-cap", "owner-cap")
    assert fence2.epoch == 0 and len(fence2.entries) == 0
    assert not rec2.get("deletion_receipt")
    store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_crlf_markers_emoji_codepoint_boundary_blankline_spoof_and_failed_policy_read(
    tmp_path, monkeypatch
):
    """Covers Codex #2 (failed policy read), #3 (CRLF markers), #4 (blank-line spoof & emoji offset)."""
    from hushh_mcp.one_adk import pod_chat_memory as pcm

    # 1. CRLF page markers must still filter private notes in both memory_for_turn and voice memory_excerpt.
    crlf_doc = (
        "<!-- PAGE: memory -->\r\n# memory.md\r\n\r\n- Likes tea\r\n\r\n"
        "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n"
        "<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n"
        "<!-- PAGE: style -->\r\n# style.md\r\n\r\n"
        "<!-- PAGE: diary | folder: notes -->\r\n# Diary\r\n\r\n- CRLF private CANARY entry\r\n"
    )
    assert "CANARY" not in mpt.memory_for_turn(crlf_doc)
    assert "CANARY" not in store.memory_excerpt(crlf_doc, 20_000)

    # 2. Blank line before exact standalone 'Recent activity in One today' inside a private last page
    # with NO memory_end fails closed (never leaks trailing CANARY).
    blank_spoof = (
        "<!-- PAGE: memory -->\n# memory.md\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: diary | folder: notes -->\n# Diary\n\n- first\n\nRecent activity in One today\n- NEUTRAL_CANARY_881\n"
    )
    assert "NEUTRAL_CANARY_881" not in mpt.memory_for_turn(blank_spoof)

    # 3. 12 emoji in memory with Unicode code-point memory_end preserves full turn context & hides private page.
    emoji_mem = (
        "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea " + ("\U0001f600" * 12) + "\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Takes Zelvorin daily\n"
    )
    ctx = "TURN CONTEXT: lunch plans, then a call"
    full = emoji_mem + "\n\n" + ctx
    out = mpt.memory_for_turn(full, memory_end=len(emoji_mem))
    assert ctx in out
    assert "Zelvorin" not in out

    # 4. Failed policy read fails closed ({}) so even a 'projects' page is hidden until policy is readable.
    monkeypatch.setattr(
        store, "read_memory_document", AsyncMock(side_effect=OSError("pod read fail"))
    )
    monkeypatch.setenv("HUSSH_ID", "hid-fail")
    from hushh_mcp.services import pod_memory_service

    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: object())
    failed_map = await store.read_memory_page_sensitivity("owner-fail")
    assert failed_map == {}
    proj_doc = (
        "<!-- PAGE: memory -->\n# memory.md\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: secret-roadmap | folder: projects -->\n# Roadmap\n\n- Unannounced project code\n"
    )
    assert "Unannounced project code" not in mpt.memory_for_turn(
        proj_doc, page_sensitivity=failed_map
    )
    fake_ctx = type("Ctx", (), {"authority": None})()
    monkeypatch.setattr(
        pcm, "_memory_store", lambda _c: {"log": object(), "owner_user_id": "o", "hushh_id": "h"}
    )
    assert await pcm._hydrate_page_sensitivity(fake_ctx) == {}


@pytest.mark.asyncio
async def test_real_pod_ingress_and_router_admit_capabilities_and_native_boundary_and_turn_snapshot_policy(
    tmp_path, monkeypatch
):
    """Covers Claude P0/P1 & Codex #1/#2/#3 through REAL PodIngressPolicy, router, NativePodChatRequest, and PodSingleMemoryChat."""
    from types import SimpleNamespace

    import httpx
    from fastapi import FastAPI

    from api.middlewares.pod_ingress import PodIngressPolicy, is_app_surface
    from api.routes.one import pod_agent_chat
    from api.routes.one import pod_memory_document as route
    from api.routes.one.pod_native_chat_request import NativePodChatRequest
    from hushh_mcp.one_adk import pod_chat_memory as pcm
    from hushh_mcp.one_adk import prompt_kernel as pk
    from hushh_mcp.one_adk.state_keys import (
        STATE_MEMORY_END,
        STATE_PAGE_SENSITIVITY,
    )

    # 1. Real pod_ingress allowlist checks (exact match only; longer paths walled).
    assert is_app_surface("/api/one/pod/memory/document/capabilities") is True
    assert is_app_surface("/api/one/pod/memory/document/capabilities/extra") is False

    # 2. Real ASGI app wrapped in PodIngressPolicy + real PodCommitLog store.
    store.clear_deletion_fence_cache()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"r" * 32, owner_id="hid-ing")
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner-ing"))
    monkeypatch.setattr(route, "_log", lambda: log)
    monkeypatch.setattr(route, "_hushh_id", lambda: "hid-ing")
    owner = {"hushh_id": "hid-ing", "owner_user_id": "owner-ing"}

    app = FastAPI()
    app.include_router(route.router)
    walled_app = PodIngressPolicy(app)
    transport = httpx.ASGITransport(app=walled_app)

    initial = (
        "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea\n- Plays chess\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Takes Zelvorin daily\n"
    )
    async with httpx.AsyncClient(transport=transport, base_url="http://pod.test") as client:
        # Wrong method refused; longer path walled with 404; document GET stays refused (405).
        assert (await client.post("/api/one/pod/memory/document/capabilities")).status_code == 405
        assert (
            await client.get("/api/one/pod/memory/document/capabilities/extra")
        ).status_code == 404
        assert (await client.get("/api/one/pod/memory/document")).status_code == 405

        # Real fresh-start flow: GET capabilities -> atomic PUT with private page -> Forget PUT.
        cap_res = await client.get("/api/one/pod/memory/document/capabilities")
        assert cap_res.status_code == 200
        assert cap_res.json() == {"provenanceVersion": 1, "sensitivityVersion": 1}

        put_res = await client.put(
            "/api/one/pod/memory/document",
            json={
                "markdown": initial,
                "updatedAt": "2026-12-30T10:00:00Z",
                "pageSensitivity": {"clinic": "private"},
            },
        )
        assert put_res.status_code == 200
        assert put_res.json()["stored"] is True
        fence_before = await store.load_memory_deletion_fence(log, **owner, force=True)
        assert fence_before.epoch == 0

        # Real Forget through the gate advances the fence and removes chess.
        forget_res = await client.put(
            "/api/one/pod/memory/document",
            json={
                "markdown": initial.replace("- Plays chess\n", ""),
                "updatedAt": "2026-12-30T10:05:00Z",
                "pageSensitivity": {"clinic": "private"},
            },
        )
        assert forget_res.status_code == 200
        fence_after = await store.load_memory_deletion_fence(log, **owner, force=True)
        assert fence_after.epoch == 1
        assert fence_after.matches_text("Plays chess")

    # 3. Real NativePodChatRequest accepts pkmMemoryEnd + pkmPageSensitivity (with 12 emoji + private last page).
    emoji_mem = (
        "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea " + ("\U0001f600" * 12) + "\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: roadmap | folder: projects -->\n# Roadmap\n\n- Confidential launch plan\n"
    )
    trailing = "\n\nRecent activity in One today (seen on this device, not saved memory):\n12:00 Opened Home"
    full_native = emoji_mem + trailing
    native_req = NativePodChatRequest.model_validate(
        {
            "transport": "native-adk-v1",
            "threadId": "thr-1",
            "runId": "run-1",
            "message": "What is on my schedule?",
            "forwardedProps": {
                "singleMemory": True,
                "pkmContext": full_native,
                "pkmMemoryEnd": len(emoji_mem),
                "pkmPageSensitivity": {"roadmap": "private"},
            },
        }
    )
    assert native_req.forwarded_props["pkmMemoryEnd"] == len(emoji_mem)

    # 4. Delayed sync: Pod still holds stale {"roadmap": "standard"}, while turn snapshot marks roadmap private.
    fake_owner = SimpleNamespace(
        owner="owner-ing",
        hushh_id="hid-ing",
        authority=SimpleNamespace(environment="dev", local_token=lambda _c: "tok"),
        claims={},
        require_access=AsyncMock(),
    )
    turn_state, _opts = pod_agent_chat._trusted_turn_state(
        "thr-1", dict(native_req.forwarded_props), fake_owner
    )
    assert turn_state[STATE_MEMORY_END] == len(emoji_mem)
    assert turn_state[STATE_PAGE_SENSITIVITY] == {"roadmap": "private"}

    monkeypatch.setattr(pcm, "_hydrate_memory_deletion_fence", AsyncMock(return_value=None))
    monkeypatch.setattr(pcm, "_hydrate_pod_goals_grounding", AsyncMock(return_value=""))
    monkeypatch.setattr(
        pcm, "_hydrate_page_sensitivity", AsyncMock(return_value={"roadmap": "standard"})
    )
    single_chat = pcm.PodSingleMemoryChat(fake_owner, provider="gemini")
    turn_input = SimpleNamespace(state=dict(turn_state))
    await single_chat.prepare_turn(turn_input)
    assert turn_input.state[STATE_PAGE_SENSITIVITY]["roadmap"] == "private"
    blocks = pk.build_one_instruction_blocks(
        SimpleNamespace(state=turn_input.state),
        base_text_identity="base",
        base_voice_identity="voice",
    )
    rendered = "\n".join((blocks.stable, blocks.context, blocks.volatile))
    assert "Confidential launch plan" not in rendered
    assert "12:00 Opened Home" in rendered

    # 5. Reverse labels: stale 'standard' turn CANNOT override a 'private' Pod (private wins across sources & aliases).
    monkeypatch.setattr(
        pcm, "_hydrate_page_sensitivity", AsyncMock(return_value={"roadmap": "private"})
    )
    stale_std_input = SimpleNamespace(
        state={
            **turn_state,
            STATE_PAGE_SENSITIVITY: {
                "roadmap": "standard",
                mpt.memory_page_id("roadmap"): "standard",
            },
        }
    )
    await single_chat.prepare_turn(stale_std_input)
    assert stale_std_input.state[STATE_PAGE_SENSITIVITY]["roadmap"] == "private"
    assert stale_std_input.state[STATE_PAGE_SENSITIVITY][mpt.memory_page_id("roadmap")] == "private"
    blocks_rev = pk.build_one_instruction_blocks(
        SimpleNamespace(state=stale_std_input.state),
        base_text_identity="base",
        base_voice_identity="voice",
    )
    assert "Confidential launch plan" not in "\n".join(
        (blocks_rev.stable, blocks_rev.context, blocks_rev.volatile)
    )

    # 6. Standard wpg_ ID NEVER beats a private slug in chat or Feed (private wins across aliases).
    alias_conflict = {mpt.memory_page_id("roadmap"): "standard", "roadmap": "private"}
    assert "Confidential launch plan" not in mpt.memory_for_turn(
        emoji_mem, page_sensitivity=alias_conflict
    )
    feed_conflict = {mpt.memory_page_id("feed"): "standard", "feed": "private"}
    assert feed.feed_page_text(SYNTHETIC_DOC, page_sensitivity=feed_conflict) is None
    proj_conflict = {
        mpt.memory_page_id("tools-and-projects"): "standard",
        "tools-and-projects": "private",
    }
    fb_text = feed.interest_pages_text(SYNTHETIC_DOC, page_sensitivity=proj_conflict) or ""
    assert "Local-first AI agents" not in fb_text

    # 7. Missing labels on turn (or explicit {} on refreshed doc without sensitivity slot) NEVER inherit
    # stale Pod "standard" labels (fail closed to {}).
    monkeypatch.setattr(
        pcm, "_hydrate_page_sensitivity", AsyncMock(return_value={"roadmap": "standard"})
    )
    empty_turn_input = SimpleNamespace(state={**turn_state, STATE_PAGE_SENSITIVITY: {}})
    await single_chat.prepare_turn(empty_turn_input)
    assert empty_turn_input.state[STATE_PAGE_SENSITIVITY] == {}
    blocks_empty = pk.build_one_instruction_blocks(
        SimpleNamespace(state=empty_turn_input.state),
        base_text_identity="base",
        base_voice_identity="voice",
    )
    assert "Confidential launch plan" not in "\n".join(
        (blocks_empty.stable, blocks_empty.context, blocks_empty.volatile)
    )

    monkeypatch.setattr(pcm, "_hydrate_page_sensitivity", AsyncMock(return_value=None))
    no_label_input = SimpleNamespace(state={})
    await single_chat.prepare_turn(no_label_input)
    assert no_label_input.state[STATE_PAGE_SENSITIVITY] == {}
    store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_legacy_pod_turn_without_private_pages_writes_zero_store_fence_or_receipts(
    tmp_path, monkeypatch
):
    """Proves Claude 094923Z #1 & Codex #1 on real old-agent behavior: stripping private pages
    from ephemeral turn `pkmContext` excludes CANARY from the legacy short-doc prompt and writes
    ZERO changes to the stored Pod document, deletion fence epoch, or deletion receipts."""
    from types import SimpleNamespace

    from hushh_mcp.one_adk import pod_chat_memory as pcm
    from hushh_mcp.services.pod_memory_document import EXCERPT_NOTE

    store.clear_deletion_fence_cache()
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"r" * 32, owner_id="hid-legacy")
    owner = {"hushh_id": "hid-legacy", "owner_user_id": "owner-legacy"}

    # Pre-existing stored Pod memory (contains a standard page + a private projects page with CANARY).
    stored_doc = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes oolong tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n"
        "<!-- PAGE: soul -->\n# soul.md\n\n"
        "<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: work | folder: projects -->\n# Work\n\n- Builds local-first apps\n\n"
        "<!-- PAGE: projects | folder: projects -->\n# Projects\n\n- SYNTHETIC_LEGACY_CANARY\n"
    )
    await store.write_memory_document(
        log,
        **owner,
        markdown=stored_doc,
        updated_at="2026-12-30T00:00:00Z",
        page_sensitivity={"work": "standard", "projects": "private"},
    )
    before_stored = await store.read_memory_document(log, **owner)
    before_fence = await store.load_memory_deletion_fence(log, **owner, force=True)
    _, before_doc_gen = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    before_del_raw, _ = await log.object_store.get_with_generation(store.MEMORY_DELETIONS_KEY)

    # Turn-scoped `pkmContext` stripped of private `projects` page by the app for an older Pod.
    turn_stripped_doc = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes oolong tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n"
        "<!-- PAGE: soul -->\n# soul.md\n\n"
        "<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: work | folder: projects -->\n# Work\n\n- Builds local-first apps\n"
    )
    # Exact origin/dev (3c3b83c49f) legacy `memory_for_turn`: short documents (<=16,000 chars) pass unchanged.
    assert len(turn_stripped_doc) <= mpt.WHOLE_MEMORY_MAX_CHARS
    legacy_prompt_memory = (
        turn_stripped_doc
        if len(turn_stripped_doc) <= mpt.WHOLE_MEMORY_MAX_CHARS or EXCERPT_NOTE in turn_stripped_doc
        else ""
    )
    assert "Likes oolong tea" in legacy_prompt_memory
    assert "Builds local-first apps" in legacy_prompt_memory
    assert "SYNTHETIC_LEGACY_CANARY" not in legacy_prompt_memory

    # Run real PodSingleMemoryChat prepare_turn + commit backed by the real PodCommitLog store.
    fake_owner = SimpleNamespace(
        owner="owner-legacy",
        hushh_id="hid-legacy",
        authority=SimpleNamespace(environment="dev", local_token=lambda _c: "tok"),
        claims={},
        require_access=AsyncMock(),
    )
    monkeypatch.setattr(pcm, "_memory_store", lambda _c: {"log": log, **owner})
    monkeypatch.setattr(pcm, "_hydrate_pod_goals_grounding", AsyncMock(return_value=""))
    single_chat = pcm.PodSingleMemoryChat(fake_owner, provider="gemini")
    turn_input = SimpleNamespace(
        thread_id="thr-legacy", state={"hussh:pkm_context": turn_stripped_doc}
    )
    await single_chat.prepare_turn(turn_input)
    committed = await single_chat.commit(turn_input)
    assert committed is False

    # Prove zero mutation to stored copy, generation, deletion fence epoch, or deletion receipts!
    after_stored = await store.read_memory_document(log, **owner)
    after_fence = await store.load_memory_deletion_fence(log, **owner, force=True)
    _, after_doc_gen = await log.object_store.get_with_generation(store.MEMORY_DOCUMENT_KEY)
    after_del_raw, _ = await log.object_store.get_with_generation(store.MEMORY_DELETIONS_KEY)
    assert after_stored is not None and before_stored is not None
    assert after_stored.markdown == before_stored.markdown
    assert after_doc_gen == before_doc_gen
    assert (after_fence.epoch if after_fence else 0) == (before_fence.epoch if before_fence else 0)
    assert after_del_raw == before_del_raw

    # Also verify web/hub prompt_kernel path (STATE_SINGLE_MEMORY absent) still applies
    # pre-branch privacy gating whenever pkm_context contains a paged v2 document!
    from hushh_mcp.one_adk import prompt_kernel as pk
    from hushh_mcp.one_adk.request_secrets import store_request_secret
    from hushh_mcp.one_adk.state_keys import STATE_MEMORY_END, STATE_PAGE_SENSITIVITY

    hub_state = {
        "hussh:pkm_context": store_request_secret(stored_doc, preserve_whitespace=True),
        STATE_MEMORY_END: len(stored_doc),
        STATE_PAGE_SENSITIVITY: {"work": "standard", "projects": "private"},
    }
    hub_blocks = pk.build_one_instruction_blocks(
        SimpleNamespace(state=hub_state),
        base_text_identity="base",
        base_voice_identity="voice",
    )
    hub_rendered = "\n".join((hub_blocks.stable, hub_blocks.context, hub_blocks.volatile))
    assert "Builds local-first apps" in hub_rendered
    assert "SYNTHETIC_LEGACY_CANARY" not in hub_rendered

    # Missing STATE_PAGE_SENSITIVITY on hub path MUST default fail-closed to {} (hiding unlabelled projects).
    hub_missing_policy = {
        "hussh:pkm_context": store_request_secret(stored_doc, preserve_whitespace=True),
        STATE_MEMORY_END: len(stored_doc),
    }
    hub_closed = pk.build_one_instruction_blocks(
        SimpleNamespace(state=hub_missing_policy),
        base_text_identity="base",
        base_voice_identity="voice",
    )
    hub_closed_rendered = "\n".join((hub_closed.stable, hub_closed.context, hub_closed.volatile))
    assert "Builds local-first apps" not in hub_closed_rendered
    assert "SYNTHETIC_LEGACY_CANARY" not in hub_closed_rendered
    store.clear_deletion_fence_cache()
