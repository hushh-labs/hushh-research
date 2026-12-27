# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression suite for unified Tasks/Reminders ownership and plain-human memory craft (#11047 / #10800)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.one_adk import prompt_kernel, tasks_feed_tools
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills
from hushh_mcp.one_adk.state_keys import STATE_USER_ID


def _typed_ctx(owner: str = "owner-1") -> SimpleNamespace:
    return SimpleNamespace(
        user_id=owner,
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: owner,
        },
    )


@pytest.mark.asyncio
async def test_list_tasks_open_includes_both_open_personal_tasks_and_active_scheduled_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = tasks_feed_tools.InMemoryPodTasksStore()
    ctx = _typed_ctx("owner-1")

    async def _fake_scheduled(owner_id: str) -> list[dict[str, Any]]:
        assert owner_id == "owner-1"
        return [
            {
                "schedule_id": "sched_active",
                "title": "Daily morning brief",
                "state": "scheduled",
                "repeat": "daily",
                "next_run_at": "2026-12-22T08:00:00Z",
            },
            {
                "schedule_id": "sched_cancelled",
                "title": "Old reminder",
                "state": "cancelled",
                "repeat": "once",
                "next_run_at": None,
            },
        ]

    monkeypatch.setattr(tasks_feed_tools, "_optional_scheduled_tasks", _fake_scheduled)

    with tasks_feed_tools.pod_tasks_feed_scope(tasks_port=store):
        created = await tasks_feed_tools.create_task(
            "Buy birthday gift",
            ctx,
            due_at="2026-12-26",
            priority="high",
        )
        task_id = created["task"]["task_id"]

        listed_open = await tasks_feed_tools.list_tasks(ctx, status="open")
        assert [row["task_id"] for row in listed_open["tasks"]] == [task_id]
        assert [row["schedule_id"] for row in listed_open["scheduled_tasks"]] == ["sched_active"]

        listed_all = await tasks_feed_tools.list_tasks(ctx, status="all")
        assert len(listed_all["scheduled_tasks"]) == 2

        completed = await tasks_feed_tools.complete_task(task_id, ctx, completed=True)
        assert completed["directive"]["payload"]["title"] == "Buy birthday gift"

        # propose_remove_task resolves both by exact task_id and unique case-insensitive title fallback.
        proposal_by_title = await tasks_feed_tools.propose_remove_task(
            "buy birthday gift", ctx, reason="No longer needed"
        )
        assert proposal_by_title["status"] == "confirmation_required"
        assert proposal_by_title["task_id"] == task_id
        assert proposal_by_title["title"] == "Buy birthday gift"


def test_memory_and_tasks_skills_enforce_plain_human_craft_and_reminder_distinction() -> None:
    skills = {skill.name: skill.instructions for skill in load_one_domain_skills()}

    goals = skills["goals-and-schedules"]
    assert len(goals) <= 6_500
    assert "\u2014" not in goals and "\u2013" not in goals
    assert "Personal Reminders and To-Dos" in goals
    assert "create_task" in goals
    assert "propose_pod_schedule" in goals
    assert 'list_tasks(status="all")' in goals
    assert "propose_remove_task" in goals

    memory = skills["vault-memory-and-secrets"]
    assert len(memory) <= 6_500
    assert "\u2014" not in memory and "\u2013" not in memory
    assert "Plain-human memory craft" in memory
    assert "Hinglish" in memory
    assert "Noted" in memory
    assert "your notes say" in memory
    assert "What do you remember about X?" in memory
    assert "fall back to searching Gmail right after a forget" in memory
    assert "Who is X?" in memory
    assert "separate opt-in step" in memory
    assert "create_task" in memory

    assert "\u2014" not in prompt_kernel.SINGLE_MEMORY_GROUNDING_RULE
    assert "\u2013" not in prompt_kernel.SINGLE_MEMORY_GROUNDING_RULE
    assert "Hinglish" in prompt_kernel.SINGLE_MEMORY_GROUNDING_RULE
    assert "your notes say" in prompt_kernel.SINGLE_MEMORY_GROUNDING_RULE
