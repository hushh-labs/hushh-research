"""Per-turn model cost uses the Vertex list price of the model that ran.

The fixtures are fixed usage counters; the expected values are computed by hand
from the published Vertex AI standard-tier, global-endpoint prices (USD per 1M
tokens, prompts up to 200K tokens) read on 2026-12-18 from
https://cloud.google.com/vertex-ai/generative-ai/pricing.
"""

from __future__ import annotations

from datetime import date

import pytest

from hushh_mcp.one_adk.agui_turn_timing import _estimate_turn_cost_usd

# A representative first call after tool scoping (#11298): 12,380 prompt tokens.
_USAGE = {
    "prompt_tokens": 12_380,
    "cached_tokens": 8_000,
    "output_tokens": 400,
    "thoughts_tokens": 600,
}


def test_fleet_chat_model_uses_gemini_4_hydrogen_list_price() -> None:
    # 4,380 uncached * $1.50 + 8,000 cached * $0.075 + 1,000 out+think * $7.50
    expected = (4_380 * 1.50 + 8_000 * 0.075 + 1_000 * 7.50) / 1_000_000
    assert _estimate_turn_cost_usd(model_id="gemini-4-hydrogen", **_USAGE) == round(expected, 6)


def test_versioned_model_id_matches_its_family_price() -> None:
    assert _estimate_turn_cost_usd(
        model_id="gemini-4-hydrogen-001", **_USAGE
    ) == _estimate_turn_cost_usd(model_id="gemini-4-hydrogen", **_USAGE)


@pytest.mark.parametrize(
    ("model_id", "input_per_m", "cached_per_m", "output_per_m"),
    [
        ("gemini-4-neon", 3.00, 0.15, 15.00),
        ("gemini-4-carbon", 4.00, 0.20, 20.00),
        ("gemini-3.1-pro-preview", 2.00, 0.20, 12.00),
        ("gemini-3.1-flash-lite", 0.25, 0.025, 1.50),
    ],
)
def test_other_admitted_models_use_their_list_price(
    model_id: str, input_per_m: float, cached_per_m: float, output_per_m: float
) -> None:
    expected = (4_380 * input_per_m + 8_000 * cached_per_m + 1_000 * output_per_m) / 1_000_000
    assert _estimate_turn_cost_usd(model_id=model_id, **_USAGE) == round(expected, 6)


def test_flash_3x_introductory_price_ends_on_1_january_2027() -> None:
    intro = (4_380 * 0.75 + 8_000 * 0.075 + 1_000 * 3.75) / 1_000_000
    standard = (4_380 * 1.50 + 8_000 * 0.15 + 1_000 * 7.50) / 1_000_000
    for model_id in ("gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"):
        assert _estimate_turn_cost_usd(model_id=model_id, on=date(2026, 12, 31), **_USAGE) == round(
            intro, 6
        )
        assert _estimate_turn_cost_usd(model_id=model_id, on=date(2027, 1, 1), **_USAGE) == round(
            standard, 6
        )


def test_unknown_model_is_priced_as_the_fleet_default_not_a_cheaper_tier() -> None:
    hydrogen = _estimate_turn_cost_usd(model_id="gemini-4-hydrogen", **_USAGE)
    assert _estimate_turn_cost_usd(model_id="unavailable", **_USAGE) == hydrogen
    assert _estimate_turn_cost_usd(model_id="", **_USAGE) == hydrogen


def test_cached_tokens_never_exceed_prompt_tokens() -> None:
    cost = _estimate_turn_cost_usd(
        model_id="gemini-4-hydrogen",
        prompt_tokens=1_000,
        cached_tokens=5_000,
        output_tokens=0,
        thoughts_tokens=0,
    )
    assert cost == round(1_000 * 0.075 / 1_000_000, 6)


def test_old_flash_rates_undercounted_the_fleet_model() -> None:
    """Regression anchor: the prior flat Flash rates ($0.30 / $0.03 / $2.50)."""
    old = (4_380 * 0.30 + 8_000 * 0.03 + 1_000 * 2.50) / 1_000_000
    new = _estimate_turn_cost_usd(model_id="gemini-4-hydrogen", **_USAGE)
    assert new / old > 3.5
