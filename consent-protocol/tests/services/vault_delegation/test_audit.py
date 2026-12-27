"""Pure metadata, chain integrity and safe delivery projections."""

import json
from dataclasses import FrozenInstanceError, replace
from secrets import token_bytes
from uuid import UUID, uuid4

import pytest

from hushh_mcp.services.vault_delegation.audit import AuditLog, public_request_payload
from hushh_mcp.services.vault_delegation.contracts import (
    DelegationError,
    Lease,
    Purpose,
    Scope,
    State,
)


def _request() -> Lease:
    scope = Scope(
        owner_id=uuid4(),
        requester_id=uuid4(),
        connection_id=uuid4(),
        credential_id=uuid4(),
        purpose=Purpose.SIGN_IN,
        origin="https://example.test",
    )
    return Lease(request_id=uuid4(), scope=scope, requested_at=10, revocation_epoch=0)


def test_checkpoint_detects_changes_and_missing_history():
    key = token_bytes(32)
    log = AuditLog(key)
    lease = _request()
    owner = lease.scope.owner_id
    log.append("requested", lease, at=10)
    checkpoint = log.head(owner)
    approved = replace(lease, lease_id=uuid4(), state=State.APPROVED, issued_at=11, expires_at=911)
    log.append("approved", approved, at=11)
    used = replace(approved, used_count=1, used_at=12)
    log.append("consumed", used, at=12)
    log.revoke_all(owner_id=owner, epoch=1, at=13)

    head = log.head(owner)
    rows = log.history(owner)
    assert [row.event for row in rows] == [
        "requested",
        "approved",
        "consumed",
        "emergency_revoked_all",
    ]
    assert rows[2].used_count == 1 and rows[2].used_at == 12 and rows[2].expires_at == 911
    assert rows[3].revocation_epoch == 1 and rows[3].request_id is None
    with pytest.raises(FrozenInstanceError):
        rows[0].event = "declined"
    verifier = AuditLog(key)
    assert verifier.verify(rows, head)
    assert verifier.verify(rows[:1], checkpoint)
    assert not AuditLog(token_bytes(32)).verify(rows, head)
    assert not verifier.verify(rows, replace(head, owner_id=uuid4()))
    for altered in (
        (),
        rows[:-1],
        rows[1:],
        rows[:1] + rows[2:],
        (rows[1], rows[0], *rows[2:]),
        (rows[0], rows[0], *rows[2:]),
        (replace(rows[0], credential_id=uuid4()), *rows[1:]),
        (rows[0], replace(rows[1], expires_at=912), *rows[2:]),
        (*rows[:2], replace(rows[2], used_count=0), rows[3]),
        (*rows[:-1], replace(rows[3], tag=token_bytes(32))),
    ):
        assert not verifier.verify(altered, head)


def test_owner_chains_are_independent_and_empty_history_is_bound():
    log = AuditLog(token_bytes(32))
    first, second = _request(), _request()
    owner, other = first.scope.owner_id, second.scope.owner_id
    empty = log.head(owner)
    assert log.verify((), empty)
    assert not log.verify((), replace(empty, owner_id=other))
    log.append("requested", first, at=10)
    before = log.head(owner)
    log.append("requested", second, at=10)
    log.append("declined", replace(second, state=State.DECLINED), at=11)
    assert log.head(owner) == before
    assert not log.verify(log.history(other), before)
    assert log.history(owner)[0].request_id == first.request_id


def test_internal_truncation_prevents_both_export_and_further_appends():
    log = AuditLog(token_bytes(32))
    lease = _request()
    log.append("requested", lease, at=10)
    log._rows[lease.scope.owner_id].clear()
    with pytest.raises(DelegationError, match="INVALID_AUDIT_RECORD"):
        log.history(lease.scope.owner_id)
    with pytest.raises(DelegationError, match="INVALID_AUDIT_RECORD"):
        log.append("refused", lease, at=11)


def test_secret_cannot_be_echoed_in_public_payload_history_errors_or_logs(caplog, capsys):
    canary = "synthetic-credential-" + uuid4().hex
    log = AuditLog(token_bytes(32))
    lease = _request()
    owner = lease.scope.owner_id
    lease = replace(lease, scope=replace(lease.scope, origin=f"https://{canary}.example.test"))
    payload = public_request_payload(lease.request_id)
    assert payload == {"request_id": str(lease.request_id)}
    log.append("requested", lease, at=10)
    before = log.head(owner)
    for attempt in (
        lambda: public_request_payload(canary),
        lambda: public_request_payload(UUID(int=0)),
        lambda: public_request_payload({"request_id": lease.request_id, "secret": canary}),
        lambda: log.append(canary, lease, at=11),
        lambda: log.append("approved", {"secret": canary}, at=11),
        lambda: log.append("approved", lease, at=canary),
        lambda: log.revoke_all(owner_id=owner, at=11, epoch=canary),
        lambda: AuditLog(canary),
        lambda: AuditLog(token_bytes(31)),
    ):
        with pytest.raises(DelegationError) as failure:
            attempt()
        assert canary not in repr(failure.value)
        assert canary not in str(failure.value)
        assert log.head(owner) == before
    history = log.history(owner)
    assert len(history) == 1
    assert canary.encode() not in history[0].body()
    assert lease.scope.origin not in repr(history)
    assert not log.verify((replace(history[0], purpose=canary),), before)
    out, err = capsys.readouterr()
    assert canary not in json.dumps(payload) + repr(history) + out + err + caplog.text
