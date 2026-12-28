"""India market view: index quotes, NIFTY sector returns and India market news.

Kept apart from the US market machinery on purpose. The US cache and provider layers
pause every price refresh while the US session is closed, and NSE hours (03:45-10:00 UTC)
never overlap the US regular session, so routing India reads through them would serve
yesterday's close during Indian trading hours. Everything here is keyless Yahoo chart and
Google News RSS, bounded, and the caller owns caching.
"""

import asyncio
import math
import re
import urllib.parse
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta, timezone, tzinfo
from email.utils import parsedate_to_datetime
from typing import Any
from zoneinfo import ZoneInfo

import httpx
from defusedxml import ElementTree as DefusedET

from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.market_data.movers import assemble_movers, observation_time
from hushh_mcp.services.market_news_images import publisher_logo_url

INDIA_INDICES: tuple[tuple[str, str], ...] = (
    ("NIFTY 50", "^NSEI"),
    ("SENSEX", "^BSESN"),
    ("NIFTY Bank", "^NSEBANK"),
    ("NIFTY IT", "^CNXIT"),
)

# NIFTY sector indices that Yahoo serves a full daily history for. NIFTY Media and
# NIFTY Financial Services return a single point, so they are left out rather than
# shown as flat.
INDIA_SECTORS: dict[str, str] = {
    "IT": "^CNXIT",
    "Bank": "^NSEBANK",
    "Auto": "^CNXAUTO",
    "Pharma": "^CNXPHARMA",
    "FMCG": "^CNXFMCG",
    "Metal": "^CNXMETAL",
    "Energy": "^CNXENERGY",
    "Realty": "^CNXREALTY",
    "Infra": "^CNXINFRA",
    "PSU Bank": "^CNXPSUBANK",
}

# Large NSE companies the movers are computed from. Yahoo's gainers/losers lists only cover
# US stocks, and there is no quota-safe NSE/BSE source, so the movers are the best and worst of
# these names. The list approximates the NIFTY 50 and is not an index membership claim; a name
# that has been renamed or delisted simply returns no data and is skipped.
NSE_LARGE_CAPS: tuple[str, ...] = (
    "RELIANCE", "TCS", "HDFCBANK", "ICICIBANK", "INFY", "BHARTIARTL", "ITC", "SBIN", "LT",
    "HINDUNILVR", "AXISBANK", "KOTAKBANK", "BAJFINANCE", "MARUTI", "SUNPHARMA", "M&M", "NTPC",
    "ONGC", "TITAN", "ULTRACEMCO", "ASIANPAINT", "WIPRO", "HCLTECH", "POWERGRID", "TATASTEEL",
    "COALINDIA", "ADANIENT", "ADANIPORTS", "JSWSTEEL", "BAJAJFINSV", "NESTLEIND", "TECHM",
    "GRASIM", "HINDALCO", "CIPLA", "DRREDDY", "EICHERMOT", "APOLLOHOSP", "TATACONSUM",
    "SBILIFE", "HDFCLIFE", "INDUSINDBK", "BPCL", "BRITANNIA", "SHRIRAMFIN", "TRENT", "BEL",
    "ETERNAL", "JIOFIN", "INDIGO",
)  # fmt: skip
INDIA_MOVERS_MIN_COVERAGE = len(NSE_LARGE_CAPS) * 4 // 5
INDIA_MOVERS_MAX_QUOTE_SPREAD = timedelta(minutes=20)
INDIA_MOVERS_CONCURRENCY = 16
INDIA_MOVERS_DEADLINE_SECONDS = 9.0
INDIA_NEWS_QUERY = "NIFTY OR SENSEX OR NSE OR BSE"
INDIA_NEWS_LIMIT = 20


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


async def fetch_india_indices() -> dict[str, dict[str, Any]]:
    """Current index observations with the matching regular-session chart."""
    from hushh_mcp.operons.finance.fetchers import _fetch_yahoo_quotes

    rows = await _fetch_yahoo_quotes([symbol for _, symbol in INDIA_INDICES], range_period="1d")
    return {row["ticker"]: row for row in rows if row.get("ticker")}


async def fetch_india_sector_quotes() -> dict[str, dict[str, Any]]:
    """Daily history for the sector returns, independent of current index levels."""
    from hushh_mcp.operons.finance.fetchers import _fetch_yahoo_quotes

    rows = await _fetch_yahoo_quotes(list(INDIA_SECTORS.values()), range_period="1mo")
    return {row["ticker"]: row for row in rows if row.get("ticker")}


def build_india_overview(
    quotes: dict[str, dict[str, Any]], status_payload: dict[str, Any]
) -> list[dict[str, Any]]:
    """Same row shape the US strip uses, so the client renders it unchanged."""
    out: list[dict[str, Any]] = []
    for label, symbol in INDIA_INDICES:
        quote = quotes.get(symbol) or {}
        out.append(
            {
                "id": symbol.lower(),
                "label": label,
                "symbol": symbol,
                "value": _finite(quote.get("price")),
                "delta_pct": _finite(quote.get("change_percent")),
                "as_of": quote.get("quoted_at"),
                "retrieved_at": quote.get("fetched_at"),
                "is_delayed": bool(quote.get("is_delayed")),
                "quote_delay_minutes": quote.get("quote_delay_minutes"),
                "market_state": quote.get("market_state"),
                "source": str(quote.get("source") or "Unavailable"),
                "degraded": not quote or bool(quote.get("is_stale")),
                "sparkline": quote.get("sparkline") or None,
                "sparkline_points": quote.get("sparkline_points") or None,
            }
        )
    out.append(
        {
            "id": "market_status",
            "label": status_payload["label"],
            "value": status_payload["value"],
            "delta_pct": status_payload["delta_pct"],
            "as_of": status_payload["as_of"],
            "source": status_payload["source"],
            "degraded": bool(status_payload.get("degraded")),
        }
    )
    return out


def build_india_sectors(
    quotes: dict[str, dict[str, Any]],
    index_quotes: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Sector rows in the US sector-rotation shape: last session and five-session returns."""

    ist_tz = ZoneInfo("Asia/Kolkata")

    def day(point: dict[str, float]) -> str:
        return datetime.fromtimestamp(point["t"], tz=ist_tz).date().isoformat()

    rows: list[dict[str, Any]] = []
    for sector, symbol in INDIA_SECTORS.items():
        points = (quotes.get(symbol) or {}).get("sparkline_points") or []
        if len(points) < 2:
            continue
        last = points[-1]
        change_pct = (last["p"] / points[-2]["p"] - 1) * 100
        period_end = day(last)
        as_of = datetime.fromtimestamp(last["t"], tz=UTC).isoformat()
        # Reconcile overlapping headline indices (^NSEBANK, ^CNXIT) with the primary index
        # quotes so Sector Rotation never contradicts the NIFTY Bank / NIFTY IT cards above.
        matching_index = (index_quotes or {}).get(symbol) or {}
        index_change = _finite(matching_index.get("change_percent"))
        index_quoted_at = matching_index.get("quoted_at")
        if index_change is not None:
            change_pct = index_change
            if isinstance(index_quoted_at, str) and index_quoted_at.strip():
                as_of = index_quoted_at.strip()
                try:
                    parsed_idx = datetime.fromisoformat(as_of.replace("Z", "+00:00"))
                    period_end = parsed_idx.astimezone(ist_tz).date().isoformat()
                except ValueError:
                    pass
        rows.append(
            {
                "sector": sector,
                "symbol": symbol,
                "change_pct": change_pct,
                "change_1w_pct": (last["p"] / points[-6]["p"] - 1) * 100
                if len(points) >= 6
                else None,
                "period_start_1d": day(points[-2]),
                "period_start_1w": day(points[-6]) if len(points) >= 6 else None,
                "period_end": period_end,
                "basis": "NIFTY sector index return",
                "as_of": as_of,
                "source_tags": ["Yahoo Finance", symbol],
                "degraded": False,
            }
        )
    if not rows:
        return [], "unavailable"
    return rows, "ok" if len(rows) == len(INDIA_SECTORS) else "partial"


def parse_india_news(xml_text: str, *, max_age_days: int | None = None) -> list[dict[str, Any]]:
    """Newest first, one row per headline, publisher suffix removed from the title."""
    try:
        root = DefusedET.fromstring(xml_text)
    except DefusedET.ParseError:
        return []
    rows: list[tuple[datetime, dict[str, Any]]] = []
    seen: set[str] = set()
    cutoff = datetime.now(UTC) - timedelta(days=max_age_days) if max_age_days is not None else None
    for item in root.findall(".//item"):
        raw_title = (item.findtext("title") or "").strip()
        url = (item.findtext("link") or "").strip()
        source_node = item.find("source")
        source_name = ((source_node.text if source_node is not None else "") or "").strip()
        title = raw_title
        # Google appends " - Publisher" to every title; the row already shows the publisher.
        if source_name and raw_title.endswith(f" - {source_name}"):
            title = raw_title[: -len(source_name) - 3].strip()
        key = re.sub(r"[^a-z0-9]+", " ", title.lower()).strip()
        if not title or not url or key in seen:
            continue
        seen.add(key)
        try:
            published = parsedate_to_datetime((item.findtext("pubDate") or "").strip())
            published = published if published.tzinfo else published.replace(tzinfo=UTC)
        except (TypeError, ValueError):
            continue
        published_utc = published.astimezone(UTC)
        if published_utc.year < 2000:
            continue
        if cutoff is not None and published_utc < cutoff:
            continue
        rows.append(
            (
                published,
                {
                    # MARKET marks a story that is not about one company, so the client shows no
                    # ticker chip or company logo for it.
                    "symbol": "MARKET",
                    "title": title,
                    "url": url,
                    "published_at": published.astimezone(UTC).isoformat(),
                    "source_name": source_name or "Google News",
                    "source_logo_url": publisher_logo_url(
                        source_node.get("url") if source_node is not None else None,
                        source_name=source_name,
                    ),
                    "provider": "google_news_rss",
                    "image_url": None,
                    "image_thumbnail_url": None,
                    "sentiment_hint": None,
                    "degraded": False,
                },
            )
        )
    rows.sort(key=lambda row: row[0], reverse=True)
    return [row for _, row in rows[:INDIA_NEWS_LIMIT]]


async def fetch_india_news(
    days_back: int = 7, *, symbol: str | None = None
) -> list[dict[str, Any]]:
    """India edition of Google News for the NIFTY / SENSEX conversation."""
    from hushh_mcp.operons.finance.fetchers import record_provider_request

    if symbol is not None and symbol not in NSE_LARGE_CAPS:
        raise ValueError("unsupported_nse_symbol")
    search = f'"{symbol}" NSE stock' if symbol else INDIA_NEWS_QUERY
    query = urllib.parse.quote_plus(f"{search} when:{max(1, days_back)}d")
    url = f"https://news.google.com/rss/search?q={query}&hl=en-IN&gl=IN&ceid=IN:en"
    timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="india_news",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        response = await client.get(url)
        response.raise_for_status()
    rows = parse_india_news(response.text or "", max_age_days=max(14, days_back))
    return [{**row, "symbol": symbol} for row in rows] if symbol else rows


def parse_nse_chart(chart: dict[str, Any], name: str) -> dict[str, Any] | None:
    """One NSE stock: price now, and the change against the previous session's close."""
    meta = chart.get("meta") or {}
    closes = (((chart.get("indicators") or {}).get("quote") or [{}])[0]).get("close") or []
    zone: tzinfo
    try:
        zone = ZoneInfo(meta.get("exchangeTimezoneName") or "Asia/Kolkata")
    except Exception:
        try:
            zone = ZoneInfo("Asia/Kolkata")
        except Exception:
            zone = timezone(timedelta(hours=5, minutes=30))
    sessions: dict[Any, float] = {}
    for stamp, close in zip(chart.get("timestamp") or [], closes, strict=False):
        if _finite(stamp) is None or _finite(close) is None or close <= 0:
            continue
        # Yahoo can add a second, live bar for the same session; one bar per session, last wins.
        sessions[datetime.fromtimestamp(stamp, tz=zone).date()] = float(close)
    price = _finite(meta.get("regularMarketPrice"))
    stamp = _finite(meta.get("regularMarketTime"))
    if price is None or price <= 0 or stamp is None:
        return None

    observed = datetime.fromtimestamp(stamp, tz=UTC)
    quote_day = observed.astimezone(zone).date()
    prior_days = [day for day in sessions if day < quote_day]
    if not prior_days:
        return None
    # The current session's daily bar can be absent at the open or already present.
    # Use the latest close strictly before the provider quote's trading date.
    previous_close = sessions[max(prior_days)]
    change_pct = (price / previous_close - 1) * 100
    adjusted_previous = False
    # NSE large-cap daily moves above +/-35% indicate unadjusted split/bonus bar corruption.
    if abs(change_pct) > 35.0:
        # chartPreviousClose may be the close before the full chart range,
        # which is not necessarily the prior trading session.
        meta_prev = _finite(meta.get("previousClose"))
        if meta_prev and meta_prev > 0:
            meta_change = (price / meta_prev - 1) * 100
            if abs(meta_change) <= 35.0:
                change_pct = meta_change
                previous_close = meta_prev
                adjusted_previous = True
            else:
                return None
        else:
            return None
    ordered_closes = [sessions[day] for day in sorted(sessions)]
    if adjusted_previous:
        sparkline = [previous_close, price]
    elif len(ordered_closes) < 2 or ordered_closes[-1] != price:
        sparkline = [*ordered_closes[-9:], price]
    else:
        sparkline = ordered_closes[-10:]
    return {
        "symbol": name,
        "company_name": str(meta.get("longName") or meta.get("shortName") or name).strip(),
        "price": price,
        "change": round(price - previous_close, 4),
        "change_pct": change_pct,
        "volume": _finite(meta.get("regularMarketVolume")),
        "sparkline": sparkline if len(sparkline) >= 2 else None,
        "as_of": observed.isoformat(),
        "source_tags": ["Yahoo Finance", "NSE"],
        "degraded": False,
    }


def build_india_movers(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Rank observations from the latest NSE session and retain their own timestamps."""
    zone = ZoneInfo("Asia/Kolkata")
    timed = [
        (stamp, row) for row in rows if (stamp := observation_time(row.get("as_of"))) is not None
    ]
    latest = max((stamp for stamp, _ in timed), default=None)
    session = latest.astimezone(zone).date() if latest else None
    current = [
        row
        for stamp, row in timed
        if latest is not None
        and stamp.astimezone(zone).date() == session
        and latest - stamp <= INDIA_MOVERS_MAX_QUOTE_SPREAD
    ]
    payload, _ = assemble_movers(
        {"gainers": current, "losers": current, "active": current},
        {},
        datetime.now(UTC).isoformat(),
    )
    coverage = len({row["symbol"] for row in current})
    return {
        **payload,
        "universe": "nse_large_caps",
        "universe_size": coverage,
        "degraded": bool(payload["degraded"]) or coverage < INDIA_MOVERS_MIN_COVERAGE,
    }


async def fetch_india_movers() -> dict[str, Any]:
    """Daily history for each large NSE name, bounded in time and in concurrency.

    Uses its own client, limit and throttle flag instead of the shared US quote path, so an
    India refresh can neither be paused by the US session gate nor trip the US quote cooldown.
    """
    from hushh_mcp.operons.finance.fetchers import record_provider_request

    timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    semaphore = asyncio.Semaphore(INDIA_MOVERS_CONCURRENCY)
    throttled = asyncio.Event()
    async with market_http_client(
        profile="india_movers",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:

        async def one(name: str) -> dict[str, Any] | None:
            async with semaphore:
                if throttled.is_set():
                    return None
                response = await client.get(
                    f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(name + '.NS')}",
                    params={"range": "5d", "interval": "1d"},
                )
            if response.status_code == 429 or response.status_code >= 500:
                throttled.set()
                return None
            if response.status_code >= 400:
                return None
            results = (response.json().get("chart") or {}).get("result") or []
            return parse_nse_chart(results[0], name) if results else None

        tasks = [asyncio.create_task(one(name)) for name in NSE_LARGE_CAPS]
        done, pending = await asyncio.wait(tasks, timeout=INDIA_MOVERS_DEADLINE_SECONDS)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    rows: list[dict[str, Any]] = []
    for task in done:
        if task.cancelled() or task.exception() is not None:
            continue
        row = task.result()
        if row:
            rows.append(row)
    if rows:
        snapshot = build_india_movers(rows)
        if throttled.is_set() or pending:
            snapshot["degraded"] = True
        return snapshot
    # Nothing came back, usually the provider rate limit. The caller keeps showing the last
    # good list from the shared cache, so this only has to say why.
    reason = "rate_limited" if throttled.is_set() else "unavailable"
    raise RuntimeError(f"india_movers_{reason}")


def _provider_state(outcome: object) -> str:
    return "failed" if isinstance(outcome, BaseException) else "ok"


async def load_india_home(
    days_back: int,
    fetch_status: Callable[[], Awaitable[dict[str, Any]]],
    fallback_status: Callable[[], dict[str, Any]],
    fetch_movers: Callable[[], Awaitable[dict[str, Any]]] | None = None,
    fetch_news: Callable[[], Awaitable[list[dict[str, Any]]]] | None = None,
    fetch_indices: Callable[[], Awaitable[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Fetch the three India modules together and report each one's provider state.

    Raises only when there is nothing at all to show, so a total outage is never cached
    as a healthy payload; a partial outage returns what loaded and says what did not.
    """
    quotes_out, sector_out, news_out, status_out, movers_out = await asyncio.gather(
        (fetch_indices or fetch_india_indices)(),
        fetch_india_sector_quotes(),
        (fetch_news or (lambda: fetch_india_news(days_back)))(),
        fetch_status(),
        (fetch_movers or fetch_india_movers)(),
        return_exceptions=True,
    )
    if isinstance(quotes_out, BaseException) and all(
        isinstance(outcome, BaseException) for outcome in (news_out, movers_out, sector_out)
    ):
        raise quotes_out
    quotes = {} if isinstance(quotes_out, BaseException) else quotes_out
    news = [] if isinstance(news_out, BaseException) else news_out
    status_payload = fallback_status() if isinstance(status_out, BaseException) else status_out
    movers = None if isinstance(movers_out, BaseException) else movers_out
    sector_quotes = {} if isinstance(sector_out, BaseException) else sector_out
    sectors, sector_state = build_india_sectors(sector_quotes, index_quotes=quotes)
    provider_status = {
        "india_quotes": _provider_state(quotes_out) if quotes else "failed",
        "india_sectors": sector_state if sector_state != "unavailable" else "failed",
        "india_news": _provider_state(news_out) if news else "partial",
        "market_status": "partial" if status_payload.get("degraded") else "ok",
        "india_movers": "failed"
        if movers is None
        else ("partial" if movers.get("degraded") else "ok"),
    }
    return {
        "overview": build_india_overview(quotes, status_payload),
        "sectors": sectors,
        "news": news,
        "movers": movers,
        "provider_status": provider_status,
    }


def assemble_india_payload(base: dict[str, Any], loaded: dict[str, Any]) -> dict[str, Any]:
    """Overlay the India modules on the shared v2 home skeleton.

    Movers come from the NSE large-cap set. When that list is missing the base skeleton's
    empty, degraded movers stay, and the client shows placeholders rather than a US list.
    """
    provider_status = loaded["provider_status"]
    # Index quotes and the status row drive the whole strip, so only they mark the payload
    # stale. A thin news or sector fetch is reported in provider_status without greying
    # out healthy index levels.
    stale = provider_status["india_quotes"] != "ok" or provider_status["market_status"] != "ok"
    payload = dict(base)
    payload.pop("stale_reason", None)
    payload.update(
        {
            "market": "IN",
            "stale": stale,
            "provider_status": provider_status,
            "market_overview": loaded["overview"],
            "sector_rotation": loaded["sectors"],
            "news_tape": loaded["news"],
        }
    )
    if loaded.get("movers"):
        payload["movers"] = loaded["movers"]
    payload["meta"] = {
        **base.get("meta", {}),
        "market": "IN",
        "stale": stale,
        "provider_status": provider_status,
    }
    payload["meta"].pop("stale_reason", None)
    return payload
