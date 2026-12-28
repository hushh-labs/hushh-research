"""Exercise trusted adapter boundaries with synthetic IDs and a server clock."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from secrets import token_bytes
from types import SimpleNamespace
from uuid import uuid4

import pytest

from hushh_mcp.services.vault_delegation.contracts import (
    Connection,
    DelegationError,
    Purpose,
    Scope,
    State,
)
from hushh_mcp.services.vault_delegation.engine import DelegationEngine


@pytest.fixture
def case(monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    scope = Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://portal.example", 2)
    peer = Connection(scope.owner_id, scope.requester_id, scope.connection_id, True, True)
    state = SimpleNamespace(now=1700000000, peer=peer)
    engine = DelegationEngine(
        signing_key=token_bytes(32),
        audit_key=token_bytes(32),
        connection=lambda owner, requester: state.peer,
        credential_origin=lambda owner, credential: scope.origin,
        clock=lambda: state.now,
    )
    state.engine = engine
    state.request = dict(requester_id=scope.requester_id, request_id=uuid4(), scope=scope)
    state.pending = engine.request(**state.request)
    state.approve = dict(
        owner_id=scope.owner_id, reviewed=state.pending, unlocked=True, confirmed=True
    )
    state.use = dict(requester_id=scope.requester_id, scope=scope, custody_verified=True)
    return state


def test_keys_are_independent():
    key = token_bytes(32)
    with pytest.raises(DelegationError):
        DelegationEngine(
            signing_key=key,
            audit_key=key,
            connection=lambda *_: None,
            credential_origin=lambda *_: None,
        )


def test_verification_precedes_request_and_approval_and_is_live_for_use(case):
    e, peer = case.engine, case.peer
    for case.peer in (
        None,
        replace(peer, connected=False),
        replace(peer, verified=False),
        replace(peer, connection_id=uuid4()),
        [peer, peer],
    ):
        with pytest.raises(DelegationError, match="CONNECTION_REQUIRED"):
            e.request(**case.request)
        with pytest.raises(DelegationError, match="CONNECTION_REQUIRED"):
            e.approve(**case.approve)
    case.peer = peer
    lease = e.approve(**case.approve)
    case.peer = replace(peer, connected=False)
    with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
        e.consume(lease_id=lease.lease_id, **case.use)
    assert e.get(owner_id=peer.owner_id, request_id=lease.request_id).used_count == 0


def test_review_binds_exact_scope_owner_and_explicit_gesture(case):
    e, scope = case.engine, case.pending.scope
    assert e.request(**case.request) == case.pending
    with pytest.raises(DelegationError):
        e.request(**{**case.request, "scope": replace(scope, credential_id=uuid4())})
    for change in (
        dict(owner_id=uuid4()),
        dict(unlocked=False),
        dict(confirmed=False),
        dict(confirmed=1),
        dict(duration=0),
        dict(duration=86401),
        dict(reviewed=replace(case.pending, scope=replace(scope, purpose=Purpose.FILL_FORM))),
    ):
        with pytest.raises(DelegationError):
            e.approve(**{**case.approve, **change})
    assert e.get(owner_id=scope.owner_id, request_id=case.pending.request_id) == case.pending
    lease = e.approve(**case.approve)
    case.now += 5
    assert e.approve(**case.approve) == lease
    assert lease.expires_at - lease.issued_at == 900
    with pytest.raises(DelegationError):
        e.approve(**case.approve, duration=3600)
    events = [r.event for r in e.history(owner_id=scope.owner_id)]
    assert events.count("requested") == events.count("approved") == 1


def test_decline_and_revoke_cannot_be_reopened(case):
    e, owner = case.engine, case.peer.owner_id
    declined = e.decline(owner_id=owner, reviewed=case.pending)
    assert declined.state is State.DECLINED
    assert e.decline(owner_id=owner, reviewed=case.pending) == declined
    with pytest.raises(DelegationError):
        e.approve(**case.approve)
    request = e.request(**{**case.request, "request_id": uuid4()})
    review = {**case.approve, "reviewed": request}
    lease = e.approve(**review)
    with pytest.raises(DelegationError):
        e.revoke(owner_id=uuid4(), lease_id=lease.lease_id)
    revoked = e.revoke(owner_id=owner, lease_id=lease.lease_id)
    assert e.revoke(owner_id=owner, lease_id=lease.lease_id) == revoked
    with pytest.raises(DelegationError):
        e.approve(**review)
    case.now = lease.expires_at
    with pytest.raises(DelegationError):
        e.consume(lease_id=lease.lease_id, **case.use)
    assert e.get(owner_id=owner, request_id=request.request_id).state is State.REVOKED


@pytest.mark.parametrize("duration", [1, 900, 3600, 86400])
def test_exact_hard_expiry_cannot_be_extended_by_retry_or_revoke_all(case, duration):
    e, owner = case.engine, case.peer.owner_id
    lease = e.approve(**case.approve, duration=duration)
    case.now += duration - 1
    assert e.consume(lease_id=lease.lease_id, **case.use).used_count == 1
    case.now += 1
    e.revoke_all(owner_id=owner)
    with pytest.raises(DelegationError):
        e.consume(lease_id=lease.lease_id, **case.use)
    with pytest.raises(DelegationError):
        e.approve(**case.approve, duration=duration)
    assert e.get(owner_id=owner, request_id=lease.request_id).state is State.EXPIRED
    assert [r.event for r in e.history(owner_id=owner)].count("expired") == 1


def test_emergency_epoch_invalidates_every_prior_handle_and_pending_review(case):
    e, owner = case.engine, case.peer.owner_id
    active = []
    for _ in range(8):
        request = e.request(**{**case.request, "request_id": uuid4()})
        lease = e.approve(**{**case.approve, "reviewed": request})
        e.consume(lease_id=lease.lease_id, **case.use)
        active.append(lease)
    assert e.revoke_all(owner_id=uuid4()) == 1
    assert e.get(owner_id=owner, request_id=active[0].request_id).state is State.APPROVED
    assert e.revoke_all(owner_id=owner) == 1
    assert e.revoke_all(owner_id=owner) == 2
    with pytest.raises(DelegationError):
        e.approve(**case.approve)
    for lease in active:
        with pytest.raises(DelegationError):
            e.consume(lease_id=lease.lease_id, **case.use)
        assert e.get(owner_id=owner, request_id=lease.request_id).state is State.REVOKED
    fresh = e.request(**{**case.request, "request_id": uuid4()})
    assert e.approve(**{**case.approve, "reviewed": fresh}).revocation_epoch == 2


def test_scope_and_custody_denials_do_not_debit_a_use(case):
    e, scope = case.engine, case.pending.scope
    lease = e.approve(**case.approve)
    for mismatch in (
        replace(scope, purpose=Purpose.FILL_FORM),
        replace(scope, credential_id=uuid4()),
        replace(scope, origin="https://portal.example.invalid"),
        replace(scope, connection_id=uuid4()),
        replace(scope, max_uses=3),
    ):
        with pytest.raises(DelegationError, match="SCOPE_MISMATCH"):
            e.consume(lease_id=lease.lease_id, **{**case.use, "scope": mismatch})
    for change in (
        dict(requester_id=uuid4()),
        dict(custody_verified=False),
        dict(custody_verified=1),
    ):
        with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
            e.consume(lease_id=lease.lease_id, **{**case.use, **change})
    operation = uuid4()
    assert e.consume(lease_id=lease.lease_id, operation_id=operation, **case.use).used_count == 1
    with pytest.raises(DelegationError):
        e.consume(lease_id=lease.lease_id, operation_id=operation, **case.use)
    assert e.consume(lease_id=lease.lease_id, operation_id=uuid4(), **case.use).used_count == 2


def test_atomic_use_limit_and_audit(case):
    lease = case.engine.approve(**case.approve)

    def consume(_):
        try:
            return case.engine.consume(lease_id=lease.lease_id, **case.use).used_count
        except DelegationError:
            return 0

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(consume, range(8))) == [0] * 6 + [1, 2]
    rows = case.engine.history(owner_id=lease.scope.owner_id)
    assert [r.used_count for r in rows if r.event == "consumed"] == [1, 2]
    assert sum(r.event == "refused" for r in rows) == 6


def test_seal_detects_modified_lease_and_missing_epoch_fails_closed(case):
    e = case.engine
    lease = e.approve(**case.approve)
    row = e._requests[lease.request_id]
    e._requests[lease.request_id] = (replace(lease, expires_at=lease.expires_at + 1), row[1])
    with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
        e.consume(lease_id=lease.lease_id, **case.use)
    e._requests[lease.request_id] = row
    del e._epochs[lease.scope.owner_id]
    with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
        e.consume(lease_id=lease.lease_id, **case.use)


def test_untrusted_clock_and_provider_errors_are_opaque(case, monkeypatch, caplog):
    def fail(*_):
        raise RuntimeError("private-provider-canary")

    e = case.engine
    lease = e.approve(**case.approve)
    case.now -= 1
    with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
        e.consume(lease_id=lease.lease_id, **case.use)
    case.now += 1
    for provider in ("_connection", "_clock"):
        monkeypatch.setattr(e, provider, fail)
        with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$"):
            e.consume(lease_id=lease.lease_id, **case.use)
    assert "private-provider-canary" not in caplog.text
    monkeypatch.delenv("VAULT_DELEGATION_ENABLED")
    with pytest.raises(DelegationError, match="DELEGATION_DISABLED"):
        e.consume(lease_id=lease.lease_id, **case.use)


def test_self_request_and_malformed_identifiers_do_not_reach_storage(case):
    scope = case.pending.scope
    with pytest.raises(DelegationError, match="CONNECTION_REQUIRED"):
        replace(scope, requester_id=scope.owner_id)
    for operation in (
        lambda: case.engine.request(**{**case.request, "request_id": []}),
        lambda: case.engine.consume(lease_id=[], **case.use),
        lambda: case.engine.revoke_all(owner_id=[]),
        lambda: case.engine.history(owner_id=[]),
    ):
        with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
            operation()


def test_expiry_during_live_connection_verification_is_final(case):
    e = case.engine
    lease = e.approve(**case.approve)

    def lookup(*_):
        case.now = lease.expires_at
        return case.peer

    e._connection = lookup
    with pytest.raises(DelegationError, match="LEASE_UNVERIFIED"):
        e.consume(lease_id=lease.lease_id, **case.use)
    assert e.get(owner_id=case.peer.owner_id, request_id=lease.request_id).state is State.EXPIRED
