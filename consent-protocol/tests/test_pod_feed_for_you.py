# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""For you cards made in the sandbox from the Feed page of the sealed memory.md."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import pytest

from hushh_mcp.services import pod_feed_for_you as feed
from hushh_mcp.services import pod_memory_document as documents
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import record_pod_config

OWNER = {"hushh_id": "hid-1", "owner_user_id": "owner-1"}
FEED_PAGE = (
    "<!-- PAGE: feed | folder: preferences | updated: 2026-12-28 -->\n# Feed\n\n"
    "## Interests\n- Formula 1: follows every race\n- AI startups: works in one\n\n"
    "## Less of this\n- Crypto\n"
)
CORE = (
    "<!-- PAGE: memory -->\n# memory.md\n- Likes tea\n\n"
    "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n"
    "<!-- PAGE: style -->\n# style.md\n"
)
NOW = datetime(2026, 12, 28, 9, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def clean_state():
    documents.clear_deletion_fence_cache()
    feed._running = None
    yield
    documents.clear_deletion_fence_cache()
    feed._running = None


@pytest.fixture
def log(tmp_path):
    return PodCommitLog(LocalObjectStore(str(tmp_path)), b"k" * 32, owner_id="hid-1")


async def _memory(log, markdown):
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": True})
    await documents.write_memory_document(
        log, **OWNER, markdown=markdown, updated_at="2026-12-28T08:00:00.000Z"
    )


def _cards(*titles):
    async def generator(**kwargs):
        generator.calls.append(kwargs)
        return [
            feed.ForYouCard(
                id=f"c{i}",
                kind="news",
                title=title,
                url=f"https://example.com/{i}",
                source="example.com",
            )
            for i, title in enumerate(titles)
        ]

    generator.calls = []
    return generator


def test_feed_page_text_reads_only_the_feed_page():
    assert "Formula 1" in feed.feed_page_text(CORE + "\n" + FEED_PAGE)
    assert "Likes tea" not in feed.feed_page_text(FEED_PAGE + "\n" + CORE)
    assert feed.feed_page_text(CORE) is None
    empty = "<!-- PAGE: feed | folder: preferences -->\n# Feed\n\n## Interests\n"
    assert feed.feed_page_text(CORE + empty) is None


def test_finish_cards_keeps_only_searched_links_and_caps_kinds():
    draft = feed.ForYouDraft.model_validate(
        {
            "cards": [
                {"kind": "news", "title": "Real story", "source_ref": "s1"},
                {"kind": "news", "title": "Invented story", "source_ref": "s9"},
                {"kind": "news", "title": "No ref"},
                {"kind": "news", "title": "Seen story", "source_ref": "s2"},
                {"kind": "news", "title": "Same link again", "source_ref": "s1"},
                *({"kind": "idea", "title": f"Idea {n}"} for n in range(5)),
            ]
        }
    )
    sources = {
        "s1": ("https://news.example/a", "news.example"),
        "s2": ("https://news.example/seen", "news.example"),
    }
    cards = feed.finish_cards(draft, sources=sources, seen={"https://news.example/seen"})
    assert [card.title for card in cards if card.kind == "news"] == ["Real story"]
    assert cards[0].url == "https://news.example/a" and cards[0].source == "news.example"
    assert len([card for card in cards if card.kind == "idea"]) == feed.MAX_IDEAS
    assert all(card.url is None for card in cards if card.kind == "idea")


@pytest.mark.asyncio
async def test_generation_reads_the_feed_page_and_stores_sealed_cards(log, tmp_path):
    await _memory(log, CORE + "\n" + FEED_PAGE)
    generator = _cards("F1 season opener")
    status = await feed.generate_for_you(
        log, **OWNER, timezone="Asia/Kolkata", now=NOW, generator=generator
    )
    assert status == "ready"
    page = generator.calls[0]["page"]
    assert "Formula 1" in page and "Likes tea" not in page
    assert generator.calls[0]["today"] == "2026-12-28"
    record = await feed.read_for_you(log, **OWNER)
    view = feed.public_view(record, running=False)
    assert view["status"] == "ready" and view["cards"][0]["title"] == "F1 season opener"
    assert record["timezone"] == "Asia/Kolkata" and record["day"] == "2026-12-28"
    stored = b"".join(path.read_bytes() for path in tmp_path.rglob("*") if path.is_file())
    assert b"F1 season opener" not in stored and b"Formula 1" not in stored
    # The next run is told which links were already shown.
    again = _cards("Another")
    await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=again)
    assert again.calls[0]["seen"] == {"https://example.com/0"}


@pytest.mark.asyncio
async def test_no_cards_without_memory_page_or_background_work(log):
    generator = _cards("never")
    assert (
        await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
        == "no_memory"
    )
    await _memory(log, CORE)
    assert (
        await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
        == "no_feed_page"
    )
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": False})
    assert (
        await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
        == "background_off"
    )
    assert generator.calls == []
    assert (await feed.read_for_you(log, **OWNER))["status"] == "background_off"


@pytest.mark.asyncio
async def test_a_failed_model_keeps_earlier_cards(log):
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=_cards("Kept"))

    async def broken(**kwargs):
        raise RuntimeError("provider said something private")

    assert (
        await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=broken)
        == "failed"
    )
    view = feed.public_view(await feed.read_for_you(log, **OWNER), running=False)
    assert view["status"] == "failed" and view["cards"][0]["title"] == "Kept"


@pytest.mark.asyncio
async def test_refresh_runs_once_and_skips_fresh_cards(log):
    await _memory(log, CORE + "\n" + FEED_PAGE)
    gate = asyncio.Event()
    generator = _cards("Today")

    async def slow(**kwargs):
        await gate.wait()
        return await generator(**kwargs)

    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=slow)
        == "started"
    )
    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=slow)
        == "running"
    )
    gate.set()
    assert await feed._running == "ready"
    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=slow) == "fresh"
    )
    later = NOW.replace(hour=16)
    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=later, generator=slow)
        == "started"
    )
    await feed._running
    assert len(generator.calls) == 2


def test_morning_run_follows_the_owner_day():
    record = {"timezone": "Asia/Kolkata", "day": "2026-12-27"}
    # 01:00 UTC is 06:30 in India: before the morning hour.
    assert not feed.due_this_morning(record, datetime(2026, 12, 28, 1, 0, tzinfo=UTC))
    assert feed.due_this_morning(record, datetime(2026, 12, 28, 2, 0, tzinfo=UTC))
    assert not feed.due_this_morning(
        {**record, "day": "2026-12-28"}, datetime(2026, 12, 28, 2, 0, tzinfo=UTC)
    )
    assert not feed.due_this_morning(None, NOW)
    assert not feed.due_this_morning({"day": "2026-12-27"}, NOW)


@pytest.mark.asyncio
async def test_another_owner_reads_nothing(log):
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=_cards("Mine"))
    assert await feed.read_for_you(log, hushh_id="hid-1", owner_user_id="someone-else") is None
    with pytest.raises(feed.ForYouRefused, match="OWNER_MISMATCH"):
        await feed.read_for_you(log, hushh_id="hid-2", owner_user_id="owner-1")


def test_routes_are_owner_local_app_doors():
    from pathlib import Path

    from api.middlewares.pod_ingress import APP_SURFACE_EXACT
    from api.routes.one.pod_feed_for_you import router

    paths = {getattr(route, "path", "") for route in router.routes}
    for path in ("/api/one/pod/feed/for-you", "/api/one/pod/feed/for-you/refresh"):
        assert path in paths and path in APP_SURFACE_EXACT
    server = (Path(__file__).parents[1] / "pod_server.py").read_text()
    assert "    pod_feed_for_you_router,\n" in server


def test_cards_are_erased_with_the_pod():
    import inspect

    from hushh_mcp.services import pod_crypto_erase

    assert "FEED_CARDS_KEY" in inspect.getsource(pod_crypto_erase)
