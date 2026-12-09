"""Per-listing company observations and retained issuer profiles."""

import time
from collections.abc import Awaitable, Callable
from typing import Any

from hushh_mcp.market_data.ports import MarketDataUnavailable
from hushh_mcp.services.market_insights_cache import MarketInsightsCache

PROFILE_FRESH_SECONDS = 6 * 60 * 60
PROFILE_STALE_SECONDS = 24 * 60 * 60
OBSERVATION_FRESH_SECONDS = 10 * 60
_DISPLAY_FIELDS = (
    "market_cap",
    "pe_ratio",
    "pb_ratio",
    "debt_to_equity",
    "summary",
    "financial_period_end",
)


class _IncompleteProfile(MarketDataUnavailable):
    """Carry a usable observation when the cache has no retained issuer profile."""

    def __init__(self, observation: dict, *, stale: bool, age: int):
        super().__init__("company_profile_incomplete")
        self.observation = observation
        self.stale = stale
        self.age = age


async def read_company_facts(
    key: str,
    provider_symbol: str,
    read_cache: Callable,
    fetch: Callable[[], Awaitable[dict[str, Any]]],
    local: MarketInsightsCache,
) -> dict[str, Any]:
    # On cold partials, remember the confirmed profile miss in this worker's
    # bounded L1. Reopening a sheet need not repeat a negative Postgres lookup.
    partial_key = key + ":cold-partial"
    previous = local.peek(partial_key)
    if (
        previous
        and time.time() - previous.fetched_at < OBSERVATION_FRESH_SECONDS
        and not local.peek(key)
    ):
        return {**previous.value, "stale": False, "partial": True}

    async def observe() -> dict:
        facts = await fetch()
        if facts.get("symbol") != provider_symbol or not any(
            facts.get(field) is not None for field in _DISPLAY_FIELDS
        ):
            raise MarketDataUnavailable("company_facts_unavailable")
        return facts

    async def read_profile() -> dict:
        observed, stale, age, *_ = await read_cache(
            key=key + ":observation",
            fresh_ttl_seconds=OBSERVATION_FRESH_SECONDS,
            stale_ttl_seconds=PROFILE_STALE_SECONDS,
            fetcher=observe,
            warm_source="market_company_facts",
            serve_stale_while_revalidate=False,
        )
        # A quote-only response can survive a provider profile outage. Do not
        # restamp an old observation or let it replace a previously complete one.
        if stale or not (observed.get("summary") and observed.get("financial_period_end")):
            raise _IncompleteProfile(observed, stale=stale, age=age)
        return observed

    try:
        facts, stale, *_ = await read_cache(
            key=key,
            fresh_ttl_seconds=PROFILE_FRESH_SECONDS,
            stale_ttl_seconds=PROFILE_STALE_SECONDS,
            fetcher=read_profile,
            warm_source="market_company_facts",
        )
    except _IncompleteProfile as exc:
        facts, stale = exc.observation, exc.stale
        if not stale:
            local.seed_entry(partial_key, facts, time.time() - exc.age)
    return {
        **facts,
        "stale": stale,
        "partial": not bool(facts.get("summary") and facts.get("financial_period_end")),
    }
