"""One's private, nonpersisting review of an owner-approved portfolio summary."""

import hashlib
import json
import logging
import threading
import time
from collections.abc import Awaitable, Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

logger = logging.getLogger(__name__)

_REVIEW_CACHE_TTL_SECONDS = 600.0
_REVIEW_CACHE_MAX_ENTRIES = 256
_REVIEW_CACHE_LOCK = threading.RLock()
_REVIEW_CACHE: dict[tuple[str, str], tuple[float, "PortfolioReview"]] = {}


@lru_cache(maxsize=1)
def _load_portfolio_review_gene() -> Any:
    """Load and validate Agent One's portfolio review gene once per process."""
    from hushh_mcp.hushh_adk.manifest import ManifestLoader

    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(child for child in manifest.subagents if child.id == "one_portfolio_review")
    if gene.runtime.adk_mode != "single_turn" or gene.privacy.plaintext_telemetry:
        raise ValueError("invalid portfolio review boundary")
    return gene


def _review_cache_key(user_id: str, prompt_json: str) -> tuple[str, str]:
    digest = hashlib.sha256(prompt_json.encode("utf-8")).hexdigest()[:32]
    return (str(user_id), digest)


def _get_cached_review(key: tuple[str, str]) -> "PortfolioReview | None":
    now = time.monotonic()
    with _REVIEW_CACHE_LOCK:
        entry = _REVIEW_CACHE.get(key)
        if entry is None:
            return None
        if (now - entry[0]) > _REVIEW_CACHE_TTL_SECONDS:
            _REVIEW_CACHE.pop(key, None)
            return None
        return entry[1]


def _set_cached_review(key: tuple[str, str], review: "PortfolioReview") -> None:
    now = time.monotonic()
    with _REVIEW_CACHE_LOCK:
        if len(_REVIEW_CACHE) >= _REVIEW_CACHE_MAX_ENTRIES:
            expired = [
                k for k, (ts, _) in _REVIEW_CACHE.items() if (now - ts) > _REVIEW_CACHE_TTL_SECONDS
            ]
            for k in expired:
                _REVIEW_CACHE.pop(k, None)
            if len(_REVIEW_CACHE) >= _REVIEW_CACHE_MAX_ENTRIES:
                _REVIEW_CACHE.pop(next(iter(_REVIEW_CACHE)), None)
        _REVIEW_CACHE[key] = (now, review)


class ReviewModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Allocation(ReviewModel):
    name: str = Field(min_length=1, max_length=60)
    percent: float = Field(gt=0, le=100)


class ReviewInput(ReviewModel):
    allow_model_processing: StrictBool
    position_count: int = Field(ge=0, le=1_000_000)
    top_positions: list[Allocation] = Field(max_length=5)
    allocation: list[Allocation] = Field(max_length=8)
    history_available: StrictBool
    persona: Literal["exploring", "mixed", "careful", "balanced", "growth"]
    horizon: Literal["short_term", "medium_term", "long_term"] | None
    loss_capacity: Literal["essentials", "delay_goal", "flexible"] | None
    assessable: StrictBool


class PortfolioReview(ReviewModel):
    score: int | None = Field(ge=0, le=100)
    takeaway: str = Field(min_length=1, max_length=160)
    reason: str = Field(min_length=1, max_length=240)
    next_step: str | None = Field(min_length=1, max_length=200)
    advisor_reason: str | None = Field(min_length=1, max_length=160)


async def run_portfolio_review(
    summary: ReviewInput,
    *,
    user_id: str,
    consent_token: str,
    check_current: Callable[[], Awaitable[None]],
) -> PortfolioReview:
    if not summary.allow_model_processing:
        raise PermissionError("Portfolio review was not approved")

    from hushh_mcp.hushh_adk import single_turn
    from hushh_mcp.hushh_adk.single_turn import (
        SingleTurnEmptyResponseError,
        SingleTurnInvalidJsonError,
        build_single_turn_agent,
        run_single_turn,
    )

    gene = _load_portfolio_review_gene()
    prompt = json.dumps(
        {"saved_portfolio_summary": summary.model_dump(exclude={"allow_model_processing"})},
        sort_keys=True,
        separators=(",", ":"),
    )

    # Serve identical owner-scoped snapshots from short-lived process memory
    # when the production single-turn runner is active (bypassed under mocked
    # test doubles). Revocation/placement checks still run on every cache hit.
    is_live_runner = getattr(single_turn.run_single_turn, "__module__", "") == single_turn.__name__
    cache_key = _review_cache_key(user_id, prompt)
    if is_live_runner:
        cached = _get_cached_review(cache_key)
        if cached is not None:
            await check_current()
            return cached

    agent = build_single_turn_agent(gene, output_schema=PortfolioReview)
    review: PortfolioReview | None = None
    for attempt in range(2):
        try:
            result = await run_single_turn(
                agent,
                prompt_parts=prompt,
                user_id=user_id,
                consent_token=consent_token,
                timeout_seconds=25,
            )
            candidate = PortfolioReview.model_validate(result)
            if (candidate.score is not None and not summary.assessable) or (
                candidate.score is None and not candidate.advisor_reason
            ):
                if attempt == 0:
                    logger.warning("portfolio_review.consistency_retry")
                    await check_current()
                    continue
                raise ValueError("inconsistent portfolio review")
            review = candidate
            break
        except (SingleTurnEmptyResponseError, SingleTurnInvalidJsonError) as error:
            if attempt:
                raise
            logger.warning(
                "portfolio_review.model_response_retry error_type=%s", type(error).__name__
            )
            await check_current()
    if review is None:
        raise ValueError("Portfolio review did not produce a valid result.")
    if is_live_runner:
        _set_cached_review(cache_key, review)
    return review
