"""Synthetic request metadata. No Vault connection, production database or broker."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from uuid import uuid4

import pytest

from hushh_mcp.services.vault_delegation.contracts import (
    DelegationError,
    Lease,
    Purpose,
    Scope,
    State,
)
from hushh_mcp.services.vault_delegation.repository import (
    InMemoryRepository,
    SQLiteRepository,
)


@pytest.fixture(params=["memory", "sqlite"])
def repo(request, tmp_path):
    if request.param == "memory":
        yield InMemoryRepository()
    else:
        with closing(SQLiteRepository(tmp_path / "requests.db")) as repository:
            yield repository


@pytest.fixture
def snapshot():
    scope = Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://portal.example")
    return Lease(uuid4(), scope, requested_at=1_700_000_000, revocation_epoch=2)


def _approve(snapshot):
    return replace(
        snapshot,
        state=State.APPROVED,
        lease_id=uuid4(),
        issued_at=snapshot.requested_at + 2,
        expires_at=snapshot.requested_at + 902,
    )


def test_first_writer_preserves_exact_review_and_one_notice(repo, snapshot):
    rid = snapshot.request_id
    assert repo.put(snapshot, 60) is True
    assert repo.put(snapshot, 60) is False
    assert repo.pending(rid)
    for changed in (
        replace(snapshot, scope=replace(snapshot.scope, credential_id=uuid4())),
        replace(snapshot, scope=replace(snapshot.scope, requester_id=uuid4())),
        replace(snapshot, scope=replace(snapshot.scope, origin="https://other.example")),
        replace(snapshot, revocation_epoch=3),
        replace(snapshot, requested_at=snapshot.requested_at + 1),
    ):
        with pytest.raises(DelegationError):
            repo.put(changed, 60)
    with pytest.raises(DelegationError):
        repo.put(snapshot, 15)
    repo.delivered(rid)
    repo.delivered(rid)
    assert repo.put(snapshot, 60) is False
    assert repo.get(rid) == (snapshot, 60)
    assert not repo.pending(rid)


def test_rejected_inputs_do_not_create_or_acknowledge_work(repo, snapshot):
    rid = snapshot.request_id
    for minutes in (True, 0, -1, 1441, 15.0, "15"):
        with pytest.raises(DelegationError):
            repo.put(snapshot, minutes)
    with pytest.raises(DelegationError):
        repo.put(_approve(snapshot), 15)
    for operation in (repo.get, repo.pending, repo.delivered):
        with pytest.raises(DelegationError):
            operation(rid)
        with pytest.raises(DelegationError):
            operation([])
    with pytest.raises(DelegationError):
        repo.decide(rid, _approve(snapshot), None)
    assert repo.put(snapshot, 1440)
    assert repo.pending(rid)


def test_decision_must_match_the_review_and_cannot_replace_a_prior_decision(repo, snapshot):
    rid = snapshot.request_id
    repo.put(snapshot, 60)
    approved = _approve(snapshot)
    for bad in (
        snapshot,
        replace(approved, request_id=uuid4()),
        replace(approved, scope=replace(snapshot.scope, purpose=Purpose.FILL_FORM)),
        replace(approved, revocation_epoch=3),
        replace(approved, state=State.REVOKED),
    ):
        with pytest.raises(DelegationError):
            repo.decide(rid, bad, None)
    with pytest.raises(DelegationError):
        repo.decide(rid, approved, "not_now")
    assert repo.pending(rid)
    repo.decide(rid, approved, None)
    repo.decide(rid, replace(approved, used_count=1, used_at=approved.issued_at), None)
    assert not repo.pending(rid)
    for conflict in (
        _approve(snapshot),
        replace(approved, expires_at=approved.expires_at + 1),
        replace(snapshot, state=State.DECLINED),
    ):
        with pytest.raises(DelegationError):
            repo.decide(rid, conflict, None)
    assert repo.get(rid) == (snapshot, 60)


def test_decline_reason_is_closed_and_never_overwritten(repo, snapshot, caplog):
    rid = snapshot.request_id
    declined = replace(snapshot, state=State.DECLINED)
    repo.put(snapshot, 1)
    canary = "synthetic-private-" + uuid4().hex
    for reason in (canary, [canary]):
        with pytest.raises(DelegationError) as error:
            repo.decide(rid, declined, reason)
        assert canary not in str(error.value)
    assert canary not in caplog.text
    assert repo.pending(rid)
    repo.decide(rid, declined, "wrong_scope")
    repo.decide(rid, declined, "wrong_scope")
    assert not repo.pending(rid)
    with pytest.raises(DelegationError):
        repo.decide(rid, declined, "not_now")


def test_sqlite_reopen_retains_decision_and_delivery_without_restoring_an_active_lease(
    tmp_path, snapshot
):
    path = tmp_path / "request.db"
    second = replace(snapshot, request_id=uuid4())
    approved = _approve(snapshot)
    with closing(SQLiteRepository(path)) as repo:
        repo.put(snapshot, 60)
        repo.put(second, 15)
        repo.decide(snapshot.request_id, approved, None)
        repo.delivered(second.request_id)
    with closing(SQLiteRepository(path)) as reopened:
        for original, minutes in ((snapshot, 60), (second, 15)):
            assert reopened.get(original.request_id) == (original, minutes)
            assert not reopened.put(original, minutes)
            assert not reopened.pending(original.request_id)
        reopened.decide(snapshot.request_id, approved, None)
        with pytest.raises(DelegationError):
            reopened.decide(snapshot.request_id, replace(snapshot, state=State.DECLINED), None)


def test_sqlite_concurrent_handles_admit_one_request_and_one_decision(tmp_path, snapshot):
    path = tmp_path / "request.db"

    def decide(repo, lease):
        try:
            repo.decide(snapshot.request_id, lease, None)
            return True
        except DelegationError:
            return False

    with (
        closing(SQLiteRepository(path)) as a,
        closing(SQLiteRepository(path)) as b,
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        assert sorted(pool.map(lambda repo: repo.put(snapshot, 15), (a, b))) == [False, True]
        choices = (_approve(snapshot), replace(snapshot, state=State.DECLINED))
        won = list(pool.map(decide, (a, b), choices))
        assert sum(won) == 1
        b.decide(snapshot.request_id, choices[won.index(True)], None)
        assert not a.pending(snapshot.request_id)


def test_sqlite_invalid_record_fails_closed_without_echo(tmp_path, snapshot):
    path = tmp_path / "request.db"
    canary = "private-" + uuid4().hex
    with closing(SQLiteRepository(path)) as repo:
        repo.put(snapshot, 15)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE vault_delegation_requests SET owner_id=?", (canary,))
        for operation in (repo.get, repo.pending, repo.delivered):
            with pytest.raises(DelegationError) as error:
                operation(snapshot.request_id)
            assert canary not in str(error.value)
