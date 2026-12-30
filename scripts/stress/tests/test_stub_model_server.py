# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Core tests for the stubbed streaming Helium + Live Voice responder."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import aiohttp
from aiohttp import web

from scripts.stress.stub_model_server import (
    STATE_KEY,
    StubServerConfig,
    create_stub_app,
)


@asynccontextmanager
async def _ephemeral_server(config: StubServerConfig):
    app = create_stub_app(config)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    sockets = site._server.sockets  # type: ignore[union-attr]
    port = sockets[0].getsockname()[1]
    base_url = f"http://127.0.0.1:{port}"
    try:
        yield base_url, app[STATE_KEY]
    finally:
        await runner.cleanup()


def test_stub_sse_replay_cache_flags_and_lease_coalescing() -> None:
    """Guards AG-UI SSE replay, context-cache flags, and single-flight zero-duplicate leases."""

    async def _run() -> None:
        cfg = StubServerConfig(
            latency_scale=0.02,
            tokens_per_turn=6,
            cache_hit_ratio=1.0,
        )
        async with _ephemeral_server(cfg) as (base_url, state):
            async with aiohttp.ClientSession() as session:
                payload = {
                    "threadId": "t-1",
                    "runId": "r-1",
                    "messages": [{"id": "m-1", "role": "user", "content": "hello"}],
                    "tools": [],
                    "context": [],
                    "forwardedProps": {"timezone": "UTC"},
                }

                async def _send_turn() -> tuple[str | None, list[dict]]:
                    events: list[dict] = []
                    async with session.post(
                        f"{base_url}/u/stress-owner-0001/api/one/pod/agent-chat",
                        json=payload,
                    ) as resp:
                        assert resp.status == 200
                        assert (
                            resp.headers["X-Stress-External-Side-Effects"] == "disabled"
                        )
                        lease_id = resp.headers["X-Stress-Lease-Id"]
                        async for raw in resp.content:
                            line = raw.decode("utf-8").strip()
                            if line.startswith("data:"):
                                events.append(json.loads(line[5:].strip()))
                    return lease_id, events

                # Two overlapping requests for the same owner must share one lease.
                (lease_a, events_a), (lease_b, events_b) = await asyncio.gather(
                    _send_turn(), _send_turn()
                )
                assert lease_a == lease_b
                assert state.duplicate_leases_detected == 0
                assert state.total_real_canary_calls == 0

                types = [e["type"] for e in events_a]
                assert types[0] == "RUN_STARTED"
                assert "TEXT_MESSAGE_CONTENT" in types
                assert types[-1] == "RUN_FINISHED"
                assert events_a[0]["contextCacheHit"] is True
                assert events_a[-1]["usage"]["estimatedModelCostUsd"] == 0.0

                # External side-effect sink blocks and counts cleanly.
                async with session.post(
                    f"{base_url}/_stress/sink/external-effect",
                    json={"channel": "email"},
                ) as sink_resp:
                    assert sink_resp.status == 202
                    sink_body = await sink_resp.json()
                    assert sink_body["status"] == "blocked"
                assert state.blocked_external_side_effects == 1

    asyncio.run(_run())


def test_stub_429_burst_and_disconnect_injection() -> None:
    """Guards deterministic HTTP 429 burst injection and abrupt mid-stream disconnect replay."""

    async def _run() -> None:
        cfg = StubServerConfig(latency_scale=0.02, tokens_per_turn=6)
        async with _ephemeral_server(cfg) as (base_url, state):
            async with aiohttp.ClientSession() as session:
                # 429 header injection
                async with session.post(
                    f"{base_url}/api/one/agent-chat",
                    json={"threadId": "t-429", "runId": "r-429"},
                    headers={"X-Stress-Inject-429": "true"},
                ) as resp:
                    assert resp.status == 429
                    assert "Retry-After" in resp.headers
                assert state.total_429_injected == 1

                # Mid-stream disconnect injection (stream ends without RUN_FINISHED)
                saw_finished = False
                try:
                    async with session.post(
                        f"{base_url}/api/one/agent-chat",
                        json={"threadId": "t-drop", "runId": "r-drop"},
                        headers={"X-Stress-Inject-Disconnect": "true"},
                    ) as resp:
                        assert resp.status == 200
                        async for raw in resp.content:
                            line = raw.decode("utf-8").strip()
                            if line.startswith("data:") and '"RUN_FINISHED"' in line:
                                saw_finished = True
                except aiohttp.ClientError:
                    saw_finished = False
                assert saw_finished is False
                assert state.total_disconnects_injected == 1

                # Vertex & OpenAI proxy compatibility endpoints also stream SSE cleanly.
                async with session.post(
                    f"{base_url}/v1/models/gemini-2.5-flash:streamGenerateContent",
                    json={},
                ) as v_resp:
                    assert v_resp.status == 200
                    body = await v_resp.text()
                    assert "usageMetadata" in body

    asyncio.run(_run())


def test_stub_live_voice_websocket_and_chaos_recycle() -> None:
    """Guards Live Voice WebSocket audio frame replay and replica recycle chaos recovery."""

    async def _run() -> None:
        cfg = StubServerConfig(latency_scale=0.02, voice_default_frames=4)
        async with _ephemeral_server(cfg) as (base_url, state):
            ws_url = (
                base_url.replace("http://", "ws://")
                + "/u/stress-owner-0007/api/one/voice/live"
            )
            async with aiohttp.ClientSession() as session:
                frames: list[dict] = []
                async with session.ws_connect(ws_url) as ws:
                    await ws.send_json({"type": "session.start"})
                    async for msg in ws:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            frames.append(json.loads(msg.data))
                frame_types = [f["type"] for f in frames]
                assert frame_types[0] == "session.ready"
                assert frame_types.count("audio.chunk") == 4
                assert frame_types[-1] == "session.closed"

                # Trigger replica recycle and observe draining 503 followed by clean recovery.
                old_replica = state.replica_id
                async with session.post(
                    f"{base_url}/_stress/chaos/recycle",
                    json={"drainSeconds": 0.15},
                ) as rec_resp:
                    assert rec_resp.status == 200
                    rec_data = await rec_resp.json()
                    assert rec_data["new_replica_id"] != old_replica

                async with session.get(f"{base_url}/health/ready") as drain_resp:
                    assert drain_resp.status == 503

                await asyncio.sleep(0.2)
                async with session.get(f"{base_url}/health/ready") as ok_resp:
                    assert ok_resp.status == 200
                    ok_body = await ok_resp.json()
                    assert ok_body["status"] == "ok"
                    assert ok_body["duplicate_leases_detected"] == 0

    asyncio.run(_run())
