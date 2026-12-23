# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unit tests for 10-zone goal playbooks, intake engine, UAT parity, and pod projection."""

from __future__ import annotations

from datetime import date
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.goal_intake_engine import (
    build_stages_from_playbook,
    detect_duplicate_active_goal,
    evaluate_health_safety_guard,
    is_memory_fact_stale,
    next_intake_step,
    normalize_weight_to_kg,
    resolve_goal_intent,
    validate_goal_stages,
)
from hushh_mcp.one_adk.goal_plan_proposal import (
    goal_conversation_enabled,
    goal_conversation_instruction,
    goal_plan_proposal_from_result,
    propose_goal_plan,
)
from hushh_mcp.one_adk.goal_playbooks import (
    BUYING_TEMPLATE,
    GOAL_ZONE_IDS,
    get_goal_playbook,
    list_goal_playbooks,
)
from hushh_mcp.services.pod_goals_projection import (
    GoalsProjectionValidationError,
    validate_goals_plan_payload,
)


def test_all_ten_zone_playbooks_are_versioned_and_complete():
    playbooks = list_goal_playbooks()
    assert len(playbooks) == 10
    assert [pb.zone_id for pb in playbooks] == list(GOAL_ZONE_IDS)
    for pb in playbooks:
        assert pb.version == "1.0"
        assert pb.questions
        assert 3 <= len(pb.stages) <= 5
        for question in pb.questions:
            assert 2 <= len(question.chips) <= 5
            assert "Skip - you decide" in question.chips


def test_goal_conversation_enabled_across_dev_uat_and_production(monkeypatch):
    typed = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    voice = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "voice"})

    for env in ("dev", "uat", "stage_dark", "production"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", env)
        monkeypatch.delenv("ONE_GOAL_CONVERSATION_ENABLED", raising=False)
        assert goal_conversation_enabled(typed.state.get) is True
        assert goal_conversation_enabled(voice.state.get) is False
        assert "3 to 5 clear stages" in goal_conversation_instruction(typed.state.get)

    monkeypatch.setenv("ONE_GOAL_CONVERSATION_ENABLED", "false")
    assert goal_conversation_enabled(typed.state.get) is False


def test_propose_goal_plan_supports_stages_and_buying_on_uat(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.delenv("ONE_GOAL_CONVERSATION_ENABLED", raising=False)
    typed = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})

    stages = build_stages_from_playbook(BUYING_TEMPLATE)
    proposal = propose_goal_plan(
        title="Buy an iPhone 16 Pro",
        outcome="Purchase the best-value variant within budget and store warranty",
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
    assert len(proposal["stages"]) == 4
    assert len(proposal["steps"]) == 8
    assert goal_plan_proposal_from_result(proposal) == proposal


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


def test_intake_engine_one_question_at_a_time_and_transition_to_preview():
    zone, kind = resolve_goal_intent(zone_id="money", goal_kind="buying")
    assert zone == "money" and kind == "buying"
    assert resolve_goal_intent(zone_id="mind") == ("mind", "general")
    assert resolve_goal_intent() == ("career", "general")

    step1 = next_intake_step(zone_id=zone, known_slots={}, goal_kind=kind, asked_count=0)
    assert step1["state"] == "asking"
    assert step1["slot"] == "budget"
    assert "Skip - you decide" in step1["chips"]

    step2 = next_intake_step(
        zone_id=zone,
        known_slots={"budget": "$1,000 to $1,500"},
        goal_kind=kind,
        asked_count=1,
    )
    assert step2["state"] == "asking"
    assert step2["slot"] == "priority"

    step3 = next_intake_step(
        zone_id=zone,
        known_slots={"budget": "$1,000 to $1,500", "priority": "Best value"},
        goal_kind=kind,
        asked_count=2,
    )
    assert step3["state"] == "review_preview"
    assert len(step3["stages"]) == 4


def test_unit_normalization_stale_memory_safety_and_duplicate_detection():
    assert normalize_weight_to_kg(176.4, "lbs") == 80.0
    assert normalize_weight_to_kg(72.5, "kg") == 72.5

    today = date(2026, 12, 23)
    assert is_memory_fact_stale("2026-12-10", today) is False
    assert is_memory_fact_stale("2026-11-01", today) is True

    unsafe = evaluate_health_safety_guard(baseline_kg=90.0, target_kg=78.0, weeks=4)
    assert unsafe["safe"] is False
    assert "sustainable pace" in unsafe["warning"]
    safe = evaluate_health_safety_guard(baseline_kg=80.0, target_kg=76.0, weeks=8)
    assert safe["safe"] is True

    dup = detect_duplicate_active_goal(
        "Buy an iPhone 16",
        [
            {"id": "g1", "title": "Buy an iPhone 16", "status": "active"},
            {"id": "g2", "title": "Run a 5K", "status": "completed"},
        ],
    )
    assert dup is not None and dup["id"] == "g1"
    assert (
        detect_duplicate_active_goal(
            "Run a 5K", [{"id": "g2", "title": "Run a 5K", "status": "completed"}]
        )
        is None
    )

    # Validate stage cap (max 15 total steps across up to 5 stages)
    valid_stages = build_stages_from_playbook(get_goal_playbook("health"))
    assert validate_goal_stages(valid_stages) is not None
    assert validate_goal_stages([]) is None


def test_pod_goals_projection_accepts_optional_zone_fields_and_rejects_secrets():
    payload = validate_goals_plan_payload(
        {
            "goals": [
                {
                    "id": "goal-1",
                    "title": "Buy an iPhone",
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
