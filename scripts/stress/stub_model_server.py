#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Stubbed async HTTP/SSE + Live Voice WebSocket responder for scale stress testing.

Replays realistic Helium first-token latency, token chunk cadence, context-cache
hit metadata, configurable HTTP 429 burst injection, mid-stream disconnects,
Live Voice audio frames, single-flight owner lease tracking, and replica recycle
chaos with zero real Vertex AI spend and zero external email/Stripe/Plaid/FCM
side effects.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import random
import sys
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from aiohttp import WSMsgType, web

if str(Path(__file__).resolve().parents[2]) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.stress.safety_fence import (  # noqa: E402
    MAX_REAL_CANARY_RATIO,
    SafetyFenceViolation,
)

# Synthetic silent PCM16 20ms frame (16kHz mono = 640 bytes -> pre-encoded once).
_SILENT_PCM16_B64 = base64.b64encode(b"\x00" * 640).decode("ascii")

_SAMPLE_CHUNKS: tuple[str, ...] = (
    "Here is your concise update. ",
    "Active consent boundaries are verified and encrypted in your private vault. ",
    "Your scheduled tasks are staggered cleanly with zero duplicate leases. ",
    "All external notifications remain disabled during stress qualification. ",
    "Summary complete and ready for the next turn.",
)


@dataclass
class StubServerConfig:
    host: str = "127.0.0.1"
    port: int = 18080
    first_token_ms: float = 220.0
    first_token_jitter_ms: float = 60.0
    token_cadence_ms: float = 25.0
    tokens_per_turn: int = 16
    cold_wake_ms: float = 85.0
    warm_wake_ms: float = 8.0
    latency_scale: float = 1.0
    cache_hit_ratio: float = 0.85
    keepalive_interval_seconds: float = 15.0
    rate_limit_ratio: float = 0.0
    rate_limit_burst_every_s: float = 0.0
    rate_limit_burst_duration_s: float = 0.0
    retry_after_seconds: int = 1
    disconnect_ratio: float = 0.0
    voice_frame_interval_ms: float = 100.0
    voice_default_frames: int = 8
    real_canary_ratio: float = 0.0
    enable_real_canary: bool = False
    seed: int = 42

    def validate(self) -> None:
        if self.latency_scale <= 0.0:
            raise ValueError("latency_scale must be > 0")
        if not 0.0 <= self.cache_hit_ratio <= 1.0:
            raise ValueError("cache_hit_ratio must be in [0, 1]")
        if not 0.0 <= self.rate_limit_ratio <= 1.0:
            raise ValueError("rate_limit_ratio must be in [0, 1]")
        if not 0.0 <= self.disconnect_ratio <= 1.0:
            raise ValueError("disconnect_ratio must be in [0, 1]")
        if not 0.0 <= self.real_canary_ratio <= MAX_REAL_CANARY_RATIO:
            raise SafetyFenceViolation(
                f"real_canary_ratio={self.real_canary_ratio} outside [0.0, {MAX_REAL_CANARY_RATIO}]"
            )
        if self.real_canary_ratio > 0.0 and not self.enable_real_canary:
            raise SafetyFenceViolation(
                "real_canary_ratio > 0 requires explicit enable_real_canary=True"
            )


@dataclass
class OwnerLeaseState:
    owner_id: str
    lease_id: str
    pod_id: str
    replica_id: str
    created_at: float
    last_active_at: float
    active_streams: int = 0
    total_turns: int = 0


@dataclass
class StubRuntimeState:
    config: StubServerConfig
    started_at: float = field(default_factory=time.monotonic)
    replica_generation: int = 1
    replica_id: str = field(
        default_factory=lambda: f"stub-gw-r1-{uuid.uuid4().hex[:6]}"
    )
    draining_until: float = 0.0
    leases: dict[str, OwnerLeaseState] = field(default_factory=dict)
    owner_locks: dict[str, asyncio.Lock] = field(default_factory=dict)
    active_stream_count: int = 0
    peak_concurrent_streams: int = 0
    peak_active_leases: int = 0
    duplicate_leases_detected: int = 0
    total_requests: int = 0
    total_completed_turns: int = 0
    total_429_injected: int = 0
    total_disconnects_injected: int = 0
    total_voice_sessions: int = 0
    total_briefings_processed: int = 0
    total_cache_hits: int = 0
    total_real_canary_calls: int = 0
    blocked_external_side_effects: int = 0
    rng: random.Random = field(init=False)

    def __post_init__(self) -> None:
        self.rng = random.Random(self.config.seed)

    def is_draining(self) -> bool:
        return time.monotonic() < self.draining_until

    def should_inject_429(self, request: web.Request) -> bool:
        if request.headers.get("X-Stress-Inject-429", "").strip().lower() in {
            "1",
            "true",
            "yes",
        }:
            return True
        every = self.config.rate_limit_burst_every_s
        duration = self.config.rate_limit_burst_duration_s
        if every > 0.0 and duration > 0.0:
            elapsed = time.monotonic() - self.started_at
            if (elapsed % every) < duration:
                return True
        if self.config.rate_limit_ratio > 0.0:
            return self.rng.random() < self.config.rate_limit_ratio
        return False

    def should_inject_disconnect(self, request: web.Request) -> bool:
        if request.headers.get("X-Stress-Inject-Disconnect", "").strip().lower() in {
            "1",
            "true",
            "yes",
        }:
            return True
        if self.config.disconnect_ratio > 0.0:
            return self.rng.random() < self.config.disconnect_ratio
        return False

    def scaled_delay_s(self, base_ms: float, jitter_ms: float = 0.0) -> float:
        ms = base_ms
        if jitter_ms > 0.0:
            ms += self.rng.uniform(-jitter_ms, jitter_ms)
        ms = max(0.5, ms) * self.config.latency_scale
        return ms / 1000.0

    async def acquire_lease(self, owner_id: str) -> tuple[OwnerLeaseState, float, bool]:
        """Single-flight owner lease acquisition guaranteeing zero duplicate leases."""
        lock = self.owner_locks.setdefault(owner_id, asyncio.Lock())
        started = time.monotonic()
        async with lock:
            existing = self.leases.get(owner_id)
            cold = existing is None
            if existing is None:
                await asyncio.sleep(self.scaled_delay_s(self.config.cold_wake_ms, 15.0))
                lease = OwnerLeaseState(
                    owner_id=owner_id,
                    lease_id=f"lease-{owner_id}-g{self.replica_generation}-{uuid.uuid4().hex[:8]}",
                    pod_id=f"pod-{owner_id}-g{self.replica_generation}",
                    replica_id=self.replica_id,
                    created_at=time.monotonic(),
                    last_active_at=time.monotonic(),
                    active_streams=1,
                    total_turns=1,
                )
                self.leases[owner_id] = lease
                if len(self.leases) > self.peak_active_leases:
                    self.peak_active_leases = len(self.leases)
            else:
                await asyncio.sleep(self.scaled_delay_s(self.config.warm_wake_ms, 2.0))
                existing.active_streams += 1
                existing.total_turns += 1
                existing.last_active_at = time.monotonic()
                lease = existing
            self.active_stream_count += 1
            if self.active_stream_count > self.peak_concurrent_streams:
                self.peak_concurrent_streams = self.active_stream_count
            wake_ms = round((time.monotonic() - started) * 1000.0, 2)
            return lease, wake_ms, cold

    def release_stream(self, owner_id: str) -> None:
        lease = self.leases.get(owner_id)
        if lease is not None and lease.active_streams > 0:
            lease.active_streams -= 1
            lease.last_active_at = time.monotonic()
        if self.active_stream_count > 0:
            self.active_stream_count -= 1

    def trigger_replica_recycle(self, drain_seconds: float) -> dict[str, Any]:
        """Simulate a gateway replica recycle with bounded 503 drain window."""
        self.replica_generation += 1
        previous = self.replica_id
        self.replica_id = f"stub-gw-r{self.replica_generation}-{uuid.uuid4().hex[:6]}"
        self.draining_until = time.monotonic() + max(0.0, drain_seconds)
        retired_leases = len(self.leases)
        # Cleanly retire old gateway's cached leases without spawning duplicate pods.
        self.leases.clear()
        return {
            "previous_replica_id": previous,
            "new_replica_id": self.replica_id,
            "replica_generation": self.replica_generation,
            "drain_seconds": drain_seconds,
            "retired_leases": retired_leases,
        }


def _extract_owner_id(request: web.Request, body: dict[str, Any] | None = None) -> str:
    owner = request.match_info.get("owner_id") or request.headers.get(
        "X-Stress-Owner-Id"
    )
    if owner:
        return owner.strip()
    if body:
        thread_id = str(body.get("threadId") or "")
        if thread_id:
            return f"owner-{thread_id[:24]}"
    return "stress-owner-default"


def _sse_frame(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n".encode("utf-8")


STATE_KEY: web.AppKey[StubRuntimeState] = web.AppKey("state", StubRuntimeState)


async def _handle_health(request: web.Request) -> web.Response:
    state = request.app[STATE_KEY]
    if state.is_draining():
        return web.json_response(
            {
                "status": "draining",
                "replica_id": state.replica_id,
                "replica_generation": state.replica_generation,
            },
            status=503,
            headers={"Retry-After": "1"},
        )
    return web.json_response(
        {
            "status": "ok",
            "mode": "stub_stress_responder",
            "replica_id": state.replica_id,
            "replica_generation": state.replica_generation,
            "active_leases": len(state.leases),
            "active_streams": state.active_stream_count,
            "duplicate_leases_detected": state.duplicate_leases_detected,
            "external_side_effects_disabled": True,
            "real_canary_ratio": state.config.real_canary_ratio,
        }
    )


async def _handle_agui_chat(request: web.Request) -> web.StreamResponse:
    state = request.app[STATE_KEY]
    state.total_requests += 1
    if state.is_draining():
        return web.json_response(
            {"error": "gateway_replica_recycling", "replica_id": state.replica_id},
            status=503,
            headers={"Retry-After": "1"},
        )
    if state.should_inject_429(request):
        state.total_429_injected += 1
        return web.json_response(
            {
                "error": "rate_limit_exceeded",
                "code": "STRESS_INJECTED_429",
                "retry_after_seconds": state.config.retry_after_seconds,
            },
            status=429,
            headers={"Retry-After": str(state.config.retry_after_seconds)},
        )

    try:
        body = await request.json()
        if not isinstance(body, dict):
            body = {}
    except Exception:
        body = {}

    owner_id = _extract_owner_id(request, body)
    thread_id = str(body.get("threadId") or f"thread-{owner_id}")
    run_id = str(body.get("runId") or f"run-{uuid.uuid4().hex[:12]}")
    forwarded = (
        body.get("forwardedProps")
        if isinstance(body.get("forwardedProps"), dict)
        else {}
    )
    stress_profile = (
        forwarded.get("stressProfile")
        if isinstance(forwarded.get("stressProfile"), dict)
        else {}
    )

    hold_seconds = float(
        request.headers.get("X-Stress-Hold-Seconds")
        or stress_profile.get("holdSeconds")
        or 0.0
    )
    tokens_requested = int(stress_profile.get("tokens") or state.config.tokens_per_turn)
    tokens_requested = max(2, min(tokens_requested, 512))
    keepalive_s = float(
        stress_profile.get("keepaliveSeconds")
        or state.config.keepalive_interval_seconds
    )
    keepalive_s = max(0.05, keepalive_s)
    inject_disconnect = state.should_inject_disconnect(request)

    lease, wake_ms, cold_wake = await state.acquire_lease(owner_id)
    cache_hit = state.rng.random() < state.config.cache_hit_ratio
    if cache_hit:
        state.total_cache_hits += 1
    is_canary = (
        state.config.enable_real_canary
        and state.config.real_canary_ratio > 0.0
        and state.rng.random() < state.config.real_canary_ratio
    )
    if is_canary:
        state.total_real_canary_calls += 1

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Stress-Owner-Id": owner_id,
            "X-Stress-Lease-Id": lease.lease_id,
            "X-Stress-Pod-Id": lease.pod_id,
            "X-Stress-Replica-Id": state.replica_id,
            "X-Stress-Wake-Ms": str(wake_ms),
            "X-Stress-External-Side-Effects": "disabled",
        },
    )
    await response.prepare(request)
    stream_started = time.monotonic()
    message_id = f"msg-{uuid.uuid4().hex[:12]}"

    try:
        await response.write(
            _sse_frame(
                {
                    "type": "RUN_STARTED",
                    "threadId": thread_id,
                    "runId": run_id,
                    "ownerId": owner_id,
                    "leaseId": lease.lease_id,
                    "podId": lease.pod_id,
                    "replicaId": state.replica_id,
                    "coldWake": cold_wake,
                    "wakeMs": wake_ms,
                    "contextCacheHit": cache_hit,
                    "model": "helium-stub",
                    "realCanary": is_canary,
                    "externalSideEffectsDisabled": True,
                }
            )
        )

        # Realistic Helium TTFT delay before first content token.
        await asyncio.sleep(
            state.scaled_delay_s(
                state.config.first_token_ms, state.config.first_token_jitter_ms
            )
        )
        await response.write(
            _sse_frame(
                {
                    "type": "TEXT_MESSAGE_START",
                    "messageId": message_id,
                    "role": "assistant",
                }
            )
        )

        token_delay_s = state.scaled_delay_s(state.config.token_cadence_ms, 5.0)
        chunks_emitted = 0
        for idx in range(tokens_requested):
            if state.is_draining():
                await response.write(
                    _sse_frame(
                        {
                            "type": "RUN_ERROR",
                            "threadId": thread_id,
                            "runId": run_id,
                            "code": "GATEWAY_REPLICA_DRAINING",
                            "message": "Replica recycled during stream.",
                        }
                    )
                )
                return response
            if inject_disconnect and idx == max(1, tokens_requested // 2):
                state.total_disconnects_injected += 1
                # Drop transport abruptly without emitting RUN_FINISHED to simulate mid-stream cut.
                if request.transport is not None:
                    request.transport.close()
                return response

            chunk_text = _SAMPLE_CHUNKS[idx % len(_SAMPLE_CHUNKS)]
            await response.write(
                _sse_frame(
                    {
                        "type": "TEXT_MESSAGE_CONTENT",
                        "messageId": message_id,
                        "delta": chunk_text,
                        "tokenIndex": idx,
                    }
                )
            )
            chunks_emitted += 1
            if idx + 1 < tokens_requested:
                await asyncio.sleep(token_delay_s)

        # Optional long-stream hold for Scenario C (>120s / >240s LB survival proof).
        if hold_seconds > 0.0:
            hold_deadline = stream_started + hold_seconds
            keepalive_seq = 0
            while True:
                remaining = hold_deadline - time.monotonic()
                if remaining <= 0.0:
                    break
                if state.is_draining():
                    await response.write(
                        _sse_frame(
                            {
                                "type": "RUN_ERROR",
                                "threadId": thread_id,
                                "runId": run_id,
                                "code": "GATEWAY_REPLICA_DRAINING",
                            }
                        )
                    )
                    return response
                sleep_slice = min(keepalive_s, remaining)
                await asyncio.sleep(sleep_slice)
                keepalive_seq += 1
                await response.write(
                    f": keepalive seq={keepalive_seq}\n\n".encode("utf-8")
                )
                await response.write(
                    _sse_frame(
                        {
                            "type": "TEXT_MESSAGE_CONTENT",
                            "messageId": message_id,
                            "delta": f"[hb:{keepalive_seq}] ",
                            "keepaliveSeq": keepalive_seq,
                        }
                    )
                )

        await response.write(
            _sse_frame({"type": "TEXT_MESSAGE_END", "messageId": message_id})
        )
        prompt_tokens = 2400
        cached_tokens = 2100 if cache_hit else 0
        await response.write(
            _sse_frame(
                {
                    "type": "RUN_FINISHED",
                    "threadId": thread_id,
                    "runId": run_id,
                    "leaseId": lease.lease_id,
                    "podId": lease.pod_id,
                    "replicaId": state.replica_id,
                    "usage": {
                        "promptTokens": prompt_tokens,
                        "cachedTokens": cached_tokens,
                        "completionTokens": chunks_emitted,
                        "contextCacheHit": cache_hit,
                        "realCanary": is_canary,
                        "estimatedModelCostUsd": 0.0005 if is_canary else 0.0,
                    },
                }
            )
        )
        state.total_completed_turns += 1
        await response.write_eof()
        return response
    except (ConnectionResetError, asyncio.CancelledError):
        return response
    finally:
        state.release_stream(owner_id)


async def _handle_vertex_or_openai_stream(request: web.Request) -> web.StreamResponse:
    """Upstream model-proxy compatible SSE stub for zero-Vertex-spend stress backends."""
    state = request.app[STATE_KEY]
    state.total_requests += 1
    if state.should_inject_429(request):
        state.total_429_injected += 1
        return web.json_response(
            {
                "error": {
                    "code": 429,
                    "message": "stress_injected_429",
                    "status": "RESOURCE_EXHAUSTED",
                }
            },
            status=429,
            headers={"Retry-After": str(state.config.retry_after_seconds)},
        )

    is_vertex = ":streamGenerateContent" in request.path
    cache_hit = state.rng.random() < state.config.cache_hit_ratio
    if cache_hit:
        state.total_cache_hits += 1

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Stress-Stub-Responder": "helium-stub",
        },
    )
    await response.prepare(request)
    await asyncio.sleep(
        state.scaled_delay_s(
            state.config.first_token_ms, state.config.first_token_jitter_ms
        )
    )
    token_delay_s = state.scaled_delay_s(state.config.token_cadence_ms, 4.0)
    for idx in range(min(state.config.tokens_per_turn, 12)):
        text = _SAMPLE_CHUNKS[idx % len(_SAMPLE_CHUNKS)]
        if is_vertex:
            frame = {
                "candidates": [
                    {
                        "content": {"role": "model", "parts": [{"text": text}]},
                        "finishReason": "STOP"
                        if idx == min(state.config.tokens_per_turn, 12) - 1
                        else None,
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 2400,
                    "cachedContentTokenCount": 2100 if cache_hit else 0,
                    "candidatesTokenCount": idx + 1,
                },
            }
        else:
            frame = {
                "id": f"chatcmpl-stress-{idx}",
                "object": "chat.completion.chunk",
                "choices": [
                    {"index": 0, "delta": {"content": text}, "finish_reason": None}
                ],
                "usage": {
                    "prompt_tokens": 2400,
                    "cached_tokens": 2100 if cache_hit else 0,
                },
            }
        await response.write(_sse_frame(frame))
        await asyncio.sleep(token_delay_s)
    if not is_vertex:
        await response.write(b"data: [DONE]\n\n")
    state.total_completed_turns += 1
    await response.write_eof()
    return response


async def _handle_live_voice_ws(request: web.Request) -> web.StreamResponse:
    """Bidirectional Live Voice WebSocket stub streaming synthetic PCM16 frames."""
    state = request.app[STATE_KEY]
    state.total_requests += 1
    if state.is_draining():
        return web.json_response(
            {"error": "gateway_replica_recycling"},
            status=503,
            headers={"Retry-After": "1"},
        )
    if state.should_inject_429(request):
        state.total_429_injected += 1
        return web.json_response(
            {"error": "rate_limit_exceeded"},
            status=429,
            headers={"Retry-After": str(state.config.retry_after_seconds)},
        )

    owner_id = _extract_owner_id(request)
    hold_seconds = float(
        request.query.get("hold_seconds")
        or request.headers.get("X-Stress-Hold-Seconds")
        or 0.0
    )
    frame_interval_s = max(
        0.02,
        float(
            request.query.get("frame_interval_ms")
            or state.config.voice_frame_interval_ms
        )
        * state.config.latency_scale
        / 1000.0,
    )
    inject_disconnect = state.should_inject_disconnect(request)

    lease, wake_ms, cold_wake = await state.acquire_lease(owner_id)
    ws = web.WebSocketResponse(heartbeat=20.0)
    await ws.prepare(request)
    state.total_voice_sessions += 1
    started = time.monotonic()

    try:
        await ws.send_json(
            {
                "type": "session.ready",
                "ownerId": owner_id,
                "leaseId": lease.lease_id,
                "podId": lease.pod_id,
                "replicaId": state.replica_id,
                "coldWake": cold_wake,
                "wakeMs": wake_ms,
                "model": "helium-live-voice-stub",
                "externalSideEffectsDisabled": True,
            }
        )

        # Wait briefly for an optional client setup frame without blocking forever.
        try:
            first_msg = await asyncio.wait_for(ws.receive(), timeout=0.5)
            if first_msg.type == WSMsgType.TEXT:
                try:
                    parsed = json.loads(first_msg.data)
                    if isinstance(parsed, dict) and parsed.get("holdSeconds"):
                        hold_seconds = float(parsed["holdSeconds"])
                except json.JSONDecodeError:
                    pass
        except asyncio.TimeoutError:
            pass

        if hold_seconds > 0.0:
            deadline = started + hold_seconds
            seq = 0
            while time.monotonic() < deadline and not ws.closed:
                if state.is_draining():
                    await ws.close(code=1012, message=b"replica_recycling")
                    return ws
                if inject_disconnect and seq >= 2:
                    state.total_disconnects_injected += 1
                    await ws.close(code=1011, message=b"stress_injected_disconnect")
                    return ws
                seq += 1
                await ws.send_json(
                    {
                        "type": "audio.chunk",
                        "seq": seq,
                        "ts_ms": int(time.time() * 1000),
                        "pcm16_b64": _SILENT_PCM16_B64,
                        "leaseId": lease.lease_id,
                    }
                )
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    break
                await asyncio.sleep(min(frame_interval_s, remaining))
        else:
            for seq in range(1, state.config.voice_default_frames + 1):
                if ws.closed:
                    break
                if inject_disconnect and seq == max(
                    2, state.config.voice_default_frames // 2
                ):
                    state.total_disconnects_injected += 1
                    await ws.close(code=1011, message=b"stress_injected_disconnect")
                    return ws
                await ws.send_json(
                    {
                        "type": "audio.chunk",
                        "seq": seq,
                        "ts_ms": int(time.time() * 1000),
                        "pcm16_b64": _SILENT_PCM16_B64,
                        "leaseId": lease.lease_id,
                    }
                )
                await asyncio.sleep(frame_interval_s)

        if not ws.closed:
            await ws.send_json(
                {
                    "type": "session.closed",
                    "ownerId": owner_id,
                    "leaseId": lease.lease_id,
                    "elapsedSeconds": round(time.monotonic() - started, 3),
                }
            )
            await ws.close(code=1000, message=b"completed")
        return ws
    except (ConnectionResetError, asyncio.CancelledError):
        return ws
    finally:
        state.release_stream(owner_id)


async def _handle_schedule_briefing(request: web.Request) -> web.Response:
    """Scenario B receiver for 8 AM scheduled briefing fan-out with queue-age metrics."""
    state = request.app[STATE_KEY]
    state.total_requests += 1
    received_epoch_ms = int(time.time() * 1000)
    if state.is_draining():
        return web.json_response(
            {"error": "gateway_replica_recycling"},
            status=503,
            headers={"Retry-After": "1"},
        )
    if state.should_inject_429(request):
        state.total_429_injected += 1
        return web.json_response(
            {"error": "rate_limit_exceeded"},
            status=429,
            headers={"Retry-After": str(state.config.retry_after_seconds)},
        )

    try:
        body = await request.json()
        if not isinstance(body, dict):
            body = {}
    except Exception:
        body = {}

    owner_id = _extract_owner_id(request, body)
    scheduled_at_ms = int(body.get("scheduledAtMs") or received_epoch_ms)
    queue_age_ms = max(0.0, float(received_epoch_ms - scheduled_at_ms))

    lease, wake_ms, cold_wake = await state.acquire_lease(owner_id)
    try:
        # Simulate brief briefing generation work without external email/push sends.
        await asyncio.sleep(
            state.scaled_delay_s(state.config.first_token_ms * 0.5, 20.0)
        )
        state.total_briefings_processed += 1
        return web.json_response(
            {
                "status": "completed",
                "taskId": body.get("taskId") or f"briefing-{owner_id}",
                "ownerId": owner_id,
                "leaseId": lease.lease_id,
                "podId": lease.pod_id,
                "replicaId": state.replica_id,
                "coldWake": cold_wake,
                "wakeMs": wake_ms,
                "queueAgeMs": round(queue_age_ms, 2),
                "externalSideEffectsDisabled": True,
            }
        )
    finally:
        state.release_stream(owner_id)


async def _handle_chaos_recycle(request: web.Request) -> web.Response:
    state = request.app[STATE_KEY]
    try:
        body = await request.json()
        if not isinstance(body, dict):
            body = {}
    except Exception:
        body = {}
    drain_seconds = float(body.get("drainSeconds", 0.4))
    drain_seconds = max(0.0, min(drain_seconds, 30.0))
    info = state.trigger_replica_recycle(drain_seconds)
    return web.json_response({"status": "recycling", **info})


async def _handle_leases(request: web.Request) -> web.Response:
    state = request.app[STATE_KEY]
    return web.json_response(
        {
            "replica_id": state.replica_id,
            "replica_generation": state.replica_generation,
            "active_lease_count": len(state.leases),
            "peak_active_leases": state.peak_active_leases,
            "duplicate_leases_detected": state.duplicate_leases_detected,
            "leases": {
                owner_id: {
                    "lease_id": lease.lease_id,
                    "pod_id": lease.pod_id,
                    "active_streams": lease.active_streams,
                    "total_turns": lease.total_turns,
                }
                for owner_id, lease in state.leases.items()
            },
        }
    )


async def _handle_metrics(request: web.Request) -> web.Response:
    state = request.app[STATE_KEY]
    return web.json_response(
        {
            "replica_id": state.replica_id,
            "replica_generation": state.replica_generation,
            "uptime_seconds": round(time.monotonic() - state.started_at, 2),
            "active_streams": state.active_stream_count,
            "peak_concurrent_streams": state.peak_concurrent_streams,
            "active_leases": len(state.leases),
            "peak_active_leases": state.peak_active_leases,
            "duplicate_leases_detected": state.duplicate_leases_detected,
            "total_requests": state.total_requests,
            "total_completed_turns": state.total_completed_turns,
            "total_429_injected": state.total_429_injected,
            "total_disconnects_injected": state.total_disconnects_injected,
            "total_voice_sessions": state.total_voice_sessions,
            "total_briefings_processed": state.total_briefings_processed,
            "total_cache_hits": state.total_cache_hits,
            "total_real_canary_calls": state.total_real_canary_calls,
            "blocked_external_side_effects": state.blocked_external_side_effects,
            "external_side_effects_disabled": True,
        }
    )


async def _handle_reset(request: web.Request) -> web.Response:
    state = request.app[STATE_KEY]
    state.leases.clear()
    state.owner_locks.clear()
    state.active_stream_count = 0
    state.peak_concurrent_streams = 0
    state.peak_active_leases = 0
    state.duplicate_leases_detected = 0
    state.total_requests = 0
    state.total_completed_turns = 0
    state.total_429_injected = 0
    state.total_disconnects_injected = 0
    state.total_voice_sessions = 0
    state.total_briefings_processed = 0
    state.total_cache_hits = 0
    state.total_real_canary_calls = 0
    state.blocked_external_side_effects = 0
    state.draining_until = 0.0
    return web.json_response({"status": "reset"})


async def _handle_blocked_external_effect(request: web.Request) -> web.Response:
    """Explicit safety sink verifying zero real email/Stripe/Plaid/FCM side effects."""
    state = request.app[STATE_KEY]
    state.blocked_external_side_effects += 1
    return web.json_response(
        {
            "status": "blocked",
            "reason": "external_side_effects_disabled_in_stress_mode",
            "blocked_count": state.blocked_external_side_effects,
        },
        status=202,
    )


def create_stub_app(config: StubServerConfig | None = None) -> web.Application:
    cfg = config or StubServerConfig()
    cfg.validate()
    app = web.Application()
    app[STATE_KEY] = StubRuntimeState(config=cfg)
    app.router.add_get("/health", _handle_health)
    app.router.add_get("/health/ready", _handle_health)
    app.router.add_post("/api/one/agent-chat", _handle_agui_chat)
    app.router.add_post("/u/{owner_id}/api/one/pod/agent-chat", _handle_agui_chat)
    app.router.add_post(
        "/v1/models/{model}:streamGenerateContent", _handle_vertex_or_openai_stream
    )
    app.router.add_post("/v1/chat/completions", _handle_vertex_or_openai_stream)
    app.router.add_get("/api/one/voice/live", _handle_live_voice_ws)
    app.router.add_get("/u/{owner_id}/api/one/voice/live", _handle_live_voice_ws)
    app.router.add_post(
        "/u/{owner_id}/api/one/pod/tasks/worker", _handle_schedule_briefing
    )
    app.router.add_post("/api/one/schedules/dispatch", _handle_schedule_briefing)
    app.router.add_post("/_stress/chaos/recycle", _handle_chaos_recycle)
    app.router.add_get("/_stress/leases", _handle_leases)
    app.router.add_get("/_stress/metrics", _handle_metrics)
    app.router.add_post("/_stress/reset", _handle_reset)
    app.router.add_post(
        "/_stress/sink/external-effect", _handle_blocked_external_effect
    )
    return app


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--first-token-ms", type=float, default=220.0)
    parser.add_argument("--first-token-jitter-ms", type=float, default=60.0)
    parser.add_argument("--token-cadence-ms", type=float, default=25.0)
    parser.add_argument("--tokens-per-turn", type=int, default=16)
    parser.add_argument("--cold-wake-ms", type=float, default=85.0)
    parser.add_argument("--warm-wake-ms", type=float, default=8.0)
    parser.add_argument("--latency-scale", type=float, default=1.0)
    parser.add_argument("--cache-hit-ratio", type=float, default=0.85)
    parser.add_argument("--keepalive-interval-seconds", type=float, default=15.0)
    parser.add_argument("--rate-limit-ratio", type=float, default=0.0)
    parser.add_argument("--rate-limit-burst-every-s", type=float, default=0.0)
    parser.add_argument("--rate-limit-burst-duration-s", type=float, default=0.0)
    parser.add_argument("--disconnect-ratio", type=float, default=0.0)
    parser.add_argument("--real-canary-ratio", type=float, default=0.0)
    parser.add_argument("--enable-real-canary", action="store_true")
    parser.add_argument("--seed", type=int, default=42)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    config = StubServerConfig(
        host=args.host,
        port=args.port,
        first_token_ms=args.first_token_ms,
        first_token_jitter_ms=args.first_token_jitter_ms,
        token_cadence_ms=args.token_cadence_ms,
        tokens_per_turn=args.tokens_per_turn,
        cold_wake_ms=args.cold_wake_ms,
        warm_wake_ms=args.warm_wake_ms,
        latency_scale=args.latency_scale,
        cache_hit_ratio=args.cache_hit_ratio,
        keepalive_interval_seconds=args.keepalive_interval_seconds,
        rate_limit_ratio=args.rate_limit_ratio,
        rate_limit_burst_every_s=args.rate_limit_burst_every_s,
        rate_limit_burst_duration_s=args.rate_limit_burst_duration_s,
        disconnect_ratio=args.disconnect_ratio,
        real_canary_ratio=args.real_canary_ratio,
        enable_real_canary=args.enable_real_canary,
        seed=args.seed,
    )
    try:
        app = create_stub_app(config)
    except (SafetyFenceViolation, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    print(
        f"Starting Hussh stubbed stress responder on http://{config.host}:{config.port} "
        f"(real_canary_ratio={config.real_canary_ratio}, external_side_effects=disabled)"
    )
    web.run_app(app, host=config.host, port=config.port, print=None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
