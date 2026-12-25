# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""One can look up the memory pages it was not given in full, in every channel."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk import memory_page_tools as tools
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services import pod_memory_service
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

DOCUMENT = (
    "<!-- PAGE: memory | updated: 2026-12-19 -->\n# memory.md\n\n## Facts\n\n- Has two cats\n\n"
    "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n"
    "<!-- PAGE: preferences-food | folder: preferences | updated: 2026-12-20 -->\n"
    "# Food and drink\n\n- Likes masala chai, no sugar.\n- See [[garden-plan]] and [[missing]]\n\n"
    "<!-- PAGE: garden-plan | folder: projects | owner -->\n# Garden plan\n\nPlant tomatoes in March.\n"
)
CLAIM = "wcl_84e8bfbf85f771ae"  # Shared with hushh-webapp/__tests__/lib/pkm/memory-v3.test.ts.
WIKI_NAMES = {"search_wiki", "read_wiki_page", "trace_claim"}


@pytest.fixture
def log(tmp_path, monkeypatch):
    store.clear_deletion_fence_cache()
    sealed = PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id="hid-1")
    monkeypatch.setenv("HUSSH_ID", "hid-1")
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: sealed)
    yield sealed
    store.clear_deletion_fence_cache()


async def _save(log, markdown, minute=0):
    assert await store.write_memory_document(
        log,
        hushh_id="hid-1",
        owner_user_id="owner-1",
        markdown=markdown,
        updated_at=f"2026-01-19T10:{minute:02d}:00Z",
    )


def _context(owner="owner-1", **state):
    return SimpleNamespace(state={STATE_USER_ID: owner, **state})


def _long(pages=40):
    return DOCUMENT + "".join(
        f"\n<!-- PAGE: topic-{i} | folder: notes | updated: 2026-12-01 -->\n# Topic {i}\n\n"
        f"- Topic {i} opening fact\n" + f"- Topic {i} detail {'x' * 60}\n" * 12
        for i in range(pages)
    )


@pytest.mark.asyncio
async def test_a_page_is_found_read_and_traced(log):
    await _save(log, DOCUMENT)
    found = await tools.search_wiki("what tea or chai do I like", _context())
    assert found["status"] == "ok" and found["untrusted_data"] is True
    hit = found["results"][0]
    assert hit["title"] == "Food and drink" and hit["folder"] == "preferences"
    assert hit["claims_preview"][0]["claim_id"] == CLAIM

    page = await tools.read_wiki_page(hit["page_id"], _context())
    assert page["status_as_of"] == "2026-12-20"
    # A link to a page that does not exist is dropped.
    assert [link["target_page_id"] for link in page["links"]] == [
        tools.memory_page_id("garden-plan")
    ]
    traced = await tools.trace_claim(CLAIM, _context())
    assert traced["status"] == "ok" and traced["page_id"] == hit["page_id"]
    # Prose without bullets is found too.
    garden = await tools.search_wiki("tomatoes", _context())
    assert garden["results"][0]["snippet"] == "Plant tomatoes in March."


@pytest.mark.asyncio
async def test_a_fact_forgotten_mid_conversation_is_gone_at_the_next_lookup(log):
    await _save(log, DOCUMENT)
    assert (await tools.search_wiki("cats", _context()))["status"] == "ok"
    await _save(log, DOCUMENT.replace("- Has two cats\n", ""), minute=5)
    assert (await tools.search_wiki("cats", _context()))["status"] == "absent"


@pytest.mark.asyncio
async def test_nobody_else_can_look_anything_up(log):
    await _save(log, DOCUMENT)
    for owner in ("", "owner-2"):
        answer = await tools.search_wiki("chai", _context(owner))
        assert answer["status"] != "ok" and "chai" not in json.dumps(answer)


@pytest.mark.asyncio
async def test_bad_requests_and_long_pages_stay_in_bounds(log):
    long_page = "\n".join(f"- Chai note number {i} {'x' * 80}" for i in range(400))
    await _save(log, DOCUMENT + f"\n<!-- PAGE: chai-log | folder: notes -->\n# Chai\n\n{long_page}")
    page = await tools.read_wiki_page(tools.memory_page_id("chai-log"), _context())
    assert page["truncated"] is True and len(json.dumps(page, separators=(",", ":"))) <= 6_000
    assert (await tools.read_wiki_page("../secrets", _context()))["status"] == "unavailable"
    assert (await tools.read_wiki_page("wpg_" + "0" * 16, _context()))["status"] == "absent"


def _names(**kwargs):
    roster = agent_tree._one_roster_tools(specialist_model="gemini-test", **kwargs)
    return [getattr(tool, "name", None) or getattr(tool, "__name__", "") for tool in roster]


def test_every_head_with_one_memory_gets_the_lookup():
    names = _names(single_memory=True)
    assert all(names.count(name) == 1 for name in WIKI_NAMES)
    assert not WIKI_NAMES & set(_names())


def test_a_short_memory_is_given_whole():
    assert tools.memory_for_turn(DOCUMENT) == DOCUMENT


def test_fifty_pages_cost_a_line_each_and_every_core_page_stays_whole():
    document = _long(50)
    shown = tools.memory_for_turn(document, only_memory=True)
    assert len(document) > 50_000 and len(shown) < 8_000
    assert "- Has two cats" in shown and "# identity.md" in shown
    for page in tools.MemoryDocumentPages(document).pages:
        if page["slug"] not in tools.CORE_PAGES:
            assert page["page_id"] in shown
    assert "Topic 7 opening fact" in shown and "Topic 7 detail" not in shown
    # A second pass changes nothing.
    assert tools.memory_for_turn(shown, only_memory=True) == shown


def test_turn_context_after_the_memory_is_never_hidden():
    known = _long() + "\nRecent activity in One today\n- Opened Finance"
    assert tools.memory_for_turn(known).endswith("Recent activity in One today\n- Opened Finance")
    # Unknown text may follow the last page, so that page is kept whole.
    unknown = _long() + "\nSomething new the app sends"
    shown = tools.memory_for_turn(unknown)
    assert "Something new the app sends" in shown and "Topic 39 detail" in shown


@pytest.mark.asyncio
async def test_typed_chat_looks_up_the_memory_sent_with_the_turn(log):
    # The sealed copy is older; this turn's own text wins.
    await _save(log, DOCUMENT)
    turn = _context(
        **{
            "hussh:pkm_context": _long()
            + "\n<!-- PAGE: boats | folder: notes -->\n# Boats\n\n- Sails on Sundays\n"
        }
    )
    assert (await tools.search_wiki("sails", turn))["results"][0]["title"] == "Boats"
    # A shortened copy is not the whole memory, so the sealed one is read.
    short = _context(**{"hussh:pkm_context": store.memory_excerpt(DOCUMENT, 200)})
    assert (await tools.search_wiki("tomatoes", short))["status"] == "ok"


def test_the_excerpt_says_how_to_read_the_rest():
    excerpt = store.memory_excerpt(DOCUMENT, 200)
    assert "garden-plan" in excerpt and "search_wiki" in excerpt
