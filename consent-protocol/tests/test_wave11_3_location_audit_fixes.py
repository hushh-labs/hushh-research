"""Wave 11.3 backend regression tests for full 72-row UAT re-audit fixes."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from hushh_mcp.one_adk import action_tools, messages_circle_tools
from hushh_mcp.one_adk.follow_up_suggestions import synthesize_location_follow_ups
from hushh_mcp.one_adk.native_chat_stream import _extract_location_follow_up_meta


def _ctx(user_id: str = "owner_1") -> SimpleNamespace:
    return SimpleNamespace(state={"user_id": user_id})


@pytest.mark.asyncio
async def test_row8_empty_circle_message_returns_add_members_guidance() -> None:
    fake_circles = [
        {
            "circleId": "circle_empty_1",
            "name": "Neelesh's Circle",
            "kind": "family",
            "role": "owner",
            "members": [
                {"displayName": "Neelesh Meena", "role": "owner", "isSelf": True},
            ],
        }
    ]
    with (
        patch.object(
            messages_circle_tools,
            "_admit_owner",
            return_value=("owner_1", None),
        ),
        patch.object(
            messages_circle_tools,
            "_load_circle_chat_state",
            new=AsyncMock(return_value={"circles": fake_circles}),
        ),
        patch.object(
            messages_circle_tools,
            "verified_circle_rosters",
            return_value=fake_circles,
        ),
    ):
        result = await messages_circle_tools.propose_send_circle_message(
            circle_name="Neelesh's Circle",
            body="I reached home",
            tool_context=_ctx(),
        )

    assert result["status"] == "unavailable"
    assert result["code"] == "CIRCLE_EMPTY"
    assert result["sent"] is False
    assert "/one/connect?tab=circles" in result["message"]
    assert "other members" in result["message"].lower()


@pytest.mark.asyncio
async def test_row65_duplicate_trusted_circle_returns_owned_and_both_rosters() -> None:
    fake_circles = [
        {
            "circleId": "c_joined",
            "name": "Trusted",
            "kind": "trusted",
            "role": "member",
            "members": [
                {"displayName": "Ankit", "role": "owner", "relationship": "connected"},
                {
                    "displayName": "Neelesh",
                    "role": "member",
                    "relationship": "self",
                    "isSelf": True,
                },
            ],
        },
        {
            "circleId": "c_owned",
            "name": "Trusted",
            "kind": "trusted",
            "role": "owner",
            "members": [
                {"displayName": "Neelesh", "role": "owner", "relationship": "self", "isSelf": True},
                {"displayName": "hushh Social", "role": "member", "relationship": "connected"},
            ],
        },
    ]
    with (
        patch.object(
            action_tools,
            "_information_read_user_id",
            new=AsyncMock(return_value=("owner_1", None)),
        ),
        patch.object(
            action_tools,
            "_pod_circle_chat_state",
            new=AsyncMock(return_value={"circles": fake_circles}),
        ),
        patch(
            "hushh_mcp.one_adk.messages_circle_tools.verified_circle_rosters",
            return_value=fake_circles,
        ),
    ):
        both = await action_tools.get_location_circle_members("Trusted", _ctx())
        owned = await action_tools.get_location_circle_members("the Trusted circle I own", _ctx())

    assert both["status"] == "ok"
    assert both["circle"]["role"] == "owner"
    assert "hushh Social" in both["memberLabels"]
    assert len(both["matchingCircles"]) == 2

    assert owned["status"] == "ok"
    assert owned["circle"]["role"] == "owner"
    assert "matchingCircles" not in owned
    assert "hushh Social" in owned["memberLabels"]


def test_stale_follow_up_chips_suppressed_when_zero_shares_or_checkins() -> None:
    chips_stopped = synthesize_location_follow_ups(
        ["get_my_location_live_summary"],
        answer_text="Yes, both are stopped and withdrawn.",
        location_meta={"all_clear": True, "has_active_outgoing_shares": False},
    )
    assert all("stop sharing" not in chip.lower() for chip in chips_stopped)

    meta_no_checkin = _extract_location_follow_up_meta(
        "get_location_checkin_history",
        {"activeCheckIn": None, "history": []},
    )
    assert meta_no_checkin == {"has_active_checkin": False}
    chips_checkin = synthesize_location_follow_ups(
        ["get_location_checkin_history"],
        answer_text="You have no active check-ins right now.",
        location_meta=meta_no_checkin,
    )
    assert all("check out" not in chip.lower() for chip in chips_checkin)
