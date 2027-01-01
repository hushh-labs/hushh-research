"""End-to-end regression tests for Location subagent on One Chat Agent (B1-B9 + latency)."""

from __future__ import annotations

import inspect
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from hushh_mcp.one_adk import action_tools, chat_adk_app
from hushh_mcp.one_adk.location_chat_proposal import (
    STATE_LOCATION_CHAT_CONVERSATION,
    TOOL_NAME,
    location_chat_proposal_from_result,
    propose_location_action,
)
from hushh_mcp.one_adk.native_chat_output import (
    _CLIENT_DIRECTIVE_PREFIXES,
    _enriched_tool_a2ui_surfaces,
)
from hushh_mcp.services import pod_data_door
from hushh_mcp.services.location_chat_plans import _require_enabled
from hushh_mcp.services.one_location_agent_service import (
    OneLocationAgentError,
    OneLocationAgentService,
)


def test_b1_proposal_not_corrupted_by_visual_surface_injection():
    """B1: propose_location_action must never be mutated with _ui_surface and legacy payloads self-heal."""
    proposal = propose_location_action(
        "share_live",
        people=["Neelesh"],
        duration_hours=1.0,
        terms_check="as_requested",
        tool_context=SimpleNamespace(state={STATE_LOCATION_CHAT_CONVERSATION: True}),
    )
    assert proposal["status"] == "proposal_ready"
    assert not hasattr(chat_adk_app, "_NativeVisualComplementarityPlugin")
    assert _enriched_tool_a2ui_surfaces(TOOL_NAME, proposal) == []

    # Defense-in-depth: previously persisted events carrying _ui_surface still parse cleanly.
    corrupted = {**proposal, "_ui_surface": {"rendered": True, "rule": "legacy"}}
    recovered = location_chat_proposal_from_result(corrupted)
    assert recovered is not None
    assert recovered["action"] == "share_live"
    assert recovered["people"] == ["Neelesh"]
    assert "_ui_surface" not in recovered


def test_b2_sql_methods_use_actor_identity_cache_never_actor_profiles_display_name():
    """B2: All 4 location_summary SQL methods must join actor_identity_cache, not actor_profiles.display_name."""
    for method_name in (
        "get_owner_sharing_history_summary",
        "get_owner_checkin_history_summary",
        "get_last_sos_summary",
        "list_incoming_shares_summary",
    ):
        src = inspect.getsource(getattr(OneLocationAgentService, method_name))
        assert "ap.display_name" not in src, f"{method_name} still selects ap.display_name"
        assert "ap.email" not in src, f"{method_name} still selects ap.email"
        assert "actor_identity_cache" in src, f"{method_name} missing actor_identity_cache join"


@pytest.mark.asyncio
async def test_b2_read_location_summary_is_fault_isolated_and_reuses_state(monkeypatch):
    """B2: One failing sub-reader inside _read_location_summary must not 502 the other 6 readers."""
    list_state_calls = []

    class FakeLocationService:
        def list_state(self, *, user_id: str, read_only: bool = False):
            list_state_calls.append((user_id, read_only))
            return {"publicInvites": [], "receivedGrants": []}

        def list_eligible_location_recipients(self, *, owner_user_id: str):
            return {
                "people": [
                    {
                        "name": "Maya",
                        "readyToReceive": True,
                        "circles": ["Family"],
                        "isTrusted": True,
                    }
                ],
                "peopleCount": 1,
                "circles": [{"name": "Family", "memberCount": 2, "kind": "family"}],
                "circlesCount": 1,
            }

        def get_owner_sharing_history_summary(self, *, owner_user_id: str, days: int = 30):
            raise RuntimeError("simulated single-section outage")

        def get_owner_checkin_history_summary(self, *, owner_user_id: str, days: int = 90):
            return {"days": days, "totalCount": 0, "byPlace": {}, "entries": []}

        def get_last_sos_summary(self, *, owner_user_id: str):
            return {"hasSosHistory": False, "recipientCount": 0, "recipients": []}

        def get_location_setup_status(self, *, owner_user_id: str):
            return {
                "sharingState": "on",
                "precision": "precise",
                "consentAccepted": True,
                "available": True,
            }

        def list_incoming_shares_summary(
            self,
            *,
            recipient_user_id: str,
            include_expired: bool = False,
            days: int = 7,
            state=None,
            read_only: bool = True,
        ):
            assert state is not None and read_only is True
            return {
                "activeCount": 0,
                "activeShares": [],
                "expiredCount": 1,
                "expiredShares": [{"ownerDisplayName": "Maya", "status": "expired"}],
            }

    class FakeCircleService:
        def list_circles(self, *, user_id: str):
            return []

    monkeypatch.setattr(
        "hushh_mcp.services.one_location_agent_service.OneLocationAgentService",
        FakeLocationService,
    )
    monkeypatch.setattr(
        "hushh_mcp.services.one_location_circle_service.OneLocationCircleService",
        FakeCircleService,
    )

    raw = await pod_data_door._read_location_summary("owner-1")
    assert list_state_calls == [("owner-1", True)]
    assert raw["eligible"]["peopleCount"] == 1
    assert raw["setupStatus"]["sharingState"] == "on"
    assert raw["incomingShares"]["expiredCount"] == 1
    assert raw["degradedSections"] == ["sharingHistory"]

    projected = pod_data_door.project_location_summary_state(raw)
    assert projected["eligible"]["people"][0]["name"] == "Maya"
    assert projected["setupStatus"]["sharingState"] == "on"
    assert projected["incomingShares"]["expiredCount"] == 1


def test_b3_chat_plan_flag_defaults_enabled_like_pod(monkeypatch):
    """B3: Unset ONE_MAIN_CHAT_LOCATION_ENABLED matches pod default (True); explicit false still disables."""
    monkeypatch.delenv("ONE_MAIN_CHAT_LOCATION_ENABLED", raising=False)
    _require_enabled("share_live")
    _require_enabled("ask")

    monkeypatch.setenv("ONE_MAIN_CHAT_LOCATION_ENABLED", "false")
    _require_enabled("view")
    _require_enabled("stop")
    with pytest.raises(OneLocationAgentError) as exc_info:
        _require_enabled("share_live")
    assert exc_info.value.code == "LOCATION_CHAT_PLAN_DISABLED"
    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_b4_owner_feed_location_port_authorizes_in_pod_mode(monkeypatch):
    """B4: OwnerFeedLocationPort authorizes cap.location.live.view in Private Pod mode."""
    from hushh_mcp.constants import ConsentScope
    from hushh_mcp.hushh_adk.context import HushhContext
    from hushh_mcp.hushh_adk.tools import hushh_tool
    from hushh_mcp.services.pod_owner_read_ports import OwnerFeedLocationPort

    authorized_calls: list[tuple[str, str]] = []

    async def auth(user_id: str, token: str) -> None:
        authorized_calls.append((user_id, token))

    fake_feed = SimpleNamespace(read=lambda door, owner, params=None: {"ownerGrants": []})
    port = OwnerFeedLocationPort("owner-1", fake_feed, owner_read_authority=auth)

    @hushh_tool(scope=ConsentScope.CAP_LOCATION_LIVE_VIEW, name="probe_location_read")
    async def probe_location_read() -> dict[str, str]:
        return {"status": "ok"}

    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    ctx = HushhContext(
        user_id="owner-1",
        consent_token="tok-owner",  # noqa: S106
        scope_tokens={"cap.location.live.view": ""},
        service_ports={"location": port},
    )
    with ctx:
        res = await probe_location_read()

    assert res == {"status": "ok"}
    assert authorized_calls == [("owner-1", "tok-owner")]


def test_b5_location_directive_prefix_and_tools_uuid_hint():
    """B5: native_chat_output permits location.* directives and location tools hint real tools."""
    from hushh_mcp.agents.location.tools import _require_uuid

    assert "location." in _CLIENT_DIRECTIVE_PREFIXES
    with pytest.raises(ValueError) as exc_info:
        _require_uuid("not-a-uuid", "grant_id")
    assert "list_incoming_location_shares" in str(exc_info.value)
    assert "list_active_location_shares" not in str(exc_info.value)


def test_b6_validation_error_hint_and_enforcing_actions_clear_holds():
    """B6: ValidationError returns actionable field hint; enforcing actions clear matching holds."""
    ctx = SimpleNamespace(state={STATE_LOCATION_CHAT_CONVERSATION: True})
    bad = propose_location_action(
        "share_public",
        people=["Maya"],
        explicit_public_link_requested=True,
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert bad["status"] == "invalid_proposal"
    assert "public link" in bad["message"].lower()

    # Hold timed_pause under manage_settings -> calling pause_updates clears it.
    blocked = propose_location_action(
        "manage_settings", duration_hours=1.0, terms_check="timed_pause", tool_context=ctx
    )
    assert blocked["status"] == "unsupported_terms"
    assert ctx.state.get("location_chat:restricted_terms:manage_settings") == "timed_pause"
    paused = propose_location_action(
        "pause_updates", duration_hours=1.0, terms_check="timed_pause", tool_context=ctx
    )
    assert paused["status"] == "proposal_ready"
    assert ctx.state.get("location_chat:restricted_terms:manage_settings") is None

    # Hold history_window under list_shares -> calling sharing_history clears it.
    blocked_hist = propose_location_action(
        "list_shares", terms_check="history_window", tool_context=ctx
    )
    assert blocked_hist["status"] == "unsupported_terms"
    hist = propose_location_action(
        "sharing_history", history_days=7, terms_check="history_window", tool_context=ctx
    )
    assert hist["status"] == "proposal_ready"
    assert ctx.state.get("location_chat:restricted_terms:list_shares") is None


@pytest.mark.asyncio
async def test_b7_get_location_sharing_history_includes_incoming_expired_shares(monkeypatch):
    """B7: get_location_sharing_history surfaces recently expired incoming shares too."""
    from datetime import datetime, timezone

    now_iso = datetime.now(timezone.utc).isoformat()

    async def fake_read_user(_ctx):
        return "owner-1", None

    async def fake_pod_summary(_uid):
        return {
            "sharingHistory": {
                "entries": [{"recipientLabel": "Ankit", "status": "expired", "createdAt": now_iso}]
            },
            "incomingShares": {
                "expiredShares": [
                    {"ownerDisplayName": "Maya", "status": "expired", "createdAt": now_iso}
                ]
            },
        }

    monkeypatch.setattr(action_tools, "_information_read_user_id", fake_read_user)
    monkeypatch.setattr(action_tools, "_pod_location_summary_state", fake_pod_summary)

    res = await action_tools.get_location_sharing_history(SimpleNamespace(state={}), days=7)
    assert res["status"] == "ok"
    assert res["totalCount"] == 1
    assert res["incomingExpiredCount"] == 1
    assert res["incomingExpiredShares"][0]["ownerDisplayName"] == "Maya"


def test_b8_start_emergency_override_uses_sos_share_kind():
    """B8: start_emergency_override must pass share_kind='sos' so sharing_state='off' does not block it."""
    src = inspect.getsource(OneLocationAgentService.start_emergency_override)
    assert 'share_kind="sos"' in src
    assert 'share_kind="share"' not in src


def test_b9_list_eligible_location_recipients_enriches_circles_in_one_query(monkeypatch):
    """B9: list_eligible_location_recipients populates circles & isTrusted via batched SQL."""
    svc = object.__new__(OneLocationAgentService)
    svc.list_verified_recipients = MagicMock(
        return_value=[
            {"userId": "u-maya", "displayName": "Maya", "keyId": "k1", "canReceiveLocation": True},
            {"userId": "u-raj", "displayName": "Raj", "keyId": "k2", "canReceiveLocation": True},
        ]
    )
    svc.list_blocked_location_peers = MagicMock(return_value=[])
    svc._execute_many = MagicMock(return_value=[{"circle_id": "c-family", "user_id": "u-maya"}])

    class FakeCircleSvc:
        def list_circles(self, *, user_id: str):
            return [{"id": "c-family", "name": "Family", "memberCount": 2, "kind": "family"}]

    monkeypatch.setattr(
        "hushh_mcp.services.one_location_circle_service.OneLocationCircleService",
        FakeCircleSvc,
    )

    result = svc.list_eligible_location_recipients(owner_user_id="owner-1")
    by_name = {p["name"]: p for p in result["people"]}
    assert by_name["Maya"]["circles"] == ["Family"]
    assert by_name["Maya"]["isTrusted"] is True
    assert by_name["Raj"]["circles"] == []
    assert by_name["Raj"]["isTrusted"] is False
    assert svc._execute_many.call_count == 1


def test_capability_graph_artifact_remains_digest_valid(monkeypatch: pytest.MonkeyPatch):
    """Guardrail: our Location Chat fixes must keep the checked-in capability graph artifact valid.

    On Windows checkouts with core.autocrlf=true, raw byte digests differ solely due to CRLF vs LF
    in untouched tracked files. Normalize CRLF -> LF on Windows while checking exact digests on POSIX.
    """
    import hashlib
    import os
    from pathlib import Path

    from hushh_mcp.services import app_intelligence_runtime as air

    if os.name == "nt":
        orig_digest = air._artifact_source_digest

        def _lf_sha(path: Path) -> str:
            raw = path.read_bytes().replace(b"\r\n", b"\n")
            return hashlib.sha256(raw).hexdigest()

        monkeypatch.setattr(air, "_sha256_path", _lf_sha)

        def _lf_artifact_digest(name: str) -> str:
            from hushh_mcp.services.generated_contracts import generated_contract_path

            path_by_name = {
                "capability_runtime_compiler": Path(air.__file__),
                "kai_action_gateway": generated_contract_path(
                    "kai", "kai-action-gateway.vnext.json"
                ),
                "route_orchestration_index": generated_contract_path(
                    "kai", "one-route-orchestration-index.v1.json"
                ),
                "product_agent_registry": generated_contract_path(
                    "agents", "product-agent-registry.v2.json"
                ),
            }
            if name in path_by_name:
                return _lf_sha(path_by_name[name])
            return orig_digest(name)

        monkeypatch.setattr(air, "_artifact_source_digest", _lf_artifact_digest)

    graph = air.load_capability_graph()
    assert isinstance(graph, dict) and graph.get("revision")


def test_sending_current_location_once_is_not_live_sharing():
    """'Send my current location to X' asks for one position, never live tracking (UAT-24)."""
    from hushh_mcp.one_adk.location_chat_proposal import (
        LOCATION_CHAT_INSTRUCTION,
        LOCATION_CHAT_TYPED_INSTRUCTION,
    )

    for instruction in (LOCATION_CHAT_INSTRUCTION, LOCATION_CHAT_TYPED_INSTRUCTION):
        once = instruction.index("send my current location")
        assert instruction.index("share_mode='static_pin'") - once < 200


def test_p2_bug2_sos_dry_run_counts_only_configured_emergency_contacts(monkeypatch):
    """BUG-2B: Dry-run SOS readiness must match real Save My Soul eligibility (configured sms_ids only)."""
    from hushh_mcp.services import one_location_account_settings_service as acct_mod

    svc = OneLocationAgentService()
    monkeypatch.setattr(
        svc,
        "list_verified_recipients",
        lambda *, owner_user_id: [
            {
                "userId": "u-conn",
                "displayName": "Neelesh Meena",
                "keyId": "k-1",
                "canReceiveLocation": True,
            },
        ],
    )
    monkeypatch.setattr(svc, "list_sms_contact_ids", lambda *, owner_user_id: [])
    monkeypatch.setattr(
        acct_mod.OneLocationAccountSettingsService,
        "get",
        lambda self, *, user_id: acct_mod.AccountSettings(
            user_id=user_id,
            sharing_state="on",
            precision="precise",
            os_permission_reported="granted",
            sos_priority_user_ids=(),
        ),
    )
    monkeypatch.setattr(svc, "_insert_event", lambda **kwargs: None)

    empty_res = svc.run_sos_dry_run_test(owner_user_id="owner-1")
    assert empty_res["recipientCount"] == 0
    assert empty_res["emergencyContactCount"] == 0
    assert empty_res["orderedContacts"] == []
    assert "no emergency contacts configured" in empty_res["summary"].lower()
    assert "save my soul" not in empty_res["summary"].lower()

    # Once the connection is actually added as an emergency contact, dry-run reports them ready.
    monkeypatch.setattr(svc, "list_sms_contact_ids", lambda *, owner_user_id: ["u-conn"])
    ready_res = svc.run_sos_dry_run_test(owner_user_id="owner-1")
    assert ready_res["recipientCount"] == 1
    assert ready_res["emergencyContactCount"] == 1
    assert ready_res["orderedContacts"] == ["Neelesh Meena"]
    assert "save my soul" not in ready_res["summary"].lower()


def test_sms_chat_instructions_prioritize_add_before_alert_and_ban_save_my_soul():
    """Compound SMS add+alert proposes sms_contacts(add) first; sos_review accepts check_in_message."""
    from hushh_mcp.one_adk.location_chat_proposal import (
        LOCATION_CHAT_INSTRUCTION,
        LOCATION_CHAT_TYPED_INSTRUCTION,
    )

    ctx = SimpleNamespace(state={STATE_LOCATION_CHAT_CONVERSATION: True})
    sms_with_note = propose_location_action(
        action="sos_review",
        check_in_message="I am not safe",
        tool_context=ctx,
    )
    assert sms_with_note["status"] == "proposal_ready"
    assert sms_with_note["action"] == "sos_review"
    assert sms_with_note["checkInMessage"] == "I am not safe"

    compound = propose_location_action(
        action="sms_contacts",
        sms_contact_op="add",
        people=["Roopmann"],
        check_in_message="I am not safe",
        tool_context=ctx,
    )
    assert compound["status"] == "proposal_ready"
    assert compound["action"] == "sms_contacts"
    assert compound["smsContactOp"] == "add"
    assert compound["checkInMessage"] == "I am not safe"

    assert "SMS (Save My Soul)" in LOCATION_CHAT_TYPED_INSTRUCTION
    assert "never SOS" in LOCATION_CHAT_TYPED_INSTRUCTION
    assert "FIRST propose sms_contacts(sms_contact_op='add'" in LOCATION_CHAT_TYPED_INSTRUCTION
    assert "FIRST propose sms_contacts(sms_contact_op='add'" in LOCATION_CHAT_INSTRUCTION
    assert "cannot see the review card" in LOCATION_CHAT_TYPED_INSTRUCTION


def test_p2_proposals_support_sms_contact_op_withdraw_turn_off_place_and_delete_circle():
    """BUG-2A, BUG-3, BUG-5, BUG-6, BUG-9: Proposal contract validates new structured Location chat intents."""
    ctx = SimpleNamespace(state={STATE_LOCATION_CHAT_CONVERSATION: True})

    # BUG-2A: sms_contacts supports explicit add / remove / priority
    add_sms = propose_location_action(
        "sms_contacts",
        people=["Neelesh Meena"],
        sms_contact_op="add",
        tool_context=ctx,
    )
    assert add_sms["status"] == "proposal_ready"
    assert add_sms["smsContactOp"] == "add"
    assert add_sms["people"] == ["Neelesh Meena"]

    rm_sms = propose_location_action(
        "sms_contacts",
        people=["Neelesh Meena"],
        sms_contact_op="remove",
        tool_context=ctx,
    )
    assert rm_sms["status"] == "proposal_ready"
    assert rm_sms["smsContactOp"] == "remove"

    bad_sms_op = propose_location_action(
        "share_live",
        people=["Neelesh Meena"],
        sms_contact_op="add",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert bad_sms_op["status"] == "invalid_proposal"

    # BUG-3: withdraw_request cancels outgoing pending location requests
    withdraw = propose_location_action(
        "withdraw_request",
        people=["Neelesh Meena"],
        tool_context=ctx,
    )
    assert withdraw["status"] == "proposal_ready"
    assert withdraw["action"] == "withdraw_request"
    assert withdraw["people"] == ["Neelesh Meena"]

    # BUG-5: manage_places supports user-typed place_label + paired lat/lng
    place = propose_location_action(
        "manage_places",
        place_label="Work",
        place_latitude=37.7897,
        place_longitude=-122.4014,
        tool_context=ctx,
    )
    assert place["status"] == "proposal_ready"
    assert place["placeLabel"] == "Work"
    assert place["placeLatitude"] == pytest.approx(37.7897)
    assert place["placeLongitude"] == pytest.approx(-122.4014)

    bad_half_coords = propose_location_action(
        "manage_places",
        place_label="Work",
        place_latitude=37.7897,
        tool_context=ctx,
    )
    assert bad_half_coords["status"] == "invalid_proposal"

    # BUG-6: manage_settings supports sharing_state='off' for account-level turn-off
    turn_off = propose_location_action(
        "manage_settings",
        sharing_state="off",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert turn_off["status"] == "proposal_ready"
    assert turn_off["sharingState"] == "off"

    # BUG-9: manage_circles supports circle_member_op='delete'
    del_circle = propose_location_action(
        "manage_circles",
        circles=["Weekend QA"],
        circle_member_op="delete",
        tool_context=ctx,
    )
    assert del_circle["status"] == "proposal_ready"
    assert del_circle["circleMemberOp"] == "delete"
    assert del_circle["circles"] == ["Weekend QA"]


def test_p2_location_family_holds_sos_checkin_and_place_reads():
    """BUG-9: SOS, check-in and place reads join together via one load_tools step."""
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES, load_tools

    summary, names = TOOL_FAMILIES["location"]
    assert {"get_last_sos_summary", "get_location_checkin_history", "get_my_location"} <= names
    assert f"- location: {summary}" in (load_tools.__doc__ or "")


def test_audience_reply_keeps_the_duration_already_given_uat26():
    """UAT-26: a duration stated before the audience is never asked again.

    "Share my location for 2 hours" opens the audience step with 2 hours on the
    card. When the person then names the recipient, the next proposal must keep
    those 2 hours even if the model omits them. A negative control proves a
    finished or duration-step card never leaks its terms into a new request.
    """
    from hushh_mcp.one_adk.location_chat_proposal import STATE_LOCATION_CHAT_CONTINUATION

    def ctx(card: dict | None) -> SimpleNamespace:
        state: dict = {STATE_LOCATION_CHAT_CONVERSATION: True}
        if card is not None:
            state[STATE_LOCATION_CHAT_CONTINUATION] = card
        return SimpleNamespace(state=state)

    audience_card = {"step": "audience", "action": "share_live", "durationHours": 2.0}
    carried = propose_location_action(
        "share_live", people=["Alex"], terms_check="as_requested", tool_context=ctx(audience_card)
    )
    assert carried["status"] == "proposal_ready"
    assert carried["durationHours"] == 2.0

    until_card = {"step": "audience", "action": "share_live", "durationMode": "until_stopped"}
    until = propose_location_action(
        "share_live", people=["Alex"], terms_check="as_requested", tool_context=ctx(until_card)
    )
    assert until["durationMode"] == "until_stopped" and "durationHours" not in until

    # An explicitly restated duration always wins over the card.
    restated = propose_location_action(
        "share_live",
        people=["Alex"],
        duration_hours=0.5,
        terms_check="explicit_replacement",
        tool_context=ctx(audience_card),
    )
    assert restated["durationHours"] == 0.5

    # Negative controls: a receipt, a review, or another action family carries nothing.
    for card in (
        {"step": "receipt", "action": "share_live", "durationHours": 2.0},
        {"step": "review", "action": "share_live", "durationHours": 2.0},
        {"step": "audience", "action": "ask", "durationHours": 2.0},
    ):
        fresh = propose_location_action(
            "share_live", people=["Alex"], terms_check="as_requested", tool_context=ctx(card)
        )
        assert "durationHours" not in fresh, card
