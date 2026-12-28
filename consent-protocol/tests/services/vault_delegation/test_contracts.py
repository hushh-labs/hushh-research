"""Contract boundaries and an end-to-end check of the local authorization API."""

from dataclasses import replace
from secrets import token_bytes
from uuid import UUID, uuid4

import pytest

from hushh_mcp.services.vault_delegation.audit import public_request_payload
from hushh_mcp.services.vault_delegation.contracts import (
    HOUR_SECONDS,
    MAX_SECONDS,
    Connection,
    DelegationError,
    Lease,
    Purpose,
    Scope,
    State,
    delegation_enabled,
    duration_seconds,
)
from hushh_mcp.services.vault_delegation.engine import DelegationEngine


@pytest.fixture
def scope():
    return Scope(
        uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://account.example.test"
    )


def test_requires_dev_and_explicit_opt_in(monkeypatch):
    for name in (
        "VAULT_DELEGATION_ENABLED",
        "HUSHH_DEPLOY_ENV",
        "DEPLOY_ENV",
        "_DEPLOY_ENV",
        "ENVIRONMENT",
        "APP_ENV",
    ):
        monkeypatch.delenv(name, raising=False)
    assert not delegation_enabled()
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    assert not delegation_enabled()
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    assert delegation_enabled()
    for name, lane in (
        ("APP_ENV", "production"),
        ("ENVIRONMENT", "uat"),
        ("_DEPLOY_ENV", "prod"),
        ("DEPLOY_ENV", "uat"),
    ):
        with monkeypatch.context() as patch:
            patch.setenv(name, lane)
            assert not delegation_enabled()
    for lane in ("", "uat", "production", "stage_dark", "unknown"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
        assert not delegation_enabled()


@pytest.mark.parametrize("value", [0, -1, True, 1.5, "900", None, MAX_SECONDS + 1])
def test_duration_is_bounded_integer_seconds(value):
    with pytest.raises(DelegationError, match="INVALID_DURATION"):
        duration_seconds(value)


@pytest.mark.parametrize(
    "changes",
    [
        {"credential_id": UUID(int=0)},
        {"requester_id": "same name"},
        {"owner_id": None},
        {"connection_id": ""},
        {"purpose": "sign_in"},
        {"purpose": "arbitrary"},
        {"max_uses": True},
        {"max_uses": 0},
        {"max_uses": 101},
    ],
)
def test_closed_credential_and_purpose(scope, changes):
    with pytest.raises(DelegationError):
        replace(scope, **changes)


@pytest.mark.parametrize(
    "origin",
    [
        "example.test",
        "http://example.test",
        "https://example.test/",
        "https://EXAMPLE.test",
        "https://example.test:443",
        "https://example.test?hint=private",
        "https://example.test#path",
        "https://person@example.test",
        "https://*.example.test",
        "https://127.0.0.1",
        "https://bad..test",
    ],
)
def test_ambiguous_origin_rejected_without_echo(scope, origin):
    with pytest.raises(DelegationError) as caught:
        replace(scope, origin=origin)
    assert origin not in str(caught.value)


def test_self_and_mislabeled_identity_rejected(scope):
    with pytest.raises(DelegationError, match="CONNECTION_REQUIRED"):
        replace(scope, requester_id=scope.owner_id)
    for peer in (scope.owner_id, uuid4(), "same name"):
        assert not Connection(scope.owner_id, peer, scope.connection_id, True, True).matches(scope)


def test_state_metadata_cannot_imply_silent_approval(scope):
    request = Lease(uuid4(), scope, 100, 0)
    for change in (
        {"state": State.APPROVED},
        {"issued_at": 99},
        {"used_count": True},
        {"revocation_epoch": -1},
    ):
        with pytest.raises(DelegationError):
            replace(request, **change)


def test_review_use_and_emergency_stop_across_the_metadata_boundary(scope, monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    peer = Connection(scope.owner_id, scope.requester_id, scope.connection_id, True, True)
    engine = DelegationEngine(
        signing_key=token_bytes(32),
        audit_key=token_bytes(32),
        connection=lambda owner, requester: peer,
        credential_origin=lambda owner, credential: scope.origin,
        clock=lambda: 1700000000,
    )
    request = engine.request(requester_id=peer.requester_id, request_id=uuid4(), scope=scope)
    assert public_request_payload(request.request_id) == {"request_id": str(request.request_id)}
    approved = engine.approve(
        owner_id=peer.owner_id, reviewed=request, unlocked=True, confirmed=True
    )
    assert approved.expires_at - approved.issued_at == duration_seconds() == 900
    assert duration_seconds(HOUR_SECONDS) == 3600
    used = engine.consume(
        requester_id=peer.requester_id,
        lease_id=approved.lease_id,
        scope=scope,
        custody_verified=True,
    )
    assert used.used_count == 1
    assert engine.revoke_all(owner_id=peer.owner_id) == 1
    assert engine.get(owner_id=peer.owner_id, request_id=request.request_id).state is State.REVOKED
    events = engine.history(owner_id=peer.owner_id)
    assert [row.event for row in events] == [
        "requested",
        "approved",
        "consumed",
        "emergency_revoked_all",
        "revoked",
    ]
    assert events[2].used_at == used.used_at
    assert scope.origin not in repr(events)
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "false")
    with pytest.raises(DelegationError, match="DELEGATION_DISABLED"):
        engine.history(owner_id=peer.owner_id)
