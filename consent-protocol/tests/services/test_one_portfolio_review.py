import asyncio
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from hushh_mcp.services import one_portfolio_review


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_name",
    [
        "SingleTurnInvalidJsonError",
        "SingleTurnEmptyResponseError",
        "SingleTurnSchemaMismatchError",
    ],
)
async def test_review_retries_invalid_model_response_once(monkeypatch, error_name):
    from hushh_mcp.hushh_adk import single_turn

    summary = one_portfolio_review.ReviewInput(
        allow_model_processing=True,
        position_count=0,
        top_positions=[],
        allocation=[],
        history_available=False,
        persona="exploring",
        horizon=None,
        loss_capacity=None,
        assessable=False,
    )
    good = {
        "score": None,
        "takeaway": "Details are limited.",
        "reason": "Information is missing.",
        "next_step": None,
        "advisor_reason": "A review may help.",
    }
    error_type = getattr(single_turn, error_name)
    run = AsyncMock(side_effect=[error_type("invalid response"), good])
    token = "synthetic"
    check_current = AsyncMock()
    monkeypatch.setattr(single_turn, "run_single_turn", run)
    monkeypatch.setattr(single_turn, "build_single_turn_agent", lambda *args, **kwargs: object())
    review = await one_portfolio_review.run_portfolio_review(
        summary, user_id=f"fixture-{error_name}", consent_token=token, check_current=check_current
    )
    assert review.next_step is None
    assert review.takeaway == good["takeaway"]
    assert run.await_count == 2

    run.reset_mock(side_effect=True)
    run.side_effect = [error_type("invalid response")] * 2
    with pytest.raises(error_type):
        await one_portfolio_review.run_portfolio_review(
            summary, user_id="synthetic-owner", consent_token=token, check_current=check_current
        )
    assert run.await_count == 2

    run.reset_mock(side_effect=True)
    run.side_effect = ValueError("invalid schema")
    with pytest.raises(ValueError, match="invalid schema"):
        await one_portfolio_review.run_portfolio_review(
            summary, user_id="synthetic-owner", consent_token=token, check_current=check_current
        )
    assert run.await_count == 1

    run.reset_mock(side_effect=True)
    run.side_effect = [error_type("invalid response"), good]
    check_current.side_effect = [None, PermissionError("owner authority expired")]
    with pytest.raises(PermissionError, match="owner authority expired"):
        await one_portfolio_review.run_portfolio_review(
            summary, user_id="synthetic-owner", consent_token=token, check_current=check_current
        )
    assert run.await_count == 1


def test_portfolio_review_accepts_only_bounded_summaries():
    body = {
        "allow_model_processing": True,
        "position_count": 1,
        "top_positions": [{"name": "Synthetic holding", "percent": 50}],
        "allocation": [{"name": "Cash", "percent": 50}],
        "history_available": False,
        "persona": "careful",
        "horizon": "short_term",
        "loss_capacity": None,
        "assessable": False,
    }
    assert not one_portfolio_review.ReviewInput.model_validate(body).assessable
    with pytest.raises(ValidationError):
        one_portfolio_review.ReviewInput.model_validate({**body, "account_number": "synthetic"})
    with pytest.raises(ValidationError):
        one_portfolio_review.ReviewInput.model_validate(
            {**body, "top_positions": [{"name": "Invalid", "percent": 110}]}
        )


def test_portfolio_review_rejects_out_of_range_scores():
    result = {
        "score": 75,
        "takeaway": "Half of this snapshot is in cash.",
        "reason": "Cash can help cover a planned withdrawal.",
        "next_step": "Estimate your first withdrawal.",
        "advisor_reason": None,
    }
    assert one_portfolio_review.PortfolioReview.model_validate(result).score == 75
    with pytest.raises(ValidationError):
        one_portfolio_review.PortfolioReview.model_validate({**result, "score": 101})


def test_portfolio_review_normalizes_overlong_model_strings_and_empty_optionals():
    result = {
        "score": 74.0,
        "takeaway": "Your portfolio is concentrated in large-cap technology leaders. " * 4,
        "reason": "Holding mostly equities matches a long horizon, though sector concentration raises drawdown risk. "
        * 4,
        "next_step": "Consider rebalancing gradually toward broad index exposure over the next quarter. "
        * 4,
        "advisor_reason": "   ",
    }
    parsed = one_portfolio_review.PortfolioReview.model_validate(result)
    assert parsed.score == 74
    assert 1 <= len(parsed.takeaway) <= 160
    assert 1 <= len(parsed.reason) <= 240
    assert parsed.next_step is not None and 1 <= len(parsed.next_step) <= 200
    assert parsed.advisor_reason is None


@pytest.mark.asyncio
async def test_portfolio_review_without_owner_approval_never_dispatches():
    summary = one_portfolio_review.ReviewInput(
        allow_model_processing=False,
        position_count=0,
        top_positions=[],
        allocation=[],
        history_available=False,
        persona="exploring",
        horizon=None,
        loss_capacity=None,
        assessable=False,
    )
    with pytest.raises(PermissionError, match="was not approved"):
        await one_portfolio_review.run_portfolio_review(
            summary, user_id="synthetic-owner", consent_token="", check_current=AsyncMock()
        )


async def test_identical_concurrent_reviews_share_result_and_recheck_owner(monkeypatch):
    summary = one_portfolio_review.ReviewInput(
        allow_model_processing=True,
        position_count=0,
        top_positions=[],
        allocation=[],
        history_available=False,
        persona="exploring",
        horizon=None,
        loss_capacity=None,
        assessable=False,
    )
    started = asyncio.Event()
    finish = asyncio.Event()
    result = one_portfolio_review.PortfolioReview(
        score=None,
        takeaway="Details are limited.",
        reason="Information is missing.",
        next_step=None,
        advisor_reason="A review may help.",
    )

    async def generate(*args, **kwargs):
        started.set()
        await finish.wait()
        return result

    producer = AsyncMock(side_effect=generate)
    monkeypatch.setattr(one_portfolio_review, "_generate_review", producer)
    kwargs = {"user_id": "fixture-concurrent", "consent_token": "synthetic"}
    first_check = AsyncMock()
    second_check = AsyncMock()
    first = asyncio.create_task(
        one_portfolio_review.run_portfolio_review(
            summary,
            check_current=first_check,
            **kwargs,
        )
    )
    await asyncio.wait_for(started.wait(), timeout=2)
    second = asyncio.create_task(
        one_portfolio_review.run_portfolio_review(
            summary,
            check_current=second_check,
            **kwargs,
        )
    )
    await asyncio.sleep(0)
    finish.set()
    assert await asyncio.gather(first, second) == [result, result]
    producer.assert_awaited_once()
    assert first_check.await_count == 2
    second_check.assert_awaited_once()
    with pytest.raises(PermissionError):
        await one_portfolio_review.run_portfolio_review(
            summary,
            check_current=AsyncMock(side_effect=PermissionError),
            **kwargs,
        )
    producer.assert_awaited_once()
