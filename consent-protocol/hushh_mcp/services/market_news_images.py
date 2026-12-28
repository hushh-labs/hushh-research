"""Attach article photos from fixed-host public metadata, without scraping articles."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from typing import Any
from urllib.parse import parse_qs, unquote_plus, urlsplit, urlunsplit

import httpx
from defusedxml import ElementTree as DefusedET

from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.services.market_insights_cache import market_insights_cache
from hushh_mcp.services.market_refresh_policy import provider_news_cache_ttl_seconds

logger = logging.getLogger(__name__)
YAHOO_PUBLISHER_LOGO = "https://s.yimg.com/rz/stage/p/yahoo_finance_en-US_h_p_finance_2.png"
_UUID = re.compile(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", re.I)


def article_image_url(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value.strip())
        if url.scheme != "https" or not url.hostname or url.username or url.password:
            return None
        if url.hostname == "s.yimg.com" and url.path == urlsplit(YAHOO_PUBLISHER_LOGO).path:
            return None
        return value.strip()
    except ValueError:
        return None


_PUBLISHER_NAME_DOMAINS: dict[str, str] = {
    "reuters": "reuters.com",
    "bloomberg": "bloomberg.com",
    "cnbc": "cnbc.com",
    "yahoo finance": "finance.yahoo.com",
    "marketwatch": "marketwatch.com",
    "wall street journal": "wsj.com",
    "the wall street journal": "wsj.com",
    "wsj": "wsj.com",
    "barron's": "barrons.com",
    "barrons": "barrons.com",
    "financial times": "ft.com",
    "seeking alpha": "seekingalpha.com",
    "the motley fool": "fool.com",
    "motley fool": "fool.com",
    "investopedia": "investopedia.com",
    "benzinga": "benzinga.com",
    "forbes": "forbes.com",
    "business insider": "businessinsider.com",
    "investor's business daily": "investors.com",
    "the economic times": "economictimes.indiatimes.com",
    "economic times": "economictimes.indiatimes.com",
    "livemint": "livemint.com",
    "mint": "livemint.com",
    "moneycontrol": "moneycontrol.com",
    "business standard": "business-standard.com",
    "financial express": "financialexpress.com",
    "the financial express": "financialexpress.com",
    "ndtv profit": "ndtvprofit.com",
    "cnbc tv18": "cnbctv18.com",
    "cnbctv18": "cnbctv18.com",
    "the hindu businessline": "thehindubusinessline.com",
    "business today": "businesstoday.in",
    "et now": "etnownews.com",
}


def publisher_logo_url(value: Any, source_name: str | None = None) -> str | None:
    """Resolve a publisher's public domain through the existing favicon service."""
    host = ""
    if isinstance(value, str) and value.strip():
        try:
            url = urlsplit(value.strip())
            if url.scheme in {"http", "https"} and not url.username and not url.password:
                host = (url.hostname or "").lower()
        except ValueError:
            host = ""
    if host in {"", "news.google.com", "finnhub.io", "www.finnhub.io", "financialmodelingprep.com"}:
        name_key = str(source_name or "").strip().lower()
        host = _PUBLISHER_NAME_DOMAINS.get(name_key, "")
        if not host and name_key:
            for known, domain in _PUBLISHER_NAME_DOMAINS.items():
                if known in name_key:
                    host = domain
                    break
    if not host or not re.fullmatch(r"[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}", host):
        return None
    return f"https://www.google.com/s2/favicons?domain={host}&sz=128"


def _has_provider_image(row: dict[str, Any]) -> bool:
    return any(
        article_image_url(row.get(field))
        for field in ("image_url", "image", "urlToImage", "image_thumbnail_url")
    )


def _canonical_url(value: Any) -> str | None:
    try:
        url = urlsplit(str(value or ""))
        if url.scheme not in {"https", "http"} or not url.hostname or url.username or url.password:
            return None
        query = "&".join(
            part
            for part in url.query.split("&")
            if part
            and not unquote_plus(part.split("=", 1)[0]).lower().startswith("utm_")
            and unquote_plus(part.split("=", 1)[0]).lower() not in {".tsrc", "gclid", "fbclid"}
        )
        return urlunsplit((url.scheme, url.netloc.lower(), url.path, query, ""))
    except ValueError:
        return None


def _finnhub_article_id(value: Any) -> str | None:
    try:
        url = urlsplit(str(value or ""))
        if url.hostname != "finnhub.io" or url.path != "/api/news":
            return None
        article_id = (parse_qs(url.query).get("id") or [""])[0]
        return article_id if re.fullmatch(r"[a-f0-9]{64}", article_id) else None
    except ValueError:
        return None


def _thumbnail(row: dict[str, Any]) -> tuple[str, str] | None:
    thumbnail = row.get("thumbnail")
    if not isinstance(thumbnail, dict):
        return None
    resolutions = thumbnail.get("resolutions")
    candidates = []
    for resolution in resolutions if isinstance(resolutions, list) else []:
        if not isinstance(resolution, dict):
            continue
        image = article_image_url(resolution.get("url"))
        width = resolution.get("width")
        if image and isinstance(width, (int, float)) and width > 0:
            candidates.append((width, image))
    if not candidates:
        original = article_image_url(thumbnail.get("originalUrl"))
        return (original, original) if original else None
    candidates.sort()
    return candidates[-1][1], candidates[0][1]


def attach_article_images(
    articles: list[dict[str, Any]], metadata: list[dict[str, Any]], rss: str
) -> list[dict[str, Any]]:
    """Join exact article URLs/UUIDs and Finnhub's publisher-URL digest; never titles."""
    by_url: dict[str, tuple[str, str]] = {}
    by_uuid: dict[str, tuple[str, str]] = {}
    by_digest: dict[str, tuple[str, str]] = {}
    for row in metadata:
        if not isinstance(row, dict):
            continue
        image = _thumbnail(row)
        if not image:
            continue
        url = _canonical_url(row.get("link"))
        if url:
            by_url[url] = image
            by_digest[hashlib.sha256(url.encode()).hexdigest()] = image
            by_digest[hashlib.sha256(str(row["link"]).encode()).hexdigest()] = image
        uuid = str(row.get("uuid") or "")
        if _UUID.fullmatch(uuid):
            by_uuid[uuid] = image
    try:
        items = DefusedET.fromstring(rss).findall(".//item") if rss.strip() else []
    except (DefusedET.ParseError, ValueError):
        items = []
    for item in items:
        image = by_uuid.get((item.findtext("guid") or "").strip())
        url = _canonical_url(item.findtext("link"))
        if image and url:
            by_url[url] = image
            by_digest[hashlib.sha256(url.encode()).hexdigest()] = image
            by_digest[hashlib.sha256(str(item.findtext("link")).encode()).hexdigest()] = image
    result = []
    for row in articles:
        if _has_provider_image(row):
            result.append(row)
            continue
        image = by_url.get(_canonical_url(row.get("url")) or "")
        image = image or by_digest.get(_finnhub_article_id(row.get("url")) or "")
        image = image or by_uuid.get(str(row.get("uuid") or ""))
        result.append(
            {
                **row,
                "image_url": image[0] if image else None,
                "image_thumbnail_url": image[1] if image else None,
            }
        )
    return result


async def _fetch_symbol_news_image_metadata(ticker: str) -> tuple[list[dict[str, Any]], str]:
    """Fetch Yahoo search + RSS image join metadata once per symbol window via pooled HTTP."""
    symbol = str(ticker or "").strip().upper()
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="yahoo_news_images",
        timeout=4.0,
        follow_redirects=False,
        headers=headers,
        client_cls=httpx.AsyncClient,
    ) as client:
        search, rss = await asyncio.gather(
            client.get(
                "https://query1.finance.yahoo.com/v1/finance/search",
                params={"q": symbol, "quotesCount": 0, "newsCount": 20},
            ),
            client.get(
                "https://feeds.finance.yahoo.com/rss/2.0/headline",
                params={"s": symbol, "region": "US", "lang": "en-US"},
            ),
            return_exceptions=True,
        )
        if isinstance(search, BaseException):
            raise RuntimeError("yahoo_news_image_search_failed") from search
        search.raise_for_status()
        rows = search.json().get("news") or []
        rss_text = rss.text if isinstance(rss, httpx.Response) and rss.status_code == 200 else ""
        return list(rows[:20]), rss_text


async def enrich_market_news_images(
    ticker: str, articles: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    missing = [row for row in articles if not _has_provider_image(row)]
    # Other provider feeds retain their own images. Only resolve the Yahoo/Finnhub
    # identity bridge for which structured metadata supplies an exact join.
    if not any(
        _finnhub_article_id(row.get("url")) or "finance.yahoo.com/" in str(row.get("url") or "")
        for row in missing
    ):
        return articles
    symbol = str(ticker or "").strip().upper()
    if not symbol:
        return articles
    fresh_ttl = provider_news_cache_ttl_seconds()
    try:
        cached = await market_insights_cache.get_or_refresh(
            f"news_img_meta:v1:{symbol}",
            fresh_ttl_seconds=fresh_ttl,
            stale_ttl_seconds=max(fresh_ttl * 4, 7_200),
            fetcher=lambda: _fetch_symbol_news_image_metadata(symbol),
            serve_stale_while_revalidate=True,
        )
        meta_val = cached.value
        if isinstance(meta_val, tuple) and len(meta_val) == 2:
            rows, rss_text = meta_val
            return attach_article_images(articles, rows, rss_text)
        return articles
    except Exception:
        logger.debug("Market article image metadata unavailable for %s", symbol)
        return articles
