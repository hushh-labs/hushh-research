"""Unit tests for refusing Drive-backed hosted document delivery while Drive sharing is off."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from api.routes.document_delivery import _delivery_error_detail
from hushh_mcp.services.document_delivery import approval, checkout, intake, payment_integration
from hushh_mcp.services.document_delivery.contracts import (
    DeliveryError,
    FinalApproval,
    Prepare,
)
from hushh_mcp.services.document_delivery.intake import (
    DRIVE_DELIVERY_UNAVAILABLE_CODE,
    DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    DriveDeliveryUnavailableError,
    require_drive_delivery_available,
)
from hushh_mcp.services.document_delivery.store import iso


def _clear_feature_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "ENVIRONMENT",
        "HUSHH_DEPLOY_ENV",
        "PROTECTED_DOCUMENT_DELIVERY_ENABLED",
        "DRIVE_DOCUMENT_SHARING",
        "CONNECTOR_INTERNAL_OWNER_COHORT",
        "CONNECTOR_UAT_ALL_USERS",
        "CONNECTOR_PRODUCTION_OWNER_COHORT",
        "CONNECTOR_PRODUCTION_ALL_USERS",
    ):
        monkeypatch.delenv(name, raising=False)


class _FakeIntakeStore:
    def __init__(self) -> None:
        self.row_calls = 0
        self.inserted = False

    async def _transaction(self, operation):
        return operation(MagicMock())

    def _relationship(self, connection, owner, requester):
        return None

    def schema_ready(self, connection) -> bool:
        return True

    def _row(self, connection, query, params):
        self.row_calls += 1
        return None


class _FakeApprovalStore:
    def __init__(self, *, receive_through: str, status: str = "requested", revision: int = 0):
        self.connection = MagicMock()
        self.request = {
            "request_id": str(uuid4()),
            "user_id": "owner",
            "recipient_user_id": "recipient",
            "status": "pending",
            "expires_at": datetime.now(UTC) + timedelta(days=10),
        }
        self.contract = {
            "request_id": self.request["request_id"],
            "owner_user_id": "owner",
            "recipient_user_id": "recipient",
            "receive_through": receive_through,
            "status": status,
            "revision": revision,
            "access_expires_at": datetime.now(UTC) + timedelta(days=5),
            "preparation_expires_at": datetime.now(UTC) + timedelta(minutes=20),
            "current_package_id": str(uuid4()) if status == "staged" else None,
            "amount_cents": 2500,
        }
        self.phase_reached: str | None = None

    async def _transaction(self, operation):
        return operation(self.connection)

    def _locked(self, connection, *, request_id, actor, owner_only=False):
        return self.request, self.contract

    def _idempotent(self, connection, request_id, key, operation, body):
        return None

    @staticmethod
    def _current(request, contract, *, allow_approved=True):
        return None

    @staticmethod
    def _revision(contract, expected):
        return None

    @staticmethod
    def _no_payment_attempt(connection, request_id):
        return None

    def _notify_setup_changed(self, connection, request):
        return None

    def _result(self, connection, request_id, key, result):
        return result

    def _projection(self, connection, request, contract, actor, *, include_owner_source=False):
        return {
            "requestId": str(request["request_id"]),
            "receiveThrough": contract["receive_through"],
        }


def _prepare_body() -> Prepare:
    return Prepare.model_validate(
        {
            "phase": "prepare",
            "expectedRevision": 0,
            "idempotencyKey": str(uuid4()),
            "selectedFiles": [
                {
                    "fileRef": str(uuid4()),
                    "documentId": str(uuid4()),
                    "providerFileId": "provider-file-1",
                    "name": "statement.pdf",
                    "mimeType": "application/pdf",
                    "size": 128,
                    "sourceRevision": "1",
                    "sourceSha256": None,
                }
            ],
            "copyDisclosureVersion": "one-document-copy-v1",
            "copyAccepted": True,
            "amountCents": 2500,
            "accessExpiresAt": iso(datetime.now(UTC) + timedelta(days=1)),
        }
    )


def _final_body() -> FinalApproval:
    return FinalApproval.model_validate(
        {
            "phase": "final",
            "expectedRevision": 1,
            "idempotencyKey": str(uuid4()),
            "termsDigest": "a" * 64,
            "packageDigest": "b" * 64,
        }
    )


def test_drive_delivery_unavailable_error_message_is_plain_user_facing(monkeypatch):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")

    with pytest.raises(DeliveryError) as exc_info:
        require_drive_delivery_available(
            owner="owner", recipient="recipient", receive_through="both"
        )

    error = exc_info.value
    assert error.code == DRIVE_DELIVERY_UNAVAILABLE_CODE == "drive_delivery_unavailable"
    assert error.status == 409
    assert error.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE
    assert "Google Drive" in error.message
    assert "One" in error.message
    assert "\u2014" not in error.message and "\u2013" not in error.message
    for forbidden in (
        "DRIVE_DOCUMENT_SHARING",
        "drive_document_sharing",
        "PROTECTED_DOCUMENT_DELIVERY",
        "drive-work-sharing",
    ):
        assert forbidden not in error.message


@pytest.mark.asyncio
@pytest.mark.parametrize("environment", ["production", "uat", "dev", "test"])
@pytest.mark.parametrize("channel", ["both", "drive", "BOTH", " drive "])
async def test_intake_refuses_drive_channels_when_drive_sharing_off(
    monkeypatch, environment, channel
):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(intake, "lock_connection_graph_users", lambda *args, **kwargs: None)

    store = _FakeIntakeStore()
    with pytest.raises(DeliveryError, match="drive_delivery_unavailable") as exc_info:
        await intake.create(
            store,
            requester="recipient",
            owner="owner",
            body={"receiveThrough": channel, "clientRequestId": str(uuid4())},
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE
    assert store.row_calls == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("environment", ["production", "uat", "dev", "test"])
async def test_intake_allows_one_channel_when_drive_sharing_off(monkeypatch, environment):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(intake, "lock_connection_graph_users", lambda *args, **kwargs: None)
    monkeypatch.setattr(intake, "_pin_recipient", lambda *args, **kwargs: "f" * 64)
    monkeypatch.setattr(
        intake,
        "_insert_contract",
        lambda *args, **kwargs: {"requestId": "ok", "delivery": {"receiveThrough": "one"}},
    )

    store = _FakeIntakeStore()
    result = await intake.create(
        store,
        requester="recipient",
        owner="owner",
        body={"receiveThrough": "one", "clientRequestId": str(uuid4())},
    )
    assert result["delivery"]["receiveThrough"] == "one"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "env_vars",
    [
        {
            "ENVIRONMENT": "production",
            "DRIVE_DOCUMENT_SHARING": "true",
            "CONNECTOR_PRODUCTION_OWNER_COHORT": "owner,recipient",
        },
        {
            "ENVIRONMENT": "production",
            "DRIVE_DOCUMENT_SHARING": "true",
            "CONNECTOR_PRODUCTION_ALL_USERS": "true",
        },
        {
            "ENVIRONMENT": "test",
            "DRIVE_DOCUMENT_SHARING": "true",
            "CONNECTOR_INTERNAL_OWNER_COHORT": "owner,recipient",
        },
    ],
)
async def test_intake_allows_both_channel_when_drive_sharing_on(monkeypatch, env_vars):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    for key, value in env_vars.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(intake, "lock_connection_graph_users", lambda *args, **kwargs: None)
    monkeypatch.setattr(intake, "_pin_recipient", lambda *args, **kwargs: "f" * 64)
    monkeypatch.setattr(
        intake,
        "_insert_contract",
        lambda *args, **kwargs: {"requestId": "ok", "delivery": {"receiveThrough": "both"}},
    )

    store = _FakeIntakeStore()
    result = await intake.create(
        store,
        requester="recipient",
        owner="owner",
        body={"receiveThrough": "both", "clientRequestId": str(uuid4())},
    )
    assert result["delivery"]["receiveThrough"] == "both"


@pytest.mark.asyncio
@pytest.mark.parametrize("cohort", ["owner", "recipient"])
async def test_intake_refuses_both_when_only_one_participant_admitted(monkeypatch, cohort):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", cohort)
    monkeypatch.setattr(intake, "lock_connection_graph_users", lambda *args, **kwargs: None)

    store = _FakeIntakeStore()
    with pytest.raises(DeliveryError, match="drive_delivery_unavailable") as exc_info:
        await intake.create(
            store,
            requester="recipient",
            owner="owner",
            body={"receiveThrough": "both", "clientRequestId": str(uuid4())},
        )
    assert exc_info.value.status == 409
    assert store.row_calls == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["prepare", "final"])
@pytest.mark.parametrize("channel", ["both", "drive"])
async def test_approval_refuses_drive_channels_when_drive_sharing_off(monkeypatch, phase, channel):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")

    prepare_spy = MagicMock()
    final_spy = MagicMock()
    monkeypatch.setattr(approval, "_prepare", prepare_spy)
    monkeypatch.setattr(approval, "_final", final_spy)

    store = _FakeApprovalStore(
        receive_through=channel,
        status="requested" if phase == "prepare" else "staged",
        revision=0 if phase == "prepare" else 1,
    )
    body = _prepare_body() if phase == "prepare" else _final_body()
    with pytest.raises(DeliveryError, match="drive_delivery_unavailable") as exc_info:
        await approval.approve(
            store, request_id=store.request["request_id"], actor="owner", body=body
        )

    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE
    prepare_spy.assert_not_called()
    final_spy.assert_not_called()
    store.connection.execute.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["prepare", "final"])
async def test_approval_allows_one_channel_when_drive_sharing_off(monkeypatch, phase):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")

    called = []
    monkeypatch.setattr(approval, "_prepare", lambda *args, **kwargs: called.append("prepare"))
    monkeypatch.setattr(approval, "_final", lambda *args, **kwargs: called.append("final"))

    store = _FakeApprovalStore(
        receive_through="one",
        status="requested" if phase == "prepare" else "staged",
        revision=0 if phase == "prepare" else 1,
    )
    body = _prepare_body() if phase == "prepare" else _final_body()
    result = await approval.approve(
        store, request_id=store.request["request_id"], actor="owner", body=body
    )

    assert called == [phase]
    assert result["receiveThrough"] == "one"


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["prepare", "final"])
async def test_approval_allows_both_channel_when_drive_sharing_on(monkeypatch, phase):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", "owner,recipient")

    called = []
    monkeypatch.setattr(approval, "_prepare", lambda *args, **kwargs: called.append("prepare"))
    monkeypatch.setattr(approval, "_final", lambda *args, **kwargs: called.append("final"))

    store = _FakeApprovalStore(
        receive_through="both",
        status="requested" if phase == "prepare" else "staged",
        revision=0 if phase == "prepare" else 1,
    )
    body = _prepare_body() if phase == "prepare" else _final_body()
    result = await approval.approve(
        store, request_id=store.request["request_id"], actor="owner", body=body
    )

    assert called == [phase]
    assert result["receiveThrough"] == "both"


class _FakeCheckoutStore:
    def __init__(self, *, receive_through: str):
        self.connection = MagicMock()
        self.authority_calls = 0
        self.request = {
            "request_id": str(uuid4()),
            "user_id": "owner",
            "recipient_user_id": "recipient",
        }
        self.contract = {
            "request_id": self.request["request_id"],
            "owner_user_id": "owner",
            "recipient_user_id": "recipient",
            "receive_through": receive_through,
        }

    async def _transaction(self, operation):
        return operation(self.connection)

    def _locked(self, connection, *, request_id, actor, owner_only=False):
        return self.request, self.contract

    def _row(self, connection, query, params):
        return self.contract

    def checkout_authority(self, connection, *, request_id, requester, acceptance=None):
        self.authority_calls += 1
        return self.request


@pytest.mark.asyncio
@pytest.mark.parametrize("channel", ["both", "drive"])
async def test_accept_checkout_refuses_drive_channels_before_checkout_authority(
    monkeypatch, channel
):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(checkout, "has_contract", lambda connection, request_id: True)

    store = _FakeCheckoutStore(receive_through=channel)
    with pytest.raises(DeliveryError, match="drive_delivery_unavailable") as exc_info:
        await checkout.accept_checkout(
            store,
            request_id=store.request["request_id"],
            actor="recipient",
            acceptance={"acceptedTermsRevision": 1},
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE
    assert store.authority_calls == 0


@pytest.mark.asyncio
async def test_accept_checkout_allows_one_when_drive_off_and_both_when_drive_on(monkeypatch):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(checkout, "has_contract", lambda connection, request_id: True)

    one_store = _FakeCheckoutStore(receive_through="one")
    assert (
        await checkout.accept_checkout(
            one_store,
            request_id=one_store.request["request_id"],
            actor="recipient",
            acceptance={"acceptedTermsRevision": 1},
        )
        is True
    )
    assert one_store.authority_calls == 1

    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", "owner,recipient")
    both_store = _FakeCheckoutStore(receive_through="both")
    assert (
        await checkout.accept_checkout(
            both_store,
            request_id=both_store.request["request_id"],
            actor="recipient",
            acceptance={"acceptedTermsRevision": 1},
        )
        is True
    )
    assert both_store.authority_calls == 1


@pytest.mark.parametrize("channel", ["both", "drive"])
def test_payment_integration_locked_guard_refuses_drive_channels_and_allows_one(
    monkeypatch, channel
):
    _clear_feature_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "false")
    monkeypatch.setattr(
        "hushh_mcp.services.document_delivery.state.has_contract",
        lambda connection, request_id: True,
    )

    store = _FakeCheckoutStore(receive_through=channel)
    with pytest.raises(DeliveryError, match="drive_delivery_unavailable") as exc_info:
        payment_integration.require_drive_delivery_available_locked(
            store, store.connection, request_id=store.request["request_id"]
        )
    assert exc_info.value.status == 409
    assert exc_info.value.message == DRIVE_DELIVERY_UNAVAILABLE_MESSAGE

    one_store = _FakeCheckoutStore(receive_through="one")
    payment_integration.require_drive_delivery_available_locked(
        one_store, one_store.connection, request_id=one_store.request["request_id"]
    )


def test_delivery_error_detail_returns_clear_message_only_for_drive_delivery_unavailable():
    assert _delivery_error_detail(DriveDeliveryUnavailableError()) == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }
    assert _delivery_error_detail(
        DriveDeliveryUnavailableError(),
        default_message="The document delivery could not be completed.",
    ) == {
        "code": DRIVE_DELIVERY_UNAVAILABLE_CODE,
        "message": DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
    }
    assert _delivery_error_detail(DeliveryError("delivery_revision_changed")) == {
        "code": "delivery_revision_changed",
    }
    assert _delivery_error_detail(
        DeliveryError("delivery_revision_changed"),
        default_message="The document delivery could not be completed.",
    ) == {
        "code": "delivery_revision_changed",
        "message": "The document delivery could not be completed.",
    }
