"""One's private, nonpersisting review of an owner-approved portfolio summary."""

import asyncio
import hashlib
import json
import logging
import re
import threading
import time
from collections.abc import Awaitable, Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal
from weakref import WeakValueDictionary

from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, model_validator

logger = logging.getLogger(__name__)

_REVIEW_CACHE_TTL_SECONDS = 600.0
_REVIEW_CACHE_MAX_ENTRIES = 256
_REVIEW_CACHE_LOCK = threading.RLock()
_REVIEW_CACHE: dict[tuple[str, str], tuple[float, "PortfolioReview"]] = {}
_REVIEW_INFLIGHT_LOCKS: WeakValueDictionary[
    tuple[asyncio.AbstractEventLoop, tuple[str, str]], asyncio.Lock
] = WeakValueDictionary()
_REVIEW_BUDGET_SECONDS = 45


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


def _review_lock(key: tuple[str, str]) -> asyncio.Lock:
    loop_key = (asyncio.get_running_loop(), key)
    with _REVIEW_CACHE_LOCK:
        lock = _REVIEW_INFLIGHT_LOCKS.get(loop_key)
        if lock is None:
            lock = asyncio.Lock()
            _REVIEW_INFLIGHT_LOCKS[loop_key] = lock
        return lock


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
    persona_source: Literal["stated", "inferred_from_holdings"] | None = None
    horizon: Literal["short_term", "medium_term", "long_term"] | None
    loss_capacity: Literal["essentials", "delay_goal", "flexible"] | None
    assessable: StrictBool
    valuation_basis: Literal["live", "mixed", "statement"] | None = None
    as_of: str | None = Field(default=None, max_length=64)


def _truncate_review_text(value: str, max_length: int) -> str:
    cleaned = " ".join(value.split()).strip()
    if len(cleaned) <= max_length:
        return cleaned
    window = cleaned[:max_length].rstrip()
    min_sentence = max(max_length // 2, 1)
    for sep in (". ", "! ", "? "):
        idx = window.rfind(sep)
        if idx + 1 >= min_sentence:
            return window[: idx + 1].rstrip()
    if window.endswith((".", "!", "?")):
        return window
    clipped = cleaned[: max_length - 1].rstrip()
    space_idx = clipped.rfind(" ")
    if space_idx >= min_sentence:
        clipped = clipped[:space_idx].rstrip(" ,;:-")
    return f"{clipped}…"


class PortfolioReview(ReviewModel):
    score: int | None = Field(ge=0, le=100)
    takeaway: str = Field(min_length=1, max_length=160)
    reason: str = Field(min_length=1, max_length=240)
    next_step: str | None = Field(min_length=1, max_length=200)
    advisor_reason: str | None = Field(min_length=1, max_length=160)

    @model_validator(mode="before")
    @classmethod
    def _normalize_model_output(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        normalized = dict(data)
        score = normalized.get("score")
        if type(score) is float and score.is_integer():
            normalized["score"] = int(score)
        for field_name, max_len, optional in (
            ("takeaway", 160, False),
            ("reason", 240, False),
            ("next_step", 200, True),
            ("advisor_reason", 160, True),
        ):
            raw = normalized.get(field_name)
            if isinstance(raw, str):
                cleaned = _truncate_review_text(raw, max_len)
                normalized[field_name] = None if (not cleaned and optional) else cleaned
        return normalized


async def run_portfolio_review(
    summary: ReviewInput,
    *,
    user_id: str,
    consent_token: str,
    check_current: Callable[[], Awaitable[None]],
) -> PortfolioReview:
    if not summary.allow_model_processing:
        raise PermissionError("Portfolio review was not approved")

    prompt = json.dumps(
        {"saved_portfolio_summary": summary.model_dump(exclude={"allow_model_processing"})},
        sort_keys=True,
        separators=(",", ":"),
    )
    cache_key = _review_cache_key(user_id, prompt)
    # Each request retains its own authorization and cancellation. A waiter
    # reads only a completed result, or becomes the next producer if the first
    # review fails or is cancelled. Different owners never share an in-flight key.
    async with asyncio.timeout(_REVIEW_BUDGET_SECONDS), _review_lock(cache_key):
        await check_current()
        cached = _get_cached_review(cache_key)
        if cached is not None:
            return cached
        review = await _generate_review(
            summary,
            prompt=prompt,
            user_id=user_id,
            consent_token=consent_token,
            check_current=check_current,
        )
        await check_current()
        _set_cached_review(cache_key, review)
        return review


_LOW_CONCENTRATION_CLAIM_RE = re.compile(
    r"\b(?:no\s+single\s+(?:holding|position|stock)\s+(?:exceeds|is\s+above|above|tops|over)\s+\d+(?:\.\d+)?%|"
    r"every\s+(?:holding|position)\s+is\s+(?:under|below)\s+\d+(?:\.\d+)?%|"
    r"all\s+(?:holdings|positions)\s+are\s+(?:under|below)\s+\d+(?:\.\d+)?%)",
    re.IGNORECASE,
)


def _has_factual_contradiction(summary: ReviewInput, candidate: PortfolioReview) -> bool:
    """Detect prose claims that directly contradict the exact top_positions metrics."""
    largest = max(summary.top_positions, key=lambda item: item.percent, default=None)
    if largest is None:
        return False
    combined = f"{candidate.takeaway} {candidate.reason}"
    for match in _LOW_CONCENTRATION_CLAIM_RE.finditer(combined):
        pct_match = re.search(r"(\d+(?:\.\d+)?)%", match.group(0))
        if pct_match:
            claimed_cap = float(pct_match.group(1))
            if largest.percent > claimed_cap + 0.5:
                return True
    return False


def _reconcile_contradiction(summary: ReviewInput, candidate: PortfolioReview) -> PortfolioReview:
    """Deterministically rewrite a contradicting concentration claim on the final attempt."""
    largest = max(summary.top_positions, key=lambda item: item.percent, default=None)
    if largest is None or not _has_factual_contradiction(summary, candidate):
        return candidate
    replacement = (
        f"Your largest position is {largest.name} at {largest.percent:.1f}% of the portfolio."
    )
    fixed_takeaway = _LOW_CONCENTRATION_CLAIM_RE.sub(replacement, candidate.takeaway)
    fixed_reason = _LOW_CONCENTRATION_CLAIM_RE.sub(replacement, candidate.reason)
    return PortfolioReview.model_validate(
        {
            "score": candidate.score,
            "takeaway": fixed_takeaway,
            "reason": fixed_reason,
            "next_step": candidate.next_step,
            "advisor_reason": candidate.advisor_reason,
        }
    )


async def _generate_review(
    summary: ReviewInput,
    *,
    prompt: str,
    user_id: str,
    consent_token: str,
    check_current: Callable[[], Awaitable[None]],
) -> PortfolioReview:
    from hushh_mcp.hushh_adk.single_turn import (
        SingleTurnDecodeError,
        build_single_turn_agent,
        run_single_turn,
    )

    agent = build_single_turn_agent(_load_portfolio_review_gene(), output_schema=PortfolioReview)
    review: PortfolioReview | None = None
    for attempt in range(2):
        try:
            result = await run_single_turn(
                agent,
                prompt_parts=prompt,
                user_id=user_id,
                consent_token=consent_token,
                timeout_seconds=_REVIEW_BUDGET_SECONDS,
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
            if _has_factual_contradiction(summary, candidate):
                if attempt == 0:
                    logger.warning("portfolio_review.factual_contradiction_retry")
                    await check_current()
                    continue
                candidate = _reconcile_contradiction(summary, candidate)
            review = candidate
            break
        except (SingleTurnDecodeError, ValidationError) as error:
            if attempt:
                raise
            logger.warning(
                "portfolio_review.model_response_retry error_type=%s", type(error).__name__
            )
            await check_current()
    if review is None:
        raise ValueError("Portfolio review did not produce a valid result.")
    return review
