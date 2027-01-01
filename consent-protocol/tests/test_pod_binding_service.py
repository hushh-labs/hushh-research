"""The hub issues bindings and publishes the endpoint; the pod verifies them.

The load-bearing test is the round trip: a binding the hub signs here is accepted
by a real ``PodSessionAuthority`` over a real log, with nothing shared between the
two sides but the public key map every pod is rendered with. The rest pins the
version order, the role and scope rules, the refusals, and the endpoint version
that only moves forward.
"""

from __future__ import annotations

import base64
import json
import time
from typing import Any

import pytest

from hushh_mcp.consent import token_signing
from hushh_mcp.services import pod_binding_service as pbs
from hushh_mcp.services import pod_session_authority as psa
from hushh_mcp.services.pod_access_audit import PodAccessDenied
from hushh_mcp.services.trusted_device_service import TrustedDeviceError

OWNER = "ha1_owner"
USER = "uid-1"
POD_KEY_ID = "podk_hub_test"
POD_PUBLIC_KEY = base64.b64encode(b"H" * 32).decode()
POD_URL = "https://one-pod-ha1-owner-abc.a.run.app"
KID = "hushh-consent-hub"


@pytest.fixture
def hub_key(monkeypatch):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    private = Ed25519PrivateKey.generate()
    seed = private.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    public = private.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    monkeypatch.setenv("CONSENT_ED25519_PRIVATE_KEY", base64.b64encode(seed).decode())
    monkeypatch.setenv("CONSENT_ED25519_KID", KID)
    monkeypatch.setenv(
        "CONSENT_ED25519_PUBLIC_KEYS", json.dumps({KID: base64.b64encode(public).decode()})
    )
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    token_signing.reset_caches()
    yield
    token_signing.reset_caches()


def _p256_public_b64():
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    return key, base64.b64encode(
        key.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
    ).decode()


class _Registry:
    def __init__(self, row: dict | None) -> None:
        self.row = row
        self.bindings: list[tuple[str, dict]] = []
        self.endpoints: list[dict] = []
        self.pending: list[dict] = []

    async def get(self, user_id: str):
        return self.row if self.row and self.row.get("user_id") == user_id else None

    async def record_binding(self, *, user_id, device_id, record, puppy_approval=None):
        self.bindings.append((device_id, record))
        meta = self.row.setdefault("backend_metadata", {})
        meta.setdefault("bindings", {})[device_id] = record
        return True

    async def record_endpoint(
        self, *, user_id, hushh_id, pod_key_id, pod_public_key, service_uid, url
    ):
        meta = self.row.setdefault("backend_metadata", {})
        previous = meta.get("endpoint", {})
        if previous.get("url") == url and previous.get("podKeyId") == pod_key_id:
            return previous
        endpoint = {"version": previous.get("version", 0) + 1, "url": url, "podKeyId": pod_key_id}
        self.endpoints.append(endpoint)
        meta["endpoint"] = endpoint
        return endpoint

    async def record_puppy_access(self, *, user_id, device_id, access, readiness, previous):
        self.row.setdefault("backend_metadata", {}).setdefault("puppyAccess", {})[device_id] = (
            access
        )
        return int(
            self.row.get("backend_metadata", {})
            .get("bindings", {})
            .get(device_id, {})
            .get("version")
            or 1
        )

    async def append_pending_tombstone(self, *, user_id, entry):
        self.pending.append(entry)
        self.row.setdefault("backend_metadata", {}).setdefault("pendingTombstones", []).append(
            entry
        )


class _Devices:
    def __init__(self, rows: dict[str, dict]) -> None:
        self.rows = rows
        self.audited: list[dict] = []

    def active_device(self, *, user_id, device_id):
        row = self.rows.get(device_id)
        return dict(row) if row and row.get("status", "active") == "active" else None

    def audit_event(self, **kwargs):
        self.audited.append(kwargs)


class _Audit:
    def __init__(self, *, deny: str | None = None) -> None:
        self.deny = deny
        self.calls: list[dict] = []

    async def authorize_owner_read(self, **kwargs):
        self.calls.append(kwargs)
        if self.deny:
            raise PodAccessDenied(self.deny)
        return {"authorized": True}


def _row(**overrides) -> dict:
    row = {
        "user_id": USER,
        "hushh_id": OWNER,
        "deployment_target": "user_gcp",
        "status": "provisioned",
        "pod_key_id": POD_KEY_ID,
        "pod_pubkey": POD_PUBLIC_KEY,
        "backend_metadata": {
            "url": POD_URL,
            "ingress": "direct",
            "serviceUid": "svc-1",
            "directReadiness": {
                "verified": True,
                "url": POD_URL,
                "podKeyId": POD_KEY_ID,
                "serviceUid": "svc-1",
            },
        },
    }
    row.update(overrides)
    return row


def _service(row=None, devices=None, audit=None, **kw) -> pbs.PodBindingService:
    return pbs.PodBindingService(
        registry=_Registry(row if row is not None else _row()),
        devices=devices or _Devices({}),
        audit=audit or _Audit(),
        **kw,
    )


# -- issuance ---------------------------------------------------------------------


async def test_the_hub_issues_a_binding_the_pod_accepts(tmp_path, hub_key):
    """The round trip that matters: signed here, verified there, nothing shared but public keys."""
    from hushh_mcp.services.pod_authority_store import (
        IncarnationLease,
        PodAuthorityStore,
        claim_incarnation,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    app_key, app_public = _p256_public_b64()
    devices = _Devices({"tdv_web_1": {"platform": "web", "device_public_key": app_public}})
    service = _service(devices=devices)

    issued = await service.issue(user_id=USER, device_id="tdv_web_1")

    assert issued["version"] == 1 and issued["role"] == "app"
    assert set(issued["scopes"]) == set(psa.APP_SCOPES)
    assert issued["signature"].startswith(f"ed25519.{KID}.")

    store_backend = LocalObjectStore(str(tmp_path / "pod"))
    log = PodCommitLog(store_backend, b"P" * 32, owner_id=OWNER)
    incarnation = await claim_incarnation(store_backend, b"P" * 32, instance_id="a")
    store = PodAuthorityStore(log, hushh_id=OWNER)
    await store.load()
    authority = psa.PodSessionAuthority(
        store=store,
        lease=IncarnationLease(store_backend, incarnation),
        dek=b"P" * 32,
        pod_key_id=POD_KEY_ID,
        pod_public_key=POD_PUBLIC_KEY,
        environment="dev",
    )
    verified = authority.verify_binding(issued["binding"], issued["signature"])
    assert verified.subject_id == "tdv_web_1" and verified.url == POD_URL
    # ...and a real proof of possession with the app key opens a session.
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec

    challenge = authority.create_challenge("tdv_web_1")
    proof = base64.b64encode(
        app_key.sign(challenge["signing_payload"].encode(), ec.ECDSA(hashes.SHA256()))
    ).decode()
    token, claims = await authority.admit(
        binding=issued["binding"],
        signature=issued["signature"],
        challenge_id=challenge["challenge_id"],
        nonce=challenge["nonce"],
        proof=proof,
        epoch=authority.epoch,
    )
    assert claims["role"] == "app" and authority.verify_session(token)["user_id"] == USER


async def test_versions_only_move_forward_and_are_recorded(hub_key):
    _, public = _p256_public_b64()
    devices = _Devices({"tdv_mac_1": {"platform": "macos", "device_public_key": public}})
    registry = _Registry(_row())
    service = pbs.PodBindingService(registry=registry, devices=devices, audit=_Audit())

    first = await service.issue(user_id=USER, device_id="tdv_mac_1")
    await service.set_puppy_access(user_id=USER, device_id="tdv_mac_1", enabled=True)
    second = await service.issue(user_id=USER, device_id="tdv_mac_1", puppy_inference=True)
    third = await service.issue(user_id=USER, device_id="tdv_mac_1")

    assert [b["version"] for b in (first, second, third)] == [1, 2, 3]
    assert first["scopes"] == [] and second["scopes"] == ["puppy.inference"]
    assert third["scopes"] == []  # the owner turned it back off: a new version, no scope
    assert [r["version"] for _, r in registry.bindings] == [1, 2, 3]
    assert (await service.latest(user_id=USER, device_id="tdv_mac_1"))["version"] == 3
    assert [a["event_type"] for a in devices.audited] == ["pod_binding_issued"] * 3


async def test_puppy_requires_owner_choice_for_this_pod_and_withdrawal_hides_old_binding(hub_key):
    _, public = _p256_public_b64()
    registry = _Registry(_row())
    service = pbs.PodBindingService(
        registry=registry,
        devices=_Devices({"tdv_mac_1": {"platform": "macos", "device_public_key": public}}),
        audit=_Audit(),
    )
    with pytest.raises(pbs.PodBindingError) as refused:
        await service.issue(user_id=USER, device_id="tdv_mac_1", puppy_inference=True)
    assert refused.value.code == "PUPPY_OWNER_APPROVAL_REQUIRED"
    await service.set_puppy_access(user_id=USER, device_id="tdv_mac_1", enabled=True)
    issued = await service.issue(user_id=USER, device_id="tdv_mac_1", puppy_inference=True)
    assert issued["scopes"] == ["puppy.inference"]
    registry.row["pod_key_id"] = "replacement-key"
    assert await service.latest(user_id=USER, device_id="tdv_mac_1") is None
    registry.row["pod_key_id"] = POD_KEY_ID
    await service.set_puppy_access(user_id=USER, device_id="tdv_mac_1", enabled=False)
    assert await service.latest(user_id=USER, device_id="tdv_mac_1") is None


async def test_role_follows_the_platform_and_puppy_is_a_device_scope(hub_key):
    _, public = _p256_public_b64()
    devices = _Devices(
        {
            "tdv_web": {"platform": "web", "device_public_key": public},
            "tdv_ios": {"platform": "ios", "device_public_key": public},
            "tdv_mac": {"platform": "macos", "device_public_key": public},
            "tdv_odd": {"platform": "windows", "device_public_key": public},
        }
    )
    service = _service(devices=devices)
    assert (await service.issue(user_id=USER, device_id="tdv_web"))["role"] == "app"
    assert (await service.issue(user_id=USER, device_id="tdv_ios"))["role"] == "app"
    assert (await service.issue(user_id=USER, device_id="tdv_mac"))["role"] == "device"
    with pytest.raises(pbs.PodBindingError) as caught:
        await service.issue(user_id=USER, device_id="tdv_web", puppy_inference=True)
    assert caught.value.code == "PUPPY_INFERENCE_IS_A_DEVICE_SCOPE"
    with pytest.raises(pbs.PodBindingError) as caught:
        await service.issue(user_id=USER, device_id="tdv_odd")
    assert caught.value.code == "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM"


async def test_windows_and_linux_device_bindings_gate_on_pod_capability_and_preserve_withdrawal(
    hub_key,
):
    from hushh_mcp.services.pod_binding_contract import POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS

    _, public = _p256_public_b64()
    devices = _Devices(
        {
            "tdv_win": {"platform": "windows", "device_public_key": public},
            "tdv_lin": {"platform": "linux", "device_public_key": public},
            "tdv_bad": {"platform": "solaris", "device_public_key": public},
        }
    )

    # Legacy pod without desktop_device_platforms_v1 refuses windows and linux at the Hub.
    legacy = _service(devices=devices)
    for device_id in ("tdv_win", "tdv_lin", "tdv_bad"):
        with pytest.raises(pbs.PodBindingError) as caught:
            await legacy.issue(user_id=USER, device_id=device_id)
        assert caught.value.code == "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM"
    with pytest.raises(pbs.PodBindingError) as caught:
        await legacy.set_puppy_access(user_id=USER, device_id="tdv_win", enabled=True)
    assert caught.value.code == "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM" and caught.value.status == 409

    # Spoofed/non-boolean capability shapes stay fail-closed.
    spoofed_row = _row()
    spoofed_row["backend_metadata"]["podCapabilities"] = {
        POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS: "true"
    }
    spoofed = _service(row=spoofed_row, devices=devices)
    with pytest.raises(pbs.PodBindingError) as caught:
        await spoofed.issue(user_id=USER, device_id="tdv_win")
    assert caught.value.code == "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM"

    # Upgraded pod attesting desktop_device_platforms_v1 unlocks windows and linux device bindings.
    upgraded_row = _row()
    upgraded_row["backend_metadata"]["podCapabilities"] = [POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS]
    upgraded = _service(row=upgraded_row, devices=devices)
    win_issued = await upgraded.issue(user_id=USER, device_id="tdv_win")
    lin_issued = await upgraded.issue(user_id=USER, device_id="tdv_lin")
    assert win_issued["role"] == "device" and win_issued["binding"]["platform"] == "windows"
    assert lin_issued["role"] == "device" and lin_issued["binding"]["platform"] == "linux"
    await upgraded.set_puppy_access(user_id=USER, device_id="tdv_win", enabled=True)
    win_puppy = await upgraded.issue(user_id=USER, device_id="tdv_win", puppy_inference=True)
    assert win_puppy["scopes"] == ["puppy.inference"]

    # Withdrawal remains available even if capability metadata is later cleared.
    upgraded_row["backend_metadata"].pop("podCapabilities", None)
    await upgraded.set_puppy_access(user_id=USER, device_id="tdv_win", enabled=False)
    assert await upgraded.latest(user_id=USER, device_id="tdv_win") is None


async def test_locked_owner_rechecks_desktop_capability_on_commit_and_repo_sql_allows_all_desktop_platforms(
    hub_key,
):
    from types import SimpleNamespace

    from hushh_mcp.services.personal_agent_direct_admission import _binding_matches_locked_owner
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.pod_binding_contract import POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS

    _, public = _p256_public_b64()
    attested_row = _row()
    attested_row["backend_metadata"]["podCapabilities"] = [POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS]
    service = _service(
        row=attested_row,
        devices=_Devices(
            {
                "tdv_win": {"platform": "windows", "device_public_key": public},
                "tdv_mac": {"platform": "macos", "device_public_key": public},
            }
        ),
    )
    issued = await service.issue(user_id=USER, device_id="tdv_win")
    record = {"serviceUid": attested_row["backend_metadata"]["serviceUid"]}
    win_device = {"device_public_key": public, "platform": "windows", "status": "active"}

    # Matches while capability is attested on the locked owner row.
    assert (
        _binding_matches_locked_owner(
            attested_row, win_device, issued["binding"], record, user_id=USER, device_id="tdv_win"
        )
        is True
    )

    # Fails closed if desktop_device_platforms_v1 is lost between pre-check and locked commit.
    downgraded_row = {
        **attested_row,
        "backend_metadata": {
            k: v for k, v in attested_row["backend_metadata"].items() if k != "podCapabilities"
        },
    }
    assert (
        _binding_matches_locked_owner(
            downgraded_row, win_device, issued["binding"], record, user_id=USER, device_id="tdv_win"
        )
        is False
    )

    # macOS remains allowed without desktop_device_platforms_v1.
    mac_issued = await service.issue(user_id=USER, device_id="tdv_mac")
    mac_device = {"device_public_key": public, "platform": "macos", "status": "active"}
    assert (
        _binding_matches_locked_owner(
            downgraded_row,
            mac_device,
            mac_issued["binding"],
            record,
            user_id=USER,
            device_id="tdv_mac",
        )
        is True
    )

    # Verify the actual repository SQL predicates cover macos, windows, and linux,
    # gate new Windows/Linux grants on desktop_device_platforms_v1, and keep withdrawals ungated.
    captured: list[tuple[str, dict]] = []

    class _FakeDb:
        def execute_raw(self, sql: str, params: dict):
            captured.append((sql, params))
            return SimpleNamespace(data=[{"binding_version": 2, "selection": {"id": "cmd_1"}}])

    repo = PersonalAgentRegistryRepo(client=_FakeDb())
    access = {
        "enabled": True,
        "podKeyId": POD_KEY_ID,
        "serviceUid": attested_row["backend_metadata"]["serviceUid"],
    }
    readiness = attested_row["backend_metadata"]["directReadiness"]
    version = await repo.record_puppy_access(
        user_id=USER, device_id="tdv_win", access=access, readiness=readiness, previous=None
    )
    assert version == 2
    access_sql, access_params = captured[-1]
    assert "d.platform IN ('macos', 'windows', 'linux')" in access_sql
    assert "d.platform = 'macos'" in access_sql and "NOT :enabled" in access_sql
    assert "jsonb_build_array(CAST(:desktop_platforms_cap AS text))" in access_sql
    assert access_params["desktop_platforms_cap"] == POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS

    command = {
        "id": "cmd_1",
        "hushhId": OWNER,
        "podKeyId": POD_KEY_ID,
        "serviceUid": attested_row["backend_metadata"]["serviceUid"],
        "model": "gemma-4-26b-a4b-qat",
        "catalogVersion": "v1",
        "acknowledgedAt": 1_800_000_000_000,
    }
    await repo.record_puppy_model_selection(
        user_id=USER,
        device_id="tdv_win",
        command=command,
        expected_version=0,
        approval=access,
        readiness=readiness,
    )
    await repo.ack_puppy_model_selection(
        user_id=USER,
        device_id="tdv_win",
        previous=command,
        settled=command,
        approval=access,
        readiness=readiness,
    )
    assert "d.platform IN ('macos', 'windows', 'linux')" in captured[-2][0]
    assert "d.platform IN ('macos', 'windows', 'linux')" in captured[-1][0]


async def test_puppy_scope_is_refused_for_non_byoc_pod(hub_key):
    _, public = _p256_public_b64()
    service = _service(
        row=_row(deployment_target="gcp"),
        devices=_Devices({"tdv_mac": {"platform": "macos", "device_public_key": public}}),
    )

    with pytest.raises(pbs.PodBindingError) as caught:
        await service.issue(user_id=USER, device_id="tdv_mac", puppy_inference=True)

    assert caught.value.code == "PUPPY_REQUIRES_BYOC_POD"
    assert service._registry.bindings == []


async def test_record_heartbeat_persists_and_clears_pod_capabilities():
    from types import SimpleNamespace

    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.pod_binding_contract import (
        POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS,
        pod_supports_device_platform,
    )

    state = {"hushh_id": OWNER, "backend_metadata": {"source_image": "img-old"}}
    raw_calls: list[tuple[str, dict]] = []

    class _Table:
        def update(self, _vals):
            return self

        def eq(self, _k, _v):
            return self

        def execute(self):
            return SimpleNamespace(
                data=[{**state, "backend_metadata": dict(state["backend_metadata"])}]
            )

    class _Db:
        def table(self, _name):
            return _Table()

        def execute_raw(self, sql: str, params: dict):
            raw_calls.append((sql, params))
            return SimpleNamespace(data=[])

    repo = PersonalAgentRegistryRepo(client=_Db())

    # Spoofed string value is ignored and does not unlock Windows/Linux.
    spoofed = await repo.record_heartbeat(
        hushh_id=OWNER,
        observed={"podCapabilities": {POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS: "true"}},
    )
    assert spoofed is not None
    assert pod_supports_device_platform(spoofed, "windows") is False
    assert pod_supports_device_platform(spoofed, "linux") is False
    assert pod_supports_device_platform(spoofed, "macos") is True
    assert raw_calls == []

    # Updated pod heartbeat persists boolean capability under backend_metadata.podCapabilities.
    updated = await repo.record_heartbeat(
        hushh_id=OWNER,
        observed={
            "imageTag": "dev-2",
            "podCapabilities": {
                POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS: True,
                "unknown": True,
            },
        },
    )
    assert updated is not None
    assert updated["backend_metadata"]["observed"] == {"imageTag": "dev-2"}
    assert updated["backend_metadata"]["podCapabilities"] == {
        POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS: True
    }
    assert pod_supports_device_platform(updated, "windows") is True
    assert pod_supports_device_platform(updated, "linux") is True

    # Unchanged heartbeat performs no extra JSONB writes.
    state["backend_metadata"] = dict(updated["backend_metadata"])
    before = len(raw_calls)
    await repo.record_heartbeat(
        hushh_id=OWNER,
        observed={
            "imageTag": "dev-2",
            "podCapabilities": {POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS: True},
        },
    )
    assert len(raw_calls) == before

    # Rollback to older pod (no podCapabilities) clears backend_metadata.podCapabilities.
    rolled_back = await repo.record_heartbeat(hushh_id=OWNER, observed={"imageTag": "dev-1"})
    assert rolled_back is not None
    assert "podCapabilities" not in rolled_back["backend_metadata"]
    assert pod_supports_device_platform(rolled_back, "windows") is False
    assert pod_supports_device_platform(rolled_back, "linux") is False
    assert pod_supports_device_platform(rolled_back, "macos") is True


async def test_refusals_are_exact_and_record_nothing(hub_key):
    _, public = _p256_public_b64()
    devices = _Devices({"tdv_web": {"platform": "web", "device_public_key": public}})

    denied = _service(devices=devices, audit=_Audit(deny="hushh_id_mismatch"))
    with pytest.raises(pbs.PodBindingError) as caught:
        await denied.issue(user_id=USER, device_id="tdv_web")
    assert caught.value.code == "POD_NOT_AUTHORIZED" and caught.value.status == 403

    no_key = _service(row=_row(pod_key_id=None), devices=devices)
    with pytest.raises(pbs.PodBindingError) as caught:
        await no_key.issue(user_id=USER, device_id="tdv_web")
    assert caught.value.code == "POD_IDENTITY_NOT_DURABLE" and caught.value.status == 409

    no_url = _service(row=_row(backend_metadata={}), devices=devices)
    with pytest.raises(pbs.PodBindingError) as caught:
        await no_url.issue(user_id=USER, device_id="tdv_web")
    assert caught.value.code == "POD_ENDPOINT_UNAVAILABLE"

    with pytest.raises(pbs.PodBindingError) as caught:
        await _service(devices=devices).issue(user_id=USER, device_id="tdv_unknown")
    assert caught.value.code == "TRUSTED_DEVICE_NOT_ACTIVE"
    assert no_key._registry.bindings == [] and no_url._registry.bindings == []


async def test_a_hub_without_an_asymmetric_key_cannot_issue(monkeypatch):
    monkeypatch.delenv("CONSENT_ED25519_PRIVATE_KEY", raising=False)
    monkeypatch.setenv("APP_SIGNING_KEY", "hub-hmac-key-that-must-never-sign-a-binding")
    token_signing.reset_caches()
    _, public = _p256_public_b64()
    service = _service(
        devices=_Devices({"tdv_web": {"platform": "web", "device_public_key": public}})
    )
    with pytest.raises(pbs.PodBindingError) as caught:
        await service.issue(user_id=USER, device_id="tdv_web")
    assert caught.value.code == "BINDING_SIGNING_UNAVAILABLE" and caught.value.status == 503
    assert service._registry.bindings == []
    token_signing.reset_caches()


# -- endpoint discovery -------------------------------------------------------------


async def test_the_endpoint_version_bumps_only_when_the_address_or_key_changes(hub_key):
    registry = _Registry(_row())
    service = pbs.PodBindingService(registry=registry, devices=_Devices({}), audit=_Audit())

    first = await service.endpoint(user_id=USER)
    again = await service.endpoint(user_id=USER)
    assert first["endpointVersion"] == 1 and again["endpointVersion"] == 1
    assert first["url"] == POD_URL and first["podKeyId"] == POD_KEY_ID
    assert first["environment"] == "dev" and first["kind"] == pbs.ENDPOINT_KIND
    assert token_signing.verify_payload(
        psa.canonical_json({k: v for k, v in first.items() if k != "signature"}),
        first["signature"],
        hmac_key="",
        require_asymmetric=True,
    )

    registry.row["backend_metadata"]["url"] = "https://one-pod-ha1-owner-xyz.a.run.app"
    registry.row["backend_metadata"]["directReadiness"]["url"] = registry.row["backend_metadata"][
        "url"
    ]
    moved = await service.endpoint(user_id=USER)
    assert moved["endpointVersion"] == 2

    registry.row["pod_key_id"] = "podk_rotated"
    registry.row["backend_metadata"]["directReadiness"]["podKeyId"] = "podk_rotated"
    rotated = await service.endpoint(user_id=USER)
    assert rotated["endpointVersion"] == 3 and rotated["podKeyId"] == "podk_rotated"
    assert [e["version"] for e in registry.endpoints] == [1, 2, 3]


async def test_endpoint_refuses_private_or_stale_direct_readiness(hub_key):
    registry = _Registry(_row())
    service = pbs.PodBindingService(registry=registry, devices=_Devices({}), audit=_Audit())
    registry.row["backend_metadata"]["ingress"] = "internal"
    with pytest.raises(pbs.PodBindingError, match="Direct access") as refused:
        await service.endpoint(user_id=USER)
    assert refused.value.code == "POD_DIRECT_NOT_READY"
    registry.row["backend_metadata"]["ingress"] = "direct"
    registry.row["backend_metadata"]["serviceUid"] = "replacement"
    with pytest.raises(pbs.PodBindingError, match="Direct access"):
        await service.endpoint(user_id=USER)
    assert registry.endpoints == []


async def test_endpoint_never_signs_when_locked_publication_refuses(hub_key, monkeypatch):
    from unittest.mock import AsyncMock

    registry = _Registry(_row())
    service = pbs.PodBindingService(registry=registry, devices=_Devices({}), audit=_Audit())
    registry.row["backend_metadata"]["endpoint"] = {
        "version": 1,
        "url": POD_URL,
        "podKeyId": POD_KEY_ID,
    }
    registry.record_endpoint = AsyncMock(return_value=None)

    def forbidden_sign(*args, **kwargs):
        raise AssertionError("Refused endpoint must never be signed")

    monkeypatch.setattr(pbs, "_sign", forbidden_sign)
    with pytest.raises(pbs.PodBindingError) as refused:
        await service.endpoint(user_id=USER)
    assert refused.value.code == "POD_ENDPOINT_CHANGED"
    registry.record_endpoint.assert_awaited_once()


# -- the courier ----------------------------------------------------------------------


def _intent(**overrides) -> dict:
    intent = {
        "kind": pbs.TOMBSTONE_INTENT_KIND,
        "intentId": "pti_1",
        "hushhId": OWNER,
        "subjectId": "tdv_mac_1",
        "atVersion": 2,
        "issuedAtMs": int(time.time() * 1000),
        "signerSubjectId": "tdv_web_1",
    }
    intent.update(overrides)
    return intent


def _signed(key, intent: dict) -> str:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec

    return base64.b64encode(
        key.sign(psa.canonical_json(intent).encode(), ec.ECDSA(hashes.SHA256()))
    ).decode()


async def test_the_courier_verifies_the_app_signature_and_queues_once(hub_key):
    app_key, app_public = _p256_public_b64()
    mac_key, mac_public = _p256_public_b64()
    devices = _Devices(
        {
            "tdv_web_1": {"platform": "web", "device_public_key": app_public},
            "tdv_mac_1": {"platform": "macos", "device_public_key": mac_public},
        }
    )
    registry = _Registry(_row())
    service = pbs.PodBindingService(registry=registry, devices=devices, audit=_Audit())
    intent = _intent()

    queued = await service.courier_tombstone(
        user_id=USER, device_id="tdv_mac_1", intent=intent, signature=_signed(app_key, intent)
    )
    assert queued == {"queued": True, "intentId": "pti_1", "pending": 1}
    assert registry.pending[0]["intent"] == intent
    # Idempotent on the intent id.
    again = await service.courier_tombstone(
        user_id=USER, device_id="tdv_mac_1", intent=intent, signature=_signed(app_key, intent)
    )
    assert again["pending"] == 1 and len(registry.pending) == 1

    # A device-role signer, a bad signature, another pod, another subject: refused.
    for kwargs, code in (
        (
            {
                "intent": _intent(intentId="pti_2"),
                "signature": _signed(mac_key, _intent(intentId="pti_2")),
            },
            "TOMBSTONE_SIGNATURE_INVALID",
        ),
        (
            {
                "intent": _intent(intentId="pti_3", signerSubjectId="tdv_mac_1"),
                "signature": _signed(
                    mac_key, _intent(intentId="pti_3", signerSubjectId="tdv_mac_1")
                ),
            },
            "TOMBSTONE_SIGNER_NOT_TRUSTED",
        ),
        (
            {
                "intent": _intent(intentId="pti_4", hushhId="ha1_other"),
                "signature": _signed(app_key, _intent(intentId="pti_4", hushhId="ha1_other")),
            },
            "TOMBSTONE_INTENT_INVALID",
        ),
        (
            {
                "intent": _intent(intentId="pti_5", subjectId="tdv_other"),
                "signature": _signed(app_key, _intent(intentId="pti_5", subjectId="tdv_other")),
            },
            "TOMBSTONE_INTENT_INVALID",
        ),
        (
            {"intent": {**_intent(intentId="pti_6"), "extra": 1}, "signature": "x"},
            "TOMBSTONE_INTENT_INVALID",
        ),
    ):
        with pytest.raises(pbs.PodBindingError) as caught:
            await service.courier_tombstone(user_id=USER, device_id="tdv_mac_1", **kwargs)
        assert caught.value.code == code, code
    assert len(registry.pending) == 1


# -- the routes -------------------------------------------------------------------------


class _FakeService:
    calls: list[dict] = []

    def self_enroll(self, **kwargs):
        _FakeService.calls.append(kwargs)
        if kwargs["platform"] == "windows":
            raise TrustedDeviceError(
                "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM", "Self-enrolment is for the app."
            )
        return {"device_id": "tdv_new", "platform": kwargs["platform"], "status": "active"}


async def test_the_self_enroll_route_enrols_the_app_without_puppy_or_vault_authority(monkeypatch):

    from api.routes import account

    async def _run_in_threadpool(function, **kwargs):
        return function(**kwargs)

    async def _guard(_uid=None):
        return None

    async def _browser_uid(_authorization):
        return "uid-1"

    _FakeService.calls = []
    monkeypatch.setattr(account, "TrustedDeviceService", _FakeService)
    monkeypatch.setattr(account, "run_in_threadpool", _run_in_threadpool)
    monkeypatch.setattr(account, "_trusted_device_guard", _guard)
    monkeypatch.setattr(account, "_verify_browser_enrollment_identity", _browser_uid)

    result = await account.trusted_device_self_enroll(
        account.TrustedDeviceSelfEnrollRequest(
            devicePublicKey="A" * 100, deviceName="Safari on Mac", platform="web"
        ),
        firebase_uid="uid-1",
    )
    assert result["device_id"] == "tdv_new" and result["platform"] == "web"
    assert _FakeService.calls[0]["user_id"] == "uid-1"
    assert "puppy" not in json.dumps(result) and "vault" not in json.dumps(result)

    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        account.TrustedDeviceSelfEnrollRequest(
            devicePublicKey="A" * 100, deviceName="x", platform="windows"
        )


@pytest.mark.parametrize("deployment_target", [None, "gcp"])
async def test_legacy_puppy_grant_refuses_non_byoc_placement(monkeypatch, deployment_target):
    from fastapi import HTTPException

    from api.routes import account

    async def _guard(_uid=None):
        return None

    class _Registry:
        async def get(self, user_id):
            assert user_id == USER
            return {
                "deployment_target": deployment_target,
                "status": "provisioned",
                "backend_metadata": {
                    "url": POD_URL,
                    "serviceUid": "svc-1",
                    "puppyAccess": {
                        "device-1": {"enabled": True, "podKeyId": POD_KEY_ID, "serviceUid": "svc-1"}
                    },
                },
                "pod_key_id": POD_KEY_ID,
            }

    class _Devices:
        def is_active_device(self, *, user_id, device_id):
            assert (user_id, device_id) == (USER, "device-1")
            return True

    async def _run_in_threadpool(function, **kwargs):
        return function(**kwargs)

    monkeypatch.setattr(account, "_trusted_device_guard", _guard)
    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        _Registry,
    )
    monkeypatch.setattr(account, "TrustedDeviceService", _Devices)
    monkeypatch.setattr(account, "run_in_threadpool", _run_in_threadpool)

    with pytest.raises(HTTPException) as caught:
        await account.issue_puppy_inference_grant("device-1", firebase_uid=USER)

    assert caught.value.status_code == 409
    assert caught.value.detail["code"] == "PUPPY_REQUIRES_BYOC_POD"


async def test_legacy_puppy_grant_is_owner_bound_and_only_issued_for_active_byoc(
    monkeypatch,
):
    from api.routes import account

    async def _guard(_uid=None):
        return None

    class _Registry:
        async def get(self, user_id):
            assert user_id == USER
            return {
                "deployment_target": "user_gcp",
                "status": "provisioned",
                "backend_metadata": {
                    "url": POD_URL,
                    "ingress": "direct",
                    "serviceUid": "svc-1",
                    "directReadiness": {
                        "verified": True,
                        "url": POD_URL,
                        "podKeyId": POD_KEY_ID,
                        "serviceUid": "svc-1",
                    },
                    "puppyAccess": {
                        "device-1": {"enabled": True, "podKeyId": POD_KEY_ID, "serviceUid": "svc-1"}
                    },
                },
                "pod_key_id": POD_KEY_ID,
            }

    class _Devices:
        def is_active_device(self, *, user_id, device_id):
            assert (user_id, device_id) == (USER, "device-1")
            return True

    class _Token:
        token = "signed-grant"
        expires_at = 123456

    class _ConsentDB:
        async def insert_event(self, **event):
            assert event["user_id"] == USER
            assert event["scope"] == "cap.puppy.inference"

    async def _run_in_threadpool(function, **kwargs):
        return function(**kwargs)

    monkeypatch.setattr(account, "_trusted_device_guard", _guard)
    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        _Registry,
    )
    monkeypatch.setattr(account, "TrustedDeviceService", _Devices)
    monkeypatch.setattr(account, "run_in_threadpool", _run_in_threadpool)
    monkeypatch.setattr("hushh_mcp.consent.token.issue_token", lambda **_kwargs: _Token())
    monkeypatch.setattr("hushh_mcp.services.consent_db.ConsentDBService", _ConsentDB)

    result = await account.issue_puppy_inference_grant("device-1", firebase_uid=USER)

    assert result == {
        "device_id": "device-1",
        "scope": "cap.puppy.inference",
        "token": "signed-grant",
        "expires_at": 123456,
    }


async def test_the_binding_and_endpoint_routes_delegate_to_the_service(monkeypatch):
    from fastapi import HTTPException

    from api.routes import account
    from api.routes.one import personal_agent

    async def _guard(_uid=None):
        return None

    monkeypatch.setattr(account, "_trusted_device_guard", _guard)

    class _Service:
        def __init__(self, **_kw: Any) -> None:
            pass

        async def issue(self, *, user_id, device_id, puppy_inference):
            return {
                "binding": {"subject_id": device_id},
                "signature": "ed25519.k.s",
                "version": 1,
                "puppy": puppy_inference,
            }

        async def latest(self, *, user_id, device_id):
            return None if device_id == "tdv_none" else {"version": 2}

        async def courier_tombstone(self, *, user_id, device_id, intent, signature):
            assert user_id == "uid-1" and device_id == "tdv_mac_1"
            assert intent == {"synthetic": True} and signature == "synthetic-signature"
            return {"queued": True}

        async def endpoint(self, *, user_id):
            if user_id == "uid-nokey":
                raise pbs.PodBindingError("POD_IDENTITY_NOT_DURABLE", "no key", status=409)
            return {"url": POD_URL, "endpointVersion": 1}

    monkeypatch.setattr(pbs, "PodBindingService", _Service)

    issued = await account.issue_pod_binding(
        "tdv_mac_1", account.PodBindingIssueRequest(puppyInference=True), firebase_uid="uid-1"
    )
    assert issued["puppy"] is True and issued["binding"]["subject_id"] == "tdv_mac_1"
    assert await account.courier_pod_tombstone(
        "tdv_mac_1",
        account.PodTombstoneRequest(intent={"synthetic": True}, signature="synthetic-signature"),
        firebase_uid="uid-1",
    ) == {"queued": True}
    assert (await account.read_pod_binding("tdv_mac_1", firebase_uid="uid-1"))["version"] == 2
    with pytest.raises(HTTPException) as caught:
        await account.read_pod_binding("tdv_none", firebase_uid="uid-1")
    assert caught.value.status_code == 404

    assert (await personal_agent.personal_agent_endpoint_route(user_id="uid-1"))["url"] == POD_URL
    with pytest.raises(HTTPException) as caught:
        await personal_agent.personal_agent_endpoint_route(user_id="uid-nokey")
    assert caught.value.status_code == 409
    assert caught.value.detail["code"] == "POD_IDENTITY_NOT_DURABLE"


def test_the_stale_allowlist_line_is_gone_from_the_env_reference():
    from pathlib import Path

    text = Path(__file__).resolve().parents[1].joinpath("docs/reference/env-vars.md").read_text()
    assert "HUSHH_TRUSTED_DEVICE_UAT_ALLOWLIST" not in text


@pytest.mark.parametrize("rollout", [None, "0", "1", "true", "uat", "production", "prod"])
def test_puppy_rollout_cannot_cross_environments(monkeypatch, rollout):
    from hushh_mcp.services.puppy_placement import puppy_sandbox_relay_enabled

    if rollout is None:
        monkeypatch.delenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", raising=False)
    else:
        monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", rollout)
    assert puppy_sandbox_relay_enabled("dev") is (rollout in {None, "1", "true"})
    assert puppy_sandbox_relay_enabled("uat") is (rollout == "uat")
    assert puppy_sandbox_relay_enabled("production") is (rollout == "production")
    assert not puppy_sandbox_relay_enabled("prod")
    assert not puppy_sandbox_relay_enabled("")


@pytest.mark.asyncio
@pytest.mark.parametrize("lane", ["dev", "uat", "production"])
async def test_sandbox_puppy_requires_matching_placement_approval_and_runtime(
    monkeypatch, hub_key, lane
):
    import hashlib
    from dataclasses import replace

    from hushh_mcp.services.pod_binding_contract import (
        PodBindingV1,
        PodSessionRefused,
        verify_binding_capabilities,
    )
    from hushh_mcp.services.puppy_placement import puppy_sandbox_ready, puppy_sandbox_relay_enabled

    rollout = "1" if lane == "dev" else lane
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", "https://edge.example")
    monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", rollout)
    url = f"https://edge.example/u/{OWNER}"
    row = _row(deployment_target="ace", backend="ace", a2a_route=url)
    meta = row["backend_metadata"]
    meta.update(
        url=url,
        tenancy="hussh-hosted",
        pool="agent_sandbox_warm_pool",
        service="sandbox-edge-gateway",
        hostedAceAdmission={
            "version": 1,
            "ownerId": USER,
            "hushhId": OWNER,
            "url": url,
            "ownerHash": "sha256:" + hashlib.sha256(USER.encode()).hexdigest(),
            "environment": lane,
        },
    )
    meta["directReadiness"]["url"] = url
    _, public = _p256_public_b64()
    device = "tdv_mac_1"
    service = pbs.PodBindingService(
        registry=_Registry(row),
        audit=_Audit(),
        devices=_Devices({device: {"platform": "macos", "device_public_key": public}}),
    )
    for other in {"", "dev", "uat", "production"} - {lane}:
        assert not puppy_sandbox_relay_enabled(other)
    assert puppy_sandbox_ready(row)
    for change in (
        {"user_id": "other"},
        {"hushh_id": "other"},
        {"backend": "azure"},
        {"user_cloud_project": "project"},
        {"status": "pending"},
    ):
        assert not puppy_sandbox_ready({**row, **change})
    for change in ({"erasure": {}}, {"directReadiness": {}}, {"serviceUid": "changed"}):
        assert not puppy_sandbox_ready({**row, "backend_metadata": {**meta, **change}})
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", "https://foreign.example")
    assert not puppy_sandbox_ready(row)
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", "https://edge.example")
    with pytest.raises(pbs.PodBindingError) as missing:
        await service.issue(user_id=USER, device_id=device, puppy_inference=True)
    assert missing.value.code == "PUPPY_OWNER_APPROVAL_REQUIRED"
    await service.set_puppy_access(user_id=USER, device_id=device, enabled=True)
    issued = await service.issue(user_id=USER, device_id=device, puppy_inference=True)
    binding = PodBindingV1.from_mapping(issued["binding"])
    assert binding.url == url and binding.deployment_target == "ace"
    assert binding.environment == lane
    with pytest.raises(PodSessionRefused):
        verify_binding_capabilities(binding, now_ms=binding.issued_at_ms)
    for key, value in {
        "HUSSH_POD_MODE": "1",
        "HUSSH_SANDBOX_PROFILE": "virgin_pool_v1",
        "HUSSH_LEASE_ID": "lease",
        "HUSSH_ID": OWNER,
        "POD_URL": url,
    }.items():
        monkeypatch.setenv(key, value)
    verify_binding_capabilities(binding, now_ms=binding.issued_at_ms)
    for change in (
        {"url": url + "/other"},
        {"hushh_id": "other"},
        {"environment": "dev" if lane == "uat" else "uat"},
        {"deployment_target": "user_gcp"},
        {"scopes": ("puppy.inference", "pod.act")},
    ):
        with pytest.raises(PodSessionRefused):
            verify_binding_capabilities(replace(binding, **change), now_ms=binding.issued_at_ms)
    monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "0")
    choice = await service.get_puppy_access(user_id=USER, device_id=device)
    assert choice == {"deviceId": device, "enabled": False, "withdrawalAvailable": True}
    with pytest.raises(PodSessionRefused):
        verify_binding_capabilities(binding, now_ms=binding.issued_at_ms)
    assert await service.latest(user_id=USER, device_id=device) is None
    await service.set_puppy_access(user_id=USER, device_id=device, enabled=False)
    monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", rollout)
    assert not service.puppy_access_approved(row, device)
