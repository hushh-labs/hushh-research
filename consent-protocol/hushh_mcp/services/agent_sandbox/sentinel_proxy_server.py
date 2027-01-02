# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Out-of-sandbox Sentinel HTTP/CONNECT proxy daemon and durable audit sink (#9744)."""

from __future__ import annotations

import base64
import datetime
import hashlib
import hmac
import http.client
import json
import logging
import os
import re
import secrets
import select
import signal
import socket
import ssl
import sys
import threading
import time
import urllib.parse
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from hushh_mcp.operons.agent_sandbox.egress_policy import DomainRuleMode, evaluate_sandbox_egress
from hushh_mcp.services.agent_sandbox.sentinel_egress_proxy import (
    SURROGATE_EXFILTRATION_BLOCKED,
    SentinelEgressError,
    SentinelEgressGatekeeper,
)
from hushh_mcp.services.sentinel_audit_sink import Archive, DurableAuditSink, gcs_archive

UpstreamTransport = Callable[
    [str, str, Mapping[str, str], bytes], tuple[int, dict[str, str], bytes]
]
ModelStreamTransport = Callable[
    [str, str, Mapping[str, str], bytes], tuple[int, dict[str, str], Iterable[bytes]]
]
VertexTokenProvider = Callable[[], str]
DnsResolver = Callable[[str, int], list[str]]
LiveWsDialer = Callable[[str, int], socket.socket]

DEFAULT_PROXY_PORT = 3128
DEFAULT_CONTROL_PORT = 8081
DEFAULT_MODEL_GATEWAY_PORT = 8082
SENTINEL_ROOT_FORBIDDEN = "SENTINEL_ROOT_FORBIDDEN"
MODEL_GATEWAY_PATH_FORBIDDEN = "MODEL_GATEWAY_PATH_FORBIDDEN"
MODEL_GATEWAY_AUTH_REQUIRED = "MODEL_GATEWAY_AUTH_REQUIRED"
MODEL_SURROGATE_IP_MISMATCH = "MODEL_SURROGATE_IP_MISMATCH"
MODEL_GATEWAY_UNAVAILABLE = "MODEL_GATEWAY_UNAVAILABLE"
#: The gate holds no Google web client. Callers may fall back to their own exchange.
GOOGLE_OAUTH_GATE_UNCONFIGURED = "oauth_gate_unconfigured"
HOSTED_WEB_OAUTH_ORIGINS: frozenset[str] = frozenset(
    {
        "https://one.hussh.si",
        "https://one.hushh.si",
        "https://one.hussh.ai",
        "https://one.hushh.ai",
        "https://stage.one.hussh.si",
        "https://stage.one.hussh.ai",
        "https://stage.one.hushh.si",
        "https://stage.one.hushh.ai",
        "https://uat.one.hussh.si",
        "https://uat.one.hushh.si",
        "https://uat.one.hussh.ai",
        "https://uat.one.hushh.ai",
        "https://dev.one.hussh.si",
        "https://dev.one.hushh.si",
        "https://dev.one.hussh.ai",
        "https://dev.one.hushh.ai",
    }
)
_logger = logging.getLogger(__name__)
ALLOWED_PLAID_PROXY_PATHS: frozenset[str] = frozenset(
    {
        "/link/token/create",
        "/item/public_token/exchange",
        "/item/get",
        "/institutions/get_by_id",
        "/accounts/balance/get",
        "/accounts/get",
        "/investments/holdings/get",
        "/investments/transactions/get",
        "/transactions/sync",
        "/identity/get",
        "/liabilities/get",
        "/item/remove",
    }
)
_PLAID_CLIENT_USER_ID_CONTEXT = b"hussh.kai.plaid.vault.client_user_id.v1"
_MAX_BODY_BYTES = 2 * 1024 * 1024
_MAX_MODEL_BODY_BYTES = 16 * 1024 * 1024
_MAX_MODEL_RESPONSE_BYTES = 16 * 1024 * 1024
_SURROGATE_RE = re.compile(r"hsur_(?:v1_[A-Za-z0-9_-]{16,320}\.[A-Za-z0-9_-]{43}|[a-f0-9]{48})")
_VERTEX_EMBEDDING_MODELS: frozenset[str] = frozenset({"gemini-embedding-001"})
_VERTEX_MODEL_PATH_RE = re.compile(
    r"^/(v1|v1beta1)/projects/([a-z][a-z0-9-]{4,28}[a-z0-9])/locations/([a-z0-9-]+)/"
    r"publishers/google/models/([A-Za-z0-9._-]+):"
    r"(generateContent|streamGenerateContent|countTokens|predict)$"
)
_CACHE_PATH = re.compile(
    r"/(?:v1|v1beta1)/(projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/locations/[a-z0-9-]{1,40})"
    r"/cachedContents(?:/([a-zA-Z0-9_-]{1,128}))?"
)
_CACHE_ACTIONS = {"POST": "CREATE", "PATCH": "UPDATE", "GET": "READ", "DELETE": "DELETE"}
_CACHE_OWNER_LIMIT = 1024
_CACHE_ENTRY_LIMIT = 8
_VERTEX_LIVE_WS_PATH_RE = re.compile(
    r"^/ws/google\.cloud\.aiplatform\.(v1|v1beta1)\.LlmBidiService/BidiGenerateContent$"
)
_VERTEX_LIVE_LOCATION_RE = re.compile(r"^[a-z]+-[a-z]+[0-9]+$")
_LIVE_WS_FORWARD_HEADERS: tuple[str, ...] = (
    "Sec-WebSocket-Protocol",
    "Sec-WebSocket-Extensions",
    "User-Agent",
    "x-goog-api-client",
)
_LIVE_WS_IDLE_TIMEOUT_S = 600.0
# A quiet CONNECT tunnel is closed after this long; the client then reconnects.
_CONNECT_TUNNEL_IDLE_TIMEOUT_S = 30.0
_LIVE_WS_MAX_HEADER_BYTES = 16384


def _default_tls_ws_dialer(host: str, port: int) -> socket.socket:
    """Open a verified TLS socket to the regional Vertex AI Live WebSocket endpoint."""
    raw = socket.create_connection((host, port), timeout=15.0)
    try:
        cafile: str | None = None
        try:
            import certifi  # noqa: PLC0415

            cafile = certifi.where()
        except ImportError:
            cafile = None
        ctx = ssl.create_default_context(cafile=cafile) if cafile else ssl.create_default_context()
        return ctx.wrap_socket(raw, server_hostname=host)
    except Exception:
        raw.close()
        raise


def _sanitize_header_value(raw: str | None, *, max_len: int = 512) -> str:
    clean = str(raw or "").strip()
    if not clean or len(clean) > max_len or "\r" in clean or "\n" in clean:
        return ""
    return clean


def _read_http_response_head(sock: socket.socket) -> tuple[bytes, bytes]:
    """Read HTTP/1.1 response status + headers up to CRLFCRLF, returning (head, trailing)."""
    buf = bytearray()
    sock.settimeout(15.0)
    while len(buf) < _LIVE_WS_MAX_HEADER_BYTES:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf.extend(chunk)
        marker = buf.find(b"\r\n\r\n")
        if marker != -1:
            end = marker + 4
            return bytes(buf[:end]), bytes(buf[end:])
    raise OSError("Incomplete upstream WebSocket upgrade response")


def _drain_tls_pending(sock: socket.socket, dest: socket.socket) -> int:
    """Flush bytes already decrypted inside OpenSSL buffers so select() never stalls."""
    sent = 0
    pending_fn = getattr(sock, "pending", None)
    while callable(pending_fn) and pending_fn() > 0:
        data = sock.recv(16384)
        if not data:
            break
        dest.sendall(data)
        sent += len(data)
    return sent


def _pump_ws_tunnel(
    client_sock: socket.socket,
    upstream_sock: socket.socket,
    *,
    idle_timeout_s: float = _LIVE_WS_IDLE_TIMEOUT_S,
) -> tuple[int, int]:
    """Bidirectionally relay RFC 6455 WebSocket bytes until either endpoint closes."""
    bytes_in = 0
    bytes_out = 0
    client_sock.settimeout(None)
    upstream_sock.settimeout(None)
    sockets = [client_sock, upstream_sock]
    while True:
        bytes_in += _drain_tls_pending(upstream_sock, client_sock)
        readable, _, _ = select.select(sockets, [], [], idle_timeout_s)
        if not readable:
            break
        for sock in readable:
            try:
                data = sock.recv(16384)
            except (OSError, ssl.SSLError):
                return bytes_in, bytes_out
            if not data:
                return bytes_in, bytes_out
            if sock is client_sock:
                upstream_sock.sendall(data)
                bytes_out += len(data)
            else:
                client_sock.sendall(data)
                bytes_in += len(data)
                bytes_in += _drain_tls_pending(upstream_sock, client_sock)
    return bytes_in, bytes_out


SENTINEL_REPLICA_HEADER = "X-Sentinel-Replica"
_CONTROL_POLICY_PATH_RE = re.compile(r"^/v1/leases/([^/]+)/policy$")
_CONTROL_SURROGATE_PATH_RE = re.compile(r"^/v1/leases/([^/]+)/model-surrogate$")
_CONTROL_LEASE_PATH_RE = re.compile(r"^/v1/leases/([^/]+)$")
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
    }
)


@dataclass
class ModelSurrogateGrant:
    """Short-lived surrogate bearer grant swapped by Sentinel :8082 for Vertex OAuth2."""

    surrogate_token: str
    owner_id: str
    lease_id: str
    expires_at_s: int
    bound_ip: str = ""
    revoked: bool = False
    #: When the token was minted, signed into it. 0 for tokens minted before it was recorded.
    issued_at_s: int = 0


@dataclass
class _CacheBinding:
    lease: str
    stamp: str
    expires: float
    busy: bool = False


def _vertex_json(raw: bytes, *, creating: bool = False) -> dict[str, Any]:
    cache_fields = 0

    def checked_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        nonlocal cache_fields
        result: dict[str, Any] = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON field")
            normalized = key.replace("_", "").lower()
            if normalized == "cachedcontent":
                if creating or key != "cachedContent":
                    raise SentinelEgressError("FORBIDDEN")
                cache_fields += 1
            if creating and normalized in {"filedata", "fileuri"}:
                raise SentinelEgressError("FORBIDDEN")
            result[key] = value
        return result

    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=checked_object)
    except (ValueError, RecursionError) as exc:
        raise SentinelEgressError("INVALID_JSON", status=400) from exc
    if not isinstance(data, dict):
        raise SentinelEgressError("INVALID_JSON", status=400)
    if cache_fields > int("cachedContent" in data):
        raise SentinelEgressError("FORBIDDEN")
    return data


class _BoundedHTTPServer(ThreadingHTTPServer):
    """Reject overload before spawning a thread. Keep a separate budget for control."""

    def __init__(
        self, address: tuple[str, int], handler: type[BaseHTTPRequestHandler], limit: int
    ) -> None:
        self._limit = limit
        self._slots = threading.BoundedSemaphore(limit)
        super().__init__(address, handler)

    def drain(self, deadline: float) -> None:
        # Once the listener closes no new worker can claim a slot.
        for _ in range(self._limit):
            if not self._slots.acquire(timeout=max(0, deadline - time.monotonic())):
                break

    def process_request(
        self, request: socket.socket | tuple[bytes, socket.socket], client_address: Any
    ) -> None:
        if not isinstance(request, socket.socket):
            raise TypeError("HTTP requires a stream socket")
        request.settimeout(60)
        if not self._slots.acquire(blocking=False):
            try:
                request.settimeout(0.1)
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n"
                    b"Retry-After: 1\r\nContent-Length: 0\r\n\r\n"
                )
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._slots.release()
            raise

    def process_request_thread(
        self, request: socket.socket | tuple[bytes, socket.socket], client_address: Any
    ) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()


def _default_dns_resolver(host: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return sorted({str(info[4][0]) for info in infos if info[4]})


def _default_https_transport(
    url: str, method: str, headers: Mapping[str, str], body: bytes
) -> tuple[int, dict[str, str], bytes]:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("Only HTTPS URLs permitted at upstream edge")
    ctx = ssl.create_default_context()
    conn = http.client.HTTPSConnection(
        parsed.hostname,
        parsed.port or 443,
        timeout=20.0,
        context=ctx,
    )
    try:
        target = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
        req_body = body if body or method in {"POST", "PUT", "PATCH"} else None
        conn.request(method, target, body=req_body, headers=dict(headers))
        resp = conn.getresponse()
        return int(resp.status), dict(resp.getheaders()), resp.read(_MAX_BODY_BYTES)
    finally:
        conn.close()


class _CachedVertexTokenProvider:
    """Thread-safe GCP Vertex OAuth2 token cache with 120s expiry refresh buffer."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._creds: Any = None

    def __call__(self) -> str:
        import google.auth  # noqa: PLC0415
        from google.auth.transport.requests import Request as GoogleAuthRequest  # noqa: PLC0415

        with self._lock:
            if self._creds is None:
                creds, _ = google.auth.default(
                    scopes=["https://www.googleapis.com/auth/cloud-platform"]
                )
                self._creds = creds
            token = getattr(self._creds, "token", None)
            expiry = getattr(self._creds, "expiry", None)
            needs_refresh = not token
            if expiry is not None:
                now = (
                    datetime.datetime.now(datetime.timezone.utc)
                    if expiry.tzinfo is not None
                    else datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
                )
                if (expiry - now).total_seconds() < 120:
                    needs_refresh = True
            if needs_refresh or not getattr(self._creds, "valid", False):
                self._creds.refresh(GoogleAuthRequest())
            refreshed = str(getattr(self._creds, "token", "") or "").strip()
            if not refreshed:
                raise RuntimeError("Sentinel GCP Vertex token unavailable")
            return refreshed


class _UpstreamCancelHandle:
    """Thread-safe abort latch tying client socket disconnect to upstream HTTP teardown."""

    def __init__(self) -> None:
        self.aborted = threading.Event()
        self._lock = threading.Lock()
        self._closers: list[Callable[[], None]] = []

    def register(self, closer: Callable[[], None]) -> None:
        with self._lock:
            if self.aborted.is_set():
                try:
                    closer()
                except Exception:
                    pass
                return
            self._closers.append(closer)

    def abort(self) -> None:
        with self._lock:
            if self.aborted.is_set():
                return
            self.aborted.set()
            closers = list(self._closers)
            self._closers.clear()
        for closer in closers:
            try:
                closer()
            except Exception:
                pass


def _start_client_disconnect_watcher(
    client_sock: socket.socket | None,
    cancel_handle: _UpstreamCancelHandle,
    done_event: threading.Event,
    *,
    poll_interval_s: float = 0.2,
) -> threading.Thread | None:
    if client_sock is None:
        return None

    def _watch() -> None:
        while not done_event.is_set() and not cancel_handle.aborted.is_set():
            try:
                readable, _, exceptional = select.select(
                    [client_sock], [], [client_sock], poll_interval_s
                )
            except (OSError, ValueError):
                cancel_handle.abort()
                return
            if exceptional:
                cancel_handle.abort()
                return
            if readable:
                try:
                    peek = client_sock.recv(1, socket.MSG_PEEK)
                except BlockingIOError:
                    continue
                except OSError:
                    cancel_handle.abort()
                    return
                if not peek:
                    cancel_handle.abort()
                    return

    watcher = threading.Thread(target=_watch, name="sentinel-client-disconnect-watch", daemon=True)
    watcher.start()
    return watcher


def _default_model_stream_transport(
    url: str,
    method: str,
    headers: Mapping[str, str],
    body: bytes,
    *,
    cancel_handle: _UpstreamCancelHandle | None = None,
) -> tuple[int, dict[str, str], Iterable[bytes]]:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("Only HTTPS URLs permitted at model upstream edge")
    ctx = ssl.create_default_context()
    conn = http.client.HTTPSConnection(
        parsed.hostname,
        parsed.port or 443,
        timeout=120.0,
        context=ctx,
    )

    def _abort_conn() -> None:
        raw_sock = getattr(conn, "sock", None)
        if raw_sock is not None:
            try:
                raw_sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        try:
            conn.close()
        except OSError:
            pass

    if cancel_handle is not None:
        cancel_handle.register(_abort_conn)
        if cancel_handle.aborted.is_set():
            raise BrokenPipeError("Client disconnected before upstream model request")

    target = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
    conn.request(method, target, body=body if body else None, headers=dict(headers))
    if cancel_handle is not None and cancel_handle.aborted.is_set():
        _abort_conn()
        raise BrokenPipeError("Client disconnected while sending upstream model request")
    resp = conn.getresponse()
    resp_headers = {str(k): str(v) for k, v in resp.getheaders()}

    def _chunks() -> Iterator[bytes]:
        try:
            while True:
                if cancel_handle is not None and cancel_handle.aborted.is_set():
                    break
                chunk = resp.read1(16384)
                if not chunk:
                    break
                yield chunk
        finally:
            conn.close()

    return int(resp.status), resp_headers, _chunks()


def _normalize_client_ip(raw_ip: str | None) -> str:
    ip = str(raw_ip or "").strip()
    if ip.startswith("::ffff:"):
        ip = ip[len("::ffff:") :]
    return ip


def build_sentinel_readiness_payload(
    *, audit_sink: DurableAuditSink, uid: int | None = None
) -> dict[str, Any]:
    """Return Sentinel readiness telemetry after enforcing non-root execution."""
    effective_uid = os.getuid() if uid is None else int(uid)
    effective_euid = os.geteuid() if uid is None else int(uid)
    if effective_uid == 0 or effective_euid == 0:
        raise PermissionError(f"{SENTINEL_ROOT_FORBIDDEN}: Sentinel cannot run as root")
    return {
        "status": "sentinel_ready",
        "uid": effective_uid,
        **audit_sink.readiness(),
    }


class SentinelProxyRuntime:
    """Out-of-sandbox proxy (:3128), control API (:8081), and Vertex model gateway (:8082)."""

    def __init__(
        self,
        *,
        hmac_key: bytes,
        control_token: str,
        audit_log_path: Path | None = None,
        audit_archive: Archive | None = None,
        audit_volume_bytes: int = 256 << 20,
        proxy_host: str = "127.0.0.1",
        proxy_port: int = DEFAULT_PROXY_PORT,
        control_host: str = "127.0.0.1",
        control_port: int = DEFAULT_CONTROL_PORT,
        model_gateway_host: str | None = None,
        model_gateway_port: int | None = None,
        default_mode: str = "deny",
        system_allow_hosts: Sequence[str] = (),
        base_lease_rules: Mapping[str, DomainRuleMode] | None = None,
        upstream_transport: UpstreamTransport | None = None,
        model_upstream_transport: ModelStreamTransport | None = None,
        vertex_token_provider: VertexTokenProvider | None = None,
        live_ws_dialer: LiveWsDialer | None = None,
        dns_resolver: DnsResolver | None = None,
        clock_s: Callable[[], int] | None = None,
        replica_id: str | None = None,
    ) -> None:
        clean_token = str(control_token or "").strip()
        if len(clean_token) < 16:
            raise ValueError("control_token must be at least 16 characters")
        self._clock_s = clock_s or (lambda: int(time.time()))
        self._hmac_key = bytes(hmac_key)
        self.audit_sink = DurableAuditSink(
            hmac_key,
            audit_log_path=audit_log_path,
            archive=audit_archive,
            volume_bytes=audit_volume_bytes,
        )
        self.gatekeeper = SentinelEgressGatekeeper(self.audit_sink, clock_s=self._clock_s)
        self._control_token = clean_token
        self.default_mode = "deny" if default_mode == "deny" else "ask"
        self.system_allow_hosts: tuple[str, ...] = tuple(
            dict.fromkeys(
                str(host or "").strip().lower().rstrip(".")
                for host in system_allow_hosts
                if str(host or "").strip()
            )
        )
        normalized_base_rules: dict[str, DomainRuleMode] = {}
        for host, mode in (base_lease_rules or {}).items():
            clean_host = str(host or "").strip().lower().rstrip(".")
            if clean_host and mode in {"allow", "ask", "deny"}:
                normalized_base_rules[clean_host] = mode
        self.base_lease_rules: dict[str, DomainRuleMode] = normalized_base_rules
        self._upstream = upstream_transport or _default_https_transport
        self._model_upstream = model_upstream_transport or _default_model_stream_transport
        self._vertex_token_provider = vertex_token_provider or _CachedVertexTokenProvider()
        self._live_ws_dialer = live_ws_dialer or _default_tls_ws_dialer
        self._dns = dns_resolver or _default_dns_resolver
        self._lock = threading.Lock()
        # Names this replica in every control answer, so a caller that reaches Sentinel through a
        # load balancer can tell which replica it has updated and keep going until all have it.
        self.replica_id = str(
            replica_id or os.environ.get("HOSTNAME") or ""
        ).strip() or secrets.token_hex(6)
        project = os.getenv("SENTINEL_VERTEX_PROJECT", "")
        location = os.getenv("SENTINEL_VERTEX_LOCATION", "")
        self._cache_scope = (
            f"projects/{project}/locations/{location}"
            if os.getenv("SENTINEL_CONTEXT_CACHE_ENABLED") == "1" and project and location
            else ""
        )
        self._caches: OrderedDict[str, dict[str, _CacheBinding]] = OrderedDict()
        self._lease_policies: dict[str, dict[str, DomainRuleMode]] = {}
        self._ip_leases: dict[str, tuple[str, str]] = {}
        # When each IP binding was recorded. Control calls reach one replica only, so a replica
        # can hold an older lease's record for an address a newer lease now uses.
        self._ip_bound_at_s: dict[str, int] = {}
        self._model_surrogates: dict[str, ModelSurrogateGrant] = {}
        self._lease_surrogate_expiry_s: dict[str, int] = {}
        self._revoked_surrogates: set[str] = set()
        self._revoked_leases: set[str] = set()
        self._surrogate_signing_key = hashlib.sha256(
            b"hussh.sentinel.model_surrogate.v1:"
            + self._hmac_key
            + b":"
            + self._control_token.encode("utf-8")
        ).digest()
        resolved_gw_host = proxy_host if model_gateway_host is None else model_gateway_host
        resolved_gw_port = (
            (0 if proxy_port == 0 and control_port == 0 else DEFAULT_MODEL_GATEWAY_PORT)
            if model_gateway_port is None
            else int(model_gateway_port)
        )
        self.proxy_server = self._make_proxy_server(proxy_host, proxy_port)
        self.control_server = self._make_control_server(control_host, control_port)
        self.model_gateway_server = self._make_model_gateway_server(
            resolved_gw_host, resolved_gw_port
        )
        self._threads: list[threading.Thread] = []

    @property
    def proxy_port(self) -> int:
        return int(self.proxy_server.server_address[1])

    @property
    def control_port(self) -> int:
        return int(self.control_server.server_address[1])

    @property
    def model_gateway_port(self) -> int:
        return int(self.model_gateway_server.server_address[1])

    def set_lease_policy(
        self,
        lease_id: str,
        rules: Mapping[str, DomainRuleMode],
        *,
        owner_id: str | None = None,
        pod_ip: str | None = None,
        surrogate_ttl_seconds: int | None = None,
    ) -> None:
        clean_lease = str(lease_id).strip()
        clean_ip = _normalize_client_ip(pod_ip)
        with self._lock:
            if clean_lease in self._revoked_leases:
                raise SentinelEgressError("LEASE_RETIRED", "Lease already retired", status=409)
            current = dict(self._lease_policies.get(lease_id, {}))
            for host, mode in rules.items():
                clean_host = str(host or "").strip().lower().rstrip(".")
                if clean_host and mode in {"allow", "ask", "deny"}:
                    current[clean_host] = mode
            self._lease_policies[lease_id] = current
            if clean_ip:
                resolved_owner = str(owner_id or "sandbox").strip() or "sandbox"
                self._ip_leases[clean_ip] = (lease_id, resolved_owner)
                self._ip_bound_at_s[clean_ip] = int(self._clock_s())
            if clean_lease and surrogate_ttl_seconds is not None and int(surrogate_ttl_seconds) > 0:
                clamped_ttl = max(60, min(28800, int(surrogate_ttl_seconds)))
                lease_exp = int(self._clock_s()) + clamped_ttl
                self._lease_surrogate_expiry_s[clean_lease] = max(
                    self._lease_surrogate_expiry_s.get(clean_lease, 0), lease_exp
                )
                for grant in self._model_surrogates.values():
                    if (
                        not grant.revoked
                        and grant.surrogate_token not in self._revoked_surrogates
                        and grant.lease_id == clean_lease
                    ):
                        grant.expires_at_s = max(grant.expires_at_s, lease_exp)

    def lease_for_ip(self, client_ip: str | None) -> tuple[str, str] | None:
        clean_ip = _normalize_client_ip(client_ip)
        if not clean_ip:
            return None
        with self._lock:
            return self._ip_leases.get(clean_ip)

    def policy_for_lease(self, lease_id: str) -> dict[str, DomainRuleMode]:
        with self._lock:
            return dict(self._lease_policies.get(lease_id, {}))

    def effective_policy_for_lease(self, lease_id: str) -> dict[str, DomainRuleMode]:
        clean_lease = str(lease_id or "").strip()
        with self._lock:
            merged: dict[str, DomainRuleMode] = {host: "allow" for host in self.system_allow_hosts}
            if (
                clean_lease
                and clean_lease != "unclaimed"
                and clean_lease not in self._revoked_leases
            ):
                merged.update(self.base_lease_rules)
            merged.update(self._lease_policies.get(clean_lease, {}))
            return merged

    def _sign_model_surrogate(
        self,
        *,
        lease_id: str,
        owner_id: str,
        expires_at_s: int,
        bound_ip: str = "",
        issued_at_s: int = 0,
    ) -> str:
        raw_payload = json.dumps(
            {
                "l": lease_id,
                "o": owner_id,
                "e": int(expires_at_s),
                "i": int(issued_at_s),
                "ip": _normalize_client_ip(bound_ip),
                "n": secrets.token_hex(4),
            },
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        payload_b64 = base64.urlsafe_b64encode(raw_payload).rstrip(b"=").decode("ascii")
        sig = hmac.new(
            self._surrogate_signing_key, payload_b64.encode("ascii"), hashlib.sha256
        ).digest()
        sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
        return f"hsur_v1_{payload_b64}.{sig_b64}"

    def _verify_stateless_model_surrogate(
        self, token: str
    ) -> tuple[ModelSurrogateGrant, str] | None:
        if not token.startswith("hsur_v1_") or "." not in token:
            return None
        payload_b64, sig_b64 = token[len("hsur_v1_") :].split(".", 1)
        if not payload_b64 or not sig_b64:
            return None
        expected = hmac.new(
            self._surrogate_signing_key, payload_b64.encode("ascii"), hashlib.sha256
        ).digest()
        expected_b64 = base64.urlsafe_b64encode(expected).rstrip(b"=").decode("ascii")
        if not hmac.compare_digest(sig_b64, expected_b64):
            return None
        pad = "=" * (-len(payload_b64) % 4)
        try:
            decoded = json.loads(base64.urlsafe_b64decode((payload_b64 + pad).encode("ascii")))
        except Exception:  # noqa: BLE001
            return None
        if not isinstance(decoded, dict):
            return None
        lease_id = str(decoded.get("l") or "").strip()
        owner_id = str(decoded.get("o") or "").strip()
        try:
            expires_at_s = int(decoded.get("e") or 0)
        except (TypeError, ValueError):
            return None
        if not lease_id or not owner_id or expires_at_s <= 0:
            return None
        bound_ip = _normalize_client_ip(str(decoded.get("ip") or ""))
        try:
            issued_at_s = max(0, int(decoded.get("i") or 0))
        except (TypeError, ValueError):
            issued_at_s = 0
        return (
            ModelSurrogateGrant(
                surrogate_token=token,
                owner_id=owner_id,
                lease_id=lease_id,
                expires_at_s=expires_at_s,
                bound_ip=bound_ip,
                issued_at_s=issued_at_s,
            ),
            bound_ip,
        )

    def mint_model_surrogate(
        self,
        *,
        lease_id: str,
        owner_id: str,
        ttl_seconds: int = 3600,
        pod_ip: str | None = None,
    ) -> tuple[str, int]:
        ttl = max(60, min(28800, int(ttl_seconds)))
        issued_at_s = int(self._clock_s())
        expires_at_s = issued_at_s + ttl
        clean_lease = str(lease_id)
        clean_owner = str(owner_id)
        explicit_ip = _normalize_client_ip(pod_ip)
        reused_token: str | None = None
        with self._lock:
            if clean_lease in self._revoked_leases:
                raise SentinelEgressError("LEASE_RETIRED", "Lease already retired", status=409)
            if clean_lease:
                self._lease_surrogate_expiry_s[clean_lease] = max(
                    self._lease_surrogate_expiry_s.get(clean_lease, 0), expires_at_s
                )
            if explicit_ip and clean_lease:
                self._ip_leases[explicit_ip] = (clean_lease, clean_owner)
                self._ip_bound_at_s[explicit_ip] = issued_at_s
            for existing in self._model_surrogates.values():
                if (
                    not existing.revoked
                    and existing.surrogate_token not in self._revoked_surrogates
                    and existing.lease_id == clean_lease
                    and existing.owner_id == clean_owner
                ):
                    existing.expires_at_s = max(existing.expires_at_s, expires_at_s)
                    if reused_token is None:
                        reused_token = existing.surrogate_token
            if reused_token is None:
                # The gateway names the pod it just placed. Another replica may hold its lease
                # policy, so this replica's own record is only the fallback.
                bound_ip = explicit_ip or next(
                    (ip for ip, pair in self._ip_leases.items() if pair[0] == clean_lease),
                    "",
                )
                reused_token = self._sign_model_surrogate(
                    lease_id=clean_lease,
                    owner_id=clean_owner,
                    expires_at_s=expires_at_s,
                    bound_ip=bound_ip,
                    issued_at_s=issued_at_s,
                )
                self._model_surrogates[reused_token] = ModelSurrogateGrant(
                    surrogate_token=reused_token,
                    owner_id=clean_owner,
                    lease_id=clean_lease,
                    expires_at_s=expires_at_s,
                    bound_ip=bound_ip,
                    issued_at_s=issued_at_s,
                )
        self.audit_sink.append(
            lease_id=clean_lease,
            owner_id=clean_owner,
            event_type="MODEL_SURROGATE_ISSUED",
            payload={"ttl_seconds": ttl},
        )
        return reused_token, expires_at_s

    def delete_lease(self, lease_id: str) -> None:
        clean_lease = str(lease_id).strip()
        with self._lock:
            if clean_lease:
                self._revoked_leases.add(clean_lease)
                self._lease_surrogate_expiry_s.pop(clean_lease, None)
            self.gatekeeper.revoke_lease_surrogates(clean_lease)
            for grant in self._model_surrogates.values():
                if grant.lease_id == clean_lease:
                    grant.revoked = True
                    self._revoked_surrogates.add(grant.surrogate_token)
            self._lease_policies.pop(clean_lease, None)
            stale_ips = [ip for ip, pair in self._ip_leases.items() if pair[0] == clean_lease]
            for ip in stale_ips:
                self._ip_leases.pop(ip, None)
                self._ip_bound_at_s.pop(ip, None)
        self.audit_sink.append(
            lease_id=clean_lease or "unknown",
            owner_id="control",
            event_type="LEASE_POLICY_DELETED",
            payload={"lease_id": clean_lease},
        )

    def _revoke_model_surrogates_in_text(
        self, *, lease_id: str, owner_id: str, values: Iterable[str], channel: str
    ) -> None:
        found: set[str] = set()
        for value in values:
            if value:
                found.update(_SURROGATE_RE.findall(str(value)))
        if not found:
            return
        revoked_any = False
        with self._lock:
            for tok in found:
                if tok in self._model_surrogates:
                    self._model_surrogates[tok].revoked = True
                    self._revoked_surrogates.add(tok)
                    revoked_any = True
                elif self._verify_stateless_model_surrogate(tok) is not None:
                    self._revoked_surrogates.add(tok)
                    revoked_any = True
        if revoked_any:
            self.audit_sink.append(
                lease_id=lease_id,
                owner_id=owner_id,
                event_type="MODEL_SURROGATE_EXFILTRATION_BLOCKED",
                payload={"channel": channel},
            )
            raise SentinelEgressError(
                SURROGATE_EXFILTRATION_BLOCKED,
                "Model surrogate token cannot traverse web egress",
                status=403,
            )

    def authorize_model_surrogate(
        self, token: str, *, client_ip: str | None
    ) -> ModelSurrogateGrant:
        now_s = int(self._clock_s())
        clean_ip = _normalize_client_ip(client_ip)
        with self._lock:
            if token in self._revoked_surrogates:
                raise SentinelEgressError(
                    MODEL_GATEWAY_AUTH_REQUIRED, "Expired or revoked model surrogate", status=401
                )
            grant = self._model_surrogates.get(token)
            signed_ip = ""
            if grant is None:
                verified = self._verify_stateless_model_surrogate(token)
                if verified is None:
                    raise SentinelEgressError(
                        MODEL_GATEWAY_AUTH_REQUIRED, "Unknown model surrogate token", status=401
                    )
                grant, signed_ip = verified
                if grant.lease_id in self._revoked_leases:
                    raise SentinelEgressError(
                        MODEL_GATEWAY_AUTH_REQUIRED,
                        "Expired or revoked model surrogate",
                        status=401,
                    )
                if signed_ip and signed_ip not in self._ip_leases:
                    self._ip_leases[signed_ip] = (grant.lease_id, grant.owner_id)
                    self._ip_bound_at_s[signed_ip] = grant.issued_at_s
                self._model_surrogates[token] = grant
            effective_expires_at_s = max(
                grant.expires_at_s, self._lease_surrogate_expiry_s.get(grant.lease_id, 0)
            )
            if (
                grant.revoked
                or grant.lease_id in self._revoked_leases
                or now_s >= effective_expires_at_s
            ):
                raise SentinelEgressError(
                    MODEL_GATEWAY_AUTH_REQUIRED, "Expired or revoked model surrogate", status=401
                )
            ip_binding = self._ip_leases.get(clean_ip) if clean_ip else None
            effective_bound_ip = grant.bound_ip or signed_ip
            conflicting_lease = ip_binding is not None and ip_binding[0] != grant.lease_id
            if (
                conflicting_lease
                and effective_bound_ip == clean_ip
                and grant.issued_at_s > self._ip_bound_at_s.get(clean_ip, 0)
            ):
                # The token names this very address and was minted after this replica last
                # heard of the lease it holds here. That record is a past tenant of the pod
                # IP, left behind because control calls reach only one replica. The signed,
                # newer token is the truth; a token older than the record still conflicts.
                self._ip_leases[clean_ip] = (grant.lease_id, grant.owner_id)
                self._ip_bound_at_s[clean_ip] = grant.issued_at_s
                conflicting_lease = False
            ip_mismatch = conflicting_lease or (
                bool(effective_bound_ip) and bool(clean_ip) and clean_ip != effective_bound_ip
            )
            if ip_mismatch:
                grant.revoked = True
                self._revoked_surrogates.add(token)
                mismatch_lease = grant.lease_id
                mismatch_owner = grant.owner_id
            else:
                mismatch_lease = ""
                mismatch_owner = ""
        if mismatch_lease:
            self.audit_sink.append(
                lease_id=mismatch_lease,
                owner_id=mismatch_owner,
                event_type="MODEL_SURROGATE_IP_MISMATCH",
                payload={"client_ip": clean_ip},
            )
            raise SentinelEgressError(
                MODEL_SURROGATE_IP_MISMATCH, "Model surrogate IP binding mismatch", status=403
            )
        return grant

    @staticmethod
    def _resolve_web_oauth_credentials() -> tuple[str, str]:
        for cid_env, sec_env in (
            ("GOOGLE_WEB_OAUTH_CLIENT_ID", "GOOGLE_WEB_OAUTH_CLIENT_SECRET"),
            ("GOOGLE_UAT_MAIL_WEB_CLIENT_ID", "GOOGLE_UAT_MAIL_WEB_CLIENT_SECRET"),
            ("GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"),
        ):
            cid = str(os.getenv(cid_env) or "").strip()
            sec = str(os.getenv(sec_env) or "").strip()
            if cid and sec:
                return cid, sec
        return "", ""

    def handle_google_oauth_ready(self) -> tuple[int, dict[str, Any]]:
        client_id, secret = self._resolve_web_oauth_credentials()
        if not client_id or not secret:
            return 503, {}
        return 200, {"clientId": client_id}

    def handle_google_oauth_exchange(
        self, *, grant: ModelSurrogateGrant, form: Mapping[str, Any], connector: str | None = None
    ) -> tuple[int, dict[str, Any]]:
        refused = (400, {"error": "invalid_request"})
        if not isinstance(form, Mapping) or not all(
            isinstance(k, str) and isinstance(v, str) and v for k, v in form.items()
        ):
            return refused
        client_id, secret = self._resolve_web_oauth_credentials()
        if not client_id or not secret:
            # A gate with no web client is an operator state, not a bad request. Saying so
            # lets the pod use its own exchange instead of reading this as a refused grant.
            return 503, {"error": GOOGLE_OAUTH_GATE_UNCONFIGURED}
        if form.get("client_id") != client_id:
            return refused
        from hushh_mcp.services.pod_connector_credential_seal import (
            HOSTED_WEB_GOOGLE_CONNECTORS,
            HOSTED_WEB_SCOPES,
            IDENTITY_SCOPES,
            allowed_scopes,
            hosted_grant_to_narrow,
        )

        if connector is not None and connector not in HOSTED_WEB_GOOGLE_CONNECTORS:
            return refused
        allowed = allowed_scopes(connector) if connector else HOSTED_WEB_SCOPES
        grant_type = form.get("grant_type")
        if grant_type == "authorization_code":
            if (
                set(form) != {"grant_type", "client_id", "code", "redirect_uri"}
                or form["redirect_uri"] not in HOSTED_WEB_OAUTH_ORIGINS
            ):
                return refused
        elif grant_type == "refresh_token":
            if (
                set(form) != {"grant_type", "client_id", "refresh_token", "scope"}
                or not form["scope"].split()
                or not set(form["scope"].split()) <= allowed
                or set(form["scope"].split()) <= IDENTITY_SCOPES
            ):
                return refused
        else:
            return refused
        upstream_form: dict[str, str] = {**form, "client_secret": secret}
        if grant_type == "authorization_code":
            # Browser GIS initCodeClient(ux_mode="popup") binds issued codes to
            # "postmessage" when bare origins are registered as JS origins only;
            # form["redirect_uri"] already proved the caller's allowed hussh origin above.
            upstream_form["redirect_uri"] = "postmessage"
        status, body = self._google_token_response(grant, upstream_form)
        if status != 200:
            return status, body

        scope = body.get("scope")
        returned = set(scope.split()) if isinstance(scope, str) else set()
        if not returned - IDENTITY_SCOPES:
            return self._refuse_google_scopes("missing")
        # Older Pods and pre-existing grants retain the hosted-only contract.
        if not returned <= allowed:
            if grant_type != "authorization_code":
                return self._refuse_google_scopes("refresh")
            target = hosted_grant_to_narrow(connector, returned)
            if not target:
                return self._refuse_google_scopes("combined")
            return self._narrow_google_grant(grant, client_id, secret, body, target)
        return 200, {
            k: body[k]
            for k in ("access_token", "refresh_token", "id_token", "scope", "expires_in")
            if k in body
        }

    def _narrow_google_grant(
        self,
        grant: ModelSurrogateGrant,
        client_id: str,
        secret: str,
        original: Mapping[str, Any],
        target: tuple[str, ...],
    ) -> tuple[int, dict[str, Any]]:
        """Exchange only a newly issued grant, never relabel or release a broad bearer."""
        from hushh_mcp.services import pod_google_oauth as google
        from hushh_mcp.services.pod_connector_credential_seal import IDENTITY_SCOPES

        refresh = original.get("refresh_token")
        broad = original.get("access_token")
        if not all(
            isinstance(t, str) and t.strip() for t in (refresh, broad, original.get("id_token"))
        ):
            return self._refuse_google_scopes("incomplete")
        try:
            subject = google.id_token_subject(original["id_token"], client_id=client_id)
        except google.GoogleOAuthError:
            return 400, {"error": "provider_refused"}
        status, narrowed = self._google_token_response(
            grant,
            {
                "grant_type": "refresh_token",
                "client_id": client_id,
                "client_secret": secret,
                "refresh_token": original["refresh_token"],
                "scope": " ".join(target),
            },
        )
        if status != 200:
            return status, narrowed
        actual = narrowed.get("scope")
        access = narrowed.get("access_token")
        rotated = narrowed.get("refresh_token", refresh)
        if (
            not isinstance(actual, str)
            or set(actual.split()) - IDENTITY_SCOPES != set(target)
            or not isinstance(access, str)
            or not access.strip()
            or access == broad
            or not isinstance(rotated, str)
            or not rotated.strip()
        ):
            return self._refuse_google_scopes("not_narrowed")
        if "id_token" in narrowed:
            try:
                if google.id_token_subject(narrowed["id_token"], client_id=client_id) != subject:
                    return 400, {"error": "provider_refused"}
            except google.GoogleOAuthError:
                return 400, {"error": "provider_refused"}
        # Keep original sign-in identity and order. Every service scope has
        # also been proven on the distinct, narrower access token above.
        return 200, {
            "scope": " ".join(
                s for s in original["scope"].split() if s in IDENTITY_SCOPES or s in target
            ),
            "id_token": original["id_token"],
            "refresh_token": rotated,
            "access_token": access,
            "expires_in": narrowed.get("expires_in"),
        }

    @staticmethod
    def _refuse_google_scopes(reason: str) -> tuple[int, dict[str, Any]]:
        _logger.warning("google_oauth.scope_refused reason=%s", reason)
        return 403, {"error": "invalid_scope"}

    def _google_token_response(
        self, grant: ModelSurrogateGrant, upstream_form: Mapping[str, str]
    ) -> tuple[int, dict[str, Any]]:
        grant_type = upstream_form["grant_type"]
        encoded = urllib.parse.urlencode(upstream_form).encode("utf-8")
        self.audit_sink.append(
            lease_id=grant.lease_id,
            owner_id=grant.owner_id,
            event_type="OAUTH_WEB_EXCHANGE_INTENT",
            payload={"grant_type": grant_type},
        )
        try:
            status_code, _headers, raw_body = self._upstream(
                "https://oauth2.googleapis.com/token",
                "POST",
                {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Accept": "application/json",
                },
                encoded,
            )
            body = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return 503, {"error": "temporarily_unavailable"}
        if not isinstance(body, dict):
            return 503, {"error": "temporarily_unavailable"}
        self.audit_sink.append(
            lease_id=grant.lease_id,
            owner_id=grant.owner_id,
            event_type="OAUTH_WEB_EXCHANGE",
            payload={"grant_type": grant_type, "status": status_code},
        )
        if status_code != 200:
            if status_code == 400 and body.get("error") == "invalid_scope":
                return self._refuse_google_scopes("provider")
            _logger.warning("google_oauth.provider_refused status=%d", status_code)
            return status_code, {
                "error": "invalid_grant"
                if body.get("error") == "invalid_grant"
                else "provider_refused"
            }
        return 200, body

    @staticmethod
    def handle_plaid_ready() -> tuple[int, dict[str, Any]]:
        from hushh_mcp.integrations.plaid import PlaidRuntimeConfig

        cfg = PlaidRuntimeConfig.from_env()
        if not cfg.configured:
            return 503, {"code": "PLAID_VAULT_UNCONFIGURED"}
        return 200, {"environment": cfg.environment}

    def handle_plaid_proxy(
        self, *, grant: ModelSurrogateGrant, body: Mapping[str, Any]
    ) -> tuple[int, dict[str, Any]]:
        from hushh_mcp.integrations.plaid import PlaidRuntimeConfig

        path = str(body.get("path") or "").strip()
        payload = body.get("payload")
        if path not in ALLOWED_PLAID_PROXY_PATHS or not isinstance(payload, Mapping):
            return 403, {"code": MODEL_GATEWAY_PATH_FORBIDDEN}
        cfg = PlaidRuntimeConfig.from_env()
        if not cfg.configured:
            return 503, {"code": "PLAID_VAULT_UNCONFIGURED"}
        outbound: dict[str, Any] = {
            **dict(payload),
            "client_id": cfg.client_id,
            "secret": cfg.secret,
        }
        if path == "/link/token/create":
            digest = hmac.new(
                self._hmac_key,
                _PLAID_CLIENT_USER_ID_CONTEXT + b":" + grant.owner_id.encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            outbound["user"] = {"client_user_id": f"hv1_{digest}"}
            outbound.pop("webhook", None)
        raw_req = json.dumps(outbound, separators=(",", ":")).encode("utf-8")
        self.audit_sink.append(
            lease_id=grant.lease_id,
            owner_id=grant.owner_id,
            event_type="PLAID_GATEWAY_INTENT",
            payload={"path": path, "environment": cfg.environment},
        )
        try:
            status_code, _headers, raw_resp = self._upstream(
                f"{cfg.base_url.rstrip('/')}{path}",
                "POST",
                {"Content-Type": "application/json", "Accept": "application/json"},
                raw_req,
            )
            parsed_resp = json.loads(raw_resp.decode("utf-8"))
        except Exception:
            return 502, {"error_type": "NETWORK_ERROR", "error_code": "PLAID_GATEWAY_UNREACHABLE"}
        if not isinstance(parsed_resp, dict):
            return 502, {"error_type": "API_ERROR", "error_code": "PLAID_INVALID_RESPONSE"}
        self.audit_sink.append(
            lease_id=grant.lease_id,
            owner_id=grant.owner_id,
            event_type="PLAID_GATEWAY_INVOKE",
            payload={"path": path, "status": status_code, "environment": cfg.environment},
        )
        if status_code >= 400:
            return status_code, {
                "error_type": str(parsed_resp.get("error_type") or "API_ERROR"),
                "error_code": str(parsed_resp.get("error_code") or "PLAID_API_ERROR"),
                "display_message": parsed_resp.get("display_message"),
            }
        return status_code, parsed_resp

    def resolve_target_ips(self, url: str) -> list[str]:
        parsed = urllib.parse.urlsplit(url)
        host = (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if not host:
            return []
        try:
            return self._dns(host, port)
        except OSError:
            return []

    def handle_forward(
        self,
        *,
        owner_id: str,
        lease_id: str,
        url: str,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        body_text: str = "",
    ) -> tuple[int, dict[str, Any]]:
        self._revoke_model_surrogates_in_text(
            lease_id=lease_id,
            owner_id=owner_id,
            values=[url, body_text, *(str(v) for v in (headers or {}).values())],
            channel="http_forward",
        )
        resolved_ips = self.resolve_target_ips(url)
        rules = self.effective_policy_for_lease(lease_id)
        with self._lock:
            prepared = self.gatekeeper.authorize_and_prepare_egress(
                owner_id=owner_id,
                lease_id=lease_id,
                url=url,
                resolved_ips=resolved_ips,
                method=method,
                headers=headers,
                body_text=body_text,
                domain_rules=rules,
                default_mode=self.default_mode,
            )
        status, resp_headers, raw_body = self._upstream(
            url,
            str(method or "GET").upper(),
            prepared.outbound_headers,
            body_text.encode("utf-8"),
        )
        return status, {
            "status": status,
            "headers": resp_headers,
            "body": raw_body.decode("utf-8", errors="replace"),
            "audit_seq": prepared.audit_seq,
        }

    def _make_proxy_server(self, host: str, port: int) -> _BoundedHTTPServer:
        runtime = self

        class _ProxyHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return None

            def _send_json(self, code: int, payload: Mapping[str, Any]) -> None:
                body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/healthz":
                    self._send_json(200, {"status": "proxy_ready"})
                    return
                owner_id = str(self.headers.get("X-Hussh-Owner-Id") or "unknown")
                lease_id = str(self.headers.get("X-Hussh-Lease-Id") or "unknown")
                try:
                    self.runtime_ref.audit_sink.append(
                        lease_id=lease_id,
                        owner_id=owner_id,
                        event_type="EGRESS_HTTP_CLEARTEXT_DENY",
                        payload={"target": self.path},
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                self._send_json(
                    403,
                    {"code": "EGRESS_BLOCKED_SCHEME", "detail": "Cleartext HTTP proxy blocked"},
                )

            def do_POST(self) -> None:  # noqa: N802
                if self.path != "/v1/egress/forward":
                    self._send_json(404, {"code": "NOT_FOUND"})
                    return
                owner_id = str(self.headers.get("X-Hussh-Owner-Id") or "").strip()
                lease_id = str(self.headers.get("X-Hussh-Lease-Id") or "").strip()
                if not owner_id or not lease_id:
                    self._send_json(401, {"code": "SANDBOX_LEASE_HEADERS_REQUIRED"})
                    return
                length = int(self.headers.get("Content-Length") or "0")
                if length < 0 or length > _MAX_BODY_BYTES:
                    self._send_json(413, {"code": "PAYLOAD_TOO_LARGE"})
                    return
                raw = self.rfile.read(length) if length else b"{}"
                payload = json.loads(raw.decode("utf-8"))
                try:
                    upstream_status, resp = runtime.handle_forward(
                        owner_id=owner_id,
                        lease_id=lease_id,
                        url=str(payload.get("url") or ""),
                        method=str(payload.get("method") or "GET"),
                        headers=payload.get("headers") or {},
                        body_text=str(payload.get("body") or ""),
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                self._send_json(upstream_status, resp)

            def do_CONNECT(self) -> None:  # noqa: N802
                host_port = self.path.strip()
                target_host, _, port_str = host_port.partition(":")
                target_port = int(port_str or "443")
                raw_lease = str(self.headers.get("X-Hussh-Lease-Id") or "").strip()
                raw_owner = str(self.headers.get("X-Hussh-Owner-Id") or "").strip()
                if raw_lease:
                    lease_id = raw_lease
                    owner_id = raw_owner or "sandbox"
                else:
                    bound = runtime.lease_for_ip(self.client_address[0])
                    if bound is not None:
                        lease_id, owner_id = bound
                    else:
                        lease_id = "unclaimed"
                        owner_id = raw_owner or "sandbox"
                try:
                    runtime._revoke_model_surrogates_in_text(
                        lease_id=lease_id,
                        owner_id=owner_id,
                        values=[host_port, *(str(v) for v in self.headers.values())],
                        channel="connect_tunnel",
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                url = f"https://{target_host}:{target_port}"
                ips = runtime.resolve_target_ips(url)
                verdict = evaluate_sandbox_egress(
                    url,
                    resolved_ips=ips,
                    method="CONNECT",
                    domain_rules=runtime.effective_policy_for_lease(lease_id),
                    default_mode=runtime.default_mode,
                )
                try:
                    runtime.audit_sink.append(
                        lease_id=lease_id,
                        owner_id=owner_id,
                        event_type=f"CONNECT_{verdict.decision.upper()}",
                        payload={"origin": verdict.normalized_origin, "code": verdict.code},
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code})
                    return
                if verdict.decision != "allow":
                    self._send_json(403, {"code": verdict.code, "detail": verdict.reason})
                    return
                try:
                    upstream = socket.create_connection((ips[0], target_port), timeout=10.0)
                except OSError as exc:
                    self._send_json(502, {"code": "UPSTREAM_CONNECT_FAILED", "detail": str(exc)})
                    return
                self.send_response(200, "Connection Established")
                self.end_headers()
                client_sock = self.connection
                # The bytes after this belong to the client's own encrypted session. Once
                # the tunnel ends, close it: keeping it open would parse the next TLS record
                # as an HTTP request and answer 400 in clear text inside that session.
                self.close_connection = True
                try:
                    while True:
                        readable, _, _ = select.select(
                            [client_sock, upstream], [], [], _CONNECT_TUNNEL_IDLE_TIMEOUT_S
                        )
                        if not readable:
                            break
                        for sock in readable:
                            data = sock.recv(16384)
                            if not data:
                                return
                            dest = upstream if sock is client_sock else client_sock
                            dest.sendall(data)
                finally:
                    upstream.close()

            @property
            def runtime_ref(self) -> SentinelProxyRuntime:
                return runtime

        return _BoundedHTTPServer((host, port), _ProxyHandler, 64)

    def _make_control_server(self, host: str, port: int) -> _BoundedHTTPServer:
        runtime = self

        class _ControlHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return None

            def _send_json(self, code: int, payload: Mapping[str, Any]) -> None:
                body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header(SENTINEL_REPLICA_HEADER, runtime.replica_id)
                self.end_headers()
                self.wfile.write(body)

            def handle_one_request(self) -> None:
                try:
                    super().handle_one_request()
                except SentinelEgressError as exc:
                    self.close_connection = True
                    self._send_json(exc.status, {"code": exc.code})

            def _authorized(self) -> bool:
                supplied = str(self.headers.get("X-Sentinel-Control-Token") or "")
                return hmac.compare_digest(supplied, runtime._control_token)

            def _read_json(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length") or "0")
                if not 0 <= length <= _MAX_BODY_BYTES:
                    self.close_connection = True
                    raise SentinelEgressError("PAYLOAD_TOO_LARGE", status=413)
                raw = self.rfile.read(length) if length > 0 else b"{}"
                loaded = json.loads(raw.decode("utf-8"))
                return dict(loaded) if isinstance(loaded, dict) else {}

            def do_GET(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path in {"/healthz", "/readyz"}:
                    self._send_json(
                        200, build_sentinel_readiness_payload(audit_sink=runtime.audit_sink)
                    )
                    return
                if not self._authorized():
                    self._send_json(401, {"code": "SENTINEL_CONTROL_UNAUTHORIZED"})
                    return
                if parsed.path == "/v1/audit/verify":
                    qs = urllib.parse.parse_qs(parsed.query)
                    lease_values = qs.get("lease_id")
                    lease_id = lease_values[0] if lease_values else None
                    health = runtime.audit_sink.readiness()
                    entries = runtime.audit_sink.entries_for_lease(lease_id)
                    self._send_json(
                        200,
                        {
                            **health,
                            "scope": "recent",
                            "count": len(entries),
                            "entries": entries[-50:],
                        },
                    )
                    return
                self._send_json(404, {"code": "NOT_FOUND"})

            def do_POST(self) -> None:  # noqa: N802
                if not self._authorized():
                    self._send_json(401, {"code": "SENTINEL_CONTROL_UNAUTHORIZED"})
                    return
                body = self._read_json()
                if self.path == "/v1/surrogates/issue":
                    with runtime._lock:
                        token = runtime.gatekeeper.issue_surrogate(
                            owner_id=str(body["owner_id"]),
                            lease_id=str(body["lease_id"]),
                            allowed_origin=str(body["allowed_origin"]),
                            header_name=str(body["header_name"]),
                            real_secret=str(body["real_secret"]),
                            ttl_seconds=int(body.get("ttl_seconds", 300)),
                        )
                    origin_host = urllib.parse.urlsplit(str(body["allowed_origin"])).hostname or ""
                    if origin_host:
                        runtime.set_lease_policy(str(body["lease_id"]), {origin_host: "allow"})
                    self._send_json(200, {"surrogate_token": token})
                    return
                if self.path == "/v1/surrogates/revoke":
                    with runtime._lock:
                        revoked = runtime.gatekeeper.revoke_lease_surrogates(str(body["lease_id"]))
                    self._send_json(200, {"revoked": revoked})
                    return
                if self.path == "/v1/policies/set":
                    try:
                        runtime.set_lease_policy(
                            str(body["lease_id"]), body.get("domain_rules") or {}
                        )
                    except SentinelEgressError as exc:
                        self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                        return
                    self._send_json(200, {"updated": True})
                    return
                surrogate_match = _CONTROL_SURROGATE_PATH_RE.fullmatch(self.path.split("?", 1)[0])
                if surrogate_match:
                    lease_id = urllib.parse.unquote(surrogate_match.group(1)).strip()
                    owner_id = str(body.get("owner_id") or "").strip()
                    if not lease_id or not owner_id:
                        self._send_json(400, {"code": "INVALID_SURROGATE_REQUEST"})
                        return
                    try:
                        token, expires_at_s = runtime.mint_model_surrogate(
                            lease_id=lease_id,
                            owner_id=owner_id,
                            ttl_seconds=int(body.get("ttl_seconds", 3600)),
                            pod_ip=str(body.get("pod_ip") or "").strip() or None,
                        )
                    except SentinelEgressError as exc:
                        self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                        return
                    self._send_json(200, {"surrogate_token": token, "expires_at_s": expires_at_s})
                    return
                self._send_json(404, {"code": "NOT_FOUND"})

            def do_PUT(self) -> None:  # noqa: N802
                if not self._authorized():
                    self._send_json(401, {"code": "SENTINEL_CONTROL_UNAUTHORIZED"})
                    return
                policy_match = _CONTROL_POLICY_PATH_RE.fullmatch(self.path.split("?", 1)[0])
                if not policy_match:
                    self._send_json(404, {"code": "NOT_FOUND"})
                    return
                lease_id = urllib.parse.unquote(policy_match.group(1)).strip()
                if not lease_id:
                    self._send_json(400, {"code": "INVALID_LEASE_ID"})
                    return
                body = self._read_json()
                owner_id = str(body.get("owner_id") or "sandbox").strip() or "sandbox"
                pod_ip = str(body.get("pod_ip") or "").strip() or None
                domain_rules = body.get("domain_rules") or {}
                raw_surrogate_ttl = body.get("surrogate_ttl_seconds")
                surrogate_ttl_seconds = (
                    int(raw_surrogate_ttl) if raw_surrogate_ttl is not None else None
                )
                try:
                    runtime.set_lease_policy(
                        lease_id,
                        domain_rules,
                        owner_id=owner_id,
                        pod_ip=pod_ip,
                        surrogate_ttl_seconds=surrogate_ttl_seconds,
                    )
                    runtime.audit_sink.append(
                        lease_id=lease_id,
                        owner_id=owner_id,
                        event_type="LEASE_POLICY_UPDATED",
                        payload={"has_pod_ip": bool(pod_ip), "rule_count": len(domain_rules)},
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                self._send_json(200, {"updated": True, "lease_id": lease_id})

            def do_DELETE(self) -> None:  # noqa: N802
                if not self._authorized():
                    self._send_json(401, {"code": "SENTINEL_CONTROL_UNAUTHORIZED"})
                    return
                lease_match = _CONTROL_LEASE_PATH_RE.fullmatch(self.path.split("?", 1)[0])
                if not lease_match:
                    self._send_json(404, {"code": "NOT_FOUND"})
                    return
                lease_id = urllib.parse.unquote(lease_match.group(1)).strip()
                if not lease_id:
                    self._send_json(400, {"code": "INVALID_LEASE_ID"})
                    return
                try:
                    runtime.delete_lease(lease_id)
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                self._send_json(200, {"deleted": True, "lease_id": lease_id})

        return _BoundedHTTPServer((host, port), _ControlHandler, 16)

    def _owned_cache(self, grant: ModelSurrogateGrant, name: str) -> _CacheBinding:
        # Called under _lock. A different replica or a restarted proxy has no authority.
        caches = self._caches.get(grant.owner_id)
        binding = caches.get(name) if caches else None
        if (
            not binding
            or binding.lease != grant.lease_id
            or binding.busy
            or binding.expires <= self._clock_s()
            or grant.lease_id in self._revoked_leases
        ):
            raise SentinelEgressError("FORBIDDEN")
        self._caches.move_to_end(grant.owner_id)
        return binding

    def _reserve_cache(self, grant: ModelSurrogateGrant) -> _CacheBinding:
        now = self._clock_s()
        if grant.lease_id in self._revoked_leases:
            raise SentinelEgressError("FORBIDDEN")
        if grant.owner_id not in self._caches and len(self._caches) >= _CACHE_OWNER_LIMIT:
            # Never evict a live reservation to admit more paid work.
            for owner, entries in self._caches.items():
                if not any(e.busy or e.expires > now for e in entries.values()):
                    del self._caches[owner]
                    break
            else:
                raise SentinelEgressError("CACHE_CAPACITY", status=429)
        caches = self._caches.setdefault(grant.owner_id, {})
        for old, entry in list(caches.items()):
            if not entry.busy and entry.expires <= now:
                del caches[old]
        if len(caches) >= _CACHE_ENTRY_LIMIT:
            raise SentinelEgressError("CACHE_CAPACITY", status=429)
        self._caches.move_to_end(grant.owner_id)
        binding = _CacheBinding(grant.lease_id, secrets.token_hex(16), now, busy=True)
        caches[binding.stamp] = binding
        return binding

    def _cache_request(
        self, grant: ModelSurrogateGrant, method: str, path: str, raw: bytes, client_ip: str
    ) -> tuple[int, dict[str, Any]]:
        scope = self._cache_scope
        name = path.split("?", 1)[0].split("/", 2)[2]
        create = method == "POST"
        data = _vertex_json(raw, creating=True) if raw else {}
        ttl = 0
        if method in {"POST", "PATCH"}:
            duration = data.get("ttl")
            if not isinstance(duration, str) or not re.fullmatch(r"[1-9][0-9]{0,3}s", duration):
                raise SentinelEgressError("INVALID_TTL", status=400)
            ttl = int(duration[:-1])
            if ttl > 3600:
                raise SentinelEgressError("INVALID_TTL", status=400)
            allowed = {"ttl"}
            if create:
                allowed.update(
                    {"contents", "systemInstruction", "tools", "toolConfig", "model", "displayName"}
                )
                model = data.get("model")
                if not isinstance(model, str) or not re.fullmatch(
                    re.escape(scope) + r"/publishers/google/models/gemini-[A-Za-z0-9._-]{1,100}",
                    model,
                ):
                    raise SentinelEgressError("FORBIDDEN")
            if data.keys() - allowed:
                raise SentinelEgressError("INVALID_CACHE_FIELDS", status=400)

        with self._lock:
            if create:
                binding = self._reserve_cache(grant)
                data["displayName"] = binding.stamp
            else:
                binding = self._owned_cache(grant, name)
                binding.busy = True
            caches = self._caches[grant.owner_id]
        dispatched = False
        status = 0
        try:
            self.audit_sink.append(
                lease_id=grant.lease_id,
                owner_id=grant.owner_id,
                event_type=f"MODEL_CACHE_{_CACHE_ACTIONS[method]}_INTENT",
                payload={"ttl_seconds": ttl, "request_bytes": len(raw)},
            )
            location = scope.rsplit("/", 1)[1]
            host = (
                "aiplatform.googleapis.com"
                if location == "global"
                else f"{location}-aiplatform.googleapis.com"
            )
            token = self._vertex_token_provider()
            body = json.dumps(data, allow_nan=False).encode() if data else b""
            if len(body) > _MAX_BODY_BYTES:
                raise SentinelEgressError("PAYLOAD_TOO_LARGE", status=413)
            self.authorize_model_surrogate(grant.surrogate_token, client_ip=client_ip)
            if not create and binding.expires <= self._clock_s():
                raise SentinelEgressError("FORBIDDEN")
            dispatched = True
            status, _, chunks = self._model_upstream(
                f"https://{host}{path}",
                method,
                {"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                body,
            )
            response = bytearray()
            try:
                for chunk in chunks:
                    if len(response) + len(chunk) > _MAX_BODY_BYTES:
                        raise SentinelEgressError("CACHE_UNAVAILABLE", status=502)
                    response.extend(chunk)
            finally:
                closer = getattr(chunks, "close", None)
                if callable(closer):
                    closer()
            if not 200 <= status < 300:
                raise SentinelEgressError(
                    "CACHE_UNAVAILABLE", status=status if 400 <= status < 600 else 502
                )
            self.authorize_model_surrogate(grant.surrogate_token, client_ip=client_ip)
            if method == "DELETE":
                with self._lock:
                    del caches[name]
                return 200, {}
            result = _vertex_json(bytes(response))
            returned = result.get("name")
            if not isinstance(returned, str):
                raise SentinelEgressError("CACHE_UNAVAILABLE", status=502)
            resource = _CACHE_PATH.fullmatch("/v1/" + returned)
            if (
                not resource
                or resource[1] != scope
                or not resource[2]
                or result.get("displayName") != binding.stamp
                or (not create and returned != name)
            ):
                raise SentinelEgressError("CACHE_UNAVAILABLE", status=502)
            with self._lock:
                if create:
                    if returned in caches:
                        raise SentinelEgressError("CACHE_UNAVAILABLE", status=502)
                    del caches[binding.stamp]
                    caches[returned] = binding
                if ttl:
                    binding.expires = self._clock_s() + ttl
                dispatched = False
            return status, result
        except SentinelEgressError:
            raise
        except Exception as exc:
            raise SentinelEgressError("CACHE_UNAVAILABLE", status=502) from exc
        finally:
            with self._lock:
                binding.busy = False
                if dispatched and ttl and not 400 <= status < 500:
                    # A lost create or extension may still be billed. Keep its slot but
                    # never authorize a reference until the provider confirmed ownership.
                    binding.expires = max(binding.expires, self._clock_s() + ttl)
                    if not create:
                        caches[binding.stamp] = caches.pop(name)
                elif create:
                    caches.pop(binding.stamp, None)

    def _make_model_gateway_server(self, host: str, port: int) -> _BoundedHTTPServer:
        runtime = self

        class _ModelGatewayHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return None

            def _send_json(
                self, code: int, payload: Mapping[str, Any], *, no_store: bool = False
            ) -> None:
                body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                self.close_connection = True
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                if no_store:
                    self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def _authorize_surrogate(self) -> ModelSurrogateGrant | None:
                auth_header = str(self.headers.get("Authorization") or "").strip()
                scheme, _, token = auth_header.partition(" ")
                if scheme.lower() != "bearer" or not token.strip():
                    self._send_json(
                        401,
                        {
                            "code": MODEL_GATEWAY_AUTH_REQUIRED,
                            "detail": "Bearer surrogate required",
                        },
                        no_store=True,
                    )
                    return None
                try:
                    return runtime.authorize_model_surrogate(
                        token.strip(), client_ip=self.client_address[0]
                    )
                except SentinelEgressError as exc:
                    self._send_json(
                        exc.status, {"code": exc.code, "detail": str(exc)}, no_store=True
                    )
                    return None

            def _reject_path(self, method: str) -> None:
                bound = runtime.lease_for_ip(self.client_address[0])
                lease_id, owner_id = bound if bound is not None else ("unclaimed", "sandbox")
                try:
                    runtime.audit_sink.append(
                        lease_id=lease_id,
                        owner_id=owner_id,
                        event_type="MODEL_GATEWAY_DENY",
                        payload={
                            "method": method,
                            "path": self.path.split("?", 1)[0],
                            "code": MODEL_GATEWAY_PATH_FORBIDDEN,
                        },
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                self._send_json(
                    403,
                    {
                        "code": MODEL_GATEWAY_PATH_FORBIDDEN,
                        "detail": "Requested model gateway endpoint is not admitted",
                    },
                )

            def _vertex_body(self, limit: int) -> bytes:
                lengths = self.headers.get_all("Content-Length", [])
                if (
                    self.headers.get("Transfer-Encoding") is not None
                    or self.headers.get("Content-Encoding") is not None
                    or len(lengths) > 1
                    or (lengths and not re.fullmatch(r"[0-9]{1,10}", lengths[0]))
                ):
                    raise SentinelEgressError("INVALID_REQUEST", status=400)
                length = int(lengths[0]) if lengths else 0
                if length > limit:
                    raise SentinelEgressError("PAYLOAD_TOO_LARGE", status=413)
                if self.command in {"GET", "DELETE"}:
                    if length:
                        raise SentinelEgressError("INVALID_REQUEST", status=400)
                    return b""
                if not length or (
                    "Content-Type" in self.headers
                    and self.headers.get_content_type() != "application/json"
                ):
                    raise SentinelEgressError("INVALID_REQUEST", status=400)
                body = self.rfile.read(length)
                if len(body) != length:
                    raise SentinelEgressError("INVALID_REQUEST", status=400)
                return body

            def _cache(self) -> None:
                path, _, query = self.path.partition("?")
                match = _CACHE_PATH.fullmatch(path)
                if (
                    not match
                    or match[1] != runtime._cache_scope
                    or (self.command == "POST") != (match[2] is None)
                    or (query and (self.command != "PATCH" or query != "updateMask=ttl"))
                ):
                    self._send_json(403, {"code": "FORBIDDEN"}, no_store=True)
                    return
                grant = self._authorize_surrogate()
                if not grant:
                    return
                try:
                    status, result = runtime._cache_request(
                        grant,
                        self.command,
                        self.path,
                        self._vertex_body(_MAX_BODY_BYTES),
                        self.client_address[0],
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code}, no_store=True)
                    return
                self._send_json(status, result, no_store=True)

            def do_GET(self) -> None:  # noqa: N802
                if "/cachedContents" in self.path:
                    self._cache()
                    return
                parsed_path = urllib.parse.urlsplit(self.path).path
                if parsed_path in {"/healthz", "/readyz"}:
                    try:
                        runtime.audit_sink.readiness()
                    except SentinelEgressError as exc:
                        self._send_json(exc.status, {"code": exc.code})
                        return
                    self._send_json(200, {"status": "model_gateway_ready"})
                    return
                if parsed_path == "/v1/oauth/google/ready":
                    grant = self._authorize_surrogate()
                    if grant is None:
                        return
                    code, body = runtime.handle_google_oauth_ready()
                    self._send_json(code, body, no_store=True)
                    return
                if parsed_path == "/v1/plaid/ready":
                    grant = self._authorize_surrogate()
                    if grant is None:
                        return
                    code, body = runtime.handle_plaid_ready()
                    self._send_json(code, body, no_store=True)
                    return
                ws_match = _VERTEX_LIVE_WS_PATH_RE.fullmatch(parsed_path)
                if ws_match:
                    self._handle_vertex_live_ws_upgrade(parsed_path, api_version=ws_match.group(1))
                    return
                self._reject_path("GET")

            def _handle_vertex_live_ws_upgrade(self, parsed_path: str, *, api_version: str) -> None:
                """Upgrade allowlisted Vertex AI LlmBidiService Live WebSockets outside the pod."""
                upgrade_hdr = str(self.headers.get("Upgrade") or "").strip().lower()
                ws_key = _sanitize_header_value(self.headers.get("Sec-WebSocket-Key"), max_len=128)
                ws_ver = (
                    _sanitize_header_value(self.headers.get("Sec-WebSocket-Version"), max_len=16)
                    or "13"
                )
                if upgrade_hdr != "websocket" or not ws_key:
                    self._send_json(
                        400,
                        {
                            "code": "INVALID_WEBSOCKET_UPGRADE",
                            "detail": "Valid WebSocket upgrade headers are required",
                        },
                        no_store=True,
                    )
                    return
                grant = self._authorize_surrogate()
                if grant is None:
                    return
                location = (
                    _sanitize_header_value(
                        self.headers.get("X-Hussh-Vertex-Location"), max_len=32
                    ).lower()
                    or "us-central1"
                )
                if not _VERTEX_LIVE_LOCATION_RE.fullmatch(location):
                    self._send_json(
                        400,
                        {
                            "code": "INVALID_VERTEX_LOCATION",
                            "detail": "Live voice requires a valid regional Vertex AI location",
                        },
                        no_store=True,
                    )
                    return
                try:
                    gcp_token = runtime._vertex_token_provider()
                except Exception:
                    self._send_json(
                        503,
                        {
                            "code": MODEL_GATEWAY_UNAVAILABLE,
                            "detail": "Upstream model credential authority unavailable",
                        },
                        no_store=True,
                    )
                    return
                clean_token = _sanitize_header_value(gcp_token, max_len=4096)
                if not clean_token:
                    self._send_json(
                        503,
                        {
                            "code": MODEL_GATEWAY_UNAVAILABLE,
                            "detail": "Upstream model credential unavailable",
                        },
                        no_store=True,
                    )
                    return
                upstream_host = f"{location}-aiplatform.googleapis.com"
                try:
                    runtime.audit_sink.append(
                        lease_id=grant.lease_id,
                        owner_id=grant.owner_id,
                        event_type="MODEL_GATEWAY_LIVE_OPEN",
                        payload={
                            "api_version": api_version,
                            "location": location,
                            "upstream_host": upstream_host,
                            "path": parsed_path,
                        },
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                    return
                try:
                    upstream_sock = runtime._live_ws_dialer(upstream_host, 443)
                except OSError:
                    self._send_json(
                        502,
                        {
                            "code": MODEL_GATEWAY_UNAVAILABLE,
                            "detail": "Could not connect to regional Vertex AI Live endpoint",
                        },
                        no_store=True,
                    )
                    return
                bytes_in = 0
                bytes_out = 0
                self.close_connection = True
                try:
                    req_lines = [
                        f"GET {parsed_path} HTTP/1.1",
                        f"Host: {upstream_host}",
                        f"Authorization: Bearer {clean_token}",
                        "Upgrade: websocket",
                        "Connection: Upgrade",
                        f"Sec-WebSocket-Key: {ws_key}",
                        f"Sec-WebSocket-Version: {ws_ver}",
                    ]
                    for hdr_name in _LIVE_WS_FORWARD_HEADERS:
                        hdr_val = _sanitize_header_value(self.headers.get(hdr_name))
                        if hdr_val:
                            req_lines.append(f"{hdr_name}: {hdr_val}")
                    upstream_sock.sendall(("\r\n".join(req_lines) + "\r\n\r\n").encode("ascii"))
                    head_bytes, trailing = _read_http_response_head(upstream_sock)
                    status_line = head_bytes.split(b"\r\n", 1)[0]
                    parts = status_line.split(b" ", 2)
                    status_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 502
                    self.connection.sendall(head_bytes)
                    if trailing:
                        self.connection.sendall(trailing)
                        bytes_in += len(trailing)
                    if status_code != 101:
                        return
                    in_c, out_c = _pump_ws_tunnel(self.connection, upstream_sock)
                    bytes_in += in_c
                    bytes_out += out_c
                except (OSError, ssl.SSLError):
                    return
                finally:
                    try:
                        upstream_sock.close()
                    except OSError:
                        pass
                    try:
                        runtime.audit_sink.append(
                            lease_id=grant.lease_id,
                            owner_id=grant.owner_id,
                            event_type="MODEL_GATEWAY_LIVE_CLOSE",
                            payload={
                                "location": location,
                                "bytes_in": bytes_in,
                                "bytes_out": bytes_out,
                            },
                        )
                    except SentinelEgressError:
                        pass

            def do_PUT(self) -> None:  # noqa: N802
                self._reject_path("PUT")

            def do_DELETE(self) -> None:  # noqa: N802
                self._cache()

            def do_PATCH(self) -> None:  # noqa: N802
                self._cache()

            def do_POST(self) -> None:  # noqa: N802
                if "/cachedContents" in self.path.split("?", 1)[0]:
                    self._cache()
                    return
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path in {"/v1/oauth/google/exchange", "/v1/plaid/proxy"}:
                    grant = self._authorize_surrogate()
                    if grant is None:
                        return
                    ctype = str(self.headers.get("Content-Type") or "").split(";", 1)[0].strip()
                    if ctype != "application/json":
                        self._send_json(400, {"error": "invalid_request"}, no_store=True)
                        return
                    length = int(self.headers.get("Content-Length") or "0")
                    if length <= 0 or length > 65536:
                        self._send_json(400, {"error": "invalid_request"}, no_store=True)
                        return
                    raw_json = self.rfile.read(length)
                    try:
                        req_json = json.loads(raw_json.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError):
                        self._send_json(400, {"error": "invalid_request"}, no_store=True)
                        return
                    if not isinstance(req_json, dict):
                        self._send_json(400, {"error": "invalid_request"}, no_store=True)
                        return
                    try:
                        if parsed.path == "/v1/oauth/google/exchange":
                            from hushh_mcp.services.pod_google_oauth import CONNECTOR_HEADER

                            code, resp_body = runtime.handle_google_oauth_exchange(
                                grant=grant,
                                form=req_json,
                                connector=self.headers.get(CONNECTOR_HEADER),
                            )
                        else:
                            code, resp_body = runtime.handle_plaid_proxy(grant=grant, body=req_json)
                    except SentinelEgressError as exc:
                        self._send_json(
                            exc.status, {"code": exc.code, "detail": str(exc)}, no_store=True
                        )
                        return
                    self._send_json(code, resp_body, no_store=True)
                    return
                match = _VERTEX_MODEL_PATH_RE.fullmatch(parsed.path)
                if not match:
                    self._reject_path("POST")
                    return
                _api_ver, _project, location, model_name, action = match.groups()
                if action == "predict" and (
                    model_name not in _VERTEX_EMBEDDING_MODELS or location == "global"
                ):
                    self._reject_path("POST")
                    return
                grant = self._authorize_surrogate()
                if grant is None:
                    return

                try:
                    if parsed.query and not (
                        action == "streamGenerateContent" and parsed.query == "alt=sse"
                    ):
                        raise SentinelEgressError("FORBIDDEN")
                    raw_body = self._vertex_body(_MAX_MODEL_BODY_BYTES)
                    cache_name = None
                    request = _vertex_json(raw_body)
                    if "cachedContent" in request:
                        cache_name = request["cachedContent"]
                        scope = f"projects/{_project}/locations/{location}"
                        if (
                            scope != runtime._cache_scope
                            or not isinstance(cache_name, str)
                            or not cache_name.startswith(scope + "/cachedContents/")
                        ):
                            raise SentinelEgressError("FORBIDDEN")
                        with runtime._lock:
                            runtime._owned_cache(grant, cache_name)
                    del request
                    runtime.audit_sink.append(
                        lease_id=grant.lease_id,
                        owner_id=grant.owner_id,
                        event_type="MODEL_GATEWAY_INTENT",
                        payload={
                            "model": model_name,
                            "location": location,
                            "action": action,
                            "request_bytes": len(raw_body),
                        },
                    )
                except SentinelEgressError as exc:
                    self._send_json(exc.status, {"code": exc.code})
                    return

                try:
                    gcp_token = runtime._vertex_token_provider()
                except Exception:
                    self._send_json(
                        503,
                        {
                            "code": MODEL_GATEWAY_UNAVAILABLE,
                            "detail": "Upstream model credential authority unavailable",
                        },
                    )
                    return

                if cache_name is not None:
                    if self._authorize_surrogate() is None:
                        return
                    try:
                        with runtime._lock:
                            runtime._owned_cache(grant, cache_name)
                    except SentinelEgressError as exc:
                        self._send_json(exc.status, {"code": exc.code})
                        return

                upstream_host = (
                    "aiplatform.googleapis.com"
                    if location == "global"
                    else f"{location}-aiplatform.googleapis.com"
                )
                upstream_url = f"https://{upstream_host}{parsed.path}" + (
                    f"?{parsed.query}" if parsed.query else ""
                )
                upstream_headers: dict[str, str] = {
                    "Authorization": f"Bearer {gcp_token}",
                    "Content-Type": str(self.headers.get("Content-Type") or "application/json"),
                }
                accept_header = str(self.headers.get("Accept") or "").strip()
                if accept_header:
                    upstream_headers["Accept"] = accept_header

                cancel_handle = _UpstreamCancelHandle()
                done_event = threading.Event()
                client_sock = (
                    self.connection if isinstance(self.connection, socket.socket) else None
                )
                watcher = _start_client_disconnect_watcher(client_sock, cancel_handle, done_event)
                chunks: Iterable[bytes] | None = None

                def _record_client_aborted() -> None:
                    self.close_connection = True
                    try:
                        runtime.audit_sink.append(
                            lease_id=grant.lease_id,
                            owner_id=grant.owner_id,
                            event_type="MODEL_GATEWAY_CLIENT_ABORTED",
                            payload={
                                "model": model_name,
                                "location": location,
                                "action": action,
                                "request_bytes": len(raw_body),
                            },
                        )
                    except SentinelEgressError:
                        pass

                try:
                    try:
                        if runtime._model_upstream is _default_model_stream_transport:
                            upstream_status, resp_headers, chunks = _default_model_stream_transport(
                                upstream_url,
                                "POST",
                                upstream_headers,
                                raw_body,
                                cancel_handle=cancel_handle,
                            )
                        else:
                            upstream_status, resp_headers, chunks = runtime._model_upstream(
                                upstream_url, "POST", upstream_headers, raw_body
                            )
                            chunk_closer = getattr(chunks, "close", None)
                            if callable(chunk_closer):
                                cancel_handle.register(chunk_closer)
                    except Exception:
                        if cancel_handle.aborted.is_set():
                            _record_client_aborted()
                            return
                        self._send_json(
                            502,
                            {
                                "code": MODEL_GATEWAY_UNAVAILABLE,
                                "detail": "Upstream Vertex endpoint unreachable",
                            },
                        )
                        return

                    if cancel_handle.aborted.is_set():
                        _record_client_aborted()
                        return

                    try:
                        runtime.audit_sink.append(
                            lease_id=grant.lease_id,
                            owner_id=grant.owner_id,
                            event_type="MODEL_GATEWAY_INVOKE",
                            payload={
                                "model": model_name,
                                "location": location,
                                "action": action,
                                "status": upstream_status,
                                "request_bytes": len(raw_body),
                            },
                        )
                    except SentinelEgressError as exc:
                        self._send_json(exc.status, {"code": exc.code, "detail": str(exc)})
                        return

                    forward_headers = {
                        k: v
                        for k, v in resp_headers.items()
                        if str(k).lower() not in _HOP_BY_HOP_HEADERS
                    }
                    try:
                        if action == "streamGenerateContent" and upstream_status < 400:
                            self.close_connection = True
                            self.send_response(upstream_status)
                            for hk, hv in forward_headers.items():
                                self.send_header(hk, hv)
                            self.send_header("Transfer-Encoding", "chunked")
                            self.send_header("Connection", "close")
                            self.end_headers()
                            for chunk in chunks:
                                if cancel_handle.aborted.is_set():
                                    _record_client_aborted()
                                    return
                                if not chunk:
                                    continue
                                self.wfile.write(
                                    f"{len(chunk):X}\r\n".encode("ascii") + chunk + b"\r\n"
                                )
                                self.wfile.flush()
                            self.wfile.write(b"0\r\n\r\n")
                            self.wfile.flush()
                            return

                        collected = bytearray()
                        for chunk in chunks:
                            if cancel_handle.aborted.is_set():
                                _record_client_aborted()
                                return
                            if not chunk:
                                continue
                            if len(collected) + len(chunk) > _MAX_MODEL_RESPONSE_BYTES:
                                self._send_json(502, {"code": "MODEL_RESPONSE_TOO_LARGE"})
                                return
                            collected.extend(chunk)
                        if cancel_handle.aborted.is_set():
                            _record_client_aborted()
                            return
                        self.close_connection = True
                        self.send_response(upstream_status)
                        for hk, hv in forward_headers.items():
                            self.send_header(hk, hv)
                        self.send_header("Content-Length", str(len(collected)))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.write(bytes(collected))
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        cancel_handle.abort()
                        _record_client_aborted()
                        return
                finally:
                    done_event.set()
                    if chunks is not None:
                        chunk_closer = getattr(chunks, "close", None)
                        if callable(chunk_closer):
                            try:
                                chunk_closer()
                            except Exception:
                                pass
                    if watcher is not None and watcher.is_alive():
                        watcher.join(timeout=0.5)

        return _BoundedHTTPServer((host, port), _ModelGatewayHandler, 16)

    def start_background(self) -> None:
        build_sentinel_readiness_payload(audit_sink=self.audit_sink)
        for srv, name in (
            (self.proxy_server, "sentinel-proxy"),
            (self.control_server, "sentinel-control"),
            (self.model_gateway_server, "sentinel-model-gateway"),
        ):
            thread = threading.Thread(
                target=srv.serve_forever, kwargs={"poll_interval": 0.25}, name=name, daemon=True
            )
            thread.start()
            self._threads.append(thread)

    def stop(self) -> None:
        servers = (self.proxy_server, self.control_server, self.model_gateway_server)
        for srv in servers:
            srv.shutdown()
            srv.server_close()
        deadline = time.monotonic() + 15
        for srv in servers:
            srv.drain(deadline)
        self.audit_sink.close()


def build_base_lease_rules_from_env(
    environ: Mapping[str, str] | None = None,
) -> dict[str, DomainRuleMode]:
    """Return baseline domain rules shared by every claimed lease across HA Sentinel replicas."""
    env = os.environ if environ is None else environ
    rules: dict[str, DomainRuleMode] = {
        "oauth2.googleapis.com": "allow",
        "openidconnect.googleapis.com": "allow",
        "gmail.googleapis.com": "allow",
        "www.googleapis.com": "allow",
        "docs.googleapis.com": "allow",
        "sheets.googleapis.com": "allow",
        # Public keyless market quote and RSS headline hosts used by One root's
        # zero-context ticker tools (get_market_quotes / get_ticker_news).
        "query1.finance.yahoo.com": "allow",
        "query2.finance.yahoo.com": "allow",
        "news.google.com": "allow",
    }
    extra_domains = str(env.get("HUSSH_SANDBOX_CONNECTOR_ALLOW_DOMAINS") or "").strip()
    for extra in extra_domains.split(","):
        clean_extra = extra.strip().lower().rstrip(".")
        if clean_extra:
            rules[clean_extra] = "allow"
    deploy_env = str(env.get("HUSHH_DEPLOY_ENV") or env.get("ENVIRONMENT") or "").strip().lower()
    if deploy_env in {"dev", "development", "uat"}:
        rules["*"] = "allow"
    return rules


def main() -> int:
    raw_hmac = (os.environ.get("SENTINEL_AUDIT_HMAC_KEY") or "").strip().encode("utf-8")
    if len(raw_hmac) < 32:
        raise ValueError("SENTINEL_AUDIT_HMAC_KEY must be at least 32 bytes")
    control_token = (os.environ.get("SENTINEL_CONTROL_TOKEN") or "").strip()
    raw_audit = (os.environ.get("SENTINEL_AUDIT_LOG_PATH") or "").strip()
    bind_host = str(os.environ.get("SENTINEL_BIND_HOST") or "")
    raw_allow_hosts = str(os.environ.get("SENTINEL_SYSTEM_ALLOW_HOSTS") or "")
    allow_hosts = [part.strip() for part in raw_allow_hosts.split(",") if part.strip()]
    if (os.environ.get("SENTINEL_DISABLE_GOOGLE_OIDC_CERTS") or "").strip().lower() not in {
        "1",
        "true",
        "yes",
    }:
        for cert_host in ("www.googleapis.com", "oauth2.googleapis.com"):
            if cert_host not in allow_hosts:
                allow_hosts.append(cert_host)
    bucket = os.environ.get("SENTINEL_AUDIT_BUCKET", "").strip()
    if not raw_audit:
        raise ValueError("SENTINEL_AUDIT_LOG_PATH is required for durable egress")
    runtime = SentinelProxyRuntime(
        hmac_key=raw_hmac,
        control_token=control_token,
        audit_log_path=Path(raw_audit),
        audit_archive=gcs_archive(bucket) if bucket else None,
        audit_volume_bytes=int(os.environ.get("SENTINEL_AUDIT_VOLUME_BYTES", 256 << 20)),
        proxy_host=bind_host,
        proxy_port=int(os.environ.get("SENTINEL_PROXY_PORT", str(DEFAULT_PROXY_PORT))),
        control_host=bind_host,
        control_port=int(os.environ.get("SENTINEL_CONTROL_PORT", str(DEFAULT_CONTROL_PORT))),
        model_gateway_host=bind_host,
        model_gateway_port=int(
            os.environ.get("SENTINEL_MODEL_GATEWAY_PORT", str(DEFAULT_MODEL_GATEWAY_PORT))
        ),
        default_mode=str(os.environ.get("SENTINEL_DEFAULT_MODE", "deny")),
        system_allow_hosts=allow_hosts,
        base_lease_rules=build_base_lease_rules_from_env(),
    )
    stop_event = threading.Event()
    signal.signal(signal.SIGTERM, lambda _s, _f: stop_event.set())
    signal.signal(signal.SIGINT, lambda _s, _f: stop_event.set())
    runtime.start_background()
    sys.stdout.write(
        json.dumps(
            {
                "event": "sentinel_proxy_started",
                "proxy_port": runtime.proxy_port,
                "control_port": runtime.control_port,
                "model_gateway_port": runtime.model_gateway_port,
            }
        )
        + "\n"
    )
    sys.stdout.flush()
    stop_event.wait()
    runtime.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
