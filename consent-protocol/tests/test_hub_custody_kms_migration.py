# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Moving the managed-sandbox custody key into Cloud KMS without stranding any owner.

Proves, with a fake Cloud KMS and without any cloud call:
1. An envelope wrapped under ``hub_aead`` still unwraps after the backend flips to
   ``gcp_kms`` (unwrap follows the stored envelope, never the env), end to end.
2. New wraps use ``gcp_kms`` with the hub's own credential, never the emulator
   placeholder token, and a missing or malformed key resource fails closed.
3. The ``app_signing_key`` fallback can never wrap; it only opens legacy envelopes.
4. The re-wrap job is dry-run by default, idempotent, CAS-safe, keeps a backup, and
   reports counts only.
"""

from __future__ import annotations

import asyncio
import base64
import json
from types import SimpleNamespace
from typing import Any, Iterator

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient

from hushh_mcp.services import pod_capability_broker as broker
from hushh_mcp.services import pod_self_registration
from hushh_mcp.services.byoc_key_custody import WRAPPED_LOG_KEY_OBJECT
from hushh_mcp.services.compute_backend import CUSTODY_HUB_BROKER
from hushh_mcp.services.hub_custody_rewrap import (
    LEGACY_BACKUP_SUFFIX,
    HubCustodyRewrapRefused,
    rewrap_hub_custody_envelopes,
)
from hushh_mcp.services.pod_capability_broker import (
    BROKER_SEAL_SECRET_ENV,
    HUB_GCP_KMS_KEY_ENV,
    HUB_KMS_BACKEND_ENV,
    PodCapabilityBrokerUnavailable,
    _unwrap_with_hub_kek,
    _wrap_with_hub_kek,
    probe_hub_gcp_kms_key,
    validate_hub_custody_kms_config,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore
from hushh_mcp.services.pod_custody_port import CUSTODY_MODE_ENV, resolve_key_custody_port
from hushh_mcp.services.pod_emulator_endpoints import FLOCI_GCP_ENDPOINT_URL_ENV
from hushh_mcp.services.pod_hub_client import PodHubClient
from hushh_mcp.services.pod_object_version import ABSENT
from tests.floci_wire_harness import floci_gcp_wire_environment
from tests.test_pod_capability_broker import (
    _build_hub_broker_test_app,
    _configure_durable_pod_identity,
    _FakeIdentityStore,
    _FakeRegistry,
    _FakeStandbyStore,
    _TestClientRequestsAdapter,
)

KMS_KEY = "projects/hushh-pda-test/locations/us-central1/keyRings/hussh-hub-custody/cryptoKeys/pod-dek-wrap"
SEAL = "hub_custody_seal_key_material_for_tests_32b"
LEGACY = "legacy_app_signing_key_material_for_tests_32"
DEK = bytes(range(32))
FAKE_TOKEN = "fake-kms-bearer"  # noqa: S105 - an in-process fake KMS accepts anything


@pytest.fixture(autouse=True)
def _isolated_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    pod_self_registration._STATE = None
    pod_self_registration._SIGNING = None
    for name in (
        FLOCI_GCP_ENDPOINT_URL_ENV,
        "FLOCI_GCP_KMS_ENDPOINT_URL",
        "HUSSH_HUB_REGIONAL_KEK",
        HUB_GCP_KMS_KEY_ENV,
        HUB_KMS_BACKEND_ENV,
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, SEAL)
    _set_app_signing_key(monkeypatch, None)
    yield
    pod_self_registration._STATE = None
    pod_self_registration._SIGNING = None


def _set_app_signing_key(monkeypatch: pytest.MonkeyPatch, value: str | None) -> None:
    monkeypatch.setattr(
        broker,
        "get_core_security_settings",
        lambda: SimpleNamespace(app_signing_key=value or ""),
    )


class _FakeKms:
    """In-memory Cloud KMS: AES-GCM per CryptoKey, AAD-bound, records every call."""

    def __init__(self, *, known_keys: tuple[str, ...] = (KMS_KEY,)) -> None:
        self._keys = {name: AESGCM.generate_key(bit_length=256) for name in known_keys}
        self.calls: list[tuple[str, str]] = []
        self.tokens: list[str] = []

    def post(self, url: str, *, headers: dict[str, str], json: dict[str, str], **_: Any) -> Any:
        resource, verb = url.split("/v1/", 1)[1].rsplit(":", 1)
        self.calls.append((resource, verb))
        self.tokens.append(headers["Authorization"].removeprefix("Bearer "))
        key = self._keys.get(resource)
        if key is None:
            return SimpleNamespace(status_code=404, json=lambda: {})
        aad = base64.b64decode(json.get("additionalAuthenticatedData", ""))
        if verb == "encrypt":
            nonce = b"\x00" * 12
            ct = nonce + AESGCM(key).encrypt(nonce, base64.b64decode(json["plaintext"]), aad)
            body = {"ciphertext": base64.b64encode(ct).decode()}
        else:
            raw = base64.b64decode(json["ciphertext"])
            try:
                pt = AESGCM(key).decrypt(raw[:12], raw[12:], aad)
            except Exception:  # noqa: BLE001
                return SimpleNamespace(status_code=400, json=lambda: {})
            body = {"plaintext": base64.b64encode(pt).decode()}
        return SimpleNamespace(status_code=200, json=lambda: body)


def _backend_of(raw: bytes) -> str:
    return str(json.loads(raw.decode("utf-8"))["backend"])


# 1. Dual read: a hub_aead envelope survives the backend switch ----------------------


def test_hub_aead_envelope_unwraps_after_backend_switches_to_gcp_kms(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wrapped = _wrap_with_hub_kek(
        DEK, owner_id="owner-1", hushh_id="pod-1", cloud_provider="ace", kms_backend="hub_aead"
    )
    fake = _FakeKms()
    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp_kms")
    monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
    opened = _unwrap_with_hub_kek(
        wrapped, owner_id="owner-1", hushh_id="pod-1", http_session=fake, gcp_token=FAKE_TOKEN
    )
    assert opened == DEK
    assert fake.calls == []  # a hub_aead envelope never needs KMS


def test_pod_keeps_its_key_across_the_switch_and_new_pods_wrap_under_gcp_kms(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    hub_url = "https://hub-kms-switch.test"
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("POD_HUB_IDENTITY_AUTH_ENABLED", "1")
    monkeypatch.setenv("POD_HUB_EXPECTED_AUDIENCE", hub_url)
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", hub_url)
    monkeypatch.setenv(CUSTODY_MODE_ENV, CUSTODY_HUB_BROKER)
    for other in (
        "HUSSH_POD_KMS_KEY",
        "HUSSH_POD_KEY_VAULT_KEY",
        "HUSSH_POD_AWS_KMS_KEY_ARN",
        "HUSSH_POD_ACE_SEAL_SCALAR",
    ):
        monkeypatch.delenv(other, raising=False)
    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "hub_aead")

    row_old = _configure_durable_pod_identity(
        monkeypatch, hushh_id="pod-existing", owner_id="owner-existing", seed_byte=0x41
    )
    row_new = _configure_durable_pod_identity(
        monkeypatch, hushh_id="pod-new", owner_id="owner-new", seed_byte=0x42
    )
    registry = _FakeRegistry([row_old, row_new])
    app = _build_hub_broker_test_app(
        registry=registry,
        id_store=_FakeIdentityStore(),
        standbys=_FakeStandbyStore(),
        tombstoned_owners=set(),
    )
    with floci_gcp_wire_environment() as gcp_env, TestClient(app) as hub_http:
        client = PodHubClient(base_url=hub_url, session=_TestClientRequestsAdapter(hub_http))
        _configure_durable_pod_identity(
            monkeypatch, hushh_id="pod-existing", owner_id="owner-existing", seed_byte=0x41
        )
        existing_store = LocalObjectStore(str(tmp_path / "existing"))
        dek_before = resolve_key_custody_port(
            store=existing_store, hub_client=client
        ).resolve_log_key()
        stored, _ = existing_store.get_with_generation_blocking(WRAPPED_LOG_KEY_OBJECT)
        assert stored is not None and _backend_of(stored) == "hub_aead"

        # Flip the hub to Cloud KMS for new wraps.
        monkeypatch.setenv(FLOCI_GCP_ENDPOINT_URL_ENV, gcp_env.endpoint_url)
        monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
        monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp_kms")

        dek_after = resolve_key_custody_port(
            store=existing_store, hub_client=client
        ).resolve_log_key()
        assert dek_after == dek_before

        _configure_durable_pod_identity(
            monkeypatch, hushh_id="pod-new", owner_id="owner-new", seed_byte=0x42
        )
        new_store = LocalObjectStore(str(tmp_path / "new"))
        resolve_key_custody_port(store=new_store, hub_client=client).resolve_log_key()
        new_stored, _ = new_store.get_with_generation_blocking(WRAPPED_LOG_KEY_OBJECT)
        assert new_stored is not None and _backend_of(new_stored) == "gcp_kms"


# 2. New wraps: gcp_kms with the hub's own credential; missing key fails closed --------


def test_new_wraps_use_gcp_kms_with_the_hub_runtime_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
    fake = _FakeKms()

    class _Creds:
        token = "hub-runtime-sa-token"  # noqa: S105

        def refresh(self, _request: Any) -> None:
            return None

    import google.auth

    monkeypatch.setattr(google.auth, "default", lambda scopes=None: (_Creds(), "p"))
    wrapped = _wrap_with_hub_kek(
        DEK,
        owner_id="owner-1",
        hushh_id="pod-1",
        cloud_provider="ace",
        kms_backend="gcp_kms",
        http_session=fake,
    )
    assert _backend_of(wrapped) == "gcp_kms"
    assert set(fake.tokens) == {"hub-runtime-sa-token"}
    assert "floci-gcp-emulator-token" not in fake.tokens
    assert (KMS_KEY, "encrypt") in fake.calls


@pytest.mark.parametrize(
    "key_value",
    [None, "", "projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1"],
)
def test_gcp_kms_backend_without_a_key_resource_fails_closed(
    monkeypatch: pytest.MonkeyPatch, key_value: str | None
) -> None:
    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp_kms")
    if key_value is not None:
        monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, key_value)
    with pytest.raises(RuntimeError, match="hub custody KMS misconfigured"):
        validate_hub_custody_kms_config()
    with pytest.raises(PodCapabilityBrokerUnavailable):
        _wrap_with_hub_kek(
            DEK,
            owner_id="owner-1",
            hushh_id="pod-1",
            cloud_provider="ace",
            kms_backend="gcp_kms",
            http_session=_FakeKms(),
            gcp_token=FAKE_TOKEN,
        )


def test_unknown_backend_fails_closed_and_default_stays_hub_aead(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert validate_hub_custody_kms_config() == "hub_aead"
    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp-kms")
    with pytest.raises(RuntimeError, match="unsupported"):
        validate_hub_custody_kms_config()


def test_startup_probe_fails_closed_when_the_key_does_not_exist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
    with pytest.raises(RuntimeError, match="missing"):
        probe_hub_gcp_kms_key(http_session=_FakeKms(known_keys=()), gcp_token=FAKE_TOKEN)
    probe_hub_gcp_kms_key(http_session=_FakeKms(), gcp_token=FAKE_TOKEN)


# 3. The app_signing_key fallback never wraps, only opens legacy envelopes ------------


def test_fallback_secret_is_never_used_to_wrap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(BROKER_SEAL_SECRET_ENV, raising=False)
    _set_app_signing_key(monkeypatch, LEGACY)
    with pytest.raises(PodCapabilityBrokerUnavailable):
        _wrap_with_hub_kek(
            DEK, owner_id="o", hushh_id="p", cloud_provider="ace", kms_backend="hub_aead"
        )
    with pytest.raises(PodCapabilityBrokerUnavailable):
        broker.derive_hub_broker_keypair()


@pytest.mark.parametrize("seal_present", [True, False])
def test_legacy_fallback_envelope_still_unwraps_for_one_release(
    monkeypatch: pytest.MonkeyPatch, seal_present: bool
) -> None:
    legacy_wrapped = _wrap_with_hub_kek(
        DEK,
        owner_id="o",
        hushh_id="p",
        cloud_provider="ace",
        kms_backend="hub_aead",
        secret=LEGACY.encode(),
    )
    _set_app_signing_key(monkeypatch, LEGACY)
    if not seal_present:
        monkeypatch.delenv(BROKER_SEAL_SECRET_ENV, raising=False)
    assert _unwrap_with_hub_kek(legacy_wrapped, owner_id="o", hushh_id="p") == DEK
    # A wrong owner still fails: the legacy key widens nothing past the AAD.
    with pytest.raises(broker.PodCapabilityBrokerForbidden):
        _unwrap_with_hub_kek(legacy_wrapped, owner_id="intruder", hushh_id="p")


# 4. The re-wrap job ---------------------------------------------------------------


class _RewrapRegistry:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = sorted(rows, key=lambda r: r["hushh_id"])

    async def fetch_custody_rewrap_candidates(
        self, *, after_hushh_id: str = "", limit: int = 100
    ) -> list[dict[str, Any]]:
        return [r for r in self.rows if r["hushh_id"] > after_hushh_id][:limit]


def _seed(store: LocalObjectStore, hushh_id: str, owner_id: str) -> str:
    key = f"pods/{hushh_id}/{WRAPPED_LOG_KEY_OBJECT}"
    envelope = _wrap_with_hub_kek(
        DEK, owner_id=owner_id, hushh_id=hushh_id, cloud_provider="ace", kms_backend="hub_aead"
    )
    assert store.put_if_generation_blocking(key, envelope, ABSENT) is not None
    return key


def test_rewrap_job_dry_run_then_execute_is_idempotent_and_keeps_every_key(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    store = LocalObjectStore(str(tmp_path / "gateway"))
    rows = [
        {"user_id": f"owner-{i}", "hushh_id": f"pod-{i}", "backend_metadata": {}} for i in range(3)
    ]
    rows.append(
        {"user_id": "owner-gone", "hushh_id": "pod-gone", "backend_metadata": {"erasure": {}}}
    )
    rows.append({"user_id": "owner-empty", "hushh_id": "pod-empty", "backend_metadata": {}})
    keys = [_seed(store, f"pod-{i}", f"owner-{i}") for i in range(3)]
    registry = _RewrapRegistry(rows)
    fake = _FakeKms()

    dry = asyncio.run(rewrap_hub_custody_envelopes(registry=registry, store=store, page_size=2))
    assert (dry.dry_run, dry.would_rewrap, dry.rewrapped, dry.complete) == (True, 3, 0, True)
    assert (dry.skipped_erasure, dry.no_envelope, dry.failed) == (1, 1, 0)
    assert fake.calls == []
    assert all(
        _backend_of(store.get_with_generation_blocking(k)[0] or b"") == "hub_aead" for k in keys
    )

    with pytest.raises(HubCustodyRewrapRefused):
        asyncio.run(rewrap_hub_custody_envelopes(registry=registry, store=store, dry_run=False))

    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp_kms")
    monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
    caplog.set_level("INFO")
    run = asyncio.run(
        rewrap_hub_custody_envelopes(
            registry=registry, store=store, dry_run=False, http_session=fake, gcp_token=FAKE_TOKEN
        )
    )
    assert (run.rewrapped, run.failed, run.unreadable, run.complete) == (3, 0, 0, True)
    for i, key in enumerate(keys):
        current = store.get_with_generation_blocking(key)[0] or b""
        backup = store.get_with_generation_blocking(key + LEGACY_BACKUP_SUFFIX)[0] or b""
        assert _backend_of(current) == "gcp_kms" and _backend_of(backup) == "hub_aead"
        opened = _unwrap_with_hub_kek(
            current,
            owner_id=f"owner-{i}",
            hushh_id=f"pod-{i}",
            http_session=fake,
            gcp_token=FAKE_TOKEN,
        )
        assert opened == DEK
    output = json.dumps(run.as_dict()) + caplog.text
    assert "pod-" not in output and "owner-" not in output and "next_cursor" not in output

    again = asyncio.run(
        rewrap_hub_custody_envelopes(
            registry=registry, store=store, dry_run=False, http_session=fake, gcp_token=FAKE_TOKEN
        )
    )
    assert (again.already_target, again.rewrapped, again.failed) == (3, 0, 0)


def test_rewrap_job_loses_the_race_instead_of_overwriting(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    store = LocalObjectStore(str(tmp_path / "race"))
    key = _seed(store, "pod-r", "owner-r")
    monkeypatch.setenv(HUB_KMS_BACKEND_ENV, "gcp_kms")
    monkeypatch.setenv(HUB_GCP_KMS_KEY_ENV, KMS_KEY)
    original = store.put_if_generation

    async def _racing_put(k: str, data: bytes, expected: Any) -> Any:
        if k == key:
            current, generation = store.get_with_generation_blocking(k)
            store.put_if_generation_blocking(k, current or b"", generation)  # a concurrent write
        return await original(k, data, expected)

    monkeypatch.setattr(store, "put_if_generation", _racing_put)
    run = asyncio.run(
        rewrap_hub_custody_envelopes(
            registry=_RewrapRegistry(
                [{"user_id": "owner-r", "hushh_id": "pod-r", "backend_metadata": {}}]
            ),
            store=store,
            dry_run=False,
            http_session=_FakeKms(),
            gcp_token=FAKE_TOKEN,
        )
    )
    assert (run.lost_race, run.rewrapped) == (1, 0)
    assert _backend_of(store.get_with_generation_blocking(key)[0] or b"") == "hub_aead"
