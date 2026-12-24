# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Real gateway handlers with an in-memory transport on both sides."""

import asyncio
import base64
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from websockets.exceptions import ConnectionClosedError
from websockets.frames import Close

from hushh_mcp.services.agent_sandbox import edge_gateway_app as edge
from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import InMemorySandboxClaimClient


def _relay_auth(owner: str = "owner") -> str:
    claims = {
        "sid": "pss_relay_test",
        "hushh_id": owner,
        "user_id": f"uid_{owner}",
        "subject_id": "tdv_device",
        "role": "device",
        "scopes": ["puppy.inference"],
        "version": 1,
        "epoch": 1,
        "iat": int(time.time()),
        "exp": int(time.time()) + 3600,
    }
    body = (
        base64.urlsafe_b64encode(
            json.dumps(claims, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )
        .decode("ascii")
        .rstrip("=")
    )
    mac = base64.urlsafe_b64encode(b"\xaa" * 32).decode("ascii").rstrip("=")
    return f"Bearer pst1.{body}.{mac}"


class _Relay:
    headers = {"authorization": _relay_auth("owner")}
    scope = {}
    url = SimpleNamespace(query="")
    close_code = 1000
    close_reason = "Puppy relay idle"

    def __init__(self, lease):
        self.lease = lease
        self.accept = AsyncMock()
        self.close = AsyncMock()
        self.client = asyncio.Queue()
        self.pod = asyncio.Event()
        self.reading = asyncio.Event()
        self.writing = asyncio.Event()
        self.exits = []
        self.workers = set()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        self.pod.set()

    async def receive(self):
        self.workers.add(asyncio.current_task())
        self.reading.set()
        try:
            return await self.client.get()
        finally:
            await asyncio.sleep(0)
            self.exits.append(self.lease.active_ws_count)

    def __aiter__(self):
        return self

    async def __anext__(self):
        self.workers.add(asyncio.current_task())
        self.writing.set()
        try:
            await self.pod.wait()
            raise StopAsyncIteration
        finally:
            await asyncio.sleep(0)
            self.exits.append(self.lease.active_ws_count)

    async def send(self, _):
        raise ConnectionClosedError(Close(1008, "Session ended"), None)


@pytest.mark.parametrize(
    "path", ["/puppy/relay", "/pod/live/ws", "/pod/browser/tasks/{task_id}/stream"]
)
@pytest.mark.parametrize(
    "end", ["cancel", "idle", "upstream_failure", "client_close", "simultaneous"]
)
async def test_bridge_joins_both_directions_before_decrement(monkeypatch, path, end):
    monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "1")
    manager = edge.SandboxEdgeGatewayManager(
        claim_client=InMemorySandboxClaimClient(), master_seed=bytes(32), deploy_env="dev"
    )
    lease = edge.ActiveOwnerLease(
        "owner", "lease", "claim", "sandbox", "127.0.0.1", 1, "id", "pk", 0
    )
    manager._leases["owner"] = lease
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    handler = next(route.endpoint for route in app.routes if route.path.endswith(path))
    wire = _Relay(lease)
    monkeypatch.setattr(edge.websockets, "connect", lambda *_a, **_k: wire)
    extra = {"task_id": "synthetic"} if "tasks" in path else {}
    task = asyncio.create_task(handler(wire, "owner", **extra))
    try:
        async with asyncio.timeout(2):
            await asyncio.gather(wire.reading.wait(), wire.writing.wait())
            assert lease.active_ws_count == 1
            if end == "cancel":
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                if end in {"client_close", "simultaneous"}:
                    wire.client.put_nowait({"type": "websocket.disconnect"})
                if end in {"idle", "simultaneous"}:
                    wire.pod.set()
                if end == "upstream_failure":
                    wire.client.put_nowait({"type": "websocket.receive", "text": "sample"})
                await task
        assert lease.active_ws_count == 0
        assert len(wire.workers) == 2 and all(t.done() for t in wire.workers)
        wire.accept.assert_awaited_once()
        if end == "cancel":
            assert wire.exits == [1, 1]
        if end == "idle" and "puppy" in path:
            wire.close.assert_awaited_once_with(code=1000, reason=wire.close_reason)
        if end == "upstream_failure":
            wire.close.assert_awaited_once_with(code=1008, reason="Session ended")
    finally:
        for worker in (*wire.workers, task):
            if not worker.done():
                worker.cancel()
        await asyncio.gather(task, *wire.workers, return_exceptions=True)
        await manager.aclose()
