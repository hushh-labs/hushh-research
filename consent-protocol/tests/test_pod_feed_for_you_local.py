# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Additional feed behavior checks outside the core CI manifest."""

from datetime import UTC, datetime, timedelta

import pytest

from hushh_mcp.services import pod_feed_for_you as feed
from tests.test_pod_feed_for_you import (
    CORE,
    FEED_PAGE,
    NOW,
    OWNER,
    _cards,
    _memory,
)
from tests.test_pod_feed_for_you import (
    clean_state as clean_state,
)
from tests.test_pod_feed_for_you import (
    log as log,
)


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


def test_routes_are_owner_local_app_doors():
    from pathlib import Path

    from api.middlewares.pod_ingress import APP_SURFACE_EXACT
    from api.routes.one.pod_feed_for_you import router

    paths = {getattr(route, "path", "") for route in router.routes}
    for path in (
        "/api/one/pod/feed/for-you",
        "/api/one/pod/feed/for-you/refresh",
        "/api/one/pod/feed/for-you/wake",
    ):
        assert path in paths and path in APP_SURFACE_EXACT
    server = (Path(__file__).parents[1] / "pod_server.py").read_text()
    assert "    pod_feed_for_you_router,\n" in server


def test_next_morning_is_the_owner_morning_spread_per_sandbox():
    india = "Asia/Kolkata"
    # 00:30 UTC is 06:00 in India: this morning is still ahead.
    early = datetime(2026, 12, 28, 0, 30, tzinfo=UTC)
    due = datetime.fromtimestamp(feed.next_morning_wake(early, india, "hid-1"), UTC)
    local = due.astimezone(feed._zone(india))
    assert local.date().isoformat() == "2026-12-28" and local.hour == feed.MORNING_HOUR
    assert local.minute < 30
    later = datetime.fromtimestamp(feed.next_morning_wake(NOW, india, "hid-1"), UTC)
    assert later.astimezone(feed._zone(india)).date().isoformat() == "2026-12-29"
    made_today = feed.next_morning_wake(early, india, "hid-1", made_day="2026-12-28")
    assert datetime.fromtimestamp(made_today, UTC) == due + timedelta(days=1)
    assert feed.next_morning_wake(NOW, None, "hid-1") is None
    assert feed.next_morning_wake(NOW, "Mars/Base", "hid-1") is None
