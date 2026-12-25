# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for deterministic Goals follow-up chip synthesis."""

from hushh_mcp.one_adk.follow_up_suggestions import (
    GOAL_FOLLOW_UP_TOOL_NAMES,
    synthesize_goals_follow_ups,
)


def test_synthesize_goals_follow_ups_for_plan_and_workspace() -> None:
    plan_chips = synthesize_goals_follow_ups(
        ["propose_goal_plan"],
        answer_text="I put together a 3-stage plan for your watch savings goal.",
    )
    assert plan_chips == ["Adjust the timeline", "Add another step"]

    workspace_chips = synthesize_goals_follow_ups(
        ["review_saved_goal_workspace"],
        answer_text="Here is your active watch savings goal.",
    )
    assert workspace_chips == ["Add a step to this goal", "Show my active goals"]

    app_goal_chips = synthesize_goals_follow_ups(
        ["start_app_goal"],
        answer_text="Opened your guided goal flow.",
    )
    assert app_goal_chips == ["Show my active goals", "Adjust the timeline"]


def test_synthesize_goals_follow_ups_skips_errors_and_empty_answers() -> None:
    assert "propose_goal_plan" in GOAL_FOLLOW_UP_TOOL_NAMES
    assert synthesize_goals_follow_ups(["propose_goal_plan"], answer_text="") == []
    assert (
        synthesize_goals_follow_ups(
            ["propose_goal_plan"],
            answer_text="Goals are temporarily unavailable right now.",
        )
        == []
    )
