# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for the zero-migration encrypted Personal Ledger, skill, and memory routing guard."""

from __future__ import annotations

import time
from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.one_adk import agent_tree, pod_personal_ledger
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.pod_personal_ledger import (
    ONE_SUBSCRIPTION_MONTHLY_USD,
    PERSONAL_LEDGER_TOOL_NAMES,
    PersonalLedgerToolset,
    PodCommitLogPersonalLedgerStore,
    clear_personal_ledger_state,
    get_savings_ledger,
    list_bill_rules,
    lookup_order_preferences,
    pod_personal_ledger_scope,
    record_order_preference,
    record_savings_entry,
    upsert_bill_rule,
)
from hushh_mcp.one_adk.skill_toolset import (
    EXPECTED_ONE_SKILL_NAMES,
    load_one_domain_skills,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced

OWNER = "owner_ledger_1"
HUSHH_ID = "hushh_owner_ledger_1"
LOG_KEY = b"K" * 32


def _ctx(
    user_id: str = OWNER,
    *,
    surface: str = "typed_chat",
    extra_state: dict[str, Any] | None = None,
) -> Any:
    state: dict[str, Any] = {
        STATE_EXECUTION_SURFACE: surface,
        STATE_USER_ID: user_id,
        **(extra_state or {}),
    }
    return SimpleNamespace(user_id=user_id, state=state)


@pytest.fixture(autouse=True)
def _reset_fallback_ledger() -> Any:
    clear_personal_ledger_state()
    yield
    clear_personal_ledger_state()


@pytest.mark.asyncio
async def test_savings_ledger_tracks_totals_vs_subscription_and_is_sub_100ms() -> None:
    ctx = _ctx()
    first = await record_savings_entry(
        category="duplicate_cut",
        merchant="Duplicate Streaming Plus",
        amount_usd=15.99,
        note="Cancelled overlapping streaming plan",
        date_iso="2026-12-10",
        tool_context=ctx,
    )
    assert first["status"] == "ok"
    assert first["total_saved_usd"] == 15.99
    assert first["subscription_monthly_usd"] == ONE_SUBSCRIPTION_MONTHLY_USD
    assert first["net_value_vs_subscription"] == 5.99
    assert first["subscription_covered"] is True

    second = await record_savings_entry(
        category="penalty_avoided",
        merchant="City Electric",
        amount_usd=25.00,
        note="Paid before late fee deadline",
        date_iso="2026-12-18",
        tool_context=ctx,
    )
    assert second["status"] == "ok"
    assert second["total_saved_usd"] == 40.99
    assert second["net_value_vs_subscription"] == 30.99
    assert second["entry_count"] == 2

    started = time.perf_counter()
    ledger = await get_savings_ledger(ctx)
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    assert elapsed_ms < 100.0
    assert ledger["status"] == "ok"
    assert ledger["total_saved_usd"] == 40.99
    assert ledger["net_value_vs_subscription"] == 30.99
    assert ledger["subscription_multiple"] == 4.1
    assert ledger["by_category_usd"] == {
        "duplicate_cut": 15.99,
        "penalty_avoided": 25.0,
        "leakage_stopped": 0.0,
    }
    assert [row["merchant"] for row in ledger["entries"]] == [
        "City Electric",
        "Duplicate Streaming Plus",
    ]


@pytest.mark.asyncio
async def test_bill_rules_anomaly_boundary_and_manage_question_asked_once() -> None:
    ctx = _ctx()

    initial = await upsert_bill_rule(
        merchant="Pacific Power",
        amount_usd=100.00,
        frequency="monthly",
        next_due_date="2027-01-15",
        tool_context=ctx,
    )
    assert initial["status"] == "ok"
    assert initial["is_anomaly"] is False
    assert initial["anomaly_percent"] == 0.0
    assert initial["should_ask_manage"] is True
    assert initial["manage_question"] == "Do you want me to manage this expenditure?"

    # Exact +20.0% is NOT strictly > 20%; manage question is NOT asked a second time.
    at_boundary = await upsert_bill_rule(
        merchant="Pacific Power",
        amount_usd=120.00,
        frequency="monthly",
        next_due_date="2027-02-15",
        tool_context=ctx,
    )
    assert at_boundary["status"] == "ok"
    assert at_boundary["anomaly_percent"] == 20.0
    assert at_boundary["is_anomaly"] is False
    assert at_boundary["should_ask_manage"] is False
    assert at_boundary["manage_question"] is None

    # >20% jump ($120 -> $145 = +20.83%) triggers deterministic spike anomaly!
    spiked = await upsert_bill_rule(
        merchant="Pacific Power",
        amount_usd=145.00,
        frequency="monthly",
        next_due_date="2027-03-15",
        manage_expenditure=True,
        reminder_schedule_id="sched_power_1",
        tool_context=ctx,
    )
    assert spiked["status"] == "ok"
    assert spiked["is_anomaly"] is True
    assert spiked["anomaly_percent"] == 20.83
    assert spiked["bill_rule"]["previous_amount_usd"] == 120.0
    assert spiked["bill_rule"]["manage_expenditure"] is True
    assert spiked["bill_rule"]["reminder_schedule_id"] == "sched_power_1"
    assert spiked["should_ask_manage"] is False

    # Add an annual bill to verify monthly equivalent calculation.
    await upsert_bill_rule(
        merchant="Cloud Backup Annual",
        amount_usd=120.00,
        frequency="annual",
        next_due_date="2027-06-01",
        manage_expenditure=False,
        tool_context=ctx,
    )
    listed = await list_bill_rules(ctx)
    assert listed["status"] == "ok"
    assert listed["count"] == 2
    assert listed["managed_count"] == 1
    assert listed["anomaly_count"] == 1
    assert listed["total_monthly_equivalent_usd"] == 155.0
    assert listed["anomalies"][0]["merchant"] == "Pacific Power"


@pytest.mark.asyncio
async def test_order_preferences_record_lookup_and_secret_refusal() -> None:
    ctx = _ctx()

    saved_rest = await record_order_preference(
        kind="order",
        name="Nopa SF",
        items=[
            {"name": "Wood-grilled pork chop", "quantity": 1, "price_usd": 38.0},
            {"name": "Little gem salad", "quantity": 1, "price_usd": 17.0},
        ],
        estimated_total_usd=55.0,
        occasion="anniversary dinner",
        favorite=True,
        notes="Corner booth if available",
        tool_context=ctx,
    )
    assert saved_rest["status"] == "ok"

    await record_order_preference(
        kind="grocery",
        name="Trader Joe's Weekly Staples",
        items=["Organic oat milk", "Sourdough loaf", "Honeycrisp apples"],
        estimated_total_usd=42.50,
        favorite=False,
        tool_context=ctx,
    )

    found = await lookup_order_preferences(ctx, kind="order", query="anniversary pork")
    assert found["status"] == "ok"
    assert found["count"] == 1
    assert found["matches"][0]["name"] == "Nopa SF"
    assert len(found["favorites"]) == 1

    # Secret refusal guard
    blocked = await record_order_preference(
        kind="order",
        name="Coffee",
        notes="Use card 4242 4242 4242 4242",
        tool_context=ctx,
    )
    assert blocked["status"] == "blocked"
    assert blocked["code"] == "PERSONAL_LEDGER_SECRET_REFUSED"


@pytest.mark.asyncio
async def test_encrypted_pod_commit_log_persistence_checkpoint_and_erasure(tmp_path: Any) -> None:
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    store = LocalObjectStore(str(tmp_path))
    log = PodCommitLog(store, LOG_KEY, owner_id=HUSHH_ID)
    ledger_store = PodCommitLogPersonalLedgerStore(log)
    ctx = _ctx()

    with pod_personal_ledger_scope(ledger_store):
        await record_savings_entry(
            category="leakage_stopped",
            merchant="Ghost Gym Membership",
            amount_usd=49.00,
            note="Stopped unused monthly gym charge",
            date_iso="2026-12-19",
            tool_context=ctx,
        )
        await upsert_bill_rule(
            merchant="Fiber Internet",
            amount_usd=70.00,
            frequency="monthly",
            next_due_date="2027-01-05",
            tool_context=ctx,
        )
        await upsert_bill_rule(
            merchant="Fiber Internet",
            amount_usd=95.00,
            frequency="monthly",
            next_due_date="2027-02-05",
            tool_context=ctx,
        )
        await record_order_preference(
            kind="restaurant",
            name="Tartine Bakery",
            items=["Country loaf", "Morning bun"],
            estimated_total_usd=22.00,
            favorite=True,
            tool_context=ctx,
        )

    # Verify sealed checkpoint exists and contains zero plaintext at rest.
    checkpoint_blob = await store.get(pod_fold_checkpoint.PERSONAL_LEDGER_KEY)
    assert checkpoint_blob is not None
    assert b"Ghost Gym" not in checkpoint_blob
    assert b"Tartine" not in checkpoint_blob

    # Fresh process log handle reads back exact decrypted state from encrypted log + checkpoint.
    restarted_log = PodCommitLog(store, LOG_KEY, owner_id=HUSHH_ID)
    restarted_store = PodCommitLogPersonalLedgerStore(restarted_log)
    with pod_personal_ledger_scope(restarted_store):
        savings = await get_savings_ledger(ctx)
        assert savings["source"] == "pod_commit_log"
        assert savings["total_saved_usd"] == 49.00
        bills = await list_bill_rules(ctx)
        assert bills["anomaly_count"] == 1
        assert bills["anomalies"][0]["merchant"] == "Fiber Internet"
        prefs = await lookup_order_preferences(ctx, kind="restaurant")
        assert prefs["count"] == 1
        assert prefs["matches"][0]["name"] == "Tartine Bakery"

    # Cryptographic erasure fences the log and seals PERSONAL_LEDGER_KEY closed.
    await restarted_log.fence_for_erasure(owner_id=HUSHH_ID, attempt_id="erase-ledger-1")
    await _close_fences(store)
    assert await store.get(pod_fold_checkpoint.PERSONAL_LEDGER_KEY) == ERASED_PROJECTION
    with pytest.raises(PodLogFenced):
        await restarted_store.read_state(OWNER)


@pytest.mark.asyncio
async def test_personal_ledger_toolset_skill_and_memory_agent_scoping() -> None:
    assert "bills-savings-and-orders" in EXPECTED_ONE_SKILL_NAMES
    skills = {s.name: s for s in load_one_domain_skills()}
    assert "bills-savings-and-orders" in skills
    skill = skills["bills-savings-and-orders"]
    assert "\u2014" not in skill.instructions
    assert "\u2013" not in skill.instructions
    assert "get_savings_ledger" in skill.instructions
    assert "prepare_bill_payment" in skill.instructions
    assert "ask_memory_agent" in skill.instructions

    toolset = PersonalLedgerToolset()
    exposed = await toolset.get_tools()
    assert tuple(t.name for t in exposed) == PERSONAL_LEDGER_TOOL_NAMES
    assert {
        "record_savings_entry",
        "get_savings_ledger",
        "upsert_bill_rule",
        "list_bill_rules",
        "record_order_preference",
        "lookup_order_preferences",
        "prepare_bill_payment",
    } == set(PERSONAL_LEDGER_TOOL_NAMES)

    roster = agent_tree._one_roster_tools(allow_receipt_tools=False)
    assert any(isinstance(entry, PersonalLedgerToolset) for entry in roster)

    # ask_memory_agent is narrowed strictly to Data Marketplace, never personal savings/bills/orders.
    memory_doc = agent_tree.ask_memory_agent.__doc__ or ""
    assert "Data Marketplace" in memory_doc
    assert "NEVER" in memory_doc
    assert "get_savings_ledger" in memory_doc

    manifest_instruction = str(agent_tree._ONE_MANIFEST.system_instruction)
    assert "Data Marketplace" in manifest_instruction
    assert "savings/bills/orders" in manifest_instruction
    assert pod_personal_ledger.ONE_SUBSCRIPTION_MONTHLY_USD == 10.0
