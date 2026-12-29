"""
Public batch market quotes.

    GET /api/market/quotes?symbols=AAPL,MSFT,BRK-B

WHY THIS EXISTS. Market quotes are public provider data — `fetch_market_data` says exactly that,
the L1/L2 cache key carries no user, and `fetch_market_data_batch` takes `consent_token=None`. The
data layer was always common; only the doors onto it were user-scoped, so the Hushh Tech marquee
had no way in and grew its own Yahoo client instead. Two implementations of one cache is the thing
worth removing, so this is the shared door: one warm cache serving both Cloud Run services.

WHAT IT REUSES, rather than restating:

  - `_get_or_refresh_public_module` for the read order — L1 memory (MarketInsightsCache), then L2
    Postgres (`kai_market_cache_entries`), then live providers with write-through to both. L2 is
    what makes this genuinely shared: two services, and every instance of each, warm the same rows.
  - The `quotes:` key prefix, already registered in MARKET_PRICE_SENSITIVE_PREFIXES, so the fresh
    window is 120s while the US session is scheduled open and 1800s when it is closed. The cadence
    is not restated here; it is inherited.
  - `fetch_market_data_batch` for the provider ladder and its cooldowns.

No consent token, deliberately and narrowly: this returns prices for symbols the caller names and
nothing derived from anyone's holdings, picks or vault. It is the same public posture as
`/api/tickers/search`. Anything user-shaped stays on the authenticated routes where it belongs.
"""

import base64
import hashlib
import io
import logging
import math
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Annotated, Any

import httpx
from fastapi import APIRouter, HTTPException, Path, Query, Response

from api.routes.finance import market_insights as _market_insights
from api.routes.finance._market_presentation import quote_observation_fields
from api.routes.finance.market_insights import _get_or_refresh_public_module
from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.market_data.ports import MarketDataRequest
from hushh_mcp.operons.finance.fetchers import fetch_market_data_batch
from hushh_mcp.services.market_cache_store import get_market_cache_store_service
from hushh_mcp.services.market_provider_cache import (
    _extract_symbol_quote_from_payload,
    _quote_observation_ts,
    _resolve_closed_shared_quote_fallback,
)
from hushh_mcp.services.market_refresh_policy import (
    MarketPriceRefreshPaused,
    infer_symbol_exchange,
    price_cache_retention_seconds,
    provider_live_quote_ttl_seconds,
    provider_logo_ttl_seconds,
    provider_quote_cache_ttl_seconds,
    us_market_session_opened_at,
)
from hushh_mcp.types import UserID

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/market", tags=["Market (Public)"])

# A public endpoint that fans out per symbol is an amplifier if it is unbounded. The Hushh Tech
# marquee asks for 27.
MAX_SYMBOLS = 50

# Anything longer is not a ticker. Bounds the work before any of it reaches a provider.
MAX_SYMBOL_LENGTH = 16
_LOGO_SYMBOL_RE = re.compile(r"^[A-Z0-9][A-Z0-9.-]{0,15}$")
_MAX_LOGO_BYTES = 131_072
_ALLOWED_LOGO_CONTENT_TYPES = frozenset({"image/png", "image/webp", "image/jpeg", "image/svg+xml"})

# Audit identity for the shared path. There is no person behind a marquee render, and passing a
# real user id would imply one.
PUBLIC_AUDIENCE = UserID("public-market-quotes")

# Session-aware outer bounds handed to the module cache; driven by MarketProviderTierPolicy.
FRESH_TTL_SECONDS = 120
LIVE_FRESH_TTL_SECONDS = 15
STALE_TTL_SECONDS = 3_600


def finite_number(value: Any) -> float | None:
    return (
        float(value)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        else None
    )


def normalize_symbols(raw: str) -> list[str]:
    """Upper-case, de-duplicated, order-preserving, and bounded.

    Order is preserved so the caller's strip renders in the order it asked for, and the cache key
    below sorts separately — two callers asking for the same set in different orders should share
    one cache entry rather than warming two.
    """
    seen: dict[str, None] = {}
    for chunk in str(raw or "").split(","):
        symbol = chunk.strip().upper()
        if not symbol or len(symbol) > MAX_SYMBOL_LENGTH:
            continue
        # Letters, digits, and the separators real tickers use: BRK-B, 2222.SR, 601939.SS.
        if not all(char.isalnum() or char in {".", "-", "^", "="} for char in symbol):
            continue
        seen.setdefault(symbol, None)
    return list(seen)[:MAX_SYMBOLS]


def quotes_cache_key(symbols: list[str], *, live: bool = False) -> str:
    """A stable key for a symbol set, under the price-sensitive `quotes:` prefix.

    Hashed rather than joined: the raw list would make a key hundreds of characters long, and the
    cache key is a Postgres primary key.
    """
    digest = hashlib.sha256(",".join(sorted(symbols)).encode("utf-8")).hexdigest()[:32]
    tier = "live" if live else "batch"
    return f"quotes:public:{tier}:{digest}"


def symbol_quote_cache_key(symbol: str) -> str:
    return f"quotes:sym:v1:{symbol}"


def _is_symbol_entry_fresh(
    symbol: str,
    fetched_at: float,
    *,
    now_ts: float,
    fresh_ttl: int,
    us_opened_at: float | None,
) -> bool:
    if now_ts - fetched_at > fresh_ttl:
        return False
    if (
        infer_symbol_exchange(symbol) == "US"
        and us_opened_at is not None
        and fetched_at < us_opened_at
    ):
        return False
    return True


async def _load_delta_backed_quotes(
    requested: list[str],
    *,
    fresh_ttl: int,
) -> dict[str, Any]:
    """Reuse per-symbol shared L1/L2 quote rows so overlapping portfolios fetch only delta tickers."""
    now_ts = _market_insights.time()
    us_opened_at = us_market_session_opened_at(datetime.fromtimestamp(now_ts, tz=timezone.utc))
    l1_cache = _market_insights.market_insights_cache
    store = _market_insights.get_market_cache_store_service()
    merged: dict[str, Any] = {}
    missing: list[str] = []

    for sym in requested:
        sym_key = symbol_quote_cache_key(sym)
        l1 = l1_cache.peek(sym_key)
        if (
            l1 is not None
            and isinstance(l1.value, dict)
            and (finite_number(l1.value.get("price")) or 0) > 0
            and _is_symbol_entry_fresh(
                sym, l1.fetched_at, now_ts=now_ts, fresh_ttl=fresh_ttl, us_opened_at=us_opened_at
            )
        ):
            merged[sym] = dict(l1.value)
            continue
        l2_row = None
        try:
            l2_entry = await store.get_entry(sym_key)
            if (
                l2_entry is not None
                and isinstance(l2_entry.payload, dict)
                and (finite_number(l2_entry.payload.get("price")) or 0) > 0
                and _is_symbol_entry_fresh(
                    sym,
                    l2_entry.updated_at_ts,
                    now_ts=now_ts,
                    fresh_ttl=fresh_ttl,
                    us_opened_at=us_opened_at,
                )
            ):
                l2_row = dict(l2_entry.payload)
                l1_cache.seed_entry(sym_key, l2_row, l2_entry.updated_at_ts)
        except Exception:  # noqa: BLE001
            l2_row = None
        if l2_row is not None:
            merged[sym] = l2_row
        else:
            missing.append(sym)

    if missing:
        fetched = await fetch_market_data_batch(missing, PUBLIC_AUDIENCE, None)
        if isinstance(fetched, dict):
            write_ts = _market_insights.time()
            for sym, row in fetched.items():
                if isinstance(row, dict) and (finite_number(row.get("price")) or 0) > 0:
                    clean_sym = str(sym).strip().upper()
                    merged[clean_sym] = row
                    sym_key = symbol_quote_cache_key(clean_sym)
                    l1_cache.seed_entry(sym_key, row, write_ts)
                    sym_stale_ttl = price_cache_retention_seconds(STALE_TTL_SECONDS)
                    try:
                        await store.set_entry(
                            cache_key=sym_key,
                            payload=row,
                            fresh_ttl_seconds=fresh_ttl,
                            stale_ttl_seconds=sym_stale_ttl,
                            provider_status={"provider": str(row.get("source") or "public_quotes")},
                        )
                    except Exception:  # noqa: BLE001
                        pass

    if not any(
        (finite_number((row or {}).get("price")) or 0) > 0
        for row in merged.values()
        if isinstance(row, dict)
    ):
        raise RuntimeError("public_quotes_unavailable")
    return {"quotes": merged}


def _sanitize_public_quote_source(raw: Any) -> str:
    text = str(raw or "Unknown").strip()
    lowered = text.lower()
    if lowered.startswith("yahoo") or lowered == "yfinance":
        return "Market Data"
    return text or "Unknown"


async def _reconcile_freshest_symbol_quotes(
    requested: list[str],
    resolved: dict[str, Any],
    *,
    fresh_ttl: int,
    stale: bool,
) -> None:
    """Monotonically converge every returned symbol to the newest shared observation across L1/L2.

    Prevents a single-symbol batch blob (`quotes:public:batch:<META>` or `quotes:public:live:<SPY>`)
    from replaying an older cached price when a newer observation exists in `quotes:sym:v1:{SYM}`
    or shared `picks:us:*` last-close caches (N5 single-price parity across screens and Chat).
    """
    if not requested or not resolved:
        return
    l1_cache = _market_insights.market_insights_cache
    store = _market_insights.get_market_cache_store_service()
    now_ts = _market_insights.time()

    l1_picks = l1_cache.items_with_prefix(("picks:us:",))
    l2_picks_entries: list[Any] | None = None
    check_l2_picks = (stale or len(requested) <= 10) and hasattr(store, "find_latest_by_prefix")

    for sym in requested:
        current = resolved.get(sym)
        if not isinstance(current, dict) or (finite_number(current.get("price")) or 0) <= 0:
            continue
        best = dict(current)
        best_obs_ts = _quote_observation_ts(best)

        sym_key = symbol_quote_cache_key(sym)
        canonical_obs_ts = 0.0
        l1_sym = l1_cache.peek(sym_key)
        if (
            l1_sym is not None
            and isinstance(l1_sym.value, dict)
            and (finite_number(l1_sym.value.get("price")) or 0) > 0
        ):
            l1_obs_ts = _quote_observation_ts(l1_sym.value)
            canonical_obs_ts = max(canonical_obs_ts, l1_obs_ts)
            if l1_obs_ts > best_obs_ts + 0.5:
                best = dict(l1_sym.value)
                best_obs_ts = l1_obs_ts
        elif hasattr(store, "get_entry"):
            try:
                l2_sym = await store.get_entry(sym_key)
                if (
                    l2_sym is not None
                    and isinstance(l2_sym.payload, dict)
                    and (finite_number(l2_sym.payload.get("price")) or 0) > 0
                ):
                    l2_obs_ts = _quote_observation_ts(l2_sym.payload)
                    canonical_obs_ts = max(canonical_obs_ts, l2_obs_ts)
                    if l2_obs_ts > best_obs_ts + 0.5:
                        best = dict(l2_sym.payload)
                        best_obs_ts = l2_obs_ts
            except Exception:  # noqa: BLE001
                pass

        for _, pick_entry in l1_picks:
            candidate = _extract_symbol_quote_from_payload(pick_entry.value, sym)
            if candidate:
                cand_obs_ts = _quote_observation_ts(candidate)
                if cand_obs_ts > best_obs_ts + 0.5:
                    best = dict(candidate)
                    best_obs_ts = cand_obs_ts

        if check_l2_picks and infer_symbol_exchange(sym) == "US":
            if l2_picks_entries is None:
                try:
                    l2_picks_entries = await store.find_latest_by_prefix("picks:us:", limit=6)
                except Exception:  # noqa: BLE001
                    l2_picks_entries = []
            for pick_entry in l2_picks_entries:
                candidate = _extract_symbol_quote_from_payload(pick_entry.payload, sym)
                if candidate:
                    cand_obs_ts = _quote_observation_ts(candidate)
                    if cand_obs_ts > best_obs_ts + 0.5:
                        best = dict(candidate)
                        best_obs_ts = cand_obs_ts

        resolved[sym] = best
        if best_obs_ts > canonical_obs_ts + 0.5:
            l1_cache.seed_entry(sym_key, best, now_ts)
            if hasattr(store, "set_entry"):
                try:
                    await store.set_entry(
                        cache_key=sym_key,
                        payload=best,
                        fresh_ttl_seconds=fresh_ttl,
                        stale_ttl_seconds=price_cache_retention_seconds(STALE_TTL_SECONDS),
                        provider_status={"provider": str(best.get("source") or "public_quotes")},
                    )
                except Exception:  # noqa: BLE001
                    pass


@router.get("/quotes")
async def public_market_quotes(
    symbols: str = Query(
        ..., min_length=1, max_length=1_024, description="Comma-separated tickers"
    ),
    live: Annotated[
        bool,
        Query(description="Tighten open-session freshness for active live views"),
    ] = False,
    refresh: Annotated[
        bool,
        Query(description="Force bypass of L1/L2 quote cache for explicit live refresh requests"),
    ] = False,
) -> dict[str, Any]:
    requested = normalize_symbols(symbols)
    if not requested:
        raise HTTPException(status_code=400, detail="No valid ticker symbols were provided.")
    is_live = live is True or refresh is True
    force_refresh = refresh is True
    fresh_ttl = (
        0
        if force_refresh
        else (
            provider_live_quote_ttl_seconds(requested)
            if is_live
            else provider_quote_cache_ttl_seconds(FRESH_TTL_SECONDS)
        )
    )

    us_requested = [s for s in requested if infer_symbol_exchange(s) == "US"]
    non_us_requested = [s for s in requested if infer_symbol_exchange(s) != "US"]

    resolved: dict[str, Any] = {}
    stale = False
    age_seconds = 0
    cache_tier = "memory"
    cache_hit = False

    if us_requested:

        async def load_us() -> dict[str, Any]:
            return await _load_delta_backed_quotes(us_requested, fresh_ttl=fresh_ttl)

        cache_key = quotes_cache_key(us_requested, live=is_live)
        try:
            if force_refresh:
                payload = await load_us()
                us_stale, us_age_seconds, us_cache_tier, us_cache_hit = False, 0, "live", False
            else:
                (
                    payload,
                    us_stale,
                    us_age_seconds,
                    us_cache_tier,
                    us_cache_hit,
                ) = await _get_or_refresh_public_module(
                    key=cache_key,
                    fresh_ttl_seconds=fresh_ttl,
                    stale_ttl_seconds=STALE_TTL_SECONDS,
                    fetcher=load_us,
                    warm_source="public_quotes_live" if is_live else "public_quotes",
                )
            us_quotes = payload.get("quotes") if isinstance(payload, dict) else {}
            if isinstance(us_quotes, dict):
                resolved.update(us_quotes)
            stale = bool(us_stale)
            age_seconds = int(us_age_seconds)
            cache_tier = us_cache_tier
            cache_hit = bool(us_cache_hit)
        except MarketPriceRefreshPaused:
            # When US markets are closed and this exact batch hash has never been cached,
            # replay last-close quotes already stored in shared picks/history caches
            # instead of failing with 503.
            replay_at = datetime.now(timezone.utc)
            fallback_quotes = await _resolve_closed_shared_quote_fallback(
                MarketDataRequest("quotes", tuple(us_requested)),
                key=cache_key,
                moment=replay_at,
                store=get_market_cache_store_service(),
            )
            if fallback_quotes is not None and fallback_quotes.value:
                resolved.update(fallback_quotes.value)
                stale = True
                age_seconds = max(0, int(replay_at.timestamp() - fallback_quotes.cached_at))
                cache_tier = fallback_quotes.cache_tier
                cache_hit = True
            elif not non_us_requested:
                raise HTTPException(
                    status_code=503, detail="Market quotes are temporarily unavailable."
                )
        except Exception:
            logger.error("market.public_quotes.error", exc_info=True)
            if not non_us_requested:
                raise HTTPException(
                    status_code=503, detail="Market quotes are temporarily unavailable."
                )

    if non_us_requested:
        # Non-US exchanges (e.g. NSE .NS, BSE .BO, LSE .L) trade outside US hours and
        # must never be blocked by US session closed pauses.
        try:
            non_us_payload = await _load_delta_backed_quotes(non_us_requested, fresh_ttl=fresh_ttl)
            non_us_quotes = non_us_payload.get("quotes") if isinstance(non_us_payload, dict) else {}
            if isinstance(non_us_quotes, dict):
                resolved.update(non_us_quotes)
        except Exception:
            logger.warning("market.public_quotes.non_us_error", exc_info=True)
            if not resolved:
                raise HTTPException(
                    status_code=503, detail="Market quotes are temporarily unavailable."
                )

    if not resolved:
        raise HTTPException(status_code=503, detail="Market quotes are temporarily unavailable.")

    await _reconcile_freshest_symbol_quotes(
        requested,
        resolved,
        fresh_ttl=fresh_ttl,
        stale=stale,
    )

    # The caller's order, and only symbols that actually resolved. A row with no price is omitted
    # rather than zero-filled: a rendered zero is indistinguishable from a real one.
    rows = [
        {
            "symbol": symbol,
            "price": float(resolved[symbol].get("price") or 0),
            "change_percent": finite_number(resolved[symbol].get("change_percent")) or 0,
            "change_pct": finite_number(resolved[symbol].get("change_percent")),
            **quote_observation_fields(resolved[symbol], stale=stale),
            "company_name": resolved[symbol].get("company_name") or symbol,
            "source": _sanitize_public_quote_source(resolved[symbol].get("source")),
            **(
                {"currency": str(resolved[symbol]["currency"]).strip().upper()[:12]}
                if isinstance(resolved[symbol].get("currency"), str)
                and resolved[symbol]["currency"].strip()
                else {}
            ),
            **(
                {"sparkline": resolved[symbol]["sparkline"]}
                if isinstance(resolved[symbol].get("sparkline"), list)
                and len(resolved[symbol]["sparkline"]) >= 2
                else {}
            ),
            **(
                {"sparkline_points": resolved[symbol]["sparkline_points"]}
                if isinstance(resolved[symbol].get("sparkline_points"), list)
                and len(resolved[symbol]["sparkline_points"]) >= 2
                else {}
            ),
        }
        for symbol in requested
        if isinstance(resolved.get(symbol), dict)
        and (finite_number(resolved[symbol].get("price")) or 0) > 0
    ]

    return {
        "success": bool(rows),
        "quotes": rows,
        "count": len(rows),
        "requested": len(requested),
        "cache": {"tier": cache_tier, "hit": bool(cache_hit), "age_seconds": int(age_seconds)},
    }


async def resolve_public_market_quote(
    symbol: str,
    *,
    live: bool = True,
) -> dict[str, Any] | None:
    """Resolve one symbol through the exact public quote cache and closed-market fallback as GET /api/market/quotes."""
    normalized = normalize_symbols(symbol)
    if not normalized:
        return None
    sym = normalized[0]
    try:
        payload = await public_market_quotes(symbols=sym, live=live)
    except HTTPException:
        return None
    except Exception:  # noqa: BLE001
        return None
    rows = payload.get("quotes") if isinstance(payload, dict) else None
    if isinstance(rows, list):
        for row in rows:
            if isinstance(row, dict) and str(row.get("symbol") or "").strip().upper() == sym:
                return dict(row)
    return None


def _prepare_logo_for_light_badge(content: bytes, content_type: str) -> tuple[bytes, str] | None:
    """Validate and adapt raster logos so white-on-transparent marks stay crisp on light badges.

    Returns ``(bytes, content_type)`` when renderable, or ``None`` for empty/all-white blank boxes.
    Genuine white-on-transparent corporate logos (e.g. BLK, AIG, UNH, V, HSY, ACLS, IREN) have
    their white foreground recolored to dark slate (#0F172A) while preserving exact alpha so the
    original company artwork stays sharp without returning 404 or rendering as a blank circle.
    """
    if not content:
        return None
    if content_type == "image/svg+xml":
        return (content, content_type) if b"<svg" in content.lower() else None
    try:
        from PIL import Image

        with Image.open(io.BytesIO(content)) as img:
            rgba = img.convert("RGBA")
            sample = rgba.copy()
            sample.thumbnail((64, 64))
            sample_w, sample_h = sample.size
            sample_total = max(1, sample_w * sample_h)
            raw = sample.tobytes()
            visible = 0
            near_white = 0
            for idx in range(0, len(raw), 4):
                r, g, b, a = raw[idx], raw[idx + 1], raw[idx + 2], raw[idx + 3]
                if a < 24:
                    continue
                visible += 1
                if r >= 230 and g >= 230 and b >= 230:
                    near_white += 1
            if visible == 0:
                return None
            visible_ratio = visible / sample_total
            near_white_ratio = near_white / visible

            # Reject solid all-white opaque boxes (no discernible artwork).
            if visible_ratio >= 0.96 and near_white_ratio >= 0.92:
                return None

            # Genuine white-on-transparent wordmark/icon: recolor white pixels to dark slate
            # (#0F172A) while preserving exact alpha so original brand shapes render cleanly.
            if near_white_ratio >= 0.85 and 0.01 <= visible_ratio < 0.96:
                full_raw = bytearray(rgba.tobytes())
                for idx in range(0, len(full_raw), 4):
                    a = full_raw[idx + 3]
                    if a < 16:
                        continue
                    r, g, b = full_raw[idx], full_raw[idx + 1], full_raw[idx + 2]
                    if r >= 210 and g >= 210 and b >= 210:
                        full_raw[idx] = 15
                        full_raw[idx + 1] = 23
                        full_raw[idx + 2] = 42
                recolored = Image.frombytes("RGBA", rgba.size, bytes(full_raw))
                buf = io.BytesIO()
                recolored.save(buf, format="PNG", optimize=True)
                out_bytes = buf.getvalue()
                if out_bytes and len(out_bytes) <= _MAX_LOGO_BYTES:
                    return out_bytes, "image/png"
                return None

            return content, content_type
    except Exception:  # noqa: BLE001 - degrade gracefully if image decoder fails
        return content, content_type


def _is_logo_visible_on_white(content: bytes, content_type: str) -> bool:
    """Backward-compatible helper returning True when logo is renderable on a light badge."""
    return _prepare_logo_for_light_badge(content, content_type) is not None


_LOGO_MONOGRAM_PALETTE: tuple[tuple[str, str], ...] = (
    ("#0F172A", "#FFFFFF"),
    ("#1E3A8A", "#FFFFFF"),
    ("#155E75", "#FFFFFF"),
    ("#065F46", "#FFFFFF"),
    ("#4338CA", "#FFFFFF"),
    ("#7C2D12", "#FFFFFF"),
    ("#6B21A8", "#FFFFFF"),
)


def _render_monogram_logo_svg(symbol: str) -> bytes:
    clean = re.sub(r"[^A-Z0-9]", "", str(symbol or "").upper())[:4] or "?"
    glyph = clean[:2]
    idx = sum(ord(ch) for ch in clean) % len(_LOGO_MONOGRAM_PALETTE)
    bg, fg = _LOGO_MONOGRAM_PALETTE[idx]
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">'
        f'<rect width="64" height="64" rx="16" fill="{bg}"/>'
        f'<text x="32" y="39" text-anchor="middle" fill="{fg}" '
        'font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" '
        f'font-size="24" font-weight="700" letter-spacing="-0.5">{glyph}</text>'
        "</svg>"
    )
    return svg.encode("utf-8")


class _TransientLogoUpstreamError(RuntimeError):
    """Raised when upstream logo providers hit transient 429/5xx/network failures."""


async def _fetch_upstream_stock_logo(symbol: str) -> dict[str, Any]:
    """Fetch public company logo once from Hub to protect client IP/portfolio privacy."""
    candidates = [symbol]
    if "." in symbol:
        candidates.append(symbol.replace(".", "-"))
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    had_transient_failure = False
    async with market_http_client(
        profile="hub_stock_logos",
        timeout=4.0,
        follow_redirects=False,
        headers=headers,
        client_cls=httpx.AsyncClient,
    ) as client:
        for candidate in dict.fromkeys(candidates):
            encoded = urllib.parse.quote(candidate, safe="")
            provider_urls = (
                f"https://financialmodelingprep.com/image-stock/{encoded}.png",
                f"https://assets.parqet.com/logos/symbol/{encoded}?format=png",
            )
            for url in provider_urls:
                try:
                    res = await client.get(url)
                except httpx.RequestError:
                    had_transient_failure = True
                    continue
                if res.status_code == 200 and res.content and len(res.content) <= _MAX_LOGO_BYTES:
                    ctype = (res.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                    if ctype in _ALLOWED_LOGO_CONTENT_TYPES:
                        prepared = _prepare_logo_for_light_badge(res.content, ctype)
                        if prepared is not None:
                            logo_bytes, logo_ctype = prepared
                            return {
                                "found": True,
                                "content_type": logo_ctype,
                                "data_b64": base64.b64encode(logo_bytes).decode("ascii"),
                            }
                if res.status_code == 429 or res.status_code >= 500:
                    had_transient_failure = True
                    continue
    if had_transient_failure:
        raise _TransientLogoUpstreamError(f"Transient upstream logo failure for {symbol}")
    return {"found": False}


@router.get("/logo/{symbol}")
async def public_market_logo(
    symbol: Annotated[str, Path(min_length=1, max_length=16)],
) -> Response:
    """Serve 24h Hub-cached stock artwork so browsers never leak portfolio holdings to third parties."""
    cleaned = str(symbol or "").strip().upper()
    if cleaned.endswith(".PNG"):
        cleaned = cleaned[:-4]
    if re.fullmatch(r"(?:BRK|BF)\.[AB]", cleaned):
        cleaned = cleaned.replace(".", "-")
    if not _LOGO_SYMBOL_RE.fullmatch(cleaned):
        raise HTTPException(status_code=400, detail="Invalid ticker symbol.")

    logo_ttl = provider_logo_ttl_seconds()
    cache_key = f"logo:sym:v4:{cleaned}"
    transient_miss = False
    try:
        payload, _, _, _, _ = await _get_or_refresh_public_module(
            key=cache_key,
            fresh_ttl_seconds=logo_ttl,
            stale_ttl_seconds=logo_ttl * 7,
            fetcher=lambda: _fetch_upstream_stock_logo(cleaned),
            warm_source="public_stock_logo",
        )
    except _TransientLogoUpstreamError:
        payload = {"found": False}
        transient_miss = True
    except Exception:  # noqa: BLE001
        payload = {"found": False}
        transient_miss = True

    if (
        isinstance(payload, dict)
        and payload.get("found")
        and isinstance(payload.get("data_b64"), str)
    ):
        try:
            raw_bytes = base64.b64decode(payload["data_b64"])
            ctype = str(payload.get("content_type") or "image/png")
            return Response(
                content=raw_bytes,
                media_type=ctype,
                headers={
                    "Cache-Control": f"public, max-age={logo_ttl}, stale-while-revalidate={logo_ttl * 7}",
                    "X-Content-Type-Options": "nosniff",
                },
            )
        except Exception:  # noqa: BLE001
            pass

    return Response(
        content=_render_monogram_logo_svg(cleaned),
        media_type="image/svg+xml",
        headers={
            "Cache-Control": "public, max-age=300" if transient_miss else "public, max-age=3600",
            "X-Logo-Fallback": "monogram",
            "X-Content-Type-Options": "nosniff",
        },
    )
