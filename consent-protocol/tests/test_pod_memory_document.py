# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The pod's sealed copy of the owner's one memory.md, and the turns that use it."""

from __future__ import annotations

import hashlib
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import pod_chat_memory, prompt_kernel
from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced
from hushh_mcp.services.pod_config import record_pod_config
from tests.helpers.adk_test_clock import adk_test_clock


@pytest.fixture(autouse=True)
def fence_cache():
    store.clear_deletion_fence_cache()
    yield
    store.clear_deletion_fence_cache()


OWNER = {"hushh_id": "hid-1", "owner_user_id": "owner-1"}
DOCUMENT = (
    "<!-- PAGE: memory | updated: 2026-12-19 -->\n# memory.md\n- Likes tea\n\n"
    "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n"
)
EARLY, LATE = "2026-01-19T10:00:00.000Z", "2026-01-19T11:00:00.000Z"


@pytest.fixture
def log(tmp_path):
    return PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id="hid-1")


async def _save(log, markdown=DOCUMENT, updated_at=EARLY, **owner):
    return await store.write_memory_document(
        log, **{**OWNER, **owner}, markdown=markdown, updated_at=updated_at
    )


@pytest.mark.asyncio
async def test_copy_is_sealed_replaced_in_place_and_never_goes_back(log, tmp_path):
    assert await store.read_memory_document(log, **OWNER) is None
    assert await _save(log)
    assert (await store.read_memory_document(log, **OWNER)).markdown == DOCUMENT
    stored = b"".join(path.read_bytes() for path in tmp_path.rglob("*") if path.is_file())
    assert b"Likes tea" not in stored

    newer = DOCUMENT.replace("tea", "coffee")
    assert await _save(log, newer, LATE)
    assert not await _save(log)  # a late, older save
    assert (await store.read_memory_document(log, **OWNER)).markdown == newer
    assert await _save(log, None, "2026-01-19T12:00:00Z")
    cleared = await store.read_memory_document(log, **OWNER)
    assert cleared is not None and cleared.markdown is None


@pytest.mark.asyncio
async def test_damaged_or_foreign_copy_gives_no_text_and_can_be_saved_again(log):
    await log.object_store.put(store.MEMORY_DOCUMENT_KEY, b"x" * 64)
    assert (await store.read_memory_document(log, **OWNER)).markdown is None
    assert await _save(log)
    other = await store.read_memory_document(log, hushh_id="hid-1", owner_user_id="someone-else")
    assert other.markdown is None
    with pytest.raises(store.MemoryDocumentRefused, match="OWNER_MISMATCH"):
        await store.read_memory_document(log, hushh_id="hid-2", owner_user_id="owner-1")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "markdown",
    ["- an unpaged note", DOCUMENT + "x" * 96_000],
)
async def test_invalid_documents_are_refused(log, markdown):
    with pytest.raises(store.MemoryDocumentRefused):
        await _save(log, markdown)
    assert await store.read_memory_document(log, **OWNER) is None


@pytest.mark.asyncio
async def test_a_secret_is_masked_and_never_costs_the_owner_the_whole_copy(log):
    # A real (Luhn-valid) test card is hidden; an ordinary 16-digit reference stays.
    text = DOCUMENT + "\n- Card 4242 4242 4242 4242\n- Airline reference 1234567890123456\n"
    assert await _save(log, text)
    copy = (await store.read_memory_document(log, **OWNER)).markdown
    assert "4242 4242" not in copy and "- Card [hidden]" in copy
    assert "1234567890123456" in copy and "Likes tea" in copy


@pytest.mark.asyncio
async def test_a_wrong_device_clock_cannot_block_later_saves(log):
    assert await _save(log, updated_at="2099-01-01T00:00:00Z")
    stored = await store.read_memory_document(log, **OWNER)
    assert not stored.updated_at.startswith("2099")
    assert await _save(log, None, "2099-01-02T00:00:00Z")
    assert (await store.read_memory_document(log, **OWNER)).markdown is None


@pytest.mark.asyncio
async def test_saving_the_same_text_again_still_moves_its_date(log):
    await _save(log, updated_at=EARLY)
    await _save(log, updated_at=LATE)
    late_arrival = DOCUMENT.replace("tea", "old")
    assert not await _save(log, late_arrival, "2026-01-19T10:30:00Z")
    assert (await store.read_memory_document(log, **OWNER)).markdown == DOCUMENT


def test_voice_gets_whole_pages_and_is_told_what_is_missing():
    assert store.memory_excerpt(DOCUMENT, 20_000) == DOCUMENT
    long = DOCUMENT.replace("- Likes tea", "- Likes tea\n" + "- filler\n" * 400)
    long += "\n<!-- PAGE: travel | folder: lifestyle -->\n# Travel\n" + "- trip\n" * 400
    excerpt = store.memory_excerpt(long, 2_000)
    assert len(excerpt) < 2_200
    assert "# identity.md" in excerpt and "# soul.md" in excerpt and "Likes tea" in excerpt
    assert "(Pages not supplied in full here: memory, travel. Use search_wiki" in excerpt


@pytest.mark.asyncio
async def test_erasure_overwrites_the_stored_copy(log):
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": True})
    await _save(log)
    await log.fence_for_erasure(owner_id="hid-1", attempt_id="attempt-1")
    await _close_fences(log.object_store)
    assert await log.object_store.get(store.MEMORY_DOCUMENT_KEY) == ERASED_PROJECTION
    assert await log.object_store.get(store.MEMORY_DELETIONS_KEY) == ERASED_PROJECTION


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes", [{"session_only_lockdown": True}, {"background_prep_enabled": False}]
)
async def test_background_reads_follow_the_owners_policy(log, changes):
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": True})
    await _save(log)
    allowed = await store.read_memory_document(log, **OWNER, background=True)
    assert allowed.markdown == DOCUMENT
    await record_pod_config(log, hushh_id="hid-1", changes=changes)
    blocked = await store.read_memory_document(log, **OWNER, background=True)
    assert blocked is not None and blocked.markdown is None


@pytest.mark.asyncio
async def test_erasure_closes_the_copy(log):
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": True})
    await _save(log)
    await log.fence_for_erasure(owner_id="hid-1", attempt_id="attempt-1")
    with pytest.raises(PodLogFenced):
        await store.read_memory_document(log, **OWNER)
    with pytest.raises(PodLogFenced):
        await _save(log, updated_at=LATE)


@pytest.mark.asyncio
async def test_route_needs_the_owner_and_reports_refusals(log, monkeypatch):
    from api.routes.one import pod_memory_document as route

    admit = AsyncMock(return_value="owner-1")
    monkeypatch.setattr(route, "_admit_owner", admit)
    monkeypatch.setattr(route, "_log", lambda: log)
    monkeypatch.setattr(route, "_hushh_id", lambda: "hid-1")

    def request(markdown):
        return route.MemoryDocumentRequest(markdown=markdown, updatedAt=EARLY)

    assert await route.put_memory_document(request(DOCUMENT), None, "Bearer s") == {
        "stored": True,
        "provenanceVersion": 1,
        "sensitivityVersion": 1,
    }
    assert admit.await_args.kwargs == {"scope": route.SCOPE_POD_CONFIG, "held": True}
    refused = await route.put_memory_document(request("no pages"), None, "Bearer s")
    assert refused.status_code == 422


def _context():
    return SimpleNamespace(owner="owner-1", hushh_id="hid-1", require_access=AsyncMock())


@pytest.mark.asyncio
@pytest.mark.parametrize(("provider", "summarizes"), [("gemini", True), ("puppy", False)])
async def test_single_memory_turn_reads_and_writes_no_other_memory(
    monkeypatch, provider, summarizes
):
    from hushh_mcp.one_adk import rolling_horizon
    from hushh_mcp.one_adk.chat_memory import is_shared_chat

    digest = AsyncMock(return_value=True)
    monkeypatch.setattr(rolling_horizon, "persist_rolling_horizon_post_turn", digest)
    context = _context()
    context.sessions = object()
    memory, prepare = await pod_chat_memory.build_memory_hooks(
        context, owner_model=None, provider=provider, model="m", single_memory=True
    )
    assert memory.service is None and memory.wiki_library is None
    turn = SimpleNamespace(
        thread_id="chat-1",
        state={"hussh:memory_available": True, "temp:hussh:wiki_hot_digest": "old wiki"},
    )
    await prepare(turn)
    assert turn.state["hussh:memory_available"] is False
    assert turn.state["temp:hussh:wiki_hot_digest"] == ""
    assert is_shared_chat(turn.state) is summarizes
    assert await memory.commit(turn) is False
    assert digest.await_count == (0 if summarizes else 1)


def test_wiki_rules_leave_the_prompt_for_single_memory_turns(monkeypatch):
    monkeypatch.setattr(prompt_kernel, "pod_files_wiki_enabled", lambda: True)
    assert prompt_kernel._wiki_tools_ready({}.get)
    assert not prompt_kernel._wiki_tools_ready({STATE_SINGLE_MEMORY: True}.get)


def test_single_memory_roster_looks_things_up_only_in_the_one_memory(monkeypatch):
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.memory_page_tools import MEMORY_PAGE_TOOLS

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: True)
    monkeypatch.setenv("POD_FILES_ENABLED", "true")
    lookup = {"search_wiki", "read_wiki_page", "trace_claim"}

    def roster(**options):
        tools = agent_tree._one_roster_tools(memory_available=True, **options)
        return {
            getattr(tool, "name", None) or getattr(tool, "__name__", ""): tool for tool in tools
        }

    before, after = roster(), roster(single_memory=True)
    assert lookup <= set(before)
    assert set(before) - set(after) == {"load_memory", "optimize_personal_memory"}
    # Same names, but these read the one memory.md and never the agent's older wiki.
    assert {after[name] for name in lookup} == set(MEMORY_PAGE_TOOLS)
    assert not {before[name] for name in lookup} & set(MEMORY_PAGE_TOOLS)


PAGED = (
    "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea\n\n"
    "<!-- PAGE: identity | updated: 2026-12-19 | owner -->\n# identity.md\n\n- Legal name: Asha Rao\n\n"
    "<!-- PAGE: soul -->\n# soul.md\n\n- Tone: Direct\n\n"
    "RECENT UNCONSOLIDATED CHAT TURNS (owner-authored)\n- user: hello\n\n"
    "Recent activity in One today (seen on this device)\n09:15 Opened Files"
)


def _typed_turn(**state):
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    values = {
        STATE_USER_ID: "owner-1",
        STATE_EXECUTION_SURFACE: "typed_chat",
        STATE_SINGLE_MEMORY: True,
        "hussh:pkm_context": PAGED,
        **state,
    }
    return SimpleNamespace(state=values, user_id="owner-1")


@pytest.mark.asyncio
async def test_core_files_are_the_pages_of_the_one_memory(monkeypatch):
    from hushh_mcp.one_adk import core_files_tools as tools

    monkeypatch.setattr(tools, "resolve_request_secret", lambda value, **_: value)
    # An older saved copy must not win over, or sit beside, memory.md.
    monkeypatch.setitem(tools._CORE_FILES_OVERRIDES, "owner-1", {"identity.md": "Old Name"})
    turn = _typed_turn()
    identity = await tools.read_core_file("identity", turn)
    assert identity["untrusted_content"] == "# identity.md\n\n- Legal name: Asha Rao"
    soul = await tools.read_core_file("soul", turn)
    assert soul["untrusted_content"] == "# soul.md\n\n- Tone: Direct"
    assert tools.core_files_tail_instruction(turn.state.get) == ""
    locked = await tools.read_core_file("identity", _typed_turn(**{"hussh:pkm_context": None}))
    assert locked["status"] == "empty" and locked["untrusted_content"] == ""


@pytest.mark.asyncio
async def test_style_md_is_read_and_edited_like_every_core_file(monkeypatch):
    from hushh_mcp.one_adk import core_files_tools as tools

    monkeypatch.setattr(tools, "resolve_request_secret", lambda value, **_: value)
    packet = f"{DOCUMENT}\n<!-- PAGE: style -->\n# style.md\n\n- Tone: Direct\n"
    turn = _typed_turn(**{"hussh:pkm_context": packet})
    style = await tools.read_core_file("style", turn)
    assert style["status"] == "ok" and style["editable_via_proposal"]
    assert style["untrusted_content"] == "# style.md\n\n- Tone: Direct"
    # A document saved by an older app has no style page yet.
    older = await tools.read_core_file("style", _typed_turn(**{"hussh:pkm_context": DOCUMENT}))
    assert older["source"] == "default_template" and older["owner_written"] is False

    def declared(single):
        state = {**turn.state, STATE_SINGLE_MEMORY: single}
        return tools.CoreFilesToolset().get_tools(SimpleNamespace(state=state))

    single = [tool._get_declaration().model_dump_json() for tool in await declared(True)]
    other = [tool._get_declaration().model_dump_json() for tool in await declared(False)]
    assert single == other and len(single) == 2 and all("style.md" in text for text in single)


@pytest.mark.asyncio
async def test_a_document_is_admitted_with_or_without_the_style_page(log):
    assert await _save(log, DOCUMENT, EARLY)
    assert await _save(log, f"{DOCUMENT}\n<!-- PAGE: style -->\n# style.md\n", LATE)
    fence = await store.load_memory_deletion_fence(log, **OWNER)
    assert (fence.epoch, fence.entries) == (0, ())


def _style_fence(before: str, after: str):
    return store._compute_next_deletion_fence(
        hushh_id="h1", owner_user_id="o1", previous_record={"markdown": before}, next_markdown=after
    )


def test_choosing_another_writing_style_hides_nothing_the_owner_said():
    page = "<!-- PAGE: memory -->\n# memory.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
    before = (
        "- Tone: Warm\n- Response length: Detailed\n- Language: English\n- Avoid em dashes: Yes"
    )
    for after in ("- Tone: Direct\n- Response length: Short\n- Language: Hindi", ""):
        fence = _style_fence(page + before, page + after)
        assert (fence.epoch, fence.entries) == (0, ())
    # The lines that moved from soul to style are still in the document.
    soul = page.replace("PAGE: style", "PAGE: soul") + "- Tone: Warm\n- Lead with dates"
    moved = page + "- Tone: Warm\n- Lead with dates"
    assert _style_fence(soul, moved).entries == ()


def test_a_removed_fact_is_still_hidden_whatever_page_it_was_on():
    page = "<!-- PAGE: {} -->\n# page\n\n{}"
    language = _style_fence(
        page.format("identity", "- Language: English"), page.format("identity", "")
    )
    assert language.matches_text("My language is English")
    note = "- Standing note: I am dyslexic, use short sentences"
    fence = _style_fence(page.format("style", note), page.format("style", ""))
    assert fence.matches_text("I am dyslexic so use short sentences")


def test_a_fact_moved_to_a_topic_page_is_not_treated_as_deleted():
    core = "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n\n{}"
    topic = "\n\n<!-- PAGE: more-facts | folder: notes -->\n# More facts\n\n## Facts\n\n{}"
    before = core.format("- Allergic to walnuts\n- Learned to sail in Goa")
    moved = core.format("- Learned to sail in Goa") + topic.format("- Allergic to walnuts")
    assert _style_fence(before, moved).entries == ()
    # Dropping it instead still hides it.
    dropped = core.format("- Learned to sail in Goa") + topic.format("- Plays chess")
    assert _style_fence(before, dropped).matches_text("I am allergic to walnuts")


def test_single_memory_prompt_names_four_core_pages_and_puts_the_document_first():
    from hushh_mcp.one_adk import agent_tree

    def prompt(**state):
        return agent_tree._one_runtime_instruction(_typed_turn(**state))

    text = prompt()
    assert "The document is the current truth" in text
    assert "Four core pages" in text and "style (how you write)" in text
    assert "Personal Wiki" not in text.split("MEMORY: ")[1][:900]
    assert "CORE FILES AND PERSONAL WIKI" in prompt(**{STATE_SINGLE_MEMORY: False})


@pytest.mark.asyncio
async def test_deletion_fence_persists_encrypted_across_pod_restart_with_zero_plaintext_and_prunes_on_readd(
    log, tmp_path
):
    store.clear_deletion_fence_cache()
    try:
        initial = (
            "<!-- PAGE: memory | updated: 2026-12-19 -->\n# memory.md\n"
            "- Favorite color: crimson\n- Allergic to peanuts\n- Likes tea\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n"
        )
        assert await _save(log, initial, EARLY)

        after_delete = (
            "<!-- PAGE: memory | updated: 2026-12-19 -->\n# memory.md\n"
            "- Favorite color: teal\n- Likes tea\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n"
        )
        assert await _save(log, after_delete, LATE)

        stored = b"".join(path.read_bytes() for path in tmp_path.rglob("*") if path.is_file())
        assert b"peanuts" not in stored and b"crimson" not in stored

        # Simulate a full pod restart: wipe in-process cache and reload from sealed object store.
        store.clear_deletion_fence_cache()
        fence = await store.load_memory_deletion_fence(log, **OWNER)
        assert fence.epoch == 1
        assert fence.matches_text("Remember I am allergic to peanuts")
        assert fence.matches_text("My favorite color is crimson")
        assert not fence.matches_text("Likes tea and favorite color is teal")

        # Re-adding a previously deleted fact automatically prunes its fence entry.
        readded = after_delete.replace("- Likes tea", "- Likes tea\n- Allergic to peanuts")
        assert await _save(log, readded, "2026-01-19T12:00:00.000Z")
        reloaded = await store.load_memory_deletion_fence(log, **OWNER, force=True)
        assert not reloaded.matches_text("Remember I am allergic to peanuts")
        assert reloaded.matches_text("My favorite color is crimson")
    finally:
        store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_put_memory_document_cancels_inflight_chat_summary_on_deletion(log, monkeypatch):
    import asyncio

    from api.routes.one import pod_memory_document as route
    from hushh_mcp.one_adk import chat_memory

    store.clear_deletion_fence_cache()
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner-1"))
    monkeypatch.setattr(route, "_log", lambda: log)
    monkeypatch.setattr(route, "_hushh_id", lambda: "hid-1")

    initial = DOCUMENT.replace("- Likes tea", "- Likes tea\n- Codeword: Orion-7")
    assert await route.put_memory_document(
        route.MemoryDocumentRequest(markdown=initial, updatedAt=EARLY), None, "Bearer s"
    ) == {"stored": True, "provenanceVersion": 1, "sensitivityVersion": 1}

    gate = asyncio.Event()
    inflight = asyncio.create_task(gate.wait())
    pending_key = ("hussh_one", "owner-1", "chat-1")
    chat_memory._PENDING[pending_key] = inflight
    try:
        assert await route.put_memory_document(
            route.MemoryDocumentRequest(markdown=DOCUMENT, updatedAt=LATE), None, "Bearer s"
        ) == {"stored": True, "provenanceVersion": 1, "sensitivityVersion": 1}
        with pytest.raises(asyncio.CancelledError):
            await inflight
    finally:
        chat_memory._PENDING.pop(pending_key, None)
        store.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_deletion_fence_invalidates_chat_stm_and_rolling_horizon_and_blocks_search_chats(log):
    from google.adk.events import Event
    from google.adk.sessions import Session
    from google.genai import types as genai_types

    from hushh_mcp.one_adk import chat_memory, pod_chat_tools, rolling_horizon
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    store.clear_deletion_fence_cache()
    try:
        initial = DOCUMENT.replace("- Likes tea", "- Likes tea\n- Allergic to peanuts")
        assert await _save(log, initial, EARLY)

        ev1 = Event(
            id="e1",
            invocation_id="inv-1",
            author="user",
            content=genai_types.Content(
                role="user", parts=[genai_types.Part.from_text(text="I am allergic to peanuts")]
            ),
        )
        ev2 = Event(
            id="e2",
            invocation_id="inv-2",
            author="user",
            content=genai_types.Content(
                role="user", parts=[genai_types.Part.from_text(text="I enjoy hiking on weekends")]
            ),
        )
        prefix = [ev1]
        stale_ckpt = {
            "version": 1,
            "cutoff": "e1",
            "prefixDigest": chat_memory.prefix_digest(prefix),
            "consentDigest": chat_memory._consent_digest({}, prefix),
            "summary": "Owner is allergic to peanuts.",
        }
        session = Session(
            id="chat-1",
            app_name="hussh_one",
            user_id="owner-1",
            events=[ev1, ev2],
            state={
                chat_memory.CHECKPOINT_KEY: stale_ckpt,
                rolling_horizon.ROLLING_THREAD_DIGEST_STATE_KEY: "- Asked: I am allergic to peanuts",
            },
        )
        # Before deletion, the checkpoint is valid.
        assert chat_memory.checkpoint_prefix(session, stale_ckpt) is not None

        # Delete the fact via pod_memory_document.
        assert await _save(log, DOCUMENT, LATE)

        # 1. Stale hussh:chat_stm_v1 summary is invalidated immediately.
        assert chat_memory.checkpoint_prefix(session, stale_ckpt) is None

        # 2. Rolling horizon discards stale pre-deletion digest and strips deleted-fact turns.
        contents = [
            genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part.from_text(
                        text="I am allergic to peanuts" if idx == 0 else f"Normal turn {idx}"
                    )
                ],
            )
            for idx in range(28)
        ]
        llm_request = SimpleNamespace(contents=contents)
        cb_ctx = SimpleNamespace(state=dict(session.state), session=session)
        rolling_horizon.compact_horizon_before_model(cb_ctx, llm_request)
        rendered = " ".join(
            part.text or "" for c in llm_request.contents for part in (c.parts or [])
        )
        assert "peanuts" not in rendered.lower()
        assert "Normal turn 1" in rendered

        # 3. search_chats suppresses deleted facts while still returning unrelated chats.
        sessions_svc = SimpleNamespace(
            list_sessions=AsyncMock(return_value=SimpleNamespace(sessions=[session]))
        )
        access = pod_chat_tools.PodChatSessionAccess(
            owner_id="owner-1",
            sessions=sessions_svc,
            require_access=AsyncMock(),
        )
        tool_ctx = SimpleNamespace(
            user_id="owner-1",
            state={
                STATE_USER_ID: "owner-1",
                STATE_EXECUTION_SURFACE: "typed_chat",
                "hussh:conversation_id": "chat-new",
            },
        )
        with pod_chat_tools.pod_chat_session_scope(access):
            deleted_hits = await pod_chat_tools.search_chats("peanuts", tool_ctx)
            kept_hits = await pod_chat_tools.search_chats("hiking", tool_ctx)
        assert deleted_hits["count"] == 0
        assert kept_hits["count"] == 1
        assert "hiking" in kept_hits["matches"][0]["excerpt"].lower()
    finally:
        store.clear_deletion_fence_cache()


@pytest.mark.asyncio
@adk_test_clock()
async def test_fresh_incarnation_awaits_bounded_catch_up_review_before_building_digest(monkeypatch):
    import asyncio

    from hushh_mcp.one_adk.agent_tree import STATE_MEMORY_DIGEST

    await pod_chat_memory.cancel_pending_catch_up_reviews()
    reviewed = False

    async def _fast_catch_up(**_kwargs):
        nonlocal reviewed
        await asyncio.sleep(0.04)
        reviewed = True

    async def _digest(_service):
        return "- Recalled after restart" if reviewed else ""

    monkeypatch.setattr("hushh_mcp.one_adk.text_runtime._catch_up_memory_review", _fast_catch_up)
    monkeypatch.setattr("hushh_mcp.one_adk.text_runtime._memory_digest", _digest)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_fenced_pod_wiki_hot_digest",
        AsyncMock(return_value=""),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_pod_wiki_migration_state",
        AsyncMock(return_value=None),
    )

    service = SimpleNamespace(unreviewed_count=lambda: 0 if reviewed else 2)
    context = SimpleNamespace(
        owner="owner-restart",
        hushh_id="ha1_owner_restart",
        claims={},
        authority=SimpleNamespace(epoch=99),
        require_access=AsyncMock(return_value=None),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=None)),
    )
    memory = pod_chat_memory.PodChatMemory(context, service, catch_up_wait_seconds=1.0)
    turn_input = SimpleNamespace(thread_id="thr-restart", state={})
    await memory.prepare(turn_input, model="m", provider="gemini", model_id="gemini-4-hydrogen")
    assert reviewed is True
    assert turn_input.state[STATE_MEMORY_DIGEST] == "- Recalled after restart"

    # Bounded timeout on a slow catch-up never hangs forever and leaves task alive in background.
    slow_done = asyncio.Event()

    async def _slow_catch_up(**_kwargs):
        await asyncio.sleep(0.4)
        slow_done.set()

    monkeypatch.setattr("hushh_mcp.one_adk.text_runtime._catch_up_memory_review", _slow_catch_up)
    context_inc2 = SimpleNamespace(
        owner="owner-restart-2",
        hushh_id="ha1_owner_restart_2",
        claims={},
        authority=SimpleNamespace(epoch=100),
        require_access=AsyncMock(return_value=None),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=None)),
    )
    slow_service = SimpleNamespace(unreviewed_count=lambda: 3)
    slow_mem = pod_chat_memory.PodChatMemory(context_inc2, slow_service, catch_up_wait_seconds=0.05)
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    await slow_mem.prepare(
        SimpleNamespace(thread_id="thr-slow", state={}),
        model="m",
        provider="gemini",
        model_id="gemini-4-hydrogen",
    )
    assert loop.time() - t0 == pytest.approx(0.05)
    assert not slow_done.is_set()
    assert slow_mem._catch_up_task is not None and not slow_mem._catch_up_task.done()
    await slow_mem._catch_up_task
    assert slow_done.is_set()
    await pod_chat_memory.cancel_pending_catch_up_reviews()


def _page(*facts):
    return DOCUMENT.replace("- Likes tea", "\n".join(f"- {fact}" for fact in facts))


async def _fence_after(log, *versions):
    """Save each version of the memory, restart, and load what is now deleted."""
    for hour, facts in enumerate(versions, start=10):
        assert await _save(log, _page(*facts), f"2026-01-19T{hour}:00:00Z")
    store.clear_deletion_fence_cache()
    return await store.load_memory_deletion_fence(log, **OWNER)


async def _damage(log, key, content=b"x" * 64):
    _, generation = await log.object_store.get_with_generation(key)
    assert await log.object_store.put_if_generation(key, content, generation) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before, after, gone, kept",
    [
        # The old value is hidden next to what it was about, and nowhere else.
        (
            "Daughter Rowan age 7 likes chess",
            "Daughter Rowan age 8 likes chess",
            ["Daughter Rowan age 7 likes chess", "Rowan turned 7"],
            ["Daughter Rowan age 8 likes chess", "Bus 7 is late"],
        ),
        (
            "Dog Biscuit is 3",
            "Dog Biscuit is 4",
            ["Biscuit is 3"],
            ["Meeting moved to room 3", "I land at 3"],
        ),
        (
            "Favorite city: Seattle",
            "Favorite city: Portland",
            ["My favorite city is Seattle"],
            ["My brother flew to Seattle for work", "My favorite city is Portland"],
        ),
        (
            "Likes tea",
            "Likes jam",
            ["She likes tea", "I like tea"],
            ["A tea towel", "Who likes jam"],
        ),
        (
            "शहर: हैदराबाद",
            "शहर: दिल्ली",
            ["मेरा शहर हैदराबाद है"],
            ["हैदराबाद की ट्रेन", "मेरा शहर दिल्ली है"],
        ),
        (
            "最喜欢的城市是上海",
            "最喜欢的城市是北京",
            ["上海是我最喜欢的城市"],
            ["北京是我最喜欢的城市", "上海下雨了"],
        ),
        # A deletion hides the fact in any wording that keeps its words.
        ("City: Austin", None, ["I moved to Austin"], ["I moved to Boston"]),
        (
            "Allergic to peanuts and shellfish",
            None,
            ["I have a peanut allergy", "No peanut or shellfish", "Her allergies: peanuts"],
            ["Is there a pecan in this?", "I have a pollen allergy", "The deck is ready"],
        ),
        ("Collects old movies", None, ["The movie he collects"], ["That moving van"]),
        ("Old Rex naps", None, ["Walk old Rex"], ["The old van"]),
    ],
)
async def test_what_a_correction_and_a_deletion_hide(log, before, after, gone, kept):
    fence = await _fence_after(log, [before, "Sings"], [*([after] if after else []), "Sings"])
    assert fence.epoch == 1
    assert [text for text in gone if not fence.matches_text(text)] == []
    assert [text for text in kept if fence.matches_text(text)] == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before, after, gone",
    [
        # A corrected value of two or more words is hidden without its subject too.
        (
            ["Home address: 12 Elm Street"],
            ["Home address: 98 Oak Avenue"],
            "I live at 12 Elm Street",
        ),
        (["Employer: Acme Robotics"], ["Employer: Globex"], "I work at Acme Robotics"),
        (["Favorite city: New York"], ["Favorite city: Portland"], "I flew to New York"),
        (
            ["Partner: Jordan Whitfield"],
            ["Partner: Sam Lee"],
            "Jordan Whitfield is coming to dinner",
        ),
        (["Diagnosed with bipolar disorder in 2019"], ["asthma"], "my bipolar disorder is worse"),
        (
            ["Diagnosed with bipolar disorder in 2019"],
            ["Diagnosed with asthma in 2019"],
            "my bipolar disorder is worse",
        ),
        (["Works at Acme Robotics as an engineer"], ["Globex"], "Acme Robotics gave me a raise"),
        (
            ["Works at Acme Robotics as an engineer"],
            ["Works at Globex as an engineer"],
            "Acme Robotics gave me a raise",
        ),
        # A one-word value is hidden where the owner speaks about themselves.
        (["Health: asthma"], ["Health: runs daily"], "I have asthma"),
        (["Employer: Globex"], ["Employer: Acme"], "I work at Globex"),
        (["Salary: 95000"], ["Salary: 120000"], "I make 95000"),
        (["Favorite city: Seattle"], ["Favorite city: Portland"], "I'm moving to Seattle"),
        # A deletion is not a correction because a similar fact was added or stayed.
        (
            ["Health: asthma", "Health: wears glasses"],
            ["Health: wears glasses", "Health: runs daily"],
            "I have asthma",
        ),
        (
            ["Health: asthma", "Health: wears glasses"],
            ["Health: runs daily"],
            "I have asthma",
        ),
        (["Health: allergic to peanuts"], ["Health: runs daily"], "I'm allergic to peanuts"),
        (["Likes chess", "Likes tea"], ["Likes tea", "Likes golf"], "I play chess"),
        (
            ["Takes sertraline 50mg every morning", "Takes vitamins 50mg every morning"],
            ["Takes vitamins 50mg every morning"],
            "my sertraline refill",
        ),
    ],
)
async def test_nothing_deleted_is_shown_because_other_facts_look_like_it(log, before, after, gone):
    versions = ([*before, "Sings"], [*after, "Sings"])
    assert (await _fence_after(log, *versions)).matches_text(gone)
    # Putting the old facts back shows them again.
    await _save(log, _page(*before, "Sings"), "2026-01-19T12:00:00Z")
    assert not store.get_cached_deletion_fence(owner_user_id="owner-1").matches_text(gone)


@pytest.mark.asyncio
async def test_rewording_facts_over_time_does_not_hide_ordinary_chat(log):
    edits = [
        ("Car needs a service before winter", "Car had its service before winter"),
        ("Daughter Mia starts school in September", "Daughter Mia started school in September"),
        ("Planning a trip to Japan with friends", "Planning a trip to Japan with family"),
        ("Wants a new laptop", "Bought a new laptop"),
        ("Pets: wants another dog", "Pets: found another dog"),
    ]
    facts = [before for before, _ in edits]
    await _save(log, _page(*facts), "2026-01-19T10:00:00Z")
    for at, (_, after) in enumerate(edits):
        facts[at] = after
        await _save(log, _page(*facts), f"2026-01-19T1{at + 1}:00:00Z")
    fence = store.get_cached_deletion_fence(owner_user_id="owner-1")
    ordinary = [
        "I need a hand with the report",
        "When does the film start? I forgot",
        "I met some friends for lunch",
        "I want to see today's calendar",
    ]
    assert fence.epoch and [text for text in ordinary if fence.matches_text(text)] == []


@pytest.mark.asyncio
async def test_the_release_before_this_one_still_finds_new_deletions(log):
    """It knows no word endings and no subjects, so the words are also saved as written."""
    fence = await _fence_after(
        log,
        ["Allergic to peanuts and dates", "Collects movies", "Sings"],
        ["Collects coins", "Sings"],
    )

    def found(*words):
        hashes = {store._hash_token("hid-1", word) for word in words}
        return any(len(hashes & {*e.token_hashes}) >= e.needed for e in fence.entries)

    assert found("allergic", "peanuts") and found("movies")


PEANUTS, MOVIES, CHESS = "Allergic to peanuts", "Collects movies", "Plays chess"


def _restarted(log, seal_key=b"k" * 32):
    store.clear_deletion_fence_cache()
    return PodCommitLog(log.object_store, seal_key, owner_id="hid-1")


async def _hidden(log, seal_key=b"k" * 32):
    """Which of the facts, and one never deleted, a restarted pod keeps out of older text."""
    fence = await store.current_deletion_fence(
        "owner-1", hushh_id="hid-1", log=_restarted(log, seal_key)
    )
    return [text for text in (PEANUTS, MOVIES, CHESS, "Sings") if fence.matches_text(text)]


async def _stored_fingerprints(log, key=store.MEMORY_DOCUMENT_KEY):
    entries = log._unseal(await log.object_store.get(key))["deletion_fence"]
    return [
        {*entry["tokens"], *entry.get("values", ()), *entry.get("about", ())} for entry in entries
    ]


@pytest.mark.asyncio
async def test_deletions_hold_while_fingerprints_become_keyed_and_back(log, monkeypatch):
    await _save(log, _page(PEANUTS, MOVIES, CHESS, "Sings"), "2026-01-19T10:00:00Z")
    await _save(log, _page(MOVIES, CHESS, "Sings"), "2026-01-19T11:00:00Z")
    assert await _hidden(log) == [PEANUTS]

    # The next save converts what is there, whose words are gone, in both copies.
    monkeypatch.setattr(store, "_WRITE_KEYED_FINGERPRINTS", True)
    await _save(log, _page(CHESS, "Sings"), "2026-01-19T12:00:00Z")
    for copy in (store.MEMORY_DOCUMENT_KEY, store.MEMORY_DELETIONS_KEY):
        assert all(":" in h for entry in await _stored_fingerprints(log, copy) for h in entry)
    assert await _hidden(log) == [PEANUTS, MOVIES]

    # Back on this release: keyed and plain side by side, and a fact put back is shown again.
    monkeypatch.setattr(store, "_WRITE_KEYED_FINGERPRINTS", False)
    await _save(log, _page("Sings"), "2026-01-19T13:00:00Z")
    assert await _hidden(log) == [PEANUTS, MOVIES, CHESS]
    await _save(log, _page(PEANUTS, "Sings"), "2026-01-19T14:00:00Z")
    assert await _hidden(log) == [MOVIES, CHESS]


@pytest.mark.asyncio
async def test_this_release_writes_only_what_the_deployed_ones_can_read(log, monkeypatch):
    def deployed(entries, text):
        words = {hashlib.sha256(f"hid-1:{w}".encode()).hexdigest()[:16] for w in text.split()}
        return any(len(words & entry) >= 2 for entry in entries)

    await _fence_after(log, [PEANUTS, "Sings"], ["Sings"])
    assert deployed(await _stored_fingerprints(log), "i am allergic to peanuts")
    # Why the switch stays off until no pod runs them: to them a keyed deletion is none.
    monkeypatch.setattr(store, "_WRITE_KEYED_FINGERPRINTS", True)
    await _save(log, _page("Sings"), "2026-01-19T12:00:00Z")
    assert not deployed(await _stored_fingerprints(log), "i am allergic to peanuts")


@pytest.mark.asyncio
async def test_keyed_fingerprints_cannot_be_guessed_without_the_key(log, monkeypatch):
    def guessed(entries, key):
        plain = {store._hash_token("hid-1", word) for word in ("allergic", "peanuts", "tea")}
        return bool({*plain, *store._keyed(key, plain)} & set().union(*entries))

    await _fence_after(log, [PEANUTS, "Sings"], ["Sings"])
    assert guessed(await _stored_fingerprints(log), b"a guess")
    monkeypatch.setattr(store, "_WRITE_KEYED_FINGERPRINTS", True)
    await _save(log, _page("Sings"), "2026-01-19T12:00:00Z")
    keyed = await _stored_fingerprints(log)
    assert not guessed(keyed, b"a guess") and guessed(keyed, log.memory_fence_subkey)
    fence = store.get_cached_deletion_fence(owner_user_id="owner-1")
    assert repr(log.memory_fence_subkey) not in repr(fence)


@pytest.mark.asyncio
async def test_fingerprints_the_pod_has_no_key_for_hide_everything(log, monkeypatch):
    monkeypatch.setattr(store, "_WRITE_KEYED_FINGERPRINTS", True)
    everything = [PEANUTS, MOVIES, CHESS, "Sings"]
    await _fence_after(log, [PEANUTS, "Sings"], ["Sings"])
    with monkeypatch.context() as missing:
        missing.delattr(PodCommitLog, "memory_fence_subkey")
        assert await _hidden(log) == everything
    assert await _hidden(log) == [PEANUTS]

    # Sealed again under a new key, so the record opens but its fingerprints match nothing.
    new_key = b"n" * 32
    moved = _restarted(log, new_key)
    for name in (store.MEMORY_DOCUMENT_KEY, store.MEMORY_DELETIONS_KEY):
        await _damage(log, name, moved._seal(log._unseal(await log.object_store.get(name))))
    assert await _hidden(log, new_key) == everything
    await _save(moved, _page("Sings", CHESS), "2026-01-19T12:00:00Z")
    assert await _hidden(log, new_key) == everything


def test_word_endings_do_not_join_unrelated_words():
    pairs = ["party part", "evening even", "news new", "plane plan", "county count", "bus bu"]
    pairs += ["Paris Pari", "business busy", "string str", "universe university", "glass glas"]
    for pair in pairs:
        first, second = pair.split()
        assert store._stem(first) != store._stem(second), pair
    for pair in ["parties party", "boxes box", "dishes dish", "hunting hunt"]:
        first, second = pair.split()
        assert store._stem(second) in store._extract_all_tokens(first), pair


@pytest.mark.asyncio
async def test_a_fact_said_in_words_other_facts_use_is_hidden_only_as_a_whole(log):
    others = ["Biscuit naps", "Rabbits get carrots", "Nobody eats late"]
    fence = await _fence_after(log, ["Biscuit eats carrots", *others], others, [*others, "Sings"])
    assert fence.matches_text("Biscuit eats carrots")
    assert not any(map(fence.matches_text, others))


@pytest.mark.asyncio
async def test_a_value_put_back_is_shown_again_and_the_others_stay_hidden(log):
    cities = ("Boston", "Denver", "Austin", "Boston")
    fence = await _fence_after(log, *([f"Mia my daughter studies in {city}"] for city in cities))
    assert not fence.matches_text("Mia studies in Boston")
    assert fence.matches_text("Mia studies in Denver") and fence.matches_text("Mia, in Austin")


@pytest.mark.asyncio
async def test_a_damaged_document_does_not_forget_what_was_deleted(log):
    await _fence_after(log, ["Allergic to peanuts", "Likes tea"], ["Likes tea"])
    await _damage(log, store.MEMORY_DOCUMENT_KEY)
    # Before the next save, and after it: saving must not make the damage permanent.
    for hour in (12, 13):
        store.clear_deletion_fence_cache()
        fence = await store.load_memory_deletion_fence(log, **OWNER)
        assert fence.matches_text("I am allergic to peanuts")
        assert not fence.matches_text("Likes tea")
        store.clear_deletion_fence_cache()
        assert await _save(log, _page("Likes tea"), f"2026-01-19T{hour}:00:00Z")


@pytest.mark.asyncio
async def test_with_both_copies_damaged_nothing_old_is_shown_until_one_can_be_read(log):
    await _fence_after(log, ["Allergic to peanuts", "Likes tea"], ["Likes tea"])
    intact = await log.object_store.get(store.MEMORY_DELETIONS_KEY)
    await _damage(log, store.MEMORY_DOCUMENT_KEY)
    await _damage(log, store.MEMORY_DELETIONS_KEY)
    store.clear_deletion_fence_cache()
    fence = await store.current_deletion_fence("owner-1", hushh_id="hid-1", log=log)
    assert fence.unreadable and fence.matches_text("Anything from an older chat")
    # The next call reads again instead of staying closed.
    await _damage(log, store.MEMORY_DELETIONS_KEY, intact)
    fence = await store.current_deletion_fence("owner-1", hushh_id="hid-1", log=log)
    assert fence.matches_text("allergic to peanuts") and not fence.matches_text("older chat")

    # A save while neither can be read does not turn into "nothing was deleted".
    await _damage(log, store.MEMORY_DELETIONS_KEY)
    assert await _save(log, _page("Likes tea"), "2026-01-19T12:00:00Z")
    store.clear_deletion_fence_cache()
    assert (await store.load_memory_deletion_fence(log, **OWNER)).unreadable
    assert "Likes tea" in (await store.read_memory_document(log, **OWNER)).markdown


@pytest.mark.asyncio
async def test_a_new_owner_does_not_inherit_the_last_ones_deletions(log):
    await _fence_after(log, ["Allergic to peanuts"], ["Likes tea"])
    fence = await store.load_memory_deletion_fence(log, hushh_id="hid-1", owner_user_id="owner-2")
    assert not fence.unreadable and not fence.matches_text("Allergic to peanuts")


@pytest.mark.asyncio
async def test_a_turn_that_cannot_read_the_deletions_uses_no_older_summary(log, monkeypatch):
    context = SimpleNamespace(
        owner="owner-1",
        hushh_id="hid-1",
        authority=SimpleNamespace(_store=SimpleNamespace(log=log)),
    )
    with monkeypatch.context() as broken:
        outage = AsyncMock(side_effect=RuntimeError("synthetic storage outage"))
        broken.setattr(store, "load_memory_deletion_fence", outage)
        await pod_chat_memory._hydrate_memory_deletion_fence(context)
    cached = store.get_cached_deletion_fence(owner_user_id="owner-1")
    assert cached.matches_text("Owner is allergic to peanuts.")
    assert not (await pod_chat_memory._hydrate_memory_deletion_fence(context)).unreadable


@pytest.mark.asyncio
async def test_a_full_list_hides_everything_and_drops_nothing_silently(log, monkeypatch, caplog):
    monkeypatch.setattr(store, "_MAX_DELETION_FENCE_ENTRIES", 3)
    fence = await _fence_after(log, [f"zebra{n} walrus{n}" for n in range(4)], ["Sings"])
    assert "pod_memory_document.deletions_full" in caplog.text
    assert fence.unreadable and fence.matches_text("zebra0 walrus0")


@pytest.mark.asyncio
async def test_a_fact_written_twice_is_kept_once(log):
    fence = await _fence_after(log, ["zebra walrus", "Zebra, walrus!"], ["Sings"])
    assert fence.matches_text("zebra walrus") and len(fence.entries) == 1


@pytest.mark.asyncio
async def test_damage_before_anything_was_deleted_hides_nothing(log):
    await _fence_after(log, ["Likes tea"])
    await _damage(log, store.MEMORY_DOCUMENT_KEY)
    fence = await _fence_after(log, ["Likes tea", "Sings"])
    assert not fence.unreadable and not fence.matches_text("Anything from an older chat")


@pytest.mark.asyncio
@pytest.mark.parametrize("saved_before", [True, False])
async def test_a_slow_read_does_not_undo_a_newer_save(log, monkeypatch, saved_before):
    import asyncio

    if saved_before:
        await _save(log, _page("Allergic to peanuts", "Sings"), EARLY)
    store.clear_deletion_fence_cache()
    reads, gate, waiting = log.object_store.get_with_generation, asyncio.Event(), asyncio.Event()

    async def slow(key):
        found = await reads(key)
        if key == store.MEMORY_DOCUMENT_KEY:
            waiting.set()
            await gate.wait()
        return found

    with monkeypatch.context() as slowed:
        slowed.setattr(log.object_store, "get_with_generation", slow)
        reading = asyncio.create_task(store.read_memory_document(log, **OWNER))
        await waiting.wait()
        slowed.setattr(log.object_store, "get_with_generation", reads)
        await _save(log, _page("Sings"), LATE)
        gate.set()
        await reading
    fence = await store.current_deletion_fence("owner-1", hushh_id="hid-1", log=log)
    assert fence.matches_text("I am allergic to peanuts") is saved_before
    assert await store.has_memory_document("owner-1", hushh_id="hid-1", log=log)


@pytest.mark.parametrize("known", [True, False])
def test_the_digest_of_older_turns_finds_deletions_when_the_chat_is_keyed_by_the_pod(
    monkeypatch, known
):
    """A relayed turn keys its chat by the pod's id, and deletions are kept by the person's."""
    from google.genai import types as genai_types

    from hushh_mcp.one_adk import chat_memory, rolling_horizon

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    if known:
        fence = store._compute_next_deletion_fence(
            hushh_id="hid-1",
            owner_user_id="owner-1",
            previous_record={"markdown": "- Allergic to peanuts"},
            next_markdown="- Sings",
        )
        store._cache_deletion_fence(fence)
    contents = [
        genai_types.Content(role="user", parts=[genai_types.Part.from_text(text=text)])
        for text in ["I am allergic to peanuts", *(f"Normal turn {n}" for n in range(1, 28))]
    ]
    state = {"hussh:user_id": "owner-1"}
    session = SimpleNamespace(user_id="hid-1", state=state, events=[])
    rolling_horizon.compact_horizon_before_model(
        SimpleNamespace(state=state, session=session), SimpleNamespace(contents=contents)
    )
    rendered = " ".join(part.text or "" for c in contents for part in c.parts)
    assert "peanuts" not in rendered and "Normal turn 27" in rendered
    # Not knowing what was deleted leaves the older turns out.
    assert ("Normal turn 1\n" in rendered) is known
    _, fence = chat_memory._active_deletion_fence(session, state)
    assert fence.matches_text("Owner is allergic to peanuts")


@pytest.mark.asyncio
@pytest.mark.parametrize("one_memory", [True, False])
async def test_an_old_tab_gets_no_wiki_when_the_pod_holds_one_memory(log, monkeypatch, one_memory):
    """The app says which memory it uses, but an old tab does not. The pod checks for itself."""
    from api.routes.one import pod_turn
    from hushh_mcp.one_adk import agent_tree, text_runtime
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.wiki_recall_tools import STATE_WIKI_CLIENT_READY, STATE_WIKI_RESULT
    from hushh_mcp.services import pod_specialist_runtime

    if one_memory:
        await _save(log, _page("Sings"), EARLY)
        store.clear_deletion_fence_cache()
    seen = {}
    hooks = pod_chat_memory.build_memory_hooks

    async def build_hooks(context, **options):
        seen["hooks"] = options["single_memory"]
        return await hooks(context, **{**options, "single_memory": True})

    def build_agent(**options):
        seen["agent"] = options["single_memory"]

    options = pod_turn.PodTurnRequest(message="hi", conversationId="c1")
    monkeypatch.setattr(pod_turn, "_resolve_model", lambda _: ("gemini", "m"))
    monkeypatch.setattr(pod_turn, "_resolve_owner_target", lambda o, p, m: (o, (p, m, "byok")))
    monkeypatch.setattr(text_runtime, "_runtime_model", lambda **_: None)
    monkeypatch.setattr(pod_specialist_runtime, "build_pod_specialist_runtime", lambda **_: None)
    monkeypatch.setattr(pod_chat_memory, "build_memory_hooks", build_hooks)
    monkeypatch.setattr(agent_tree, "build_one_text_agent", build_agent)
    context = PodChatContext.__new__(PodChatContext)
    context.owner, context.hushh_id, context.claims = "owner-1", "hid-1", {}
    context.authority = SimpleNamespace(
        local_token=lambda _: "t", local_verifier=lambda _: None, _store=SimpleNamespace(log=log)
    )
    context.require_access = AsyncMock()
    context._core_files = SimpleNamespace(list_overrides=AsyncMock())
    monkeypatch.setattr(PodChatContext, "_browser_scope", lambda _: nullcontext())
    monkeypatch.setattr(PodChatContext, "_terminal_scope", lambda _: nullcontext())
    _, _, prepare = await context._prepare_text_head(options)
    assert seen == {"hooks": one_memory, "agent": one_memory}
    if one_memory:
        # What the old tab sent from its own Wiki is dropped as well.
        turn = SimpleNamespace(
            thread_id="c1", state={STATE_WIKI_CLIENT_READY: True, STATE_WIKI_RESULT: "old page"}
        )
        await prepare(turn)
        assert not turn.state[STATE_WIKI_CLIENT_READY] and not turn.state[STATE_WIKI_RESULT]
