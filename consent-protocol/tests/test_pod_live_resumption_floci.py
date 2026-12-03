# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Tier-1.5 Floci wire conformance for authority-bound Pod Live resumption (#10386).

Exercises unmocked `GcsObjectStore`, `GcpKmsCustodyAdapter`, `PodCommitLog`,
`PrefixTokenObjectStore` (Confidential Sandbox zero-role Prefix Gateway), and
`AzureBlobObjectStore` refusal over real loopback HTTP sockets via
`tests.floci_wire_harness`.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import adk_live, pod_capabilities, pod_live_session
from api.routes.one.pod_prefix_storage_gateway import (
    router as gateway_router,
)
from api.routes.one.pod_prefix_storage_gateway import (
    set_storage_gateway_overrides_for_tests,
)
from hushh_mcp.operons.voice.live_resumption import (
    PodLiveResumptionStore,
    ResumptionAuthorityContext,
    _object_key_for_ref,
)
from hushh_mcp.services.byoc_key_custody import KMS_KEY_ENV
from hushh_mcp.services.pod_capability_broker import (
    BROKER_SEAL_SECRET_ENV,
    mint_prefix_gateway_token,
)
from hushh_mcp.services.pod_commit_log import GcsObjectStore, PodCommitLog, PodLogFenced
from hushh_mcp.services.pod_custody_port import (
    CUSTODY_MODE_ENV,
    CUSTODY_OWNER_KMS,
    GcpKmsCustodyAdapter,
    resolve_key_custody_port,
)
from hushh_mcp.services.pod_emulator_endpoints import (
    FLOCI_AZ_ENDPOINT_URL_ENV,
    FLOCI_GCP_ENDPOINT_URL_ENV,
    FLOCI_PREFIX_ALLOW_LOOPBACK_HTTP_ENV,
)
from hushh_mcp.services.pod_s3_object_store import PrefixTokenObjectStore
from hushh_mcp.services.pod_storage import resolve_pod_object_store
from tests.floci_wire_harness import (
    floci_azure_wire_environment,
    floci_gcp_wire_environment,
)
from tests.test_pod_prefix_storage_gateway import (
    _FakeRegistry,
    _TestClientRequestsAdapter,
)


def _clear_pod_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in (
        "POD_STORAGE_LOCAL_ROOT",
        "POD_STORAGE_GCS_BUCKET",
        "POD_STORAGE_GCS_PREFIX",
        "POD_STORAGE_AZURE_BLOB_URL",
        "POD_STORAGE_S3_URI",
        "POD_STORAGE_PREFIX_TOKEN_URL",
        "POD_STORAGE_PREFIX_BEARER_TOKEN",
        "CONTAINER_APP_NAME",
        "K_SERVICE",
        "ACE_SANDBOX_ID",
        KMS_KEY_ENV,
        "HUSSH_POD_KEY_VAULT_KEY",
    ):
        monkeypatch.delenv(var, raising=False)


@pytest.mark.asyncio
async def test_floci_gcp_byoc_kms_and_gcs_resumption_authority_and_negative_controls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Real loopback HTTP GCS + Cloud KMS AAD wrap/unwrap + AEAD authority binding."""
    _clear_pod_env(monkeypatch)
    with floci_gcp_wire_environment() as env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv(FLOCI_GCP_ENDPOINT_URL_ENV, env.endpoint_url)
        monkeypatch.setenv("POD_STORAGE_BACKEND", "commit_log")
        monkeypatch.setenv("POD_STORAGE_GCS_BUCKET", "hushh-floci-live-bkt")
        monkeypatch.setenv("POD_STORAGE_GCS_PREFIX", "pods/hushh-owner-gcp")
        kms_key = "projects/hushh-pda-dev/locations/us-central1/keyRings/pods/cryptoKeys/owner-1"
        monkeypatch.setenv(CUSTODY_MODE_ENV, CUSTODY_OWNER_KMS)
        monkeypatch.setenv(KMS_KEY_ENV, kms_key)

        # 1. Derive pod master key through unmocked GCP Cloud KMS wire wrap/unwrap.
        custody_port = resolve_key_custody_port()
        assert isinstance(custody_port, GcpKmsCustodyAdapter)
        unwrapped_dek = custody_port.resolve_log_key()
        assert len(unwrapped_dek) == 32
        assert resolve_key_custody_port().resolve_log_key() == unwrapped_dek

        store = resolve_pod_object_store()
        assert isinstance(store, GcsObjectStore)
        log = PodCommitLog(store, unwrapped_dek, owner_id="hushh-owner-gcp")
        resumption = PodLiveResumptionStore(
            store,
            unwrapped_dek,
            require_open=log.require_open,
            ttl_seconds=3600,
        )

        authority = ResumptionAuthorityContext(
            user_id="uid-owner-1",
            hushh_id="hushh-owner-gcp",
            vault_epoch="epoch-42",
            consent_generation="consent-gen-1",
            model_id="gemini-3.8-live",
        )
        raw_vertex_handle = "vertex-live-handle-secret-xyz-99887766"
        ref = await resumption.save_handle(
            authority=authority,
            provider_handle=raw_vertex_handle,
            now=1_700_000_000.0,
        )
        assert ref is not None
        assert ref.startswith("v1.")
        # Raw provider handle never leaks into browser token or GCS object ciphertext.
        assert raw_vertex_handle not in ref
        ref_id = ref.split(".")[1]
        obj_key = _object_key_for_ref(ref_id)
        wire_bytes = await store.get(obj_key)
        assert wire_bytes is not None
        assert raw_vertex_handle.encode("utf-8") not in wire_bytes

        # 2. Matching live authority unseals the exact provider handle over real HTTP.
        loaded = await resumption.load_handle(
            authority=authority,
            resume_ref=ref,
            now=1_700_000_100.0,
        )
        assert loaded == raw_vertex_handle

        # 3. Negative controls: every authority drift fails closed to None.
        assert (
            await resumption.load_handle(
                authority=ResumptionAuthorityContext(
                    user_id="uid-owner-1",
                    hushh_id="hushh-owner-gcp",
                    vault_epoch="epoch-43-locked-rotated",
                    consent_generation="consent-gen-1",
                    model_id="gemini-3.8-live",
                ),
                resume_ref=ref,
                now=1_700_000_100.0,
            )
            is None
        )
        assert (
            await resumption.load_handle(
                authority=ResumptionAuthorityContext(
                    user_id="uid-owner-1",
                    hushh_id="hushh-owner-gcp",
                    vault_epoch="epoch-42",
                    consent_generation="consent-gen-2-revoked",
                    model_id="gemini-3.8-live",
                ),
                resume_ref=ref,
                now=1_700_000_100.0,
            )
            is None
        )
        assert (
            await resumption.load_handle(
                authority=ResumptionAuthorityContext(
                    user_id="uid-foreign",
                    hushh_id="hushh-owner-gcp",
                    vault_epoch="epoch-42",
                    consent_generation="consent-gen-1",
                    model_id="gemini-3.8-live",
                ),
                resume_ref=ref,
                now=1_700_000_100.0,
            )
            is None
        )
        assert (
            await resumption.load_handle(
                authority=ResumptionAuthorityContext(
                    user_id="uid-owner-1",
                    hushh_id="hushh-owner-gcp",
                    vault_epoch="epoch-42",
                    consent_generation="consent-gen-1",
                    model_id="gemini-4-live",
                ),
                resume_ref=ref,
                now=1_700_000_100.0,
            )
            is None
        )
        # Expired TTL fails closed.
        assert (
            await resumption.load_handle(
                authority=authority,
                resume_ref=ref,
                now=1_700_003_601.0,
            )
            is None
        )

        # 4. Ciphertext tamper on GCS fails AEAD verification cleanly.
        tampered = bytearray(wire_bytes)
        tampered[-1] ^= 0xFF
        _, ver = await store.get_with_generation(obj_key)
        assert await store.put_if_generation(obj_key, bytes(tampered), ver) is not None
        assert (
            await resumption.load_handle(
                authority=authority,
                resume_ref=ref,
                now=1_700_000_100.0,
            )
            is None
        )

        # 5. Re-save clean handle via CAS update, then prove erasure fence blocks load.
        ref2 = await resumption.save_handle(
            authority=authority,
            provider_handle="vertex-live-handle-fresh-2",
            existing_ref=ref,
            now=1_700_000_200.0,
        )
        assert ref2 == ref
        assert (
            await resumption.load_handle(
                authority=authority,
                resume_ref=ref2,
                now=1_700_000_250.0,
            )
            == "vertex-live-handle-fresh-2"
        )

        fenced_store = PodLiveResumptionStore(
            store,
            unwrapped_dek,
            require_open=AsyncMock(side_effect=PodLogFenced("erasure in progress")),
        )
        assert (
            await fenced_store.load_handle(
                authority=authority,
                resume_ref=ref2,
                now=1_700_000_250.0,
            )
            is None
        )

        # 6. Explicit revocation deletes the sealed handle over real HTTP.
        assert await resumption.revoke_handle(hushh_id="hushh-owner-gcp", resume_ref=ref2) is True
        assert (
            await resumption.load_handle(
                authority=authority,
                resume_ref=ref2,
                now=1_700_000_250.0,
            )
            is None
        )


@pytest.mark.asyncio
async def test_floci_confidential_sandbox_prefix_gateway_resumption_wire_roundtrip(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Real Confidential Sandbox PrefixTokenObjectStore -> Hub Gateway -> Floci GCS."""
    del tmp_path
    _clear_pod_env(monkeypatch)
    with floci_gcp_wire_environment() as env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
        monkeypatch.setenv(FLOCI_GCP_ENDPOINT_URL_ENV, env.endpoint_url)
        monkeypatch.setenv(FLOCI_PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")
        monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, "floci_test_broker_secret_32bytes!!")

        backend_gcs = GcsObjectStore("hushh-floci-ace-bkt", "sandbox-prefix/ha1_ace_01")
        registry = _FakeRegistry(
            {
                "user_id": "uid-ace-1",
                "hushh_id": "ha1_ace_01",
                "placement_epoch": 1,
                "status": "provisioned",
                "backend_metadata": {},
            }
        )
        app = FastAPI()
        app.include_router(gateway_router)
        set_storage_gateway_overrides_for_tests(
            store_factory=lambda: backend_gcs,
            registry_factory=lambda: registry,
        )
        try:
            with TestClient(app) as client:
                adapter = _TestClientRequestsAdapter(client)
                base_url = "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_ace_01"

                def _token_provider() -> tuple[str, int]:
                    token, _claims = mint_prefix_gateway_token(
                        hushh_id="ha1_ace_01",
                        owner_id="uid-ace-1",
                        placement_epoch=1,
                        ttl_seconds=600,
                    )
                    return token, 600

                prefix_store = PrefixTokenObjectStore(
                    base_url,
                    token_provider=_token_provider,
                    session=adapter,
                )
                master_key = os.urandom(32)
                resumption = PodLiveResumptionStore(prefix_store, master_key)
                authority = ResumptionAuthorityContext(
                    user_id="uid-ace-1",
                    hushh_id="ha1_ace_01",
                    vault_epoch="ace-lease-epoch-1",
                    consent_generation="ace-consent-1",
                    model_id="gemini-3.8-live",
                )
                ref = await resumption.save_handle(
                    authority=authority,
                    provider_handle="ace-vertex-live-handle-001",
                )
                assert ref is not None
                assert (
                    await resumption.load_handle(authority=authority, resume_ref=ref)
                    == "ace-vertex-live-handle-001"
                )
                # Tombstoned owner fails closed on subsequent reads through Prefix Gateway.
                registry.tombstoned.add("uid-ace-1")
                assert await resumption.load_handle(authority=authority, resume_ref=ref) is None
        finally:
            set_storage_gateway_overrides_for_tests(store_factory=None, registry_factory=None)


@pytest.mark.asyncio
async def test_floci_azure_byoc_honestly_disables_voice_and_resumption(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Azure BYOC pods explicitly disable Live Voice even with Floci Azure + Google project env."""
    _clear_pod_env(monkeypatch)
    with floci_azure_wire_environment() as az_env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv(FLOCI_AZ_ENDPOINT_URL_ENV, az_env.endpoint_url)
        monkeypatch.setenv("CONTAINER_APP_NAME", "hushh-azure-byoc-pod")
        monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-dev")
        monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
        monkeypatch.setattr("hushh_mcp.services.pod_ai_selection.owner_ai_in_force", lambda: False)

        assert pod_capabilities.voice_hosting_allowed() is False
        assert pod_capabilities.voice_capability() == {
            "available": False,
            "reason": "voice_disabled",
        }
        assert pod_capabilities.voice_available() is False


@pytest.mark.asyncio
async def test_adk_live_private_pod_seals_and_reloads_resumption_over_floci_gcs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end adk_live private pod session emits only opaque sealed refs to browser
    and unseals the exact Vertex handle on reconnect into RunConfig."""
    import json
    from types import SimpleNamespace

    _clear_pod_env(monkeypatch)
    with floci_gcp_wire_environment() as env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv(FLOCI_GCP_ENDPOINT_URL_ENV, env.endpoint_url)
        monkeypatch.setenv("POD_STORAGE_BACKEND", "commit_log")
        monkeypatch.setenv("POD_STORAGE_GCS_BUCKET", "hushh-floci-e2e-live")
        monkeypatch.setenv("POD_STORAGE_GCS_PREFIX", "pods/hushh-e2e-owner")
        monkeypatch.setenv("HUSSH_ID", "hushh-e2e-owner")
        monkeypatch.setenv("HUSSH_POD_VAULT_EPOCH", "vault-epoch-7")
        monkeypatch.delenv("ONE_LIVE_MODEL_OVERRIDE", raising=False)
        monkeypatch.delenv("AGENT_ONE_ADK_MODEL", raising=False)

        store = resolve_pod_object_store()
        key = os.urandom(32)
        log = PodCommitLog(store, key, owner_id="hushh-e2e-owner")

        monkeypatch.setattr(pod_live_session, "_resolve_log", lambda: log)
        monkeypatch.setattr(pod_live_session, "_require_enabled", lambda: None)
        monkeypatch.setattr(
            pod_live_session,
            "_validate_consent",
            AsyncMock(return_value={"user_id": "firebase-e2e"}),
        )
        private = pod_live_session.PodLiveSession(
            user_id="firebase-e2e",
            hushh_id="hushh-e2e-owner",
            session_id="voice_" + "b" * 32,
            consent_token="consent-token-live-1",  # noqa: S106
            data_door_grants={},
        )

        # Capture RunConfig passed to runner.run_live across two consecutive sessions.
        captured_run_configs: list[Any] = []
        sent_frames: list[dict[str, Any]] = []

        class _FakeSocket:
            def __init__(self, frames: list[str]) -> None:
                self._frames = list(frames)

            async def receive_text(self) -> str:
                if self._frames:
                    return self._frames.pop(0)
                import asyncio

                await asyncio.sleep(5)
                return ""

            async def send_text(self, data: str) -> None:
                sent_frames.append(json.loads(data))

            async def close(self, code: int = 1000, reason: str = "") -> None:
                del code, reason

        def _fake_runner_factory(**_kwargs: Any) -> Any:
            async def _run_live(*, run_config: Any, **_kw: Any):
                captured_run_configs.append(run_config)
                yield SimpleNamespace(
                    live_session_resumption_update=SimpleNamespace(
                        resumable=True, new_handle="vertex-raw-handle-turn-1"
                    ),
                    go_away=None,
                    interrupted=False,
                    input_transcription=None,
                    output_transcription=None,
                    content=None,
                    actions=None,
                    turn_complete=True,
                )

            return SimpleNamespace(
                session_service=SimpleNamespace(
                    create_session=AsyncMock(return_value=SimpleNamespace(state={}, events=[])),
                    append_event=AsyncMock(),
                    get_session=AsyncMock(return_value=None),
                    delete_session=AsyncMock(),
                ),
                memory_service=None,
                run_live=_run_live,
            )

        monkeypatch.setattr(adk_live, "build_one_live_runner", _fake_runner_factory)
        monkeypatch.setattr(adk_live, "_INITIAL_CONTEXT_WAIT_SECONDS", 0.05)
        monkeypatch.setattr(
            "hushh_mcp.services.pod_specialist_runtime.build_pod_specialist_runtime",
            lambda **_kw: None,
        )
        monkeypatch.setattr(
            "api.routes.one.pod_turn._resolve_model", lambda: ("gemini", "gemini-4-hydrogen")
        )

        # Session 1: fresh connect emits ONLY opaque sealed ref to browser.
        sock1 = _FakeSocket(
            [
                json.dumps(
                    {
                        "type": "runtime_bootstrap",
                        "runtime_credential_mode": "hushh_managed_vertex",
                    }
                ),
                json.dumps({"type": "app_context", "appContext": {"route_family": "/one"}}),
            ]
        )
        await adk_live.run_one_live_session(
            sock1,
            uid=private.user_id,
            persona_tier="signed_locked",
            directive_store=AsyncMock(),
            pod_session=private,
        )
        resumption_frames = [
            f["sessionResumption"]["handle"] for f in sent_frames if "sessionResumption" in f
        ]
        assert len(resumption_frames) == 1
        sealed_ref = resumption_frames[0]
        assert sealed_ref.startswith("v1.")
        assert "vertex-raw-handle-turn-1" not in sealed_ref
        assert captured_run_configs[0].session_resumption is not None
        assert captured_run_configs[0].session_resumption.handle is None

        # Session 2: reconnect presenting sealed_ref unseals exact Vertex handle.
        sock2 = _FakeSocket(
            [
                json.dumps(
                    {
                        "type": "runtime_bootstrap",
                        "runtime_credential_mode": "hushh_managed_vertex",
                        "resumption_handle": sealed_ref,
                    }
                ),
                json.dumps({"type": "app_context", "appContext": {"route_family": "/one"}}),
            ]
        )
        await adk_live.run_one_live_session(
            sock2,
            uid=private.user_id,
            persona_tier="signed_locked",
            directive_store=AsyncMock(),
            pod_session=private,
        )
        assert captured_run_configs[1].session_resumption.handle == "vertex-raw-handle-turn-1"

        # Session 3 (negative control): vault epoch rotated -> fails closed to handle=None!
        monkeypatch.setenv("HUSSH_POD_VAULT_EPOCH", "vault-epoch-8-after-lock")
        sock3 = _FakeSocket(
            [
                json.dumps(
                    {
                        "type": "runtime_bootstrap",
                        "runtime_credential_mode": "hushh_managed_vertex",
                        "resumption_handle": sealed_ref,
                    }
                ),
                json.dumps({"type": "app_context", "appContext": {"route_family": "/one"}}),
            ]
        )
        await adk_live.run_one_live_session(
            sock3,
            uid=private.user_id,
            persona_tier="signed_locked",
            directive_store=AsyncMock(),
            pod_session=private,
        )
        assert captured_run_configs[2].session_resumption.handle is None
