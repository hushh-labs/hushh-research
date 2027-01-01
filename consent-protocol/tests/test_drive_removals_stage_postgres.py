"""Real-PostgreSQL isolation proofs for the off-by-default Drive removals stage."""

# ruff: noqa: F401, F811, S106 -- imported real PostgreSQL fixtures; synthetic credentials

from __future__ import annotations

import base64
import copy
import importlib.util
import json
import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import text

from api.routes import drive_work_drain as drain_routes
from hushh_mcp.services import drive_permission_worker as permission_worker_module
from hushh_mcp.services.drive_permission_worker import DrivePermissionWorker
from hushh_mcp.services.drive_request_bulk_removal_store import DriveRequestBulkRemovalStore
from hushh_mcp.services.drive_request_bulk_removal_worker import DriveRequestBulkRemovalWorker
from hushh_mcp.services.drive_request_owner_payout_service import DriveRequestOwnerPayoutService
from hushh_mcp.services.drive_request_payment_refund_worker import DriveRequestPaymentRefundWorker
from hushh_mcp.services.drive_request_payment_refunds import _refund_candidates_sql
from hushh_mcp.services.drive_request_payment_service import DriveRequestPaymentService
from hushh_mcp.services.drive_revocation_executor import DriveRevocationExecutor
from hushh_mcp.services.drive_revocation_store import DriveRevocationStore
from hushh_mcp.services.drive_work_drain import STAGE_WORKERS, DriveWorkDrain
from hushh_mcp.services.google_drive_permission_adapter import PermissionSnapshot
from tests.services.test_drive_sharing_store import (
    approve,
    connector_postgres_url,
    documents,
    drive,
    drive_connect,
    lifecycle,
    review,
    rows,
    sharing,
)
from tests.services.test_drive_sharing_store import (
    request as create_request,
)

ROOT = Path(__file__).resolve().parents[2]
DRIVE_DEPLOY = ROOT / "deploy" / "drive"
STRIPE_ENV_KEYS = (
    "STRIPE_MODE",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PUBLISHABLE_KEY",
    "STRIPE_CONNECT_MODE",
    "STRIPE_CONNECT_SECRET_KEY",
    "STRIPE_CONNECT_WEBHOOK_SECRET",
    "STRIPE_CONNECT_TEST_WEBHOOK_SECRET",
    "STRIPE_LIVE_SECRET_KEY",
    "STRIPE_LIVE_WEBHOOK_SECRET",
    "STRIPE_LIVE_CONNECT_WEBHOOK_SECRET",
    "APP_FRONTEND_ORIGIN",
)


def _clear_stripe_and_pause_drive(monkeypatch) -> None:
    for key in STRIPE_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setenv("GOOGLE_DRIVE_LIVE", "false")
    monkeypatch.setenv("DRIVE_DOCUMENT_INDEXING", "false")


def _load_deploy_module(filename: str):
    path = DRIVE_DEPLOY / filename
    spec = importlib.util.spec_from_file_location(filename.removesuffix(".py"), path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _permission_snapshot(permission_id: str, email: str = "recipient@example.invalid"):
    return PermissionSnapshot(
        (
            {
                "id": permission_id,
                "type": "user",
                "role": "reader",
                "emailAddress": email,
                "permissionDetails": [
                    {"inherited": False, "permissionType": "file", "role": "reader"}
                ],
            },
        )
    )


def _insert_bulk_share(
    connection,
    store: DriveRequestBulkRemovalStore,
    *,
    request_id: str,
    revision: int,
    position: int,
    file_id: str,
    effect_state: str,
    permission_id: str | None = None,
    share_status: str = "queued",
    v1_statement_search: bool = False,
    safe_error_code: str | None = None,
) -> tuple[str, str]:
    share_id, search_id = str(uuid4()), str(uuid4())
    connection.execute(
        text("""INSERT INTO drive_owner_search_jobs
          (job_id,user_id,client_request_id,request_digest,connection_generation,
           consent_version,status,checkpoint_envelope,v1_statement_search)
          VALUES (:search,'owner',:client,:digest,1,'drive-owner-search-v1',
            'completed','{}'::jsonb,:v1)"""),
        {
            "search": search_id,
            "client": str(uuid4()),
            "digest": "a" * 64,
            "v1": v1_statement_search,
        },
    )
    connection.execute(
        text("""INSERT INTO drive_bulk_shares
          (share_id,user_id,search_job_id,client_request_id,request_digest,
           connection_generation,search_revision,review_digest,status,file_count,
           recipient_count,excluded_envelope,origin_request_id,origin_request_revision,
           progressive_batch,approved_at,approval_source,v1_statement_search)
          VALUES (:share,'owner',:search,:client,:digest,1,1,:review,:share_status,
            1,1,'{}'::jsonb,:request,:revision,TRUE,clock_timestamp(),'owner',:v1)"""),
        {
            "share": share_id,
            "search": search_id,
            "client": str(uuid4()),
            "digest": "b" * 64,
            "review": "c" * 64,
            "share_status": share_status,
            "request": request_id,
            "revision": revision,
            "v1": v1_statement_search,
        },
    )
    connection.execute(
        text("""INSERT INTO drive_bulk_share_files
          (share_id,user_id,position,source_job_id,source_position,file_digest,
           metadata_envelope,origin_request_id)
          VALUES (:share,'owner',:position,:search,:position,:digest,
            CAST(:metadata AS jsonb),:request)"""),
        {
            "share": share_id,
            "position": position,
            "search": search_id,
            "digest": f"{position}" * 64,
            "metadata": store._seal(
                {"id": file_id},
                user_id="owner",
                resource_id=f"{search_id}:{position}",
                purpose="owner-search-result",
            ),
            "request": request_id,
        },
    )
    connection.execute(
        text("""INSERT INTO drive_bulk_share_recipients
          (share_id,user_id,recipient_user_id,identity_envelope)
          VALUES (:share,'owner','recipient',CAST(:identity AS jsonb))"""),
        {
            "share": share_id,
            "identity": store._seal(
                {"email": "recipient@example.invalid"},
                user_id="owner",
                resource_id=f"{share_id}:recipient",
                purpose="bulk-share-recipient",
            ),
        },
    )
    receipt = (
        store._seal(
            {
                "managed": True,
                "provenance": "successful_create_after_absence_check",
                "permission_id": permission_id,
                "email": "recipient@example.invalid",
                "issuer": {"subject": "owner-google", "oauthClientId": "synthetic-client"},
            },
            user_id="owner",
            resource_id=f"{share_id}:{position}:recipient",
            purpose="bulk-share-receipt",
        )
        if permission_id is not None
        else None
    )
    connection.execute(
        text("""INSERT INTO drive_bulk_share_effects
          (share_id,user_id,position,recipient_user_id,state,receipt_envelope,safe_error_code)
          VALUES (:share,'owner',:position,'recipient',:state,CAST(:receipt AS jsonb),:error_code)"""),
        {
            "share": share_id,
            "position": position,
            "state": effect_state,
            "receipt": receipt,
            "error_code": safe_error_code,
        },
    )
    return share_id, search_id


def _seed_payment_rows(connection, *, request_id: str) -> None:
    connection.execute(
        text("""UPDATE drive_share_requests SET payment_required=TRUE
          WHERE request_id=:request"""),
        {"request": request_id},
    )
    connection.execute(
        text("""INSERT INTO drive_request_payment_orders
          (request_id,user_id,requester_user_id,amount_cents,currency,status,
           stripe_checkout_session_id,stripe_payment_intent_id,paid_at,
           reconciliation_required,reconciliation_reason,reconciliation_at,stripe_mode)
          VALUES (:request,'owner','recipient',1000,'usd','paid',
            :session,:intent,clock_timestamp(),
            TRUE,'zero_delivery',clock_timestamp(),'test')"""),
        {
            "request": request_id,
            "session": f"cs_test_{uuid4().hex[:16]}",
            "intent": f"pi_test_{uuid4().hex[:16]}",
        },
    )
    connection.execute(
        text("""INSERT INTO drive_request_payment_refunds
          (request_id,attempt_id,status)
          VALUES (:request,:attempt,'queued')"""),
        {"request": request_id, "attempt": str(uuid4())},
    )
    connection.execute(
        text("""INSERT INTO drive_request_owner_payouts
          (request_id,gross_amount_cents,currency,commission_bps,status,stripe_mode)
          VALUES (:request,1000,'usd',300,'due','test')"""),
        {"request": request_id},
    )
    connection.execute(
        text("""INSERT INTO pkm_packet_orders(stripe_checkout_session_id,stripe_mode)
          VALUES (:session,'test')"""),
        {"session": f"cs_packet_{uuid4().hex[:16]}"},
    )


def _snapshot_table(db, table: str, order_by: str) -> list[dict]:
    with db.engine.connect() as connection:
        return [
            dict(row)
            for row in connection.execute(
                text(f"SELECT * FROM {table} ORDER BY {order_by}")  # noqa: S608 - fixed test table names
            ).mappings()
        ]


def _make_poison_worker(name: str):
    return SimpleNamespace(
        run=AsyncMock(side_effect=AssertionError(f"{name} must never run in stage='removals'"))
    )


@pytest.mark.asyncio
async def test_removals_stage_processes_only_revocations_expired_shares_and_bulk_removals_in_postgres(
    sharing, monkeypatch
):
    """Real PostgreSQL end-to-end proof for stage='removals' with zero Stripe env vars."""
    # Request 1: active request holding queued & unknown grant permissions,
    # queued bulk_shares effects, and paid order/refund/payout/packet rows.
    # Every single row on Request 1 must remain 100% untouched.
    prepared_grants, grant_doc_ids = await review(sharing)
    await approve(sharing, prepared_grants, grant_doc_ids)
    request_grants = rows(sharing, "drive_share_requests")[0]
    request_grants_id = str(request_grants["request_id"])

    # Request 2: legacy succeeded grants, one explicitly confirmed for revocation,
    # plus an expired request whose succeeded grant must be materialized and revoked.
    prepared_revokes, revoke_doc_ids = await review(sharing)
    await approve(sharing, prepared_revokes, revoke_doc_ids)
    all_requests = rows(sharing, "drive_share_requests")
    request_revoke = next(
        row for row in all_requests if str(row["request_id"]) != request_grants_id
    )
    request_revoke_id = str(request_revoke["request_id"])

    # Request 3: expired share (access_expires_at in the past, access_stop_requested_at NULL)
    # carrying BOTH a succeeded legacy grant (materialize_late_legacy) AND a succeeded
    # bulk share effect (bulk_removals).
    prepared_expired, expired_doc_ids = await review(sharing)
    await approve(sharing, prepared_expired, expired_doc_ids)
    request_expired = next(
        row
        for row in rows(sharing, "drive_share_requests")
        if str(row["request_id"]) not in {request_grants_id, request_revoke_id}
    )
    request_expired_id = str(request_expired["request_id"])

    revocation_store = DriveRevocationStore(db=sharing.db, authority_key="synthetic-ledger-key")
    bulk_removal_store = DriveRequestBulkRemovalStore(db=sharing.db)

    # Mark Request 1's second grant operation as 'unknown' (expired lease) so we prove
    # BOTH queued AND unknown kind='grant' rows are untouched by SQL WHERE kind='revoke'.
    grant_ops_req1 = [
        row
        for row in rows(sharing, "drive_share_permission_operations")
        if str(row["request_id"]) == request_grants_id
    ]
    assert len(grant_ops_req1) == 2
    unknown_grant_id = str(grant_ops_req1[1]["operation_id"])

    # Mark one grant on Request 2 and one grant on Request 3 as succeeded with managed receipts.
    grant_ops_req2 = [
        row
        for row in rows(sharing, "drive_share_permission_operations")
        if str(row["request_id"]) == request_revoke_id
    ]
    grant_ops_req3 = [
        row
        for row in rows(sharing, "drive_share_permission_operations")
        if str(row["request_id"]) == request_expired_id
    ]
    explicit_parent_grant_id = str(grant_ops_req2[0]["operation_id"])
    untouched_req2_grant_id = str(grant_ops_req2[1]["operation_id"])
    # Pick the other document on Request 3 so both revocations target distinct files.
    untouched_req3_grant_id = str(grant_ops_req3[0]["operation_id"])
    expired_parent_grant_id = str(grant_ops_req3[1]["operation_id"])

    explicit_perm_id = "perm-explicit-revoke"
    expired_legacy_perm_id = "perm-expired-legacy"
    expired_bulk_perm_id = "perm-expired-bulk"

    def _seal_grant_receipt(op_id: str, perm_id: str) -> str:
        return json.dumps(
            revocation_store.sharing_cipher.seal(
                {
                    "managed": True,
                    "created": {
                        "permission_id": perm_id,
                        "email": "recipient@example.invalid",
                    },
                    "issuer": {"subject": "owner-google", "oauthClientId": "synthetic-client"},
                    "provenance": "successful_create_after_complete_absence_check",
                },
                user_id="owner",
                resource_id=op_id,
                purpose="permission-receipt",
            )
        )

    with sharing.db.engine.begin() as connection:
        # Request 1: second grant in 'unknown' with expired lease, plus queued bulk_shares
        # and payment/refund/payout/packet rows.
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='unknown',dispatched_at=clock_timestamp()-INTERVAL '5 minutes',
                  lease_id=:lease,lease_expires_at=clock_timestamp()-INTERVAL '1 minute',
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": unknown_grant_id,
                "lease": str(uuid4()),
                "receipt": json.dumps(
                    revocation_store.sharing_cipher.seal(
                        {
                            "issuer": {
                                "subject": "owner-google",
                                "oauthClientId": "synthetic-client",
                            }
                        },
                        user_id="owner",
                        resource_id=unknown_grant_id,
                        purpose="permission-receipt",
                    )
                ),
            },
        )
        _insert_bulk_share(
            connection,
            bulk_removal_store,
            request_id=request_grants_id,
            revision=request_grants["revision"],
            position=1,
            file_id="active-bulk-file-1",
            effect_state="queued",
            permission_id=None,
        )
        _seed_payment_rows(connection, request_id=request_grants_id)

        # Request 2: succeeded managed grant ready for explicit owner revocation.
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='succeeded',dispatched_at=clock_timestamp()-INTERVAL '5 minutes',
                  settled_at=clock_timestamp()-INTERVAL '4 minutes',
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": explicit_parent_grant_id,
                "receipt": _seal_grant_receipt(explicit_parent_grant_id, explicit_perm_id),
            },
        )

        # Request 3: expired share (access_expires_at in the past, access_stop_requested_at NULL)
        # with BOTH a succeeded legacy grant and a succeeded bulk share effect.
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='succeeded',dispatched_at=clock_timestamp()-INTERVAL '10 minutes',
                  settled_at=clock_timestamp()-INTERVAL '9 minutes',
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": expired_parent_grant_id,
                "receipt": _seal_grant_receipt(expired_parent_grant_id, expired_legacy_perm_id),
            },
        )
        expired_bulk_share_id, _ = _insert_bulk_share(
            connection,
            bulk_removal_store,
            request_id=request_expired_id,
            revision=request_expired["revision"],
            position=1,
            file_id="expired-bulk-file-1",
            effect_state="succeeded",
            permission_id=expired_bulk_perm_id,
        )
        connection.execute(
            text("""UPDATE drive_share_requests
              SET v1_live_request=TRUE,
                  requested_access_days=7,
                  approved_access_days=7,
                  access_expires_at=clock_timestamp()-INTERVAL '2 minutes',
                  access_stop_requested_at=NULL
              WHERE request_id=:request"""),
            {"request": request_expired_id},
        )

    # Confirm explicit owner revocation on Request 2 so a queued kind='revoke' row exists.
    prepared_stop = await revocation_store.prepare_revocation(
        user_id="owner", generation=1, request_id=request_revoke_id
    )
    confirmed_stop = await revocation_store.confirm_revocation(
        user_id="owner",
        generation=1,
        request_id=request_revoke_id,
        revision=prepared_stop["revision"],
        directive_id=prepared_stop["directiveId"],
        review_digest=prepared_stop["reviewDigest"],
        grant_ids=[explicit_parent_grant_id],
        confirmed=True,
    )
    explicit_revoke_op_id = confirmed_stop["operationIds"][0]

    # Clear EVERY Stripe env var and pause Drive sharing flags before running removals!
    _clear_stripe_and_pause_drive(monkeypatch)

    # Snapshot every table/row that MUST remain 100% untouched.
    untouched_grant_ids = {
        str(grant_ops_req1[0]["operation_id"]),
        unknown_grant_id,
        untouched_req2_grant_id,
        untouched_req3_grant_id,
    }
    grants_before = {
        str(row["operation_id"]): row
        for row in _snapshot_table(sharing.db, "drive_share_permission_operations", "operation_id")
        if str(row["operation_id"]) in untouched_grant_ids
    }
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    assert all(row["worker_inspected_at"] == epoch for row in grants_before.values())
    active_bulk_shares_before = [
        row
        for row in _snapshot_table(sharing.db, "drive_bulk_shares", "share_id")
        if str(row["origin_request_id"]) == request_grants_id
    ]
    active_bulk_effects_before = [
        row
        for row in _snapshot_table(sharing.db, "drive_bulk_share_effects", "share_id,position")
        if str(row["share_id"]) == str(active_bulk_shares_before[0]["share_id"])
    ]
    payment_orders_before = _snapshot_table(
        sharing.db, "drive_request_payment_orders", "request_id"
    )
    payment_refunds_before = _snapshot_table(
        sharing.db, "drive_request_payment_refunds", "request_id"
    )
    owner_payouts_before = _snapshot_table(sharing.db, "drive_request_owner_payouts", "request_id")
    packet_orders_before = _snapshot_table(
        sharing.db, "pkm_packet_orders", "stripe_checkout_session_id"
    )
    assert len(payment_orders_before) == 1
    assert len(payment_refunds_before) == 1
    assert len(owner_payouts_before) == 1
    assert len(packet_orders_before) == 1

    # Synthetic Google permission state keyed by file_id -> active permission IDs.
    file_permissions: dict[str, list[str]] = {}
    for row in rows(sharing, "drive_share_permission_operations"):
        if str(row["operation_id"]) == explicit_parent_grant_id:
            file_permissions.setdefault(revocation_store._plan(row)["file_id"], []).append(
                explicit_perm_id
            )
        elif str(row["operation_id"]) == expired_parent_grant_id:
            file_permissions.setdefault(revocation_store._plan(row)["file_id"], []).append(
                expired_legacy_perm_id
            )
    file_permissions.setdefault("expired-bulk-file-1", []).append(expired_bulk_perm_id)
    removed_permissions: list[str] = []

    async def fake_list_permissions(*, file_id, **_kwargs):
        perms = file_permissions.get(file_id, [])
        return PermissionSnapshot(
            tuple(_permission_snapshot(perm).permissions[0] for perm in perms)
        )

    async def fake_remove_permission(*, file_id, recorded_permission_id, **_kwargs):
        perms = file_permissions.get(file_id, [])
        assert recorded_permission_id in perms
        perms.remove(recorded_permission_id)
        removed_permissions.append(recorded_permission_id)

    adapter = SimpleNamespace(
        inspect_permission_management=AsyncMock(),
        list_permissions=AsyncMock(side_effect=fake_list_permissions),
        remove_recorded_permission=AsyncMock(side_effect=fake_remove_permission),
        create_reader=AsyncMock(
            side_effect=AssertionError("create_reader must never be called in stage='removals'")
        ),
    )
    oauth = SimpleNamespace(
        current_credential=AsyncMock(
            return_value=(
                {"connection_generation": 1},
                {
                    "accessToken": "synthetic-token",
                    "subject": "owner-google",
                    "oauthClientId": "synthetic-client",
                },
            )
        )
    )
    revocation_executor = DriveRevocationExecutor(
        store=revocation_store,
        oauth=oauth,
        adapter=adapter,
        verify_recipient=AsyncMock(
            side_effect=AssertionError("verify_recipient must never run for revocations")
        ),
    )
    permission_worker = DrivePermissionWorker(executor=revocation_executor)
    bulk_removal_worker = DriveRequestBulkRemovalWorker(
        store=bulk_removal_store, oauth=oauth, adapter=adapter
    )

    drain = DriveWorkDrain(
        permission_worker=permission_worker,
        bulk_removal_worker=bulk_removal_worker,
        bulk_share_worker=_make_poison_worker("bulk_shares"),
        checkout_worker=_make_poison_worker("checkouts"),
        refund_worker=_make_poison_worker("refunds"),
        owner_payout_worker=_make_poison_worker("owner_payouts"),
        packet_order_worker=_make_poison_worker("packet_orders"),
        document_delivery_worker=_make_poison_worker("document_deliveries"),
        notification_worker=_make_poison_worker("notifications"),
        document_worker=_make_poison_worker("documents"),
        suggestion_worker=_make_poison_worker("suggestions"),
        search_worker=_make_poison_worker("searches"),
        group_worker=_make_poison_worker("groups"),
        period_packet_worker=_make_poison_worker("period_packets"),
    )

    result = await drain.run(stage="removals")

    assert result["workers"]["bulk_removals"] == {"materialized": 1, "removed": 1}
    assert result["workers"]["permissions"] == {"materialized": 1, "succeeded": 2}
    for deferred_name in (
        "bulk_shares",
        "checkouts",
        "refunds",
        "owner_payouts",
        "packet_orders",
        "document_deliveries",
        "notifications",
        "documents",
        "suggestions",
        "searches",
        "groups",
        "period_packets",
    ):
        assert result["workers"][deferred_name] == {"deferred": 1}

    # Exact Google permissions revoked: bulk expired, explicit revoke, expired legacy revoke.
    assert set(removed_permissions) == {
        expired_bulk_perm_id,
        explicit_perm_id,
        expired_legacy_perm_id,
    }
    adapter.create_reader.assert_not_awaited()

    # Verify Postgres durable outcomes for processed removals & expired share.
    all_ops_after = _snapshot_table(sharing.db, "drive_share_permission_operations", "operation_id")
    explicit_revoke_after = next(
        row for row in all_ops_after if str(row["operation_id"]) == explicit_revoke_op_id
    )
    assert explicit_revoke_after["kind"] == "revoke"
    assert explicit_revoke_after["state"] == "succeeded"

    materialized_revokes = [
        row
        for row in all_ops_after
        if row["kind"] == "revoke" and str(row["parent_operation_id"]) == expired_parent_grant_id
    ]
    assert len(materialized_revokes) == 1
    assert materialized_revokes[0]["state"] == "succeeded"

    expired_request_after = next(
        row
        for row in _snapshot_table(sharing.db, "drive_share_requests", "request_id")
        if str(row["request_id"]) == request_expired_id
    )
    assert expired_request_after["access_stop_requested_at"] is not None

    bulk_removals_after = _snapshot_table(sharing.db, "drive_request_bulk_removals", "removal_id")
    assert len(bulk_removals_after) == 1
    assert str(bulk_removals_after[0]["share_id"]) == expired_bulk_share_id
    assert bulk_removals_after[0]["state"] == "removed"

    # Every kind='grant' row (queued AND unknown) must be 100% untouched in Postgres,
    # including worker_inspected_at remaining at epoch (proving SQL WHERE kind='revoke').
    grants_after = {
        str(row["operation_id"]): row
        for row in all_ops_after
        if str(row["operation_id"]) in untouched_grant_ids
    }
    assert grants_after == grants_before
    assert all(row["worker_inspected_at"] == epoch for row in grants_after.values())

    # Active bulk_shares, queued bulk_share_effects, and every payment/refund/payout/packet row
    # must be 100% untouched in Postgres.
    assert [
        row
        for row in _snapshot_table(sharing.db, "drive_bulk_shares", "share_id")
        if str(row["origin_request_id"]) == request_grants_id
    ] == active_bulk_shares_before
    assert [
        row
        for row in _snapshot_table(sharing.db, "drive_bulk_share_effects", "share_id,position")
        if str(row["share_id"]) == str(active_bulk_shares_before[0]["share_id"])
    ] == active_bulk_effects_before
    assert (
        _snapshot_table(sharing.db, "drive_request_payment_orders", "request_id")
        == payment_orders_before
    )
    assert (
        _snapshot_table(sharing.db, "drive_request_payment_refunds", "request_id")
        == payment_refunds_before
    )
    assert (
        _snapshot_table(sharing.db, "drive_request_owner_payouts", "request_id")
        == owner_payouts_before
    )
    assert (
        _snapshot_table(sharing.db, "pkm_packet_orders", "stripe_checkout_session_id")
        == packet_orders_before
    )


@pytest.mark.asyncio
async def test_permission_worker_due_sql_filters_grants_in_postgres(sharing, monkeypatch):
    """Prove SQL WHERE kind = 'revoke' excludes grant rows inside Postgres itself."""
    prepared, doc_ids = await review(sharing)
    await approve(sharing, prepared, doc_ids)
    request_row = rows(sharing, "drive_share_requests")[0]
    request_id = str(request_row["request_id"])
    ops = rows(sharing, "drive_share_permission_operations")
    assert len(ops) == 2
    grant_queued_id = str(ops[0]["operation_id"])
    parent_succeeded_id = str(ops[1]["operation_id"])

    store = DriveRevocationStore(db=sharing.db, authority_key="synthetic-ledger-key")
    with sharing.db.engine.begin() as connection:
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='succeeded',dispatched_at=clock_timestamp(),settled_at=clock_timestamp(),
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": parent_succeeded_id,
                "receipt": json.dumps(
                    store.sharing_cipher.seal(
                        {
                            "managed": True,
                            "created": {
                                "permission_id": "perm-sql-proof",
                                "email": "recipient@example.invalid",
                            },
                            "issuer": {
                                "subject": "owner-google",
                                "oauthClientId": "synthetic-client",
                            },
                        },
                        user_id="owner",
                        resource_id=parent_succeeded_id,
                        purpose="permission-receipt",
                    )
                ),
            },
        )

    prepared_stop = await store.prepare_revocation(
        user_id="owner", generation=1, request_id=request_id
    )
    confirmed = await store.confirm_revocation(
        user_id="owner",
        generation=1,
        request_id=request_id,
        revision=prepared_stop["revision"],
        directive_id=prepared_stop["directiveId"],
        review_digest=prepared_stop["reviewDigest"],
        grant_ids=[parent_succeeded_id],
        confirmed=True,
    )
    revoke_id = confirmed["operationIds"][0]

    _clear_stripe_and_pause_drive(monkeypatch)

    worker = DrivePermissionWorker(SimpleNamespace(store=store))
    due_rows = await worker.due(20, revocations_only=True)
    assert [str(row["operation_id"]) for row in due_rows] == [revoke_id]
    assert all(row["kind"] == "revoke" for row in due_rows)

    # Grant row's worker_inspected_at must remain at epoch in Postgres (never locked/updated).
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    after = {
        str(row["operation_id"]): row for row in rows(sharing, "drive_share_permission_operations")
    }
    assert after[grant_queued_id]["worker_inspected_at"] == epoch
    assert after[revoke_id]["worker_inspected_at"] > epoch
    assert "AND kind = 'revoke'" in str(permission_worker_module._DUE_REVOCATIONS_SQL)

    # Defense-in-depth: even if due() is forced to yield a grant row, run(revocations_only=True)
    # refuses to execute grant or reconcile.
    tampered_executor = SimpleNamespace(
        store=SimpleNamespace(materialize_late_legacy=AsyncMock(return_value=0)),
        grant=AsyncMock(),
        revoke=AsyncMock(),
        reconcile=AsyncMock(),
    )
    tampered_worker = DrivePermissionWorker(tampered_executor)
    tampered_worker.due = AsyncMock(
        return_value=[
            {
                "operation_id": grant_queued_id,
                "user_id": "owner",
                "kind": "grant",
                "state": "queued",
            }
        ]
    )
    with pytest.raises(ValueError, match="non-revoke"):
        await tampered_worker.run(revocations_only=True)
    tampered_executor.grant.assert_not_awaited()
    tampered_executor.revoke.assert_not_awaited()
    tampered_executor.reconcile.assert_not_awaited()


@pytest.mark.asyncio
async def test_removals_stage_requires_zero_stripe_env_vars_even_in_production(
    sharing, monkeypatch
):
    """Instantiating DriveWorkDrain with default non-removal factories needs zero Stripe env."""
    _clear_stripe_and_pause_drive(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    assert STAGE_WORKERS["removals"] == frozenset({"permissions", "bulk_removals"})

    permission_worker = DrivePermissionWorker(
        SimpleNamespace(
            store=DriveRevocationStore(db=sharing.db, authority_key="synthetic-ledger-key"),
            grant=AsyncMock(side_effect=AssertionError("unexpected grant")),
            revoke=AsyncMock(return_value="absent"),
            reconcile=AsyncMock(return_value="absent"),
        )
    )
    bulk_removal_worker = DriveRequestBulkRemovalWorker(
        store=DriveRequestBulkRemovalStore(db=sharing.db),
        oauth=SimpleNamespace(),
        adapter=SimpleNamespace(),
    )

    # Pass ONLY permissions and bulk_removals; every payment/refund/payout/bulk_share worker
    # remains None and must NOT be instantiated or touch Stripe.
    drain = DriveWorkDrain(
        permission_worker=permission_worker,
        bulk_removal_worker=bulk_removal_worker,
    )
    result = await drain.run(stage="removals")
    assert result["workers"]["permissions"] == {"materialized": 0}
    assert result["workers"]["bulk_removals"] == {"materialized": 0}
    assert result["workers"]["bulk_shares"] == {"deferred": 1}
    assert result["workers"]["refunds"] == {"deferred": 1}
    assert result["workers"]["owner_payouts"] == {"deferred": 1}
    assert result["workers"]["checkouts"] == {"deferred": 1}
    assert result["workers"]["packet_orders"] == {"deferred": 1}


def _route_client(monkeypatch) -> TestClient:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID", "hushh-pda")
    monkeypatch.setenv(
        "DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL",
        "drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com",
    )
    monkeypatch.setenv("DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE", "https://api.hushh.ai")
    for var in (
        "DRIVE_WORKER_MODE",
        "DRIVE_WORK_DRAIN_ENABLED",
        "DRIVE_WORKER_V1_ONLY",
        "DRIVE_WORKER_REMOVALS_ONLY",
        "DRIVE_ISSUED_MAINTENANCE_ENABLED",
        "DRIVE_REMOVALS_MAINTENANCE_ENABLED",
        "K_SERVICE",
    ):
        monkeypatch.delenv(var, raising=False)
    app = FastAPI()
    app.include_router(drain_routes.router)
    return TestClient(app)


def test_removals_route_off_by_default_and_isolated_roles(monkeypatch):
    client = _route_client(monkeypatch)
    headers = {"Authorization": "Bearer scheduler-oidc-token"}
    path = "/api/internal/drive-work/drain"
    prod_claims = {
        "email": "drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com",
        "email_verified": True,
        "iss": "https://accounts.google.com",
        "aud": "https://api.hushh.ai",
    }
    verifier = Mock(return_value=prod_claims)
    monkeypatch.setattr(drain_routes, "_verify_drive_work_drain_oidc_token", verifier)
    purge = AsyncMock()
    monkeypatch.setattr(
        drain_routes,
        "ConnectorAttemptRetention",
        lambda: SimpleNamespace(purge_batch=purge),
    )
    drain_run = AsyncMock(
        return_value={
            "workers": {
                "permissions": {"materialized": 1, "succeeded": 1},
                "bulk_removals": {"materialized": 1, "removed": 1},
            }
        }
    )
    monkeypatch.setattr(drain_routes, "DriveWorkDrain", lambda: SimpleNamespace(run=drain_run))

    # 1. Default off: 404 before OIDC.
    assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 404
    verifier.assert_not_called()

    # 2. Dedicated removals-only worker role admits ONLY stage="removals" and skips retention.
    monkeypatch.setenv("DRIVE_WORKER_MODE", "true")
    monkeypatch.setenv("DRIVE_WORK_DRAIN_ENABLED", "true")
    monkeypatch.setenv("DRIVE_WORKER_REMOVALS_ONLY", "true")
    for forbidden in (
        {},
        {"stage": "documents"},
        {"stage": "suggestions"},
        {"stage": "sharing"},
        {"stage": "groups"},
        {"stage": "v1"},
        {"stage": "issued"},
    ):
        assert client.post(path, headers=headers, json=forbidden).status_code == 400
    response = client.post(path, headers=headers, json={"stage": "removals"})
    assert response.status_code == 200
    assert response.json()["retention"] == {}
    purge.assert_not_awaited()
    drain_run.assert_awaited_once_with(
        stage="removals", max_jobs_per_worker=20, deadline_seconds=205
    )

    # Contradictory worker isolation flags fail closed (404).
    with monkeypatch.context() as conflict:
        conflict.setenv("DRIVE_WORKER_V1_ONLY", "true")
        assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 404

    # Ordinary worker mode without DRIVE_WORKER_REMOVALS_ONLY does NOT admit removals.
    with monkeypatch.context() as ordinary:
        ordinary.setenv("DRIVE_WORKER_REMOVALS_ONLY", "false")
        assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 400

    # 3. API maintenance mode for removals does NOT exist: consent-protocol fails closed (404)
    # even if DRIVE_REMOVALS_MAINTENANCE_ENABLED=true is set, and issued maintenance admits
    # ONLY stage="issued" (rejecting stage="removals" with 400).
    drain_run.reset_mock()
    monkeypatch.setenv("DRIVE_WORKER_MODE", "false")
    monkeypatch.setenv("DRIVE_WORK_DRAIN_ENABLED", "false")
    monkeypatch.setenv("DRIVE_WORKER_REMOVALS_ONLY", "false")
    monkeypatch.setenv("K_SERVICE", "consent-protocol")
    monkeypatch.setenv("DRIVE_REMOVALS_MAINTENANCE_ENABLED", "true")
    assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 404

    monkeypatch.delenv("DRIVE_REMOVALS_MAINTENANCE_ENABLED", raising=False)
    monkeypatch.setenv("DRIVE_ISSUED_MAINTENANCE_ENABLED", "true")
    assert client.post(path, headers=headers, json={"stage": "issued"}).status_code == 200
    assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 400
    assert client.post(path, headers=headers, json={"stage": "sharing"}).status_code == 400
    drain_run.assert_awaited_once_with(stage="issued", max_jobs_per_worker=20, deadline_seconds=205)
    purge.assert_not_awaited()

    # Contradictory issued maintenance + removals worker flags fail closed (404).
    with monkeypatch.context() as conflict:
        conflict.setenv("DRIVE_WORKER_REMOVALS_ONLY", "true")
        assert client.post(path, headers=headers, json={"stage": "removals"}).status_code == 404
        assert client.post(path, headers=headers, json={"stage": "issued"}).status_code == 404


def test_deploy_removals_worker_and_scheduler_contracts():
    """Verify zero-Stripe deploy scripts, contract verifiers, and non-legacy job namespace."""
    contract = _load_deploy_module("removals_worker_contract.py")
    assert not contract.JOB_NAME.startswith("drive-work-")
    assert contract.JOB_NAME == "drive-removals-prod"
    assert "DRIVE_REMOVALS_MAINTENANCE_ENABLED" not in contract.REQUIRED_ENV

    sha = "a" * 40
    image = "gcr.io/hushh-pda/consent-protocol@sha256:" + "b" * 64
    valid_revision = {
        "metadata": {"labels": {"deploy-sha": sha}},
        "status": {"conditions": [{"type": "Ready", "status": "True"}]},
        "spec": {
            "serviceAccountName": contract.RUNTIME_SERVICE_ACCOUNT,
            "containers": [
                {
                    "name": "drive-worker",
                    "image": image,
                    "env": [
                        *[
                            {"name": key, "value": value}
                            for key, value in contract.REQUIRED_ENV.items()
                        ],
                        *[
                            {"name": secret, "valueFrom": {"secretKeyRef": {"name": secret}}}
                            for secret in sorted(contract.REQUIRED_SECRETS)
                        ],
                    ],
                }
            ],
        },
    }
    contract.verify_removals_worker_revision(valid_revision, expected_sha=sha, expected_image=image)

    # Binding any Stripe secret or checkout origin MUST fail verification.
    for forbidden in (
        {"name": "STRIPE_SECRET_KEY", "valueFrom": {"secretKeyRef": {"name": "STRIPE_SECRET_KEY"}}},
        {"name": "STRIPE_MODE", "value": "live"},
        {"name": "PAYMENT_KEY", "valueFrom": {"secretKeyRef": {"name": "STRIPE_WEBHOOK_SECRET"}}},
        {
            "name": "APP_FRONTEND_ORIGIN",
            "valueFrom": {"secretKeyRef": {"name": "APP_FRONTEND_ORIGIN"}},
        },
    ):
        broken = copy.deepcopy(valid_revision)
        broken["spec"]["containers"][0]["env"].append(forbidden)
        with pytest.raises(contract.RemovalsContractError, match="Stripe"):
            contract.verify_removals_worker_revision(broken, expected_sha=sha, expected_image=image)

    # Retired API maintenance flag MUST fail verification if injected.
    with_retired_flag = copy.deepcopy(valid_revision)
    with_retired_flag["spec"]["containers"][0]["env"].append(
        {"name": "DRIVE_REMOVALS_MAINTENANCE_ENABLED", "value": "true"}
    )
    with pytest.raises(contract.RemovalsContractError, match="retired API maintenance"):
        contract.verify_removals_worker_revision(
            with_retired_flag, expected_sha=sha, expected_image=image
        )

    # Valid scheduler job for dedicated worker origin only; public API origin and sharing body rejected.
    worker_origin = "https://consent-protocol-drive-removals-worker-abc123.a.run.app"
    valid_job = {
        "name": f"projects/{contract.PROJECT}/locations/{contract.REGION}/jobs/{contract.JOB_NAME}",
        "state": "PAUSED",
        "schedule": "*/5 * * * *",
        "timeZone": "Etc/UTC",
        "attemptDeadline": "240s",
        "retryConfig": copy.deepcopy(contract.RETRY_POLICY),
        "httpTarget": {
            "uri": worker_origin + contract.DRAIN_PATH,
            "httpMethod": "POST",
            "headers": copy.deepcopy(contract.REVIEWED_HEADERS),
            "oidcToken": {
                "serviceAccountEmail": contract.SCHEDULER_ACCOUNT,
                "audience": contract.PUBLIC_ORIGIN,
            },
            "body": base64.b64encode(b'{"stage":"removals"}').decode(),
        },
    }
    verified = contract.verify_removals_scheduler_job(
        valid_job, target_origin=worker_origin, expected_state="PAUSED"
    )
    assert verified["stage"] == "removals"
    assert verified["state"] == "PAUSED"

    wrong_stage = copy.deepcopy(valid_job)
    wrong_stage["httpTarget"]["body"] = base64.b64encode(b'{"stage":"sharing"}').decode()
    with pytest.raises(contract.RemovalsContractError, match="stage=removals"):
        contract.verify_removals_scheduler_job(wrong_stage, target_origin=worker_origin)

    api_target_job = copy.deepcopy(valid_job)
    api_target_job["httpTarget"]["uri"] = contract.PUBLIC_ORIGIN + contract.DRAIN_PATH
    with pytest.raises(contract.RemovalsContractError, match="outside the reviewed boundary"):
        contract.verify_removals_scheduler_job(api_target_job, target_origin=contract.PUBLIC_ORIGIN)

    # Deploy helper must be off by default, bind zero Stripe secrets, and drop retired API flag.
    deploy_script = (DRIVE_DEPLOY / "deploy_removals_worker_prod.sh").read_text(encoding="utf-8")
    assert "STRIPE_" not in deploy_script
    assert "APP_FRONTEND_ORIGIN" not in deploy_script
    assert "DRIVE_REMOVALS_MAINTENANCE_ENABLED" not in deploy_script
    assert "DRIVE_WORKER_REMOVALS_ONLY=true" in deploy_script
    assert "drive-work-sharing-prod" not in deploy_script
    off_result = subprocess.run(  # noqa: S603 - repository shell helper
        ["bash", str(DRIVE_DEPLOY / "deploy_removals_worker_prod.sh")],
        cwd=ROOT,
        env={k: v for k, v in os.environ.items() if k != "ENABLE_PRODUCTION_DRIVE_REMOVALS_WORKER"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert off_result.returncode != 0
    assert "off by default" in off_result.stderr

    # Scheduler helper defaults paused, targets worker only, and never mutates legacy drive-work-* jobs.
    scheduler_script = (DRIVE_DEPLOY / "setup_removals_scheduler_prod.sh").read_text(
        encoding="utf-8"
    )
    assert 'ENABLE_REMOVALS_SCHEDULER="${ENABLE_REMOVALS_SCHEDULER:-false}"' in scheduler_script
    assert 'readonly JOB_NAME="drive-removals-prod"' in scheduler_script
    assert '--message-body=\'{"stage":"removals"}\'' in scheduler_script
    assert "TARGET_MODE" not in scheduler_script
    assert "DRIVE_REMOVALS_MAINTENANCE_ENABLED" not in scheduler_script
    for legacy in (
        "drive-work-drain-prod",
        "drive-work-suggestions-prod",
        "drive-work-sharing-prod",
    ):
        assert legacy not in scheduler_script

    readme = (DRIVE_DEPLOY / "README-production.md").read_text(encoding="utf-8")
    assert "DRIVE_REMOVALS_MAINTENANCE_ENABLED" not in readme
    assert "deploy-production.yml" in readme
    assert "roles/run.invoker" in readme
    assert "counts only" in readme


def _write_fake_scheduler_gcloud(bin_dir: Path) -> None:
    bin_dir.mkdir(parents=True, exist_ok=True)
    gcloud = bin_dir / "gcloud"
    gcloud.write_text(
        """#!/usr/bin/env python3
from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
log_path = Path(os.environ["MOCK_GCLOUD_LOG"])
state_path = Path(os.environ["MOCK_JOB_STATE"])
worker_url = os.environ["MOCK_WORKER_URL"]

with log_path.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")


def _flag(prefix: str) -> str | None:
    for arg in args:
        if arg.startswith(prefix):
            return arg[len(prefix) :]
    return None


def _load_job() -> dict | None:
    if not state_path.exists():
        return None
    return json.loads(state_path.read_text(encoding="utf-8"))


def _save_job(job: dict) -> None:
    state_path.write_text(json.dumps(job), encoding="utf-8")


if args[:3] == ["run", "services", "describe"]:
    print(worker_url)
    sys.exit(0)

if args[:3] == ["iam", "service-accounts", "describe"]:
    sys.exit(0)

if args[:3] == ["scheduler", "jobs", "describe"]:
    job = _load_job()
    if job is None:
        sys.exit(1)
    fmt = _flag("--format=")
    if fmt == "value(state)":
        print(job["state"])
    elif fmt == "json":
        print(json.dumps(job))
    sys.exit(0)

if args[:4] == ["scheduler", "jobs", "create", "http"]:
    body = _flag("--message-body=") or ""
    job = {
        "name": "projects/hushh-pda/locations/us-central1/jobs/drive-removals-prod",
        "state": "ENABLED",
        "schedule": _flag("--schedule="),
        "timeZone": _flag("--time-zone="),
        "attemptDeadline": _flag("--attempt-deadline="),
        "retryConfig": {
            "retryCount": int(_flag("--max-retry-attempts=") or "0"),
            "minBackoffDuration": _flag("--min-backoff="),
            "maxBackoffDuration": _flag("--max-backoff="),
            "maxDoublings": int(_flag("--max-doublings=") or "0"),
            "maxRetryDuration": "0s",
        },
        "httpTarget": {
            "uri": _flag("--uri="),
            "httpMethod": _flag("--http-method="),
            "headers": {
                "Content-Type": "application/json",
                "User-Agent": "Google-Cloud-Scheduler",
            },
            "oidcToken": {
                "serviceAccountEmail": _flag("--oidc-service-account-email="),
                "audience": _flag("--oidc-token-audience="),
            },
            "body": base64.b64encode(body.encode("utf-8")).decode("ascii"),
        },
    }
    _save_job(job)
    sys.exit(0)

if args[:3] == ["scheduler", "jobs", "pause"]:
    job = _load_job()
    if job is None:
        sys.exit(1)
    if os.environ.get("MOCK_REFUSE_PAUSE") != "1":
        job["state"] = "PAUSED"
    _save_job(job)
    sys.exit(0)

if args[:3] == ["scheduler", "jobs", "resume"]:
    job = _load_job()
    if job is None:
        sys.exit(1)
    job["state"] = "ENABLED"
    _save_job(job)
    sys.exit(0)

if args[:4] == ["scheduler", "jobs", "update", "http"]:
    job = _load_job()
    if job is None:
        sys.exit(1)
    body = _flag("--message-body=") or ""
    job["schedule"] = _flag("--schedule=")
    job["timeZone"] = _flag("--time-zone=")
    job["attemptDeadline"] = _flag("--attempt-deadline=")
    job["httpTarget"]["uri"] = _flag("--uri=")
    job["httpTarget"]["httpMethod"] = _flag("--http-method=")
    job["httpTarget"]["oidcToken"] = {
        "serviceAccountEmail": _flag("--oidc-service-account-email="),
        "audience": _flag("--oidc-token-audience="),
    }
    job["httpTarget"]["body"] = base64.b64encode(body.encode("utf-8")).decode("ascii")
    _save_job(job)
    sys.exit(0)

sys.exit(2)
""",
        encoding="utf-8",
    )
    gcloud.chmod(0o755)


def test_setup_removals_scheduler_creates_paused_without_firing_race(tmp_path: Path):
    """Prove new jobs never receive an active 5-minute schedule before pause is verified."""
    contract = _load_deploy_module("removals_worker_contract.py")
    fake_bin = tmp_path / "bin"
    _write_fake_scheduler_gcloud(fake_bin)
    worker_url = "https://consent-protocol-drive-removals-worker-abc123.a.run.app"

    # Case 1: Brand-new job creation (default off / PAUSED).
    log_file = tmp_path / "calls-create.jsonl"
    state_file = tmp_path / "job-create.json"
    env = {
        **os.environ,
        "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
        "MOCK_GCLOUD_LOG": str(log_file),
        "MOCK_JOB_STATE": str(state_file),
        "MOCK_WORKER_URL": worker_url,
    }
    env.pop("ENABLE_REMOVALS_SCHEDULER", None)
    result = subprocess.run(  # noqa: S603 - repository shell helper with local gcloud stand-in
        ["bash", str(DRIVE_DEPLOY / "setup_removals_scheduler_prod.sh")],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    verified = json.loads(result.stdout)
    assert verified["state"] == "PAUSED"
    assert verified["schedule"] == "*/5 * * * *"
    assert verified["stage"] == "removals"
    assert verified["uri"] == worker_url + contract.DRAIN_PATH

    calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    create_idx = next(
        i for i, c in enumerate(calls) if c[:4] == ["scheduler", "jobs", "create", "http"]
    )
    pause_idx = next(i for i, c in enumerate(calls) if c[:3] == ["scheduler", "jobs", "pause"])
    state_check_idx = next(
        i
        for i, c in enumerate(calls)
        if c[:3] == ["scheduler", "jobs", "describe"] and "--format=value(state)" in c
    )
    update_idx = next(
        i for i, c in enumerate(calls) if c[:4] == ["scheduler", "jobs", "update", "http"]
    )
    assert create_idx < pause_idx < state_check_idx < update_idx
    assert not any(c[:3] == ["scheduler", "jobs", "resume"] for c in calls)

    create_schedule = next(
        arg.removeprefix("--schedule=")
        for arg in calls[create_idx]
        if arg.startswith("--schedule=")
    )
    update_schedule = next(
        arg.removeprefix("--schedule=")
        for arg in calls[update_idx]
        if arg.startswith("--schedule=")
    )
    assert create_schedule not in contract.ALLOWED_SCHEDULES
    expected_inert_month = ((datetime.now(UTC).month + 5) % 12) + 1
    assert create_schedule == f"0 0 15 {expected_inert_month} *"
    assert update_schedule == "*/5 * * * *"

    # Case 2: If pause does not result in state=PAUSED, script MUST fail closed before update.
    fail_log = tmp_path / "calls-fail.jsonl"
    fail_state = tmp_path / "job-fail.json"
    fail_env = {
        **env,
        "MOCK_GCLOUD_LOG": str(fail_log),
        "MOCK_JOB_STATE": str(fail_state),
        "MOCK_REFUSE_PAUSE": "1",
    }
    failed = subprocess.run(  # noqa: S603 - repository shell helper with local gcloud stand-in
        ["bash", str(DRIVE_DEPLOY / "setup_removals_scheduler_prod.sh")],
        cwd=ROOT,
        env=fail_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert failed.returncode != 0
    assert "Refusing to set active removals schedule" in failed.stderr
    fail_calls = [json.loads(line) for line in fail_log.read_text(encoding="utf-8").splitlines()]
    assert not any(c[:4] == ["scheduler", "jobs", "update", "http"] for c in fail_calls)

    # Case 3: Existing job update with ENABLE_REMOVALS_SCHEDULER=false pauses BEFORE updating.
    update_log = tmp_path / "calls-update.jsonl"
    existing_job = json.loads(state_file.read_text(encoding="utf-8"))
    existing_job["state"] = "ENABLED"
    existing_state = tmp_path / "job-existing.json"
    existing_state.write_text(json.dumps(existing_job), encoding="utf-8")
    update_env = {
        **env,
        "MOCK_GCLOUD_LOG": str(update_log),
        "MOCK_JOB_STATE": str(existing_state),
    }
    updated = subprocess.run(  # noqa: S603 - repository shell helper with local gcloud stand-in
        ["bash", str(DRIVE_DEPLOY / "setup_removals_scheduler_prod.sh")],
        cwd=ROOT,
        env=update_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert updated.returncode == 0, updated.stderr
    update_calls = [
        json.loads(line) for line in update_log.read_text(encoding="utf-8").splitlines()
    ]
    assert not any(c[:4] == ["scheduler", "jobs", "create", "http"] for c in update_calls)
    first_pause = next(
        i for i, c in enumerate(update_calls) if c[:3] == ["scheduler", "jobs", "pause"]
    )
    first_update = next(
        i for i, c in enumerate(update_calls) if c[:4] == ["scheduler", "jobs", "update", "http"]
    )
    assert first_pause < first_update


@pytest.mark.asyncio
async def test_delivered_expired_paid_share_never_becomes_refundable_in_postgres(
    sharing, monkeypatch
):
    """Item 7 proof: normally delivered & expired paid shares never become refundable after removals."""
    # Seed 4 real paid expired requests in Postgres:
    # 1. Delivered + expired paid bulk share (with owner payout row in awaiting_delivery).
    # 2. Delivered + expired paid legacy direct-grant share.
    # 3. Delivered + expired paid document_delivery_contracts share (hosted + Drive).
    # 4. Negative control: undelivered + expired paid share (zero delivered files) -> MUST be refundable.
    created_ids: list[str] = []
    revisions: dict[str, int] = {}
    for _ in range(4):
        prepared, doc_ids = await review(sharing)
        await approve(sharing, prepared, doc_ids)
        current = next(
            row
            for row in rows(sharing, "drive_share_requests")
            if str(row["request_id"]) not in created_ids
        )
        req_id = str(current["request_id"])
        created_ids.append(req_id)
        revisions[req_id] = current["revision"]

    req_bulk_id, req_legacy_id, req_docdel_id, req_undelivered_id = created_ids

    revocation_store = DriveRevocationStore(db=sharing.db, authority_key="synthetic-ledger-key")
    bulk_removal_store = DriveRequestBulkRemovalStore(db=sharing.db)

    def _ops_for(req_id: str) -> list[dict]:
        return [
            row
            for row in rows(sharing, "drive_share_permission_operations")
            if str(row["request_id"]) == req_id
        ]

    bulk_ops = _ops_for(req_bulk_id)
    legacy_ops = _ops_for(req_legacy_id)
    docdel_ops = _ops_for(req_docdel_id)
    undelivered_ops = _ops_for(req_undelivered_id)

    legacy_grant_id = str(legacy_ops[0]["operation_id"])
    docdel_grant_id = str(docdel_ops[1]["operation_id"])

    def _seal_grant_receipt(op_id: str, perm_id: str) -> str:
        return json.dumps(
            revocation_store.sharing_cipher.seal(
                {
                    "managed": True,
                    "created": {
                        "permission_id": perm_id,
                        "email": "recipient@example.invalid",
                    },
                    "issuer": {"subject": "owner-google", "oauthClientId": "synthetic-client"},
                    "provenance": "successful_create_after_complete_absence_check",
                },
                user_id="owner",
                resource_id=op_id,
                purpose="permission-receipt",
            )
        )

    intents = {
        req_bulk_id: f"pi_test_bulk_{uuid4().hex[:12]}",
        req_legacy_id: f"pi_test_legacy_{uuid4().hex[:12]}",
        req_docdel_id: f"pi_test_docdel_{uuid4().hex[:12]}",
        req_undelivered_id: f"pi_test_undel_{uuid4().hex[:12]}",
    }

    with sharing.db.engine.begin() as connection:
        # 1. Delivered + expired paid bulk share: reject initial legacy ops so delivery
        # provenance is strictly from drive_bulk_share_effects.state='succeeded'.
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='rejected' WHERE request_id=:request"""),
            {"request": req_bulk_id},
        )
        connection.execute(
            text("""UPDATE drive_share_requests
              SET status='completed', payment_required=TRUE, v1_live_request=TRUE,
                  requested_access_days=7, approved_access_days=7,
                  access_expires_at=clock_timestamp()-INTERVAL '2 minutes',
                  access_stop_requested_at=NULL
              WHERE request_id=:request"""),
            {"request": req_bulk_id},
        )
        _insert_bulk_share(
            connection,
            bulk_removal_store,
            request_id=req_bulk_id,
            revision=revisions[req_bulk_id],
            position=1,
            file_id="paid-bulk-delivered-file-1",
            effect_state="succeeded",
            permission_id="perm-paid-bulk-delivered",
            share_status="completed",
            v1_statement_search=True,
        )
        connection.execute(
            text("""INSERT INTO drive_request_payment_orders
              (request_id,user_id,requester_user_id,amount_cents,currency,status,
               stripe_checkout_session_id,stripe_payment_intent_id,paid_at,
               reconciliation_required,stripe_mode)
              VALUES (:request,'owner','recipient',1000,'usd','paid',
                :session,:intent,clock_timestamp()-INTERVAL '20 minutes',FALSE,'test')"""),
            {
                "request": req_bulk_id,
                "session": f"cs_test_bulk_{uuid4().hex[:12]}",
                "intent": intents[req_bulk_id],
            },
        )
        connection.execute(
            text("""INSERT INTO drive_request_owner_payouts
              (request_id,gross_amount_cents,currency,commission_bps,status,
               stripe_mode,v1_statement_search)
              VALUES (:request,1000,'usd',300,'awaiting_delivery','test',TRUE)"""),
            {"request": req_bulk_id},
        )

        # 2. Delivered + expired paid legacy direct-grant share.
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='succeeded', dispatched_at=clock_timestamp()-INTERVAL '15 minutes',
                  settled_at=clock_timestamp()-INTERVAL '14 minutes',
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": legacy_grant_id,
                "receipt": _seal_grant_receipt(legacy_grant_id, "perm-paid-legacy-delivered"),
            },
        )
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='rejected'
              WHERE request_id=:request AND operation_id<>:id"""),
            {"request": req_legacy_id, "id": legacy_grant_id},
        )
        connection.execute(
            text("""UPDATE drive_share_requests
              SET status='approved', payment_required=TRUE, v1_live_request=TRUE,
                  requested_access_days=7, approved_access_days=7,
                  access_expires_at=clock_timestamp()-INTERVAL '2 minutes',
                  access_stop_requested_at=NULL
              WHERE request_id=:request"""),
            {"request": req_legacy_id},
        )
        connection.execute(
            text("""INSERT INTO drive_request_payment_orders
              (request_id,user_id,requester_user_id,amount_cents,currency,status,
               stripe_checkout_session_id,stripe_payment_intent_id,paid_at,
               reconciliation_required,stripe_mode)
              VALUES (:request,'owner','recipient',1000,'usd','paid',
                :session,:intent,clock_timestamp()-INTERVAL '19 minutes',FALSE,'test')"""),
            {
                "request": req_legacy_id,
                "session": f"cs_test_legacy_{uuid4().hex[:12]}",
                "intent": intents[req_legacy_id],
            },
        )

        # 3. Delivered + expired paid document_delivery_contracts share (hosted + Drive).
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='succeeded', dispatched_at=clock_timestamp()-INTERVAL '15 minutes',
                  settled_at=clock_timestamp()-INTERVAL '14 minutes',
                  receipt_envelope=CAST(:receipt AS jsonb)
              WHERE operation_id=:id"""),
            {
                "id": docdel_grant_id,
                "receipt": _seal_grant_receipt(docdel_grant_id, "perm-paid-docdel-delivered"),
            },
        )
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='rejected'
              WHERE request_id=:request AND operation_id<>:id"""),
            {"request": req_docdel_id, "id": docdel_grant_id},
        )
        connection.execute(
            text("""UPDATE drive_share_requests
              SET status='completed', payment_required=TRUE, v1_live_request=TRUE,
                  requested_access_days=7, approved_access_days=7,
                  access_expires_at=clock_timestamp()-INTERVAL '2 minutes',
                  access_stop_requested_at=NULL
              WHERE request_id=:request"""),
            {"request": req_docdel_id},
        )
        connection.execute(
            text("""INSERT INTO document_delivery_contracts
              (request_id,owner_user_id,recipient_user_id,receive_through,status,
               activity_disclosure_version,recipient_key_id,recipient_key_fingerprint,
               amount_cents,access_expires_at,approved_at,accepted_at)
              VALUES (:request,'owner','recipient','both','released',
                'one-document-activity-v1','key-1',:fp,
                1000,clock_timestamp()-INTERVAL '2 minutes',
                clock_timestamp()-INTERVAL '25 minutes',clock_timestamp()-INTERVAL '24 minutes')"""),
            {"request": req_docdel_id, "fp": "f" * 64},
        )
        connection.execute(
            text("""INSERT INTO document_delivery_file_receipts
              (request_id,file_ref,hosted_released_at,drive_state,grant_operation_id)
              VALUES (:request,:file_ref,clock_timestamp()-INTERVAL '20 minutes',
                'confirmed',:grant_op)"""),
            {
                "request": req_docdel_id,
                "file_ref": str(uuid4()),
                "grant_op": docdel_grant_id,
            },
        )
        connection.execute(
            text("""INSERT INTO drive_request_payment_orders
              (request_id,user_id,requester_user_id,amount_cents,currency,status,
               stripe_checkout_session_id,stripe_payment_intent_id,paid_at,
               reconciliation_required,stripe_mode)
              VALUES (:request,'owner','recipient',1000,'usd','paid',
                :session,:intent,clock_timestamp()-INTERVAL '18 minutes',FALSE,'test')"""),
            {
                "request": req_docdel_id,
                "session": f"cs_test_docdel_{uuid4().hex[:12]}",
                "intent": intents[req_docdel_id],
            },
        )

        # 4. Negative control: undelivered + expired paid share (zero delivered files).
        connection.execute(
            text("""UPDATE drive_share_permission_operations
              SET state='rejected' WHERE request_id=:request"""),
            {"request": req_undelivered_id},
        )
        connection.execute(
            text("""UPDATE drive_share_requests
              SET status='approved', payment_required=TRUE, v1_live_request=TRUE,
                  requested_access_days=7, approved_access_days=7,
                  access_expires_at=clock_timestamp()-INTERVAL '2 minutes',
                  access_stop_requested_at=NULL
              WHERE request_id=:request"""),
            {"request": req_undelivered_id},
        )
        _insert_bulk_share(
            connection,
            bulk_removal_store,
            request_id=req_undelivered_id,
            revision=revisions[req_undelivered_id],
            position=1,
            file_id="paid-undelivered-file-1",
            effect_state="failed",
            permission_id=None,
            share_status="completed",
            v1_statement_search=True,
            safe_error_code="drive_forbidden",
        )
        connection.execute(
            text("""INSERT INTO drive_request_payment_orders
              (request_id,user_id,requester_user_id,amount_cents,currency,status,
               stripe_checkout_session_id,stripe_payment_intent_id,paid_at,
               reconciliation_required,stripe_mode)
              VALUES (:request,'owner','recipient',1000,'usd','paid',
                :session,:intent,clock_timestamp()-INTERVAL '17 minutes',FALSE,'test')"""),
            {
                "request": req_undelivered_id,
                "session": f"cs_test_undel_{uuid4().hex[:12]}",
                "intent": intents[req_undelivered_id],
            },
        )

    assert len(bulk_ops) == 2 and len(undelivered_ops) == 2

    # Baseline before stage="removals": none of the 4 requests have access_stop_requested_at yet,
    # so even the undelivered request (status='approved', future request expires_at) is not yet due.
    monkeypatch.setenv("STRIPE_MODE", "test")
    with sharing.db.engine.connect() as connection:
        before_candidates = [
            str(row["request_id"])
            for row in connection.execute(
                text(
                    f"SELECT o.request_id {_refund_candidates_sql(v1_only=False)} "
                    "ORDER BY o.paid_at"
                ),
                {"stripe_mode": "test"},
            )
            .mappings()
            .all()
        ]
    assert before_candidates == []

    # Step 1: Run stage="removals" with ZERO Stripe env vars and Drive sharing paused.
    _clear_stripe_and_pause_drive(monkeypatch)

    file_permissions: dict[str, list[str]] = {
        "paid-bulk-delivered-file-1": ["perm-paid-bulk-delivered"]
    }
    for row in rows(sharing, "drive_share_permission_operations"):
        if str(row["operation_id"]) == legacy_grant_id:
            file_permissions.setdefault(revocation_store._plan(row)["file_id"], []).append(
                "perm-paid-legacy-delivered"
            )
        elif str(row["operation_id"]) == docdel_grant_id:
            file_permissions.setdefault(revocation_store._plan(row)["file_id"], []).append(
                "perm-paid-docdel-delivered"
            )
    revoked_perms: list[str] = []

    async def fake_list_permissions(*, file_id, **_kwargs):
        perms = file_permissions.get(file_id, [])
        return PermissionSnapshot(
            tuple(_permission_snapshot(perm).permissions[0] for perm in perms)
        )

    async def fake_remove_permission(*, file_id, recorded_permission_id, **_kwargs):
        perms = file_permissions.get(file_id, [])
        assert recorded_permission_id in perms
        perms.remove(recorded_permission_id)
        revoked_perms.append(recorded_permission_id)

    adapter = SimpleNamespace(
        inspect_permission_management=AsyncMock(),
        list_permissions=AsyncMock(side_effect=fake_list_permissions),
        remove_recorded_permission=AsyncMock(side_effect=fake_remove_permission),
        create_reader=AsyncMock(side_effect=AssertionError("create_reader forbidden")),
    )
    oauth = SimpleNamespace(
        current_credential=AsyncMock(
            return_value=(
                {"connection_generation": 1},
                {
                    "accessToken": "synthetic-token",
                    "subject": "owner-google",
                    "oauthClientId": "synthetic-client",
                },
            )
        )
    )
    drain = DriveWorkDrain(
        permission_worker=DrivePermissionWorker(
            executor=DriveRevocationExecutor(
                store=revocation_store,
                oauth=oauth,
                adapter=adapter,
                verify_recipient=AsyncMock(
                    side_effect=AssertionError("verify_recipient forbidden")
                ),
            )
        ),
        bulk_removal_worker=DriveRequestBulkRemovalWorker(
            store=bulk_removal_store, oauth=oauth, adapter=adapter
        ),
        bulk_share_worker=_make_poison_worker("bulk_shares"),
        checkout_worker=_make_poison_worker("checkouts"),
        refund_worker=_make_poison_worker("refunds"),
        owner_payout_worker=_make_poison_worker("owner_payouts"),
        packet_order_worker=_make_poison_worker("packet_orders"),
        document_delivery_worker=_make_poison_worker("document_deliveries"),
        notification_worker=_make_poison_worker("notifications"),
        document_worker=_make_poison_worker("documents"),
        suggestion_worker=_make_poison_worker("suggestions"),
        search_worker=_make_poison_worker("searches"),
        group_worker=_make_poison_worker("groups"),
        period_packet_worker=_make_poison_worker("period_packets"),
    )

    removals_result = await drain.run(stage="removals")
    assert removals_result["workers"]["bulk_removals"] == {"materialized": 1, "removed": 1}
    assert removals_result["workers"]["permissions"] == {"materialized": 2, "succeeded": 2}
    assert set(revoked_perms) == {
        "perm-paid-bulk-delivered",
        "perm-paid-legacy-delivered",
        "perm-paid-docdel-delivered",
    }

    # Confirm stage="removals" stamped access_stop_requested_at on ALL 4 expired requests
    # and transitioned the 'approved' legacy request to 'partial' (exercising
    # repair_paid_request_authority during refund reconciliation).
    req_by_id = {
        str(row["request_id"]): row
        for row in _snapshot_table(sharing.db, "drive_share_requests", "request_id")
    }
    for req_id in created_ids:
        assert req_by_id[req_id]["access_stop_requested_at"] is not None
    assert req_by_id[req_legacy_id]["status"] == "partial"

    # Step 2: Advance owner payout for the delivered + expired paid bulk share ->
    # must settle to awaiting_fee with refund_amount_cents=0, NEVER awaiting_refund.
    payout_service = DriveRequestOwnerPayoutService(db=sharing.db)
    with sharing.db.engine.begin() as connection:
        payout_outcome = payout_service._advance_delivery(connection, req_bulk_id)
    assert payout_outcome == "awaiting_fee"
    payout_row = next(
        row
        for row in _snapshot_table(sharing.db, "drive_request_owner_payouts", "request_id")
        if str(row["request_id"]) == req_bulk_id
    )
    assert payout_row["status"] == "awaiting_fee"
    assert payout_row["confirmed_files"] == 1
    assert payout_row["expected_files"] == 1
    assert payout_row["retained_amount_cents"] == 1000
    assert payout_row["refund_amount_cents"] == 0

    # Step 3: Run the REAL refund candidate SQL directly against Postgres (both modes).
    # ONLY the undelivered negative control may appear; all 3 delivered expired paid shares
    # MUST be excluded even though access_stop_requested_at is now stamped.
    monkeypatch.setenv("STRIPE_MODE", "test")
    with sharing.db.engine.connect() as connection:
        for v1_only in (False, True):
            candidate_ids = [
                str(row["request_id"])
                for row in connection.execute(
                    text(
                        f"SELECT o.request_id {_refund_candidates_sql(v1_only=v1_only)} "
                        "ORDER BY o.paid_at"
                    ),
                    {"stripe_mode": "test"},
                )
                .mappings()
                .all()
            ]
            assert candidate_ids == [req_undelivered_id], (
                f"Expected only undelivered control for v1_only={v1_only}, got {candidate_ids}"
            )
        summary = (
            connection.execute(
                text("SELECT * FROM document_delivery_summary_for(CAST(:req AS uuid))"),
                {"req": req_docdel_id},
            )
            .mappings()
            .one()
        )
        assert dict(summary) == {"expected": 1, "confirmed": 1, "unsettled": 0}

    # Step 4: Run the REAL DriveRequestPaymentRefundWorker with Stripe enabled.
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_local_only_synthetic")
    monkeypatch.setenv("STRIPE_WEBHOOK_SECRET", "whsec_payment_test_secret")
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://one.hushh.ai")

    created_refunds: list[tuple[str, int]] = []

    def fake_refund_create(*, payment_intent, amount, **_kwargs):
        created_refunds.append((payment_intent, amount))
        return {
            "id": f"re_test_{uuid4().hex[:12]}",
            "payment_intent": payment_intent,
            "amount": amount,
            "currency": "usd",
            "status": "succeeded",
        }

    fake_stripe = SimpleNamespace(
        Refund=SimpleNamespace(
            list=Mock(return_value={"data": [], "has_more": False}),
            create=Mock(side_effect=fake_refund_create),
            retrieve=Mock(side_effect=AssertionError("unexpected retrieve")),
        )
    )
    refund_worker = DriveRequestPaymentRefundWorker(
        service=DriveRequestPaymentService(db=sharing.db, stripe_api=fake_stripe)
    )
    refund_result = await refund_worker.run(max_jobs=4, deadline_seconds=35)

    assert refund_result == {
        "outcomes": {
            "claimed": 1,
            "succeeded": 1,
            "pending": 0,
            "unknown": 0,
            "failed": 0,
            "manual_review": 0,
        }
    }
    assert created_refunds == [(intents[req_undelivered_id], 1000)]

    # Verify Postgres durable payment/refund tables: ZERO refunds and ZERO reconciliation flags
    # on all 3 normally delivered + expired paid shares.
    refunds_by_req = {
        str(row["request_id"]): row
        for row in _snapshot_table(sharing.db, "drive_request_payment_refunds", "request_id")
    }
    assert set(refunds_by_req) == {req_undelivered_id}
    assert refunds_by_req[req_undelivered_id]["status"] == "succeeded"

    orders_by_req = {
        str(row["request_id"]): row
        for row in _snapshot_table(sharing.db, "drive_request_payment_orders", "request_id")
    }
    obligations_by_req = {
        str(row["request_id"]): row
        for row in _snapshot_table(sharing.db, "drive_request_payment_obligations", "request_id")
    }
    for delivered_req_id in (req_bulk_id, req_legacy_id, req_docdel_id):
        assert delivered_req_id not in refunds_by_req
        assert orders_by_req[delivered_req_id]["status"] == "paid"
        assert orders_by_req[delivered_req_id]["reconciliation_required"] is False
        assert obligations_by_req[delivered_req_id]["status"] == "paid"
        assert obligations_by_req[delivered_req_id]["reconciliation_required"] is False
    assert orders_by_req[req_undelivered_id]["status"] == "refunded"
