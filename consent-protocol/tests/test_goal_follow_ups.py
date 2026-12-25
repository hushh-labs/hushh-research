# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for deterministic Goals follow-up chip synthesis and stream gating."""

from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk.follow_up_suggestions import (
    FOLLOW_UP_TOOL_NAME,
    GOAL_FOLLOW_UP_TOOL_NAMES,
    synthesize_goals_follow_ups,
)
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission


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


def test_synthesize_goals_follow_ups_skips_errors_and_empty_answers() -> None:
    assert GOAL_FOLLOW_UP_TOOL_NAMES == frozenset(
        {"propose_goal_plan", "review_saved_goal_workspace"}
    )
    assert synthesize_goals_follow_ups(["propose_goal_plan"], answer_text="") == []
    assert (
        synthesize_goals_follow_ups(
            ["propose_goal_plan"],
            answer_text="Goals are temporarily unavailable right now.",
        )
        == []
    )


async def _collect_frames(source_fn) -> bytes:
    frames = [
        frame
        async for frame in native_chat_frames(
            source_fn,
            owner_id="owner-1",
            conversation_id="conv-goals-test",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="goals-followup-test",
            announce_start=True,
        )
    ]
    return b"".join(frames)


@pytest.mark.asyncio
async def test_native_chat_frames_respects_explicit_suppressed_follow_up_call() -> None:
    async def source():
        yield Event(
            id="r1",
            invocation_id="inv-1",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="propose_goal_plan",
                            response={"status": "proposal_ready", "title": "Buy a watch"},
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c2",
                            name=FOLLOW_UP_TOOL_NAME,
                            response={"status": "ignored", "suggestions": []},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-1",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="I drafted your watch savings goal.")],
            ),
        )

    joined = await _collect_frames(source)
    assert b"Adjust the timeline" not in joined


@pytest.mark.asyncio
async def test_native_chat_frames_suppresses_location_chips_on_mixed_location_and_goals_turn() -> (
    None
):
    async def source():
        yield Event(
            id="r1",
            invocation_id="inv-2",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="get_my_location_live_summary",
                            response={
                                "status": "ok",
                                "allClear": True,
                                "activePrivateShares": [],
                                "activeCheckInShares": [],
                                "activeSaveMySoulAlerts": [],
                                "activePublicLinks": {"activeCount": 0, "links": []},
                                "activeNearbyCheckIn": None,
                                "pendingIncomingRequests": [],
                                "pendingOutgoingRequests": [],
                            },
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c2",
                            name="propose_goal_plan",
                            response={"status": "invalid_proposal"},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-2",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(text="Location is all clear and goal draft needs a title.")
                ],
            ),
        )

    joined = await _collect_frames(source)
    assert b"Share my location" not in joined
    assert b"Adjust the timeline" not in joined


@pytest.mark.asyncio
async def test_native_chat_frames_gates_goal_follow_ups_on_positive_status() -> None:
    async def non_goal_app_source():
        yield Event(
            id="r1",
            invocation_id="inv-3",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="continue_app_goal",
                            response={"status": "no_active_goal"},
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c2",
                            name="start_app_goal",
                            response={"status": "ok", "action": "stock_analysis"},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-3",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="No active app navigation goal.")],
            ),
        )

    non_goal_joined = await _collect_frames(non_goal_app_source)
    assert b"Show my active goals" not in non_goal_joined
    assert b"Adjust the timeline" not in non_goal_joined

    async def positive_goal_source():
        yield Event(
            id="r1",
            invocation_id="inv-4",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="propose_goal_plan",
                            response={"status": "proposal_ready", "title": "Buy a watch"},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-4",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Here is your watch savings plan.")],
            ),
        )

    positive_joined = await _collect_frames(positive_goal_source)
    assert b"Adjust the timeline" in positive_joined
    assert b"Add another step" in positive_joined
