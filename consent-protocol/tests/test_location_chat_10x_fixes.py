"""Regression tests for One Chat Location 10x intelligence, checkout awareness, and latency fixes."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import action_tools, location_chat_proposal, search_answer
from hushh_mcp.services import pod_data_door
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService


def test_checkout_nearby_is_first_class_action_and_prompt_separates_it_from_check_in() -> None:
    """Checkout must route to checkout_nearby, never nearby_check_in."""
    assert "checkout_nearby" in location_chat_proposal.LOCATION_CHAT_TYPED_INSTRUCTION
    assert "NEVER call nearby_check_in" in location_chat_proposal.LOCATION_CHAT_TYPED_INSTRUCTION

    ctx = SimpleNamespace(state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True})
    result = location_chat_proposal.propose_location_action(
        action="checkout_nearby",
        tool_context=ctx,
    )
    assert result["status"] == location_chat_proposal.PROPOSAL_READY
    assert result["action"] == "checkout_nearby"
    assert result["conversation"] is True

    # Untargeted invariant: checkout_nearby must reject named people.
    invalid = location_chat_proposal.propose_location_action(
        action="checkout_nearby",
        people=["Neelesh"],
        tool_context=ctx,
    )
    assert invalid["status"] == "invalid_proposal"


@pytest.mark.parametrize(
    "action,kwargs",
    [
        ("share_live", {"terms_check": "as_requested"}),
        (
            "share_live",
            {"people": ["Neelesh"], "duration_hours": 1.0, "terms_check": "as_requested"},
        ),
        ("ask", {"people": ["Neelesh"], "terms_check": "as_requested"}),
        ("share_public", {"duration_hours": 1.0, "terms_check": "as_requested"}),
        ("pause_updates", {"duration_hours": 1.0}),
        ("sos_test", {}),
        ("stop", {"stop_all": True, "terms_check": "as_requested"}),
        ("checkout_nearby", {}),
        ("nearby_check_in", {}),
        ("view_self", {}),
    ],
)
def test_conversational_proposals_skip_redundant_post_tool_llm_summarization(
    monkeypatch: pytest.MonkeyPatch,
    action: str,
    kwargs: dict,
) -> None:
    """Sole conversational Location proposals skip the wasted 3-7s 2nd LLM turn."""
    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)
    ctx = SimpleNamespace(
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=object(),
    )
    out = location_chat_proposal.propose_location_action(
        action=action,  # type: ignore[arg-type]
        complete_turn=False,
        tool_context=ctx,
        **kwargs,
    )
    assert out["status"] == location_chat_proposal.PROPOSAL_READY
    assert ctx.actions.skip_summarization is True


def test_unsupported_terms_never_skips_summarization(monkeypatch: pytest.MonkeyPatch) -> None:
    """Restricted terms must still let the LLM explain the limitation in prose."""
    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)
    ctx = SimpleNamespace(
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=object(),
    )
    out = location_chat_proposal.propose_location_action(
        action="share_live",
        people=["Neelesh"],
        terms_check="other_restriction",
        tool_context=ctx,
    )
    assert out["status"] == "unsupported_terms"
    assert ctx.actions.skip_summarization is False


def test_checkin_history_summary_includes_active_nearby_presence_without_coordinates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Active nearby check-in must be visible to 'Am I checked in anywhere?' with zero coordinates."""
    now = datetime.now(timezone.utc)
    future_iso = (now + timedelta(minutes=56)).isoformat()
    checked_in_iso = (now - timedelta(minutes=4)).isoformat()

    class FakeNearbyService:
        def get_state(self, *, user_id: str) -> dict:
            assert user_id == "owner-1"
            return {
                "presence": {
                    "id": "secret-presence-uuid",
                    "status": "active",
                    "placeLabel": "Sukhdham enclave Rd",
                    "checkedInAt": checked_in_iso,
                    "expiresAt": future_iso,
                    "placeLat": 25.18,
                    "placeLng": 75.83,
                },
                "attendees": [],
            }

    monkeypatch.setattr(
        "hushh_mcp.services.one_location_nearby_presence_service.OneLocationNearbyPresenceService",
        FakeNearbyService,
    )
    svc = object.__new__(OneLocationAgentService)
    svc._execute_many = lambda *_args, **_kwargs: []  # type: ignore[method-assign]

    summary = svc.get_owner_checkin_history_summary(owner_user_id="owner-1", days=30)
    assert summary["isCheckedIn"] is True
    assert summary["activeCheckIn"] is not None
    assert summary["activeCheckIn"]["place"] == "Sukhdham enclave Rd"
    assert summary["activeCheckIn"]["remainingMinutes"] >= 55
    assert "placeLat" not in summary["activeCheckIn"]
    assert "placeLng" not in summary["activeCheckIn"]
    assert "id" not in summary["activeCheckIn"]
    assert summary["totalCount"] == 1
    assert summary["byPlace"]["Sukhdham enclave Rd"] == 1

    # Verify pod_data_door projects activeCheckIn safely with zero coordinates.
    projected = pod_data_door.project_location_summary_state(
        {
            "eligible": {"people": [], "circles": []},
            "sharingHistory": {"days": 30, "entries": []},
            "checkinHistory": summary,
            "lastSos": {"hasSosHistory": False, "recipients": []},
            "publicLinks": {"links": []},
            "setupStatus": {"sharingState": "on", "precision": "precise"},
            "incomingShares": {"activeShares": [], "expiredShares": []},
        }
    )
    ch = projected["checkinHistory"]
    assert ch["isCheckedIn"] is True
    assert ch["activeCheckIn"]["place"] == "Sukhdham enclave Rd"
    assert "placeLat" not in ch["activeCheckIn"]


@pytest.mark.asyncio
async def test_get_location_checkin_history_tool_reports_live_and_expired_nearby_checkins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """action_tools.get_location_checkin_history filters expired check-ins and formats remainingLabel."""
    now = datetime.now(timezone.utc)
    future_iso = (now + timedelta(minutes=42)).isoformat()
    expired_iso = (now - timedelta(minutes=5)).isoformat()

    async def fake_user_id(_ctx):
        return "owner-1", None

    monkeypatch.setattr(action_tools, "_information_read_user_id", fake_user_id)

    async def fake_pod_live(_uid: str):
        return {
            "checkinHistory": {
                "days": 30,
                "isCheckedIn": True,
                "activeCheckIn": {
                    "active": True,
                    "place": "Sukhdham enclave Rd",
                    "checkedInAt": now.isoformat(),
                    "expiresAt": future_iso,
                    "remainingMinutes": 42,
                    "kind": "nearby",
                },
                "entries": [
                    {
                        "place": "Sukhdham enclave Rd",
                        "recipientLabel": "Nearby check-in",
                        "createdAt": now.isoformat(),
                    }
                ],
            }
        }

    monkeypatch.setattr(action_tools, "_pod_location_summary_state", fake_pod_live)
    live_res = await action_tools.get_location_checkin_history(SimpleNamespace(state={}), days=30)
    assert live_res["status"] == "ok"
    assert live_res["isCheckedIn"] is True
    assert live_res["activeCheckIn"]["place"] == "Sukhdham enclave Rd"
    assert "left" in live_res["activeCheckIn"]["remainingLabel"]

    async def fake_pod_expired(_uid: str):
        return {
            "checkinHistory": {
                "days": 30,
                "isCheckedIn": True,
                "activeCheckIn": {
                    "active": True,
                    "place": "Old Venue",
                    "checkedInAt": expired_iso,
                    "expiresAt": expired_iso,
                    "remainingMinutes": 10,
                    "kind": "nearby",
                },
                "entries": [],
            }
        }

    monkeypatch.setattr(action_tools, "_pod_location_summary_state", fake_pod_expired)
    exp_res = await action_tools.get_location_checkin_history(SimpleNamespace(state={}), days=30)
    assert exp_res["status"] == "ok"
    assert exp_res["isCheckedIn"] is False
    assert exp_res["activeCheckIn"] is None


def test_checkin_history_summary_ignores_expired_nearby_presence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An unswept nearby presence row whose expiresAt is in the past must NOT report isCheckedIn=True."""
    now = datetime.now(timezone.utc)
    past_iso = (now - timedelta(minutes=10)).isoformat()

    class FakeExpiredNearbyService:
        def get_state(self, *, user_id: str) -> dict:
            assert user_id == "owner-1"
            return {
                "presence": {
                    "status": "active",
                    "placeLabel": "Expired Cafe",
                    "checkedInAt": (now - timedelta(minutes=70)).isoformat(),
                    "expiresAt": past_iso,
                },
                "attendees": [],
            }

    monkeypatch.setattr(
        "hushh_mcp.services.one_location_nearby_presence_service.OneLocationNearbyPresenceService",
        FakeExpiredNearbyService,
    )
    svc = object.__new__(OneLocationAgentService)
    svc._execute_many = lambda *_args, **_kwargs: []  # type: ignore[method-assign]

    summary = svc.get_owner_checkin_history_summary(owner_user_id="owner-1", days=30)
    assert summary["isCheckedIn"] is False
    assert summary["activeCheckIn"] is None
    assert summary["totalCount"] == 0
    assert summary["entries"] == []


def test_peer_unavailable_uses_circle_aware_message_for_circle_errors() -> None:
    """Circle eligibility 403 errors must never call a Circle a 'person'."""
    from hushh_mcp.services.location_chat_plans import _peer_unavailable

    person_err = _peer_unavailable()
    assert person_err.status_code == 403
    assert person_err.code == "LOCATION_RECIPIENT_NOT_CONNECTED"
    assert "person" in person_err.message.lower()

    circle_err = _peer_unavailable(for_circle=True)
    assert circle_err.status_code == 403
    assert circle_err.code == "LOCATION_RECIPIENT_NOT_CONNECTED"
    assert "circle" in circle_err.message.lower()
    assert "person" not in circle_err.message.lower()


def test_nearby_check_in_accepts_place_and_duration_without_private_check_in_prompt() -> None:
    """Check-in in chat is always GPS-grounded nearby_check_in (no private check-in)."""
    ctx = SimpleNamespace(state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True})
    ok = location_chat_proposal.propose_location_action(
        action="nearby_check_in",
        check_in_place="Taj Hotel",
        duration_hours=0.5,
        tool_context=ctx,
    )
    assert ok["status"] == location_chat_proposal.PROPOSAL_READY
    assert ok["action"] == "nearby_check_in"
    assert ok["checkInPlace"] == "Taj Hotel"
    assert ok["durationHours"] == 0.5

    too_long = location_chat_proposal.propose_location_action(
        action="nearby_check_in",
        duration_hours=4.0,
        tool_context=ctx,
    )
    assert too_long["status"] == "invalid_proposal"

    assert (
        "treat it as a private check-in"
        not in location_chat_proposal.LOCATION_CHAT_TYPED_INSTRUCTION
    )
    assert (
        "Use check_in for privately sharing"
        not in location_chat_proposal.LOCATION_CHAT_TYPED_INSTRUCTION
    )
