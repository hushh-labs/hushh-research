"""The picture a news story's own page names for itself (og:image), for its For you card.

The owner's Private Sandbox looks it up while it makes the cards, so no Hussh
server learns which stories a feed shows. Only the public article is fetched:
https only, every hop's host must resolve to public addresses, no cookies or
credentials, a few redirects, and at most the page's first 256 KB. A story
without a picture, or one that is slow, simply has none.
"""

from __future__ import annotations

import asyncio
import html
import ipaddress
import logging
import re
import socket
from collections.abc import Sequence
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

logger = logging.getLogger(__name__)

_MAX_REDIRECTS = 4
_MAX_HTML_BYTES = 256 * 1024
_PER_STORY_SECONDS = 4.0
_ALL_STORIES_SECONDS = 8.0
_MAX_URL_CHARS = 2_048
_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; HusshOne/1.0; +https://hussh.ai)",
    "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
}
_META = re.compile(r"<meta\b[^>]*>", re.IGNORECASE)
_ATTR = re.compile(r"""([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))""")
# Most specific first: the page's own choice for link previews.
_IMAGE_KEYS = (
    "og:image:secure_url",
    "og:image",
    "og:image:url",
    "twitter:image",
    "twitter:image:src",
)


def _https_url(value: str) -> bool:
    parts = urlsplit(value)
    return (
        parts.scheme == "https"
        and bool(parts.hostname)
        and not parts.username
        and not parts.password
        and len(value) <= _MAX_URL_CHARS
    )


def _literal_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return None


async def _public_host(host: str) -> bool:
    """True only when every address the host resolves to is a public one."""
    literal = _literal_ip(host)
    if literal is not None:
        return literal.is_global
    if host.lower() in {"localhost", "metadata", "metadata.google.internal"}:
        return False
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        return False
    addresses = {info[4][0] for info in infos}
    return bool(addresses) and all(ipaddress.ip_address(address).is_global for address in addresses)


def image_from_html(page: str, base_url: str) -> str | None:
    """The https picture a page names for link previews, made absolute; None when it names none."""
    found: dict[str, str] = {}
    for tag in _META.findall(page):
        attrs = {
            match.group(1).lower(): (match.group(2) or match.group(3) or match.group(4) or "")
            for match in _ATTR.finditer(tag)
        }
        key = (attrs.get("property") or attrs.get("name") or "").strip().lower()
        content = html.unescape(attrs.get("content") or "").strip()
        if key in _IMAGE_KEYS and content and key not in found:
            found[key] = content
    for key in _IMAGE_KEYS:
        if key not in found:
            continue
        candidate = urljoin(base_url, found[key])
        host = urlsplit(candidate).hostname or ""
        literal = _literal_ip(host)
        if (
            _https_url(candidate)
            and (literal is None or literal.is_global)
            and host.lower() != "localhost"
        ):
            return candidate
    return None


async def _read_head(response: httpx.Response) -> str:
    chunks: list[bytes] = []
    size = 0
    async for chunk in response.aiter_bytes():
        chunks.append(chunk)
        size += len(chunk)
        if size >= _MAX_HTML_BYTES or b"</head>" in chunk.lower():
            break
    return b"".join(chunks)[:_MAX_HTML_BYTES].decode(response.encoding or "utf-8", errors="replace")


async def article_image(url: str, *, client: httpx.AsyncClient) -> str | None:
    """Follow a story link to its page and return the picture it names, or None."""
    current = url
    for _ in range(_MAX_REDIRECTS + 1):
        host = urlsplit(current).hostname or ""
        if not _https_url(current) or not await _public_host(host):
            return None
        async with client.stream("GET", current, headers=_HEADERS) as response:
            if response.is_redirect:
                location = response.headers.get("location")
                if not location:
                    return None
                current = urljoin(current, location)
                continue
            if response.status_code != 200:
                return None
            if "html" not in response.headers.get("content-type", "").lower():
                return None
            return image_from_html(await _read_head(response), str(response.url))
    return None


async def _one(url: str, client: httpx.AsyncClient) -> str | None:
    try:
        return await asyncio.wait_for(article_image(url, client=client), _PER_STORY_SECONDS)
    except Exception:  # noqa: BLE001 - a missing picture never fails the cards
        logger.debug("feed.card_image.skipped")
        return None


async def story_images(urls: Sequence[str]) -> list[str | None]:
    """One picture (or None) per story link, all looked up at once within a few seconds."""
    if not urls:
        return []
    # No cookies, no redirects followed automatically (each hop is checked above),
    # and no Google metadata header, so the metadata server always refuses.
    async with httpx.AsyncClient(
        follow_redirects=False, timeout=_PER_STORY_SECONDS, cookies=None, trust_env=False
    ) as client:
        tasks = [asyncio.create_task(_one(url, client)) for url in urls]
        done, pending = await asyncio.wait(tasks, timeout=_ALL_STORIES_SECONDS)
        for task in pending:
            task.cancel()
        return [task.result() if task in done and not task.cancelled() else None for task in tasks]


def with_images(cards: Sequence[Any], images: Sequence[str | None]) -> list[Any]:
    """Cards with their pictures set; cards keep their order."""
    return [
        card.model_copy(update={"image": image}) if image else card
        for card, image in zip(cards, images, strict=True)
    ]
