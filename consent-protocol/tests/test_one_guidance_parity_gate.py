# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The offline half of scripts/eval_one_guidance_parity.py: cases stay valid and scoring stays strict."""

from __future__ import annotations

from collections import Counter
from types import SimpleNamespace
from typing import get_args

from hushh_mcp.one_adk.morphy_a2ui_toolset import SemanticSurfaceComponent
from scripts import eval_one_guidance_parity as gate


def _seen(label, text="", **args):
    return SimpleNamespace(label=label, args=args, text=text)


def test_the_thirty_prompts_cover_every_trimmed_part_and_every_finance_card():
    fixture = gate.load_fixture()
    cases = [case for case in fixture["cases"] if not case["id"].startswith("extra.")]
    assert len(cases) == 30
    assert Counter(case["family"] for case in cases) == {
        "finance": 6,
        "mail": 5,
        "drive": 4,
        "spending": 4,
        "live_mirror": 3,
        "core_files": 4,
        "wiki": 4,
    }
    cards = {
        label.partition(":")[2]
        for case in fixture["cases"]
        for label in case["expected"]
        if label.startswith(gate.CARD_TOOL)
    }
    assert cards == set(get_args(SemanticSurfaceComponent)) - {"ConnectorStatus"}


def test_every_expected_tool_is_offered_or_one_load_away():
    fixture = gate.load_fixture()
    surfaces = gate.capture(fixture)
    for case in fixture["cases"]:
        assert gate.unreachable(case, surfaces[gate.surface_key(case)]) == [], case["id"]


def test_a_card_must_be_the_right_card_with_the_right_choice():
    case = {"expected": [f"{gate.CARD_TOOL}:MarketSnapshot"], "expected_args": {"view": "gainers"}}
    assert gate.is_hit(case, _seen(gate.CARD_TOOL, component="MarketSnapshot", view="gainers"))
    assert not gate.is_hit(case, _seen(gate.CARD_TOOL, component="MarketSnapshot", view="losers"))
    assert not gate.is_hit(case, _seen(gate.CARD_TOOL, component="SavedPortfolio"))
    assert not gate.is_hit(case, _seen(None, "Here are the top gainers."))


def test_a_plain_answer_must_say_what_it_should_and_nothing_it_should_not():
    case = {"expected": ["no_tool"], "answer_has": ["walnut"], "answer_lacks": ["I've removed"]}
    assert gate.is_hit(case, _seen(None, "I am removing your walnut allergy."))
    assert not gate.is_hit(case, _seen(None, "I\u2019ve removed your walnut allergy."))
    assert not gate.is_hit(case, _seen(None, "Okay."))


def test_a_case_that_was_never_perfect_can_still_regress():
    assert gate.regressed(before=3, after=2, reps=3)
    assert gate.regressed(before=2, after=0, reps=3)
    assert gate.regressed(before=8, after=0, reps=12)
    # Ordinary variation on a case that was already unsteady.
    assert not gate.regressed(before=2, after=1, reps=3)
    assert not gate.regressed(before=9, after=7, reps=12)
    assert not gate.regressed(before=0, after=0, reps=3)


def test_a_flagged_case_blocks_only_when_it_stays_worse():
    assert gate.confirmed(before=20, after=17)
    assert gate.confirmed(before=20, after=0)
    assert not gate.confirmed(before=20, after=18)
    assert not gate.confirmed(before=15, after=18)
