"""For you news cards carry the picture their story's own page names, looked up safely."""

from __future__ import annotations

import httpx
import pytest

from hushh_mcp.services import feed_card_images as images
from hushh_mcp.services import pod_feed_for_you as feed

STORY = "https://news.example.com/2026/12/story"
REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc"


def _page(head: str) -> str:
    return f"<html><head><title>Story</title>{head}</head><body>{'x' * 100}</body></html>"


@pytest.fixture
def public_hosts(monkeypatch):
    """Hosts named here resolve to public addresses; any other host is treated as private."""
    allowed = {"news.example.com", "vertexaisearch.cloud.google.com", "cdn.example.com"}

    async def fake_public_host(host: str) -> bool:
        return host in allowed

    monkeypatch.setattr(images, "_public_host", fake_public_host)
    return allowed


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=False)


def test_the_page_picks_its_own_preview_picture():
    page = _page(
        '<meta name="twitter:image" content="https://cdn.example.com/t.jpg">'
        '<meta property="og:image" content="/img/hero.jpg?w=1200&amp;h=630">'
    )
    assert (
        images.image_from_html(page, STORY) == "https://news.example.com/img/hero.jpg?w=1200&h=630"
    )
    secure = _page(
        "<meta content='https://cdn.example.com/a.jpg' property='og:image'>"
        '<meta property="og:image:secure_url" content="https://cdn.example.com/b.jpg">'
    )
    assert images.image_from_html(secure, STORY) == "https://cdn.example.com/b.jpg"


@pytest.mark.parametrize(
    "content",
    [
        "http://cdn.example.com/a.jpg",
        "https://127.0.0.1/a.jpg",
        "https://localhost/a.jpg",
        "data:image/png;base64,AA",
    ],
)
def test_pictures_that_are_not_public_https_are_refused(content):
    assert (
        images.image_from_html(_page(f'<meta property="og:image" content="{content}">'), STORY)
        is None
    )


def test_a_page_without_a_preview_picture_has_none():
    assert images.image_from_html(_page('<meta name="description" content="hi">'), STORY) is None


@pytest.mark.asyncio
async def test_follows_the_search_redirect_to_the_story(public_hosts):
    def handler(request: httpx.Request) -> httpx.Response:
        assert "cookie" not in request.headers
        if str(request.url) == REDIRECT:
            return httpx.Response(302, headers={"location": STORY})
        return httpx.Response(
            200,
            headers={"content-type": "text/html; charset=utf-8"},
            text=_page('<meta property="og:image" content="https://cdn.example.com/hero.jpg">'),
        )

    async with _client(handler) as client:
        assert (
            await images.article_image(REDIRECT, client=client)
            == "https://cdn.example.com/hero.jpg"
        )


@pytest.mark.asyncio
async def test_a_redirect_to_a_private_address_is_never_followed(public_hosts):
    asked: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        asked.append(str(request.url))
        return httpx.Response(
            302, headers={"location": "https://169.254.169.254/computeMetadata/v1/"}
        )

    async with _client(handler) as client:
        assert await images.article_image(STORY, client=client) is None
    assert asked == [STORY]


@pytest.mark.asyncio
async def test_non_pages_errors_and_endless_redirects_give_no_picture(public_hosts):
    def not_html(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "application/pdf"}, content=b"%PDF")

    def loop(request: httpx.Request) -> httpx.Response:
        return httpx.Response(301, headers={"location": STORY})

    def missing(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404)

    for handler in (not_html, loop, missing):
        async with _client(handler) as client:
            assert await images.article_image(STORY, client=client) is None
    async with _client(missing) as client:
        assert await images.article_image("http://news.example.com/a", client=client) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "host",
    ["127.0.0.1", "10.0.0.8", "169.254.169.254", "[::1]", "localhost", "metadata.google.internal"],
)
async def test_private_hosts_are_not_public(host):
    assert await images._public_host(host) is False


@pytest.mark.asyncio
async def test_only_news_cards_get_pictures_and_the_app_reads_them(monkeypatch):
    asked: list[list[str]] = []

    async def fake_story_images(urls):
        asked.append(list(urls))
        return ["https://cdn.example.com/hero.jpg", None]

    async def check() -> None:
        return None

    monkeypatch.setattr(images, "story_images", fake_story_images)
    cards = [
        feed.ForYouCard(id="n1", kind="news", title="One", url=STORY, source="example.com"),
        feed.ForYouCard(id="i1", kind="idea", title="An idea"),
        feed.ForYouCard(id="n2", kind="news", title="Two", url=STORY + "-2", source="example.com"),
    ]
    out = await feed._add_story_images(cards, check)
    assert asked == [[STORY, STORY + "-2"]]
    assert [card.id for card in out] == ["n1", "i1", "n2"]
    assert [card.image for card in out] == ["https://cdn.example.com/hero.jpg", None, None]

    view = feed.public_view(
        {"status": "ready", "cards": [card.model_dump() for card in out]}, running=False
    )
    assert view["cards"][0]["image"] == "https://cdn.example.com/hero.jpg"
    # Cards stored before pictures existed still read.
    old = {"id": "o1", "kind": "news", "title": "Old", "url": STORY, "source": "example.com"}
    assert feed.public_view({"cards": [old]}, running=False)["cards"][0]["image"] is None
