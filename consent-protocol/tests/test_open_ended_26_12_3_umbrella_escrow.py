# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for 26.12.3 unified 24/7/366 event umbrella, hussh Coin escrow,
multi-round counter-offers, not_found zero-charge close, and migration 475."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Response

from api.routes.one import answer_requests as routes
from hushh_mcp.services import agent_event_umbrella as umbrella
from hushh_mcp.services.hussh_coin_escrow_service import (
    HUSSH_COIN_DISPLAY_NAME,
    HusshCoinEscrowError,
    format_hussh_coins,
    quote_hybrid_funding,
)
from hushh_mcp.services.pkm_answer_center_contributor import PkmAnswerCenterContributor
from hushh_mcp.services.pkm_answer_payment_service import PkmAnswerPaymentService
from hushh_mcp.services.pkm_answer_request_service import (
    AnswerRequestError,
    PkmAnswerRequestService,
    _validate_offered_amount_cents,
    infer_institution_from_question,
)


def test_migration_475_registered_with_rollback_and_checks():
    root = Path(__file__).resolve().parents[1]
    forward = root / "db/migrations/475_open_ended_negotiation_escrow_and_push.sql"
    rollback = (
        root / "db/migrations/rollback/475_open_ended_negotiation_escrow_and_push.rollback.sql"
    )
    assert forward.is_file()
    assert rollback.is_file()

    sql = forward.read_text(encoding="utf-8")
    for token in (
        "hussh_coin_escrows",
        "negotiation_state",
        "negotiation_round",
        "negotiation_history",
        "owner_steering_prompt",
        "linked_browser_task_id",
        "not_found_reason",
        "'not_found'",
        "'unified_reply'",
        "'escrow_hold'",
        "'escrow_release'",
        "'escrow_refund'",
        "'answer_request'",
    ):
        assert token in sql, f"Missing expected SQL token: {token}"

    manifest = json.loads((root / "db/release_migration_manifest.json").read_text(encoding="utf-8"))
    fname = "475_open_ended_negotiation_escrow_and_push.sql"
    assert manifest["ordered_migrations"][-1] == fname
    assert fname in manifest["groups"]["pkm"]
    assert manifest["rollback_migrations"][fname] == f"rollback/{fname[:-4]}.rollback.sql"


def test_event_umbrella_notify_only_never_wakes_microvm_and_sends_zero_pii(monkeypatch):
    captured: list[dict] = []

    def _fake_push(user_id, **kwargs):
        captured.append({"user_id": user_id, **kwargs})
        return 2

    coalescer = Mock(record_trigger=Mock())
    monkeypatch.setattr(umbrella, "send_user_data_push", _fake_push)

    res = umbrella.dispatch_agent_event(
        recipient_user_id="owner_123",
        event_type="answer_request_received",
        resource_id="req-abc",
        metadata={"engagement_mode": "owner_deferred", "has_offer": "true"},
        coalescer=coalescer,
    )
    assert res["wakePolicy"] == "notify_only"
    assert res["wokeMicrovm"] is False
    assert res["wakeDecision"] == "skipped_notify_only"
    assert res["pushedDevices"] == 2
    coalescer.record_trigger.assert_not_called()
    assert len(captured) == 1
    assert captured[0]["include_user_id"] is False
    assert "req-abc" in captured[0]["deep_link"]


def test_event_umbrella_rejects_forbidden_pii_metadata_synchronously():
    with pytest.raises(ValueError, match="forbidden metadata key"):
        umbrella.dispatch_agent_event(
            recipient_user_id="owner_123",
            event_type="answer_request_received",
            resource_id="req-abc",
            metadata={"body": "secret question text"},
        )


def test_event_umbrella_wake_fast_and_wake_batch_route_to_coalescer(monkeypatch):
    monkeypatch.setattr(umbrella, "send_user_data_push", lambda *_a, **_kw: 1)
    coalescer = Mock(record_trigger=Mock())

    fast = umbrella.dispatch_agent_event(
        recipient_user_id="owner_123",
        event_type="scheduled_goal",
        resource_id="goal-42",
        coalescer=coalescer,
        emit_push=False,
    )
    assert fast["wakePolicy"] == "wake_fast"
    assert fast["wokeMicrovm"] is True
    assert fast["wakeDecision"] == "wake_fast"

    batch = umbrella.dispatch_agent_event(
        recipient_user_id="owner_123",
        event_type="connector_gmail",
        resource_id="msg-99",
        coalescer=coalescer,
        emit_push=False,
    )
    assert batch["wakePolicy"] == "wake_batch"
    assert batch["wokeMicrovm"] is False
    assert batch["wakeDecision"] == "wake_batch"
    assert coalescer.record_trigger.call_count == 2


def test_hussh_coin_branding_formatting_and_hybrid_quotes():
    assert HUSSH_COIN_DISPLAY_NAME == "hussh Coin"
    assert format_hussh_coins(2500) == "2,500 hussh Coins ($25.00)"
    assert format_hussh_coins(1) == "1 hussh Coin ($0.01)"

    free = quote_hybrid_funding(available_wallet_coins=300, amount_coins=0)
    assert free.fully_covered_by_wallet is True
    assert free.wallet_funded_coins == 0
    assert free.stripe_shortfall_cents == 0

    full = quote_hybrid_funding(available_wallet_coins=5000, amount_coins=2500)
    assert full.fully_covered_by_wallet is True
    assert full.wallet_funded_coins == 2500
    assert full.stripe_shortfall_cents == 0

    hybrid = quote_hybrid_funding(available_wallet_coins=1200, amount_coins=2500)
    assert hybrid.fully_covered_by_wallet is False
    assert hybrid.wallet_funded_coins == 1200
    assert hybrid.stripe_shortfall_cents == 1300
    assert hybrid.as_dict()["requiresStripeCheckout"] is True

    for bad in (-100, 50, 150, 50_100, True):
        with pytest.raises(HusshCoinEscrowError, match="invalid_amount"):
            quote_hybrid_funding(available_wallet_coins=10_000, amount_coins=bad)


def test_offered_amount_validation_unified_to_whole_dollars_up_to_500():
    assert _validate_offered_amount_cents(None) is None
    assert _validate_offered_amount_cents(0) == 0
    assert _validate_offered_amount_cents(100) == 100
    assert _validate_offered_amount_cents(50_000) == 50_000
    for bad in (-1, 50, 250, 50_100, 1_000_000, True):
        with pytest.raises(AnswerRequestError, match="invalid_price"):
            _validate_offered_amount_cents(bad)
    assert infer_institution_from_question("Share your home Wi-Fi note") == "Your records"
    assert infer_institution_from_question("Latest Charles Schwab PDF") == "Charles Schwab"


async def test_consent_center_contributor_routes_deferred_counter_offers_and_not_found():
    now = datetime.now(UTC)
    sample_rows = [
        {
            "request_id": uuid4(),
            "owner_user_id": "owner_u",
            "requester_user_id": "req_u",
            "status": "awaiting_owner_engagement",
            "created_at": now,
            "question": "Share Wi-Fi guide",
            "terms_digest": None,
            "composer_consent_digest": None,
            "engagement_mode": "owner_deferred",
            "negotiation_state": "proposed",
            "negotiation_round": 1,
            "offered_amount_cents": 1500,
            "agreed_amount_cents": None,
            "linked_browser_task_id": None,
            "not_found_reason": None,
            "source_revisions": None,
            "source_kind": None,
            "vault_blob_ref": None,
            "payment_status": None,
            "amount_cents": 1500,
            "preparation_overdue": False,
            "proposed_scope_count": 0,
            "answer_staged": False,
            "answer_has_content": None,
            "requester_label": "Alex",
            "owner_label": "Sam",
            "connected": True,
        },
        {
            "request_id": uuid4(),
            "owner_user_id": "owner_u",
            "requester_user_id": "req_u",
            "status": "awaiting_owner_engagement",
            "created_at": now,
            "question": "Share hotel invoice",
            "terms_digest": None,
            "composer_consent_digest": None,
            "engagement_mode": "owner_deferred",
            "negotiation_state": "countered_by_owner",
            "negotiation_round": 2,
            "offered_amount_cents": 2500,
            "agreed_amount_cents": None,
            "linked_browser_task_id": None,
            "not_found_reason": None,
            "source_revisions": None,
            "source_kind": None,
            "vault_blob_ref": None,
            "payment_status": None,
            "amount_cents": 2500,
            "preparation_overdue": False,
            "proposed_scope_count": 0,
            "answer_staged": False,
            "answer_has_content": None,
            "requester_label": "Alex",
            "owner_label": "Sam",
            "connected": True,
        },
        {
            "request_id": uuid4(),
            "owner_user_id": "owner_u",
            "requester_user_id": "req_u",
            "status": "not_found",
            "created_at": now,
            "question": "Share 2018 receipt",
            "terms_digest": None,
            "composer_consent_digest": None,
            "engagement_mode": "owner_deferred",
            "negotiation_state": "none",
            "negotiation_round": 0,
            "offered_amount_cents": 0,
            "agreed_amount_cents": None,
            "linked_browser_task_id": None,
            "not_found_reason": "Checked Drive and wiki; no receipt found.",
            "source_revisions": None,
            "source_kind": None,
            "vault_blob_ref": None,
            "payment_status": None,
            "amount_cents": 0,
            "preparation_overdue": False,
            "proposed_scope_count": 0,
            "answer_staged": False,
            "answer_has_content": None,
            "requester_label": "Alex",
            "owner_label": "Sam",
            "connected": True,
        },
        {
            "request_id": uuid4(),
            "owner_user_id": "owner_u",
            "requester_user_id": "req_u",
            "status": "approved",
            "created_at": now,
            "question": "Share trip itinerary",
            "terms_digest": "td",
            "composer_consent_digest": None,
            "engagement_mode": "owner_deferred",
            "negotiation_state": "accepted",
            "negotiation_round": 1,
            "offered_amount_cents": 1000,
            "agreed_amount_cents": 1000,
            "linked_browser_task_id": "bt_1",
            "not_found_reason": None,
            "source_revisions": {"vault_blob_sha256": "a" * 64, "_vault_blob_terms": "td"},
            "source_kind": "unified_reply",
            "vault_blob_ref": {"sha256": "a" * 64},
            "payment_status": None,
            "amount_cents": 1000,
            "preparation_overdue": False,
            "proposed_scope_count": 0,
            "answer_staged": True,
            "answer_has_content": True,
            "requester_label": "Alex",
            "owner_label": "Sam",
            "connected": True,
        },
    ]

    class _FakeExec:
        def mappings(self):
            return self

        def all(self):
            return sample_rows

    class _FakeConn:
        def execute(self, *_a, **_kw):
            return _FakeExec()

    class _FakeSvc:
        async def _transaction(self, fn):
            return fn(_FakeConn())

    contributor = PkmAnswerCenterContributor(requests=_FakeSvc())
    owner_buckets = await contributor.collect("owner_u")
    assert len(owner_buckets["incoming_requests"]) == 1
    assert owner_buckets["incoming_requests"][0]["metadata"]["question"] == "Share Wi-Fi guide"
    assert len(owner_buckets["outgoing_requests"]) == 2
    assert any(
        item["metadata"]["answer_staged"] is True
        and item["metadata"]["question"] == "Share trip itinerary"
        and "linked_browser_task_id" not in item["metadata"]
        for item in owner_buckets["outgoing_requests"]
    )
    assert len(owner_buckets["history"]) == 1
    assert owner_buckets["history"][0]["status"] == "not_found"

    req_buckets = await contributor.collect("req_u")
    req_incoming_questions = {
        item["metadata"]["question"] for item in req_buckets["incoming_requests"]
    }
    assert req_incoming_questions == {"Share hotel invoice", "Share trip itinerary"}


def test_unified_reply_recognized_as_prepared_stage_and_escrow_entitlement():
    sha = "c" * 64
    staged = {
        "source_kind": "unified_reply",
        "has_content": True,
        "vault_blob_ref": {"sha256": sha},
        "source_revisions": {"vault_blob_sha256": sha, "_vault_blob_terms": "digest-1"},
    }
    assert PkmAnswerPaymentService._has_prepared_stage(staged, {"terms_digest": "digest-1"}) is True
    assert PkmAnswerPaymentService._has_prepared_stage(staged, {"terms_digest": "other"}) is False

    class _SeqConn:
        def __init__(self, responses):
            self._responses = list(responses)

        def execute(self, *_a, **_kw):
            val = self._responses.pop(0)
            m = Mock()
            m.mappings.return_value.first.return_value = val
            return m

    # Escrow release satisfies require_paid_answer when terms_digest matches.
    conn_ok = _SeqConn([None, {"status": "released", "terms_digest": "digest-1"}])
    PkmAnswerPaymentService.require_paid_answer(
        conn_ok,
        {"request_id": str(uuid4()), "terms_digest": "digest-1", "escrow_id": str(uuid4())},
    )


async def test_participant_state_emits_generic_coverage_when_unapproved_scopes_exist():
    req_id = str(uuid4())
    svc = PkmAnswerRequestService()

    class _FakeConn:
        def execute(self, stmt, *_a, **_kw):
            sql = str(stmt)
            m = Mock()
            if "FROM pkm_answer_request_scopes" in sql:
                m.mappings.return_value.all.return_value = [
                    {"scope": "attr.notes.general", "label": "General Notes", "approved": False}
                ]
            else:
                m.mappings.return_value.first.return_value = {
                    "owner_user_id": "owner_u",
                    "status": "approved",
                    "question": "Share travel summary",
                    "engagement_mode": "owner_deferred",
                    "format_preference": "either",
                    "remind_monthly": False,
                    "amount_cents": 1500,
                    "offered_amount_cents": 1500,
                    "agreed_amount_cents": 1500,
                    "negotiation_state": "accepted",
                    "negotiation_round": 1,
                    "negotiation_history": [],
                    "escrow_id": None,
                    "owner_steering_prompt": "Check trip wiki page",
                    "linked_browser_task_id": "bt_9",
                    "not_found_reason": None,
                    "vault_blob_ref": {
                        "scopeLabel": "Trip Notes",
                        "fileName": "tokyo-itinerary.md",
                    },
                    "delivery_source_kind": "unified_reply",
                    "requester_key_ready": True,
                    "delivery_recipient_key_id": "k1",
                    "delivery_recipient_key_active": True,
                }
            return m

    async def _tx(fn):
        return fn(_FakeConn())

    svc._transaction = _tx  # type: ignore[method-assign]
    req_view = await svc.participant_state(user_id="req_u", request_id=req_id)
    assert req_view["coverage"]["included"] == [
        {"scope": "attr.one.shared_artifact", "label": "Trip Notes (tokyo-itinerary.md)"}
    ]
    assert req_view["answerSourceKind"] == "unified_reply"
    # Owner steering prompt and browser task ID stay strictly private to owner.
    assert req_view["steeringPrompt"] is None
    assert req_view["linkedBrowserTaskId"] is None

    owner_view = await svc.participant_state(user_id="owner_u", request_id=req_id)
    assert owner_view["steeringPrompt"] == "Check trip wiki page"
    assert owner_view["linkedBrowserTaskId"] == "bt_9"


async def test_new_routes_and_vault_artifact_checkout_without_composer(monkeypatch):
    monkeypatch.setenv("PKM_ANSWER_REQUESTS_ENABLED", "true")
    monkeypatch.setenv("PKM_ANSWER_PAYMENTS_ENABLED", "true")
    monkeypatch.setenv("PKM_ANSWER_COMPOSER_ENABLED", "false")
    req_id = uuid4()

    payments = Mock(
        has_vault_artifact_stage=AsyncMock(return_value=True),
        checkout=AsyncMock(return_value={"checkoutUrl": "https://checkout.stripe.test/s1"}),
    )
    monkeypatch.setattr(routes, "_payments", lambda: payments)
    res = await routes.create_answer_checkout(req_id, Response(), "req_u")
    assert res["checkoutUrl"].startswith("https://checkout.stripe.test/")

    svc = Mock(
        counter_offer=AsyncMock(return_value={"negotiationState": "countered_by_owner"}),
        accept_offer=AsyncMock(return_value={"negotiationState": "accepted"}),
        quote_escrow=AsyncMock(return_value={"amountCoins": 2000, "stripeShortfallCents": 0}),
        pay_with_escrow=AsyncMock(return_value={"paid": True, "status": "answered"}),
        mark_not_found=AsyncMock(return_value={"status": "not_found", "charged": False}),
        link_browser_task=AsyncMock(return_value={"linkedBrowserTaskId": "bt_5"}),
    )
    monkeypatch.setattr(routes, "_requests", lambda: svc)

    assert (
        await routes.counter_offer_answer_request(
            req_id, Response(), {"amountCents": 2000, "note": "Includes screenshots"}, "owner_u"
        )
    )["negotiationState"] == "countered_by_owner"
    assert (await routes.accept_offer_answer_request(req_id, Response(), "req_u"))[
        "negotiationState"
    ] == "accepted"
    assert (await routes.quote_answer_request_escrow(req_id, Response(), "req_u"))[
        "amountCoins"
    ] == 2000
    assert (await routes.pay_answer_request_with_escrow(req_id, Response(), "req_u"))[
        "paid"
    ] is True
    assert (
        await routes.mark_answer_request_not_found(
            req_id, Response(), {"reason": "Not stored"}, "owner_u"
        )
    )["status"] == "not_found"
    assert (
        await routes.link_browser_task_to_answer_request(
            req_id, Response(), {"browserTaskId": "bt_5"}, "owner_u"
        )
    )["linkedBrowserTaskId"] == "bt_5"

    # Payments kill switch blocks escrow pay cleanly.
    monkeypatch.setenv("PKM_ANSWER_PAYMENTS_ENABLED", "false")
    with pytest.raises(HTTPException) as exc:
        await routes.pay_answer_request_with_escrow(req_id, Response(), "req_u")
    assert exc.value.status_code == 503
