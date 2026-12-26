# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Stream-level tests for Goals follow-up selection inside the Backend Semantic Boundary."""

from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk.follow_up_suggestions import FOLLOW_UP_TOOL_NAME
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission


async def _collect_frames(source_fn) -> bytes:
    frames = [
        frame
        async for frame in native_chat_frames(
            source_fn,
            owner_id="owner-1",
            conversation_id="conv-goals-boundary-test",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="goals-followup-boundary-test",
            announce_start=True,
        )
    ]
    return b"".join(frames)


@pytest.mark.asyncio
async def test_goals_clarification_workspace_and_direct_save_omit_synthetic_chips() -> None:
    cases = [
        (
            "propose_goal_plan",
            {
                "status": "proposal_ready",
                "title": "Save for a watch",
                "clarification": {
                    "question": "What is your monthly budget?",
                    "answers": ["5k", "10k"],
                },
            },
            "What budget works best for this watch?",
        ),
        (
            "review_saved_goal_workspace",
            {
                "status": "workspace_requested",
                "type": "goals.workspace",
                "workspace": {"target": "task", "intent": "view", "query": ""},
            },
            "Here are your saved tasks.",
        ),
        (
            "propose_goal_plan",
            {
                "status": "save_requested",
                "type": "goals.direct_save",
                "title": "Run a 5K",
            },
            "Saving your 5K goal now.",
        ),
    ]
    for idx, (tool_name, response_payload, reply_text) in enumerate(cases):

        async def source(tn=tool_name, payload=response_payload, text=reply_text, i=idx):
            yield Event(
                id=f"r-{i}",
                invocation_id=f"inv-{i}",
                author="one",
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part(
                            function_response=genai_types.FunctionResponse(
                                id=f"c-{i}",
                                name=tn,
                                response=payload,
                            )
                        )
                    ],
                ),
            )
            yield Event(
                id=f"a-{i}",
                invocation_id=f"inv-{i}",
                author="one",
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part(text=text)],
                ),
            )

        joined = await _collect_frames(source)
        assert b"suggest_follow_ups" not in joined


@pytest.mark.asyncio
async def test_multilingual_intentional_omission_emits_zero_english_chips() -> None:
    async def source():
        yield Event(
            id="r-es",
            invocation_id="inv-es",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c-es",
                            name="propose_goal_plan",
                            response={"status": "proposal_ready", "title": "Ahorrar para un reloj"},
                        )
                    )
                ],
            ),
        )
        yield Event(
            id="a-es",
            invocation_id="inv-es",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Intentelo de nuevo con tu fecha objetivo.")],
            ),
        )

    joined = await _collect_frames(source)
    assert b"suggest_follow_ups" not in joined
    assert b"Adjust the timeline" not in joined


@pytest.mark.asyncio
async def test_explicit_model_authored_localized_goal_follow_ups_are_preserved() -> None:
    async def source():
        yield Event(
            id="r-loc",
            invocation_id="inv-loc",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c-loc-1",
                            name="propose_goal_plan",
                            response={"status": "proposal_ready", "title": "Ahorrar para un reloj"},
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c-loc-2",
                            name=FOLLOW_UP_TOOL_NAME,
                            response={
                                "status": "shown",
                                "suggestions": ["Ajustar la fecha", "Agregar otro paso"],
                            },
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a-loc",
            invocation_id="inv-loc",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Aqui tienes tu plan de ahorro.")],
            ),
        )

    joined = await _collect_frames(source)
    assert b"Ajustar la fecha" in joined
    assert b"Agregar otro paso" in joined


@pytest.mark.asyncio
async def test_mixed_location_and_goals_turn_suppresses_single_domain_location_chips() -> None:
    async def source():
        yield Event(
            id="r-mix",
            invocation_id="inv-mix",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c-mix-1",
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
                            id="c-mix-2",
                            name="propose_goal_plan",
                            response={"status": "proposal_ready", "title": "Evening walk"},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a-mix",
            invocation_id="inv-mix",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Location is all clear and your walk plan is ready.")],
            ),
        )

    joined = await _collect_frames(source)
    assert b"Share my location" not in joined


@pytest.mark.asyncio
async def test_ignored_follow_up_call_preserves_shared_dev_fallback_gate() -> None:
    async def source():
        yield Event(
            id="r-ign",
            invocation_id="inv-ign",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c-ign-1",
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
                            id="c-ign-2",
                            name=FOLLOW_UP_TOOL_NAME,
                            response={"status": "ignored", "suggestions": []},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a-ign",
            invocation_id="inv-ign",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="No one currently has your live location.")],
            ),
        )

    joined = await _collect_frames(source)
    assert b"Share my location" in joined
