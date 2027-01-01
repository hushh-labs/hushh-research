# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Stateless per-owner TLS Edge Gateway for disposable GKE sandboxes (#9744)."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import inspect
import json
import logging
import os
import re
import secrets
import time
import urllib.parse
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

import httpx
import websockets
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.types import Receive, Scope, Send
from websockets.exceptions import ConnectionClosed, InvalidStatus

from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import (
    DEFAULT_SENTINEL_CONTROL_PORT,
    DEFAULT_SENTINEL_NAMESPACE,
    DEFAULT_SENTINEL_SERVICE_NAME,
    ClaimedSandboxEndpoint,
    LiveK8sSandboxClaimClient,
    SandboxClaimAlreadyExistsError,
    SandboxClaimCleanupPending,
    SandboxClaimPort,
    SentinelControlClient,
)
from hushh_mcp.services.agent_sandbox.lease_store import (
    InMemorySandboxLeaseStore,
    LeaseGenerationFencedError,
    SandboxLeaseStore,
    StoredOwnerLease,
    create_sandbox_lease_store_from_env,
)
from hushh_mcp.services.http_security_headers import create_hardened_edge_gateway
from hushh_mcp.services.sandbox_timing import (
    CHAT_STREAM_SUBPATH,
    ChatStreamTerminalWatch,
    EdgeRequestTiming,
    edge_failure,
    edge_phase,
    edge_refused,
)

logger = logging.getLogger(__name__)

# Pod routes that read a private agent's Meet and Drive files (see ONE_PRIVATE_MEETING_FILES_ENABLED).
_PRIVATE_MEETING_FILE_DOORS = "api/one/pod/calendar/meetings/"

SANDBOX_INTERNAL_PATH_FORBIDDEN = "SANDBOX_INTERNAL_PATH_FORBIDDEN"
SANDBOX_OWNER_ID_INVALID = "SANDBOX_OWNER_ID_INVALID"
SANDBOX_CALLER_UNAUTHORIZED = "SANDBOX_CALLER_UNAUTHORIZED"
SANDBOX_OWNER_MISMATCH = "SANDBOX_OWNER_MISMATCH"
SANDBOX_WAKING_CODE = "SANDBOX_WAKING"
SANDBOX_HYDRATION_FAILED_CODE = "SANDBOX_HYDRATION_FAILED"
SANDBOX_EDGE_PLACEMENT_TS_HEADER = "x-hussh-sandbox-edge-ts"
SANDBOX_EDGE_PLACEMENT_SIG_HEADER = "x-hussh-sandbox-edge-sig"
_OWNER_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,128}$")
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_EDGE_JWT_OWNER_RE = re.compile(r"/u/([a-zA-Z0-9_-]{1,128})(?:/|$)")
_EDGE_PUBLIC_HEALTH_PATHS = frozenset({"health", "health/ready"})
_EDGE_SESSION_CHALLENGE_PATH = "api/one/pod/session/challenge"
_EDGE_SESSION_ADMIT_PATH = "api/one/pod/session/admit"
_EDGE_HANDSHAKE_MAX_BODY_BYTES = 64 * 1024
_EDGE_CLOCK_SKEW_S = 30
_POD_IDENTITY_SALT = b"hussh-sandbox-pod-identity-v1"
_EDGE_PLACEMENT_SIG_CONTEXT = b"hussh-sandbox-edge-placement-v1"
_EDGE_PLACEMENT_WINDOW_SECONDS = 60
_TERMINAL_HEALTH_STATUSES = frozenset(
    {"hydration_failed", "storage_unavailable", "error", "failed", "unhealthy"}
)

# Per-owner bulkhead (#9744 decision record, rule 1). The edge is one Cloud Run instance with
# 80 request slots. On 2026-12-16 one owner's hung requests filled all 80 and every other
# owner got 429s. No owner may hold more than this many proxied HTTP requests at once; the
# next one waits briefly, then is refused with a retryable "waking" answer the app already handles.
OWNER_INFLIGHT_LIMIT = 8
# Slots only person-driven requests (chat, wake, actions) may use, so background reads can
# never take an owner's last slots away from a chat turn.
OWNER_RESERVED_INTERACTIVE_SLOTS = 2
# Opening One or Calendar sends a short burst of reads, and most slots free within a second.
# A request that finds the owner full waits this long for one before the "busy" answer. Only a
# few may wait, so one owner can still never hold more than a small share of the instance.
OWNER_SLOT_WAIT_S = 1.0
OWNER_SLOT_WAITERS_LIMIT = 4
# Background reads answer in milliseconds from a running agent. A stuck agent must not hold
# a slot for the 240 s chat stream deadline.
BACKGROUND_READ_TIMEOUT_S = 20.0
# Cloud Run does not tell an HTTP/1.1 container that the caller left, so a closed tab would hold
# its slot until the request deadline (1000 s).
CHAT_EVENTS_MAX_STREAM_S = 60.0
SANDBOX_OWNER_BUSY_CODE = "SANDBOX_OWNER_BUSY"
SANDBOX_NOT_RUNNING_CODE = "SANDBOX_NOT_RUNNING"
ONE_HIGH_DEMAND_CODE = "ONE_HIGH_DEMAND"
_OWNER_BUSY_RETRY_AFTER_S = 2
_NOT_RUNNING_RETRY_AFTER_S = 10
DEFAULT_HIGH_DEMAND_RETRY_AFTER_S = 5
ONE_HIGH_DEMAND_MESSAGE = (
    "One is helping a lot of people right now. Your workspace is safe, "
    "and you can try again in a few seconds."
)

# Decoupled K8s SandboxClaim safety TTL floor: always strictly greater than the
# 1000s Cloud Run / scheduled-worker socket deadline even when idle_timeout_s is 300s.
DEFAULT_CLAIM_SAFETY_TTL_S = 1800
MIN_CLAIM_SAFETY_TTL_S = 1200

# Gateway-wide concurrency ceiling (leaves safe headroom below Cloud Run --concurrency=80
# for health checks, admin teardown, and graceful draining).
DEFAULT_GATEWAY_MAX_CONCURRENT_REQUESTS = 72
DEFAULT_GATEWAY_MAX_CONCURRENT_WAKES = 48


@dataclass(frozen=True)
class BackgroundRoute:
    """A read the app makes on its own, not because the person asked (rule 2).

    It never starts or keeps awake a private agent: on a stopped agent the edge answers
    "not running" without claiming a pod, and on a running agent it does not reset the idle
    timer. ``read_timeout_s`` of ``None`` keeps the normal stream deadline.
    ``max_stream_s`` ends a stream the app reopens by itself.
    """

    method: str
    path: re.Pattern[str]
    read_timeout_s: float | None
    max_stream_s: float | None = None


# The one explicit set, matched on method and the path under /u/{owner}/. Everything else is
# interactive and keeps today's behaviour. Callers (hushh-webapp):
#   live/readiness  lib/one-voice/readiness.tsx, polled for the voice button
#   goals-plan      lib/services/pod-goals-plan-sync.ts, base read before a sync
#   connectors      lib/services/private-google-connections.ts; on "waking" the app itself
#                   asks POST /api/one/pod/wake, the explicit door, before reading again
#   followups/brief lib/services/mail-followups-service.ts, same explicit-wake reader; it
#                   streams without a heartbeat, so it keeps the stream deadline
#   read-only       Google queries use cached credentials on an already-running pod
#   chat events     lib/services/pod-chat-live-mirror.ts, held open by every signed-in device
BACKGROUND_ROUTES: tuple[BackgroundRoute, ...] = (
    BackgroundRoute("GET", re.compile(r"api/one/pod/live/readiness"), BACKGROUND_READ_TIMEOUT_S),
    BackgroundRoute("GET", re.compile(r"api/one/pod/goals-plan"), BACKGROUND_READ_TIMEOUT_S),
    BackgroundRoute("GET", re.compile(r"api/one/pod/feed/for-you"), BACKGROUND_READ_TIMEOUT_S),
    BackgroundRoute(
        "GET",
        re.compile(r"api/one/pod/connectors/(?:gmail|drive|contacts)(?:/accounts)?"),
        BACKGROUND_READ_TIMEOUT_S,
    ),
    BackgroundRoute("POST", re.compile(r"api/one/pod/gmail/followups/brief"), None),
    BackgroundRoute(
        "GET", re.compile(r"api/one/pod/agent-chat/events"), None, CHAT_EVENTS_MAX_STREAM_S
    ),
    BackgroundRoute(
        "POST",
        re.compile(r"api/one/pod/read-only/calendar/(?:events|schedule/(?:today|availability))"),
        BACKGROUND_READ_TIMEOUT_S,
    ),
    BackgroundRoute(
        "POST",
        re.compile(r"api/one/pod/read-only/gmail/followups/(?:account|inbox)"),
        BACKGROUND_READ_TIMEOUT_S,
    ),
)


def background_route(method: str, subpath: str) -> BackgroundRoute | None:
    """Return the background route a request matches, or ``None`` for interactive work."""
    clean_method = str(method or "").upper()
    clean_path = str(subpath or "").strip("/")
    for route in BACKGROUND_ROUTES:
        if route.method == clean_method and route.path.fullmatch(clean_path):
            return route
    return None


class OwnerSlot:
    """One admitted request in an owner's bulkhead. ``release`` is idempotent."""

    __slots__ = ("_manager", "_owner", "_released")

    def __init__(self, manager: SandboxEdgeGatewayManager, owner: str) -> None:
        self._manager = manager
        self._owner = owner
        self._released = False

    def release(self) -> None:
        if self._released:
            return
        self._released = True
        self._manager._release_owner_slot(self._owner)


class GatewayAdmissionSlot:
    """One admitted request against the gateway replica's global concurrency ceiling."""

    __slots__ = ("_manager", "_released")

    def __init__(self, manager: SandboxEdgeGatewayManager) -> None:
        self._manager = manager
        self._released = False

    def release(self) -> None:
        if self._released:
            return
        self._released = True
        self._manager._release_gateway_slot()


class GatewayHighDemandError(RuntimeError):
    """Typed admission refusal when gateway concurrency or wake backlog hits ceiling."""

    def __init__(
        self,
        *,
        retry_after_seconds: int = DEFAULT_HIGH_DEMAND_RETRY_AFTER_S,
        queue_hint: dict[str, Any] | None = None,
        message: str = ONE_HIGH_DEMAND_MESSAGE,
    ) -> None:
        self.code = ONE_HIGH_DEMAND_CODE
        self.retry_after_seconds = max(1, int(retry_after_seconds))
        self.queue_hint = dict(queue_hint or {"state": "high_demand", "retryable": True})
        self.user_message = message
        super().__init__(message)


class SandboxActivationError(RuntimeError):
    """Non-transient activation or memory-hydration failure that must fail fast."""

    def __init__(
        self,
        message: str,
        *,
        code: str = SANDBOX_HYDRATION_FAILED_CODE,
        phase: str = "unlocking",
    ) -> None:
        super().__init__(message)
        self.code = code
        self.phase = phase


class SandboxStandbyUnreachableError(RuntimeError):
    """Claimed standby pod vanished or refused TCP before accepting lease activation."""


def sign_sandbox_edge_placement_headers(
    master_seed: bytes,
    hushh_id: str,
    *,
    now_s: int | None = None,
) -> dict[str, str]:
    """Mint short-lived Edge-to-Hub HMAC headers to resolve an owner's placement_epoch."""
    clean_id = str(hushh_id or "").strip()
    if not _OWNER_ID_RE.fullmatch(clean_id):
        raise ValueError(f"{SANDBOX_OWNER_ID_INVALID}: invalid owner identifier")
    if len(master_seed) < 32:
        raise ValueError("Edge gateway master seed must be at least 32 bytes")
    ts_val = int(time.time()) if now_s is None else int(now_s)
    msg = _EDGE_PLACEMENT_SIG_CONTEXT + f"|{clean_id}|{ts_val}".encode("utf-8")
    sig = hmac.new(master_seed, msg, hashlib.sha256).hexdigest()
    return {
        SANDBOX_EDGE_PLACEMENT_TS_HEADER: str(ts_val),
        SANDBOX_EDGE_PLACEMENT_SIG_HEADER: sig,
    }


def verify_sandbox_edge_placement_headers(
    master_seed: bytes,
    hushh_id: str,
    headers: Any,
    *,
    now_s: int | None = None,
    window_s: int = _EDGE_PLACEMENT_WINDOW_SECONDS,
) -> bool:
    """Verify Edge-to-Hub HMAC headers using constant-time comparison and replay window."""
    clean_id = str(hushh_id or "").strip()
    if not _OWNER_ID_RE.fullmatch(clean_id) or len(master_seed) < 32 or headers is None:
        return False
    lowered = {str(k).lower(): str(v).strip() for k, v in headers.items()}
    raw_ts = lowered.get(SANDBOX_EDGE_PLACEMENT_TS_HEADER, "")
    supplied_sig = lowered.get(SANDBOX_EDGE_PLACEMENT_SIG_HEADER, "")
    if not raw_ts.isdigit() or len(supplied_sig) != 64:
        return False
    ts_val = int(raw_ts)
    now_val = int(time.time()) if now_s is None else int(now_s)
    if abs(now_val - ts_val) > max(1, int(window_s)):
        return False
    msg = _EDGE_PLACEMENT_SIG_CONTEXT + f"|{clean_id}|{ts_val}".encode("utf-8")
    expected_sig = hmac.new(master_seed, msg, hashlib.sha256).hexdigest()
    return hmac.compare_digest(supplied_sig, expected_sig)


_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "content-length",
        "host",
    }
)


def derive_owner_pod_identity(master_seed: bytes, hushh_id: str) -> tuple[str, str, str]:
    """Derive a permanent X25519 identity pair for one owner across disposable sandboxes."""
    clean_id = str(hushh_id or "").strip()
    if not _OWNER_ID_RE.fullmatch(clean_id):
        raise ValueError(f"{SANDBOX_OWNER_ID_INVALID}: invalid owner identifier")
    if len(master_seed) < 32:
        raise ValueError("Edge gateway master seed must be at least 32 bytes")
    derived = bytearray(
        HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=_POD_IDENTITY_SALT,
            info=clean_id.encode("utf-8"),
        ).derive(master_seed)
    )
    try:
        raw_bytes = bytes(derived)
        priv_b64 = base64.b64encode(raw_bytes).decode("ascii")
        priv = X25519PrivateKey.from_private_bytes(raw_bytes)
        pub_b64 = base64.b64encode(
            priv.public_key().public_bytes(
                encoding=serialization.Encoding.Raw,
                format=serialization.PublicFormat.Raw,
            )
        ).decode("ascii")
        pod_key_id = f"podk_{hashlib.sha256(pub_b64.encode('utf-8')).hexdigest()[:32]}"
        return priv_b64, pub_b64, pod_key_id
    finally:
        for i in range(len(derived)):
            derived[i] = 0


@dataclass
class ActiveOwnerLease:
    hushh_id: str
    lease_id: str
    claim_name: str
    sandbox_name: str
    pod_ip: str
    port: int
    pod_key_id: str
    pod_public_key: str
    last_activity_s: float
    surrogate_expires_at_s: float = 0.0
    claim_expires_at_s: float = 0.0
    last_sentinel_sync_s: float = 0.0
    active_ws_count: int = 0
    active_http_count: int = 0
    generation: int = 0
    gateway_instance_id: str = ""
    claim_uid: str | None = None
    last_store_renew_s: float = 0.0


def _endpoint_scheme(endpoint: ClaimedSandboxEndpoint) -> str:
    return "http"


def _parse_allowed_origins(raw: Sequence[str] | str | None) -> tuple[str, ...]:
    if raw is None:
        return ()
    parts = raw.split(",") if isinstance(raw, str) else list(raw)
    cleaned: list[str] = []
    for item in parts:
        origin = str(item or "").strip().rstrip("/")
        if origin and origin != "*" and origin not in cleaned:
            cleaned.append(origin)
    return tuple(cleaned)


async def _settle_operations(*operations: Awaitable[Any]) -> list[Any]:
    """Cancellation cannot stop a worker thread. Join all writers before retiring its lease."""
    pending = asyncio.gather(*operations, return_exceptions=True)
    cancelled = False
    while not pending.done():
        try:
            await asyncio.shield(pending)
        except asyncio.CancelledError:
            cancelled = True
    results = pending.result()
    if cancelled:
        raise asyncio.CancelledError
    for result in results:
        if isinstance(result, BaseException):
            raise result
    return results


@dataclass
class _Retirement:
    # Cleared independently as each idempotent operation is acknowledged.
    lease_id: str | None
    claim_name: str | None
    generation: int = 0
    store_lease_id: str | None = None


def _default_gateway_instance_id() -> str:
    explicit = (os.environ.get("HUSSH_SANDBOX_GATEWAY_INSTANCE_ID") or "").strip()
    if explicit:
        return explicit[:96]
    rev = (os.environ.get("K_REVISION") or "gw").strip()
    return f"{rev}-{secrets.token_hex(4)}"[:96]


class SandboxEdgeGatewayManager:
    """Coalesces concurrent owner requests onto 1 active sandbox and reaps idle leases."""

    def __init__(
        self,
        *,
        claim_client: SandboxClaimPort,
        master_seed: bytes,
        sentinel_control: SentinelControlClient | None = None,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_timeout_s: float = 600.0,
        activation_header_value: str | None = None,
        admin_header_value: str | None = None,
        pod_url_base: str | None = None,
        hub_url: str | None = None,
        scheduler_caller_emails: str | None = None,
        schedule_worker_email: str | None = None,
        deploy_env: str | None = None,
        consent_ed25519_public_keys: str | None = None,
        owner_feed_ed25519_public_keys: str | None = None,
        ios_connector_client_id: str | None = None,
        android_connector_client_id: str | None = None,
        private_meeting_files_enabled: bool = False,
        allowed_app_origins: Sequence[str] | str | None = None,
        sentinel_model_gateway_url: str | None = None,
        sentinel_vertex_project: str | None = None,
        sentinel_vertex_location: str | None = None,
        enable_prefix_storage: bool = False,
        claim_timeout_s: float = 180.0,
        health_poll_timeout_s: float = 25.0,
        proxy_connect_timeout_s: float = 2.5,
        proxy_read_timeout_s: float = 240.0,
        clock_s: Callable[[], float] | None = None,
        lease_store: SandboxLeaseStore | None = None,
        owns_lease_store: bool | None = None,
        gateway_instance_id: str | None = None,
        claim_safety_ttl_s: int | None = None,
        claiming_lease_ttl_s: float | None = None,
        peer_claim_wait_timeout_s: float = 30.0,
        peer_claim_poll_interval_s: float = 0.05,
        max_concurrent_requests: int = DEFAULT_GATEWAY_MAX_CONCURRENT_REQUESTS,
        max_concurrent_wakes: int = DEFAULT_GATEWAY_MAX_CONCURRENT_WAKES,
        gateway_reserved_interactive_slots: int | None = None,
    ) -> None:
        if len(master_seed) < 32:
            raise ValueError("Edge gateway master_seed must be at least 32 bytes")
        self.claim_client = claim_client
        self._master_seed = bytearray(master_seed)
        self.sentinel_control = sentinel_control
        self.warm_pool_name = warm_pool_name
        self.idle_timeout_s = max(1.0, float(idle_timeout_s))
        if claim_safety_ttl_s is not None:
            self.claim_safety_ttl_s = max(60, min(3600, int(claim_safety_ttl_s)))
        else:
            self.claim_safety_ttl_s = max(
                MIN_CLAIM_SAFETY_TTL_S,
                min(3600, max(DEFAULT_CLAIM_SAFETY_TTL_S, int(self.idle_timeout_s) + 600)),
            )
        self._activation_guard = (activation_header_value or "").strip()
        self.admin_header_value = (admin_header_value or "").strip()
        self.pod_url_base = (pod_url_base or "").strip().rstrip("/")
        self.hub_url = (hub_url or "").strip().rstrip("/")
        self.scheduler_caller_emails = (scheduler_caller_emails or "").strip()
        self.schedule_worker_email = (schedule_worker_email or "").strip()
        self.deploy_env = (deploy_env or "").strip().lower()
        self.consent_ed25519_public_keys = (consent_ed25519_public_keys or "").strip()
        self._consent_ed25519_keys = _parse_ed25519_public_keys(self.consent_ed25519_public_keys)
        self.owner_feed_ed25519_public_keys = (owner_feed_ed25519_public_keys or "").strip()
        self.ios_connector_client_id = (ios_connector_client_id or "").strip()
        self.android_connector_client_id = (android_connector_client_id or "").strip()
        # Default off. Only the hub-side deploy configuration can turn this on, after the Calendar
        # private meeting-file security review is recorded (api-connectors-and-external.md).
        self.private_meeting_files_enabled = bool(private_meeting_files_enabled)
        self.allowed_app_origins = _parse_allowed_origins(allowed_app_origins)
        self.sentinel_model_gateway_url = (sentinel_model_gateway_url or "").strip().rstrip("/")
        self.sentinel_vertex_project = (sentinel_vertex_project or "").strip()
        self.sentinel_vertex_location = (sentinel_vertex_location or "").strip()
        self.enable_prefix_storage = bool(enable_prefix_storage)
        self.claim_timeout_s = float(claim_timeout_s)
        self.health_poll_timeout_s = float(health_poll_timeout_s)
        self.proxy_connect_timeout_s = max(0.1, float(proxy_connect_timeout_s))
        self.proxy_read_timeout_s = max(1.0, float(proxy_read_timeout_s))
        self._clock_s = clock_s or time.monotonic
        self.gateway_instance_id = (
            gateway_instance_id or ""
        ).strip() or _default_gateway_instance_id()
        if lease_store is None:
            self.lease_store: SandboxLeaseStore = InMemorySandboxLeaseStore(clock_s=self._clock_s)
            self._owns_lease_store = True if owns_lease_store is None else bool(owns_lease_store)
        else:
            self.lease_store = lease_store
            self._owns_lease_store = False if owns_lease_store is None else bool(owns_lease_store)
        self.claiming_lease_ttl_s = (
            max(1.0, float(claiming_lease_ttl_s))
            if claiming_lease_ttl_s is not None
            else max(60.0, min(300.0, self.claim_timeout_s + self.health_poll_timeout_s))
        )
        self.peer_claim_wait_timeout_s = max(0.1, float(peer_claim_wait_timeout_s))
        self.peer_claim_poll_interval_s = max(0.01, float(peer_claim_poll_interval_s))
        self.max_concurrent_requests = max(1, int(max_concurrent_requests))
        self.max_concurrent_wakes = max(1, int(max_concurrent_wakes))
        if gateway_reserved_interactive_slots is not None:
            self.gateway_reserved_interactive_slots = max(
                0, min(self.max_concurrent_requests - 1, int(gateway_reserved_interactive_slots))
            )
        else:
            self.gateway_reserved_interactive_slots = (
                min(8, self.max_concurrent_requests // 10)
                if self.max_concurrent_requests >= 10
                else 0
            )
        self._leases: dict[str, ActiveOwnerLease] = {}
        self._retiring: dict[str, _Retirement] = {}
        self._owner_locks: dict[str, asyncio.Lock] = {}
        self._owner_inflight: dict[str, int] = {}
        self._owner_slot_waiters: dict[str, list[tuple[bool, asyncio.Future[OwnerSlot]]]] = {}
        self._global_inflight: int = 0
        self._global_wakes_inflight: int = 0
        self._hub_http_client: httpx.AsyncClient | None = None
        self._hub_http_loop: asyncio.AbstractEventLoop | None = None
        self._proxy_http_client: httpx.AsyncClient | None = None
        self._proxy_http_loop: asyncio.AbstractEventLoop | None = None

    def _get_hub_http_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if (
            self._hub_http_client is None
            or self._hub_http_client.is_closed
            or self._hub_http_loop is not loop
        ):
            self._hub_http_client = httpx.AsyncClient(timeout=5.0, trust_env=False)
            self._hub_http_loop = loop
        return self._hub_http_client

    def _get_proxy_http_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if (
            self._proxy_http_client is None
            or self._proxy_http_client.is_closed
            or self._proxy_http_loop is not loop
        ):
            self._proxy_http_client = httpx.AsyncClient(
                follow_redirects=False,
                trust_env=False,
                timeout=httpx.Timeout(
                    connect=self.proxy_connect_timeout_s,
                    read=self.proxy_read_timeout_s,
                    write=30.0,
                    pool=5.0,
                ),
                limits=httpx.Limits(
                    max_connections=200,
                    max_keepalive_connections=64,
                    keepalive_expiry=30.0,
                ),
            )
            self._proxy_http_loop = loop
        return self._proxy_http_client

    def _claim_shutdown_seconds(self) -> int:
        # Decoupled K8s SandboxClaim safety TTL: never drops below the configured safety
        # floor (1800s default, > 1000s Edge socket timeout) even when idle_timeout_s is 300s.
        # Active streams/voice/scheduled runs renew this independently while truly idle
        # leases are still reaped on schedule at `idle_timeout_s` by `reap_idle_leases()`.
        return max(60, min(3600, int(self.claim_safety_ttl_s)))

    def _store_lease_ttl_seconds(self) -> float:
        return float(max(self._claim_shutdown_seconds(), int(self.idle_timeout_s) + 300))

    async def aclose(self) -> None:
        if self._hub_http_client is not None and not self._hub_http_client.is_closed:
            await self._hub_http_client.aclose()
        self._hub_http_client = None
        self._hub_http_loop = None
        if self._proxy_http_client is not None and not self._proxy_http_client.is_closed:
            await self._proxy_http_client.aclose()
        self._proxy_http_client = None
        self._proxy_http_loop = None
        claim_aclose = getattr(self.claim_client, "aclose", None)
        if callable(claim_aclose):
            with contextlib.suppress(Exception):
                await claim_aclose()
        sentinel_aclose = getattr(self.sentinel_control, "aclose", None)
        if callable(sentinel_aclose):
            with contextlib.suppress(Exception):
                await sentinel_aclose()
        if self._owns_lease_store:
            with contextlib.suppress(Exception):
                await self.lease_store.aclose()

    def _lock_for(self, hushh_id: str) -> asyncio.Lock:
        lock = self._owner_locks.get(hushh_id)
        if lock is None:
            lock = asyncio.Lock()
            self._owner_locks[hushh_id] = lock
        return lock

    def active_count(self) -> int:
        return len(self._leases)

    def global_inflight(self) -> int:
        return self._global_inflight

    def global_wakes_inflight(self) -> int:
        return self._global_wakes_inflight

    def owner_inflight(self, hushh_id: str) -> int:
        return self._owner_inflight.get(hushh_id, 0)

    def build_high_demand_hint(self, *, wake_saturated: bool = False) -> tuple[int, dict[str, Any]]:
        """Build calm retry-after seconds and structured queue hint for ONE_HIGH_DEMAND."""
        if wake_saturated:
            retry_after = min(
                15, max(DEFAULT_HIGH_DEMAND_RETRY_AFTER_S, 5 + (self._global_wakes_inflight // 8))
            )
            return retry_after, {
                "state": "warming_capacity",
                "retryable": True,
                "estimated_wait_seconds": retry_after,
                "active_wakes": self._global_wakes_inflight,
                "wake_capacity": self.max_concurrent_wakes,
            }
        retry_after = min(
            15, max(DEFAULT_HIGH_DEMAND_RETRY_AFTER_S, 5 + (self._global_inflight // 20))
        )
        return retry_after, {
            "state": "high_demand",
            "retryable": True,
            "estimated_wait_seconds": retry_after,
            "active_requests": self._global_inflight,
            "capacity": self.max_concurrent_requests,
        }

    def try_acquire_gateway_slot(self, *, background: bool) -> GatewayAdmissionSlot | None:
        """Admit one request into the gateway replica's concurrency ceiling (event-loop atomic)."""
        reserved = self.gateway_reserved_interactive_slots if background else 0
        limit = max(1, self.max_concurrent_requests - reserved)
        if self._global_inflight >= limit:
            return None
        self._global_inflight += 1
        return GatewayAdmissionSlot(self)

    def _release_gateway_slot(self) -> None:
        self._global_inflight = max(0, self._global_inflight - 1)

    def _try_enter_wake(self) -> bool:
        if self._global_wakes_inflight >= self.max_concurrent_wakes:
            return False
        self._global_wakes_inflight += 1
        return True

    def _leave_wake(self) -> None:
        self._global_wakes_inflight = max(0, self._global_wakes_inflight - 1)

    async def _claim_create(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str,
        idle_shutdown_seconds: int,
        timeout_s: float,
    ) -> ClaimedSandboxEndpoint:
        acreate = getattr(self.claim_client, "acreate_and_wait_claim", None)
        if callable(acreate) and "create_and_wait_claim" not in getattr(
            self.claim_client, "__dict__", {}
        ):
            endpoint: ClaimedSandboxEndpoint = await acreate(
                claim_name=claim_name,
                billing_space_id=billing_space_id,
                warm_pool_name=warm_pool_name,
                idle_shutdown_seconds=idle_shutdown_seconds,
                timeout_s=timeout_s,
            )
            return endpoint
        return await asyncio.to_thread(
            self.claim_client.create_and_wait_claim,
            claim_name=claim_name,
            billing_space_id=billing_space_id,
            warm_pool_name=warm_pool_name,
            idle_shutdown_seconds=idle_shutdown_seconds,
            timeout_s=timeout_s,
        )

    async def _claim_delete(self, claim_name: str) -> None:
        adelete = getattr(self.claim_client, "adelete_claim", None)
        if callable(adelete) and "delete_claim" not in getattr(self.claim_client, "__dict__", {}):
            await adelete(claim_name)
            return
        await asyncio.to_thread(self.claim_client.delete_claim, claim_name)

    async def _claim_extend(self, claim_name: str, *, idle_shutdown_seconds: int) -> bool:
        aextend = getattr(self.claim_client, "aextend_claim_shutdown", None)
        if callable(aextend) and "extend_claim_shutdown" not in getattr(
            self.claim_client, "__dict__", {}
        ):
            return bool(await aextend(claim_name, idle_shutdown_seconds=idle_shutdown_seconds))
        extend = getattr(self.claim_client, "extend_claim_shutdown", None)
        if callable(extend):
            return bool(
                await asyncio.to_thread(
                    extend, claim_name, idle_shutdown_seconds=idle_shutdown_seconds
                )
            )
        return False

    async def _inspect_pod_termination(self, sandbox_name: str) -> str | None:
        ainspect = getattr(self.claim_client, "ainspect_pod_termination", None)
        if callable(ainspect) and "inspect_pod_termination" not in getattr(
            self.claim_client, "__dict__", {}
        ):
            reason: str | None = await ainspect(sandbox_name)
            return reason
        inspect_fn = getattr(self.claim_client, "inspect_pod_termination", None)
        if callable(inspect_fn):
            sync_reason: str | None = await asyncio.to_thread(inspect_fn, sandbox_name)
            return sync_reason
        return None

    async def _sentinel_set_policy(self, **kwargs: Any) -> Any:
        control = self.sentinel_control
        if control is None:
            raise RuntimeError("Sentinel control client is not configured")
        aset = getattr(control, "aset_lease_policy_with_ip", None)
        if callable(aset) and "set_lease_policy_with_ip" not in getattr(control, "__dict__", {}):
            return await aset(**kwargs)
        return await asyncio.to_thread(control.set_lease_policy_with_ip, **kwargs)

    async def _sentinel_mint_surrogate(self, **kwargs: Any) -> str:
        control = self.sentinel_control
        if control is None:
            raise RuntimeError("Sentinel control client is not configured")
        amint = getattr(control, "amint_model_surrogate", None)
        if callable(amint) and "mint_model_surrogate" not in getattr(control, "__dict__", {}):
            return str(await amint(**kwargs))
        return str(await asyncio.to_thread(control.mint_model_surrogate, **kwargs))

    async def _sentinel_delete_lease(self, lease_id: str) -> None:
        control = self.sentinel_control
        if control is None:
            return
        adelete = getattr(control, "adelete_lease", None)
        if callable(adelete) and "delete_lease" not in getattr(control, "__dict__", {}):
            if await adelete(lease_id) is False:
                raise RuntimeError("Sentinel retirement unconfirmed")
            return
        if hasattr(control, "delete_lease"):
            if await asyncio.to_thread(control.delete_lease, lease_id) is False:
                raise RuntimeError("Sentinel retirement unconfirmed")
            return
        arevoke = getattr(control, "arevoke_lease", None)
        if callable(arevoke) and "revoke_lease" not in getattr(control, "__dict__", {}):
            await arevoke(lease_id)
            return
        await asyncio.to_thread(control.revoke_lease, lease_id)

    def _hydrate_local_lease(
        self,
        stored: StoredOwnerLease,
        *,
        existing: ActiveOwnerLease | None = None,
        local_claim_expires_at_s: float | None = None,
        local_surrogate_expires_at_s: float | None = None,
    ) -> ActiveOwnerLease:
        now_local = self._clock_s()
        now_store = self.lease_store.now_s()
        idle_elapsed = max(0.0, now_store - stored.last_activity_at_s)
        mapped_last_activity = now_local - idle_elapsed
        if local_claim_expires_at_s is not None:
            mapped_claim_exp = local_claim_expires_at_s
        elif stored.claim_expires_at_s is not None:
            mapped_claim_exp = now_local + (stored.claim_expires_at_s - now_store)
        else:
            mapped_claim_exp = now_local + float(self._claim_shutdown_seconds())
        if local_surrogate_expires_at_s is not None:
            mapped_surrogate_exp = local_surrogate_expires_at_s
        elif stored.surrogate_expires_at_s is not None:
            mapped_surrogate_exp = now_local + (stored.surrogate_expires_at_s - now_store)
        else:
            mapped_surrogate_exp = 0.0

        if (
            existing is not None
            and existing.generation == stored.generation
            and existing.lease_id == stored.lease_id
        ):
            existing.pod_ip = stored.pod_ip
            existing.port = stored.pod_port
            existing.sandbox_name = stored.sandbox_name
            existing.claim_name = stored.claim_name
            existing.pod_key_id = stored.pod_key_id
            existing.pod_public_key = stored.pod_public_key
            existing.claim_uid = stored.claim_uid
            existing.gateway_instance_id = stored.gateway_instance_id
            existing.last_activity_s = max(existing.last_activity_s, mapped_last_activity)
            if stored.claim_expires_at_s is not None:
                existing.claim_expires_at_s = max(existing.claim_expires_at_s, mapped_claim_exp)
            if stored.surrogate_expires_at_s is not None:
                existing.surrogate_expires_at_s = mapped_surrogate_exp
            return existing

        pod_key_id = stored.pod_key_id
        pod_public_key = stored.pod_public_key
        if not pod_key_id or not pod_public_key:
            _, derived_pub, derived_kid = derive_owner_pod_identity(
                bytes(self._master_seed), stored.hushh_id
            )
            pod_key_id = pod_key_id or derived_kid
            pod_public_key = pod_public_key or derived_pub

        return ActiveOwnerLease(
            hushh_id=stored.hushh_id,
            lease_id=stored.lease_id,
            claim_name=stored.claim_name,
            sandbox_name=stored.sandbox_name,
            pod_ip=stored.pod_ip,
            port=stored.pod_port,
            pod_key_id=pod_key_id,
            pod_public_key=pod_public_key,
            last_activity_s=mapped_last_activity,
            surrogate_expires_at_s=mapped_surrogate_exp,
            claim_expires_at_s=mapped_claim_exp,
            last_sentinel_sync_s=now_local,
            generation=stored.generation,
            gateway_instance_id=stored.gateway_instance_id,
            claim_uid=stored.claim_uid,
            last_store_renew_s=now_local,
        )

    async def hydrate_from_store(self) -> list[str]:
        """Hydrate active leases from authoritative store on startup / crash recovery."""
        active_rows = await self.lease_store.list_active_leases()
        hydrated: list[str] = []
        for row in active_rows:
            if not row.pod_ip or not row.sandbox_name:
                continue
            existing = self._leases.get(row.hushh_id)
            if existing is not None and existing.generation > row.generation:
                continue
            self._leases[row.hushh_id] = self._hydrate_local_lease(row, existing=existing)
            hydrated.append(row.hushh_id)
        return hydrated

    async def resolve_running_lease(self, hushh_id: str) -> ActiveOwnerLease | None:
        """Authoritative lookup for background routes: never claims, never renews, hydrates peers."""
        clean_id = str(hushh_id or "").strip()
        if clean_id in self._retiring:
            return None
        existing = self._leases.get(clean_id)
        stored = await self.lease_store.get_lease(clean_id)
        if stored is not None:
            now_store = self.lease_store.now_s()
            if stored.state == "active" and stored.expires_at_s > now_store and stored.pod_ip:
                hydrated = self._hydrate_local_lease(stored, existing=existing)
                self._leases[clean_id] = hydrated
                return hydrated
            if existing is not None and existing.generation > 0:
                self._leases.pop(clean_id, None)
            return None
        if existing is not None and existing.generation == 0:
            return existing
        if existing is not None and existing.generation > 0:
            self._leases.pop(clean_id, None)
        return None

    def try_acquire_owner_slot(self, hushh_id: str, *, background: bool) -> OwnerSlot | None:
        """Admit one request into the owner's bulkhead, or refuse it when the owner is full.

        Check and increment run without an await between them, so they are atomic on the
        event loop. Background requests stop short of the slots reserved for interactive work.
        """
        reserved = OWNER_RESERVED_INTERACTIVE_SLOTS if background else 0
        used = self._owner_inflight.get(hushh_id, 0)
        if used >= OWNER_INFLIGHT_LIMIT - reserved:
            return None
        self._owner_inflight[hushh_id] = used + 1
        return OwnerSlot(self, hushh_id)

    async def acquire_owner_slot(self, hushh_id: str, *, background: bool) -> OwnerSlot | None:
        """Admit one request, waiting briefly for a slot when the owner is full.

        ``None`` means no slot freed in ``OWNER_SLOT_WAIT_S``, or enough requests already wait.
        """
        slot = self.try_acquire_owner_slot(hushh_id, background=background)
        if slot is not None:
            return slot
        waiters = self._owner_slot_waiters.setdefault(hushh_id, [])
        if len(waiters) >= OWNER_SLOT_WAITERS_LIMIT:
            return None
        waiter = (background, asyncio.get_running_loop().create_future())
        waiters.append(waiter)
        try:
            await asyncio.wait({waiter[1]}, timeout=OWNER_SLOT_WAIT_S)
        except asyncio.CancelledError:
            # A slot may have been handed over just before the person left. Give it back.
            if waiter[1].done():
                waiter[1].result().release()
            raise
        finally:
            if waiter in waiters:
                waiters.remove(waiter)
            if not waiters and self._owner_slot_waiters.get(hushh_id) is waiters:
                del self._owner_slot_waiters[hushh_id]
        return waiter[1].result() if waiter[1].done() else None

    def _release_owner_slot(self, hushh_id: str) -> None:
        remaining = self._owner_inflight.get(hushh_id, 0) - 1
        if remaining > 0:
            self._owner_inflight[hushh_id] = remaining
        else:
            self._owner_inflight.pop(hushh_id, None)
        # Hand the slot to who waits: the person's own requests first, then the oldest. The
        # reserve still applies, so a background read may have to keep waiting.
        waiters = self._owner_slot_waiters.get(hushh_id, [])
        for waiter in sorted(waiters, key=lambda item: item[0]):
            slot = self.try_acquire_owner_slot(hushh_id, background=waiter[0])
            if slot is None:
                return
            waiters.remove(waiter)
            waiter[1].set_result(slot)

    def running_lease(self, hushh_id: str) -> ActiveOwnerLease | None:
        """The owner's lease if its agent is running now. Never claims, never renews."""
        if hushh_id in self._retiring:
            return None
        return self._leases.get(hushh_id)

    def get_lease(self, hushh_id: str) -> ActiveOwnerLease | None:
        return self._leases.get(hushh_id)

    async def _resolve_owner_placement_epoch(self, hushh_id: str) -> int:
        if not (self.enable_prefix_storage and self.hub_url):
            return 0
        url = f"{self.hub_url}/api/one/pod/custody/sandbox-placement/{hushh_id}"
        sig_headers = sign_sandbox_edge_placement_headers(bytes(self._master_seed), hushh_id)
        try:
            resp = await self._get_hub_http_client().get(url, headers=sig_headers)
            if resp.status_code == 200:
                body = resp.json()
                raw_ep = body.get("placementEpoch", 0) if isinstance(body, dict) else 0
                if isinstance(raw_ep, int) and not isinstance(raw_ep, bool) and raw_ep > 0:
                    return raw_ep
        except Exception:  # noqa: BLE001 - best-effort lookup; epoch-0 sandboxes still wake cleanly
            pass
        return 0

    def _build_lease_domain_rules(self) -> dict[str, str]:
        domain_rules: dict[str, str] = {
            "oauth2.googleapis.com": "allow",
            "openidconnect.googleapis.com": "allow",
            "gmail.googleapis.com": "allow",
            "www.googleapis.com": "allow",
            "docs.googleapis.com": "allow",
            "sheets.googleapis.com": "allow",
        }
        extra_domains = str(os.environ.get("HUSSH_SANDBOX_CONNECTOR_ALLOW_DOMAINS") or "").strip()
        for extra in extra_domains.split(","):
            host_clean = extra.strip().lower()
            if host_clean:
                domain_rules[host_clean] = "allow"
        if self.hub_url:
            hub_host = (urllib.parse.urlsplit(self.hub_url).hostname or "").strip().lower()
            if hub_host:
                domain_rules[hub_host] = "allow"
        if self.deploy_env in {"dev", "development", "uat"}:
            domain_rules["*"] = "allow"
        return domain_rules

    async def _activate_claimed_sandbox(
        self,
        *,
        hushh_id: str,
        lease_id: str,
        endpoint: ClaimedSandboxEndpoint,
        placement_epoch: int = 0,
    ) -> tuple[str, str]:
        priv_b64, pub_b64, pod_key_id = derive_owner_pod_identity(
            bytes(self._master_seed), hushh_id
        )
        edge_phase("activation")
        base_url = f"{_endpoint_scheme(endpoint)}://{endpoint.pod_ip}:{endpoint.port}"
        payload: dict[str, str] = {
            "hushh_id": hushh_id,
            "owner_id": hushh_id,
            "lease_id": lease_id,
            "pod_private_key_b64": priv_b64,
            "sandbox_name": endpoint.sandbox_name,
        }
        if (
            isinstance(placement_epoch, int)
            and not isinstance(placement_epoch, bool)
            and placement_epoch > 0
        ):
            payload["placement_epoch"] = str(placement_epoch)
        if self.pod_url_base:
            payload["pod_url"] = f"{self.pod_url_base}/u/{hushh_id}"
        if self.hub_url:
            payload["hub_url"] = self.hub_url
        if self.scheduler_caller_emails:
            payload["scheduler_caller_emails"] = self.scheduler_caller_emails
        from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
            sandbox_scheduled_delivery_enabled,
        )

        if sandbox_scheduled_delivery_enabled(self.deploy_env) and self.schedule_worker_email:
            payload["schedule_worker_email"] = self.schedule_worker_email
        if self.deploy_env in {"dev", "development", "uat", "production"}:
            payload["deploy_env"] = self.deploy_env
        if self.consent_ed25519_public_keys:
            payload["consent_ed25519_public_keys"] = self.consent_ed25519_public_keys
        if self.ios_connector_client_id:
            payload["ios_connector_client_id"] = self.ios_connector_client_id
        if self.android_connector_client_id:
            payload["android_connector_client_id"] = self.android_connector_client_id
        if self.private_meeting_files_enabled:
            payload["private_meeting_files_enabled"] = "true"
        if self.owner_feed_ed25519_public_keys:
            payload["owner_feed_ed25519_public_keys"] = self.owner_feed_ed25519_public_keys
        if self.allowed_app_origins:
            payload["allowed_app_origins"] = ",".join(self.allowed_app_origins)
        if self.enable_prefix_storage and self.hub_url:
            payload["pod_storage_prefix_token_url"] = (
                f"{self.hub_url}/api/one/pod/storage-gateway/pods/{hushh_id}"
            )

        if self.sentinel_control is not None:
            sentinel_tasks: list[Any] = []
            has_policy = hasattr(self.sentinel_control, "set_lease_policy_with_ip")
            has_surrogate = hasattr(self.sentinel_control, "mint_model_surrogate")
            if has_policy:
                policy_kwargs: dict[str, Any] = {
                    "lease_id": lease_id,
                    "owner_id": hushh_id,
                    "pod_ip": endpoint.pod_ip,
                }
                if (
                    "domain_rules"
                    in inspect.signature(self.sentinel_control.set_lease_policy_with_ip).parameters
                ):
                    policy_kwargs["domain_rules"] = self._build_lease_domain_rules()
                sentinel_tasks.append(self._sentinel_set_policy(**policy_kwargs))
            if has_surrogate:
                ttl = max(14400, min(28800, int(self.idle_timeout_s * 8)))
                surrogate_kwargs: dict[str, Any] = {
                    "lease_id": lease_id,
                    "owner_id": hushh_id,
                    "ttl_seconds": ttl,
                }
                # Sentinel replicas do not share lease records, so the token must name its pod.
                if (
                    "pod_ip"
                    in inspect.signature(self.sentinel_control.mint_model_surrogate).parameters
                ):
                    surrogate_kwargs["pod_ip"] = endpoint.pod_ip
                sentinel_tasks.append(self._sentinel_mint_surrogate(**surrogate_kwargs))
            if sentinel_tasks:
                sentinel_results = await _settle_operations(*sentinel_tasks)
                if has_surrogate:
                    surrogate = str(sentinel_results[-1])
                    payload["model_gateway_token"] = surrogate
                    if self.sentinel_model_gateway_url:
                        payload["model_gateway_url"] = self.sentinel_model_gateway_url
                    if self.sentinel_vertex_project:
                        payload["sentinel_vertex_project"] = self.sentinel_vertex_project
                    if self.sentinel_vertex_location:
                        payload["sentinel_vertex_location"] = self.sentinel_vertex_location

        headers: dict[str, str] = {}
        if self._activation_guard:
            headers["X-Sandbox-Activation-Token"] = self._activation_guard

        expected_identity = {
            "hushh_id": hushh_id,
            "lease_id": lease_id,
            "podKeyId": pod_key_id,
            "publicKey": pub_b64,
        }
        optional_identity = {"owner_id": hushh_id, "hushhId": hushh_id, "podPublicKey": pub_b64}
        has_inspect = callable(
            getattr(self.claim_client, "ainspect_pod_termination", None)
        ) or callable(getattr(self.claim_client, "inspect_pod_termination", None))
        async with httpx.AsyncClient(timeout=15.0, trust_env=False) as client:
            last_exc: Exception | None = None
            for act_attempt in range(30):
                try:
                    resp = await client.post(
                        f"{base_url}/internal/v1/activate-lease",
                        json=payload,
                        headers=headers,
                    )
                    if resp.status_code == 200:
                        try:
                            receipt = resp.json()
                        except ValueError:
                            raise SandboxActivationError("Invalid activation receipt") from None
                        if (
                            not isinstance(receipt, dict)
                            or receipt.get("status") != "activating"
                            or any(receipt.get(k) != v for k, v in expected_identity.items())
                            or any(receipt.get(k, v) != v for k, v in optional_identity.items())
                        ):
                            raise SandboxActivationError("Sandbox activation identity mismatch")
                        last_exc = None
                        break
                    if 400 <= resp.status_code < 500:
                        raise SandboxActivationError(
                            f"Lease activation rejected (HTTP {resp.status_code})",
                            code=SANDBOX_HYDRATION_FAILED_CODE,
                            phase="unlocking",
                        )
                    last_exc = SandboxActivationError(
                        f"Lease activation HTTP {resp.status_code}: {resp.text[:200]}",
                        code=SANDBOX_HYDRATION_FAILED_CODE,
                        phase="unlocking",
                    )
                except SandboxActivationError:
                    raise
                except httpx.HTTPError as exc:
                    last_exc = exc
                    if has_inspect and act_attempt >= 1:
                        pre_term = await self._inspect_pod_termination(endpoint.sandbox_name)
                        if pre_term:
                            raise SandboxStandbyUnreachableError(pre_term) from exc
                await asyncio.sleep(0.15)
            if last_exc is not None:
                if isinstance(last_exc, (httpx.ConnectError, httpx.ConnectTimeout)):
                    raise SandboxStandbyUnreachableError(str(last_exc)) from last_exc
                raise last_exc

            edge_phase("health")
            health_identity = expected_identity | optional_identity
            last_pod_check_s = 0.0
            health_timeout = httpx.Timeout(2.5, connect=0.20)
            deadline = time.monotonic() + max(2.0, self.health_poll_timeout_s)
            while time.monotonic() < deadline:
                health_connect_failed = False
                try:
                    h_resp = await client.get(f"{base_url}/health", timeout=health_timeout)
                    try:
                        health_body = h_resp.json()
                    except Exception:  # noqa: BLE001 - non-JSON health is still not virgin_ready
                        health_body = None
                    health_status = ""
                    if isinstance(health_body, dict):
                        health_status = str(health_body.get("status") or "").strip().lower()
                        if health_status in _TERMINAL_HEALTH_STATUSES:
                            err_detail = str(
                                health_body.get("error")
                                or health_body.get("message")
                                or f"Sandbox failed during {health_status}"
                            )
                            raise SandboxActivationError(
                                err_detail[:200],
                                code=SANDBOX_HYDRATION_FAILED_CODE,
                                phase="unlocking",
                            )
                        if h_resp.status_code in {500, 502, 503} and (
                            health_body.get("code") or health_body.get("detail")
                        ):
                            raise SandboxActivationError(
                                f"Sandbox health failed (HTTP {h_resp.status_code})",
                                code=SANDBOX_HYDRATION_FAILED_CODE,
                                phase="unlocking",
                            )
                    if h_resp.status_code == 200:
                        # Production health is generic. It cannot replace the activation
                        # receipt, and any identity it does supply must agree with it.
                        if not isinstance(health_body, dict) or any(
                            health_body[k] != v
                            for k, v in health_identity.items()
                            if k in health_body
                        ):
                            raise SandboxActivationError("Invalid sandbox health identity")
                        if health_status in {"healthy", "ok"}:
                            return pub_b64, pod_key_id
                        if health_status not in {"virgin_ready", "activating_handoff"}:
                            raise SandboxActivationError("Invalid sandbox readiness status")
                except SandboxActivationError:
                    raise
                except httpx.HTTPError:
                    health_connect_failed = True

                now_mono = time.monotonic()
                if has_inspect and (
                    (health_connect_failed and (now_mono - last_pod_check_s) >= 0.30)
                    or (now_mono - last_pod_check_s) >= 0.75
                ):
                    last_pod_check_s = now_mono
                    term_reason = await self._inspect_pod_termination(endpoint.sandbox_name)
                    if term_reason:
                        raise SandboxActivationError(
                            f"Sandbox exited during startup ({term_reason})",
                            code=SANDBOX_HYDRATION_FAILED_CODE,
                            phase="unlocking",
                        )
                await asyncio.sleep(0.03)
        raise TimeoutError(f"Sandbox {endpoint.sandbox_name} /health did not turn Ready after bind")

    async def _cleanup_untracked_claim(
        self, *, lease_id: str | None, claim_name: str | None
    ) -> None:
        """Best-effort cleanup of a superseded/fenced claim without mutating the store."""
        if lease_id and self.sentinel_control is not None:
            with contextlib.suppress(Exception):
                await self._sentinel_delete_lease(lease_id)
        if claim_name:
            with contextlib.suppress(Exception):
                await self._claim_delete(claim_name)

    async def _finish_retirement(self, owner: str) -> None:
        """Called under the owner lock. A failed leg remains fenced from new admission."""
        pending = self._retiring.get(owner)
        if pending is None:
            return
        try:
            if pending.lease_id and self.sentinel_control is not None:
                await self._sentinel_delete_lease(pending.lease_id)
                pending.lease_id = None
        finally:
            if pending.claim_name:
                await self._claim_delete(pending.claim_name)
                pending.claim_name = None
        if pending.generation > 0:
            await self.lease_store.complete_retirement(
                owner,
                generation=pending.generation,
                lease_id=pending.store_lease_id,
            )
        del self._retiring[owner]

    async def _retire_locked(self, lease: ActiveOwnerLease) -> bool:
        """Retire a lease under the owner lock. Returns False if fenced by a newer generation."""
        owner = lease.hushh_id
        if lease.generation > 0:
            fenced_row = await self.lease_store.begin_retirement(
                owner,
                generation=lease.generation,
                lease_id=lease.lease_id,
            )
            if fenced_row is None:
                if self._leases.get(owner) is lease:
                    del self._leases[owner]
                return False
        if self._leases.get(owner) is lease:
            del self._leases[owner]
        self._retiring[owner] = _Retirement(
            lease.lease_id,
            lease.claim_name,
            generation=lease.generation,
            store_lease_id=lease.lease_id if lease.generation > 0 else None,
        )
        await self._finish_retirement(owner)
        return True

    async def invalidate_lease(
        self,
        hushh_id: str,
        expected_lease_id: str | None = None,
        expected_generation: int | None = None,
    ) -> None:
        clean_id = str(hushh_id or "").strip()
        async with self._lock_for(clean_id):
            current = self._leases.get(clean_id)
            if current is None:
                return
            if expected_lease_id is not None and current.lease_id != expected_lease_id:
                return
            if (
                expected_generation is not None
                and current.generation > 0
                and current.generation != expected_generation
            ):
                return
            await self._retire_locked(current)

    async def maybe_renew_active_lease(
        self,
        lease: ActiveOwnerLease,
        *,
        keeps_awake: bool = True,
        force: bool = False,
    ) -> bool:
        """Renew K8s SandboxClaim shutdownTime and authoritative store TTL independently.

        Called during long-lived SSE streams, Voice/Puppy WebSockets, scheduled tasks, and
        the periodic maintenance loop so active work is never evicted by claim TTL or cross-
        replica idle expiry.
        """
        now_s = self._clock_s()
        claim_shutdown_s = self._claim_shutdown_seconds()
        renew_margin_s = min(600.0, max(300.0, float(claim_shutdown_s) * 0.35))
        claim_extended = False
        new_store_claim_exp: float | None = None
        if lease.claim_expires_at_s > 0 and (lease.claim_expires_at_s - now_s) <= renew_margin_s:
            with contextlib.suppress(Exception):
                if await self._claim_extend(
                    lease.claim_name,
                    idle_shutdown_seconds=claim_shutdown_s,
                ):
                    lease.claim_expires_at_s = self._clock_s() + float(claim_shutdown_s)
                    new_store_claim_exp = self.lease_store.now_s() + float(claim_shutdown_s)
                    claim_extended = True
        if lease.generation <= 0:
            return claim_extended
        if not (force or claim_extended or (now_s - lease.last_store_renew_s) >= 30.0):
            return False
        renewed = await self.lease_store.renew_lease(
            lease.hushh_id,
            generation=lease.generation,
            lease_id=lease.lease_id,
            lease_ttl_seconds=self._store_lease_ttl_seconds(),
            keeps_awake=keeps_awake,
            claim_expires_at_s=new_store_claim_exp,
        )
        if renewed is None:
            # Generation fenced by another replica; drop stale local pointer.
            if self._leases.get(lease.hushh_id) is lease:
                self._leases.pop(lease.hushh_id, None)
            return False
        lease.last_store_renew_s = self._clock_s()
        return True

    async def renew_active_leases(self) -> list[str]:
        """Extend claim TTL and store heartbeats for every lease with in-flight work."""
        renewed_owners: list[str] = []
        for owner, lease in list(self._leases.items()):
            if lease.active_http_count <= 0 and lease.active_ws_count <= 0:
                continue
            try:
                if await self.maybe_renew_active_lease(lease, keeps_awake=True):
                    renewed_owners.append(owner)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "sandbox_edge.active_renewal_failed error_type=%s", type(exc).__name__
                )
        return renewed_owners

    async def _reconcile_local_with_store(self, clean_id: str) -> ActiveOwnerLease | None:
        existing = self._leases.get(clean_id)
        stored = await self.lease_store.get_lease(clean_id)
        if stored is not None:
            now_store = self.lease_store.now_s()
            if stored.state == "active" and stored.expires_at_s > now_store and stored.pod_ip:
                hydrated = self._hydrate_local_lease(stored, existing=existing)
                self._leases[clean_id] = hydrated
                return hydrated
            if existing is not None and existing.generation > 0:
                if (
                    stored.generation > existing.generation
                    or stored.state in {"retiring", "released"}
                    or stored.expires_at_s <= now_store
                ):
                    self._leases.pop(clean_id, None)
                    return None
                return existing
            return existing if (existing is not None and existing.generation == 0) else None
        if existing is not None and existing.generation > 0:
            self._leases.pop(clean_id, None)
            return None
        return existing

    async def _wait_for_peer_claim(self, clean_id: str) -> StoredOwnerLease | None:
        """Poll authoritative store while a peer replica finishes activating the owner's pod."""
        deadline = time.monotonic() + self.peer_claim_wait_timeout_s
        while time.monotonic() < deadline:
            await asyncio.sleep(self.peer_claim_poll_interval_s)
            current = await self.lease_store.get_lease(clean_id)
            if current is None:
                return None
            now_store = self.lease_store.now_s()
            if current.state == "active" and current.expires_at_s > now_store and current.pod_ip:
                return current
            if current.state == "released" or current.expires_at_s <= now_store:
                return None
        raise TimeoutError(f"Peer gateway claim for {clean_id} did not become ready in time")

    async def ensure_owner_lease(self, hushh_id: str) -> ActiveOwnerLease:
        clean_id = str(hushh_id or "").strip()
        if not _OWNER_ID_RE.fullmatch(clean_id):
            raise HTTPException(
                status_code=400,
                detail={"code": SANDBOX_OWNER_ID_INVALID, "message": "Invalid owner identifier"},
            )
        async with self._lock_for(clean_id):
            await self._finish_retirement(clean_id)
            now_s = self._clock_s()
            edge_phase("lease_check")
            existing = await self._reconcile_local_with_store(clean_id)
            if existing is not None:
                claim_shutdown_s = self._claim_shutdown_seconds()
                claim_margin_s = min(300.0, max(60.0, float(claim_shutdown_s) * 0.25))
                claim_expiring_soon = (
                    existing.claim_expires_at_s > 0
                    and (existing.claim_expires_at_s - now_s) <= claim_margin_s
                )
                claim_extended = False
                new_store_claim_exp: float | None = None
                if claim_expiring_soon:
                    with contextlib.suppress(Exception):
                        if await self._claim_extend(
                            existing.claim_name,
                            idle_shutdown_seconds=claim_shutdown_s,
                        ):
                            existing.claim_expires_at_s = self._clock_s() + float(claim_shutdown_s)
                            new_store_claim_exp = self.lease_store.now_s() + float(claim_shutdown_s)
                            claim_extended = True
                claim_hard_expired = (
                    existing.claim_expires_at_s > 0
                    and not claim_extended
                    and now_s >= (existing.claim_expires_at_s - 15.0)
                )

                # The pod holds one signed model token for the life of its lease. Sentinel runs
                # as several stateless replicas and each verifies that token from its signed
                # expiry; move idle owners to a fresh lease before expiry without interrupting
                # active streams in the 300s window, and still rotate once hard-expired (<=30s)
                # because the signed token dies on every Sentinel replica at expiry.
                expiring_soon = (
                    existing.surrogate_expires_at_s > 0
                    and (existing.surrogate_expires_at_s - now_s) <= 300.0
                )
                hard_expired = (
                    existing.surrogate_expires_at_s > 0
                    and now_s >= existing.surrogate_expires_at_s - 30.0
                )
                has_inflight = existing.active_http_count > 0 or existing.active_ws_count > 0
                should_rotate_claim = (not has_inflight) and (
                    claim_hard_expired or (claim_expiring_soon and not claim_extended)
                )
                should_rotate_surrogate = hard_expired or (expiring_soon and not has_inflight)
                if should_rotate_claim or should_rotate_surrogate:
                    await self._retire_locked(existing)
                else:
                    if (
                        self.sentinel_control is not None
                        and hasattr(self.sentinel_control, "set_lease_policy_with_ip")
                        and (now_s - existing.last_sentinel_sync_s) >= 30.0
                    ):
                        policy_params = inspect.signature(
                            self.sentinel_control.set_lease_policy_with_ip
                        ).parameters
                        sync_kwargs: dict[str, Any] = {
                            "lease_id": existing.lease_id,
                            "owner_id": clean_id,
                            "pod_ip": existing.pod_ip,
                        }
                        if "domain_rules" in policy_params:
                            sync_kwargs["domain_rules"] = self._build_lease_domain_rules()
                        if (
                            "surrogate_ttl_seconds" in policy_params
                            and existing.surrogate_expires_at_s > now_s
                        ):
                            sync_kwargs["surrogate_ttl_seconds"] = max(
                                60, int(existing.surrogate_expires_at_s - now_s)
                            )
                        with contextlib.suppress(Exception):
                            await _settle_operations(self._sentinel_set_policy(**sync_kwargs))
                            existing.last_sentinel_sync_s = now_s
                    if existing.generation > 0:
                        renewed = await self.lease_store.renew_lease(
                            clean_id,
                            generation=existing.generation,
                            lease_id=existing.lease_id,
                            lease_ttl_seconds=self._store_lease_ttl_seconds(),
                            keeps_awake=True,
                            claim_expires_at_s=new_store_claim_exp,
                        )
                        if renewed is None:
                            # Superseded by another gateway replica; drop stale local cache
                            # and re-acquire/hydrate below.
                            self._leases.pop(clean_id, None)
                            existing = None
                        else:
                            existing.last_store_renew_s = self._clock_s()
                    if existing is not None:
                        existing.last_activity_s = now_s
                        return existing

            claim_shutdown_s = self._claim_shutdown_seconds()
            edge_phase("claim")
            surrogate_ttl = (
                max(14400, min(28800, int(self.idle_timeout_s * 8)))
                if self.sentinel_control is not None
                and hasattr(self.sentinel_control, "mint_model_surrogate")
                else 0
            )
            for claim_attempt in range(3):
                lease_id = f"lease_{secrets.token_hex(12)}"
                acquire = await self.lease_store.try_acquire_claim(
                    clean_id,
                    gateway_instance_id=self.gateway_instance_id,
                    warm_pool_name=self.warm_pool_name,
                    lease_id=lease_id,
                    idle_timeout_seconds=int(self.idle_timeout_s),
                    claiming_ttl_seconds=self.claiming_lease_ttl_s,
                )
                if not acquire.acquired:
                    peer = acquire.lease
                    if peer.state == "active" and peer.pod_ip:
                        hydrated = self._hydrate_local_lease(peer)
                        self._leases[clean_id] = hydrated
                        return hydrated
                    awaited_peer = await self._wait_for_peer_claim(clean_id)
                    if awaited_peer is not None:
                        hydrated = self._hydrate_local_lease(awaited_peer)
                        self._leases[clean_id] = hydrated
                        return hydrated
                    continue

                generation = acquire.lease.generation
                claim_name = acquire.lease.claim_name
                if acquire.superseded is not None:
                    await self._cleanup_untracked_claim(
                        lease_id=acquire.superseded.lease_id,
                        claim_name=acquire.superseded.claim_name,
                    )

                if not self._try_enter_wake():
                    await self.lease_store.complete_retirement(
                        clean_id, generation=generation, lease_id=lease_id
                    )
                    retry_after, queue_hint = self.build_high_demand_hint(wake_saturated=True)
                    raise GatewayHighDemandError(
                        retry_after_seconds=retry_after,
                        queue_hint=queue_hint,
                    )

                claim_created_at_s = self._clock_s()
                store_claim_created_at_s = self.lease_store.now_s()
                claim: asyncio.Task[ClaimedSandboxEndpoint] | None = None
                try:
                    claim = asyncio.create_task(
                        self._claim_create(
                            claim_name=claim_name,
                            billing_space_id=clean_id,
                            warm_pool_name=self.warm_pool_name,
                            idle_shutdown_seconds=claim_shutdown_s,
                            timeout_s=self.claim_timeout_s,
                        )
                    )
                    endpoint, placement_epoch = await _settle_operations(
                        claim, self._resolve_owner_placement_epoch(clean_id)
                    )
                    pub_b64, pod_key_id = await self._activate_claimed_sandbox(
                        hushh_id=clean_id,
                        lease_id=lease_id,
                        endpoint=endpoint,
                        placement_epoch=placement_epoch,
                    )
                    activated_at_s = self._clock_s()
                    store_activated_at_s = self.lease_store.now_s()
                    store_claim_exp_s = store_claim_created_at_s + float(claim_shutdown_s)
                    store_surrogate_exp_s = (
                        store_activated_at_s + float(surrogate_ttl) if surrogate_ttl > 0 else None
                    )
                    stored_active = await self.lease_store.activate_lease(
                        clean_id,
                        generation=generation,
                        lease_id=lease_id,
                        gateway_instance_id=self.gateway_instance_id,
                        sandbox_name=endpoint.sandbox_name,
                        pod_ip=endpoint.pod_ip,
                        pod_port=endpoint.port,
                        pod_key_id=pod_key_id,
                        pod_public_key=pub_b64,
                        claim_uid=endpoint.claim_uid,
                        lease_ttl_seconds=self._store_lease_ttl_seconds(),
                        claim_expires_at_s=store_claim_exp_s,
                        surrogate_expires_at_s=store_surrogate_exp_s,
                    )
                    lease = self._hydrate_local_lease(
                        stored_active,
                        local_claim_expires_at_s=claim_created_at_s + float(claim_shutdown_s),
                        local_surrogate_expires_at_s=(
                            activated_at_s + float(surrogate_ttl) if surrogate_ttl > 0 else 0.0
                        ),
                    )
                    lease.last_activity_s = activated_at_s
                    lease.last_sentinel_sync_s = activated_at_s
                    self._leases[clean_id] = lease
                    return lease
                except LeaseGenerationFencedError:
                    # Another gateway superseded our generation while we activated; retire ONLY
                    # our own superseded claim/Sentinel lease and route to the winner if active.
                    await self._cleanup_untracked_claim(lease_id=lease_id, claim_name=claim_name)
                    latest = await self.lease_store.get_lease(clean_id)
                    if (
                        latest is not None
                        and latest.state == "active"
                        and latest.expires_at_s > self.lease_store.now_s()
                        and latest.pod_ip
                    ):
                        hydrated = self._hydrate_local_lease(latest)
                        self._leases[clean_id] = hydrated
                        return hydrated
                    raise
                except SandboxClaimAlreadyExistsError:
                    # Kubernetes itself rejected a duplicate deterministic claim name (409).
                    # Never delete that claim; release our store attempt only if still ours.
                    await self.lease_store.complete_retirement(
                        clean_id, generation=generation, lease_id=lease_id
                    )
                    latest = await self.lease_store.get_lease(clean_id)
                    if (
                        latest is not None
                        and latest.state == "active"
                        and latest.expires_at_s > self.lease_store.now_s()
                        and latest.pod_ip
                    ):
                        hydrated = self._hydrate_local_lease(latest)
                        self._leases[clean_id] = hydrated
                        return hydrated
                    raise
                except (Exception, asyncio.CancelledError) as exc:
                    # The allocation task is settled, even if its caller was cancelled.
                    # A failed POST (including 409) never authorizes deleting that name.
                    if claim is not None and not claim.cancelled():
                        error = claim.exception()
                        if error is None:
                            await self.lease_store.begin_retirement(
                                clean_id, generation=generation, lease_id=lease_id
                            )
                            self._retiring[clean_id] = _Retirement(
                                lease_id,
                                claim_name,
                                generation=generation,
                                store_lease_id=lease_id,
                            )
                            await self._finish_retirement(clean_id)
                        elif isinstance(error, SandboxClaimCleanupPending):
                            await self.lease_store.begin_retirement(
                                clean_id, generation=generation, lease_id=lease_id
                            )
                            self._retiring[clean_id] = _Retirement(
                                None,
                                claim_name,
                                generation=generation,
                                store_lease_id=lease_id,
                            )
                        else:
                            await self.lease_store.complete_retirement(
                                clean_id, generation=generation, lease_id=lease_id
                            )
                    else:
                        await self.lease_store.complete_retirement(
                            clean_id, generation=generation, lease_id=lease_id
                        )
                    if claim_attempt == 0 and isinstance(exc, SandboxStandbyUnreachableError):
                        continue
                    raise
                finally:
                    self._leave_wake()

            raise RuntimeError("Sandbox claim failed to resolve endpoint")

    async def release_owner_lease(
        self, hushh_id: str, *, drain_timeout_s: float = 15.0
    ) -> dict[str, Any] | None:
        clean_id = str(hushh_id or "").strip()
        async with self._lock_for(clean_id):
            await self._finish_retirement(clean_id)
            lease = await self._reconcile_local_with_store(clean_id)
            if lease is None:
                return None
            if drain_timeout_s > 0 and lease.active_http_count > 0:
                deadline = time.monotonic() + float(drain_timeout_s)
                while lease.active_http_count > 0 and time.monotonic() < deadline:
                    await asyncio.sleep(0.05)
            await self._retire_locked(lease)
            return {
                "hushh_id": lease.hushh_id,
                "lease_id": lease.lease_id,
                "claim_name": lease.claim_name,
                "sandbox_name": lease.sandbox_name,
                "generation": lease.generation,
                "released": True,
            }

    def _idle(self, lease: ActiveOwnerLease) -> bool:
        return (
            lease.active_ws_count == 0
            and lease.active_http_count == 0
            and self._clock_s() - lease.last_activity_s >= self.idle_timeout_s
        )

    async def reap_idle_leases(self) -> list[str]:
        # Keep the observed object, never just a stale list of owner IDs.
        candidates = {key: lease for key, lease in self._leases.items() if self._idle(lease)}
        reaped: list[str] = []
        for owner in [*self._retiring, *candidates]:
            try:
                async with self._lock_for(owner):
                    await self._finish_retirement(owner)
                    lease = candidates.get(owner)
                    if lease is not None and self._leases.get(owner) is lease and self._idle(lease):
                        if lease.generation > 0:
                            authoritative = await self.lease_store.get_lease(owner)
                            if (
                                authoritative is None
                                or authoritative.generation != lease.generation
                                or authoritative.lease_id != lease.lease_id
                                or authoritative.state != "active"
                            ):
                                self._leases.pop(owner, None)
                                continue
                            store_idle = self.lease_store.now_s() - authoritative.last_activity_at_s
                            if store_idle < self.idle_timeout_s:
                                # Peer replica recently routed active traffic; keep alive.
                                lease.last_activity_s = self._clock_s() - max(0.0, store_idle)
                                continue
                        if await self._retire_locked(lease):
                            reaped.append(owner)
            except Exception as exc:
                # One failed dependency must not terminate the periodic sweep.
                logger.warning("sandbox_edge.retirement_pending error_type=%s", type(exc).__name__)
        return reaped


class _GuardedStreamingResponse(StreamingResponse):
    """A stream that runs ``on_close`` once however the response ends.

    A generator's ``finally`` never runs when the client is gone before the first body
    chunk, so per-request counters are settled here as well.
    """

    def __init__(
        self,
        content: AsyncIterator[bytes],
        *,
        on_close: Callable[[], Awaitable[None]],
        status_code: int,
        headers: dict[str, str],
    ) -> None:
        super().__init__(content, status_code=status_code, headers=headers)
        self._on_close = on_close

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._on_close()


def _filter_headers(headers: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in headers.items():
        if str(k).lower() in _HOP_BY_HOP_HEADERS:
            continue
        out[str(k)] = str(v)
    return out


def _overlay_response_headers(
    resp_headers: dict[str, str],
    *,
    pod_key_id: str,
    cors_hdrs: dict[str, str],
) -> None:
    """Replace upstream case-variant CORS and pod-key headers without duplicating ASGI headers."""
    drop_lower = {"x-hussh-pod-key-id"}
    if cors_hdrs:
        drop_lower.add("vary")
        drop_lower.update(k.lower() for k in cors_hdrs)
    for existing in [
        k
        for k in list(resp_headers)
        if k.lower() in drop_lower or (cors_hdrs and k.lower().startswith("access-control-"))
    ]:
        resp_headers.pop(existing, None)
    resp_headers["X-Hussh-Pod-Key-Id"] = pod_key_id
    resp_headers.update(cors_hdrs)


def _b64url_decode_strict(segment: str, *, hct: bool = False) -> bytes | None:
    # issue_token retains padding on the HCT payload. Keep PST, OIDC and
    # owner bindings unpadded, and never rewrite the forwarded credential.
    original = segment
    if hct:
        segment = segment.rstrip("=")
    if not segment or not _B64URL_RE.fullmatch(segment):
        return None
    try:
        decoded = base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
    except ValueError:
        return None
    if hct:
        # Reject partial/excess padding and aliases with nonzero unused bits.
        canonical = base64.urlsafe_b64encode(decoded).decode("ascii")
        if original not in (canonical, canonical.rstrip("=")):
            return None
    return decoded


def _parse_ed25519_public_keys(raw: str) -> dict[str, bytes]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    keys: dict[str, bytes] = {}
    for kid, value in parsed.items():
        if not isinstance(kid, str) or not kid.strip():
            continue
        material = str(value or "").strip()
        decoded: bytes | None = None
        for decoder in (base64.b64decode, base64.urlsafe_b64decode):
            try:
                candidate = decoder(material + "=" * (-len(material) % 4))
            except Exception:  # noqa: BLE001
                continue
            if len(candidate) == 32:
                decoded = candidate
                break
        if decoded is not None:
            keys[kid.strip()] = decoded
    return keys


def _verify_ed25519_if_key_held(
    payload: bytes, signature: str, keys: dict[str, bytes], *, hct: bool = False
) -> bool:
    if not signature.startswith("ed25519."):
        return False
    kid, sep, encoded = signature[len("ed25519.") :].partition(".")
    if not sep or not kid or not encoded:
        return False
    sig_bytes = _b64url_decode_strict(encoded, hct=hct)
    if sig_bytes is None or len(sig_bytes) != 64:
        return False
    public_raw = keys.get(kid)
    if public_raw is None:
        return True
    try:
        Ed25519PublicKey.from_public_bytes(public_raw).verify(sig_bytes, payload)
        return True
    except (InvalidSignature, ValueError):
        return False


def _validate_pst1_token(token: str, *, owner: str, now_s: int) -> tuple[int, str] | None:
    if not token.startswith("pst1.") or len(token) > 4096:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    body_b64, sep, mac_b64 = token[5:].partition(".")
    if not sep or "." in mac_b64:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    body_bytes = _b64url_decode_strict(body_b64)
    mac_bytes = _b64url_decode_strict(mac_b64)
    if body_bytes is None or mac_bytes is None or len(mac_bytes) < 16:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    try:
        claims = json.loads(body_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if not isinstance(claims, dict):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    claim_owner = str(claims.get("hushh_id") or "").strip()
    sid = str(claims.get("sid") or "").strip()
    role = str(claims.get("role") or "").strip()
    exp = claims.get("exp")
    if (
        not claim_owner
        or not sid
        or not role
        or isinstance(exp, bool)
        or not isinstance(exp, (int, float))
    ):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if claim_owner != owner:
        return 403, SANDBOX_OWNER_MISMATCH
    if int(exp) <= now_s - _EDGE_CLOCK_SKEW_S:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    return None


def _validate_hct_token(
    token: str, *, now_ms: int, ed25519_keys: dict[str, bytes]
) -> tuple[int, str] | None:
    if not token.startswith("HCT:") or len(token) > 4096:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    encoded, sep, sig = token[4:].partition(".")
    if not sep or not encoded or not sig:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    raw_bytes = _b64url_decode_strict(encoded, hct=True)
    if raw_bytes is None:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    try:
        raw = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    parts = raw.split("|")
    if not (len(parts) == 5 or (len(parts) == 6 and parts[5] == "commercial")):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    user_id, agent_id, scope, issued, expires = parts[:5]
    if not user_id.strip() or not agent_id.strip() or not scope.strip():
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    try:
        int(issued)
        expires_ms = int(expires)
    except ValueError:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if expires_ms <= now_ms - _EDGE_CLOCK_SKEW_S * 1000:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if sig.startswith("ed25519.") and not _verify_ed25519_if_key_held(
        raw_bytes, sig, ed25519_keys, hct=True
    ):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    return None


def _validate_oidc_jwt(token: str, *, owner: str, now_s: int) -> tuple[int, str] | None:
    if len(token) > 8192:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    parts = token.split(".")
    if len(parts) != 3:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    hdr_bytes = _b64url_decode_strict(parts[0])
    pay_bytes = _b64url_decode_strict(parts[1])
    sig_bytes = _b64url_decode_strict(parts[2])
    if hdr_bytes is None or pay_bytes is None or sig_bytes is None or len(sig_bytes) < 16:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    try:
        hdr = json.loads(hdr_bytes.decode("utf-8"))
        payload = json.loads(pay_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if not isinstance(hdr, dict) or not isinstance(payload, dict):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    alg = hdr.get("alg")
    exp = payload.get("exp")
    if (
        not isinstance(alg, str)
        or not alg.strip()
        or alg.strip().lower() == "none"
        or isinstance(exp, bool)
        or not isinstance(exp, (int, float))
    ):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if int(exp) <= now_s - _EDGE_CLOCK_SKEW_S:
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    if not any(
        isinstance(payload.get(field), str) and str(payload.get(field) or "").strip()
        for field in ("iss", "sub", "aud", "email")
    ):
        return 401, SANDBOX_CALLER_UNAUTHORIZED
    raw_aud = payload.get("aud")
    audiences = (
        [raw_aud]
        if isinstance(raw_aud, str)
        else list(raw_aud)
        if isinstance(raw_aud, list)
        else []
    )
    for aud_item in audiences:
        if not isinstance(aud_item, str):
            continue
        match = _EDGE_JWT_OWNER_RE.search(aud_item)
        if match and match.group(1) != owner:
            return 403, SANDBOX_OWNER_MISMATCH
    return None


def _extract_bearer(raw_auth: str) -> tuple[bool, str]:
    scheme, _, value = raw_auth.strip().partition(" ")
    if scheme.lower() != "bearer":
        return False, ""
    cleaned = value.strip()
    return (bool(cleaned), cleaned)


def _authorize_admin(request: Request, manager: SandboxEdgeGatewayManager) -> None:
    expected = manager.admin_header_value
    if not expected:
        raise HTTPException(status_code=503, detail={"code": "EDGE_ADMIN_UNCONFIGURED"})
    supplied = str(request.headers.get("x-edge-admin-token") or "").strip()
    if not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail={"code": "EDGE_ADMIN_UNAUTHORIZED"})


def create_sandbox_edge_gateway_app(
    manager: SandboxEdgeGatewayManager,
    *,
    enable_reaper: bool = True,
) -> FastAPI:
    """Create stateless Cloud Run TLS Edge Gateway routing directly to GKE sandbox IPs."""

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):
        try:
            await manager.hydrate_from_store()
        except Exception as exc:  # noqa: BLE001 - startup hydration is best-effort; on-demand pickup heals
            logger.warning("sandbox_edge.startup_hydrate_failed error_type=%s", type(exc).__name__)
        task: asyncio.Task[None] | None = None
        if enable_reaper:
            interval = min(30.0, max(0.05, manager.idle_timeout_s / 3.0))

            async def _reap_loop() -> None:
                while True:
                    await asyncio.sleep(interval)
                    await manager.renew_active_leases()
                    await manager.reap_idle_leases()

            task = asyncio.create_task(_reap_loop())
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            await manager.aclose()

    gateway: FastAPI = create_hardened_edge_gateway(
        title="Hussh Sandbox Edge Gateway", lifespan=_lifespan, deploy_env=manager.deploy_env
    )
    gateway.add_middleware(EdgeRequestTiming)
    gateway.state.manager = manager

    @gateway.get("/healthz")
    @gateway.get("/health")
    async def healthz() -> dict[str, Any]:
        return {
            "status": "edge_gateway_ready",
            "gateway_instance_id": manager.gateway_instance_id,
            "active_leases": manager.active_count(),
            "inflight_requests": manager.global_inflight(),
            "max_concurrent_requests": manager.max_concurrent_requests,
            "idle_timeout_s": manager.idle_timeout_s,
            "claim_safety_ttl_s": manager.claim_safety_ttl_s,
        }

    @gateway.get("/internal/leases/{hushh_id}")
    async def inspect_lease(hushh_id: str, request: Request) -> dict[str, Any]:
        _authorize_admin(request, manager)
        lease = await manager.resolve_running_lease(hushh_id)
        if lease is None:
            raise HTTPException(status_code=404, detail={"code": "LEASE_NOT_FOUND"})
        return {
            "hushh_id": lease.hushh_id,
            "lease_id": lease.lease_id,
            "claim_name": lease.claim_name,
            "sandbox_name": lease.sandbox_name,
            "pod_ip": lease.pod_ip,
            "pod_key_id": lease.pod_key_id,
            "pod_public_key": lease.pod_public_key,
            "active_ws_count": lease.active_ws_count,
            "generation": lease.generation,
            "gateway_instance_id": lease.gateway_instance_id,
        }

    @gateway.delete("/internal/leases/{hushh_id}")
    async def teardown_lease(hushh_id: str, request: Request) -> dict[str, Any]:
        _authorize_admin(request, manager)
        released = await manager.release_owner_lease(hushh_id)
        if released is None:
            raise HTTPException(status_code=404, detail={"code": "LEASE_NOT_FOUND"})
        return released

    async def _bridge_pod_websocket(
        websocket: WebSocket,
        hushh_id: str,
        *,
        upstream_path: str,
        include_voice_headers: bool = False,
    ) -> None:
        if not _OWNER_ID_RE.fullmatch(hushh_id):
            await websocket.close(code=1008, reason="Invalid owner identifier")
            return
        gateway_slot = manager.try_acquire_gateway_slot(background=False)
        if gateway_slot is None:
            await websocket.close(
                code=1013,
                reason="One is helping a lot of people right now. Please try again shortly.",
            )
            return
        try:
            lease = await manager.ensure_owner_lease(hushh_id)
        except GatewayHighDemandError:
            gateway_slot.release()
            await websocket.close(
                code=1013,
                reason="One is helping a lot of people right now. Please try again shortly.",
            )
            return
        except Exception:
            gateway_slot.release()
            raise
        query_string = str(websocket.url.query or "").strip()
        upstream_url = f"ws://{lease.pod_ip}:{lease.port}{upstream_path}" + (
            f"?{query_string}" if query_string else ""
        )
        forward_headers: dict[str, str] = {}
        auth_header = str(websocket.headers.get("authorization") or "").strip()
        if auth_header:
            forward_headers["Authorization"] = auth_header
        incarnation_header = str(websocket.headers.get("x-browser-pod-incarnation") or "").strip()
        if incarnation_header and len(incarnation_header) <= 256:
            forward_headers["X-Browser-Pod-Incarnation"] = incarnation_header
        if include_voice_headers:
            for hdr_name in ("X-Consent-Token", "X-Hussh-Voice-Session"):
                hdr_val = str(websocket.headers.get(hdr_name.lower()) or "").strip()
                if hdr_val and len(hdr_val) <= 4096:
                    forward_headers[hdr_name] = hdr_val
            for raw_key, raw_val in websocket.headers.items():
                key_lower = str(raw_key or "").lower()
                clean_val = str(raw_val or "").strip()
                if (
                    key_lower.startswith("x-hussh-")
                    and key_lower.endswith("-grant")
                    and 0 < len(clean_val) <= 4096
                ):
                    canon = "-".join(part.capitalize() for part in key_lower.split("-"))
                    forward_headers[canon] = clean_val

        accepted = False
        lease.active_ws_count += 1
        try:
            async with websockets.connect(
                upstream_url,
                additional_headers=forward_headers,
                open_timeout=max(2.0, min(15.0, manager.proxy_connect_timeout_s * 2.0)),
                max_size=5 * 1024 * 1024,
            ) as upstream_ws:
                await websocket.accept()
                accepted = True

                async def _client_to_upstream() -> None:
                    while True:
                        msg = await websocket.receive()
                        msg_type = msg.get("type")
                        if msg_type == "websocket.disconnect":
                            await upstream_ws.close()
                            return
                        lease.last_activity_s = manager._clock_s()
                        with contextlib.suppress(Exception):
                            await manager.maybe_renew_active_lease(lease, keeps_awake=True)
                        if msg.get("text") is not None:
                            await upstream_ws.send(str(msg["text"]))
                        elif msg.get("bytes") is not None:
                            await upstream_ws.send(bytes(msg["bytes"]))

                async def _upstream_to_client() -> None:
                    try:
                        async for payload in upstream_ws:
                            lease.last_activity_s = manager._clock_s()
                            with contextlib.suppress(Exception):
                                await manager.maybe_renew_active_lease(lease, keeps_awake=True)
                            if isinstance(payload, bytes):
                                await websocket.send_bytes(payload)
                            else:
                                await websocket.send_text(str(payload))
                        if upstream_path == "/api/one/puppy/relay":
                            await websocket.close(
                                code=upstream_ws.close_code or 1000,
                                reason=upstream_ws.close_reason or "",
                            )
                    except ConnectionClosed as closed:
                        rc = getattr(closed, "rcvd", None)
                        code = rc.code if rc and 1000 <= rc.code <= 4999 else 1000
                        reason = rc.reason if rc and rc.reason else ""
                        with contextlib.suppress(Exception):
                            await websocket.close(code=code, reason=reason)

                tasks = [
                    asyncio.create_task(_client_to_upstream()),
                    asyncio.create_task(_upstream_to_client()),
                ]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    # An ASGI cancellation can interrupt the wait itself. Keep the
                    # lease active until both forwarding loops have finished.
                    for task in tasks:
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                for task in tasks:
                    if not task.cancelled():
                        task.result()
        except WebSocketDisconnect:
            return
        except ConnectionClosed as closed:
            if not accepted:
                await websocket.accept()
            rc = getattr(closed, "rcvd", None)
            code = rc.code if rc and 1000 <= rc.code <= 4999 else 1008
            reason = rc.reason if rc and rc.reason else "Upstream relay closed"
            with contextlib.suppress(Exception):
                await websocket.close(code=code, reason=reason)
        except InvalidStatus as rejected:
            status = int(getattr(getattr(rejected, "response", None), "status_code", 0) or 0)
            code = 1008 if status in {401, 403} else 1011
            with contextlib.suppress(Exception):
                await websocket.close(code=code, reason="Upstream WebSocket rejected")
        except Exception:  # noqa: BLE001 - refuse unestablished upstream cleanly
            with contextlib.suppress(Exception):
                await websocket.close(code=1011, reason="Sandbox relay unavailable")
        finally:
            lease.active_ws_count = max(0, lease.active_ws_count - 1)
            lease.last_activity_s = manager._clock_s()
            gateway_slot.release()

    @gateway.websocket("/u/{hushh_id}/api/one/puppy/relay")
    async def puppy_relay_bridge(websocket: WebSocket, hushh_id: str) -> None:
        from hushh_mcp.services.puppy_placement import puppy_sandbox_relay_enabled

        # Reject unrelated or cross-owner traffic before claiming an owner lease.
        auth = websocket.headers.get("authorization", "")
        owner = str(hushh_id or "").strip()
        if (
            not _OWNER_ID_RE.fullmatch(owner)
            or not puppy_sandbox_relay_enabled(manager.deploy_env)
            or websocket.scope.get("query_string")
            or not re.fullmatch(r"Bearer pst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", auth)
        ):
            await websocket.close(code=1008, reason="Puppy relay unavailable")
            return
        pst_err = _validate_pst1_token(auth[7:], owner=owner, now_s=int(time.time()))
        if pst_err is not None:
            reason = "Owner mismatch" if pst_err[0] == 403 else "Puppy relay unauthorized"
            await websocket.close(code=1008, reason=reason)
            return
        await _bridge_pod_websocket(
            websocket, owner, upstream_path="/api/one/puppy/relay", include_voice_headers=False
        )

    @gateway.websocket("/u/{hushh_id}/api/one/pod/live")
    async def pod_live_voice_bridge(websocket: WebSocket, hushh_id: str) -> None:
        await _bridge_pod_websocket(
            websocket, hushh_id, upstream_path="/api/one/pod/live", include_voice_headers=True
        )

    @gateway.websocket("/u/{hushh_id}/api/one/pod/live/ws")
    async def pod_live_direct_voice_bridge(websocket: WebSocket, hushh_id: str) -> None:
        await _bridge_pod_websocket(
            websocket, hushh_id, upstream_path="/api/one/pod/live/ws", include_voice_headers=False
        )

    @gateway.websocket("/u/{hushh_id}/api/one/pod/browser/tasks/{task_id}/stream")
    async def pod_browser_task_stream_bridge(
        websocket: WebSocket, hushh_id: str, task_id: str
    ) -> None:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", task_id or ""):
            await websocket.close(code=1008, reason="Invalid task identifier")
            return
        await _bridge_pod_websocket(
            websocket,
            hushh_id,
            upstream_path=f"/api/one/pod/browser/tasks/{task_id}/stream",
            include_voice_headers=False,
        )

    _STATIC_CORS_ALLOW_HEADERS = (
        "Authorization, Content-Type, Accept, Cache-Control, Pragma, Last-Event-ID, "
        "X-Consent-Token, X-Session-Token, X-Pod-Session, X-Request-Id, X-Correlation-Id, "
        "X-Trace-Id, X-Cloud-Trace-Context, X-Request-Timestamp-Ms, X-Idempotency-Key, "
        "X-Hussh-Client-Version, X-Hushh-Client-Version, X-Hushh-Consent, X-Hushh-Deploy-Sha, "
        "X-Hushh-Web-Release, X-Hushh-Auth-Refresh-Retry, X-Hussh-Chat-Key, X-Hussh-Local-Uid, "
        "X-One-Chat-Transport, X-Browser-Pod-Incarnation, X-Browser-Task-Id, X-Browser-Pod-Id, "
        "X-Browser-Control-Epoch, X-Browser-Sequence, X-Browser-Revision, X-Files-Library-Id, "
        "X-Files-Mutation-Lease, X-Cipher-Mime-Type, X-Cipher-Plaintext-Bytes, X-Cipher-Sha256, "
        "X-Cipher-Ttl-Seconds, X-PKM-Chunk-Index, X-PKM-Ingestion-Id, X-Voice-Turn-Id"
    )

    def _cors_headers(request: Request) -> dict[str, str]:
        origin = str(request.headers.get("origin") or "").strip().rstrip("/")
        if not origin or origin not in manager.allowed_app_origins:
            return {}
        return {
            "Access-Control-Allow-Origin": origin,
            "Vary": "Origin",
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
            "Access-Control-Allow-Headers": _STATIC_CORS_ALLOW_HEADERS,
            "Access-Control-Expose-Headers": (
                "X-Hussh-Pod-Key-Id, X-Hussh-Pod-State, "
                "X-Browser-Pod-Incarnation, X-Browser-Task-Id, X-Browser-Pod-Id, "
                "X-Browser-Control-Epoch, X-Browser-Sequence, X-Browser-Next-Sequence, "
                "X-Browser-Revision, X-Browser-Width, X-Browser-Height"
            ),
            "Access-Control-Max-Age": "86400",
        }

    def _high_demand_response(
        request: Request,
        *,
        retry_after_seconds: int | None = None,
        queue_hint: dict[str, Any] | None = None,
        message: str = ONE_HIGH_DEMAND_MESSAGE,
        wake_saturated: bool = False,
    ) -> JSONResponse:
        edge_refused("gateway_high_demand")
        if retry_after_seconds is None or queue_hint is None:
            computed_retry, computed_hint = manager.build_high_demand_hint(
                wake_saturated=wake_saturated
            )
            retry_after = retry_after_seconds if retry_after_seconds is not None else computed_retry
            hint = queue_hint if queue_hint is not None else computed_hint
        else:
            retry_after = retry_after_seconds
            hint = queue_hint
        retry_after = max(1, int(retry_after))
        headers = {
            "X-Hussh-Pod-State": "waking",
            "Retry-After": str(retry_after),
            "Cache-Control": "no-store",
            **_cors_headers(request),
        }
        return JSONResponse(
            status_code=503,
            content={
                "code": ONE_HIGH_DEMAND_CODE,
                "retry_after_seconds": retry_after,
                "queue_hint": hint,
                "message": message,
            },
            headers=headers,
        )

    def _waking_response(request: Request) -> JSONResponse:
        edge_refused("pod_waking")
        headers = {
            "X-Hussh-Pod-State": "waking",
            "Cache-Control": "no-store",
            **_cors_headers(request),
        }
        return JSONResponse(
            status_code=503,
            content={"code": SANDBOX_WAKING_CODE, "message": "Personal sandbox is waking up"},
            headers=headers,
        )

    def _owner_busy_response(request: Request) -> JSONResponse:
        edge_refused("owner_slots_full")
        # "waking" tells the app the request never reached the agent, so retrying is safe.
        headers = {
            "X-Hussh-Pod-State": "waking",
            "Retry-After": str(_OWNER_BUSY_RETRY_AFTER_S),
            "Cache-Control": "no-store",
            **_cors_headers(request),
        }
        return JSONResponse(
            status_code=503,
            content={
                "code": SANDBOX_OWNER_BUSY_CODE,
                "message": "Your private agent is busy with other requests. Try again shortly.",
            },
            headers=headers,
        )

    def _not_running_response(request: Request) -> JSONResponse:
        edge_refused("pod_not_running")
        # Same retryable shape as "waking": the request never reached an agent. The code says
        # nothing is starting; only chat, the app opening or POST /api/one/pod/wake starts it.
        headers = {
            "X-Hussh-Pod-State": "waking",
            "Retry-After": str(_NOT_RUNNING_RETRY_AFTER_S),
            "Cache-Control": "no-store",
            **_cors_headers(request),
        }
        return JSONResponse(
            status_code=503,
            content={
                "code": SANDBOX_NOT_RUNNING_CODE,
                "message": "Your private agent is not running. It starts when you open One.",
            },
            headers=headers,
        )

    def _unavailable_response(
        request: Request,
        *,
        code: str = SANDBOX_HYDRATION_FAILED_CODE,
        phase: str = "unlocking",
        message: str = "Personal sandbox could not finish starting",
    ) -> JSONResponse:
        edge_refused("pod_start_failed")
        headers = {
            "X-Hussh-Pod-State": "unavailable",
            "Cache-Control": "no-store",
            **_cors_headers(request),
        }
        return JSONResponse(
            status_code=503,
            content={"detail": {"code": code, "phase": phase, "message": message}},
            headers=headers,
        )

    def _caller_refused_response(
        request: Request, *, status_code: int, code: str, message: str
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status_code,
            content={"detail": {"code": code, "message": message}},
            headers={"Cache-Control": "no-store", **_cors_headers(request)},
        )

    async def _authorize_owner_edge_caller(
        request: Request,
        owner: str,
        clean_sub: str,
        *,
        scheduled_worker: bool,
    ) -> Response | None:
        """Fail closed before allocating an owner slot or waking a cold sandbox.

        Rejects unauthenticated, malformed, expired, or cross-owner callers at the edge
        while preserving legitimate signed-in Web/iOS/Android pod sessions, Hub OIDC
        relays, session bootstrap handshakes, health probes, and verified worker calls.
        """
        if scheduled_worker:
            return None

        asserted_pod_id = str(request.headers.get("x-hushh-pod-id") or "").strip()
        if asserted_pod_id and asserted_pod_id != owner:
            return _caller_refused_response(
                request,
                status_code=403,
                code=SANDBOX_OWNER_MISMATCH,
                message="Caller identity does not match target owner",
            )

        now_s = int(time.time())
        now_ms = now_s * 1000
        has_valid_credential = False

        raw_pod_session = str(request.headers.get("x-pod-session") or "").strip()
        if raw_pod_session:
            err = _validate_pst1_token(raw_pod_session, owner=owner, now_s=now_s)
            if err is not None:
                return _caller_refused_response(
                    request,
                    status_code=err[0],
                    code=err[1],
                    message="Caller pod session is not authorized for this owner",
                )
            has_valid_credential = True

        raw_consent = str(request.headers.get("x-consent-token") or "").strip()
        if raw_consent:
            err = _validate_hct_token(
                raw_consent,
                now_ms=now_ms,
                ed25519_keys=manager._consent_ed25519_keys,
            )
            if err is not None:
                return _caller_refused_response(
                    request,
                    status_code=err[0],
                    code=err[1],
                    message="Caller consent token is invalid or expired",
                )
            has_valid_credential = True

        raw_auth = str(request.headers.get("authorization") or "").strip()
        if raw_auth:
            is_bearer, token = _extract_bearer(raw_auth)
            if not is_bearer:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Valid bearer credential is required",
                )
            if token.startswith("pst1."):
                err = _validate_pst1_token(token, owner=owner, now_s=now_s)
            elif token.startswith("HCT:"):
                err = _validate_hct_token(
                    token,
                    now_ms=now_ms,
                    ed25519_keys=manager._consent_ed25519_keys,
                )
            elif token.count(".") == 2:
                err = _validate_oidc_jwt(token, owner=owner, now_s=now_s)
            else:
                err = (401, SANDBOX_CALLER_UNAUTHORIZED)
            if err is not None:
                return _caller_refused_response(
                    request,
                    status_code=err[0],
                    code=err[1],
                    message=(
                        "Caller identity does not match target owner"
                        if err[0] == 403
                        else "Caller credential is invalid or expired"
                    ),
                )
            has_valid_credential = True

        norm_sub = clean_sub.rstrip("/")
        method = request.method.upper()

        if method in {"GET", "HEAD"} and norm_sub in _EDGE_PUBLIC_HEALTH_PATHS:
            return None

        if method == "POST" and norm_sub == _EDGE_SESSION_CHALLENGE_PATH:
            raw_len = str(request.headers.get("content-length") or "").strip()
            if raw_len.isdigit() and int(raw_len) > _EDGE_HANDSHAKE_MAX_BODY_BYTES:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Malformed session challenge request",
                )
            raw_body = await request.body()
            if len(raw_body) > _EDGE_HANDSHAKE_MAX_BODY_BYTES:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Malformed session challenge request",
                )
            try:
                payload = json.loads(raw_body.decode("utf-8")) if raw_body else None
            except (UnicodeDecodeError, ValueError):
                payload = None
            subject = (
                str(payload.get("subjectId") or payload.get("subject_id") or "").strip()
                if isinstance(payload, dict)
                else ""
            )
            if not subject or len(subject) > 128:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Valid subjectId is required for session challenge",
                )
            return None

        if method == "POST" and norm_sub == _EDGE_SESSION_ADMIT_PATH:
            raw_len = str(request.headers.get("content-length") or "").strip()
            if raw_len.isdigit() and int(raw_len) > _EDGE_HANDSHAKE_MAX_BODY_BYTES:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Malformed session admission request",
                )
            raw_body = await request.body()
            if len(raw_body) > _EDGE_HANDSHAKE_MAX_BODY_BYTES:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Malformed session admission request",
                )
            try:
                payload = json.loads(raw_body.decode("utf-8")) if raw_body else None
            except (UnicodeDecodeError, ValueError):
                payload = None
            binding = payload.get("binding") if isinstance(payload, dict) else None
            signature = (
                str(payload.get("signature") or "").strip() if isinstance(payload, dict) else ""
            )
            if not isinstance(binding, dict) or not signature.startswith("ed25519."):
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Signed owner binding is required for session admission",
                )
            binding_owner = str(binding.get("hushh_id") or "").strip()
            if not binding_owner:
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Signed owner binding is missing owner identifier",
                )
            if binding_owner != owner:
                return _caller_refused_response(
                    request,
                    status_code=403,
                    code=SANDBOX_OWNER_MISMATCH,
                    message="Signed binding does not match target owner",
                )
            expires_at_ms = binding.get("expires_at_ms")
            if expires_at_ms is not None:
                if (
                    isinstance(expires_at_ms, bool)
                    or not isinstance(expires_at_ms, int)
                    or expires_at_ms <= now_ms - _EDGE_CLOCK_SKEW_S * 1000
                ):
                    return _caller_refused_response(
                        request,
                        status_code=401,
                        code=SANDBOX_CALLER_UNAUTHORIZED,
                        message="Signed owner binding has expired",
                    )
            canonical_binding = json.dumps(
                binding, sort_keys=True, separators=(",", ":"), ensure_ascii=False
            ).encode("utf-8")
            if not _verify_ed25519_if_key_held(
                canonical_binding, signature, manager._consent_ed25519_keys
            ):
                return _caller_refused_response(
                    request,
                    status_code=401,
                    code=SANDBOX_CALLER_UNAUTHORIZED,
                    message="Signed owner binding signature is invalid",
                )
            return None

        if not has_valid_credential:
            return _caller_refused_response(
                request,
                status_code=401,
                code=SANDBOX_CALLER_UNAUTHORIZED,
                message="Caller authentication is required",
            )
        return None

    async def _proxy_owner_http(request: Request, hushh_id: str, subpath: str) -> Response:
        clean_sub = str(subpath or "").lstrip("/")
        if clean_sub == "internal" or clean_sub.startswith("internal/"):
            raise HTTPException(
                status_code=403,
                detail={
                    "code": SANDBOX_INTERNAL_PATH_FORBIDDEN,
                    "message": "Internal sandbox endpoints cannot be reached via public edge",
                },
            )
        if request.method == "OPTIONS":
            if not _OWNER_ID_RE.fullmatch(str(hushh_id or "").strip()):
                raise HTTPException(
                    status_code=400,
                    detail={
                        "code": SANDBOX_OWNER_ID_INVALID,
                        "message": "Invalid owner identifier",
                    },
                )
            return Response(status_code=204, headers=_cors_headers(request))

        from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
            DISPATCH_DEADLINE_SECONDS,
            SANDBOX_WORKER_PATHS,
            sandbox_scheduled_delivery_enabled,
        )

        scheduled_worker = clean_sub.rstrip("/") in {p.lstrip("/") for p in SANDBOX_WORKER_PATHS}
        if scheduled_worker:
            from hushh_mcp.services.scheduler_identity import (
                SchedulerIdentityError,
                verify_scheduler_request,
            )

            if (
                not sandbox_scheduled_delivery_enabled(manager.deploy_env)
                or not manager.schedule_worker_email
                or not manager.pod_url_base
                or not _OWNER_ID_RE.fullmatch(hushh_id)
                or request.method != "POST"
            ):
                raise HTTPException(403, detail={"code": "SCHEDULE_WORKER_REFUSED"})
            try:
                await asyncio.to_thread(
                    verify_scheduler_request,
                    authorization_header=request.headers.get("authorization"),
                    audience=f"{manager.pod_url_base}/u/{hushh_id}",
                    allowed_emails=(manager.schedule_worker_email,),
                )
            except SchedulerIdentityError:
                raise HTTPException(403, detail={"code": "SCHEDULE_WORKER_REFUSED"}) from None

        # The private meeting-file doors answer only while this gateway has them switched on. Checked per
        # request, before a pod is leased, so turning the flag off here withdraws access for pods that are
        # already active as well as new ones, and an off feature never wakes a pod.
        if (
            clean_sub.startswith(_PRIVATE_MEETING_FILE_DOORS)
            and not manager.private_meeting_files_enabled
        ):
            return JSONResponse(
                status_code=404,
                content={
                    "detail": {
                        "code": "CALENDAR_MEETING_FILES_NOT_ENABLED",
                        "reason_code": "calendar_meeting_files_not_enabled",
                    }
                },
                headers={**_cors_headers(request), "Cache-Control": "private, no-store"},
            )

        owner = str(hushh_id or "").strip()
        if not _OWNER_ID_RE.fullmatch(owner):
            raise HTTPException(
                status_code=400,
                detail={"code": SANDBOX_OWNER_ID_INVALID, "message": "Invalid owner identifier"},
            )
        refused = await _authorize_owner_edge_caller(
            request,
            owner,
            clean_sub,
            scheduled_worker=scheduled_worker,
        )
        if refused is not None:
            return refused
        background = background_route(request.method, clean_sub)
        gateway_slot = manager.try_acquire_gateway_slot(background=background is not None)
        if gateway_slot is None:
            return _high_demand_response(request)
        # Every open device holds one live stream, so those are counted apart from requests.
        live_stream = background is not None and background.max_stream_s is not None
        slot = await manager.acquire_owner_slot(
            f"{owner}/live" if live_stream else owner, background=background is not None
        )
        if slot is None:
            gateway_slot.release()
            return _owner_busy_response(request)
        handed_over = False
        try:
            response = await _forward_owner_http(
                request,
                owner,
                clean_sub,
                background=background,
                scheduled_worker=scheduled_worker,
                dispatch_deadline_s=float(DISPATCH_DEADLINE_SECONDS),
                slot=slot,
                gateway_slot=gateway_slot,
            )
            # A stream keeps both slots until the person's connection closes.
            handed_over = isinstance(response, _GuardedStreamingResponse)
            return response
        finally:
            if not handed_over:
                slot.release()
                gateway_slot.release()

    async def _forward_owner_http(
        request: Request,
        hushh_id: str,
        clean_sub: str,
        *,
        background: BackgroundRoute | None,
        scheduled_worker: bool,
        dispatch_deadline_s: float,
        slot: OwnerSlot,
        gateway_slot: GatewayAdmissionSlot,
    ) -> Response:
        body = await request.body()
        req_headers = _filter_headers(request.headers)
        req_headers["X-Forwarded-Prefix"] = f"/u/{hushh_id}"
        qs = request.url.query
        cors_hdrs = _cors_headers(request)
        # Only the person (chat, the app opening, an explicit wake) keeps an agent awake.
        keeps_awake = background is None

        for attempt in range(2):
            if background is not None:
                running = await manager.resolve_running_lease(hushh_id)
                if running is None:
                    return _not_running_response(request)
                lease = running
            else:
                try:
                    edge_phase("lease")
                    lease = await manager.ensure_owner_lease(hushh_id)
                except HTTPException:
                    raise
                except GatewayHighDemandError as exc:
                    edge_failure(exc)
                    return _high_demand_response(
                        request,
                        retry_after_seconds=exc.retry_after_seconds,
                        queue_hint=exc.queue_hint,
                        message=exc.user_message,
                    )
                except SandboxActivationError as exc:
                    edge_failure(exc)
                    return _unavailable_response(
                        request,
                        code=exc.code,
                        phase=exc.phase,
                        message="Personal sandbox could not finish starting. Try again shortly.",
                    )
                except (TimeoutError, httpx.HTTPError, RuntimeError) as exc:
                    edge_failure(exc)
                    return _waking_response(request)

            lease.active_http_count += 1
            if keeps_awake:
                lease.last_activity_s = manager._clock_s()
            target = f"http://{lease.pod_ip}:{lease.port}/{clean_sub}" + (f"?{qs}" if qs else "")
            client = manager._get_proxy_http_client()
            try:
                built = client.build_request(
                    method=request.method,
                    url=target,
                    content=body if body else None,
                    headers=req_headers,
                )
                read_timeout_s: float | None = None
                if scheduled_worker:
                    # A verified Cloud Tasks wake can outlive the interactive read timeout.
                    # Keep normal connect, write, pool and owner-request limits in place.
                    read_timeout_s = dispatch_deadline_s
                elif background is not None:
                    read_timeout_s = background.read_timeout_s
                if read_timeout_s is not None:
                    built.extensions["timeout"] = {
                        **built.extensions["timeout"],
                        "read": read_timeout_s,
                    }
                edge_phase("upstream_headers")
                upstream = await client.send(built, stream=True)
                edge_phase("body")
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                lease.active_http_count = max(0, lease.active_http_count - 1)
                await manager.invalidate_lease(
                    hushh_id,
                    expected_lease_id=lease.lease_id,
                    expected_generation=lease.generation or None,
                )
                if attempt == 0:
                    continue
                edge_failure(exc)
                return _waking_response(request)
            except httpx.RemoteProtocolError as exc:
                edge_failure(exc)
                lease.active_http_count = max(0, lease.active_http_count - 1)
                if attempt == 0 and request.method.upper() in {"GET", "HEAD", "OPTIONS"}:
                    await manager.invalidate_lease(
                        hushh_id,
                        expected_lease_id=lease.lease_id,
                        expected_generation=lease.generation or None,
                    )
                    continue
                return _waking_response(request)
            except httpx.HTTPError as exc:
                edge_failure(exc)
                lease.active_http_count = max(0, lease.active_http_count - 1)
                return _waking_response(request)
            except BaseException:
                lease.active_http_count = max(0, lease.active_http_count - 1)
                raise

            if keeps_awake:
                lease.last_activity_s = manager._clock_s()
            resp_headers = _filter_headers(upstream.headers)
            _overlay_response_headers(
                resp_headers,
                pod_key_id=lease.pod_key_id,
                cors_hdrs=cors_hdrs,
            )

            content_type = str(upstream.headers.get("content-type") or "").lower()
            if content_type.startswith("text/event-stream"):
                resp_headers.setdefault("Cache-Control", "no-cache, no-store, no-transform")
                resp_headers.setdefault("X-Accel-Buffering", "no")
                edge_phase("stream")
                finished = False

                async def _finish(
                    upstream_resp: httpx.Response = upstream,
                    active_lease: ActiveOwnerLease = lease,
                ) -> None:
                    # Runs once whether the stream ends, fails, or the person disconnects
                    # before or during the body, so neither counter can leak.
                    nonlocal finished
                    if finished:
                        return
                    finished = True
                    active_lease.active_http_count = max(0, active_lease.active_http_count - 1)
                    if keeps_awake:
                        active_lease.last_activity_s = manager._clock_s()
                    slot.release()
                    gateway_slot.release()
                    with contextlib.suppress(Exception):
                        await upstream_resp.aclose()

                chat_watch = (
                    ChatStreamTerminalWatch()
                    if request.method.upper() == "POST"
                    and clean_sub.strip("/") == CHAT_STREAM_SUBPATH
                    else None
                )

                async def _stream_sse(
                    upstream_resp: httpx.Response = upstream,
                    active_lease: ActiveOwnerLease = lease,
                    watch: ChatStreamTerminalWatch | None = chat_watch,
                ) -> AsyncIterator[bytes]:
                    ends_at_s = (
                        manager._clock_s() + background.max_stream_s
                        if background is not None and background.max_stream_s is not None
                        else None
                    )
                    try:
                        async for chunk in upstream_resp.aiter_raw():
                            if keeps_awake:
                                active_lease.last_activity_s = manager._clock_s()
                                with contextlib.suppress(Exception):
                                    await manager.maybe_renew_active_lease(
                                        active_lease, keeps_awake=True
                                    )
                            if chunk:
                                if watch is not None:
                                    watch.feed(chunk)
                                yield chunk
                            if ends_at_s is not None and manager._clock_s() >= ends_at_s:
                                return
                        if watch is not None:
                            watch.upstream_closed()
                    finally:
                        await _finish()

                return _GuardedStreamingResponse(
                    _stream_sse(),
                    on_close=_finish,
                    status_code=upstream.status_code,
                    headers=resp_headers,
                )

            try:
                raw_content = await upstream.aread()
            finally:
                lease.active_http_count = max(0, lease.active_http_count - 1)
                if keeps_awake:
                    lease.last_activity_s = manager._clock_s()
                with contextlib.suppress(Exception):
                    await upstream.aclose()

            if upstream.status_code in {502, 503, 504} and "x-hussh-pod-state" not in {
                k.lower() for k in resp_headers
            }:
                resp_headers["X-Hussh-Pod-State"] = "waking"
            return Response(
                content=raw_content,
                status_code=upstream.status_code,
                headers=resp_headers,
            )

        return _waking_response(request)

    @gateway.api_route(
        "/u/{hushh_id}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    )
    async def proxy_owner_root(request: Request, hushh_id: str) -> Response:
        return await _proxy_owner_http(request, hushh_id, "")

    @gateway.api_route(
        "/u/{hushh_id}/{subpath:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    )
    async def proxy_owner_subpath(request: Request, hushh_id: str, subpath: str) -> Response:
        return await _proxy_owner_http(request, hushh_id, subpath)

    return gateway


def _parse_env_bool(name: str, *, default: bool = False) -> bool:
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw:
        return default
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"{name} must be a boolean value (0/1/true/false), got {raw!r}")


def _parse_env_positive_int(name: str, *, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a positive integer, got {raw!r}") from exc
    if value < 1:
        raise ValueError(f"{name} must be >= 1, got {value}")
    return value


def create_edge_gateway_from_env(
    *,
    lease_store: SandboxLeaseStore | None = None,
) -> FastAPI:
    """Build production/Dev Cloud Run Sandbox Edge Gateway from environment configuration."""
    seed_raw = (os.environ.get("HUSSH_SANDBOX_IDENTITY_MASTER_KEY") or "").strip().encode("utf-8")
    if len(seed_raw) < 32:
        raise ValueError("HUSSH_SANDBOX_IDENTITY_MASTER_KEY must be at least 32 bytes")

    require_shared_leases = _parse_env_bool(
        "HUSSH_SANDBOX_GATEWAY_REQUIRE_SHARED_LEASES",
        default=False,
    )
    max_instances = _parse_env_positive_int(
        "HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES",
        default=1,
    )
    multi_replica_required = require_shared_leases or max_instances > 1
    if lease_store is not None:
        resolved_lease_store = lease_store
        owns_lease_store = False
    else:
        try:
            resolved_lease_store = create_sandbox_lease_store_from_env(
                require_shared=multi_replica_required
            )
        except RuntimeError as exc:
            raise RuntimeError(
                "Refusing multi-replica sandbox edge gateway startup without "
                "SANDBOX_LEASE_STORE_DSN "
                f"(HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES={max_instances}, "
                "HUSSH_SANDBOX_GATEWAY_REQUIRE_SHARED_LEASES="
                f"{'1' if require_shared_leases else '0'}): "
                "process-local in-memory leases are unsafe across multiple instances."
            ) from exc
        owns_lease_store = True

    sentinel_url = (os.environ.get("SENTINEL_CONTROL_URL") or "").strip()
    sentinel_auth = (os.environ.get("SENTINEL_CONTROL_TOKEN") or "").strip()
    sentinel_expected_replicas = _parse_env_positive_int(
        "HUSSH_SENTINEL_EXPECTED_REPLICAS",
        default=SentinelControlClient.DEFAULT_EXPECTED_REPLICAS,
    )
    # Safe rollout gate: Kubernetes EndpointSlice/Endpoints discovery requires read-only
    # RBAC in hussh-sandbox-system and is therefore opt-in (default "0") at <=2 replicas.
    # Scaling Sentinel past 2 replicas ALWAYS requires dynamic discovery or explicit static
    # replica endpoints so retirement can never silently fall back to 2-replica ILB spread.
    sentinel_dynamic_discovery = _parse_env_bool(
        "HUSSH_SENTINEL_DYNAMIC_DISCOVERY",
        default=False,
    )
    raw_static_endpoints = (os.environ.get("HUSSH_SENTINEL_CONTROL_ENDPOINTS") or "").strip()
    sentinel_static_endpoints: tuple[str, ...] | None = (
        tuple(
            dict.fromkeys(
                part.strip().rstrip("/") for part in raw_static_endpoints.split(",") if part.strip()
            )
        )
        if raw_static_endpoints
        else None
    )
    if sentinel_static_endpoints is not None and len(sentinel_static_endpoints) == 0:
        sentinel_static_endpoints = None

    if (
        sentinel_url
        and sentinel_auth
        and sentinel_expected_replicas > SentinelControlClient.MAX_LEGACY_SPREAD_REPLICAS
        and not sentinel_dynamic_discovery
    ):
        if not sentinel_static_endpoints:
            raise RuntimeError(
                f"Sentinel expected_replicas={sentinel_expected_replicas} "
                f"(> {SentinelControlClient.MAX_LEGACY_SPREAD_REPLICAS}) requires "
                "HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1 (with EndpointSlice RBAC) or explicit "
                "HUSSH_SENTINEL_CONTROL_ENDPOINTS; refusing legacy 2-replica retirement fallback."
            )
        if len(sentinel_static_endpoints) < sentinel_expected_replicas:
            raise RuntimeError(
                f"Sentinel expected_replicas={sentinel_expected_replicas} requires at least "
                f"{sentinel_expected_replicas} explicit HUSSH_SENTINEL_CONTROL_ENDPOINTS "
                f"(got {len(sentinel_static_endpoints)}) or HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1."
            )

    namespace = (os.environ.get("HUSSH_SANDBOX_NAMESPACE") or "hussh-agents").strip()
    warm_pool = (os.environ.get("HUSSH_SANDBOX_POOL") or "hussh-one-warm-pool").strip()
    api_server = (os.environ.get("HUSSH_K8S_API_SERVER") or "").strip()
    ca_pem_b64 = (os.environ.get("HUSSH_K8S_CA_CERT_B64") or "").strip()
    if api_server:
        ca_pem = (
            base64.b64decode(ca_pem_b64).decode("utf-8")
            if ca_pem_b64
            else (os.environ.get("HUSSH_K8S_CA_CERT_PEM") or "")
        )
        claim_client = LiveK8sSandboxClaimClient.from_gcp_credentials(
            api_server=api_server,
            ca_cert_pem=ca_pem or None,
            namespace=namespace,
            on_demand_scale_pool=True,
        )
    else:
        claim_client = LiveK8sSandboxClaimClient.from_incluster(
            namespace=namespace,
            on_demand_scale_pool=True,
        )
    sentinel_namespace = (
        os.environ.get("HUSSH_SENTINEL_NAMESPACE") or DEFAULT_SENTINEL_NAMESPACE
    ).strip()
    sentinel_service = (
        os.environ.get("HUSSH_SENTINEL_SERVICE_NAME") or DEFAULT_SENTINEL_SERVICE_NAME
    ).strip()
    parsed_sentinel = urllib.parse.urlsplit(sentinel_url) if sentinel_url else None
    sentinel_scheme = (
        parsed_sentinel.scheme
        if parsed_sentinel is not None and parsed_sentinel.scheme in {"http", "https"}
        else "http"
    )
    sentinel_port = int(
        os.environ.get("HUSSH_SENTINEL_CONTROL_PORT")
        or (
            str(parsed_sentinel.port)
            if parsed_sentinel is not None and parsed_sentinel.port
            else str(DEFAULT_SENTINEL_CONTROL_PORT)
        )
    )
    sentinel = (
        SentinelControlClient(
            base_url=sentinel_url,
            control_token=sentinel_auth,
            expected_replicas=sentinel_expected_replicas,
            replica_endpoints=sentinel_static_endpoints,
            endpoint_provider=(
                (
                    lambda: claim_client.list_sentinel_control_urls(
                        namespace=sentinel_namespace,
                        service_name=sentinel_service,
                        control_port=sentinel_port,
                        scheme=sentinel_scheme,
                    )
                )
                if sentinel_dynamic_discovery
                else None
            ),
            async_endpoint_provider=(
                (
                    lambda: claim_client.alist_sentinel_control_urls(
                        namespace=sentinel_namespace,
                        service_name=sentinel_service,
                        control_port=sentinel_port,
                        scheme=sentinel_scheme,
                    )
                )
                if sentinel_dynamic_discovery
                else None
            ),
        )
        if sentinel_url and sentinel_auth
        else None
    )
    hub_url = (os.environ.get("HUSSH_HUB_URL") or "").strip()
    prefix_flag = (os.environ.get("HUSSH_SANDBOX_PREFIX_STORAGE_ENABLED") or "").strip().lower()
    enable_prefix_storage = prefix_flag in {"1", "true", "yes"} if prefix_flag else bool(hub_url)
    raw_safety_ttl = (os.environ.get("HUSSH_SANDBOX_CLAIM_SAFETY_TTL_SECONDS") or "").strip()
    claim_safety_ttl_s = int(raw_safety_ttl) if raw_safety_ttl else None
    max_concurrent_requests = int(
        os.environ.get("HUSSH_SANDBOX_GATEWAY_MAX_CONCURRENT_REQUESTS")
        or str(DEFAULT_GATEWAY_MAX_CONCURRENT_REQUESTS)
    )
    max_concurrent_wakes = int(
        os.environ.get("HUSSH_SANDBOX_GATEWAY_MAX_CONCURRENT_WAKES")
        or str(DEFAULT_GATEWAY_MAX_CONCURRENT_WAKES)
    )
    manager = SandboxEdgeGatewayManager(
        claim_client=claim_client,
        master_seed=seed_raw,
        sentinel_control=sentinel,
        warm_pool_name=warm_pool,
        idle_timeout_s=float(os.environ.get("HUSSH_SANDBOX_IDLE_TIMEOUT_SECONDS") or "600"),
        claim_safety_ttl_s=claim_safety_ttl_s,
        lease_store=resolved_lease_store,
        owns_lease_store=owns_lease_store,
        max_concurrent_requests=max_concurrent_requests,
        max_concurrent_wakes=max_concurrent_wakes,
        health_poll_timeout_s=max(
            120.0,
            float(os.environ.get("HUSSH_SANDBOX_HEALTH_POLL_TIMEOUT_SECONDS") or "120"),
        ),
        activation_header_value=os.environ.get("HUSSH_SANDBOX_ACTIVATION_TOKEN"),
        admin_header_value=os.environ.get("HUSSH_EDGE_ADMIN_TOKEN"),
        pod_url_base=os.environ.get("HUSSH_SANDBOX_EDGE_PUBLIC_URL"),
        hub_url=hub_url,
        scheduler_caller_emails=os.environ.get("HUSHH_SCHEDULER_CALLER_EMAILS"),
        schedule_worker_email=os.environ.get("HUSSH_SANDBOX_TASK_WORKER_EMAIL"),
        deploy_env=os.environ.get("HUSHH_DEPLOY_ENV"),
        consent_ed25519_public_keys=os.environ.get("CONSENT_ED25519_PUBLIC_KEYS"),
        ios_connector_client_id=os.environ.get("GOOGLE_IOS_CONNECTOR_CLIENT_ID"),
        android_connector_client_id=os.environ.get("GOOGLE_ANDROID_CONNECTOR_CLIENT_ID"),
        private_meeting_files_enabled=(
            (os.environ.get("ONE_PRIVATE_MEETING_FILES_ENABLED") or "").strip().lower() == "true"
            or (
                "ONE_PRIVATE_MEETING_FILES_ENABLED" not in os.environ
                and (os.environ.get("HUSHH_DEPLOY_ENV") or "").strip().lower() == "dev"
            )
        ),
        owner_feed_ed25519_public_keys=os.environ.get("OWNER_FEED_ED25519_PUBLIC_KEYS"),
        allowed_app_origins=(
            os.environ.get("CORS_ALLOWED_ORIGINS") or os.environ.get("POD_ALLOWED_APP_ORIGINS")
        ),
        sentinel_model_gateway_url=os.environ.get("SENTINEL_MODEL_GATEWAY_URL"),
        sentinel_vertex_project=(
            os.environ.get("HUSSH_SENTINEL_VERTEX_PROJECT")
            or os.environ.get("GOOGLE_CLOUD_PROJECT")
        ),
        sentinel_vertex_location=os.environ.get("HUSSH_SENTINEL_VERTEX_LOCATION"),
        enable_prefix_storage=enable_prefix_storage,
        claim_timeout_s=float(os.environ.get("HUSSH_SANDBOX_CLAIM_TIMEOUT_SECONDS") or "180"),
        proxy_connect_timeout_s=float(
            os.environ.get("HUSSH_SANDBOX_PROXY_CONNECT_TIMEOUT_SECONDS") or "2.5"
        ),
        proxy_read_timeout_s=float(
            os.environ.get("HUSSH_SANDBOX_PROXY_READ_TIMEOUT_SECONDS") or "240.0"
        ),
    )
    return create_sandbox_edge_gateway_app(manager)
