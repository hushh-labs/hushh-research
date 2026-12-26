# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unit tests for dev-only conversational goal proposals, stage validation, and pod grounding."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.goal_plan_proposal import (
    GOAL_ZONE_IDS,
    goal_conversation_enabled,
    goal_conversation_instruction,
    goal_plan_proposal_from_result,
    propose_goal_plan,
    validate_goal_stages,
)
from hushh_mcp.services.pod_goals_projection import (
    GoalsProjectionValidationError,
    format_pod_goals_grounding,
    validate_goals_plan_payload,
)


def test_goal_zone_ids_has_ten_canonical_zones():
    assert len(GOAL_ZONE_IDS) == 10
    assert GOAL_ZONE_IDS == (
        "health",
        "career",
        "money",
        "learning",
        "relationships",
        "family",
        "travel",
        "home",
        "creativity",
        "mind",
    )


def test_goal_conversation_follows_scheduled_delivery_and_its_off_switch(monkeypatch):
    switch = "HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED"
    monkeypatch.delenv(switch, raising=False)
    typed = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    voice = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "voice"})

    for env in ("dev", "uat"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", env)
        assert goal_conversation_enabled(typed.state.get) is True
        assert goal_conversation_enabled(voice.state.get) is False
        assert "planning-in-chat.md" in goal_conversation_instruction(typed.state.get)
        monkeypatch.setenv(switch, "0")
        assert goal_conversation_enabled(typed.state.get) is False
        monkeypatch.delenv(switch)

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    monkeypatch.setenv(switch, "1")
    assert goal_conversation_enabled(typed.state.get) is True
    assert goal_conversation_enabled(voice.state.get) is False
    monkeypatch.delenv(switch)

    for env in ("stage_dark", "production", "prod", ""):
        if env:
            monkeypatch.setenv("HUSHH_DEPLOY_ENV", env)
        else:
            monkeypatch.delenv("HUSHH_DEPLOY_ENV", raising=False)
        assert goal_conversation_enabled(typed.state.get) is False
        assert goal_conversation_instruction(typed.state.get) == ""


def test_propose_goal_plan_supports_stages_and_rejects_invalid_inputs(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    typed = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})

    stages = [
        {
            "name": "Pick the right model",
            "timing": "Day 1 to 2",
            "steps": [{"title": "Shortlist top 2 models", "owner": "one"}],
        },
        {
            "name": "Compare prices",
            "timing": "Day 2 to 4",
            "steps": [{"title": "Check retail price", "owner": "user"}],
        },
    ]
    proposal = propose_goal_plan(
        title="Buy a new phone",
        outcome="Purchase the best-value variant within budget",
        steps=[],
        category="Money",
        tool_context=typed,
        stages=stages,
        zone_id="money",
        mode="project",
        goal_kind="buying",
    )

    assert proposal["status"] == "proposal_ready"
    assert proposal["goal_kind"] == "buying"
    assert proposal["zone_id"] == "money"
    assert proposal["mode"] == "project"
    assert len(proposal["stages"]) == 2
    assert len(proposal["steps"]) == 2
    assert goal_plan_proposal_from_result(proposal) == proposal

    # Live model, 2026-12-25: a time zone came as the zone, and the owner lost the draft.
    unknown = propose_goal_plan(
        title="Finish my project",
        outcome="The project is done",
        steps=["List what is left"],
        tool_context=typed,
        zone_id="Asia/Kolkata",
        mode="fast",
        goal_kind="work",
        stages=[],
    )
    assert unknown["status"] == "proposal_ready"
    assert not {"zone_id", "mode", "goal_kind", "stages"} & unknown.keys()
    assert goal_plan_proposal_from_result(unknown) == unknown
    assert (
        propose_goal_plan(
            title="Invalid stages",
            outcome="Should reject",
            steps=[],
            tool_context=typed,
            stages=[],
        )["status"]
        == "invalid_proposal"
    )
    assert validate_goal_stages([]) is None
    assert validate_goal_stages(stages) is not None
    assert (
        validate_goal_stages(
            [
                {
                    "name": "Bad date",
                    "timing": "",
                    "steps": [{"title": "Step", "owner": "user", "due_date": "2027-02-29"}],
                }
            ]
        )
        is None
    )


def test_propose_goal_plan_preserves_legacy_shape_when_extensions_omitted():
    legacy = propose_goal_plan("Plan launch", "Approval recorded", ["Draft agenda"])
    assert legacy == {
        "status": "proposal_ready",
        "type": "goals.plan",
        "title": "Plan launch",
        "outcome": "Approval recorded",
        "category": None,
        "steps": ["Draft agenda"],
    }


def test_pod_goals_projection_validates_zone_rejects_secrets_and_formats_grounding():
    payload = validate_goals_plan_payload(
        {
            "goals": [
                {
                    "id": "goal-1",
                    "title": "Save for a laptop",
                    "outcome": "Compare and buy on budget",
                    "zone_id": "money",
                    "kind": "goal",
                    "mode": "project",
                    "stages_summary": ["Pick model (0/2)", "Compare prices (0/2)"],
                }
            ],
            "tasks": [],
        }
    )
    assert payload.goals[0].zone_id == "money"
    assert payload.goals[0].stages_summary == ["Pick model (0/2)", "Compare prices (0/2)"]

    grounding = format_pod_goals_grounding(payload)
    assert grounding is not None
    assert "zone=money" in grounding
    assert "stages: Pick model (0/2), Compare prices (0/2)" in grounding

    with pytest.raises(GoalsProjectionValidationError):
        validate_goals_plan_payload(
            {
                "goals": [
                    {
                        "id": "goal-invalid-zone",
                        "title": "Bad zone",
                        "zone_id": "unknown_zone",
                    }
                ]
            }
        )

    with pytest.raises(GoalsProjectionValidationError):
        validate_goals_plan_payload(
            {
                "goals": [
                    {
                        "id": "goal-2",
                        "title": "Leak check",
                        "stages_summary": ["Use key sk-12345678901234567890123456"],
                    }
                ]
            }
        )


def test_pod_goals_projection_validates_calendar_dates_normalizes_newlines_and_omits_unset_v2():
    from hushh_mcp.services.pod_goals_projection import dump_projected_goal

    payload = validate_goals_plan_payload(
        {
            "goals": [
                {
                    "id": "goal-clean",
                    "title": "Read daily",
                    "stages_summary": ["Line one\nLine two\r\n  Line three"],
                }
            ],
            "tasks": [],
        }
    )
    assert payload.goals[0].stages_summary == ["Line one Line two Line three"]
    dumped = dump_projected_goal(payload.goals[0])
    assert "zone_id" not in dumped
    assert "kind" not in dumped
    assert "parent_goal_id" not in dumped
    assert "mode" not in dumped
    assert dumped["stages_summary"] == ["Line one Line two Line three"]

    grounding = format_pod_goals_grounding(payload)
    assert grounding is not None
    assert "stages: Line one Line two Line three" in grounding

    with pytest.raises(GoalsProjectionValidationError):
        validate_goals_plan_payload(
            {
                "goals": [
                    {
                        "id": "goal-bad-date",
                        "title": "Bad leap day",
                        "target_date": "2027-02-29",
                    }
                ]
            }
        )
