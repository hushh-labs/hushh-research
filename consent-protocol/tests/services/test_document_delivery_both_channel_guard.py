"""Real isolated SQL/HTTP tests for refusing Drive-backed document delivery when Drive sharing is off."""

# ruff: noqa: F811 -- shared isolated PostgreSQL fixtures

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import text

from api.routes import document_delivery as routes
from hushh_mcp.services.document_delivery.contracts import (
    DeliveryError,
    FinalApproval,
    Package,
    Prepare,
    key_fingerprint,
)
from hushh_mcp.services.document_delivery.intake import (
    DRIVE_DELIVERY_UNAVAILABLE_CODE,
    DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
)
from hushh_mcp.services.document_delivery.store import delivery_summary, iso
from hushh_mcp.services.drive_sharing_contract import VerifiedGoogleRecipient
from tests.helpers.document_delivery_client import (
    assert_local_watermarked_read,
    new_request,
    pay,
    prove_key,
    signed_payment_callback,
    stage,
)
from tests.services.test_document_delivery import (  # noqa: F401
    connector_postgres_url,
    delivery_app,
    delivery_system,
    documents,
    drive,
    drive_connect,
    lifecycle,
    sharing,
)


@pytest.mark.asyncio
async def test_drive_off_refuses_both_and_drive_intake_and_allows_one_end_to_end(
    delivery_system, delivery_app, monkeypatch
):
    system = delivery_system
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(
        routes,
        "_recipient",
        AsyncMock(
            return_value=VerifiedGoogleRecipient(
                "recipient", "1234567", "recipient@example.invalid", datetime.now(UTC)
            )
        ),
    )

    # Negative control 1: direct store intake with receiveThrough="both" refused with 409.
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as exc_info:
        await new_request(system, mode="both")
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    # Negative control 2: direct store intake with receiveThrough="drive" refused with 409.
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as drive_exc:
        await new_request(system, mode="drive")
    assert drive_exc.value.status == 409
    assert drive_exc.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    # Negative control 3: HTTP POST /delivery-requests with receiveThrough="both" returns HTTP 409.
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=delivery_app), base_url="https://one.invalid"
    ) as client:
        refused = await client.post(
            "/api/connectors/google_drive/sharing/delivery-requests",
            headers={"Authorization": "recipient"},
            json={
                "version": 1,
                "ownerUserId": "owner",
                "clientRequestId": str(uuid4()),
                "purpose": {"purpose": "Statements", "periodStart": None, "periodEnd": None},
                "receiveThrough": "both",
                "activityDisclosureVersion": "one-document-activity-v1",
                "activityAccepted": True,
                "recipientKeyId": "key-test",
                "recipientKeyFingerprint": key_fingerprint(system.public),
            },
        )
    assert refused.status_code == 409
    assert refused.json()["detail"] == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }
    assert "no-store" in refused.headers["cache-control"]

    with system.db.engine.connect() as connection:
        assert connection.execute(text("SELECT COUNT(*) FROM drive_share_requests")).scalar() == 0
        assert (
            connection.execute(text("SELECT COUNT(*) FROM document_delivery_contracts")).scalar()
            == 0
        )

    # Positive control: "one" full lifecycle works 100% normally with Drive sharing OFF.
    created = await new_request(system, mode="one")
    request_id = created["requestId"]
    assert created["delivery"]["receiveThrough"] == "one"
    staged = await stage(system, request_id)
    await pay(system, request_id, staged.package)
    released = await system.store.release(request_id=request_id, actor="recipient")
    assert len(released["wraps"]) == 3
    await assert_local_watermarked_read(system, request_id, released, delivery_app)
    with system.db.engine.connect() as connection:
        assert delivery_summary(connection, request_id) == {
            "expected": 1,
            "confirmed": 1,
            "unsettled": 0,
        }


@pytest.mark.asyncio
async def test_drive_off_refuses_prepare_approval_for_existing_both_contract_and_rolls_back(
    delivery_system, delivery_app, monkeypatch
):
    system = delivery_system
    # Created while Drive sharing is enabled.
    request_id = (await new_request(system, mode="both"))["requestId"]
    projection = await system.store.source_selection(request_id=request_id, actor="owner")
    idempotency_key = str(uuid4())
    prepare_payload = {
        "phase": "prepare",
        "expectedRevision": 0,
        "idempotencyKey": idempotency_key,
        "selectedFiles": projection["files"],
        "copyDisclosureVersion": "one-document-copy-v1",
        "copyAccepted": True,
        "amountCents": 2500,
        "accessExpiresAt": iso(datetime.now(UTC) + timedelta(days=1)),
    }

    # Disable Drive sharing before owner approves prepare phase.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as exc_info:
        await system.store.approve(
            request_id=request_id,
            actor="owner",
            body=Prepare.model_validate(prepare_payload),
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    # HTTP route returns structured 409 with code drive_delivery_unavailable.
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=delivery_app), base_url="https://one.invalid"
    ) as client:
        refused = await client.post(
            f"/api/connectors/google_drive/sharing/requests/{request_id}/delivery/approve",
            headers={"Authorization": "owner"},
            json=prepare_payload,
        )
    assert refused.status_code == 409
    assert refused.json()["detail"] == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }

    # Refusal rolled back completely: no status change, no receipts, no stale idempotency row.
    with system.db.engine.connect() as connection:
        contract = (
            connection.execute(
                text(
                    "SELECT status, revision FROM document_delivery_contracts WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert contract["status"] == "requested"
        assert contract["revision"] == 0
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM document_delivery_file_receipts WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM document_delivery_idempotency WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )

    # Positive control: re-enabling Drive sharing lets the same idempotencyKey succeed cleanly.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    prepared = await system.store.approve(
        request_id=request_id,
        actor="owner",
        body=Prepare.model_validate(prepare_payload),
    )
    assert prepared["status"] == "preparing_on_owner_device"
    assert prepared["revision"] == 1


@pytest.mark.asyncio
async def test_drive_off_refuses_final_approval_for_staged_both_contract_and_queues_zero_grants(
    delivery_system, delivery_app, monkeypatch
):
    system = delivery_system
    # Request created, prepared, uploaded, and staged while Drive sharing is ON.
    request_id = (await new_request(system, mode="both"))["requestId"]
    staged = await stage(system, request_id, publish=False)
    await system.store.stage_package(
        request_id=request_id,
        actor="owner",
        body=Package.model_validate(staged.package),
    )
    final_payload = {
        "phase": "final",
        "expectedRevision": 1,
        "idempotencyKey": str(uuid4()),
        "termsDigest": staged.package["termsDigest"],
        "packageDigest": staged.package["packageDigest"],
    }

    # Drive sharing is switched OFF before owner performs final approval.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as exc_info:
        await system.store.approve(
            request_id=request_id,
            actor="owner",
            body=FinalApproval.model_validate(final_payload),
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=delivery_app), base_url="https://one.invalid"
    ) as client:
        refused = await client.post(
            f"/api/connectors/google_drive/sharing/requests/{request_id}/delivery/approve",
            headers={"Authorization": "owner"},
            json=final_payload,
        )
    assert refused.status_code == 409
    assert refused.json()["detail"] == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }

    # Contract remains staged, request remains pending, and zero Drive grants are queued.
    with system.db.engine.connect() as connection:
        contract = (
            connection.execute(
                text(
                    "SELECT status, approved_at FROM document_delivery_contracts WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert contract["status"] == "staged"
        assert contract["approved_at"] is None
        assert (
            connection.execute(
                text("SELECT status FROM drive_share_requests WHERE request_id=:id"),
                {"id": request_id},
            ).scalar_one()
            == "pending"
        )
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM drive_share_permission_operations WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM drive_share_reviews WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )

    # Positive control: when Drive sharing is ON, final approval succeeds and queues the grant.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    approved = await system.store.approve(
        request_id=request_id,
        actor="owner",
        body=FinalApproval.model_validate(final_payload),
    )
    assert approved["status"] == "ready_for_buyer"
    with system.db.engine.connect() as connection:
        assert (
            connection.execute(
                text(
                    "SELECT COUNT(*) FROM drive_share_permission_operations WHERE request_id=:id AND kind='grant'"
                ),
                {"id": request_id},
            ).scalar()
            == 1
        )


@pytest.mark.asyncio
async def test_production_posture_refuses_both_via_service_and_allows_one_and_recovers_when_enabled(
    delivery_system, monkeypatch
):
    system = delivery_system
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    monkeypatch.setenv("STRIPE_MODE", "live")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_only_synthetic_delivery")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.delenv("CONNECTOR_PRODUCTION_OWNER_COHORT", raising=False)
    monkeypatch.delenv("CONNECTOR_PRODUCTION_ALL_USERS", raising=False)

    assert (await system.service.readiness(actor="recipient"))["enabled"] is True

    body_base = {
        "version": 1,
        "ownerUserId": "owner",
        "ownerPersonRef": None,
        "purpose": {"purpose": "Statements", "periodStart": None, "periodEnd": None},
        "reason": "",
        "accessDays": 30,
        "requesterActorType": "person",
        "timeZone": None,
        "expectedQuoteVersion": None,
        "activityDisclosureVersion": "one-document-activity-v1",
        "activityAccepted": True,
        "recipientKeyId": "key-test",
        "recipientKeyFingerprint": key_fingerprint(system.public),
    }
    google_recipient = VerifiedGoogleRecipient(
        "recipient", "1234567", "recipient@example.invalid", datetime.now(UTC)
    )

    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as exc_info:
        await system.service.create(
            requester="recipient",
            owner="owner",
            body={**body_base, "clientRequestId": str(uuid4()), "receiveThrough": "both"},
            google_recipient=google_recipient,
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    # In-app "one" intake and full owner approval stay available in Production with Drive sharing off.
    one_created = await system.service.create(
        requester="recipient",
        owner="owner",
        body={**body_base, "clientRequestId": str(uuid4()), "receiveThrough": "one"},
    )
    assert one_created["delivery"]["receiveThrough"] == "one"
    await stage(system, one_created["requestId"])

    # Enabling Production Drive sharing opens "both" intake and approval again.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_ALL_USERS", "true")
    both_created = await system.service.create(
        requester="recipient",
        owner="owner",
        body={**body_base, "clientRequestId": str(uuid4()), "receiveThrough": "both"},
        google_recipient=google_recipient,
    )
    assert both_created["delivery"]["receiveThrough"] == "both"
    await stage(system, both_created["requestId"])


@pytest.mark.asyncio
async def test_approved_both_order_refuses_checkout_when_drive_turns_off_before_accept_or_reserve(
    delivery_system, delivery_app, monkeypatch
):
    system = delivery_system
    request_id = (await new_request(system, mode="both"))["requestId"]
    staged = await stage(system, request_id)
    await prove_key(system, request_id)
    accepted = {
        "acceptedTermsRevision": 1,
        "acceptedTermsDigest": staged.package["termsDigest"],
        "acceptedPackageDigest": staged.package["packageDigest"],
    }

    # Turn Drive sharing off before recipient accepts terms or opens checkout.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as exc_info:
        await system.payment.checkout(
            requester_user_id="recipient", request_id=request_id, accepted_contract=accepted
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=delivery_app), base_url="https://one.invalid"
    ) as client:
        refused = await client.post(
            f"/api/connectors/google_drive/sharing/requests/{request_id}/payment/checkout",
            headers={"Authorization": "Bearer recipient"},
            json=accepted,
        )
    assert refused.status_code == 409
    assert refused.json()["detail"] == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }
    assert "no-store" in refused.headers["cache-control"]
    assert system.provider.checkout.Session.create.call_count == 0

    with system.db.engine.connect() as connection:
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM drive_request_payment_orders WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )
        assert (
            connection.execute(
                text(
                    "SELECT COUNT(*) FROM document_delivery_financial_bindings WHERE request_id=:id"
                ),
                {"id": request_id},
            ).scalar()
            == 0
        )
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM drive_request_owner_payouts WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )
        assert (
            connection.execute(
                text("SELECT accepted_at FROM document_delivery_contracts WHERE request_id=:id"),
                {"id": request_id},
            ).scalar_one()
            is None
        )

    # Also verify the reserve gate: accept succeeds while Drive is ON, then Drive turns OFF
    # during payout verification immediately before reserve runs.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    from hushh_mcp.services.document_delivery import payment_integration

    original_verify = payment_integration.verify_payout_account

    async def flip_drive_off_before_reserve(state):
        account_id = await original_verify(state)
        monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
        return account_id

    monkeypatch.setattr(payment_integration, "verify_payout_account", flip_drive_off_before_reserve)
    with pytest.raises(DeliveryError, match=DRIVE_DELIVERY_UNAVAILABLE_CODE) as reserve_exc:
        await system.payment.checkout(
            requester_user_id="recipient", request_id=request_id, accepted_contract=accepted
        )
    assert reserve_exc.value.status == 409
    assert reserve_exc.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE
    assert system.provider.checkout.Session.create.call_count == 0
    with system.db.engine.connect() as connection:
        order = (
            connection.execute(
                text(
                    "SELECT status, checkout_attempt_id, stripe_checkout_session_id, stripe_checkout_url "
                    "FROM drive_request_payment_orders WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert order["status"] == "awaiting_payment"
        assert order["checkout_attempt_id"] is None
        assert order["stripe_checkout_session_id"] is None
        assert order["stripe_checkout_url"] is None


@pytest.mark.asyncio
async def test_drive_turned_off_between_reserve_and_bind_refuses_bind_and_returns_no_link(
    delivery_system, delivery_app, monkeypatch
):
    system = delivery_system
    request_id = (await new_request(system, mode="both"))["requestId"]
    staged = await stage(system, request_id)
    await prove_key(system, request_id)
    accepted = {
        "acceptedTermsRevision": 1,
        "acceptedTermsDigest": staged.package["termsDigest"],
        "acceptedPackageDigest": staged.package["packageDigest"],
    }

    original_create = system.provider.checkout.Session.create.side_effect

    def flip_drive_off_after_reserve(**kwargs):
        session = original_create(**kwargs)
        monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
        return session

    system.provider.checkout.Session.create.side_effect = flip_drive_off_after_reserve

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=delivery_app), base_url="https://one.invalid"
    ) as client:
        refused = await client.post(
            f"/api/connectors/google_drive/sharing/requests/{request_id}/payment/checkout",
            headers={"Authorization": "Bearer recipient"},
            json=accepted,
        )

    assert refused.status_code == 409
    body = refused.json()
    assert "checkoutUrl" not in body
    assert body["detail"] == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }
    assert "no-store" in refused.headers["cache-control"]
    assert system.provider.checkout.Session.create.call_count == 1

    with system.db.engine.connect() as connection:
        order = (
            connection.execute(
                text(
                    "SELECT status, checkout_attempt_id, stripe_checkout_session_id, stripe_checkout_url "
                    "FROM drive_request_payment_orders WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert order["status"] == "awaiting_payment"
        assert order["checkout_attempt_id"] is not None
        assert order["stripe_checkout_session_id"] is None
        assert order["stripe_checkout_url"] is None

    # Positive control: restoring Drive sharing lets the reserved attempt bind cleanly.
    system.provider.checkout.Session.create.side_effect = original_create
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    checkout = await system.payment.checkout(
        requester_user_id="recipient", request_id=request_id, accepted_contract=accepted
    )
    assert checkout["checkoutUrl"].startswith("https://checkout.stripe.com/")


@pytest.mark.asyncio
async def test_payment_completed_before_drive_turned_off_still_settles_cleanly(
    delivery_system, monkeypatch
):
    system = delivery_system
    request_id = (await new_request(system, mode="both"))["requestId"]
    staged = await stage(system, request_id)
    await prove_key(system, request_id)
    accepted = {
        "acceptedTermsRevision": 1,
        "acceptedTermsDigest": staged.package["termsDigest"],
        "acceptedPackageDigest": staged.package["packageDigest"],
    }

    # Checkout completes and buyer pays while Drive sharing is still ON.
    checkout = await system.payment.checkout(
        requester_user_id="recipient", request_id=request_id, accepted_contract=accepted
    )
    assert checkout["checkoutUrl"].startswith("https://checkout.stripe.com/")
    system.provider.charge["transfer_group"] = f"drive-request-{request_id}"

    # Drive sharing turns OFF before the Stripe settlement webhook arrives.
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    await signed_payment_callback(system, request_id)

    with system.db.engine.connect() as connection:
        order = (
            connection.execute(
                text(
                    "SELECT status, paid_at, reconciliation_required, reconciliation_reason "
                    "FROM drive_request_payment_orders WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert order["status"] == "paid"
        assert order["paid_at"] is not None
        assert order["reconciliation_required"] is False
        assert order["reconciliation_reason"] is None

        obligation = (
            connection.execute(
                text(
                    "SELECT status, reconciliation_required "
                    "FROM drive_request_payment_obligations WHERE request_id=:id"
                ),
                {"id": request_id},
            )
            .mappings()
            .one()
        )
        assert obligation["status"] == "paid"
        assert obligation["reconciliation_required"] is False
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM drive_request_payment_refunds WHERE request_id=:id"),
                {"id": request_id},
            ).scalar()
            == 0
        )

    # Refund reconciliation must NOT treat this completed payment as authority_changed.
    outcome = await system.payment.reconcile_refunds(max_orders=1)
    assert outcome["succeeded"] == 0

    # Paid release stays available for the settled order.
    held = await system.store.release(request_id=request_id, actor="recipient")
    assert len(held["wraps"]) == 1
