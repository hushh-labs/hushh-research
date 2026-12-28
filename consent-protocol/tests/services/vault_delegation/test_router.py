"""Exercise the actual unmounted ASGI router with synthetic identities and a fake clock."""

from dataclasses import replace
from secrets import token_bytes
from threading import Event, Thread
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one.vault_delegation import (
    MAX_BUSY,
    Principal,
    create_vault_delegation_router,
    get_actor_verifier,
)
from hushh_mcp.services.vault_delegation.authority import DurableDelegationEngine
from hushh_mcp.services.vault_delegation.contracts import Connection
from hushh_mcp.services.vault_delegation.engine import DelegationEngine
from hushh_mcp.services.vault_delegation.repository import (
    InMemoryRepository,
    SQLiteRepository,
    StorageUnavailable,
)

ROOT = "/api/one/vault-delegation"


@pytest.fixture(params=["memory", "sqlite"])
def api(request, tmp_path, monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    owner, peer, link = uuid4(), uuid4(), uuid4()
    db = (
        InMemoryRepository()
        if request.param == "memory"
        else SQLiteRepository(tmp_path / "draft.db")
    )
    state = SimpleNamespace(
        owner=Principal(owner, confirmed=True, unlocked=True),
        peer=Principal(peer, custody_verified=True),
        actor=None,
        clock=1800000000,
        connection=Connection(owner, peer, link, True, True),
        pushes=[],
        intents=[],
        db=db,
        scope={
            "owner_id": str(owner),
            "requester_id": str(peer),
            "connection_id": str(link),
            "credential_id": str(uuid4()),
            "origin": "https://portal.example",
            "purpose": "sign_in",
            "max_uses": 2,
        },
    )

    def authorize(_request, intent):
        state.intents.append(intent)
        return state.actor

    db.save_credential_origin(owner, UUID(state.scope["credential_id"]), state.scope["origin"])
    build = DurableDelegationEngine if isinstance(db, SQLiteRepository) else DelegationEngine
    engine = build(
        **(
            {"repository": db}
            if isinstance(db, SQLiteRepository)
            else {"credential_origin": db.credential_origin}
        ),
        signing_key=token_bytes(32),
        audit_key=token_bytes(32),
        connection=lambda *_: state.connection,
        clock=lambda: state.clock,
    )
    state.engine = engine
    app = FastAPI()
    app.dependency_overrides[get_actor_verifier] = lambda: authorize
    app.include_router(
        create_vault_delegation_router(
            engine=engine,
            repository=db,
            send=lambda recipient, payload: state.pushes.append((recipient, payload)),
        )
    )
    try:
        with TestClient(app) as client:
            state.client = client
            yield state
    finally:
        if isinstance(db, SQLiteRepository):
            db.close()


def post(api, path, body=None, status=200):
    response = api.client.post(ROOT + path, json={} if body is None else body)
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def request_access(api, **options):
    api.actor = api.peer
    rid = str(uuid4())
    payload = {"scope": api.scope, "request_id": rid, **options}
    count = len(api.pushes)
    assert post(api, "/requests", payload) == {"request_id": rid}
    assert post(api, "/requests", payload) == {"request_id": rid}
    assert api.pushes[count:] == [(api.owner.user_id, {"request_id": rid})]
    return rid


def grant(api, minutes=15):
    rid = request_access(api, duration_minutes=minutes)
    api.actor = api.owner
    body = {"decision": "approve", "scope": api.scope}
    if minutes != 15:
        body["duration_minutes"] = minutes
    path = f"/requests/{rid}/decision"
    receipt = post(api, path, body)
    assert receipt == post(api, path, body)
    assert receipt == {
        "request_id": rid,
        "state": "approved",
        "lease_id": receipt["lease_id"],
        "expires_at": api.clock + 60 * minutes,
    }
    assert api.intents[-1].minutes == minutes
    assert api.intents[-1].scope.owner_id == api.owner.user_id
    return receipt["lease_id"]


def use(api, lease, status=200, **options):
    body = {"operation_id": str(uuid4()), "scope": api.scope, **options}
    return post(api, f"/leases/{lease}/authorize-use", body, status)


def history(api):
    response = api.client.get(ROOT + "/history")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return response.json()["events"]


def test_owner_journey(api):
    lease = grant(api)
    op = str(uuid4())
    api.actor = api.peer
    assert use(api, lease, operation_id=op) == {
        "operation_id": op,
        "lease_id": lease,
        "used_at": api.clock,
        "used_count": 1,
    }
    use(api, lease, 403, operation_id=op)
    post(api, f"/leases/{lease}/revoke", status=403)
    api.actor = api.owner
    assert post(api, f"/leases/{lease}/revoke") == {"lease_id": lease, "state": "revoked"}
    active = [grant(api, 60), grant(api, 1440)]
    pending = request_access(api)
    api.actor = api.owner
    assert post(api, "/emergency-revoke-all") == {"delegation_revocation_epoch": 1}
    post(api, f"/requests/{pending}/decision", {"decision": "approve", "scope": api.scope}, 403)
    api.actor = api.peer
    for handle in [lease, *active]:
        use(api, handle, 403)
    short = grant(api, 1)
    api.actor = api.peer
    api.clock += 59
    assert use(api, short)["used_count"] == 1
    api.clock += 1
    use(api, short, 403)
    api.actor = api.owner
    rows = history(api)
    assert all(row["owner_id"] == str(api.owner.user_id) and "tag" not in row for row in rows)
    events = [row["event"] for row in rows]
    assert events.count("consumed") == 2
    assert events.count("requested") == 5
    assert events.count("revoked") == 3
    assert "emergency_revoked_all" in events and "expired" in events
    assert any(row["used_count"] == 0 and row["event"] == "revoked" for row in rows)
    api.actor = replace(api.peer, unlocked=True)
    assert history(api) == []


def test_review_requires_owner_scope_and_proof(api):
    rid = request_access(api)
    path = f"/requests/{rid}/decision"
    body = {"decision": "approve", "scope": api.scope}
    for actor in (
        None,
        replace(api.owner, unlocked=False),
        replace(api.owner, confirmed=False),
        replace(api.owner, user_id=uuid4()),
    ):
        api.actor = actor
        post(api, path, body, 403)
    api.actor = api.owner
    post(api, path, {**body, "scope": {**api.scope, "origin": "https://other.example"}}, 403)
    for invalid in [False, 0, 1441, "1"]:
        post(api, path, {**body, "duration_minutes": invalid}, 422)
    assert post(
        api, path, {"decision": "decline", "scope": api.scope, "reason": "wrong_scope"}
    ) == {"request_id": rid, "lease_id": None, "expires_at": None, "state": "declined"}
    post(api, path, body, 403)
    assert [row["event"] for row in history(api)].count("declined") == 1


def test_live_identity_and_custody(api):
    api.actor = api.peer
    for changed in [
        {"requester_id": str(uuid4())},
        {"owner_id": str(api.peer.user_id)},
        {"connection_id": str(uuid4())},
    ]:
        post(api, "/requests", {"scope": {**api.scope, **changed}, "request_id": str(uuid4())}, 403)
    assert not api.pushes
    lease = grant(api)
    api.actor = replace(api.peer, custody_verified=False)
    use(api, lease, 403)
    api.actor = api.peer
    for changed in [{"purpose": "fill_form"}, {"max_uses": 3}, {"credential_id": str(uuid4())}]:
        use(api, lease, 403, scope={**api.scope, **changed})
    api.connection = replace(api.connection, verified=False)
    use(api, lease, 403)
    api.connection = replace(api.connection, verified=True)
    assert use(api, lease)["used_count"] == 1
    assert use(api, lease)["used_count"] == 2
    use(api, lease, 403)
    assert api.client.get(ROOT + "/history").status_code == 403
    post(api, "/emergency-revoke-all", status=403)


def test_disabled_before_validation_or_auth(api, monkeypatch):
    for key, value in [
        ("APP_ENV", "uat"),
        ("DEPLOY_ENV", "production"),
        ("VAULT_DELEGATION_ENABLED", "false"),
    ]:
        with monkeypatch.context() as env:
            env.setenv(key, value)
            for path in (
                "/requests",
                "/requests/bad/decision",
                "/leases/bad/authorize-use",
            ):
                post(api, path, {"extra": True}, 404)
            # Stop routes stay open, with the same validation as when enabled.
            for path in ("/leases/bad/revoke", "/emergency-revoke-all"):
                post(api, path, {"extra": True}, 422)
            assert api.client.get(ROOT + "/history").status_code == 404
    assert not api.intents and not api.pushes


def test_secret_rejection_and_opaque_errors(api, caplog, monkeypatch):
    marker = "synthetic-secret-never-forward"
    api.actor = api.peer
    base = {"scope": api.scope, "request_id": str(uuid4())}
    for body in [
        {**base, "password": marker},
        {**base, "scope": {**api.scope, "secret": marker}},
        {**base, "confirmed": True},
        {**base, "scope": {**api.scope, "credential_id": marker}},
    ]:
        assert marker not in str(post(api, "/requests", body, 422))
    assert not api.pushes and not api.intents
    rid = request_access(api)
    api.actor = api.owner
    path = f"/requests/{rid}/decision"
    assert marker not in str(
        post(api, path, {"decision": "decline", "scope": api.scope, "reason": marker}, 422)
    )

    def fail(*_):
        raise RuntimeError(marker)

    monkeypatch.setattr(api.db, "get", fail)
    assert marker not in str(post(api, path, {"decision": "approve", "scope": api.scope}, 503))
    assert marker not in str([history(api), api.pushes, api.intents, caplog.text])


def test_decision_write_failure_disarms_grant(api, monkeypatch):
    rid = request_access(api)
    api.actor = api.owner
    issued = []

    def fail(_, lease, reason):
        issued.append(lease.lease_id)
        raise RuntimeError

    monkeypatch.setattr(api.db, "decide", fail)
    post(api, f"/requests/{rid}/decision", {"decision": "approve", "scope": api.scope}, 503)
    assert isinstance(issued[0], UUID)
    assert [row["event"] for row in history(api)] == ["requested"]
    api.actor = api.peer
    use(api, issued[0], 403)


def test_router_requires_configured_dependency_even_with_actor_header(api):
    api.client.app.dependency_overrides.clear()
    for headers in ({}, {"X-User-Id": str(api.owner.user_id), "Authorization": "Bearer invalid"}):
        assert api.client.get(ROOT + "/history", headers=headers).status_code == 403
    assert not api.intents


@pytest.mark.parametrize("api", ["sqlite"], indirect=True)
def test_request_write_failure_rolls_back_authority(api, monkeypatch):
    api.actor = api.peer

    def fail(*_):
        raise RuntimeError

    monkeypatch.setattr(api.db, "put", fail)
    post(api, "/requests", {"scope": api.scope, "request_id": str(uuid4())}, 503)
    api.actor = api.owner
    assert history(api) == [] and not api.pushes


def test_configured_verifier_resolves_session_before_authorizing(api, monkeypatch):
    from hushh_mcp.services.vault_delegation import actor

    app = api.client.app
    app.dependency_overrides.clear()

    def verify(header, *, check_revoked):
        if check_revoked and header == "Bearer synthetic":
            return "admitted-account"
        return None

    monkeypatch.setattr(actor, "verify_firebase_bearer", verify)
    app.state.vault_delegation_verifier = actor.TrustedActorVerifier(
        resolve_actor={"admitted-account": api.peer.user_id}.get,
        prove=lambda request, uid, intent: actor.IntentProof(intent, Principal(uid)),
    )
    headers = {"Authorization": "Bearer synthetic", "X-User-Id": str(api.owner.user_id)}
    payload = {"scope": api.scope, "request_id": str(uuid4())}
    res = api.client.post(ROOT + "/requests", json=payload, headers=headers)
    assert res.status_code == 200 and api.pushes == [(api.owner.user_id, res.json())]
    res = api.client.post(
        ROOT + "/requests/" + payload["request_id"] + "/decision",
        json={"scope": api.scope, "decision": "approve"},
        headers=headers,
    )
    assert res.status_code == 403


@pytest.mark.parametrize("everything", [True, False])
@pytest.mark.parametrize("variable", ["VAULT_DELEGATION_ENABLED", "APP_ENV", "DEPLOY_ENV"])
def test_owner_can_stop_access_after_the_feature_is_switched_off(
    api, monkeypatch, everything, variable
):
    lease = grant(api)
    with monkeypatch.context() as env:
        env.setenv(variable, "false" if variable.startswith("VAULT") else "production")
        for impostor in (None, api.peer, replace(api.owner, confirmed=False)):
            api.actor = impostor
            post(api, f"/leases/{lease}/revoke", status=403)
        api.actor = api.owner
        if everything:
            assert post(api, "/emergency-revoke-all") == {"delegation_revocation_epoch": 1}
        else:
            assert post(api, f"/leases/{lease}/revoke")["state"] == "revoked"
    api.actor = api.peer
    use(api, lease, 403)


def test_stop_succeeds_while_every_allowed_lookup_is_stuck(api, monkeypatch):
    lease = grant(api)
    entered, release = [], Event()
    original = api.engine._connection

    def slow(*ids):
        entered.append(ids)
        release.wait(20)
        return original(*ids)

    monkeypatch.setattr(api.engine, "_connection", slow)
    api.actor = api.peer
    body = {"operation_id": str(uuid4()), "scope": api.scope}
    path = f"{ROOT}/leases/{lease}/authorize-use"
    codes = []

    def attempt():
        codes.append(api.client.post(path, json={**body, "operation_id": str(uuid4())}).status_code)

    # More callers than the server has worker threads.
    threads = [Thread(target=attempt, daemon=True) for _ in range(60)]
    stopped = []
    try:
        for thread in threads:
            thread.start()
        for _ in range(200):
            if len(entered) == MAX_BUSY and len(codes) == 60 - MAX_BUSY:
                break
            release.wait(0.05)
        assert len(entered) == MAX_BUSY and codes == [503] * (60 - MAX_BUSY)
        api.actor = api.owner
        stop = Thread(
            target=lambda: stopped.append(post(api, "/emergency-revoke-all")), daemon=True
        )
        stop.start()
        stop.join(5)
        assert stopped == [{"delegation_revocation_epoch": 1}]
    finally:
        release.set()
        for thread in threads:
            thread.join(10)
    assert codes.count(403) == MAX_BUSY and 200 not in codes
    # Every slot is returned.
    monkeypatch.setattr(api.engine, "_connection", original)
    assert use(api, grant_as_peer(api))["used_count"] == 1


def grant_as_peer(api):
    lease = grant(api)
    api.actor = api.peer
    return lease


@pytest.mark.parametrize("everything", [True, False])
def test_stop_overrides_a_cached_sign_in(api, monkeypatch, everything):
    """The shared verifier may trust a signed-out session for 60 more seconds."""
    from hushh_mcp.services.vault_delegation import actor

    lease = grant(api)
    api.client.app.dependency_overrides.clear()
    people = {"owner": api.owner, "peer": api.peer}
    remote_checks = []

    def cached(header, *, check_revoked):
        remote_checks.append(check_revoked)
        return header.removeprefix("Bearer ")

    monkeypatch.setattr(actor, "verify_firebase_bearer", cached)
    api.client.app.state.vault_delegation_verifier = actor.TrustedActorVerifier(
        resolve_actor=lambda account: people[account].user_id,
        prove=lambda request, uid, intent: actor.IntentProof(
            intent, next(p for p in people.values() if p.user_id == uid)
        ),
    )

    def send(who, path, body):
        return api.client.post(
            ROOT + path, json=body, headers={"Authorization": f"Bearer {who}"}
        ).status_code

    def attempt():
        return send(
            "peer",
            f"/leases/{lease}/authorize-use",
            {"operation_id": str(uuid4()), "scope": api.scope},
        )

    assert attempt() == 200
    stop = "/emergency-revoke-all" if everything else f"/leases/{lease}/revoke"
    assert send("owner", stop, {}) == 200
    assert attempt() == 403
    # Using access asks for the revocation check. Stopping never depends on it.
    assert remote_checks == [True, False, True]


def test_repeated_refusals_do_not_grow_the_history(api):
    lease = grant(api)
    api.actor = api.peer
    for _ in range(50):
        use(api, lease, 403, scope={**api.scope, "purpose": "fill_form"})
    api.actor = api.owner
    assert len(history(api)) == 22
    assert post(api, f"/leases/{lease}/revoke")["state"] == "revoked"


def test_a_site_the_owner_never_saved_is_refused_without_a_notice(api):
    api.actor = api.peer
    for changed in ({"origin": "https://bank.example"}, {"credential_id": str(uuid4())}):
        post(api, "/requests", {"scope": {**api.scope, **changed}, "request_id": str(uuid4())}, 403)
    assert not api.pushes


def test_lost_database_is_not_reported_as_a_refusal(api, monkeypatch):
    lease = grant(api)

    def lost(**_):
        raise StorageUnavailable("LEASE_UNVERIFIED")

    monkeypatch.setattr(api.engine, "revoke", lost)
    monkeypatch.setattr(api.engine, "revoke_all", lost)
    post(api, f"/leases/{lease}/revoke", status=503)
    post(api, "/emergency-revoke-all", status=503)


def test_identity_facts_do_not_print(api):
    grant(api)
    printed = repr((api.owner, api.peer, api.intents))
    assert str(api.owner.user_id) not in printed and str(api.peer.user_id) not in printed
