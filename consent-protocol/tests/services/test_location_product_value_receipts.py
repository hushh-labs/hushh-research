"""Unit tests for direct Location UI product-value receipt emissions."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services import location_public_link_writer
from hushh_mcp.services import one_location_agent_service as location_agent_module
from hushh_mcp.services import product_value_receipts as values
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
from hushh_mcp.services.one_location_circle_service import (
    OneLocationCircleError,
    OneLocationCircleService,
)
from hushh_mcp.services.one_location_nearby_presence_service import OneLocationNearbyPresenceService


@pytest.mark.parametrize(
    "kind",
    [
        "private_share",
        "sos_alert",
        "nearby_check_in",
        "nearby_check_out",
        "location_request",
        "circle_created",
        "public_link_created",
    ],
)
def test_record_location_effect_sync_accepts_all_curated_location_kinds(monkeypatch, kind: str):
    recorded = []
    monkeypatch.setattr(values.product_activity, "enabled_for", lambda uid: uid == "owner")
    monkeypatch.setattr(values, "_optional_sync", lambda cb: cb())
    monkeypatch.setattr(
        values,
        "_effect_receipt",
        lambda uid, agent, proof, source, gen: (
            recorded.append((uid, agent, proof, source, gen)) or True
        ),
    )

    values.record_location_effect_sync(
        user_id="owner",
        kind=kind,
        source_id="src-123",
        generation="gen-1",
    )

    assert recorded == [
        (
            "owner",
            "agent_location",
            "location.domain_effect.v1",
            f"location:{kind}:src-123",
            "gen-1",
        )
    ]


@pytest.mark.parametrize(
    ("kind", "source_id", "generation"),
    [
        ("unknown_kind", "src-123", "gen-1"),
        ("circle_created", "", "gen-1"),
        ("circle_created", "x" * 257, "gen-1"),
        ("circle_created", "src-123", None),
    ],
)
def test_record_location_effect_sync_rejects_invalid_inputs(
    monkeypatch, kind: str, source_id: str, generation: str | None
):
    recorded = []
    monkeypatch.setattr(values.product_activity, "enabled_for", lambda _: True)
    monkeypatch.setattr(values, "_optional_sync", lambda cb: recorded.append(cb()))

    values.record_location_effect_sync(
        user_id="owner",
        kind=kind,
        source_id=source_id,
        generation=generation,
    )

    assert recorded == []


def test_create_circle_emits_receipt_after_commit_and_skips_on_rollback(monkeypatch):
    @contextmanager
    def fake_begin():
        yield SimpleNamespace()

    fake_db = SimpleNamespace(engine=SimpleNamespace(begin=fake_begin))
    service = OneLocationCircleService(db=fake_db)
    monkeypatch.setattr(
        service,
        "create_circle_in_transaction",
        lambda conn, **kwargs: "circle-uuid-1",
    )
    monkeypatch.setattr(
        service,
        "get_circle",
        lambda *, user_id, circle_id: {"id": circle_id, "name": "Family"},
    )
    monkeypatch.setattr(values, "capture_value_epoch_sync", lambda uid: f"epoch:{uid}")
    captured = []
    monkeypatch.setattr(
        values, "record_location_effect_sync", lambda **kwargs: captured.append(kwargs)
    )

    result = service.create_circle(owner_user_id="owner-1", name="Family", kind="family")

    assert result["id"] == "circle-uuid-1"
    assert captured == [
        {
            "user_id": "owner-1",
            "kind": "circle_created",
            "source_id": "circle-uuid-1",
            "generation": "epoch:owner-1",
        }
    ]

    # Failed transaction must never emit a receipt.
    captured.clear()
    monkeypatch.setattr(
        service,
        "create_circle_in_transaction",
        lambda conn, **kwargs: (_ for _ in ()).throw(RuntimeError("boom")),
    )
    with pytest.raises(OneLocationCircleError):
        service.create_circle(owner_user_id="owner-1", name="Family", kind="family")
    assert captured == []


@pytest.mark.parametrize(
    ("reused", "command_operation_id", "expected_count"),
    [
        (False, None, 1),
        (True, None, 0),
        (False, "cmd-op-1", 0),
    ],
)
def test_create_public_invite_emits_receipt_only_for_fresh_direct_links(
    monkeypatch, reused: bool, command_operation_id: str | None, expected_count: int
):
    service = OneLocationAgentService()
    monkeypatch.setattr(location_agent_module, "_assert_sharing_not_off", lambda *a, **kw: None)
    monkeypatch.setattr(
        location_public_link_writer,
        "write_public_link",
        lambda svc, **kwargs: {
            "invite": {"id": "invite-uuid-1", "status": "active"},
            "publicUrl": "https://one.hussh.ai/l/abc",
            "reused": reused,
        },
    )
    monkeypatch.setattr(values, "capture_value_epoch_sync", lambda uid: f"epoch:{uid}")
    captured = []
    monkeypatch.setattr(
        values, "record_location_effect_sync", lambda **kwargs: captured.append(kwargs)
    )

    service.create_public_invite(
        owner_user_id="owner-1",
        duration_hours=1.0,
        command_operation_id=command_operation_id,
        command_binding=(
            {"action": "location.create_public_link", "owner": "owner-1"}
            if command_operation_id
            else None
        ),
    )

    assert len(captured) == expected_count
    if captured:
        assert captured[0] == {
            "user_id": "owner-1",
            "kind": "public_link_created",
            "source_id": "invite-uuid-1",
            "generation": "epoch:owner-1",
        }


@pytest.mark.parametrize(
    ("share_kind", "expected_receipt_kind"),
    [("share", "private_share"), ("sos", "sos_alert")],
)
def test_create_grant_direct_ui_emits_private_share_and_sos_receipts(
    monkeypatch, share_kind: str, expected_receipt_kind: str
):
    service = OneLocationAgentService()

    @contextmanager
    def fake_guard(*, owner_user_id: str, recipient_user_id: str):
        yield

    monkeypatch.setattr(service, "_assert_location_accounts_active", lambda *a, **kw: None)
    monkeypatch.setattr(location_agent_module, "_assert_sharing_not_off", lambda *a, **kw: None)
    monkeypatch.setattr(service, "_key_bound_writer_guard", fake_guard)
    monkeypatch.setattr(service, "_send_location_share_created_notification", lambda **kw: None)

    original = OneLocationAgentService.create_grant

    def routed_create_grant(self, **kwargs):
        if kwargs.get("_key_writer_guarded"):
            return {"id": "grant-uuid-1", "durationHours": 1.0}
        return original(self, **kwargs)

    monkeypatch.setattr(OneLocationAgentService, "create_grant", routed_create_grant)
    monkeypatch.setattr(values, "capture_value_epoch_sync", lambda uid: f"epoch:{uid}")
    captured = []
    monkeypatch.setattr(
        values, "record_location_effect_sync", lambda **kwargs: captured.append(kwargs)
    )

    grant = service.create_grant(
        owner_user_id="owner-1",
        recipient_user_id="recipient-1",
        recipient_key_id="key-1",
        duration_hours=1.0,
        share_kind=share_kind,
    )

    assert grant["id"] == "grant-uuid-1"
    assert captured == [
        {
            "user_id": "owner-1",
            "kind": expected_receipt_kind,
            "source_id": "grant-uuid-1",
            "generation": "epoch:owner-1",
        }
    ]


@pytest.mark.parametrize(
    ("checkout_transitioned", "command_operation_id", "expected_count"),
    [
        (True, None, 1),
        (False, None, 0),
        (True, "cmd-op-2", 0),
    ],
)
def test_nearby_checkout_emits_receipt_only_on_direct_transition(
    monkeypatch, checkout_transitioned: bool, command_operation_id: str | None, expected_count: int
):
    store = SimpleNamespace(
        checkout=lambda uid, **kw: {
            "presence_id": "presence-uuid-1",
            "version": 3,
            "checked_out": True,
            "checkout_transitioned": checkout_transitioned,
        },
        get_active_presence=lambda uid: None,
    )
    service = OneLocationNearbyPresenceService(store=store, place_rating_factory=lambda: None)
    monkeypatch.setattr(values, "capture_value_epoch_sync", lambda uid: f"epoch:{uid}")
    captured = []
    monkeypatch.setattr(
        values, "record_location_effect_sync", lambda **kwargs: captured.append(kwargs)
    )

    result = service.checkout(
        user_id="owner-1",
        command_operation_id=command_operation_id,
        presence_id="presence-uuid-1" if command_operation_id else None,
        presence_version=3 if command_operation_id else 0,
    )

    assert result["checkoutTransitioned"] is checkout_transitioned
    assert len(captured) == expected_count
    if captured:
        assert captured[0] == {
            "user_id": "owner-1",
            "kind": "nearby_check_out",
            "source_id": "presence-uuid-1:3",
            "generation": "epoch:owner-1",
        }


def test_request_access_emits_location_request_receipt_for_new_direct_ask(monkeypatch):
    service = OneLocationAgentService()

    @contextmanager
    def fake_writer():
        yield

    monkeypatch.setattr(service, "_assert_location_accounts_active", lambda *a, **kw: None)
    monkeypatch.setattr(service, "_active_grant_between", lambda **kw: None)
    monkeypatch.setattr(service, "_event_bound_writer", fake_writer)
    monkeypatch.setattr(service, "_repair_legacy_direct_request_deadlines", lambda *a, **kw: None)
    monkeypatch.setattr(service, "_identity_row", lambda uid: {"display_name": uid})
    monkeypatch.setattr(service, "_insert_event", lambda **kw: None)
    monkeypatch.setattr(service, "_send_metadata_notification", lambda **kw: None)

    now = datetime.now(timezone.utc)
    inserted_row = {
        "id": "req-uuid-1",
        "owner_user_id": "owner-1",
        "requester_user_id": "requester-1",
        "status": "pending",
        "requested_at": now,
        "expires_at": now,
        "requested_duration_hours": 1.0,
        "requested_duration_mode": "timed",
        "request_revision": 1,
        "metadata": {},
    }

    def fake_execute_one(sql: str, params=None):
        if "INSERT INTO one_location_access_requests" in sql:
            return inserted_row
        return None

    monkeypatch.setattr(service, "_execute_one", fake_execute_one)
    monkeypatch.setattr(values, "capture_value_epoch_sync", lambda uid: f"epoch:{uid}")
    captured = []
    monkeypatch.setattr(
        values, "record_location_effect_sync", lambda **kwargs: captured.append(kwargs)
    )

    req = service.request_access(
        requester_user_id="requester-1",
        owner_user_id="owner-1",
        requested_duration_hours=1.0,
        notify_owner=False,
    )

    assert req["id"] == "req-uuid-1"
    assert captured == [
        {
            "user_id": "requester-1",
            "kind": "location_request",
            "source_id": "req-uuid-1:1",
            "generation": "epoch:requester-1",
        }
    ]
