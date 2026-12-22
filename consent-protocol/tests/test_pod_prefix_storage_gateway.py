# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contract tests for the zero-role Hub Prefix Storage Gateway (#9744)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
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
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_emulator_endpoints import (
    FLOCI_PREFIX_ALLOW_LOOPBACK_HTTP_ENV as PREFIX_ALLOW_LOOPBACK_HTTP_ENV,
)
from hushh_mcp.services.pod_object_version import ABSENT
from hushh_mcp.services.pod_s3_object_store import (
    PodMultiCloudStorageError,
    PodMultiCloudStorageForbidden,
    PrefixTokenObjectStore,
)


class _FakeRegistry:
    def __init__(self, row: dict[str, Any], *, tombstoned: set[str] | None = None) -> None:
        self.row = dict(row)
        self.tombstoned = set(tombstoned or set())

    async def get_by_hushh_id(self, hushh_id: str) -> dict[str, Any] | None:
        if self.row.get("hushh_id") == hushh_id:
            return dict(self.row)
        return None

    async def tombstone_exists(self, owner_id: str) -> bool:
        return owner_id in self.tombstoned


class _TestClientRequestsAdapter:
    """Map requests.Session calls from PrefixTokenObjectStore onto FastAPI TestClient."""

    def __init__(self, client: TestClient) -> None:
        self._client = client

    def _call(self, method: str, url: str, **kwargs: Any) -> Any:
        from urllib.parse import urlsplit

        parsed = urlsplit(url)
        target = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        kwargs.pop("allow_redirects", None)
        kwargs.pop("timeout", None)
        resp = self._client.request(method, target, **kwargs)

        class _Wrapped:
            def __init__(self, r: Any) -> None:
                self._r = r
                self.status_code = r.status_code
                self.headers = dict(r.headers)
                self.content = r.content

            def json(self) -> Any:
                return self._r.json()

            def close(self) -> None:
                return None

        return _Wrapped(resp)

    def get(self, url: str, **kwargs: Any) -> Any:
        return self._call("GET", url, **kwargs)

    def post(self, url: str, **kwargs: Any) -> Any:
        return self._call("POST", url, **kwargs)

    def put(self, url: str, **kwargs: Any) -> Any:
        return self._call("PUT", url, **kwargs)

    def delete(self, url: str, **kwargs: Any) -> Any:
        return self._call("DELETE", url, **kwargs)


async def test_prefix_storage_gateway_roundtrip_commit_log_and_fences(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    secret = "prefix_gateway_test_secret_material_32b"  # noqa: S105
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, secret)
    monkeypatch.setenv(PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")

    reg = _FakeRegistry(
        {
            "user_id": "owner-gw-01",
            "hushh_id": "ha1_gw_01",
            "placement_epoch": 1,
            "status": "provisioned",
            "backend_metadata": {},
        }
    )
    local_store = LocalObjectStore(tmp_path / "gw_store")
    set_storage_gateway_overrides_for_tests(
        store_factory=lambda: local_store,
        registry_factory=lambda: reg,
    )

    try:
        app = FastAPI()
        app.include_router(gateway_router)
        with TestClient(app) as http:
            adapter = _TestClientRequestsAdapter(http)
            base_url = "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_gw_01"

            def token_provider() -> tuple[str, int]:
                token, _claims = mint_prefix_gateway_token(
                    hushh_id="ha1_gw_01",
                    owner_id="owner-gw-01",
                    placement_epoch=1,
                    ttl_seconds=600,
                )
                return token, 600

            store = PrefixTokenObjectStore(base_url, token_provider=token_provider, session=adapter)
            log = PodCommitLog(store, b"\x42" * 32, owner_id="owner-gw-01")
            await log.append("chat_turn", {"seq": 1, "text": "hello gateway"})
            await log.append("chat_turn", {"seq": 2, "text": "persist me"})

            replayed = await log.replay()
            assert [item["payload"]["text"] for item in replayed] == ["hello gateway", "persist me"]

            # CAS conflict semantics match ObjectStore contract.
            ver1 = await store.put_if_generation("workspace/notes.txt", b"v1", ABSENT)
            assert ver1 is not None and ver1 != ABSENT
            assert await store.put_if_generation("workspace/notes.txt", b"v1b", ABSENT) is None
            assert await store.put_if_generation("workspace/notes.txt", b"stale", '"999"') is None
            ver2 = await store.put_if_generation("workspace/notes.txt", b"v2", ver1)
            assert ver2 is not None and ver2 != ver1

            listed, cursor = await store.list_page("workspace", limit=10)
            assert listed == ["workspace/notes.txt"]
            assert cursor == ""

            # Cross-pod escape is refused with 403.
            victim_store = PrefixTokenObjectStore(
                "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_victim",
                token_provider=token_provider,
                session=adapter,
            )
            with pytest.raises(PodMultiCloudStorageForbidden):
                await victim_store.get("head.json")

            assert await store.delete("workspace/notes.txt") is True
            assert await store.delete("workspace/notes.txt") is False

            # Bumping placement_epoch immediately fences the existing token with 403.
            reg.row["placement_epoch"] = 2
            with pytest.raises(PodMultiCloudStorageForbidden):
                await store.get("head.json")

            # Erasure tombstone also fences immediately even for the new epoch.
            reg.tombstoned.add("owner-gw-01")
            fresh_epoch_store = PrefixTokenObjectStore(
                base_url,
                token_provider=lambda: (
                    mint_prefix_gateway_token(
                        hushh_id="ha1_gw_01",
                        owner_id="owner-gw-01",
                        placement_epoch=2,
                        ttl_seconds=600,
                    )[0],
                    600,
                ),
                session=adapter,
            )
            with pytest.raises(PodMultiCloudStorageForbidden):
                await fresh_epoch_store.get("head.json")
    finally:
        set_storage_gateway_overrides_for_tests()


async def test_files_prefix_store_supports_subprefix_workspace_and_hub_broker_custody(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from hushh_mcp.services.pod_files import runtime as files_runtime
    from hushh_mcp.services.pod_files.library import FilesRefused
    from hushh_mcp.services.pod_files.storage import FilesPrefixStore

    secret = "prefix_gateway_test_secret_material_32b"  # noqa: S105
    base_url = "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_ws_01"
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("APP_SIGNING_KEY", "test-signing-key-32-chars-minimum-01")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, secret)
    monkeypatch.setenv(PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")
    monkeypatch.setenv("POD_STORAGE_PREFIX_TOKEN_URL", base_url)
    monkeypatch.setenv("HUSSH_POD_CUSTODY_MODE", "hub_broker")

    backing = LocalObjectStore(tmp_path / "gw")
    reg = _FakeRegistry(
        {
            "user_id": "owner-ws-01",
            "hushh_id": "ha1_ws_01",
            "placement_epoch": 1,
            "status": "provisioned",
            "backend_metadata": {},
        }
    )
    set_storage_gateway_overrides_for_tests(
        store_factory=lambda: backing, registry_factory=lambda: reg
    )

    try:
        app = FastAPI()
        app.include_router(gateway_router)
        with TestClient(app) as http:
            adapter = _TestClientRequestsAdapter(http)

            def token_provider() -> tuple[str, int]:
                token, _claims = mint_prefix_gateway_token(
                    hushh_id="ha1_ws_01",
                    owner_id="owner-ws-01",
                    placement_epoch=1,
                    ttl_seconds=600,
                )
                return token, 600

            files_store = FilesPrefixStore(
                base_url, subprefix="files/v1", token_provider=token_provider, session=adapter
            )
            assert files_runtime.custody_key_reference() == "hub_broker"
            retention = await files_store.verify_bucket("hub_broker")
            assert retention["custodyMode"] == "hub_broker"
            with pytest.raises(FilesRefused):
                await files_store.verify_bucket("wrong-kms")

            ver = await files_store.put_if_generation("entries/item1.bin", b"cipher-file", ABSENT)
            assert ver is not None
            raw = await backing.get("pods/ha1_ws_01/files/v1/entries/item1.bin")
            assert raw == b"cipher-file"
            listed, next_cur = await files_store.list_page("entries", limit=10)
            assert listed == ["entries/item1.bin"]
            assert next_cur == ""

            ws_store = files_runtime._resolve_pod_root_workspace_store(files_store)
            assert isinstance(ws_store, FilesPrefixStore)
            assert ws_store._subprefix == ""
            ws_ver = await ws_store.put_if_generation(
                "workspaces/v1/ws_default/heads/current", b"cipher-ws", ABSENT
            )
            assert ws_ver is not None
            assert (
                await backing.get("pods/ha1_ws_01/workspaces/v1/ws_default/heads/current")
                == b"cipher-ws"
            )
    finally:
        set_storage_gateway_overrides_for_tests()


def test_prefix_store_bounded_timeouts_single_get_retry_and_no_put_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import requests

    from hushh_mcp.services.pod_storage_transport import PodStorageTransport

    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv(PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")
    monkeypatch.setattr("hushh_mcp.services.pod_s3_object_store.time.sleep", lambda _s: None)

    base_url = "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_retry_01"
    token_fn = lambda: ("synthetic_gateway_token", 600)  # noqa: E731

    class _Resp:
        def __init__(
            self, status_code: int, content: bytes = b"", headers: dict[str, str] | None = None
        ):
            self.status_code = status_code
            self.content = content
            self.headers = headers or {}
            self.closed = False

        def close(self) -> None:
            self.closed = True

    # 1) GET recovers on attempt 2 after ReadTimeout and uses bounded (3.0, 4.0) tuple timeout.
    calls: list[tuple[str, Any]] = []

    class _ReadTimeoutThenOkSession:
        def get(self, url: str, **kwargs: Any) -> Any:
            calls.append(("get", kwargs.get("timeout")))
            if len(calls) == 1:
                raise requests.exceptions.ReadTimeout("simulated read timeout")
            return _Resp(200, b"ok-bytes", {"ETag": '"v1"'})

    store = PrefixTokenObjectStore(
        base_url, token_provider=token_fn, session=_ReadTimeoutThenOkSession()
    )
    data, ver = store.get_with_generation_blocking("wiki/overview.json")
    assert data == b"ok-bytes"
    assert ver == '"v1"'
    assert calls == [("get", (3.0, 4.0)), ("get", (3.0, 4.0))]

    # 2) GET recovers on attempt 2 after transient 503 and closes the 503 response.
    transient_503 = _Resp(503)
    calls_503: list[str] = []

    class _503ThenOkSession:
        def get(self, url: str, **kwargs: Any) -> Any:
            calls_503.append(url)
            if len(calls_503) == 1:
                return transient_503
            return _Resp(200, b"recovered", {"ETag": '"v2"'})

    store_503 = PrefixTokenObjectStore(
        base_url, token_provider=token_fn, session=_503ThenOkSession()
    )
    data_503, ver_503 = store_503.get_with_generation_blocking("wiki/overview.json")
    assert data_503 == b"recovered"
    assert ver_503 == '"v2"'
    assert transient_503.closed is True
    assert len(calls_503) == 2

    # 3) Two consecutive GET failures raise PodMultiCloudStorageError after exactly 2 attempts.
    always_503_calls = 0

    class _Always503Session:
        def get(self, url: str, **kwargs: Any) -> Any:
            nonlocal always_503_calls
            always_503_calls += 1
            return _Resp(503)

    store_fail = PrefixTokenObjectStore(
        base_url, token_provider=token_fn, session=_Always503Session()
    )
    with pytest.raises(PodMultiCloudStorageError):
        store_fail.get_with_generation_blocking("wiki/overview.json")
    assert always_503_calls == 2

    # 4) PUT uses (3.0, 10.0) timeout and NEVER retries ReadTimeout (preserves CAS safety).
    put_calls: list[Any] = []

    class _PutTimeoutSession:
        def put(self, url: str, **kwargs: Any) -> Any:
            put_calls.append(kwargs.get("timeout"))
            raise requests.exceptions.ReadTimeout("simulated put timeout")

    store_put = PrefixTokenObjectStore(
        base_url, token_provider=token_fn, session=_PutTimeoutSession()
    )
    with pytest.raises(PodMultiCloudStorageError):
        store_put.put_if_generation_blocking("wiki/overview.json", b"payload", ABSENT)
    assert put_calls == [(3.0, 10.0)]

    # 5) PodStorageTransport excludes ConnectTimeout so ConnectTimeout attempts == 2 (not 2x2=4).
    transport = PodStorageTransport(shared_pool=False)
    connect_attempts = 0

    class _ConnectTimeoutRawSession:
        def request(self, method: str, url: str, **kwargs: Any) -> Any:
            nonlocal connect_attempts
            connect_attempts += 1
            raise requests.exceptions.ConnectTimeout("simulated connect timeout")

    monkeypatch.setattr(transport, "_session_for_worker", lambda: _ConnectTimeoutRawSession())
    store_transport = PrefixTokenObjectStore(base_url, token_provider=token_fn, session=transport)
    with pytest.raises(PodMultiCloudStorageError):
        store_transport.get_with_generation_blocking("wiki/overview.json")
    assert connect_attempts == 2


def test_storage_gateway_reuses_gcs_store_and_maps_backing_errors_to_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import api.routes.one.pod_prefix_storage_gateway as gw

    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "true")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, "33" * 32)
    monkeypatch.setenv("HUSSH_POD_STORAGE_GATEWAY_GCS_BUCKET", "hussh-hosted-pods-uat")
    monkeypatch.setenv("HUSSH_POD_STORAGE_GATEWAY_GCS_PREFIX", "hub")

    set_storage_gateway_overrides_for_tests()
    try:
        first = gw._resolve_store()
        second = gw._resolve_store()
        assert first is not None and first is second

        monkeypatch.setenv("HUSSH_POD_STORAGE_GATEWAY_GCS_PREFIX", "hub-v2")
        third = gw._resolve_store()
        assert third is not None and third is not first
    finally:
        set_storage_gateway_overrides_for_tests()

    class _FailingStore:
        async def get_with_generation(self, _key: str):
            raise RuntimeError("pod storage metadata unavailable")

        async def put_if_generation(self, _key: str, _data: bytes, _expected: str):
            raise RuntimeError("pod storage write unconfirmed")

    registry = _FakeRegistry(
        {"hushh_id": "ha1_err_01", "user_id": "owner-err-01", "placement_epoch": 1}
    )
    set_storage_gateway_overrides_for_tests(
        store_factory=_FailingStore,
        registry_factory=lambda: registry,
    )
    try:
        app = FastAPI()
        app.include_router(gateway_router)
        client = TestClient(app)
        token, _ = mint_prefix_gateway_token(
            owner_id="owner-err-01",
            hushh_id="ha1_err_01",
            placement_epoch=1,
            ttl_seconds=300,
        )
        headers = {"Authorization": f"Bearer {token}"}
        get_resp = client.get(
            "/api/one/pod/storage-gateway/pods/ha1_err_01/head.json", headers=headers
        )
        put_resp = client.put(
            "/api/one/pod/storage-gateway/pods/ha1_err_01/head.json",
            headers=headers,
            content=b"{}",
        )
        assert get_resp.status_code == 503
        assert put_resp.status_code == 503
    finally:
        set_storage_gateway_overrides_for_tests()


def test_prefix_store_wires_hub_refresh_alongside_bootstrap_env_token_and_retries_broker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hushh_mcp.services.pod_hub_client as hub_mod

    mint_attempts = 0

    class _FakeHubClient:
        def mint_storage_prefix_bearer(self) -> tuple[str, int]:
            nonlocal mint_attempts
            mint_attempts += 1
            if mint_attempts == 1:
                raise RuntimeError("transient hub cold-start blip")
            return ("refreshed-hub-bearer", 900)

    monkeypatch.setenv("POD_STORAGE_PREFIX_BEARER_TOKEN", "bootstrap-15m-token")
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", "https://hub.example")
    monkeypatch.setattr(hub_mod, "PodHubClient", _FakeHubClient)

    seen_auth: list[str] = []

    class _MockResp:
        def __init__(self, status_code: int, content: bytes, headers: dict[str, str]) -> None:
            self.status_code = status_code
            self.content = content
            self.headers = headers

        def close(self) -> None:
            pass

    class _OkSession:
        def get(self, url: str, **kwargs: Any) -> Any:
            seen_auth.append((kwargs.get("headers") or {}).get("Authorization", ""))
            return _MockResp(200, b"ok", {"ETag": '"gen-1"'})

    store = PrefixTokenObjectStore(
        "https://hub.example/api/one/pod/storage-gateway/pods/ha1_refresh_01",
        session=_OkSession(),
    )
    assert store._token_provider is not None
    # Initial call uses bootstrap token within the 840s proactive window.
    data, _ = store.get_with_generation_blocking("head.json")
    assert data == b"ok"
    assert seen_auth == ["Bearer bootstrap-15m-token"]

    # Expire the 840s window: _current_token retries the transient blip once and mints fresh.
    store._token_expires_at = 0.0
    if store._process_cache_key is not None:
        from hushh_mcp.services.pod_s3_object_store import _PROCESS_PREFIX_TOKEN_CACHE

        _PROCESS_PREFIX_TOKEN_CACHE.pop(store._process_cache_key, None)
    data2, _ = store.get_with_generation_blocking("head.json")
    assert data2 == b"ok"
    assert mint_attempts == 2
    assert seen_auth[-1] == "Bearer refreshed-hub-bearer"


async def test_prefix_gateway_gcs_start_offset_and_parallel_cold_projection_wire_roundtrip(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services.pod_commit_log import GcsObjectStore
    from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection
    from tests.floci_wire_harness import floci_gcp_wire_environment

    secret = "prefix_gateway_gcs_wire_secret_material_32b"  # noqa: S105
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, secret)
    monkeypatch.setenv(PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")

    with floci_gcp_wire_environment() as gcp_env:
        monkeypatch.setenv("FLOCI_GCP_ENDPOINT_URL", gcp_env.endpoint_url)
        gcs_store = GcsObjectStore("hussh-hosted-pods-test")
        reg = _FakeRegistry(
            {
                "user_id": "owner-gw-gcs-01",
                "hushh_id": "ha1_gw_gcs_01",
                "placement_epoch": 1,
                "status": "provisioned",
                "backend_metadata": {},
            }
        )
        set_storage_gateway_overrides_for_tests(
            store_factory=lambda: gcs_store,
            registry_factory=lambda: reg,
        )
        try:
            app = FastAPI()
            app.include_router(gateway_router)
            with TestClient(app) as client:
                token, _ = mint_prefix_gateway_token(
                    owner_id="owner-gw-gcs-01",
                    hushh_id="ha1_gw_gcs_01",
                    placement_epoch=1,
                    ttl_seconds=600,
                )
                prefix_store = PrefixTokenObjectStore(
                    "http://127.0.0.1:8080/api/one/pod/storage-gateway/pods/ha1_gw_gcs_01",
                    bearer_token=token,
                    session=_TestClientRequestsAdapter(client),
                )
                writer = PodCommitLog(prefix_store, b"P" * 32, owner_id="ha1_gw_gcs_01")
                for idx in range(36):
                    kind = (
                        "pod_config_v1" if idx == 0 else "browser_task_v1" if idx == 20 else "note"
                    )
                    await writer.append(kind, {"idx": idx})

                # Verify wide limit<=1000 and cursor startOffset resumption over GCS wire.
                page1, cur1 = await prefix_store.list_page("records", limit=15)
                assert len(page1) == 15 and cur1 == page1[-1]
                page2, cur2 = await prefix_store.list_page("records", cursor=cur1, limit=500)
                assert len(page2) == 21 and cur2 == ""
                assert page1 + page2 == sorted(set(page1 + page2))

                cold_reader = PodCommitLog(prefix_store, b"P" * 32, owner_id="ha1_gw_gcs_01")
                recovered = await OwnerRecoveryProjection(owner="ha1_gw_gcs_01").replay(cold_reader)
                assert [row["kind"] for row in recovered] == [
                    "pod_config_v1",
                    "browser_task_v1",
                ]

                # Verify POST ?batch=get contract: returns existing blobs + missing list,
                # and fails closed (403) on cross-prefix or path-traversal attempts.
                batch_keys = [page1[0], page2[-1], "records/000000009999-missing1.bin"]
                batch_map = await prefix_store.get_many(batch_keys, prefix="records")
                assert isinstance(batch_map[page1[0]], bytes)
                assert isinstance(batch_map[page2[-1]], bytes)
                assert batch_map["records/000000009999-missing1.bin"] is None

                headers = {"Authorization": f"Bearer {token}"}
                escape_resp = client.post(
                    "/api/one/pod/storage-gateway/pods/ha1_gw_gcs_01/records?batch=get",
                    headers=headers,
                    json={"keys": ["../ha1_other/head.json"]},
                )
                assert escape_resp.status_code == 403
                cross_prefix_resp = client.post(
                    "/api/one/pod/storage-gateway/pods/ha1_gw_gcs_01/records?batch=get",
                    headers=headers,
                    json={"keys": ["projections/owner-recovery-v2.bin"]},
                )
                assert cross_prefix_resp.status_code == 403
                oversized_keys_resp = client.post(
                    "/api/one/pod/storage-gateway/pods/ha1_gw_gcs_01/records?batch=get",
                    headers=headers,
                    json={"keys": [f"records/{i:012d}-aaaa1111.bin" for i in range(101)]},
                )
                assert oversized_keys_resp.status_code == 400
        finally:
            set_storage_gateway_overrides_for_tests()


async def test_prefix_gateway_cold_replay_uses_batched_get_many_and_falls_back_on_405(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection
    from tests.floci_wire_harness import floci_prefix_gateway_environment

    secret = b"prefix_batch_fallback_secret_material_32b"
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, secret.decode("utf-8"))
    monkeypatch.setenv(PREFIX_ALLOW_LOOPBACK_HTTP_ENV, "1")

    with floci_prefix_gateway_environment(secret=secret) as gw:
        token, _ = mint_prefix_gateway_token(
            owner_id="owner-batch-01",
            hushh_id="ha1_batch_01",
            placement_epoch=1,
            ttl_seconds=600,
            secret=secret,
        )
        prefix_url = f"{gw.endpoint_url}/pods/ha1_batch_01"
        writer_store = PrefixTokenObjectStore(prefix_url, bearer_token=token)
        writer = PodCommitLog(writer_store, b"B" * 32, owner_id="ha1_batch_01")
        for idx in range(135):
            kind = "pod_config_v1" if idx == 0 else "browser_task_v1" if idx == 100 else "note"
            await writer.append(kind, {"idx": idx})

        # Cold replay over real loopback Floci prefix gateway uses <= 2 batch POSTs
        # instead of 135 individual GETs.
        reader_store = PrefixTokenObjectStore(prefix_url, bearer_token=token)
        post_calls: list[int] = []
        record_get_calls: list[str] = []
        orig_get_many = reader_store.get_many_blocking
        orig_get = reader_store.get_with_generation_blocking

        def spy_get_many(keys, *, prefix="records"):
            post_calls.append(len(keys))
            return orig_get_many(keys, prefix=prefix)

        def spy_get(key):
            if key.startswith("records/"):
                record_get_calls.append(key)
            return orig_get(key)

        monkeypatch.setattr(reader_store, "get_many_blocking", spy_get_many)
        monkeypatch.setattr(reader_store, "get_with_generation_blocking", spy_get)

        reader_log = PodCommitLog(reader_store, b"B" * 32, owner_id="ha1_batch_01")
        recovered = await OwnerRecoveryProjection(owner="ha1_batch_01").replay(reader_log)
        assert [row["kind"] for row in recovered] == ["pod_config_v1", "browser_task_v1"]
        assert len(post_calls) == 2
        assert sum(post_calls) == 135
        assert record_get_calls == []

        # Rolling-upgrade fallback: if hub does not yet support batch=get (NotImplementedError),
        # PodCommitLog falls back cleanly to single-record GETs without failing replay.
        fallback_store = PrefixTokenObjectStore(prefix_url, bearer_token=token)
        monkeypatch.setattr(
            fallback_store,
            "get_many_blocking",
            lambda _keys, *, prefix="records": (_ for _ in ()).throw(
                NotImplementedError("older hub")
            ),
        )
        fallback_log = PodCommitLog(fallback_store, b"B" * 32, owner_id="ha1_batch_01")
        assert len(await fallback_log.replay()) == 135


def test_a_full_batch_reply_stops_reading_and_names_every_unserved_key_by_omission(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from api.routes.one import pod_prefix_storage_gateway as gateway

    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, "prefix_gateway_full_reply_secret_32b")
    monkeypatch.setattr(gateway, "_MAX_BATCH_RESPONSE_BYTES", 3_000)
    reads: list[str] = []

    class _CountingStore(LocalObjectStore):
        async def get_with_generation(self, key: str):
            reads.append(key)
            return await super().get_with_generation(key)

    store = _CountingStore(str(tmp_path / "bucket"))
    keys = [f"records/{index:012d}-aaaa1111.bin" for index in range(100)]
    for key in keys:
        path = store._path(f"pods/ha1_full_01/{key}")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"r" * 1_000)
    set_storage_gateway_overrides_for_tests(
        store_factory=lambda: store,
        registry_factory=lambda: _FakeRegistry(
            {
                "user_id": "owner-full-01",
                "hushh_id": "ha1_full_01",
                "placement_epoch": 1,
                "status": "provisioned",
                "backend_metadata": {},
            }
        ),
    )
    try:
        app = FastAPI()
        app.include_router(gateway_router)
        token, _ = mint_prefix_gateway_token(
            owner_id="owner-full-01",
            hushh_id="ha1_full_01",
            placement_epoch=1,
            ttl_seconds=600,
        )
        with TestClient(app) as client:
            reply = client.post(
                "/api/one/pod/storage-gateway/pods/ha1_full_01/records?batch=get",
                headers={"Authorization": f"Bearer {token}"},
                json={"keys": keys},
            )
    finally:
        set_storage_gateway_overrides_for_tests()

    assert reply.status_code == 200
    assert list(reply.json()["items"]) == keys[:3]
    # A left-out record is never reported as missing: that would read as lost history.
    assert reply.json()["missing"] == []
    assert len(reads) <= gateway._BATCH_GET_CONCURRENCY


def test_prefix_storage_gateway_read_admission_rejects_immediately_after_revoke_without_5s_cache(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Proof #5: Hub read admission enforces zero-lag revocation/epoch fencing (no 5s cache)."""
    import api.routes.one.pod_prefix_storage_gateway as gw

    assert gw._READ_ADMISSION_TTL_S == 0.0
    secret = "prefix_gateway_zero_lag_secret_material_32b"  # noqa: S105
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv(BROKER_SEAL_SECRET_ENV, secret)

    reg = _FakeRegistry(
        {
            "user_id": "owner-zero-lag-01",
            "hushh_id": "ha1_zerolag_01",
            "placement_epoch": 1,
            "status": "provisioned",
            "backend_metadata": {},
        }
    )
    backing = LocalObjectStore(tmp_path / "zero_lag_store")
    obj_path = backing._path("pods/ha1_zerolag_01/head.json")
    obj_path.parent.mkdir(parents=True, exist_ok=True)
    obj_path.write_bytes(b'{"seq":1}')

    # Exercise the real production _DEFAULT_REGISTRY_FACTORY is None path by patching
    # PersonalAgentRegistryRepo directly rather than setting registry_factory override.
    set_storage_gateway_overrides_for_tests(store_factory=lambda: backing, registry_factory=None)
    monkeypatch.setattr(gw, "PersonalAgentRegistryRepo", lambda: reg)
    try:
        app = FastAPI()
        app.include_router(gateway_router)
        token, _ = mint_prefix_gateway_token(
            owner_id="owner-zero-lag-01",
            hushh_id="ha1_zerolag_01",
            placement_epoch=1,
            ttl_seconds=600,
        )
        headers = {"Authorization": f"Bearer {token}"}
        with TestClient(app) as client:
            first = client.get(
                "/api/one/pod/storage-gateway/pods/ha1_zerolag_01/head.json",
                headers=headers,
            )
            assert first.status_code == 200
            assert not gw._READ_ADMISSION_CACHE

            # Bump placement_epoch (revoke old placement) -> very next GET is 403 immediately.
            reg.row["placement_epoch"] = 2
            after_epoch_bump = client.get(
                "/api/one/pod/storage-gateway/pods/ha1_zerolag_01/head.json",
                headers=headers,
            )
            assert after_epoch_bump.status_code == 403
            assert not gw._READ_ADMISSION_CACHE

            # Re-mint for epoch 2, verify 200, then tombstone owner -> very next read is 403 immediately.
            token2, _ = mint_prefix_gateway_token(
                owner_id="owner-zero-lag-01",
                hushh_id="ha1_zerolag_01",
                placement_epoch=2,
                ttl_seconds=600,
            )
            headers2 = {"Authorization": f"Bearer {token2}"}
            assert (
                client.get(
                    "/api/one/pod/storage-gateway/pods/ha1_zerolag_01/head.json",
                    headers=headers2,
                ).status_code
                == 200
            )
            reg.tombstoned.add("owner-zero-lag-01")
            after_tombstone = client.get(
                "/api/one/pod/storage-gateway/pods/ha1_zerolag_01/head.json",
                headers=headers2,
            )
            assert after_tombstone.status_code == 403
    finally:
        set_storage_gateway_overrides_for_tests()
