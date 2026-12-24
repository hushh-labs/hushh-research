# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression suite for live Private Pod Personal Ledger scope & A2UI proposal settlement."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest
from google.adk.events import Event
from google.genai import types

from hushh_mcp.one_adk import connector_chat_tools
from hushh_mcp.one_adk.connector_chat_tools import prepare_bill_payment
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_drive_share_review_surface,
    build_goal_plan_surface,
    build_schedule_proposal_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.native_chat_output import (
    A2UI_TOOL_NAME,
    _enriched_tool_a2ui_surfaces,
    encode_native_chat_output,
    project_durable_post_tool_a2ui_surfaces,
)
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.one_adk.pod_personal_ledger import (
    active_personal_ledger_port,
    clear_personal_ledger_state,
    get_savings_ledger,
    list_bill_rules,
    lookup_order_preferences,
    record_order_preference,
    record_savings_entry,
    upsert_bill_rule,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

OWNER = "owner_wave_b2d_1"
HUSHH_ID = "hushh_owner_wave_b2d_1"
LOG_KEY = b"W" * 32


def _tool_ctx(
    user_id: str = OWNER,
    *,
    extra_state: dict[str, Any] | None = None,
) -> Any:
    return SimpleNamespace(
        user_id=user_id,
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: user_id,
            **(extra_state or {}),
        },
    )


def _pod_context(log: PodCommitLog, access_calls: list[str]) -> PodChatContext:
    ctx = PodChatContext.__new__(PodChatContext)
    ctx.owner = OWNER
    ctx.hushh_id = HUSHH_ID
    ctx.log = log
    ctx.sessions = SimpleNamespace()
    ctx.runtime = SimpleNamespace(owner_user_id=OWNER)
    ctx.mcp_approval = SimpleNamespace()
    ctx.mcp_pending = SimpleNamespace()
    ctx.browser_runtime = None
    ctx.claims = {"scopes": []}
    ctx.authority = SimpleNamespace(environment="dev")

    async def _require_access() -> None:
        access_calls.append("ok")

    ctx.require_access = _require_access  # type: ignore[method-assign]
    ctx._files_access = _require_access  # type: ignore[method-assign]
    ctx._files_manage = _require_access  # type: ignore[method-assign]
    return ctx


@pytest.fixture(autouse=True)
def _reset_fallback_ledger() -> Any:
    clear_personal_ledger_state()
    yield
    clear_personal_ledger_state()


@pytest.mark.asyncio
async def test_pod_runtime_scope_binds_encrypted_personal_ledger_across_restarts(
    tmp_path: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _fake_validate(user_id: str, token: str) -> bool:
        return token == "tok_owner_valid" and user_id == OWNER

    monkeypatch.setattr(connector_chat_tools, "validate_first_party_owner_token", _fake_validate)
    monkeypatch.setattr(connector_chat_tools, "resolve_request_secret", lambda v: v)

    store = LocalObjectStore(str(tmp_path))
    first_log = PodCommitLog(store, LOG_KEY, owner_id=HUSHH_ID)
    access_calls: list[str] = []
    pod_ctx = _pod_context(first_log, access_calls)
    tool_ctx = _tool_ctx(
        extra_state={
            WORKSPACE_CHAT_ADMISSION_STATE: True,
            "hussh:consent_token": "tok_owner_valid",
            "hussh:voice_context": {
                "screen_state": {
                    "stripe_paying_connected": True,
                    "stripe_paying_brand": "visa",
                    "stripe_paying_last4": "4242",
                }
            },
        }
    )

    assert active_personal_ledger_port() is None
    with pod_ctx.runtime_scope():
        assert active_personal_ledger_port() is not None

        sav = await record_savings_entry(
            category="duplicate_cut",
            merchant="Redundant Cloud Drive",
            amount_usd=19.99,
            note="Cancelled duplicate cloud plan",
            date_iso="2026-12-20",
            tool_context=tool_ctx,
        )
        assert sav["status"] == "ok"
        assert sav["source"] == "pod_commit_log"

        await upsert_bill_rule(
            merchant="Metro Water",
            amount_usd=80.00,
            frequency="monthly",
            next_due_date="2027-01-10",
            tool_context=tool_ctx,
        )
        spiked = await upsert_bill_rule(
            merchant="Metro Water",
            amount_usd=110.00,
            frequency="monthly",
            next_due_date="2027-02-10",
            manage_expenditure=True,
            tool_context=tool_ctx,
        )
        assert spiked["source"] == "pod_commit_log"
        assert spiked["is_anomaly"] is True

        ord_res = await record_order_preference(
            kind="restaurant",
            name="Zuni Cafe",
            items=[{"name": "Roast chicken for two", "quantity": 1, "price_usd": 68.0}],
            estimated_total_usd=68.0,
            occasion="birthday",
            favorite=True,
            tool_context=tool_ctx,
        )
        assert ord_res["status"] == "ok"
        assert ord_res["source"] == "pod_commit_log"

        prep = await prepare_bill_payment(
            merchant="Metro Water",
            amount=110.00,
            due_date="2027-02-10",
            billing_cycle="monthly",
            tool_context=tool_ctx,
        )
        assert prep["status"] == "confirmation_required"
        assert prep["charged"] is False
        assert prep["paying_method"]["connected"] is True

    # ContextVar resets cleanly on scope exit and require_access ran on every read/write.
    assert active_personal_ledger_port() is None
    assert len(access_calls) >= 4

    # Sealed checkpoint on disk contains zero plaintext merchant/restaurant strings.
    checkpoint_blob = await store.get(pod_fold_checkpoint.PERSONAL_LEDGER_KEY)
    assert checkpoint_blob is not None
    assert b"Redundant Cloud Drive" not in checkpoint_blob
    assert b"Zuni Cafe" not in checkpoint_blob

    # Simulated pod restart with a fresh PodCommitLog and PodChatContext over the same store.
    restarted_log = PodCommitLog(store, LOG_KEY, owner_id=HUSHH_ID)
    restarted_access: list[str] = []
    restarted_pod_ctx = _pod_context(restarted_log, restarted_access)
    with restarted_pod_ctx.runtime_scope():
        ledger = await get_savings_ledger(tool_ctx)
        assert ledger["source"] == "pod_commit_log"
        assert ledger["total_saved_usd"] == 19.99

        bills = await list_bill_rules(tool_ctx)
        assert bills["source"] == "pod_commit_log"
        assert bills["count"] == 1
        assert bills["anomaly_count"] == 1
        assert bills["anomalies"][0]["merchant"] == "Metro Water"

        prefs = await lookup_order_preferences(tool_ctx, kind="restaurant", query="birthday")
        assert prefs["source"] == "pod_commit_log"
        assert prefs["count"] == 1
        assert prefs["matches"][0]["name"] == "Zuni Cafe"
    assert len(restarted_access) >= 3


def test_prepare_bill_payment_auto_projects_validated_a2ui_surface() -> None:
    connected_payload = {
        "status": "confirmation_required",
        "type": "bill_payment.prepared",
        "proposal_id": "billpay_abc123456789",
        "charged": False,
        "merchant": "Pacific Electric",
        "amount": 142.5,
        "currency": "USD",
        "due_date": "2027-01-15",
        "billing_cycle": "monthly",
        "paying_method": {"connected": True, "brand": "visa", "last4": "4242"},
    }
    surfaces = _enriched_tool_a2ui_surfaces("prepare_bill_payment", connected_payload)
    assert len(surfaces) == 1
    validated = validate_surface_message(surfaces[0])
    cs = validated["createSurface"]
    assert cs["catalogId"] == ONE_A2UI_CATALOG_ID
    assert cs["dataModel"]["surfaceKind"] == "payment_preparation"
    assert cs["dataModel"]["proposalId"] == "billpay_abc123456789"
    assert cs["dataModel"]["charged"] is False
    assert cs["dataModel"]["payingMethodConnected"] is True
    actions = next(c for c in cs["components"] if c["component"] == "ActionRow")["actions"]
    assert [a["intent"] for a in actions] == [
        "payment.cancel:billpay_abc123456789",
        "payment.confirm:billpay_abc123456789",
    ]

    # Unlinked paying method (using vendor / amount_cents / requires_paying_method aliases)
    unlinked_surfaces = _enriched_tool_a2ui_surfaces(
        "prepare_bill_payment",
        {
            "status": "proposal_ready",
            "vendor": "City Fiber",
            "amount_cents": 7999,
            "requires_paying_method": True,
            "proposalId": "billpay_unlinked_01",
        },
    )
    assert len(unlinked_surfaces) == 1
    unlinked_cs = validate_surface_message(unlinked_surfaces[0])["createSurface"]
    assert unlinked_cs["dataModel"]["merchant"] == "City Fiber"
    assert unlinked_cs["dataModel"]["amount"] == 79.99
    assert unlinked_cs["dataModel"]["payingMethodConnected"] is False
    unlinked_actions = next(c for c in unlinked_cs["components"] if c["component"] == "ActionRow")[
        "actions"
    ]
    assert unlinked_actions[1]["intent"] == "connector.connect:stripe_paying"

    # Full SSE frame encoding projects prepare_bill_payment into send_a2ui_json_to_client
    ev = Event(
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        name="prepare_bill_payment",
                        response=connected_payload,
                    )
                )
            ],
        ),
    )
    raw_sse = encode_native_chat_output(ev).decode("utf-8")
    assert raw_sse.startswith("data: ")
    parsed = json.loads(raw_sse.removeprefix("data: ").strip())
    fr = parsed["content"]["parts"][0]["functionResponse"]
    assert fr["name"] == A2UI_TOOL_NAME
    assert (
        fr["response"]["validated_a2ui_json"][0]["createSurface"]["dataModel"]["proposalId"]
        == "billpay_abc123456789"
    )


def test_manage_connector_stripe_paying_auto_projects_live_and_durable_surface() -> None:
    payload = {
        "status": "connect_required",
        "provider": "stripe_paying",
        "purpose": "paying",
        "connected": False,
        "message": "Connect a Stripe paying method to prepare bill payments.",
    }
    live = _enriched_tool_a2ui_surfaces("manage_connector", payload)
    assert len(live) == 1
    live_cs = validate_surface_message(live[0])["createSurface"]
    assert live_cs["dataModel"]["surfaceKind"] == "connector_status"
    assert live_cs["dataModel"]["provider"] == "stripe_paying"
    assert live_cs["dataModel"]["purpose"] == "paying"
    actions = next(c for c in live_cs["components"] if c["component"] == "ActionRow")["actions"]
    assert actions[1]["intent"] == "connector.connect:stripe_paying"

    # Also verify provider="stripe" + purpose="paying" maps cleanly to stripe_paying
    aliased = _enriched_tool_a2ui_surfaces(
        "manage_connector",
        {"status": "connect_required", "provider": "stripe", "purpose": "paying"},
    )
    assert len(aliased) == 1
    assert aliased[0]["createSurface"]["dataModel"]["provider"] == "stripe_paying"

    # Durable history projection retains structural stripe_paying connector card without PII
    durable = project_durable_post_tool_a2ui_surfaces("manage_connector", payload)
    assert len(durable) == 1
    assert durable[0]["createSurface"]["dataModel"]["provider"] == "stripe_paying"


def test_drive_goal_and_schedule_surfaces_propagate_proposal_id() -> None:
    # 1. Drive share review builder + _enriched_tool_a2ui_surfaces extraction
    drive_surf = build_drive_share_review_surface(
        file_name="Q4-Budget.pdf",
        recipient_label="alex@example.com",
        proposal_id="gdrv_1234567890abcdef",
    )
    drive_cs = validate_surface_message(drive_surf)["createSurface"]
    assert drive_cs["dataModel"]["proposalId"] == "gdrv_1234567890abcdef"
    drive_actions = next(c for c in drive_cs["components"] if c["component"] == "ActionRow")[
        "actions"
    ]
    assert [a["intent"] for a in drive_actions] == [
        "drive.cancel_share:gdrv_1234567890abcdef",
        "drive.confirm_share:gdrv_1234567890abcdef",
    ]

    enriched_drive = _enriched_tool_a2ui_surfaces(
        "propose_drive_file_share",
        {
            "status": "proposal_ready",
            "file_name": "BoardDeck.pdf",
            "recipient_email": "sam@example.com",
            "proposal": {"proposal_id": "gdrv_nested_proposal_99"},
        },
    )
    assert len(enriched_drive) == 1
    assert (
        enriched_drive[0]["createSurface"]["dataModel"]["proposalId"] == "gdrv_nested_proposal_99"
    )

    # 2. Goal plan builder with proposal_id
    goal_surf = build_goal_plan_surface(
        title="Build Emergency Reserve",
        target_date="2027-06-30",
        approaches=[
            {"id": "steady", "label": "Steady monthly transfer"},
            {"id": "fast", "label": "Aggressive 90-day sprint"},
        ],
        milestones=["Audit fixed bills", "Automate transfer"],
        proposal_id="goal_prop_42",
    )
    goal_cs = validate_surface_message(goal_surf)["createSurface"]
    assert goal_cs["dataModel"]["proposalId"] == "goal_prop_42"
    assert goal_cs["dataModel"]["title"] == "Build Emergency Reserve"
    goal_actions = next(c for c in goal_cs["components"] if c["component"] == "ActionRow")[
        "actions"
    ]
    assert [a["intent"] for a in goal_actions] == [
        "goals.edit_plan:goal_prop_42",
        "goals.confirm_plan:goal_prop_42",
    ]

    # 3. Schedule proposal builder with proposal_id
    sched_surf = build_schedule_proposal_surface(
        title="Weekly Utility Audit",
        cadence_label="Mondays at 8:00 AM",
        instruction_summary="Check bill spikes above 20%.",
        proposal_id="sched_prop_77",
    )
    sched_cs = validate_surface_message(sched_surf)["createSurface"]
    assert sched_cs["dataModel"]["proposalId"] == "sched_prop_77"
    assert sched_cs["dataModel"]["cadence"] == "Mondays at 8:00 AM"
    sched_actions = next(c for c in sched_cs["components"] if c["component"] == "ActionRow")[
        "actions"
    ]
    assert [a["intent"] for a in sched_actions] == [
        "schedules.dismiss_proposal:sched_prop_77",
        "schedules.confirm_proposal:sched_prop_77",
    ]

    # 4. Omitting proposal_id preserves clean bare intents without proposalId in dataModel
    bare_drive = build_drive_share_review_surface(file_name="Doc.pdf", recipient_label="Team")
    assert "proposalId" not in bare_drive["createSurface"]["dataModel"]
    bare_goal = build_goal_plan_surface(title="Read 12 books")
    assert "proposalId" not in bare_goal["createSurface"]["dataModel"]
    bare_sched = build_schedule_proposal_surface(
        title="Morning brief", cadence_label="Daily", instruction_summary="Summarize mail"
    )
    assert "proposalId" not in bare_sched["createSurface"]["dataModel"]
