"""Unit tests for refusing Drive-backed hosted document delivery while Drive sharing is off."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from hushh_mcp.services.document_delivery import approval, intake
from hushh_mcp.services.document_delivery.contracts import (
    DeliveryError,
    FinalApproval,
    Prepare,
)
from hushh_mcp.services.document_delivery.intake import (
    DRIVE_DELIVERY_UNAVAILABLE_CODE,
    DRIVE_DELIVERY_UNAVAILABLE_MESSAGE,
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
