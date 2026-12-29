"""Route-contract tests for the owner-authorized personal-agent provisioning.

TestClient with the VAULT_OWNER dependency overridden and the identity +
provisioning services monkeypatched to fakes, so the route is exercised without
auth, DB, or token minting. Verifies the flag gate, the owner-token requirement,
the verified-phone precondition, and that the handler forwards the pod key.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.routes.one import personal_agent as pa


def _build(monkeypatch, *, enabled=True, phone_verified=True):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1" if enabled else "0")
    calls: dict = {}

    class FakeIdentity:
        async def get_many(self, ids):
            uid = ids[0]
            if phone_verified:
                return {uid: {"phone_verified": True, "phone_number": "+14255550133"}}
            return {uid: {"phone_verified": False}}

    class FakeProvisioning:
        def __init__(self, *args, **kwargs):
            pass

        async def provision(self, **kw):
            calls["provision"] = kw
            return {"hushhId": "ha1_x", "status": "provisioned", "standingReadExpiresAt": 123}

        async def deprovision(self, **kw):
            calls["deprovision"] = kw
            return {"status": "deprovisioned", "hushhId": "ha1_x"}

    class FakeRegistry:
        async def get(self, user_id):
            return None

    monkeypatch.setattr(pa, "ActorIdentityService", lambda: FakeIdentity())
    monkeypatch.setattr(pa, "PersonalAgentProvisioningService", FakeProvisioning)
    monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", FakeRegistry)

    app = FastAPI()
    app.include_router(pa.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "uid1"}
    return TestClient(app), calls


def test_provision_requires_flag(monkeypatch):
    client, _ = _build(monkeypatch, enabled=False)
    resp = client.post(
        "/api/one/personal-agent/provision", json={"podPublicKey": "k", "podKeyId": "pod-1"}
    )
    assert resp.status_code == 404


def test_provision_requires_verified_phone(monkeypatch):
    client, _ = _build(monkeypatch, phone_verified=False)
    resp = client.post(
        "/api/one/personal-agent/provision", json={"podPublicKey": "k", "podKeyId": "pod-1"}
    )
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "PHONE_NOT_VERIFIED"


def test_provision_forwards_pod_key(monkeypatch):
    client, calls = _build(monkeypatch)
    resp = client.post(
        "/api/one/personal-agent/provision",
        json={"podPublicKey": "cG9kcHVi", "podKeyId": "pod-1"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["success"] is True
    assert body["hushhId"] == "ha1_x"
    assert calls["provision"]["user_id"] == "uid1"
    assert calls["provision"]["phone_e164"] == "+14255550133"
    assert calls["provision"]["pod_public_key_b64"] == "cG9kcHVi"
    assert calls["provision"]["pod_key_id"] == "pod-1"


@pytest.mark.feature_account_deletion
@pytest.mark.trace_loop
def test_existing_owner_cleanup_remains_available_with_provisioning_disabled(monkeypatch):
    client, calls = _build(monkeypatch, enabled=False)
    resp = client.post("/api/one/personal-agent/deprovision")
    assert resp.status_code == 200
    assert calls["deprovision"]["user_id"] == "uid1"
    assert "provision" not in calls


def test_deprovision_calls_service(monkeypatch):
    client, calls = _build(monkeypatch)
    resp = client.post("/api/one/personal-agent/deprovision")
    assert resp.status_code == 200
    assert resp.json()["status"] == "deprovisioned"
    assert calls["deprovision"]["user_id"] == "uid1"


def test_provision_accepts_an_empty_body(monkeypatch):
    """The browser has no pod key, and this is the route it must be able to call.

    The pod generates its X25519 keypair inside its own runtime and publishes only
    the public half, so a caller asking for an agent that does not exist yet cannot
    supply one. Declaring the key fields required made this route uncallable from the
    product -- which is why the only path to a pod was a fire-and-forget hook off
    phone verification, and why dev has every flag on and zero pods.
    """
    client, calls = _build(monkeypatch)
    resp = client.post("/api/one/personal-agent/provision", json={})

    assert resp.status_code == 200
    assert resp.json()["success"] is True
    # The service's deferred-key branch is selected by BOTH being None. Sending ""
    # would take the half-supplied branch and raise instead.
    assert calls["provision"]["pod_public_key_b64"] is None
    assert calls["provision"]["pod_key_id"] is None


def test_provision_accepts_no_body_at_all(monkeypatch):
    """A caller with nothing to say should not have to send `{}` to say it."""
    client, _ = _build(monkeypatch)
    assert client.post("/api/one/personal-agent/provision").status_code == 200


@pytest.mark.parametrize("half", [{"podKeyId": "pod-1"}, {"podPublicKey": "k"}])
def test_provision_still_rejects_a_half_supplied_key_pair(monkeypatch, half):
    """Optional does not mean lenient.

    "No key yet" and "a key the caller believed it handed over" are different, and
    reading the second as the first would silently drop a real key. The rejection
    moved from Pydantic to the service, which is where the pair is validated -- so
    this asserts the pair still arrives intact rather than being normalised away.
    """
    client, calls = _build(monkeypatch)
    resp = client.post("/api/one/personal-agent/provision", json=half)

    assert resp.status_code == 200  # the fake service does not validate
    forwarded = calls["provision"]
    supplied = [
        forwarded["pod_public_key_b64"],
        forwarded["pod_key_id"],
    ]
    # Exactly one half present. The real service raises ValueError on this shape and
    # the route turns it into a 400 INVALID_PROVISION_INPUT.
    assert len([v for v in supplied if v]) == 1


def _status_client(monkeypatch, *, row=None, raises=False, enabled=False):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1" if enabled else "0")

    class FakeRepo:
        async def get(self, _user_id):
            if raises:
                raise RuntimeError("db down")
            return row

    monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", lambda: FakeRepo())
    app = FastAPI()
    app.include_router(pa.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "uid1"
    return TestClient(app)


def test_status_none_when_no_row_and_flag_off(monkeypatch):
    # Honest even while the feature is off: never 404, never silent -- and no
    # row means NOTHING was started. "reserved" claimed the positive ("held and
    # ready to activate") for an absence (audit finding, 2026-08-21).
    client = _status_client(monkeypatch, row=None, enabled=False)
    resp = client.get("/api/one/personal-agent/status")
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == "none"
    assert body["featureEnabled"] is False
    assert "hushhId" not in body


def test_status_active_when_provisioned(monkeypatch):
    client = _status_client(
        monkeypatch, row={"status": "provisioned", "hushh_id": "ha1_abc"}, enabled=True
    )
    resp = client.get("/api/one/personal-agent/status")
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == "active"
    assert body["hushhId"] == "ha1_abc"


def test_status_reserved_when_pending(monkeypatch):
    client = _status_client(monkeypatch, row={"status": "pending", "hushh_id": "ha1_abc"})
    resp = client.get("/api/one/personal-agent/status")
    assert resp.json()["state"] == "reserved"


def test_status_fails_safe_to_none(monkeypatch):
    # A registry read failure claims NOTHING it did not read: "none" degrades
    # the surface to "no pod shown" rather than asserting a held reservation.
    client = _status_client(monkeypatch, raises=True)
    resp = client.get("/api/one/personal-agent/status")
    assert resp.status_code == 200
    assert resp.json()["state"] == "none"


def _update_client(monkeypatch, *, row_override=None):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv(
        "HUSSH_ONE_POD_IMAGE",
        "gcr.io/hushh-pda-dev/consent-protocol-pod:dev-new@sha256:" + "b" * 64,
    )
    release = json.loads((Path(__file__).parent / "fixtures/pod_release.v1.json").read_text())
    release["image"] = "gcr.io/hushh-pda-dev/consent-protocol-pod:dev-new@sha256:" + "b" * 64
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv(
        "HUSSH_ONE_POD_RELEASE_B64", base64.b64encode(json.dumps(release).encode()).decode()
    )
    row = {
        "user_id": "uid1",
        "hushh_id": "ha1_owner",
        "status": "provisioned",
        "external_agent_id": "service-owner",
        "backend_metadata": {
            "source_image": "gcr.io/hushh-pda-dev/consent-protocol-pod:dev-old@sha256:" + "a" * 64,
            "serviceUid": "service-owner",
        },
    }
    calls: dict[str, dict] = {}
    if row_override is not None:
        row = row_override

    class FakeRepo:
        async def get(self, user_id):
            assert user_id == "uid1"
            return row

        async def record_upgrade_approval(self, *, user_id, approval):
            calls["approval"] = approval
            row["backend_metadata"]["upgradeApproval"] = approval
            return approval

        async def record_upgrade_deferral(self, *, user_id, deferral):
            calls["deferral"] = deferral
            row["backend_metadata"]["upgradeDeferral"] = deferral
            return deferral

    monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", FakeRepo)
    app = FastAPI()
    app.include_router(pa.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "uid1"
    return TestClient(app), calls


def test_update_approval_is_bound_and_idempotent(monkeypatch):
    client, calls = _update_client(monkeypatch)
    offer = client.get("/api/one/personal-agent/status").json()["update"]
    payload = {"releaseId": offer["releaseId"], "idempotencyKey": "idem-1234"}

    first = client.post("/api/one/personal-agent/update/approve", json=payload)
    second = client.post("/api/one/personal-agent/update/approve", json=payload)

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json() == second.json()
    assert calls["approval"]["targetImage"].endswith("@sha256:" + "b" * 64)
    assert calls["approval"]["hushhId"] == "ha1_owner"


def test_files_approval_rechecks_plan_and_reuses_operation_after_lost_response(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_files import update_offer
    from hushh_mcp.services.pod_files.capability_update import plan_from_observation
    from tests.test_pod_files_provisioning import legacy_files_fixture

    row, installed, observed = legacy_files_fixture()
    row["user_id"] = "uid1"
    row["backend_metadata"]["source_image"] = installed
    client, calls = _update_client(monkeypatch, row_override=row)
    target = "gcr.io/hushh-pda-dev/consent-protocol-pod:dev-new@sha256:" + "b" * 64
    plan = plan_from_observation(row, target, observed)
    inspect = AsyncMock(return_value=plan)
    monkeypatch.setattr(update_offer, "inspect_files_offer", inspect)
    offer = client.post("/api/one/personal-agent/update/files-plan")
    assert offer.status_code == 200
    payload = {
        **{key: offer.json()[key] for key in ("releaseId", "capabilityPlanDigest")},
        "idempotencyKey": "files-approved-one",
    }
    inspect.return_value = plan.model_copy(update={"serviceGeneration": "8"})
    assert client.post("/api/one/personal-agent/update/approve", json=payload).status_code == 409
    assert "approval" not in calls
    inspect.return_value = plan
    first = client.post("/api/one/personal-agent/update/approve", json=payload)
    assert first.status_code == 200
    assert calls["approval"]["capabilityPlan"] == plan.model_dump()
    row["backend_metadata"]["upgradeLease"] = "already-running"
    inspect.reset_mock()
    retry = client.post("/api/one/personal-agent/update/approve", json=payload)
    assert retry.status_code == 200 and retry.json() == first.json()
    inspect.assert_not_awaited()
    conflicting = client.post(
        "/api/one/personal-agent/update/approve",
        json={**payload, "idempotencyKey": "files-approved-two"},
    )
    assert conflicting.status_code == 409


def test_update_approval_rejects_conflicting_idempotency_key(monkeypatch):
    client, _ = _update_client(monkeypatch)
    offer = client.get("/api/one/personal-agent/status").json()["update"]
    first = client.post(
        "/api/one/personal-agent/update/approve",
        json={"releaseId": offer["releaseId"], "idempotencyKey": "idem-first"},
    )
    second = client.post(
        "/api/one/personal-agent/update/approve",
        json={"releaseId": offer["releaseId"], "idempotencyKey": "idem-second"},
    )
    assert first.status_code == 200
    assert second.status_code == 409
    assert "different operation key" in second.json()["detail"]


def test_update_deferral_is_server_scheduled_and_stale_release_rejected(monkeypatch):
    client, calls = _update_client(monkeypatch)
    offer = client.get("/api/one/personal-agent/status").json()["update"]

    stale = client.post(
        "/api/one/personal-agent/update/defer",
        json={"releaseId": "rel_stale_release"},
    )
    assert stale.status_code == 409

    deferred = client.post(
        "/api/one/personal-agent/update/defer",
        json={"releaseId": offer["releaseId"]},
    )
    assert deferred.status_code == 200
    remind_at = deferred.json()["remindAt"]
    assert calls["deferral"]["remindAt"] == remind_at


def test_update_offer_refuses_a_mutable_image_tag(monkeypatch):
    client, _ = _update_client(monkeypatch)
    monkeypatch.setenv(
        "HUSSH_ONE_POD_IMAGE",
        "gcr.io/hushh-pda-dev/consent-protocol-pod:dev-new",
    )
    response = client.post(
        "/api/one/personal-agent/update/approve",
        json={"releaseId": "rel_stale_release", "idempotencyKey": "idem-1234"},
    )
    assert response.status_code == 409
    assert response.json()["detail"] == "software update is not yet verified"


# --- state vocabulary -------------------------------------------------------
# Provisioning has real intermediate states, so collapsing everything that is not
# "provisioned" into "reserved" told the customer something false while their agent
# was mid-flight. These pin the whole map, both directions.


@pytest.mark.parametrize(
    "registry_status,expected_state",
    [
        # Written by the schema DEFAULT (migration 900) and register_pending().
        ("unprovisioned", "reserved"),
        ("pending", "reserved"),
        # Written by PersonalAgentProvisioningService.provision().
        ("provisioning", "provisioning"),
        ("provisioned", "active"),
        # Declared ahead of their writer (Workstreams B/C); unreachable today.
        ("connecting", "connecting"),
        ("provisioning_failed", "failed"),
        # Written by pod_wake on a CONFIRMED-gone host: renders as `failed` so the
        # presence chip shows its recovery affordance; the shared recovery classifier
        # then routes it to cloud-reconnect (reinit), not a rebuild into a dead project.
        ("needs_reinit", "failed"),
    ],
)
def test_status_maps_every_registry_status(monkeypatch, registry_status, expected_state):
    client = _status_client(monkeypatch, row={"status": registry_status})
    assert client.get("/api/one/personal-agent/status").json()["state"] == expected_state


@pytest.mark.parametrize(
    "registry_status",
    [
        "",
        "  ",
        # Tombstone-only value: it belongs to personal_agent_deletion_tombstones,
        # never to the registry, so the registry seeing it is already a defect.
        "deprovision_requested",
        # A status a newer backend might write that this build has never heard of.
        "some_future_status",
        "PROVISIONED",  # case matters: the writers are all lowercase
    ],
)
def test_status_degrades_unknown_status_to_reserved(monkeypatch, registry_status):
    client = _status_client(monkeypatch, row={"status": registry_status})
    body = client.get("/api/one/personal-agent/status").json()
    assert body["state"] == "reserved"
    # The contract that matters most here: a raw DB value never reaches the client.
    assert registry_status.strip() not in json.dumps(body) or not registry_status.strip()


def test_status_never_leaks_a_raw_db_value(monkeypatch):
    # A status carrying something that must not be echoed (an internal id, a hint of
    # an exception) still renders exactly one of the closed state vocabulary.
    client = _status_client(monkeypatch, row={"status": "error: connect ECONNREFUSED 10.0.0.4"})
    body = client.get("/api/one/personal-agent/status").json()
    assert body["state"] == "reserved"
    assert "ECONNREFUSED" not in json.dumps(body)


def test_status_intermediate_states_are_honest_while_flag_off(monkeypatch):
    # The endpoint is deliberately NOT flag-gated: it reports the row it can see
    # even with PERSONAL_AGENT_ENABLED off, and says so in featureEnabled.
    client = _status_client(
        monkeypatch, row={"status": "provisioning", "hushh_id": "ha1_abc"}, enabled=False
    )
    body = client.get("/api/one/personal-agent/status").json()
    assert body["state"] == "provisioning"
    assert body["featureEnabled"] is False
    assert body["hushhId"] == "ha1_abc"


def test_status_state_vocabulary_is_closed():
    # Guards the client contract: every value the map can emit is one the frontend
    # (hushh-webapp/components/dashboard/one-agent-presence.tsx) renders.
    assert set(pa._STATE_BY_REGISTRY_STATUS.values()) <= {
        "reserved",
        "provisioning",
        "connecting",
        "active",
        "failed",
    }
    assert pa._DEFAULT_STATE == "reserved"


def test_status_names_the_pods_cloud_identity(monkeypatch):
    # WHERE the agent lives and AS WHOM it thinks: the pod's public coordinates
    # were invisible everywhere in the product (founder finding, 2026-08-21).
    client = _status_client(
        monkeypatch,
        row={
            "status": "provisioned",
            "hushh_id": "ha1_abc",
            "user_cloud_project": "hussh-one-kd8rb4",
            "user_cloud_region": "us-central1",
            "deployment_target": "user_gcp",
            "model_credential_mode": "user_adc",
        },
        enabled=True,
    )
    body = client.get("/api/one/personal-agent/status").json()
    assert body["cloudProject"] == "hussh-one-kd8rb4"
    assert body["cloudRegion"] == "us-central1"
    assert body["deploymentTarget"] == "user_gcp"
    assert body["credentialMode"] == "user_adc"


def test_status_omits_cloud_identity_when_unrecorded(monkeypatch):
    client = _status_client(
        monkeypatch, row={"status": "pending", "hushh_id": "ha1_abc"}, enabled=True
    )
    body = client.get("/api/one/personal-agent/status").json()
    assert "cloudProject" not in body
    assert "credentialMode" not in body


# --------------------------------------------------------------------------- #
# The space-name (spaceID handle) write path
# --------------------------------------------------------------------------- #
#
# The handle is the owner's product-facing name for their space. This is its ONLY
# write path -- provisioning never sets it -- so these pin that a name is
# validated, that it cannot be set before an agent exists, and that it is written
# to `space_id` (the handle) and NEVER conflated with `billing_space_id`.


class _FakeRepo:
    def __init__(self, row):
        self._row = row
        self.name_updates: list[dict] = []

    async def get(self, user_id):
        return self._row

    async def set_space_name(self, *, user_id, space_name):
        if self._row is None:
            return False
        self.name_updates.append({"user_id": user_id, "space_id": space_name})
        return True


def _build_space(monkeypatch, *, row, enabled=True):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1" if enabled else "0")
    repo = _FakeRepo(row)
    monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", lambda: repo)
    app = FastAPI()
    app.include_router(pa.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "uid1"
    return TestClient(app), repo


def test_set_space_name_rejects_an_unsafe_name(monkeypatch):
    client, repo = _build_space(monkeypatch, row={"hushh_id": "ha1_x", "status": "provisioned"})
    r = client.put("/api/one/personal-agent/space-name", json={"spaceName": "a/b\nc"})
    assert r.status_code == 400
    assert r.json()["detail"]["code"] == "INVALID_SPACE_NAME"
    assert repo.name_updates == []


def test_set_space_name_refuses_when_no_agent_exists(monkeypatch):
    client, repo = _build_space(monkeypatch, row=None)
    r = client.put("/api/one/personal-agent/space-name", json={"spaceName": "Home"})
    assert r.status_code == 409
    assert r.json()["detail"]["code"] == "NO_AGENT"
    assert repo.name_updates == []


def test_set_space_name_writes_the_handle_not_the_billing_id(monkeypatch):
    client, repo = _build_space(monkeypatch, row={"hushh_id": "ha1_x", "status": "provisioned"})
    r = client.put("/api/one/personal-agent/space-name", json={"spaceName": "Kushal's Space"})
    assert r.status_code == 200
    assert r.json() == {"success": True, "spaceName": "Kushal's Space"}
    assert len(repo.name_updates) == 1
    written = repo.name_updates[0]
    assert written["space_id"] == "Kushal's Space"
    # The write must NOT touch billing_space_id -- the two columns stay independent.
    assert "billing_space_id" not in written or written["billing_space_id"] is None


def test_get_space_name_returns_the_handle(monkeypatch):
    client, _ = _build_space(monkeypatch, row={"space_id": "Home", "hushh_id": "ha1_x"})
    r = client.get("/api/one/personal-agent/space-name")
    assert r.status_code == 200
    assert r.json() == {"spaceName": "Home"}


def test_space_name_is_flag_gated(monkeypatch):
    client, _ = _build_space(monkeypatch, row={"hushh_id": "ha1_x"}, enabled=False)
    r = client.put("/api/one/personal-agent/space-name", json={"spaceName": "Home"})
    assert r.status_code in (403, 404, 503)


@pytest.mark.parametrize("status", ["provisioned", "suspended", "migrating", "needs_reinit"])
def test_space_name_real_adapter_preserves_lifecycle_and_cannot_recreate_deleted_row(
    monkeypatch, status
):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, text
    from sqlalchemy.pool import StaticPool

    from db.db_client import TableQuery
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE personal_agent_registry (user_id TEXT PRIMARY KEY, "
                    "hushh_id TEXT NOT NULL, phone_e164_hash TEXT NOT NULL, status TEXT NOT NULL, "
                    "space_id TEXT, billing_space_id TEXT, updated_at TEXT, provisioned_at TEXT)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO personal_agent_registry VALUES "
                    "(:uid, :hid, 'synthetic-hash', :status, 'Before', 'billing', 'transition', 'activation')"
                ),
                [
                    {"uid": "uid1", "hid": "ha1_owner", "status": status},
                    {"uid": "uid2", "hid": "ha1_foreign", "status": "provisioned"},
                ],
            )
        db = SimpleNamespace(table=lambda name: TableQuery(name, engine))
        repo = PersonalAgentRegistryRepo(client=db)
        monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", lambda: repo)
        monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
        app = FastAPI()
        app.include_router(pa.router)
        app.dependency_overrides[require_firebase_auth] = lambda: "uid1"
        with TestClient(app) as client:
            response = client.put("/api/one/personal-agent/space-name", json={"spaceName": "Home"})
            assert response.status_code == 200
            with engine.begin() as connection:
                rows = (
                    connection.execute(
                        text("SELECT * FROM personal_agent_registry ORDER BY user_id")
                    )
                    .mappings()
                    .all()
                )
                assert rows[0]["space_id"] == "Home"
                assert rows[0]["status"] == status
                assert rows[0]["updated_at"] == "transition"
                assert rows[0]["provisioned_at"] == "activation"
                assert rows[0]["billing_space_id"] == "billing"
                assert rows[0]["phone_e164_hash"] == "synthetic-hash"
                assert rows[1]["space_id"] == "Before"
                connection.execute(
                    text("DELETE FROM personal_agent_registry WHERE user_id = 'uid1'")
                )
            response = client.put("/api/one/personal-agent/space-name", json={"spaceName": "Again"})
            assert response.status_code == 409
            assert response.json()["detail"]["code"] == "NO_AGENT"
            with engine.connect() as connection:
                assert (
                    connection.execute(
                        text("SELECT count(*) FROM personal_agent_registry WHERE user_id = 'uid1'")
                    ).scalar_one()
                    == 0
                )
    finally:
        engine.dispose()


def test_deprovision_refusal_is_409_and_never_success(monkeypatch):
    client, calls = _build(monkeypatch)

    class RefusingService:
        async def deprovision(self, **kwargs):
            raise pa.PersonalAgentDeprovisioningRequiredError("private upstream detail")

    monkeypatch.setattr(pa, "_service", lambda: RefusingService())
    response = client.post("/api/one/personal-agent/deprovision")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == pa.PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE
    assert "private upstream detail" not in response.text
    assert response.json().get("success") is not True


def test_update_approval_refuses_unverified_compatibility(monkeypatch):
    client, calls = _update_client(monkeypatch)
    offered = client.get("/api/one/personal-agent/status").json()
    monkeypatch.delenv("HUSSH_ONE_POD_RELEASE_B64")
    response = client.post(
        "/api/one/personal-agent/update/approve",
        json={
            "releaseId": offered["update"]["releaseId"],
            "idempotencyKey": "operation-test-123",
        },
    )
    assert response.status_code == 409
    assert "compatibility" in response.json()["detail"]
    assert "approval" not in calls


async def test_status_gates_pooled_cutover_placement_on_verified_phone(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pooled_sandbox_cutover as cutover

    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setattr(cutover, "sandbox_pool_cutover_enabled", lambda: True)
    placed_calls: list[str] = []

    async def fake_ensure(*, user_id: str, existing_row=None, registry=None, **_kwargs):
        del existing_row, registry
        placed_calls.append(user_id)
        return {
            "user_id": user_id,
            "hushh_id": "ha1_verified",
            "status": "provisioned",
            "backend": "ace",
            "deployment_target": "ace",
            "backend_metadata": {"ready": True},
        }

    monkeypatch.setattr(cutover, "ensure_pooled_sandbox_placement", fake_ensure)

    class FakeRepo:
        async def get(self, _user_id):
            return None

    # Unverified user must not allocate or promote to ACE during /status polling.
    unverified_identity = type(
        "FakeId",
        (),
        {"get_many": AsyncMock(return_value={"uid-unverified": {"phone_verified": False}})},
    )()
    monkeypatch.setattr(pa, "ActorIdentityService", lambda: unverified_identity)
    unverified_status = await pa.resolve_personal_agent_status(
        user_id="uid-unverified", registry=FakeRepo()
    )
    assert unverified_status["state"] == "none"
    assert placed_calls == []

    # Verified user promotes cleanly.
    verified_identity = type(
        "FakeId",
        (),
        {"get_many": AsyncMock(return_value={"uid-verified": {"phone_verified": True}})},
    )()
    monkeypatch.setattr(pa, "ActorIdentityService", lambda: verified_identity)
    verified_status = await pa.resolve_personal_agent_status(
        user_id="uid-verified", registry=FakeRepo()
    )
    assert verified_status["state"] == "active"
    assert verified_status["deploymentTarget"] == "ace"
    assert verified_status["hostingMode"] == "hussh_pods"
    assert placed_calls == ["uid-verified"]


async def test_pooled_status_with_existing_marker_is_a_read(monkeypatch, tmp_path):
    from sqlalchemy import create_engine, text

    from db.db_client import DatabaseClient
    from hushh_mcp.services import vault_keys_service
    from hushh_mcp.services.pooled_sandbox_cutover import ensure_pooled_sandbox_placement
    from tests.test_pooled_sandbox_cutover import (
        _enable_cutover,
        _FakeGrants,
        _FakeJobs,
        _FakeRegistry,
    )

    _enable_cutover(monkeypatch)
    registry = _FakeRegistry()
    await ensure_pooled_sandbox_placement(
        user_id="owner", registry=registry, job_repo=_FakeJobs(), grant_service=_FakeGrants()
    )
    monkeypatch.setattr(pa, "PersonalAgentRegistryRepo", lambda: registry)
    engine = create_engine(f"sqlite:///{tmp_path / 'status.db'}")
    try:
        with engine.begin() as db:
            db.execute(
                text(
                    "CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY, login_count INTEGER, "
                    "first_login_at BIGINT,last_login_at BIGINT,updated_at BIGINT,setup_capability_ids TEXT)"
                )
            )
            db.execute(text("INSERT INTO vault_keys VALUES ('owner',3,1,2,2,'[\"cloud\"]')"))
        monkeypatch.setattr(vault_keys_service, "get_db", lambda: DatabaseClient(engine))
        monkeypatch.setattr(
            vault_keys_service.VaultKeysService, "_user_entry_projection", lambda _: "*"
        )
        for _ in range(2):
            result = await pa.personal_agent_status_route(user_id="owner")
            assert result["state"] == "active"
        with engine.connect() as db:
            assert db.execute(
                text("SELECT login_count,last_login_at,updated_at FROM vault_keys")
            ).one() == (3, 2, 2)
    finally:
        engine.dispose()


async def test_missing_marker_is_still_repaired(monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import owner_hosting_choice, vault_keys_service

    keys = vault_keys_service.VaultKeysService()
    monkeypatch.setattr(vault_keys_service, "VaultKeysService", lambda: keys)
    read = AsyncMock(return_value=["gmail"])
    monkeypatch.setattr(keys, "read_setup_capability_ids", read, raising=False)
    update = AsyncMock()
    monkeypatch.setattr(keys, "update_pre_vault_state", update)
    await owner_hosting_choice.write_cloud_setup_marker("owner")
    read.assert_awaited_once_with("owner")
    update.assert_awaited_once_with(user_id="owner", setup_capability_ids=["cloud", "gmail"])
