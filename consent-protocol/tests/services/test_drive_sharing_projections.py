"""Real PostgreSQL receipt projections; synthetic Google provider."""

# ruff: noqa: F811 -- imported pytest fixtures

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import text

from hushh_mcp.services.drive_sharing_contract import DriveSharingError
from hushh_mcp.services.drive_sharing_projection_store import DriveSharingProjectionStore
from hushh_mcp.services.drive_sharing_service import DriveSharingService
from tests.services.test_drive_permission_executor import (  # noqa: F401
    connector_postgres_url,
    documents,
    drive,
    drive_connect,
    lifecycle,
    permission_setup,
    rows,
    sharing,
)
from tests.services.test_drive_sharing_store import MIGRATIONS, request, review


def projection_store(store):
    return DriveSharingProjectionStore(db=store.db, authority_key="synthetic-ledger-key")


async def delivery(store, request_id, *, user_id="recipient", verify=None):
    service = DriveSharingService(
        oauth=object(), store=projection_store(store), verify_recipient=verify or AsyncMock()
    )
    return await service.delivery(user_id=user_id, request_id=request_id)


@pytest.mark.asyncio
async def test_lists_are_bounded_metadata_only_and_do_not_decrypt(sharing, monkeypatch):
    prepared, _ = await review(sharing)
    await request(sharing)
    store = projection_store(sharing)
    # Only the list projection is metadata-only. Single-request status opens the
    # private request for its authorized party since 47a6fdaff4, so the guard is
    # scoped to the list calls.
    with monkeypatch.context() as listing:
        listing.setattr(
            store.sharing_cipher,
            "open",
            lambda *_args, **_kwargs: pytest.fail("list must not decrypt"),
        )
        outgoing = await store.list_requests(user_id="recipient", direction="outgoing", limit=1)
        assert outgoing["hasMore"] is True and len(outgoing["items"]) == 1
        second = await store.list_requests(
            user_id="recipient", direction="outgoing", limit=1, offset=1
        )
        assert second["items"][0]["requestId"] == prepared["requestId"]
        assert second["items"][0]["status"] == "pending"
        # Access-period fields joined the shared summary in 8e75571a82 (Drive V1
        # access period); they are request metadata, never file names or contents.
        assert set(second["items"][0]) == {
            "requestId",
            "status",
            "revision",
            "createdAt",
            "direction",
            "requestedAccessDays",
            "approvedAccessDays",
            "accessExpiresAt",
        }
        assert (await store.list_requests(user_id="unrelated", direction="incoming"))["items"] == []
    assert (await store.request_status(user_id="owner", request_id=prepared["requestId"]))[
        "direction"
    ] == "incoming"
    with pytest.raises(DriveSharingError, match="request_unavailable"):
        await store.request_status(user_id="unrelated", request_id=prepared["requestId"])


@pytest.mark.asyncio
async def test_chat_outgoing_status_is_requester_scoped_and_contains_no_private_request(sharing):
    created = await request(sharing)
    with sharing.db.engine.begin() as connection:
        connection.execute(
            text("""CREATE TABLE actor_identity_cache (
                user_id TEXT PRIMARY KEY, display_name TEXT, email TEXT
            )""")
        )
        connection.execute(
            text("""INSERT INTO actor_identity_cache(user_id,display_name,email)
                VALUES ('owner','Manish Sainani','manish@example.invalid')""")
        )
        connection.execute(
            text("""UPDATE drive_share_requests
                SET preparation_error_code='background_preparation_required'
                WHERE request_id=:id"""),
            {"id": created["requestId"]},
        )
    store = projection_store(sharing)
    file_only = await store.list_outgoing_for_chat(user_id="recipient")
    assert len(file_only["items"]) == 1
    assert file_only["items"][0]["requestType"] == "files"
    assert file_only["hasMore"] is False

    with sharing.db.engine.connect() as connection:
        with connection.connection.driver_connection.cursor() as cursor:
            cursor.execute((MIGRATIONS / "242_drive_live_query_requests.sql").read_text())
        connection.commit()
    question_id = str(uuid4())
    with sharing.db.engine.begin() as connection:
        connection.execute(
            text("""INSERT INTO drive_live_query_requests
                (request_id,user_id,requester_user_id,client_request_id,query_envelope,query_digest)
                VALUES (:id,'owner','recipient',:client,CAST(:envelope AS jsonb),:digest)"""),
            {
                "id": question_id,
                "client": str(uuid4()),
                "envelope": '{"private_question":"Which statements do you have?"}',
                "digest": "a" * 64,
            },
        )
    result = await store.list_outgoing_for_chat(user_id="recipient", limit=1)
    assert result["items"][0]["requestType"] == "question"
    assert result["hasMore"] is True
    result = await store.list_outgoing_for_chat(user_id="recipient")
    assert result == {
        "items": [
            {
                "person": "Manish Sainani",
                "requestType": "question",
                "status": "pending",
                "sentAt": result["items"][0]["sentAt"],
            },
            {
                "person": "Manish Sainani",
                "requestType": "files",
                "status": "pending",
                "sentAt": result["items"][1]["sentAt"],
            },
        ],
        "hasMore": False,
    }
    serialized = json.dumps(result)
    assert "Private six-month statements" not in serialized
    assert "Which statements do you have?" not in serialized
    assert "background_preparation_required" not in serialized
    assert created["requestId"] not in serialized
    assert question_id not in serialized
    assert (await store.list_outgoing_for_chat(user_id="unrelated"))["items"] == []


@pytest.mark.asyncio
async def test_expired_pending_request_projects_expired_without_mutation(sharing):
    created = await request(sharing)
    with sharing.db.engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE drive_share_requests SET created_at=clock_timestamp()-INTERVAL '31 days',expires_at=clock_timestamp()-INTERVAL '1 day'"
            )
        )
    assert (await sharing.request_status(user_id="recipient", request_id=created["requestId"]))[
        "status"
    ] == "expired"
    assert (
        await projection_store(sharing).list_requests(user_id="recipient", direction="outgoing")
    )["items"][0]["status"] == "expired"
    assert rows(sharing, "drive_share_requests")[0]["status"] == "pending"


@pytest.mark.asyncio
async def test_recipient_receives_only_successful_links_and_no_internal_evidence(permission_setup):
    store, executor, _, ids = permission_setup
    request_id = str(rows(store, "drive_share_requests")[0]["request_id"])
    assert (await delivery(store, request_id))["files"] == []
    await executor.grant(user_id="owner", operation_id=ids[0])
    result = await delivery(store, request_id)
    assert len(result["files"]) == 1
    assert result["files"][0]["openUrl"].startswith("https://drive.google.com/file/d/")
    assert result["status"] == "approved" and result["recordedOutcomeOnly"]
    for secret in (
        "subject",
        "recipient@example",
        "file_lock",
        "permission_id",
        "synthetic-token",
        "reviewDigest",
        "grantId",
    ):
        assert secret not in str(result)
    owner = await delivery(store, request_id, user_id="owner")
    assert len(owner["files"]) == 2
    assert sum(item["managed"] for item in owner["files"]) == 1
    assert sum("openUrl" in item for item in owner["files"]) == 1
    with pytest.raises(DriveSharingError, match="request_unavailable"):
        await delivery(store, request_id, user_id="unrelated")


@pytest.mark.asyncio
async def test_recipient_projection_hides_recorded_link_while_payment_is_unpaid(permission_setup):
    store, executor, _, ids = permission_setup
    request_id = str(rows(store, "drive_share_requests")[0]["request_id"])
    await executor.grant(user_id="owner", operation_id=ids[0])
    with store.db.engine.begin() as connection:
        connection.execute(
            text("UPDATE drive_share_requests SET payment_required=TRUE WHERE request_id=:request"),
            {"request": request_id},
        )
        connection.execute(
            text("""INSERT INTO drive_request_payment_orders
              (request_id,user_id,requester_user_id,status)
              VALUES (:request,'owner','recipient','awaiting_payment')"""),
            {"request": request_id},
        )
    recipient = await delivery(store, request_id)
    assert recipient["files"] == []
    assert recipient["paymentStatus"] == "awaiting_payment"
    assert "paymentStatus" not in await delivery(store, request_id, user_id="owner")


@pytest.mark.asyncio
async def test_changed_recipient_is_rejected_before_delivery(permission_setup):
    store, executor, _, ids = permission_setup
    await executor.grant(user_id="owner", operation_id=ids[0])
    request_id = str(rows(store, "drive_share_requests")[0]["request_id"])
    with pytest.raises(DriveSharingError, match="recipient_changed"):
        await delivery(
            store, request_id, verify=AsyncMock(side_effect=DriveSharingError("recipient_changed"))
        )


@pytest.mark.asyncio
async def test_approval_derives_generation_and_checks_authority_before_queue():
    store = SimpleNamespace(approve_review=AsyncMock())
    oauth = SimpleNamespace(
        lifecycle=SimpleNamespace(
            read=AsyncMock(return_value={"status": "connected", "connection_generation": 7})
        )
    )
    service = DriveSharingService(store=store, oauth=oauth)
    with pytest.raises(DriveSharingError, match="owner_authority_required"):
        await service.approve(user_id="owner", request_id="opaque")
    store.approve_review.assert_not_called()
    service.require_owner = AsyncMock()
    await service.approve(user_id="owner", request_id="opaque")
    service.require_owner.assert_awaited_once()
    store.approve_review.assert_awaited_once_with(
        user_id="owner", generation=7, request_id="opaque"
    )
