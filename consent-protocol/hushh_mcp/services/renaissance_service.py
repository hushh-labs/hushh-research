# consent-protocol/hushh_mcp/services/renaissance_service.py
"""
Renaissance Universe Service - Query investable stock universe.

Provides:
- Check if a ticker is in the Renaissance investable universe
- Get tier information for decision-making
- List stocks by tier/sector
"""

import asyncio
import logging
import os
import threading
import time
from dataclasses import dataclass
from typing import Any, Optional

from hushh_mcp.services.symbol_master_service import get_symbol_master_service
from hushh_mcp.services.universe_list_service import SecurityListDescriptor, SecurityListMember

from .renaissance_rubric import screening_rubric

logger = logging.getLogger(__name__)


@dataclass
class RenaissanceStock:
    """A stock in the Renaissance investable universe."""

    ticker: str
    company_name: str
    sector: str
    tier: str  # ACE, KING, QUEEN, JACK
    fcf_billions: Optional[float]
    investment_thesis: str
    tier_rank: int


# Tier weights for decision-making
TIER_WEIGHTS = {
    "ACE": 1.0,  # Highest conviction
    "KING": 0.85,  # High conviction
    "QUEEN": 0.70,  # Moderate conviction
    "JACK": 0.55,  # Lower conviction but still investable
}

# Tier descriptions for UI
TIER_DESCRIPTIONS = {
    "ACE": "Top-tier: Largest FCF generators with strongest moats",
    "KING": "High-quality: Strong market positions and consistent FCF",
    "QUEEN": "Quality: Solid fundamentals and reliable cash flows",
    "JACK": "Investable: Good companies with smaller but growing FCF",
}


class RenaissanceService:
    """
    Service for querying the Renaissance investable universe.

    Used by Kai to:
    1. Check if a stock is investable
    2. Get tier-based conviction weights
    3. Provide investment thesis context

    Static reference tables (universe, avoid list, screening criteria) are
    cached in-memory per DB client identity with a bounded TTL so portfolio
    analysis, stock debates, and market hub renders avoid redundant N+1 SQL
    round-trips.
    """

    _CACHE_TTL_SECONDS = max(
        60.0,
        float(os.getenv("KAI_RENAISSANCE_CACHE_TTL_SECONDS", "600") or "600"),
    )

    def __init__(self):
        self._db = None
        self._cache_lock = threading.RLock()
        self._logged_hub_db_unavailable = False
        self._universe_cache: (
            tuple[int, float, list[dict[str, Any]], dict[str, dict[str, Any]]] | None
        ) = None
        self._ticker_cache: dict[tuple[int, str], tuple[float, dict[str, Any] | None]] = {}
        self._avoid_cache: tuple[int, float, dict[str, dict[str, Any]]] | None = None
        self._criteria_cache: tuple[int, float, list[dict[str, Any]], str] | None = None

    def _hub_db_configured(self) -> bool:
        """Return True when a hub DB client is injected or hub credentials are configured."""
        if self._db is not None:
            return True
        if os.getenv("DB_OFFLINE", "").strip().lower() in {"1", "true", "yes", "on"}:
            return True
        has_user = bool(os.getenv("DB_USER", "").strip())
        has_password = bool(os.getenv("DB_PASSWORD", "").strip())
        has_target = bool((os.getenv("DB_UNIX_SOCKET", "") or os.getenv("DB_HOST", "")).strip())
        return has_user and has_password and has_target

    @staticmethod
    def _is_missing_db_credentials_error(exc: BaseException) -> bool:
        return isinstance(exc, OSError) and "database credentials not set" in str(exc).lower()

    def _log_hub_db_unavailable(self, operation: str) -> None:
        with self._cache_lock:
            if self._logged_hub_db_unavailable:
                return
            self._logged_hub_db_unavailable = True
        logger.info(
            "renaissance_hub_db_unavailable operation=%s mode=graceful_unavailable",
            operation,
        )

    def invalidate_cache(self) -> None:
        """Clear all in-memory reference table caches."""
        with self._cache_lock:
            self._universe_cache = None
            self._ticker_cache.clear()
            self._avoid_cache = None
            self._criteria_cache = None

    @staticmethod
    def _row_to_stock(row: dict[str, Any]) -> RenaissanceStock:
        return RenaissanceStock(
            ticker=row["ticker"],
            company_name=row["company_name"],
            sector=row["sector"],
            tier=row["tier"],
            fcf_billions=row.get("fcf_billions"),
            investment_thesis=row.get("investment_thesis", ""),
            tier_rank=row.get("tier_rank", 0),
        )

    async def _load_universe_snapshot(
        self,
    ) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]] | None:
        """Load and cache the full Renaissance universe table for the current DB."""
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("universe_snapshot")
            return None
        db = self.db
        db_id = id(db)
        now = time.monotonic()
        with self._cache_lock:
            cached = self._universe_cache
            if (
                cached is not None
                and cached[0] == db_id
                and (now - cached[1]) <= self._CACHE_TTL_SECONDS
            ):
                return cached[2], cached[3]

        try:
            response = await asyncio.to_thread(
                lambda: db.table("renaissance_universe").select("*").order("tier_rank").execute()
            )
            rows = [
                dict(row)
                for row in (response.data or [])
                if isinstance(row, dict) and row.get("ticker")
            ]
        except Exception as exc:
            if self._is_missing_db_credentials_error(exc):
                self._log_hub_db_unavailable("universe_snapshot")
                return None
            logger.error("Error getting all investable stocks: %s", exc, exc_info=True)
            return None

        by_ticker = {str(row["ticker"]).strip().upper(): row for row in rows}
        with self._cache_lock:
            self._universe_cache = (db_id, time.monotonic(), rows, by_ticker)
        return rows, by_ticker

    async def _load_avoid_map(self) -> dict[str, dict[str, Any]]:
        """Load and cache the full Renaissance avoid table; fails closed on DB error."""
        db = self.db
        db_id = id(db)
        now = time.monotonic()
        with self._cache_lock:
            cached = self._avoid_cache
            if (
                cached is not None
                and cached[0] == db_id
                and (now - cached[1]) <= self._CACHE_TTL_SECONDS
            ):
                return cached[2]

        try:
            response = await asyncio.to_thread(
                lambda: db.table("renaissance_avoid").select("*").execute()
            )
            rows = response.data or []
        except Exception as exc:
            logger.error("renaissance_avoid_lookup_unavailable")
            raise RuntimeError("Renaissance avoid screening unavailable") from exc

        avoid_map: dict[str, dict[str, Any]] = {}
        for row in rows:
            if isinstance(row, dict) and row.get("ticker"):
                avoid_map[str(row["ticker"]).strip().upper()] = dict(row)
        with self._cache_lock:
            self._avoid_cache = (db_id, time.monotonic(), avoid_map)
        return avoid_map

    _DELISTED_TICKERS = frozenset({"K"})

    @classmethod
    def _is_supported_symbol(cls, ticker: str) -> bool:
        normalized = str(ticker or "").strip().upper()
        if not normalized or normalized in cls._DELISTED_TICKERS:
            return False
        metadata = get_symbol_master_service().get_ticker_metadata(normalized)
        return bool(metadata) and metadata.get("tradable") is not False

    @property
    def db(self):
        if self._db is None:
            from db.db_client import get_db

            self._db = get_db()
        return self._db

    def list_descriptors(self) -> list[SecurityListDescriptor]:
        """Expose Renaissance tables through the generic security-list registry."""
        return [
            SecurityListDescriptor(
                list_id="renaissance_universe",
                slug="renaissance-universe",
                list_type="universe",
                owner_type="system",
                visibility="shared",
                title="Renaissance investable universe",
                description="Tiered investable universe used by Kai and RIA workflows.",
                source_table="renaissance_universe",
            ),
            SecurityListDescriptor(
                list_id="renaissance_avoid",
                slug="renaissance-avoid",
                list_type="avoid",
                owner_type="system",
                visibility="shared",
                title="Renaissance avoid list",
                description="Explicit exclusions and avoid-context entries for Renaissance coverage.",
                source_table="renaissance_avoid",
            ),
            SecurityListDescriptor(
                list_id="renaissance_screening_criteria",
                slug="renaissance-screening-criteria",
                list_type="screening",
                owner_type="system",
                visibility="shared",
                title="Renaissance screening criteria",
                description="Structured screening rubric and criteria used to classify the universe.",
                source_table="renaissance_screening_criteria",
            ),
        ]

    async def list_members(self, list_id: str) -> list[SecurityListMember]:
        """Expose list members through the generic security-list contract."""
        normalized = str(list_id or "").strip().lower()
        if normalized == "renaissance_universe":
            return [
                SecurityListMember(
                    ticker=stock.ticker,
                    company_name=stock.company_name,
                    sector=stock.sector,
                    metadata={
                        "tier": stock.tier,
                        "tier_rank": stock.tier_rank,
                        "fcf_billions": stock.fcf_billions,
                        "fcf_year": 2024,
                        "investment_thesis": stock.investment_thesis,
                    },
                )
                for stock in await self.get_all_investable()
            ]

        if normalized == "renaissance_avoid":
            if not self._hub_db_configured():
                self._log_hub_db_unavailable("list_members_avoid")
                return []
            try:
                avoid_map = await self._load_avoid_map()
                rows = sorted(avoid_map.values(), key=lambda r: str(r.get("ticker") or ""))
            except Exception as exc:  # noqa: BLE001
                logger.error("Error listing Renaissance avoid members: %s", exc)
                return []

            return [
                SecurityListMember(
                    ticker=row.get("ticker", ""),
                    company_name=row.get("company_name"),
                    sector=row.get("sector"),
                    metadata={
                        "category": row.get("category"),
                        "why_avoid": row.get("why_avoid"),
                        "source": row.get("source"),
                    },
                )
                for row in rows
                if row.get("ticker")
            ]

        if normalized == "renaissance_screening_criteria":
            criteria = await self.get_screening_criteria()
            return [
                SecurityListMember(
                    ticker=f"criterion:{index + 1}",
                    company_name=row.get("title"),
                    sector=row.get("section"),
                    metadata={
                        "rule_index": row.get("rule_index"),
                        "detail": row.get("detail"),
                        "value_text": row.get("value_text"),
                    },
                )
                for index, row in enumerate(criteria)
            ]

        return []

    async def is_investable(self, ticker: str) -> tuple[bool, Optional[RenaissanceStock]]:
        """
        Check if a ticker is in the Renaissance investable universe.

        Returns:
            Tuple of (is_investable, stock_info)
        """
        normalized = str(ticker or "").strip().upper()
        if not normalized:
            return False, None
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("is_investable")
            return False, None
        db = self.db
        db_id = id(db)
        now = time.monotonic()

        with self._cache_lock:
            cached_universe = self._universe_cache
            if (
                cached_universe is not None
                and cached_universe[0] == db_id
                and (now - cached_universe[1]) <= self._CACHE_TTL_SECONDS
            ):
                row = cached_universe[3].get(normalized)
                if row and self._is_supported_symbol(row["ticker"]):
                    return True, self._row_to_stock(row)
                return False, None

            cached_ticker = self._ticker_cache.get((db_id, normalized))
            if cached_ticker is not None and (now - cached_ticker[0]) <= self._CACHE_TTL_SECONDS:
                row = cached_ticker[1]
                if row and self._is_supported_symbol(row["ticker"]):
                    return True, self._row_to_stock(row)
                return False, None

        try:
            response = await asyncio.to_thread(
                lambda: (
                    db.table("renaissance_universe").select("*").eq("ticker", normalized).execute()
                )
            )

            if response.data and len(response.data) > 0:
                row = dict(response.data[0])
                with self._cache_lock:
                    if len(self._ticker_cache) > 2048:
                        self._ticker_cache.clear()
                    self._ticker_cache[(db_id, normalized)] = (time.monotonic(), row)
                if not self._is_supported_symbol(row["ticker"]):
                    return False, None
                return True, self._row_to_stock(row)

            with self._cache_lock:
                if len(self._ticker_cache) > 2048:
                    self._ticker_cache.clear()
                self._ticker_cache[(db_id, normalized)] = (time.monotonic(), None)
            return False, None

        except Exception as e:
            if self._is_missing_db_credentials_error(e):
                self._log_hub_db_unavailable("is_investable")
                return False, None
            logger.error("Error checking Renaissance universe: %s", e, exc_info=True)
            return False, None

    async def get_tier_weight(self, ticker: str) -> float:
        """
        Get the conviction weight for a ticker based on its tier.

        Returns:
            Weight from 0.0 to 1.0 (0.0 if not in universe)
        """
        is_inv, stock = await self.is_investable(ticker)
        if is_inv and stock:
            return TIER_WEIGHTS.get(stock.tier, 0.0)
        return 0.0

    async def get_all_investable(self) -> list[RenaissanceStock]:
        """Get all stocks in the Renaissance investable universe."""
        snapshot = await self._load_universe_snapshot()
        if snapshot is None:
            return []
        rows, _ = snapshot
        return [self._row_to_stock(row) for row in rows if self._is_supported_symbol(row["ticker"])]

    async def get_by_tier(self, tier: str) -> list[RenaissanceStock]:
        """Get all stocks in a specific tier."""
        target = str(tier or "").strip().upper()
        snapshot = await self._load_universe_snapshot()
        if snapshot is not None:
            rows, _ = snapshot
            return [
                self._row_to_stock(row)
                for row in rows
                if str(row.get("tier") or "").strip().upper() == target
                and self._is_supported_symbol(row["ticker"])
            ]
        return []

    async def get_by_sector(self, sector: str) -> list[RenaissanceStock]:
        """Get all stocks in a specific sector."""
        needle = str(sector or "").strip().lower()
        snapshot = await self._load_universe_snapshot()
        if snapshot is not None:
            rows, _ = snapshot
            return [
                self._row_to_stock(row)
                for row in rows
                if needle in str(row.get("sector") or "").lower()
                and self._is_supported_symbol(row["ticker"])
            ]
        return []

    async def get_avoid_context(self, ticker: str) -> dict:
        """
        Get Renaissance avoid context for a ticker.

        Returns dict with:
        - is_avoid: bool
        - category: str | None
        - why_avoid: str | None
        - source: str | None
        """
        normalized = str(ticker or "").strip().upper()
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("avoid_context")
            return {
                "is_avoid": False,
                "screening_available": False,
                "ticker": normalized,
                "category": None,
                "company_name": None,
                "sector": None,
                "why_avoid": None,
                "source": None,
            }
        avoid_map = await self._load_avoid_map()
        row = avoid_map.get(normalized)
        if row:
            return {
                "is_avoid": True,
                "ticker": row.get("ticker", normalized),
                "category": row.get("category"),
                "company_name": row.get("company_name"),
                "sector": row.get("sector"),
                "why_avoid": row.get("why_avoid"),
                "source": row.get("source"),
            }

        return {
            "is_avoid": False,
            "ticker": normalized,
            "category": None,
            "company_name": None,
            "sector": None,
            "why_avoid": None,
            "source": None,
        }

    async def get_screening_criteria(self) -> list[dict]:
        """Return all screening criteria rows (for UI and LLM prompting)."""
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("screening_criteria")
            return []
        db = self.db
        db_id = id(db)
        now = time.monotonic()
        with self._cache_lock:
            cached = self._criteria_cache
            if (
                cached is not None
                and cached[0] == db_id
                and (now - cached[1]) <= self._CACHE_TTL_SECONDS
            ):
                return list(cached[2])

        try:
            result = await asyncio.to_thread(
                db.execute_raw,
                """
                    SELECT section, rule_index, title, detail, value_text
                    FROM renaissance_screening_criteria
                    ORDER BY
                        section ASC,
                        rule_index ASC NULLS LAST,
                        id ASC
                """,
            )
            rows = list(result.data or [])
        except Exception:
            return []

        rubric = screening_rubric(rows)
        with self._cache_lock:
            self._criteria_cache = (db_id, time.monotonic(), rows, rubric)
        return list(rows)

    async def get_screening_context(self) -> str:
        """
        Build a compact Renaissance rubric string for prompts.

        This is intentionally short: it's meant to ground the LLM in the
        criteria-first approach, not to duplicate the entire rubric verbatim.
        """
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("screening_context")
            return ""
        db = self.db
        db_id = id(db)
        now = time.monotonic()
        with self._cache_lock:
            cached = self._criteria_cache
            if (
                cached is not None
                and cached[0] == db_id
                and (now - cached[1]) <= self._CACHE_TTL_SECONDS
            ):
                return cached[3]

        rows = await self.get_screening_criteria()
        return screening_rubric(rows)

    async def get_analysis_context(self, ticker: str) -> dict:
        """
        Get Renaissance context for a stock analysis.

        Returns dict with:
        - is_investable: bool
        - tier: str or None
        - tier_description: str
        - conviction_weight: float
        - investment_thesis: str
        - fcf_billions: float or None
        - sector_peers: list of tickers in same sector/tier
        """
        normalized = str(ticker or "").strip().upper()
        if not self._hub_db_configured():
            self._log_hub_db_unavailable("analysis_context")
            return {
                "is_investable": False,
                "screening_available": False,
                "curation_conflict": False,
                "tier": None,
                "tier_description": "Renaissance screening is unavailable in this private runtime",
                "conviction_weight": 0.0,
                "investment_thesis": "",
                "fcf_billions": None,
                "sector_peers": [],
                "recommendation_bias": "NEUTRAL",
                "is_avoid": False,
                "avoid_category": None,
                "avoid_reason": None,
                "avoid_source": None,
                "screening_criteria": "",
            }
        # Load universe snapshot, avoid context, and screening rubric concurrently.
        # Warming the full universe snapshot once eliminates repeated per-ticker
        # and peer queries across portfolio analysis and multi-agent stock debates.
        (is_inv, stock), avoid_ctx, screening_ctx, snapshot = await asyncio.gather(
            self.is_investable(normalized),
            self.get_avoid_context(normalized),
            self.get_screening_context(),
            self._load_universe_snapshot(),
        )

        if not is_inv or avoid_ctx.get("is_avoid"):
            return {
                "is_investable": False,
                "curation_conflict": bool(is_inv and avoid_ctx.get("is_avoid")),
                "tier": None,
                "tier_description": "Not in Renaissance investable universe",
                "conviction_weight": 0.0,
                "investment_thesis": "",
                "fcf_billions": None,
                "sector_peers": [],
                "recommendation_bias": "CAUTION",
                "is_avoid": avoid_ctx.get("is_avoid", False),
                "avoid_category": avoid_ctx.get("category"),
                "avoid_reason": avoid_ctx.get("why_avoid"),
                "avoid_source": avoid_ctx.get("source"),
                "screening_criteria": screening_ctx,
            }

        # Resolve sector peers in O(1) from cached universe snapshot when available.
        sector_peers: list[str] = []
        if snapshot is not None:
            rows, _ = snapshot
            for row in rows:
                row_ticker = str(row.get("ticker") or "").strip().upper()
                if (
                    row_ticker
                    and row_ticker != normalized
                    and row.get("sector") == stock.sector
                    and self._is_supported_symbol(row_ticker)
                ):
                    sector_peers.append(row_ticker)
                    if len(sector_peers) >= 5:
                        break
        else:
            try:
                response = await asyncio.to_thread(
                    lambda: (
                        self.db.table("renaissance_universe")
                        .select("ticker")
                        .eq("sector", stock.sector)
                        .neq("ticker", normalized)
                        .limit(5)
                        .execute()
                    )
                )
                sector_peers = [row["ticker"] for row in (response.data or [])]
            except Exception:
                pass

        # Determine recommendation bias based on tier
        bias_map = {
            "ACE": "STRONG_BUY",
            "KING": "BUY",
            "QUEEN": "HOLD_TO_BUY",
            "JACK": "HOLD",
        }

        return {
            "is_investable": True,
            "ticker": stock.ticker,
            "company_name": stock.company_name,
            "tier": stock.tier,
            "tier_description": TIER_DESCRIPTIONS.get(stock.tier, ""),
            "conviction_weight": TIER_WEIGHTS.get(stock.tier, 0.5),
            "investment_thesis": stock.investment_thesis,
            "fcf_billions": stock.fcf_billions,
            "fcf_year": 2024,
            "sector": stock.sector,
            "sector_peers": sector_peers,
            "recommendation_bias": bias_map.get(stock.tier, "NEUTRAL"),
            "is_avoid": avoid_ctx.get("is_avoid", False),
            "avoid_category": avoid_ctx.get("category"),
            "avoid_reason": avoid_ctx.get("why_avoid"),
            "avoid_source": avoid_ctx.get("source"),
            "screening_criteria": screening_ctx,
        }


# Singleton instance
_renaissance_service: Optional[RenaissanceService] = None


def get_renaissance_service() -> RenaissanceService:
    """Get singleton RenaissanceService instance."""
    global _renaissance_service
    if _renaissance_service is None:
        _renaissance_service = RenaissanceService()
    return _renaissance_service
