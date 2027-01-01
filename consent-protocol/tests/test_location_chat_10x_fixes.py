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
        (
            "share_public",
            {
                "duration_hours": 1.0,
                "explicit_public_link_requested": True,
                "terms_check": "as_requested",
            },
        ),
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
    assert "private check-in" in location_chat_proposal.LOCATION_CHAT_TYPED_INSTRUCTION.lower()


@pytest.mark.parametrize(
    "action,audience_kwargs",
    [
        ("check_in", {"people": ["Ankit"]}),
        ("check_in", {"circles": ["Family"]}),
        ("check_in", {"intended_audience": "Family"}),
        ("nearby_check_in", {"people": ["Ankit"]}),
        ("nearby_check_in", {"circles": ["Trusted"]}),
        ("nearby_check_in", {"intended_audience": "Ankit"}),
    ],
)
def test_targeted_checkin_rejects_latches_same_turn_retry_and_preserves_share_live_prose(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    action: str,
    audience_kwargs: dict,
) -> None:
    """Structured people/circles check-in rejects, traces, blocks same-turn retry, and keeps share_live prose."""
    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)
    state: dict = {location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True}
    ctx = SimpleNamespace(
        invocation_id="inv-targeted-1",
        state=state,
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(invocation_id="inv-targeted-1"),
    )

    with caplog.at_level("WARNING", logger=location_chat_proposal.__name__):
        blocked = location_chat_proposal.propose_location_action(
            action=action,  # type: ignore[arg-type]
            check_in_place="Office",
            tool_context=ctx,
            **audience_kwargs,
        )
    assert blocked["status"] == "invalid_proposal"
    assert "Private check-in is not available" in str(blocked.get("message", ""))
    assert "share_live" in str(blocked.get("message", ""))
    assert location_chat_proposal.location_chat_proposal_from_result(blocked) is None
    assert (
        state[location_chat_proposal.STATE_PRIVATE_CHECKIN_REJECTED_INVOCATION] == "inv-targeted-1"
    )
    assert any(
        "location_chat.private_checkin_rejected" in rec.message
        and "reason=targeted_audience" in rec.message
        for rec in caplog.records
    )

    caplog.clear()
    with caplog.at_level("WARNING", logger=location_chat_proposal.__name__):
        retry = location_chat_proposal.propose_location_action(
            action="nearby_check_in",
            check_in_place="Office",
            tool_context=ctx,
        )
    assert retry["status"] == "invalid_proposal"
    assert location_chat_proposal.location_chat_proposal_from_result(retry) is None
    assert any(
        "location_chat.private_checkin_rejected" in rec.message
        and "reason=same_turn_retry" in rec.message
        for rec in caplog.records
    )

    # Following the structured rejection with share_live (complete_turn=False) keeps
    # skip_summarization=False so the assistant explains that private check-in is unavailable.
    fallback = location_chat_proposal.propose_location_action(
        action="share_live",
        share_mode="static_pin",
        people=["Ankit"],
        check_in_message="At Office",
        terms_check="as_requested",
        complete_turn=False,
        tool_context=ctx,
    )
    assert fallback["status"] == location_chat_proposal.PROPOSAL_READY
    assert fallback["action"] == "share_live"
    assert ctx.actions.skip_summarization is False


def test_direct_static_pin_private_checkin_fallback_keeps_prose_when_complete_turn_false(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When the model obeys the instruction directly with complete_turn=False, prose is preserved."""
    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)
    ctx_explain = SimpleNamespace(
        invocation_id="inv-direct-fallback",
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(invocation_id="inv-direct-fallback"),
    )
    out = location_chat_proposal.propose_location_action(
        action="share_live",
        share_mode="static_pin",
        people=["Ankit"],
        check_in_message="At Office",
        terms_check="as_requested",
        complete_turn=False,
        tool_context=ctx_explain,
    )
    assert out["status"] == location_chat_proposal.PROPOSAL_READY
    assert ctx_explain.actions.skip_summarization is False

    # Explicit complete_turn=True (e.g. "Inform my Family circle that I reached Office") still skips.
    ctx_fast = SimpleNamespace(
        invocation_id="inv-inform-fast",
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(invocation_id="inv-inform-fast"),
    )
    fast = location_chat_proposal.propose_location_action(
        action="share_live",
        share_mode="static_pin",
        circles=["Family"],
        check_in_message="Reached Office",
        terms_check="as_requested",
        complete_turn=True,
        tool_context=ctx_fast,
    )
    assert fast["status"] == location_chat_proposal.PROPOSAL_READY
    assert ctx_fast.actions.skip_summarization is True


@pytest.mark.parametrize(
    "prompt",
    [
        "Check me in",
        "Check me in nearby",
        "Check me in at Taj Hotel for 90 minutes",
        "Check me in at Office for 1 hour",
        "Check me in with my real location",
        "Check me in at Office with a quick note",
        "Check me in with exact GPS",
        "Check me in with live GPS",
        "Check me in with my phone",
        "Check me in at Cafe with wifi",
        "Not a private check-in, check me in at Office",
        "Share my location with Ankit and also check me in nearby",
        "Share my location with Neelesh for 30 minutes, ask Neelesh for his location for 30 minutes, and check me in nearby",
    ],
)
def test_genuine_nearby_and_compound_checkin_prompts_still_allow_nearby_check_in(
    prompt: str,
) -> None:
    """Everyday nearby check-in and explicit compound prompts must return proposal_ready."""
    user_content = SimpleNamespace(role="user", parts=[SimpleNamespace(text=prompt)])
    ctx = SimpleNamespace(
        invocation_id="inv-allowed-1",
        user_content=user_content,
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        _invocation_context=SimpleNamespace(
            invocation_id="inv-allowed-1", user_content=user_content
        ),
    )
    ok = location_chat_proposal.propose_location_action(
        action="nearby_check_in",
        tool_context=ctx,
    )
    assert ok["status"] == location_chat_proposal.PROPOSAL_READY
    assert ok["action"] == "nearby_check_in"


def test_private_check_in_terms_and_sibling_static_pin_split_block_nearby_check_in(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """private_check_in terms_check and parallel nearby_check_in + static_pin splits are rejected."""
    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)

    # 1) Explicit structured terms_check='private_check_in' rejects and latches same-turn retry.
    state_terms: dict = {location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True}
    ctx_terms = SimpleNamespace(
        invocation_id="inv-terms-priv-1",
        state=state_terms,
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(invocation_id="inv-terms-priv-1"),
    )
    with caplog.at_level("WARNING", logger=location_chat_proposal.__name__):
        rejected = location_chat_proposal.propose_location_action(
            action="nearby_check_in",
            check_in_place="Office",
            terms_check="private_check_in",
            tool_context=ctx_terms,
        )
    assert rejected["status"] == "unsupported_terms"
    assert "Private check-in is not available" in str(rejected.get("message", ""))
    assert (
        state_terms[location_chat_proposal.STATE_PRIVATE_CHECKIN_REJECTED_INVOCATION]
        == "inv-terms-priv-1"
    )
    assert any(
        "location_chat.private_checkin_rejected" in rec.message
        and "reason=private_check_in_terms" in rec.message
        for rec in caplog.records
    )

    # 2) Parallel tool-call split: nearby_check_in(Office) + share_live(static_pin, people=['Ankit'], note)
    #    must block nearby_check_in while keeping share_live prose enabled.
    parallel_calls = [
        SimpleNamespace(
            name=location_chat_proposal.TOOL_NAME,
            args={"action": "nearby_check_in", "check_in_place": "Office"},
        ),
        SimpleNamespace(
            name=location_chat_proposal.TOOL_NAME,
            args={
                "action": "share_live",
                "share_mode": "static_pin",
                "people": ["Ankit"],
                "check_in_message": "At Office",
            },
        ),
    ]
    parallel_event = SimpleNamespace(
        invocation_id="inv-split-1",
        partial=False,
        get_function_calls=lambda: parallel_calls,
    )
    state_split: dict = {location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True}
    ctx_split = SimpleNamespace(
        invocation_id="inv-split-1",
        state=state_split,
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(
            invocation_id="inv-split-1",
            session=SimpleNamespace(events=[parallel_event]),
        ),
    )
    caplog.clear()
    with caplog.at_level("WARNING", logger=location_chat_proposal.__name__):
        split_blocked = location_chat_proposal.propose_location_action(
            action="nearby_check_in",
            check_in_place="Office",
            tool_context=ctx_split,
        )
    assert split_blocked["status"] == "invalid_proposal"
    assert location_chat_proposal.location_chat_proposal_from_result(split_blocked) is None
    assert any(
        "location_chat.private_checkin_rejected" in rec.message
        and "reason=sibling_private_share" in rec.message
        for rec in caplog.records
    )
    # Sibling share_live still succeeds and keeps skip_summarization=False even if complete_turn=True.
    pin_ok = location_chat_proposal.propose_location_action(
        action="share_live",
        share_mode="static_pin",
        people=["Ankit"],
        check_in_message="At Office",
        terms_check="as_requested",
        complete_turn=True,
        tool_context=ctx_split,
    )
    assert pin_ok["status"] == location_chat_proposal.PROPOSAL_READY
    assert ctx_split.actions.skip_summarization is False

    # 3) Legitimate 3-action compound turn (live share + ask + nearby_check_in) is NOT blocked.
    compound_calls = [
        SimpleNamespace(
            name=location_chat_proposal.TOOL_NAME,
            args={"action": "share_live", "people": ["Neelesh"], "duration_hours": 0.5},
        ),
        SimpleNamespace(
            name=location_chat_proposal.TOOL_NAME,
            args={"action": "ask", "people": ["Neelesh"], "duration_hours": 0.5},
        ),
        SimpleNamespace(
            name=location_chat_proposal.TOOL_NAME,
            args={"action": "nearby_check_in"},
        ),
    ]
    compound_event = SimpleNamespace(
        invocation_id="inv-compound-3",
        partial=False,
        get_function_calls=lambda: compound_calls,
    )
    ctx_compound = SimpleNamespace(
        invocation_id="inv-compound-3",
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(
            invocation_id="inv-compound-3",
            session=SimpleNamespace(events=[compound_event]),
        ),
    )
    compound_ok = location_chat_proposal.propose_location_action(
        action="nearby_check_in",
        tool_context=ctx_compound,
    )
    assert compound_ok["status"] == location_chat_proposal.PROPOSAL_READY
    assert compound_ok["action"] == "nearby_check_in"


@pytest.mark.parametrize("audience", ["people", "circles"])
@pytest.mark.parametrize("nearby_first", [False, True])
@pytest.mark.parametrize(
    ("kind", "blocked"),
    [
        ("private_pin", True),
        ("pin_note", True),
        ("pin_place", True),
        ("bare_pin", False),
        ("live", False),
        ("ask", False),
    ],
)
def test_nearby_check_in_batch_privacy(
    audience: str, nearby_first: bool, kind: str, blocked: bool
) -> None:
    loc = location_chat_proposal
    sibling = {
        "action": "ask" if kind == "ask" else "share_live",
        audience: ["Fixture"],
        "terms_check": "private_check_in" if kind == "private_pin" else "as_requested",
    }
    nearby = {"action": "nearby_check_in", "terms_check": "as_requested"}
    if kind in {"live", "ask"}:
        sibling["duration_hours"] = 1
        nearby["check_in_place"] = "Office"
    else:
        sibling["share_mode"] = "static_pin"
    if kind == "pin_note":
        sibling["check_in_message"] = "Arrived"
    if kind == "pin_place":
        nearby["check_in_place"] = "Office"
    batch = [nearby, sibling] if nearby_first else [sibling, nearby]
    calls = [SimpleNamespace(name=loc.TOOL_NAME, args=args) for args in batch]
    event = SimpleNamespace(invocation_id="batch", partial=False, get_function_calls=lambda: calls)
    ctx = SimpleNamespace(
        invocation_id="batch",
        state={loc.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(
            invocation_id="batch", session=SimpleNamespace(events=[event])
        ),
    )
    for call in calls:
        result = loc.propose_location_action(**call.args, tool_context=ctx)
        rejected = blocked if call.args is nearby else kind == "private_pin"
        assert (loc.location_chat_proposal_from_result(result) is None) == rejected


def test_nearby_ignores_malformed_action_and_prior_batch() -> None:
    loc = location_chat_proposal
    prior = SimpleNamespace(
        name=loc.TOOL_NAME,
        args={
            "action": "share_live",
            "share_mode": "static_pin",
            "people": ["Fixture"],
            "terms_check": "private_check_in",
        },
    )
    malformed = SimpleNamespace(name=loc.TOOL_NAME, args={"action": []})
    nearby = SimpleNamespace(name=loc.TOOL_NAME, args={"action": "nearby_check_in"})
    events = [
        SimpleNamespace(invocation_id="turn", partial=False, get_function_calls=lambda: [prior]),
        SimpleNamespace(
            invocation_id="turn", partial=False, get_function_calls=lambda: [malformed, nearby]
        ),
    ]
    ctx = SimpleNamespace(
        invocation_id="turn",
        state={loc.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=SimpleNamespace(
            invocation_id="turn", session=SimpleNamespace(events=events)
        ),
    )
    result = loc.propose_location_action(**nearby.args, tool_context=ctx)
    assert loc.location_chat_proposal_from_result(result) is not None


def test_location_help_is_a_menu_only_without_a_target_or_action() -> None:
    ctx = SimpleNamespace(state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True})
    propose = location_chat_proposal.propose_location_action
    help_card = propose(
        action="share_options", terms_check="as_requested", tool_context=ctx, show_shortcuts=True
    )
    assert help_card["showShortcuts"] is True
    assert "autoExecute" not in help_card
    assert "showShortcuts" not in propose(
        action="share_options", terms_check="as_requested", tool_context=ctx
    )
    for params in ({"action": "share_options", "people": ["Test"]}, {"action": "manage_places"}):
        assert (
            propose(**params, terms_check="as_requested", tool_context=ctx, show_shortcuts=True)[
                "status"
            ]
            == "invalid_proposal"
        )
