"""Wave 8 regression tests for Report 12 (#11252) backend Location closure."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk.location_chat_proposal import propose_location_action
from hushh_mcp.services.location_public_link_writer import public_link_terms
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService, _iso
from hushh_mcp.services.pod_data_door import project_location_summary_state


def test_row12_iso_stamps_utc_on_offsetless_timestamp() -> None:
    assert _iso("2026-12-21T08:30:00") == "2026-12-21T08:30:00+00:00"
    assert _iso("2026-12-21T08:30:00Z") == "2026-12-21T08:30:00Z"


def test_row12_proposal_normalizes_naive_ends_at_with_owner_timezone_and_prefers_duration_hours() -> (
    None
):
    ctx = SimpleNamespace(state={"hussh:timezone": "Asia/Kolkata"})
    # 1. Explicit relative duration ("for 1 hour") must NEVER be hijacked by an LLM-hallucinated ends_at.
    rel = propose_location_action(
        action="share_live",
        people=["Ankit"],
        duration_hours=1.0,
        ends_at="2026-12-21T20:30:00",
        tool_context=ctx,
    )
    assert rel["status"] == "proposal_ready"
    assert rel["durationHours"] == 1.0
    assert "endsAt" not in rel

    # 2. Fixed end time ("until 9pm") in IST must localize using Asia/Kolkata (+05:30) -> 15:30Z, not 21:00Z.
    fixed = propose_location_action(
        action="share_live",
        people=["Ankit"],
        ends_at="2026-12-21T21:00:00",
        tool_context=ctx,
    )
    assert fixed["status"] == "proposal_ready"
    assert fixed["endsAt"] == "2026-12-21T15:30:00+00:00"


def test_row33_named_public_link_keeps_label_and_audience_private_from_public_view() -> None:
    prop = propose_location_action(
        action="share_public",
        duration_hours=2.0,
        task_label="Home",
        intended_audience="Ankit",
        explicit_public_link_requested=True,
    )
    assert prop["status"] == "proposal_ready"
    assert prop["taskLabel"] == "Home"
    assert prop["intendedAudience"] == "Ankit"

    # Security invariant: named `people` stays forbidden on share_public.
    bad = propose_location_action(
        action="share_public",
        people=["Ankit"],
        duration_hours=1.0,
        explicit_public_link_requested=True,
    )
    assert bad["status"] == "invalid_proposal"

    row = {
        "id": "11111111-1111-4111-8111-111111111111",
        "owner_user_id": "owner-1",
        "status": "revoked",
        "duration_hours": 2.0,
        "expires_at": datetime.now(timezone.utc) + timedelta(hours=2),
        "metadata": {
            "owner_safe_label": "Neelesh",
            "link_label": "Home",
            "intended_audience": "Ankit",
        },
    }
    owner_payload = OneLocationAgentService._public_invite_payload(row, public=False)
    public_payload = OneLocationAgentService._public_invite_payload(row, public=True)
    assert owner_payload is not None
    assert owner_payload["linkLabel"] == "Home"
    assert owner_payload["intendedAudience"] == "Ankit"
    assert public_payload is not None
    assert "intendedAudience" not in public_payload


def test_row35_public_link_writer_accepts_two_hours() -> None:
    terms = public_link_terms(
        "location.create_public_link",
        {"action": "location.create_public_link", "activeInvite": None, "durationHours": 2},
    )
    assert terms["durationHours"] == 2


def test_row41_manage_places_carries_delete_place_op() -> None:
    prop = propose_location_action(
        action="manage_places",
        place_op="delete",
        place_label="Office",
    )
    assert prop["status"] == "proposal_ready"
    assert prop["placeOp"] == "delete"
    assert prop["placeLabel"] == "Office"


def test_row26_row27_checkin_history_detects_active_private_checkin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = OneLocationAgentService.__new__(OneLocationAgentService)
    future = datetime.now(timezone.utc) + timedelta(minutes=25)
    monkeypatch.setattr(
        svc,
        "_execute_many",
        lambda *_args, **_kwargs: [
            {
                "id": "g-1",
                "status": "active",
                "created_at": datetime.now(timezone.utc),
                "expires_at": future,
                "task_label": "Office",
                "metadata": {"share_kind": "check_in"},
                "recipient_label": "Ankit Sharma",
            }
        ],
    )
    summary = svc.get_owner_checkin_history_summary(owner_user_id="owner-1", days=30)
    assert summary["isCheckedIn"] is True
    assert summary["activeCheckIn"] is not None
    assert summary["activeCheckIn"]["kind"] == "private"
    assert "Office" in summary["activeCheckIn"]["place"]
    assert "Ankit Sharma" in summary["activeCheckIn"]["place"]
    assert summary["entries"][0]["recipientLabel"] == "Ankit Sharma"
    assert summary["entries"][0]["status"] == "active"
    # Wire-compatibility invariant: project_location_summary_state must be strictly
    # idempotent (no new unknown keys that cause BAD_PROJECTION on warm pods).
    projected = project_location_summary_state({"checkinHistory": summary})
    assert project_location_summary_state(projected) == projected
    assert projected["checkinHistory"]["isCheckedIn"] is True
    assert "Ankit Sharma" in projected["checkinHistory"]["activeCheckIn"]["place"]
