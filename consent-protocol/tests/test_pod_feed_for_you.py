# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""For you cards made in the sandbox from the Feed page of the sealed memory.md."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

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


def test_a_failed_run_waits_before_the_next_try():
    at = datetime(2026, 12, 28, 2, 0, tzinfo=UTC)
    failed = {"timezone": "Asia/Kolkata", "day": "2026-12-27", "status": "failed"}
    assert not feed.due_this_morning({**failed, "attempted_at": at.isoformat()}, at.replace(hour=4))
    assert feed.due_this_morning({**failed, "attempted_at": at.isoformat()}, at.replace(hour=5))
    assert feed.due_this_morning({**failed, "attempted_at": "garbled"}, at)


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
    for path in (
        "/api/one/pod/feed/for-you",
        "/api/one/pod/feed/for-you/refresh",
        "/api/one/pod/feed/for-you/wake",
    ):
        assert path in paths and path in APP_SURFACE_EXACT
    server = (Path(__file__).parents[1] / "pod_server.py").read_text()
    assert "    pod_feed_for_you_router,\n" in server


def test_cards_are_erased_with_the_pod():
    import inspect

    from hushh_mcp.services import pod_crypto_erase

    assert "FEED_CARDS_KEY" in inspect.getsource(pod_crypto_erase)


# --- Without a Feed page -----------------------------------------------------------------

INTEREST_PAGES = (
    "<!-- PAGE: side-project | folder: projects | updated: 2026-12-20 -->\n"
    "# Side project\n- Building an AI startup\n\n"
    "<!-- PAGE: career-goals | folder: career | updated: 2026-12-20 -->\n"
    "# Career goals\n- Offer negotiation 140k\n\n"
    "<!-- PAGE: misc | folder: notes | updated: 2026-12-20 -->\n"
    "# Misc notes\n- Private draft note\n\n"
    "<!-- PAGE: money | folder: financial | updated: 2026-12-20 -->\n# Money\n- Salary 90k\n\n"
    "<!-- PAGE: doctor | folder: health | updated: 2026-12-20 -->\n# Health\n- Knee surgery\n\n"
    "<!-- PAGE: family | folder: relationships | updated: 2026-12-20 -->\n# Family\n- Sister Ana\n\n"
    "<!-- PAGE: home | folder: identity | updated: 2026-12-20 -->\n# Home\n- Lives at 4 Elm St\n\n"
    "<!-- PAGE: sports | folder: lifestyle | updated: 2026-12-20 | owner -->\n"
    "# Sports\n- Watches every Formula 1 race\n- Apartment Unit 410 lease deposit $4,000\n"
)


def test_interest_pages_stand_in_only_from_interest_folders():
    text = feed.interest_pages_text(CORE + "\n" + INTEREST_PAGES)
    assert "AI startup" in text and "Formula 1" in text
    for private in (
        "Offer negotiation",
        "Private draft note",
        "Salary",
        "Knee",
        "Ana",
        "Elm St",
        "Unit 410",
        "$4,000",
        "Likes tea",
    ):
        assert private not in text
    leaked = INTEREST_PAGES.replace(
        "- Building", "- api key sk-ant-api03-" + "a" * 40 + "\n- Building"
    )
    assert "AI startup" not in (feed.interest_pages_text(leaked) or "")
    assert feed.interest_pages_text(CORE) is None


@pytest.mark.asyncio
async def test_generation_falls_back_to_interest_pages(log):
    await _memory(log, CORE + "\n" + INTEREST_PAGES)
    generator = _cards("F1 news")
    assert await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
    call = generator.calls[0]
    assert call["source"] == "memory_pages" and "Formula 1" in call["page"]
    assert "Salary" not in call["page"]

    await _memory(log, CORE + "\n" + INTEREST_PAGES + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
    assert generator.calls[1]["source"] == "feed_page"


@pytest.mark.asyncio
async def test_private_pages_alone_make_no_cards(log):
    private_only = (
        "<!-- PAGE: money"
        + INTEREST_PAGES.split("<!-- PAGE: money")[1].split("<!-- PAGE: sports")[0]
    )
    assert "career" not in private_only and "lifestyle" not in private_only
    await _memory(log, CORE + "\n" + private_only)
    generator = _cards("Never")
    status = await feed.generate_for_you(log, **OWNER, timezone=None, now=NOW, generator=generator)
    assert status == "no_feed_page" and generator.calls == []


# --- The morning wake ----------------------------------------------------------------------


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


@pytest.fixture
def offers(monkeypatch):
    sent: list[int] = []

    async def offer(due_at):
        sent.append(due_at)
        return offer.accept

    offer.accept = True
    monkeypatch.setattr(feed, "_wake_supported", lambda: True)
    monkeypatch.setattr(feed, "_offer_wake", offer)
    return sent, offer


@pytest.mark.asyncio
async def test_booking_offers_one_due_time_and_remembers_it(log, offers):
    sent, offer = offers
    await _memory(log, CORE + "\n" + FEED_PAGE)
    assert await feed.book_morning_wake(log, **OWNER, now=NOW) == "no_timezone"
    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=_cards("A"))
    offer.accept = False
    assert await feed.book_morning_wake(log, **OWNER, now=NOW) == "unavailable"
    assert "wake_due_at" not in await feed.read_for_you(log, **OWNER)
    offer.accept = True
    assert await feed.book_morning_wake(log, **OWNER, now=NOW) == "booked"
    assert await feed.book_morning_wake(log, **OWNER, now=NOW) == "booked"
    # The first offer was refused, so the same time is offered again, then remembered.
    assert len(sent) == 2 and sent[0] == sent[1]
    assert (await feed.read_for_you(log, **OWNER))["wake_due_at"] == sent[1]


@pytest.mark.asyncio
async def test_booking_needs_a_sandbox_with_signed_delivery(log, monkeypatch):
    monkeypatch.setattr(feed, "_offer_wake", None)
    assert feed._wake_supported() is False
    assert await feed.book_morning_wake(log, **OWNER, now=NOW) == "unsupported"


@pytest.mark.asyncio
async def test_wake_books_tomorrow_then_waits_for_todays_cards(log, offers):
    sent, _ = offers
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=_cards("Old"))
    tomorrow = datetime(2026, 12, 29, 7, 45, tzinfo=UTC)
    generator = _cards("Today")
    assert await feed.wake_for_you(log, **OWNER, now=tomorrow, generator=generator) == "ready"
    stored = await feed.read_for_you(log, **OWNER)
    assert [card["title"] for card in stored["cards"]] == ["Today"]
    # Booked once, for the next morning, before and after the run alike.
    assert len(sent) == 1 and sent[0] > tomorrow.timestamp() + 12 * 3600
    assert await feed.wake_for_you(log, **OWNER, now=tomorrow, generator=generator) == "fresh"
    assert len(generator.calls) == 1


@pytest.mark.asyncio
async def test_background_off_stops_the_chain(log, offers):
    sent, _ = offers
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=_cards("A"))
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": False})
    status = await feed._generate_then_book(
        log, **OWNER, timezone=None, now=NOW, generator=_cards("B")
    )
    assert status == "background_off" and sent == []


@pytest.mark.asyncio
async def test_the_morning_wake_books_nothing_when_background_work_is_off(log, offers):
    sent, _ = offers
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=_cards("A"))
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": False})
    tomorrow = datetime(2026, 12, 29, 7, 45, tzinfo=UTC)
    generator = _cards("B")
    assert (
        await feed.wake_for_you(log, **OWNER, now=tomorrow, generator=generator) == "background_off"
    )
    assert sent == [] and generator.calls == []
    assert "wake_due_at" not in await feed.read_for_you(log, **OWNER)


@pytest.mark.asyncio
async def test_the_morning_wake_books_nothing_without_memory(log, offers):
    sent, _ = offers
    generator = _cards("B")
    assert await feed.wake_for_you(log, **OWNER, now=NOW, generator=generator) == "no_memory"
    assert sent == [] and generator.calls == []


def test_hub_builds_one_signed_task_to_the_owners_wake(monkeypatch):
    import base64
    import json
    from types import SimpleNamespace

    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        SANDBOX_WORKER_PATHS,
        FeedWakeOffer,
        feed_wake_cloud_task,
    )
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    edge = "https://sandbox-edge.example.test"
    worker = "sandbox-schedule@hushh-pda-dev.iam.gserviceaccount.com"
    queue = "projects/hushh-pda-dev/locations/us-central1/queues/sandbox-test"
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", edge)
    monkeypatch.setenv("HUSSH_SANDBOX_TASK_WORKER_EMAIL", worker)
    monkeypatch.setenv("HUSSH_SANDBOX_TASK_QUEUE", queue)
    placement = SimpleNamespace(hushh_id="owner-a", environment="dev", url=edge + "/u/owner-a")
    now = 2_000_000_000
    offer = FeedWakeOffer(due_at=now + 3600)
    name, task = feed_wake_cloud_task(offer, placement=placement, now=now)
    assert name == queue
    assert task == feed_wake_cloud_task(offer, placement=placement, now=now + 5)[1]
    assert task["name"].startswith(f"{queue}/tasks/feed-") and task["name"].endswith(
        str(now + 3600)
    )
    request = task["httpRequest"]
    assert request["url"] == placement.url + "/api/one/pod/feed/for-you/wake"
    assert request["oidcToken"] == {"serviceAccountEmail": worker, "audience": placement.url}
    assert json.loads(base64.b64decode(request["body"])) == {}
    assert "/api/one/pod/feed/for-you/wake" in SANDBOX_WORKER_PATHS
    for refused in (FeedWakeOffer(due_at=now), FeedWakeOffer(due_at=now + 37 * 3600)):
        with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_REFUSED"):
            feed_wake_cloud_task(refused, placement=placement, now=now)
    other = SimpleNamespace(hushh_id="owner-a", environment="dev", url=edge + "/u/owner-b")
    with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_REFUSED"):
        feed_wake_cloud_task(offer, placement=other, now=now)


def test_hub_wake_offer_needs_the_current_sandbox_signature(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import pod_schedule_delivery as route
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    registry = SimpleNamespace(
        get_by_hushh_id=AsyncMock(
            return_value={"status": "provisioned", "pod_signing_key_id": "current-key"}
        )
    )
    verify = AsyncMock(return_value=VerifiedPod("owner-a", key_id="rotated-key"))
    placement = SimpleNamespace(hushh_id="owner-a")
    enqueue = Mock()
    monkeypatch.setattr(route, "sandbox_worker_email", lambda: "worker")
    monkeypatch.setattr(route, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(route, "verify_pod_request", verify)
    monkeypatch.setattr(route, "retained_hosted_ace_placement", lambda _row: placement)
    monkeypatch.setattr(route, "enqueue_feed_wake", enqueue)
    app = FastAPI()
    app.include_router(route.router)
    with TestClient(app) as client:
        path = route.FEED_WAKE_OFFER_PATH
        assert client.post(path, json={"due_at": 2_000_000_000}).status_code == 403
        verify.return_value = VerifiedPod("owner-a", key_id="current-key")
        assert client.post(path, json={"due_at": 1, "page": "Formula 1"}).status_code == 422
        enqueue.assert_not_called()
        assert client.post(path, json={"due_at": 2_000_000_000}).status_code == 204
        assert verify.await_args.kwargs["owner_bound"] is True
        assert enqueue.call_args.kwargs["placement"] is placement


@pytest.mark.asyncio
async def test_wake_route_refuses_anything_but_the_task_worker(monkeypatch):
    from fastapi import HTTPException, Response

    from api.routes.one import pod_feed_for_you as route
    from hushh_mcp.services import pod_owner_cloud, scheduler_identity
    from hushh_mcp.services import pod_sandbox_scheduled_delivery as delivery
    from hushh_mcp.services.pod_files import jobs

    monkeypatch.setattr(pod_owner_cloud, "hosted_ace_runtime", lambda: False)
    with pytest.raises(HTTPException) as off:
        await route.wake_for_you(Response(), authorization="Bearer x")
    assert off.value.status_code == 404

    monkeypatch.setattr(pod_owner_cloud, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(jobs, "worker_origin", lambda: "https://edge.example.test/u/hid-1")
    monkeypatch.setattr(delivery, "sandbox_worker_email", lambda: "worker@x.iam")
    checked = {}

    def refuse(**kwargs):
        checked.update(kwargs)
        raise scheduler_identity.SchedulerIdentityError("no")

    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", refuse)
    with pytest.raises(HTTPException) as refused:
        await route.wake_for_you(Response(), authorization="Bearer someone-else")
    assert refused.value.status_code == 403
    assert checked["audience"] == "https://edge.example.test/u/hid-1"
    assert checked["allowed_emails"] == ("worker@x.iam",)


# Guards consent: cards made earlier today must not keep waking a sandbox after the owner said no.
@pytest.mark.asyncio
async def test_fresh_cards_book_nothing_after_background_work_is_turned_off(log, offers):
    sent, _ = offers
    await _memory(log, CORE + "\n" + FEED_PAGE)
    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=_cards("A"))
    await record_pod_config(log, hushh_id="hid-1", changes={"background_prep_enabled": False})
    assert await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=NOW) == "fresh"
    await asyncio.gather(*feed._booking)
    assert sent == []


# Guards the owner's AI account: a failing model is not paid for again on every app open.
@pytest.mark.asyncio
async def test_a_failed_run_is_not_repeated_when_the_app_opens_again(log):
    await _memory(log, CORE + "\n" + FEED_PAGE)

    async def failing(**_kwargs):
        raise RuntimeError("model down")

    await feed.generate_for_you(log, **OWNER, timezone="UTC", now=NOW, generator=failing)
    again = _cards("B")
    soon, later = NOW + timedelta(hours=1), NOW + timedelta(hours=4)
    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=soon, generator=again)
        == "cooldown"
    )
    assert again.calls == []
    assert (
        await feed.refresh_for_you(log, **OWNER, timezone="UTC", now=later, generator=again)
        == "started"
    )
    await feed._running


def test_feed_and_interest_pages_withhold_health_folder_and_ambiguous_duplicate_folders():
    """Strictest privacy wins on Feed and interest fallback even when stale standard labels exist."""
    doc_feed_health = (
        CORE + "\n<!-- PAGE: feed | folder: health -->\n# Feed\n\n- FEED_HEALTH_CANARY\n"
    )
    assert feed.feed_page_text(doc_feed_health, page_sensitivity={"feed": "standard"}) is None

    doc_dup_folder = (
        CORE
        + "\n<!-- PAGE: roadmap | folder: projects | folder: health -->\n# Roadmap\n\n- DUP_HEALTH_CANARY\n"
    )
    assert (
        feed.interest_pages_text(doc_dup_folder, page_sensitivity={"roadmap": "standard"}) is None
    )

    doc_bad_folder = (
        CORE
        + "\n<!-- PAGE: roadmap | folder: Medication CANARY -->\n# Roadmap\n\n- BAD_FOLDER_CANARY\n"
    )
    assert (
        feed.interest_pages_text(doc_bad_folder, page_sensitivity={"roadmap": "standard"}) is None
    )

    # Indented or lowercase malformed page markers after `feed` never spill hidden private content into Feed.
    for bad_marker in (
        "  <!-- PAGE: clinic | folder: health -->",
        "<!-- page: clinic | folder: health -->",
    ):
        doc_spill = (
            CORE
            + f"\n<!-- PAGE: feed | folder: preferences -->\n# Feed\n\n- Likes chess\n{bad_marker}\n# Clinic\n- SPILL_CANARY_42\n"
        )
        ft = (
            feed.feed_page_text(
                doc_spill, page_sensitivity={"feed": "standard", "clinic": "private"}
            )
            or ""
        )
        assert "SPILL_CANARY_42" not in ft
        assert "Likes chess" in ft
