# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Telemetry must not change delivery, retry safety, or expose request content."""

import asyncio
import base64
import json
import logging
import re
import secrets
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from api.middlewares.observability import get_request_id, observability_middleware
from hushh_mcp.services import sandbox_timing
from hushh_mcp.services.agent_sandbox import edge_gateway_app as edge
from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import InMemorySandboxClaimClient
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from mcp_modules.log_redaction import SensitiveLogFilter

_MARKER = "private-marker-do-not-log"
_PATH = f"/u/{_MARKER}/api/one/pod/agent-chat"


def _auth_header(owner: str = _MARKER) -> dict[str, str]:
    claims = {
        "sid": "pss_timing",
        "hushh_id": owner,
        "user_id": "uid_timing",
        "subject_id": "tdv_1",
        "role": "app",
        "scopes": ["pkm.read"],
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
    return {"Authorization": f"Bearer pst1.{body}.{mac}"}


@pytest.fixture(autouse=True)
def runtime_log_policy(caplog):
    # Exercise production redaction even when this file runs before server imports.
    with caplog.filtering(SensitiveLogFilter()):
        yield


def _gateway():
    manager = edge.SandboxEdgeGatewayManager(
        claim_client=InMemorySandboxClaimClient(), master_seed=bytes(32)
    )
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    manager._leases[_MARKER] = edge.ActiveOwnerLease(
        _MARKER, "lease", "claim", "pod", "127.0.0.1", 8822, "key", "pub", 0
    )
    return manager, app


def _events(caplog):
    events = [r.getMessage() for r in caplog.records if r.name == sandbox_timing.__name__]
    assert not any(_MARKER in msg for msg in events)
    return events


@pytest.fixture
def timing_events(monkeypatch):
    # The process-wide privacy filter can mask even gateway-issued IDs before
    # caplog sees them. Check correlation at the emitter and privacy at both
    # boundaries without bypassing or modifying the production filter.
    events = []
    original = sandbox_timing.logger.log

    def capture(level, message, *args, **kwargs):
        events.append(message % args)
        original(level, message, *args, **kwargs)

    for name in ("info", "warning"):
        level = getattr(logging, name.upper())
        monkeypatch.setattr(
            sandbox_timing.logger,
            name,
            lambda message, *args, _level=level, **kw: capture(_level, message, *args, **kw),
        )
    yield events
    assert not any(_MARKER in msg for msg in events)


@pytest.mark.parametrize(
    ("phase", "outcome"),
    [
        ("lease", "timeout"),
        ("upstream_headers", "read_timeout"),
        ("upstream_headers", "protocol_error"),
        ("body", "read_timeout"),
        ("stream", "read_timeout"),
    ],
)
async def test_wake_and_midstream_failures_are_distinguishable(
    caplog, monkeypatch, phase, outcome, timing_events
):
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager, app = _gateway()
    lease = manager._leases[_MARKER]
    requests = []
    if phase == "lease":
        monkeypatch.setattr(
            manager, "ensure_owner_lease", AsyncMock(side_effect=TimeoutError(_MARKER))
        )

    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"event: start\n\n"
            raise httpx.ReadTimeout(_MARKER)

    async def send(request, **kwargs):
        requests.append(request.headers["x-request-id"])
        if outcome == "protocol_error":
            raise httpx.RemoteProtocolError(_MARKER)
        if phase == "upstream_headers":
            raise httpx.ReadTimeout(_MARKER)
        content = "text/event-stream" if phase == "stream" else "application/json"
        return httpx.Response(
            200, headers={"content-type": content}, stream=Broken(), request=request
        )

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://local"
        ) as client:
            if phase in {"body", "stream"}:
                with pytest.raises(httpx.ReadTimeout):
                    await client.post(_PATH, headers=_auth_header(), content=_MARKER)
            else:
                response = await client.post(
                    _PATH, content=_MARKER, headers={**_auth_header(), "X-Request-Id": _MARKER}
                )
                assert response.status_code == 503
                assert response.json()["code"] == "SANDBOX_WAKING"
                assert re.fullmatch("edge_[a-f0-9]{32}", response.headers["x-request-id"])
        assert len(requests) == (0 if phase == "lease" else 1)
        assert not lease.active_http_count
        (event,) = _events(caplog)
        assert f"phase={phase} outcome={outcome}" in event
        if requests:
            assert requests[0] in timing_events[0]
    finally:
        await manager.aclose()


async def test_parallel_requests_have_independent_storage_and_gateway_evidence(
    caplog, tmp_path, monkeypatch, timing_events
):
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager, app = _gateway()
    pod = FastAPI()
    pod.middleware("http")(observability_middleware)

    @pod.post("/api/one/pod/agent-chat")
    async def answer():
        rid = get_request_id()
        log = PodCommitLog(LocalObjectStore(str(tmp_path / rid)), secrets.token_bytes(32))
        await log.append("fixture", {"private": _MARKER})
        await log.replay()
        await log.replay_since()
        return {"observed": rid}

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=pod)) as upstream:
        monkeypatch.setattr(manager, "_get_proxy_http_client", lambda: upstream)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://local"
        ) as client:
            replies = await asyncio.gather(
                *(
                    client.post(
                        _PATH + "?secret=" + _MARKER,
                        headers={**_auth_header(), "x-request-id": _MARKER},
                        content=_MARKER,
                    )
                    for _ in range(3)
                )
            )
    ids = set()
    for response in replies:
        assert response.status_code == 200
        rid = response.headers["x-request-id"]
        assert re.fullmatch("edge_[0-9a-f]{32}", rid)
        assert response.json()["observed"] == rid
        ids.add(rid)
        items = [msg for msg in timing_events if rid in msg]
        assert sum("sandbox_edge.request" in msg for msg in items) == 1
        assert any("first_byte" in msg and "outcome=ok" in msg for msg in items)
        assert sum("phase=received " in msg for msg in items) == 1
        assert "phase=received " in items[0]
        assert any("append_committed" in msg for msg in items)
        assert any("replay_verified" in msg and "records=1" in msg for msg in items)
        assert any("replay_since_verified" in msg and "records=1" in msg for msg in items)
    assert len(ids) == 3
    assert len(_events(caplog)) == len(timing_events)
    start = len(_events(caplog))
    sandbox_timing.pod_phase("outside_request", 0)
    assert len(_events(caplog)) == start


@pytest.mark.parametrize("success", [True, False])
async def test_native_failure_never_reports_settled_session(caplog, success):
    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames

    async def fixture():
        yield Event(
            author="one",
            partial=True,
            content=types.Content(role="model", parts=[types.Part(text=_MARKER)]),
        )

    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    token = sandbox_timing.bind_pod_request("edge_" + secrets.token_hex(16))
    try:
        replies = [
            item
            async for item in native_chat_frames(
                fixture,
                owner_id="fixture-owner",
                conversation_id=_MARKER,
                require_access=AsyncMock(),
                settle=AsyncMock(side_effect=None if success else RuntimeError(_MARKER)),
            )
        ]
    finally:
        sandbox_timing.reset_pod_request(token)
    assert _MARKER.encode() in replies[0]
    assert (b"event: done" in replies[-1]) == success
    items = _events(caplog)
    assert sum("native_first_output" in item for item in items) == 1
    assert sum("native_session_settled" in item for item in items) == int(success)


async def test_relay_reports_only_a_first_frame_and_a_terminal(caplog):
    from hushh_mcp.services.puppy_broker import PuppyBroker

    broker = PuppyBroker()
    key = ("private-owner", "device")

    async def send(_frame):
        for kind in ["inference.delta", "inference.delta", "inference.done"]:
            await broker.deliver(key, {"requestId": _MARKER, "type": kind, "text": _MARKER})

    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    link = await broker.register(key, send=send, close=AsyncMock(), epoch=1)
    token = sandbox_timing.bind_pod_request("edge_" + secrets.token_hex(16))
    request = {
        "type": "inference.request",
        "requestId": _MARKER,
        "deviceId": "device",
        "model": "local",
    }
    try:
        responses = [item async for item in broker.dispatch(key, request)]
    finally:
        sandbox_timing.reset_pod_request(token)
        await broker.remove(key, link)
    assert len(responses) == 3
    items = _events(caplog)
    assert sum("relay_first_frame" in item for item in items) == 1
    assert sum("relay_finished" in item for item in items) == 1


async def test_cancelled_gateway_request_is_not_reported_complete(caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager, app = _gateway()
    lease = manager._leases[_MARKER]
    monkeypatch.setattr(
        manager._get_proxy_http_client(), "send", AsyncMock(side_effect=asyncio.CancelledError)
    )
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://local"
        ) as client:
            with pytest.raises(asyncio.CancelledError):
                await client.post(_PATH, headers=_auth_header())
        (event,) = _events(caplog)
        assert "outcome=cancelled" in event
        assert not lease.active_http_count
    finally:
        await manager.aclose()


_STARTED = b'event: start\ndata: {"sessionId":"s"}\n\n'
_RESTARTING = b'event: error\ndata: {"code":"SERVER_RESTARTING"}\n\n'


@pytest.mark.parametrize(
    ("chunks", "outcome"),
    [
        # 2026-12-18 UAT: a preempted pod closed the turn's stream cleanly with no
        # terminal event and the edge summarised it as outcome=ok status=200.
        ((_STARTED, b'event: message\ndata: {"t":1}\n\n'), "unterminated"),
        ((_STARTED, b"event: done\ndata: {}\n\n"), "ok"),
        ((_STARTED + b"event: do", b"ne\ndata: {}\n\n"), "ok"),  # Marker split by the relay.
        ((b'data: {"type":"RUN_STARTED"}\n\n', b'data: {"type":"RUN_FINISHED"}\n\n'), "ok"),
        ((b'data: {"type":"RUN_STARTED"}\n\n',), "unterminated"),
        ((_STARTED, _RESTARTING), "server_restarting"),
    ],
)
async def test_chat_stream_without_terminal_event_is_not_reported_ok(
    caplog, monkeypatch, chunks, outcome, timing_events
):
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager, app = _gateway()

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            for chunk in chunks:
                yield chunk

    async def send(request, **kwargs):
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"}, stream=Body(), request=request
        )

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://local"
        ) as client:
            response = await client.post(_PATH, headers=_auth_header(), content=_MARKER)
        assert response.status_code == 200
        assert response.content == b"".join(chunks)  # The relay itself is unchanged.
        (event,) = _events(caplog)
        assert f"route=chat phase=stream outcome={outcome} status=200" in event
    finally:
        await manager.aclose()


@pytest.mark.parametrize(
    ("case", "reason"),
    [
        ("busy", "owner_slots_full"),
        ("stopped", "pod_not_running"),
        ("waking", "pod_waking"),
        ("start_failed", "pod_start_failed"),
        ("agent_own_answer", "-"),
    ],
)
async def test_each_503_names_who_refused_and_why(caplog, monkeypatch, timing_events, case, reason):
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager, app = _gateway()
    path = _PATH
    if case == "busy":
        monkeypatch.setattr(edge, "OWNER_INFLIGHT_LIMIT", 0)
    elif case == "stopped":
        manager._leases.clear()
        path = f"/u/{_MARKER}/api/one/pod/connectors/drive"
    elif case in {"waking", "start_failed"}:
        error = TimeoutError(_MARKER) if case == "waking" else edge.SandboxActivationError(_MARKER)
        monkeypatch.setattr(manager, "ensure_owner_lease", AsyncMock(side_effect=error))

    async def send(request, **kwargs):
        return httpx.Response(503, json={"code": _MARKER}, request=request)

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://edge.test"
        ) as client:
            method = "GET" if case == "stopped" else "POST"
            response = await client.request(method, path, headers=_auth_header())
    finally:
        await manager.aclose()
    assert response.status_code == 503
    summary = [event for event in timing_events if "sandbox_edge.request" in event]
    assert len(summary) == 1
    assert summary[0].endswith(f" reason={reason}")
    _events(caplog)
