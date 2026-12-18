"""Delete forever over real GCS and Azure Blob wire protocols (Tier-1.5 floci)."""

from __future__ import annotations

from pathlib import Path

import pytest

from hushh_mcp.services import pod_workload_identity
from hushh_mcp.services.pod_emulator_endpoints import (
    FLOCI_AZ_ENDPOINT_URL_ENV as AZURE_EMULATOR_URL_ENV,
)
from hushh_mcp.services.pod_emulator_endpoints import (
    FLOCI_GCP_ENDPOINT_URL_ENV as GCP_EMULATOR_URL_ENV,
)
from hushh_mcp.services.pod_files.azure_storage import FilesAzureStore
from hushh_mcp.services.pod_files.library import FilesLibrary, FilesRefused
from hushh_mcp.services.pod_files.storage import FilesGcsStore, FilesLocalStore
from tests.floci_wire_harness import floci_azure_wire_environment, floci_gcp_wire_environment
from tests.test_floci_gcp_azure_wire_conformance import _clear_storage_and_custody_env

_ACCOUNT = (
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-floci"
    "/providers/Microsoft.Storage/storageAccounts/husshflocistacct"
)


async def allowed() -> None:
    return None


async def _purge_round_trip(store) -> None:
    library = FilesLibrary(owner="owner-wire", key=b"W" * 32, store=store, check=allowed)
    entry = await library.create(name="wire.txt", parent="root", size=5, request_id="wire-req-1")
    await library.put_chunk(entry["id"], 0, b"hello")
    entry = await library.complete(entry["id"])
    entry = await library.replace_content(entry["id"], revision=entry["revision"], data=b"v2")
    trashed = await library.mutate(
        entry["id"], revision=entry["revision"], operation="trash", confirmed=True
    )

    receipt = await library.purge(entry["id"], revision=trashed["revision"])

    assert receipt["files"] == 1
    for prefix in (f"chunks/{entry['id']}", "folders/root", "entries"):
        keys, _ = await store.list_page(prefix, "", 100)
        assert not [key for key in keys if entry["id"] in key], prefix
    with pytest.raises(FilesRefused, match="FILES_NOT_FOUND"):
        await library.stat(entry["id"])
    assert (await library.purge(entry["id"], revision=1))["alreadyComplete"] is True


async def test_files_purge_local_reference(tmp_path: Path) -> None:
    await _purge_round_trip(FilesLocalStore(str(tmp_path)))


async def test_files_purge_over_gcs_wire(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_storage_and_custody_env(monkeypatch)
    with floci_gcp_wire_environment() as env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv(GCP_EMULATOR_URL_ENV, env.endpoint_url)
        await _purge_round_trip(FilesGcsStore("hushh-floci-gcs-bkt", "pods/owner-wire/files/v1"))


async def test_files_purge_over_azure_blob_wire(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_storage_and_custody_env(monkeypatch)
    pod_workload_identity.forget_workload_token("https://storage.azure.com")
    with floci_azure_wire_environment() as env:
        monkeypatch.setenv("ENVIRONMENT", "test")
        monkeypatch.setenv(AZURE_EMULATOR_URL_ENV, env.endpoint_url)
        monkeypatch.setenv("IDENTITY_ENDPOINT", env.identity_endpoint)
        monkeypatch.setenv("IDENTITY_HEADER", env.identity_header)
        monkeypatch.setenv("AZURE_CLIENT_ID", env.client_id)
        url = f"{env.endpoint_url}/husshflocistacct/pod-container/pods/owner-wire/files/v1"
        await _purge_round_trip(FilesAzureStore(url, account_id=_ACCOUNT))


async def test_files_purge_over_prefix_storage_gateway(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one.pod_prefix_storage_gateway import (
        router as gateway_router,
    )
    from api.routes.one.pod_prefix_storage_gateway import (
        set_storage_gateway_overrides_for_tests,
    )
    from hushh_mcp.services.pod_capability_broker import (
        BROKER_SEAL_SECRET_ENV,
        mint_prefix_gateway_token,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore
    from hushh_mcp.services.pod_emulator_endpoints import (
        FLOCI_PREFIX_ALLOW_LOOPBACK_HTTP_ENV,
    )
    from hushh_mcp.services.pod_files.storage import FilesPrefixStore
    from tests.test_pod_prefix_storage_gateway import _FakeRegistry, _TestClientRequestsAdapter

    base_url = "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_wire_01"
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("APP_SIGNING_KEY", "test-signing-key-32-chars-minimum-01")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, "prefix_gateway_test_secret_material_32b")
    monkeypatch.setenv(FLOCI_PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")
    backing = LocalObjectStore(tmp_path / "gw")
    registry = _FakeRegistry(
        {
            "user_id": "owner-wire-01",
            "hushh_id": "ha1_wire_01",
            "placement_epoch": 1,
            "status": "provisioned",
            "backend_metadata": {},
        }
    )
    set_storage_gateway_overrides_for_tests(
        store_factory=lambda: backing, registry_factory=lambda: registry
    )
    try:
        app = FastAPI()
        app.include_router(gateway_router)
        with TestClient(app) as http:

            def token_provider() -> tuple[str, int]:
                token, _ = mint_prefix_gateway_token(
                    hushh_id="ha1_wire_01",
                    owner_id="owner-wire-01",
                    placement_epoch=1,
                    ttl_seconds=600,
                )
                return token, 600

            store = FilesPrefixStore(
                base_url,
                subprefix="files/v1",
                token_provider=token_provider,
                session=_TestClientRequestsAdapter(http),
            )
            await _purge_round_trip(store)
        assert not [p for p in (tmp_path / "gw").rglob("*") if p.is_file() and "chunks" in str(p)]
    finally:
        set_storage_gateway_overrides_for_tests()
