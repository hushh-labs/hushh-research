# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Only the creating owner and lease may use an explicit Vertex cache."""

import http.client
import json
from collections.abc import Iterable, Mapping
from urllib.parse import urlsplit

import pytest

from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import SentinelProxyRuntime


def test_vertex_cache_is_scoped_to_the_verified_owner_and_lease(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = "test-project"
    scope = f"projects/{project}/locations/global"
    model = f"{scope}/publishers/google/models/gemini-4-helium"
    name = f"{scope}/cachedContents/12345"
    collection = f"/v1/{scope}/cachedContents"
    item = f"/v1/{name}"
    generate = f"/v1/{model}:generateContent"
    stream = f"/v1/{model}:streamGenerateContent?alt=sse"
    create = {
        "model": model,
        "ttl": "300s",
        "contents": [{"role": "user", "parts": [{"text": "private test context"}]}],
    }
    dispatched: list[tuple[str, str, str]] = []
    now = [1700000000]
    upstream_status = 200
    display_name = ""

    def upstream(
        url: str, method: str, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, str], Iterable[bytes]]:
        nonlocal display_name
        path = urlsplit(url).path
        dispatched.append((method, path, runtime.audit_sink.entries()[-1].event_type))
        if upstream_status != 200:
            return upstream_status, {}, [b'{"error":{"message":"cache unavailable"}}']
        if path.endswith(":streamGenerateContent"):
            return 200, {"Content-Type": "text/event-stream"}, [b"data: {}\n\n"]
        if path.endswith(":generateContent") or method == "DELETE":
            return 200, {}, [b"{}"]
        if method == "POST":
            display_name = json.loads(body)["displayName"]
        cache = {"name": name, "model": model, "displayName": display_name}
        return 200, {"Content-Type": "application/json"}, [json.dumps(cache).encode()]

    def start() -> SentinelProxyRuntime:
        proxy = SentinelProxyRuntime(
            hmac_key=b"C" * 32,
            control_token="cache-test-control-only",  # noqa: S106
            proxy_port=0,
            control_port=0,
            model_gateway_port=0,
            vertex_token_provider=lambda: "synthetic",
            model_upstream_transport=upstream,
            clock_s=lambda: now[0],
        )
        proxy.start_background()
        return proxy

    def request(
        method: str,
        path: str,
        payload: object = None,
        *,
        owner: str = "owner-a",
        lease: str = "lease-a",
        length: int | None = None,
    ) -> tuple[int, bytes]:
        token, _ = runtime.mint_model_surrogate(owner_id=owner, lease_id=lease, pod_ip="127.0.0.1")
        headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
        if length is not None:
            headers["Content-Length"] = str(length)
        body = json.dumps(payload).encode() if payload is not None else None
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        try:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            return response.status, response.read()
        finally:
            conn.close()

    monkeypatch.setenv("SENTINEL_VERTEX_PROJECT", project)
    monkeypatch.setenv("SENTINEL_VERTEX_LOCATION", "global")
    monkeypatch.delenv("SENTINEL_CONTEXT_CACHE_ENABLED", raising=False)
    runtime = start()
    try:
        assert request("POST", collection, create)[0] == 403
        assert request("POST", generate, {"cachedContent": name})[0] == 403
        assert not dispatched
    finally:
        runtime.stop()

    monkeypatch.setenv("SENTINEL_CONTEXT_CACHE_ENABLED", "1")
    runtime = start()
    try:
        assert request("GET", collection)[0] == 403
        assert request("POST", collection.replace(project, "other-project"), create)[0] == 403
        assert request("POST", collection.replace("global", "us-west1"), create)[0] == 403
        assert request("GET", item + "/extra")[0] == 403
        assert request("POST", collection, {**create, "ttl": "3601s"})[0] == 400
        assert request("POST", collection, length=64 << 20)[0] == 413
        assert request("POST", stream, {"cachedContent": name})[0] == 403
        assert not dispatched

        status, raw = request("POST", collection, create)
        assert status == 200 and json.loads(raw)["name"] == name
        assert display_name and "owner-a" not in display_name and "lease-a" not in display_name
        assert dispatched[-1] == ("POST", collection, "MODEL_CACHE_CREATE_INTENT")
        assert request("GET", item)[0] == 200
        original = display_name
        display_name = "wrong-stamp"
        assert request("GET", item)[0] == 502
        display_name = original
        assert request("PATCH", item, {"ttl": "600s"})[0] == 200
        update = item + "?updateMask=ttl"
        assert request("PATCH", update, {"ttl": "600s"})[0] == 200
        assert dispatched[-1] == ("PATCH", item, "MODEL_CACHE_UPDATE_INTENT")
        assert request("POST", stream, {"cachedContent": name}) == (200, b"data: {}\n\n")

        count = len(dispatched)
        assert request("POST", generate, {"contents": [{"cachedContent": name}]})[0] == 403
        assert request("PATCH", update, {"ttl": "3601s"})[0] == 400
        for method, target, payload in (
            ("GET", item, None),
            ("PATCH", update, {"ttl": "60s"}),
            ("DELETE", item, None),
            ("POST", generate, {"cachedContent": name}),
            ("POST", stream, {"cached_content": name}),
        ):
            status, raw = request(method, target, payload, owner="owner-b", lease="lease-b")
            assert status == 403 and json.loads(raw)["code"] == "FORBIDDEN"
        assert (
            request(
                "POST", f"{generate}?cachedContent={name}", {}, owner="owner-b", lease="lease-b"
            )[0]
            == 403
        )
        assert request("GET", item, lease="lease-new")[0] == 403
        assert len(dispatched) == count

        assert request("DELETE", item)[0] == 200
        assert dispatched[-1] == ("DELETE", item, "MODEL_CACHE_DELETE_INTENT")
        assert request("POST", generate, {"cachedContent": name})[0] == 403
        for upstream_status in (400, 503):
            status, _ = request("POST", collection, create)
            assert status // 100 == upstream_status // 100
            assert request("GET", item)[0] == 403
        upstream_status = 200
        assert request("POST", generate, {"contents": create["contents"]})[0] == 200
        assert "private test context" not in repr(runtime.audit_sink.entries())
        now[0] += 301
        for index in range(8):
            name = f"{scope}/cachedContents/{index}"
            assert request("POST", collection, create)[0] == 200
        assert request("POST", collection, create, lease="lease-next")[0] == 429
        now[0] += 301
        assert request("POST", generate, {"cachedContent": name})[0] == 403
        assert request("POST", collection, create)[0] == 200
    finally:
        runtime.stop()
