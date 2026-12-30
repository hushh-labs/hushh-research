# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Kubernetes SandboxClaim allocator and Sentinel control-plane HTTP client (#9744).

Uses pooled ``httpx.AsyncClient`` + ``asyncio.sleep`` for non-blocking Kubernetes API
operations (eliminating Python's default threadpool wall under 100+ concurrent wakes) and
supports dynamic Kubernetes EndpointSlice/Endpoints discovery for HPA-scaled Sentinel
control-plane broadcast and fail-closed lease retirement.
"""

from __future__ import annotations

import asyncio
import datetime
import ipaddress
import json
import os
import secrets
import ssl
import threading
import time
import urllib.parse
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Any, Protocol

import httpx

from hushh_mcp.operons.agent_sandbox.k8s_manifests import render_sandbox_claim
from hushh_mcp.services.agent_sandbox.lease_store import (
    deterministic_sandbox_claim_name,
    deterministic_sandbox_claim_prefix,
)

DEFAULT_K8S_SA_DIR = Path("/var/run/secrets/kubernetes.io/serviceaccount")
DEFAULT_SENTINEL_NAMESPACE = "hussh-sandbox-system"
DEFAULT_SENTINEL_SERVICE_NAME = "sentinel-egress-proxy"
DEFAULT_SENTINEL_CONTROL_PORT = 8081


@dataclass(frozen=True)
class ClaimedSandboxEndpoint:
    claim_name: str
    namespace: str
    sandbox_name: str
    pod_ip: str
    port: int = 8080
    ready: bool = True
    claim_uid: str | None = None


class ClaimDeletion(Enum):
    """Only a provider that owns the entire workload can attest termination."""

    ACCEPTED = "accepted"
    UNKNOWN = "unknown"
    TERMINATED = "terminated"


class SandboxClaimAlreadyExistsError(RuntimeError):
    """Raised when Kubernetes rejects a duplicate deterministic SandboxClaim (HTTP 409)."""

    def __init__(
        self, detail: str = "SandboxClaim already exists", *, claim_name: str = ""
    ) -> None:
        self.claim_name = claim_name
        self.status_code = 409
        super().__init__(detail)


class SandboxClaimPort(Protocol):
    """Port abstracting Kubernetes `SandboxClaim` allocation and deletion."""

    def create_and_wait_claim(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_shutdown_seconds: int = 600,
        timeout_s: float = 30.0,
    ) -> ClaimedSandboxEndpoint: ...

    def delete_claim(self, claim_name: str) -> None: ...


class InMemorySandboxClaimClient:
    """Deterministic in-memory SandboxClaim allocator for contract and offline tests."""

    def __init__(
        self,
        *,
        forced_sandbox_sequence: list[str] | None = None,
        sentinel_control_urls: Sequence[str] | None = None,
    ) -> None:
        self._sequence = list(forced_sandbox_sequence or [])
        self.active_claims: dict[str, ClaimedSandboxEndpoint] = {}
        self.deleted_claims: list[str] = []
        self.extended_claims: list[tuple[str, int]] = []
        self.terminated_sandboxes: dict[str, str] = {}
        self._sentinel_urls = [
            str(u).strip().rstrip("/") for u in (sentinel_control_urls or ()) if str(u).strip()
        ]
        self._lock = threading.Lock()

    def inspect_pod_termination(self, sandbox_name: str) -> str | None:
        return self.terminated_sandboxes.get(str(sandbox_name or "").strip())

    async def ainspect_pod_termination(self, sandbox_name: str) -> str | None:
        return self.inspect_pod_termination(sandbox_name)

    def create_and_wait_claim(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_shutdown_seconds: int = 600,
        timeout_s: float = 30.0,
    ) -> ClaimedSandboxEndpoint:
        render_sandbox_claim(
            claim_name=claim_name,
            billing_space_id=billing_space_id,
            warm_pool_name=warm_pool_name,
            idle_shutdown_seconds=idle_shutdown_seconds,
        )
        with self._lock:
            if claim_name in self.active_claims:
                raise SandboxClaimAlreadyExistsError(
                    f"SandboxClaim {claim_name} already exists (409)",
                    claim_name=claim_name,
                )
            sandbox_name = (
                self._sequence.pop(0)
                if self._sequence
                else f"hussh-one-warm-pool-{secrets.token_hex(4)}"
            )
            endpoint = ClaimedSandboxEndpoint(
                claim_name=claim_name,
                namespace="hussh-agents",
                sandbox_name=sandbox_name,
                pod_ip=f"10.31.0.{(len(self.active_claims) % 200) + 10}",
                ready=True,
                claim_uid=f"uid-{secrets.token_hex(6)}",
            )
            self.active_claims[claim_name] = endpoint
            return endpoint

    async def acreate_and_wait_claim(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_shutdown_seconds: int = 600,
        timeout_s: float = 30.0,
    ) -> ClaimedSandboxEndpoint:
        return self.create_and_wait_claim(
            claim_name=claim_name,
            billing_space_id=billing_space_id,
            warm_pool_name=warm_pool_name,
            idle_shutdown_seconds=idle_shutdown_seconds,
            timeout_s=timeout_s,
        )

    def delete_allocated_claim(self, endpoint: ClaimedSandboxEndpoint) -> ClaimDeletion:
        # This exact in-memory object is the entire simulated workload.
        with self._lock:
            if self.active_claims.get(endpoint.claim_name) is not endpoint:
                return ClaimDeletion.UNKNOWN
            self.active_claims.pop(endpoint.claim_name, None)
            self.deleted_claims.append(endpoint.claim_name)
            return ClaimDeletion.TERMINATED

    async def adelete_allocated_claim(self, endpoint: ClaimedSandboxEndpoint) -> ClaimDeletion:
        return self.delete_allocated_claim(endpoint)

    def delete_claim(self, claim_name: str) -> None:
        with self._lock:
            self.active_claims.pop(claim_name, None)
            self.deleted_claims.append(claim_name)

    async def adelete_claim(self, claim_name: str) -> None:
        self.delete_claim(claim_name)

    def extend_claim_shutdown(
        self,
        claim_name: str,
        *,
        idle_shutdown_seconds: int = 600,
    ) -> bool:
        with self._lock:
            if claim_name not in self.active_claims:
                return False
            self.extended_claims.append((claim_name, int(idle_shutdown_seconds)))
            return True

    async def aextend_claim_shutdown(
        self,
        claim_name: str,
        *,
        idle_shutdown_seconds: int = 600,
    ) -> bool:
        return self.extend_claim_shutdown(claim_name, idle_shutdown_seconds=idle_shutdown_seconds)

    def list_sentinel_control_urls(
        self,
        *,
        namespace: str = DEFAULT_SENTINEL_NAMESPACE,
        service_name: str = DEFAULT_SENTINEL_SERVICE_NAME,
        control_port: int = DEFAULT_SENTINEL_CONTROL_PORT,
        scheme: str = "http",
    ) -> list[str]:
        return list(self._sentinel_urls)

    async def alist_sentinel_control_urls(
        self,
        *,
        namespace: str = DEFAULT_SENTINEL_NAMESPACE,
        service_name: str = DEFAULT_SENTINEL_SERVICE_NAME,
        control_port: int = DEFAULT_SENTINEL_CONTROL_PORT,
        scheme: str = "http",
    ) -> list[str]:
        return list(self._sentinel_urls)

    async def aclose(self) -> None:
        return None


class SandboxClaimCleanupPending(RuntimeError):
    """The API accepted this claim but rollback failed. Retry by the exact name."""


def _format_endpoint_url(scheme: str, address: str, port: int) -> str | None:
    clean_addr = str(address or "").strip()
    if not clean_addr:
        return None
    try:
        parsed_ip = ipaddress.ip_address(clean_addr)
        host = f"[{parsed_ip}]" if parsed_ip.version == 6 else str(parsed_ip)
    except ValueError:
        host = clean_addr
    return f"{scheme}://{host}:{int(port)}"


def _extract_urls_from_endpointslices(
    doc: dict[str, Any],
    *,
    control_port: int,
    scheme: str,
) -> list[str]:
    urls: list[str] = []
    seen: set[str] = set()
    items = doc.get("items") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        return urls
    for slice_doc in items:
        if not isinstance(slice_doc, dict):
            continue
        resolved_port = int(control_port)
        for port_entry in slice_doc.get("ports") or ():
            if not isinstance(port_entry, dict):
                continue
            p_num = port_entry.get("port")
            p_name = str(port_entry.get("name") or "").strip().lower()
            if p_name == "control" and isinstance(p_num, int) and 1 <= p_num <= 65535:
                resolved_port = p_num
                break
            if isinstance(p_num, int) and p_num == int(control_port):
                resolved_port = p_num
        for ep in slice_doc.get("endpoints") or ():
            if not isinstance(ep, dict):
                continue
            conds = ep.get("conditions")
            if isinstance(conds, dict):
                # Include every ready or still-serving (e.g. terminating) Sentinel replica so
                # retirement never misses a pod that can still verify a stateless grant.
                ready = conds.get("ready")
                serving = conds.get("serving")
                terminating = conds.get("terminating")
                if ready is False and serving is not True and terminating is not True:
                    continue
            for addr in ep.get("addresses") or ():
                url = _format_endpoint_url(scheme, str(addr), resolved_port)
                if url and url not in seen:
                    seen.add(url)
                    urls.append(url)
    return sorted(urls)


def _extract_urls_from_endpoints(
    doc: dict[str, Any],
    *,
    control_port: int,
    scheme: str,
) -> list[str]:
    urls: list[str] = []
    seen: set[str] = set()
    if not isinstance(doc, dict):
        return urls
    for subset in doc.get("subsets") or ():
        if not isinstance(subset, dict):
            continue
        resolved_port = int(control_port)
        for port_entry in subset.get("ports") or ():
            if not isinstance(port_entry, dict):
                continue
            p_num = port_entry.get("port")
            p_name = str(port_entry.get("name") or "").strip().lower()
            if p_name == "control" and isinstance(p_num, int) and 1 <= p_num <= 65535:
                resolved_port = p_num
                break
            if isinstance(p_num, int) and p_num == int(control_port):
                resolved_port = p_num
        for addr_entry in subset.get("addresses") or ():
            if not isinstance(addr_entry, dict):
                continue
            url = _format_endpoint_url(scheme, str(addr_entry.get("ip") or ""), resolved_port)
            if url and url not in seen:
                seen.add(url)
                urls.append(url)
    return sorted(urls)


class LiveK8sSandboxClaimClient:
    """Direct Kubernetes `extensions.agents.x-k8s.io/v1beta1` SandboxClaim client.

    Backed by pooled ``httpx.AsyncClient`` (async) and ``httpx.Client`` (legacy sync) with
    ``asyncio.sleep`` polling so 100+ simultaneous cold wakes never starve Python's threadpool.
    """

    def __init__(
        self,
        *,
        api_server: str,
        bearer_token: str | None = None,
        token_provider: Callable[[], str] | None = None,
        ca_cert_path: Path | None = None,
        ca_cert_pem: str | None = None,
        namespace: str = "hussh-agents",
        poll_interval_s: float = 0.15,
        on_demand_scale_pool: bool = True,
        request_timeout_s: float = 15.0,
        max_connections: int = 128,
        max_keepalive_connections: int = 64,
        async_transport: httpx.AsyncBaseTransport | None = None,
        sync_transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.api_server = api_server.rstrip("/")
        self._static_auth = str(bearer_token or "").strip()
        self._token_provider = token_provider
        self.namespace = namespace
        self.poll_interval_s = max(0.05, float(poll_interval_s))
        self.on_demand_scale_pool = bool(on_demand_scale_pool)
        self.request_timeout_s = max(1.0, float(request_timeout_s))
        self._max_connections = max(8, int(max_connections))
        self._max_keepalive_connections = max(
            4, min(self._max_connections, int(max_keepalive_connections))
        )
        self._async_transport = async_transport
        self._sync_transport = sync_transport
        self._ssl_ctx = ssl.create_default_context(
            cafile=str(ca_cert_path) if ca_cert_path is not None else None,
            cadata=ca_cert_pem,
        )
        self._sync_http_client: httpx.Client | None = None
        self._sync_lock = threading.Lock()
        self._async_http_client: httpx.AsyncClient | None = None
        self._async_http_loop: asyncio.AbstractEventLoop | None = None
        self._token_refresh_lock: asyncio.Lock | None = None
        self._token_refresh_loop: asyncio.AbstractEventLoop | None = None

    @classmethod
    def from_incluster(
        cls,
        *,
        namespace: str = "hussh-agents",
        sa_dir: Path = DEFAULT_K8S_SA_DIR,
        on_demand_scale_pool: bool = True,
    ) -> LiveK8sSandboxClaimClient:
        jwt_file = sa_dir.joinpath("token")
        ca_path = sa_dir.joinpath("ca.crt")
        return cls(
            api_server="https://kubernetes.default.svc",
            token_provider=lambda: jwt_file.read_text(encoding="utf-8").strip(),
            ca_cert_path=ca_path,
            namespace=namespace,
            on_demand_scale_pool=on_demand_scale_pool,
        )

    @classmethod
    def from_gcp_credentials(
        cls,
        *,
        api_server: str,
        ca_cert_pem: str | None = None,
        ca_cert_path: Path | None = None,
        namespace: str = "hussh-agents",
        on_demand_scale_pool: bool = True,
    ) -> LiveK8sSandboxClaimClient:
        """Connect from Cloud Run to GKE master via auto-refreshing GCP ADC access tokens."""
        import google.auth  # noqa: PLC0415
        import google.auth.transport.requests  # noqa: PLC0415

        creds, _ = google.auth.default(
            scopes=[
                "https://www.googleapis.com/auth/cloud-platform",
                "https://www.googleapis.com/auth/userinfo.email",
            ]
        )
        req = google.auth.transport.requests.Request()
        refresh_guard = threading.Lock()

        def _refresh_bearer() -> str:
            if getattr(creds, "valid", False) and getattr(creds, "token", None):
                return str(getattr(creds, "token", "") or "").strip()
            with refresh_guard:
                if not getattr(creds, "valid", False) or not getattr(creds, "token", None):
                    creds.refresh(req)
                return str(getattr(creds, "token", "") or "").strip()

        return cls(
            api_server=api_server,
            token_provider=_refresh_bearer,
            ca_cert_path=ca_cert_path,
            ca_cert_pem=ca_cert_pem.strip() + "\n" if ca_cert_pem else None,
            namespace=namespace,
            on_demand_scale_pool=on_demand_scale_pool,
        )

    def _validate_target_url(self, path: str) -> str:
        full_url = f"{self.api_server}{path}"
        parsed = urllib.parse.urlsplit(full_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError(f"Unsupported Kubernetes API server URL: {self.api_server}")
        return full_url

    def _current_bearer(self) -> str:
        if self._token_provider is not None:
            return str(self._token_provider() or "").strip()
        return self._static_auth

    async def _acurrent_bearer(self) -> str:
        if self._token_provider is None:
            return self._static_auth
        # Fast-path without thread hop when credentials are already cached or trivial;
        # serialize rare hourly token refreshes under an event-loop lock.
        loop = asyncio.get_running_loop()
        if self._token_refresh_lock is None or self._token_refresh_loop is not loop:
            self._token_refresh_lock = asyncio.Lock()
            self._token_refresh_loop = loop
        async with self._token_refresh_lock:
            return str(await asyncio.to_thread(self._token_provider) or "").strip()

    def _get_sync_http_client(self) -> httpx.Client:
        with self._sync_lock:
            if self._sync_http_client is None or self._sync_http_client.is_closed:
                kwargs: dict[str, Any] = {
                    "trust_env": False,
                    "timeout": httpx.Timeout(
                        connect=min(5.0, self.request_timeout_s),
                        read=self.request_timeout_s,
                        write=min(10.0, self.request_timeout_s),
                        pool=5.0,
                    ),
                    "limits": httpx.Limits(
                        max_connections=self._max_connections,
                        max_keepalive_connections=self._max_keepalive_connections,
                        keepalive_expiry=30.0,
                    ),
                }
                if self._sync_transport is not None:
                    kwargs["transport"] = self._sync_transport
                else:
                    kwargs["verify"] = self._ssl_ctx
                self._sync_http_client = httpx.Client(**kwargs)
            return self._sync_http_client

    def _get_async_http_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if (
            self._async_http_client is None
            or self._async_http_client.is_closed
            or self._async_http_loop is not loop
        ):
            kwargs: dict[str, Any] = {
                "trust_env": False,
                "timeout": httpx.Timeout(
                    connect=min(5.0, self.request_timeout_s),
                    read=self.request_timeout_s,
                    write=min(10.0, self.request_timeout_s),
                    pool=5.0,
                ),
                "limits": httpx.Limits(
                    max_connections=self._max_connections,
                    max_keepalive_connections=self._max_keepalive_connections,
                    keepalive_expiry=30.0,
                ),
            }
            if self._async_transport is not None:
                kwargs["transport"] = self._async_transport
            else:
                kwargs["verify"] = self._ssl_ctx
            self._async_http_client = httpx.AsyncClient(**kwargs)
            self._async_http_loop = loop
        return self._async_http_client

    def close(self) -> None:
        with self._sync_lock:
            if self._sync_http_client is not None and not self._sync_http_client.is_closed:
                self._sync_http_client.close()
            self._sync_http_client = None

    async def aclose(self) -> None:
        self.close()
        if self._async_http_client is not None and not self._async_http_client.is_closed:
            await self._async_http_client.aclose()
        self._async_http_client = None
        self._async_http_loop = None

    @staticmethod
    def _decode_json_body(raw_text: str) -> dict[str, Any]:
        if not raw_text:
            return {}
        try:
            parsed = json.loads(raw_text)
        except ValueError:
            return {"message": raw_text}
        return parsed if isinstance(parsed, dict) else {"value": parsed}

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        content_type: str = "application/json",
    ) -> tuple[int, dict[str, Any]]:
        url = self._validate_target_url(path)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Authorization": f"Bearer {self._current_bearer()}",
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = content_type
        resp = self._get_sync_http_client().request(method, url, content=data, headers=headers)
        return int(resp.status_code), self._decode_json_body(resp.text)

    async def _async_request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        content_type: str = "application/json",
    ) -> tuple[int, dict[str, Any]]:
        # Preserve compatibility with unit tests that monkeypatch `client._request_json`
        # directly on an instance while executing natively on the event loop in production.
        if "_request_json" in self.__dict__:
            if content_type != "application/json":
                return self._request_json(method, path, payload, content_type=content_type)
            if payload is not None:
                return self._request_json(method, path, payload)
            return self._request_json(method, path)

        url = self._validate_target_url(path)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        bearer = await self._acurrent_bearer()
        headers = {
            "Authorization": f"Bearer {bearer}",
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = content_type
        resp = await self._get_async_http_client().request(
            method, url, content=data, headers=headers
        )
        return int(resp.status_code), self._decode_json_body(resp.text)

    @staticmethod
    def _is_ready(claim_doc: dict[str, Any]) -> bool:
        for cond in (claim_doc.get("status") or {}).get("conditions") or []:
            if cond.get("type") == "Ready" and cond.get("status") == "True":
                return True
        return False

    def _extract_pod_ip(self, sandbox_name: str, claim_doc: dict[str, Any]) -> str:
        ips = ((claim_doc.get("status") or {}).get("sandbox") or {}).get("podIPs") or []
        if ips and str(ips[0]).strip():
            return str(ips[0]).strip()
        status, pod_doc = self._request_json(
            "GET", f"/api/v1/namespaces/{self.namespace}/pods/{sandbox_name}"
        )
        if status == 200:
            pod_ip = str((pod_doc.get("status") or {}).get("podIP") or "").strip()
            if pod_ip:
                return pod_ip
        return ""

    async def _aextract_pod_ip(self, sandbox_name: str, claim_doc: dict[str, Any]) -> str:
        ips = ((claim_doc.get("status") or {}).get("sandbox") or {}).get("podIPs") or []
        if ips and str(ips[0]).strip():
            return str(ips[0]).strip()
        status, pod_doc = await self._async_request_json(
            "GET", f"/api/v1/namespaces/{self.namespace}/pods/{sandbox_name}"
        )
        if status == 200:
            pod_ip = str((pod_doc.get("status") or {}).get("podIP") or "").strip()
            if pod_ip:
                return pod_ip
        return ""

    def _set_warm_pool_replicas(self, warm_pool_name: str, replicas: int) -> None:
        pool_path = (
            f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}"
            f"/sandboxwarmpools/{warm_pool_name}"
        )
        self._request_json(
            "PATCH",
            pool_path,
            {"spec": {"replicas": replicas}},
            content_type="application/merge-patch+json",
        )

    async def _aset_warm_pool_replicas(self, warm_pool_name: str, replicas: int) -> None:
        pool_path = (
            f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}"
            f"/sandboxwarmpools/{warm_pool_name}"
        )
        await self._async_request_json(
            "PATCH",
            pool_path,
            {"spec": {"replicas": replicas}},
            content_type="application/merge-patch+json",
        )

    def create_and_wait_claim(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_shutdown_seconds: int = 600,
        timeout_s: float = 180.0,
    ) -> ClaimedSandboxEndpoint:
        manifest = render_sandbox_claim(
            claim_name=claim_name,
            namespace=self.namespace,
            warm_pool_name=warm_pool_name,
            billing_space_id=billing_space_id,
            idle_shutdown_seconds=idle_shutdown_seconds,
        )
        scaled_from_zero = False
        if self.on_demand_scale_pool:
            pool_path = (
                f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}"
                f"/sandboxwarmpools/{warm_pool_name}"
            )
            p_status, p_doc = self._request_json("GET", pool_path)
            if p_status == 200 and int((p_doc.get("spec") or {}).get("replicas") or 0) == 0:
                self._set_warm_pool_replicas(warm_pool_name, 1)
                scaled_from_zero = True

        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        acknowledged = False
        try:
            try:
                status, created = self._request_json("POST", base, manifest)
                if status == 409:
                    raise SandboxClaimAlreadyExistsError(
                        f"SandboxClaim {claim_name} already exists (409): {created}",
                        claim_name=claim_name,
                    )
                if status not in {200, 201, 202}:
                    raise RuntimeError(f"SandboxClaim create failed ({status}): {created}")

                acknowledged = True
                deadline = time.monotonic() + max(2.0, float(timeout_s))
                claim_uid = (created.get("metadata") or {}).get("uid")
                latest = created
                while time.monotonic() < deadline:
                    sandbox_name = str(
                        ((latest.get("status") or {}).get("sandbox") or {}).get("name") or ""
                    ).strip()
                    if sandbox_name and scaled_from_zero:
                        self._set_warm_pool_replicas(warm_pool_name, 0)
                        scaled_from_zero = False
                    if sandbox_name and self._is_ready(latest):
                        pod_ip = self._extract_pod_ip(sandbox_name, latest)
                        if pod_ip:
                            return ClaimedSandboxEndpoint(
                                claim_name=claim_name,
                                namespace=self.namespace,
                                sandbox_name=sandbox_name,
                                pod_ip=pod_ip,
                                ready=True,
                                claim_uid=claim_uid,
                            )
                    time.sleep(self.poll_interval_s)
                    get_status, latest = self._request_json("GET", f"{base}/{claim_name}")
                    if get_status != 200:
                        latest = {}
                raise TimeoutError(
                    f"SandboxClaim {claim_name} did not become Ready within {timeout_s}s"
                )
            finally:
                if scaled_from_zero:
                    self._set_warm_pool_replicas(warm_pool_name, 0)
        except Exception:
            # A conflict is not our claim. Only an accepted POST transfers ownership.
            if acknowledged:
                try:
                    self.delete_claim(claim_name)
                except Exception as cleanup_error:
                    raise SandboxClaimCleanupPending(
                        "Sandbox claim rollback pending"
                    ) from cleanup_error
            raise

    async def acreate_and_wait_claim(
        self,
        *,
        claim_name: str,
        billing_space_id: str,
        warm_pool_name: str = "hussh-one-warm-pool",
        idle_shutdown_seconds: int = 600,
        timeout_s: float = 180.0,
    ) -> ClaimedSandboxEndpoint:
        """Non-blocking async claim allocation backed by pooled ``httpx.AsyncClient``."""
        manifest = render_sandbox_claim(
            claim_name=claim_name,
            namespace=self.namespace,
            warm_pool_name=warm_pool_name,
            billing_space_id=billing_space_id,
            idle_shutdown_seconds=idle_shutdown_seconds,
        )
        scaled_from_zero = False
        if self.on_demand_scale_pool:
            pool_path = (
                f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}"
                f"/sandboxwarmpools/{warm_pool_name}"
            )
            p_status, p_doc = await self._async_request_json("GET", pool_path)
            if p_status == 200 and int((p_doc.get("spec") or {}).get("replicas") or 0) == 0:
                await self._aset_warm_pool_replicas(warm_pool_name, 1)
                scaled_from_zero = True

        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        acknowledged = False
        try:
            try:
                status, created = await self._async_request_json("POST", base, manifest)
                if status == 409:
                    raise SandboxClaimAlreadyExistsError(
                        f"SandboxClaim {claim_name} already exists (409): {created}",
                        claim_name=claim_name,
                    )
                if status not in {200, 201, 202}:
                    raise RuntimeError(f"SandboxClaim create failed ({status}): {created}")

                acknowledged = True
                deadline = time.monotonic() + max(2.0, float(timeout_s))
                claim_uid = (created.get("metadata") or {}).get("uid")
                latest = created
                while time.monotonic() < deadline:
                    sandbox_name = str(
                        ((latest.get("status") or {}).get("sandbox") or {}).get("name") or ""
                    ).strip()
                    if sandbox_name and scaled_from_zero:
                        await self._aset_warm_pool_replicas(warm_pool_name, 0)
                        scaled_from_zero = False
                    if sandbox_name and self._is_ready(latest):
                        pod_ip = await self._aextract_pod_ip(sandbox_name, latest)
                        if pod_ip:
                            return ClaimedSandboxEndpoint(
                                claim_name=claim_name,
                                namespace=self.namespace,
                                sandbox_name=sandbox_name,
                                pod_ip=pod_ip,
                                ready=True,
                                claim_uid=claim_uid,
                            )
                    await asyncio.sleep(self.poll_interval_s)
                    get_status, latest = await self._async_request_json(
                        "GET", f"{base}/{claim_name}"
                    )
                    if get_status != 200:
                        latest = {}
                raise TimeoutError(
                    f"SandboxClaim {claim_name} did not become Ready within {timeout_s}s"
                )
            finally:
                if scaled_from_zero:
                    await asyncio.shield(self._aset_warm_pool_replicas(warm_pool_name, 0))
        except BaseException:
            # A 409 conflict is not our claim. Only an accepted POST transfers ownership.
            if acknowledged:
                try:
                    await asyncio.shield(self.adelete_claim(claim_name))
                except Exception as cleanup_error:
                    raise SandboxClaimCleanupPending(
                        "Sandbox claim rollback pending"
                    ) from cleanup_error
            raise

    def delete_claim(self, claim_name: str) -> None:
        self._delete_claim(claim_name)

    async def adelete_claim(self, claim_name: str) -> None:
        await self._adelete_claim(claim_name)

    def delete_allocated_claim(self, endpoint: ClaimedSandboxEndpoint) -> ClaimDeletion:
        if not endpoint.claim_uid or endpoint.namespace != self.namespace:
            # A name alone cannot distinguish a replacement on an uncertain retry.
            return ClaimDeletion.UNKNOWN
        return self._delete_claim(endpoint.claim_name, endpoint.claim_uid)

    async def adelete_allocated_claim(self, endpoint: ClaimedSandboxEndpoint) -> ClaimDeletion:
        if not endpoint.claim_uid or endpoint.namespace != self.namespace:
            return ClaimDeletion.UNKNOWN
        return await self._adelete_claim(endpoint.claim_name, endpoint.claim_uid)

    def _delete_claim(self, claim_name: str, uid: str | None = None) -> ClaimDeletion:
        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        options: dict[str, Any] = {"propagationPolicy": "Foreground"}
        if uid:
            options["preconditions"] = {"uid": uid}
        status, body = self._request_json("DELETE", f"{base}/{claim_name}", options)
        if status not in {200, 202, 404}:
            raise RuntimeError(f"SandboxClaim delete failed ({status}): {body}")
        # Even a missing claim says nothing about its former pod or guest.
        return ClaimDeletion.UNKNOWN if status == 404 else ClaimDeletion.ACCEPTED

    async def _adelete_claim(self, claim_name: str, uid: str | None = None) -> ClaimDeletion:
        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        options: dict[str, Any] = {"propagationPolicy": "Foreground"}
        if uid:
            options["preconditions"] = {"uid": uid}
        status, body = await self._async_request_json("DELETE", f"{base}/{claim_name}", options)
        if status not in {200, 202, 404}:
            raise RuntimeError(f"SandboxClaim delete failed ({status}): {body}")
        return ClaimDeletion.UNKNOWN if status == 404 else ClaimDeletion.ACCEPTED

    @staticmethod
    def _classify_pod_termination(status: int, pod_doc: dict[str, Any]) -> str | None:
        if status == 404:
            return "PodDeleted"
        if status != 200 or not isinstance(pod_doc, dict):
            return None
        pod_status = pod_doc.get("status")
        if not isinstance(pod_status, dict):
            return None
        phase = str(pod_status.get("phase") or "").strip()
        if phase in {"Failed", "Succeeded"}:
            return f"PodPhase:{phase}"
        fatal_waiting = {
            "CrashLoopBackOff",
            "ErrImagePull",
            "ImagePullBackOff",
            "CreateContainerConfigError",
            "InvalidImageName",
        }
        for cs in pod_status.get("containerStatuses") or ():
            if not isinstance(cs, dict):
                continue
            state = cs.get("state")
            if not isinstance(state, dict):
                continue
            term = state.get("terminated")
            if isinstance(term, dict):
                reason = str(term.get("reason") or "Exited").strip()[:48]
                exit_code = term.get("exitCode")
                return f"ContainerTerminated:{reason}:{exit_code}"
            waiting = state.get("waiting")
            if isinstance(waiting, dict):
                w_reason = str(waiting.get("reason") or "").strip()
                if w_reason in fatal_waiting:
                    return f"ContainerWaiting:{w_reason}"
        return None

    def inspect_pod_termination(self, sandbox_name: str) -> str | None:
        """Return a value-free termination reason if the claimed pod exited or crashed."""
        clean_name = str(sandbox_name or "").strip()
        if not clean_name:
            return None
        try:
            status, pod_doc = self._request_json(
                "GET", f"/api/v1/namespaces/{self.namespace}/pods/{clean_name}"
            )
        except Exception:  # noqa: BLE001 - transient K8s API hiccup is not pod termination
            return None
        return self._classify_pod_termination(status, pod_doc)

    async def ainspect_pod_termination(self, sandbox_name: str) -> str | None:
        clean_name = str(sandbox_name or "").strip()
        if not clean_name:
            return None
        try:
            status, pod_doc = await self._async_request_json(
                "GET", f"/api/v1/namespaces/{self.namespace}/pods/{clean_name}"
            )
        except Exception:  # noqa: BLE001 - transient K8s API hiccup is not pod termination
            return None
        return self._classify_pod_termination(status, pod_doc)

    def extend_claim_shutdown(
        self,
        claim_name: str,
        *,
        idle_shutdown_seconds: int = 600,
    ) -> bool:
        """Slide `spec.lifecycle.shutdownTime` forward so active leases outlive initial TTL."""
        clamped = max(60, min(3600, int(idle_shutdown_seconds)))
        shutdown_iso = datetime.datetime.fromtimestamp(
            int(time.time()) + clamped,
            tz=datetime.timezone.utc,
        ).strftime("%Y-%m-%dT%H:%M:%SZ")
        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        try:
            status, _body = self._request_json(
                "PATCH",
                f"{base}/{claim_name}",
                {"spec": {"lifecycle": {"shutdownTime": shutdown_iso}}},
                content_type="application/merge-patch+json",
            )
            return status in {200, 201, 202}
        except Exception:  # noqa: BLE001 - caller rotates cleanly if claim PATCH is unsupported
            return False

    async def aextend_claim_shutdown(
        self,
        claim_name: str,
        *,
        idle_shutdown_seconds: int = 600,
    ) -> bool:
        clamped = max(60, min(3600, int(idle_shutdown_seconds)))
        shutdown_iso = datetime.datetime.fromtimestamp(
            int(time.time()) + clamped,
            tz=datetime.timezone.utc,
        ).strftime("%Y-%m-%dT%H:%M:%SZ")
        base = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{self.namespace}/sandboxclaims"
        try:
            status, _body = await self._async_request_json(
                "PATCH",
                f"{base}/{claim_name}",
                {"spec": {"lifecycle": {"shutdownTime": shutdown_iso}}},
                content_type="application/merge-patch+json",
            )
            return status in {200, 201, 202}
        except Exception:  # noqa: BLE001 - caller rotates cleanly if claim PATCH is unsupported
            return False

    def list_sentinel_control_urls(
        self,
        *,
        namespace: str = DEFAULT_SENTINEL_NAMESPACE,
        service_name: str = DEFAULT_SENTINEL_SERVICE_NAME,
        control_port: int = DEFAULT_SENTINEL_CONTROL_PORT,
        scheme: str = "http",
    ) -> list[str]:
        """Discover all active Sentinel pod control URLs via Kubernetes EndpointSlice/Endpoints."""
        selector = urllib.parse.quote(f"kubernetes.io/service-name={service_name}", safe="")
        slice_path = (
            f"/apis/discovery.k8s.io/v1/namespaces/{namespace}/endpointslices"
            f"?labelSelector={selector}"
        )
        status, body = self._request_json("GET", slice_path)
        if status == 200:
            return _extract_urls_from_endpointslices(body, control_port=control_port, scheme=scheme)
        if status != 404:
            raise RuntimeError(f"Sentinel EndpointSlice discovery failed ({status}): {body}")
        ep_path = f"/api/v1/namespaces/{namespace}/endpoints/{service_name}"
        ep_status, ep_body = self._request_json("GET", ep_path)
        if ep_status != 200:
            raise RuntimeError(f"Sentinel Endpoints discovery failed ({ep_status}): {ep_body}")
        return _extract_urls_from_endpoints(ep_body, control_port=control_port, scheme=scheme)

    async def alist_sentinel_control_urls(
        self,
        *,
        namespace: str = DEFAULT_SENTINEL_NAMESPACE,
        service_name: str = DEFAULT_SENTINEL_SERVICE_NAME,
        control_port: int = DEFAULT_SENTINEL_CONTROL_PORT,
        scheme: str = "http",
    ) -> list[str]:
        """Async discovery of all active Sentinel pod control URLs via EndpointSlice/Endpoints."""
        selector = urllib.parse.quote(f"kubernetes.io/service-name={service_name}", safe="")
        slice_path = (
            f"/apis/discovery.k8s.io/v1/namespaces/{namespace}/endpointslices"
            f"?labelSelector={selector}"
        )
        status, body = await self._async_request_json("GET", slice_path)
        if status == 200:
            return _extract_urls_from_endpointslices(body, control_port=control_port, scheme=scheme)
        if status != 404:
            raise RuntimeError(f"Sentinel EndpointSlice discovery failed ({status}): {body}")
        ep_path = f"/api/v1/namespaces/{namespace}/endpoints/{service_name}"
        ep_status, ep_body = await self._async_request_json("GET", ep_path)
        if ep_status != 200:
            raise RuntimeError(f"Sentinel Endpoints discovery failed ({ep_status}): {ep_body}")
        return _extract_urls_from_endpoints(ep_body, control_port=control_port, scheme=scheme)


#: Answers from Sentinel name the replica that gave them (see sentinel_proxy_server).
SENTINEL_REPLICA_HEADER = "X-Sentinel-Replica"


class SentinelControlClient:
    """Typed Hub/Edge client talking to Sentinel proxy control endpoints (:8081).

    Supports two propagation modes:
    1. **Dynamic per-pod membership broadcast (recommended for HPA 3->12 replicas):**
       When ``endpoint_provider``, ``async_endpoint_provider``, or ``replica_endpoints``
       is configured, lease policy writes and lease retirements fan out directly to EVERY
       active Sentinel pod IP discovered from Kubernetes EndpointSlices/Endpoints. Retirement
       fails closed if discovery fails, returns empty, or ANY active Sentinel replica fails to
       confirm deletion with a valid matching receipt.
    2. **Legacy load-balanced spread (single ILB URL without endpoint discovery):**
       Repeats calls on fresh connections (``Connection: close``) until ``expected_replicas``
       distinct replicas have confirmed.
    """

    #: How many replicas must have answered, and how many tries it may take to reach them all.
    DEFAULT_EXPECTED_REPLICAS = 2
    MAX_LEGACY_SPREAD_REPLICAS = 2
    DEFAULT_SPREAD_ATTEMPTS = 8

    def __init__(
        self,
        *,
        base_url: str,
        control_token: str,
        expected_replicas: int | None = None,
        spread_attempts: int | None = None,
        endpoint_provider: Callable[[], Sequence[str]] | None = None,
        async_endpoint_provider: Callable[[], Awaitable[Sequence[str]]] | None = None,
        replica_endpoints: Sequence[str] | None = None,
        timeout_s: float = 10.0,
        async_transport: httpx.AsyncBaseTransport | None = None,
        sync_transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._token = str(control_token or "").strip()
        if expected_replicas is not None:
            configured = max(1, int(expected_replicas))
        else:
            raw_expected = (os.environ.get("HUSSH_SENTINEL_EXPECTED_REPLICAS") or "").strip()
            if raw_expected:
                try:
                    configured = int(raw_expected)
                except ValueError as exc:
                    raise ValueError(
                        "HUSSH_SENTINEL_EXPECTED_REPLICAS must be a positive integer, "
                        f"got {raw_expected!r}"
                    ) from exc
                if configured < 1:
                    raise ValueError(
                        f"HUSSH_SENTINEL_EXPECTED_REPLICAS must be >= 1, got {configured}"
                    )
            else:
                configured = self.DEFAULT_EXPECTED_REPLICAS
        self._expected_replicas = configured
        if spread_attempts is not None:
            self._spread_attempts = max(1, int(spread_attempts))
        else:
            self._spread_attempts = max(self.DEFAULT_SPREAD_ATTEMPTS, self._expected_replicas * 4)
        self._endpoint_provider = endpoint_provider
        self._async_endpoint_provider = async_endpoint_provider
        if replica_endpoints is not None:
            self._static_endpoints: tuple[str, ...] | None = tuple(
                dict.fromkeys(
                    str(u).strip().rstrip("/") for u in replica_endpoints if str(u).strip()
                )
            )
        else:
            raw_env_eps = (os.environ.get("HUSSH_SENTINEL_CONTROL_ENDPOINTS") or "").strip()
            if raw_env_eps:
                parsed_eps = tuple(
                    dict.fromkeys(
                        part.strip().rstrip("/") for part in raw_env_eps.split(",") if part.strip()
                    )
                )
                self._static_endpoints = parsed_eps if parsed_eps else None
            else:
                self._static_endpoints = None
        if self._expected_replicas > self.MAX_LEGACY_SPREAD_REPLICAS:
            if not self.uses_dynamic_discovery:
                if not self._static_endpoints:
                    raise RuntimeError(
                        f"Sentinel expected_replicas={self._expected_replicas} exceeds legacy "
                        f"load-balanced spread limit ({self.MAX_LEGACY_SPREAD_REPLICAS}); "
                        "enable HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1 (with EndpointSlice RBAC) "
                        "or configure explicit HUSSH_SENTINEL_CONTROL_ENDPOINTS."
                    )
                if len(self._static_endpoints) < self._expected_replicas:
                    raise RuntimeError(
                        f"Sentinel expected_replicas={self._expected_replicas} requires at least "
                        f"{self._expected_replicas} explicit HUSSH_SENTINEL_CONTROL_ENDPOINTS "
                        f"(got {len(self._static_endpoints)}) or HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1."
                    )
        self._timeout_s = max(1.0, float(timeout_s))
        self._async_transport = async_transport
        self._sync_transport = sync_transport
        self._sync_client: httpx.Client | None = None
        self._sync_lock = threading.Lock()
        self._async_client: httpx.AsyncClient | None = None
        self._async_loop: asyncio.AbstractEventLoop | None = None

    @property
    def expected_replicas(self) -> int:
        return self._expected_replicas

    @property
    def uses_dynamic_discovery(self) -> bool:
        return self._endpoint_provider is not None or self._async_endpoint_provider is not None

    @property
    def has_direct_endpoints(self) -> bool:
        return self.uses_dynamic_discovery or self._static_endpoints is not None

    def _get_sync_client(self) -> httpx.Client:
        with self._sync_lock:
            if self._sync_client is None or self._sync_client.is_closed:
                kwargs: dict[str, Any] = {
                    "trust_env": False,
                    "timeout": httpx.Timeout(
                        connect=min(5.0, self._timeout_s),
                        read=self._timeout_s,
                        write=self._timeout_s,
                        pool=5.0,
                    ),
                    "limits": httpx.Limits(max_connections=64, max_keepalive_connections=0),
                }
                if self._sync_transport is not None:
                    kwargs["transport"] = self._sync_transport
                self._sync_client = httpx.Client(**kwargs)
            return self._sync_client

    def _get_async_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if (
            self._async_client is None
            or self._async_client.is_closed
            or self._async_loop is not loop
        ):
            kwargs: dict[str, Any] = {
                "trust_env": False,
                "timeout": httpx.Timeout(
                    connect=min(5.0, self._timeout_s),
                    read=self._timeout_s,
                    write=self._timeout_s,
                    pool=5.0,
                ),
                "limits": httpx.Limits(max_connections=128, max_keepalive_connections=0),
            }
            if self._async_transport is not None:
                kwargs["transport"] = self._async_transport
            self._async_client = httpx.AsyncClient(**kwargs)
            self._async_loop = loop
        return self._async_client

    def close(self) -> None:
        with self._sync_lock:
            if self._sync_client is not None and not self._sync_client.is_closed:
                self._sync_client.close()
            self._sync_client = None

    async def aclose(self) -> None:
        self.close()
        if self._async_client is not None and not self._async_client.is_closed:
            await self._async_client.aclose()
        self._async_client = None
        self._async_loop = None

    def _resolve_target_endpoints(self) -> list[str] | None:
        if self._endpoint_provider is not None:
            raw = self._endpoint_provider()
            return list(dict.fromkeys(str(u).strip().rstrip("/") for u in raw if str(u).strip()))
        if self._static_endpoints is not None:
            return list(dict.fromkeys(self._static_endpoints))
        return None

    async def _aresolve_target_endpoints(self) -> list[str] | None:
        if self._async_endpoint_provider is not None:
            raw = await self._async_endpoint_provider()
            return list(dict.fromkeys(str(u).strip().rstrip("/") for u in raw if str(u).strip()))
        if self._endpoint_provider is not None:
            raw = await asyncio.to_thread(self._endpoint_provider)
            return list(dict.fromkeys(str(u).strip().rstrip("/") for u in raw if str(u).strip()))
        if self._static_endpoints is not None:
            return list(dict.fromkeys(self._static_endpoints))
        return None

    @staticmethod
    def _validate_url(base_url: str, path: str) -> str:
        full_url = f"{base_url.rstrip('/')}{path}"
        parsed = urllib.parse.urlsplit(full_url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError(f"Unsupported Sentinel control URL: {base_url}")
        return full_url

    def _call_url_named(
        self,
        base_url: str,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        close_connection: bool = False,
    ) -> tuple[dict[str, Any], str]:
        url = self._validate_url(base_url, path)
        headers = {
            "X-Sentinel-Control-Token": self._token,
            "Accept": "application/json",
        }
        if close_connection:
            headers["Connection"] = "close"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        if data is not None:
            headers["Content-Type"] = "application/json"
        resp = self._get_sync_client().request(method, url, content=data, headers=headers)
        raw = resp.text
        body = dict(json.loads(raw)) if raw else {}
        if resp.status_code >= 400:
            raise RuntimeError(f"Sentinel control HTTP {resp.status_code}: {body}")
        return body, str(resp.headers.get(SENTINEL_REPLICA_HEADER) or "").strip()

    async def _acall_url_named(
        self,
        base_url: str,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        close_connection: bool = False,
    ) -> tuple[dict[str, Any], str]:
        url = self._validate_url(base_url, path)
        headers = {
            "X-Sentinel-Control-Token": self._token,
            "Accept": "application/json",
        }
        if close_connection:
            headers["Connection"] = "close"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        if data is not None:
            headers["Content-Type"] = "application/json"
        resp = await self._get_async_client().request(method, url, content=data, headers=headers)
        raw = resp.text
        body = dict(json.loads(raw)) if raw else {}
        if resp.status_code >= 400:
            raise RuntimeError(f"Sentinel control HTTP {resp.status_code}: {body}")
        return body, str(resp.headers.get(SENTINEL_REPLICA_HEADER) or "").strip()

    def _call_named(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> tuple[dict[str, Any], str]:
        return self._call_url_named(self.base_url, method, path, payload, close_connection=True)

    async def _acall_named(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> tuple[dict[str, Any], str]:
        if "_call_named" in self.__dict__:
            return self._call_named(method, path, payload)
        return await self._acall_url_named(
            self.base_url, method, path, payload, close_connection=True
        )

    def _call(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        return self._call_named(method, path, payload)[0]

    async def _acall(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        return (await self._acall_named(method, path, payload))[0]

    @staticmethod
    def _valid_retirement_receipt(
        body: dict[str, Any], replica: str, *, retiring: str, multi_target: bool
    ) -> bool:
        if body.get("deleted") is not True or body.get("lease_id") != retiring:
            return False
        if multi_target and not replica:
            return False
        return True

    def _broadcast_endpoints(
        self,
        targets: list[str],
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        retiring: str | None = None,
        require_all: bool = False,
    ) -> dict[str, Any]:
        if not targets:
            if retiring is not None or require_all:
                raise RuntimeError("Sentinel retirement unconfirmed: zero active endpoints")
            raise RuntimeError("Sentinel control unreachable: zero active endpoints")
        multi = len(targets) > 1
        answer: dict[str, Any] | None = None
        confirmed_replicas: set[str] = set()
        confirmed_count = 0
        failures: list[Exception] = []
        for endpoint_url in targets:
            try:
                body, replica = self._call_url_named(
                    endpoint_url,
                    method,
                    path,
                    payload,
                    close_connection=retiring is not None,
                )
            except Exception as exc:  # noqa: BLE001
                failures.append(exc)
                continue
            if retiring is not None and not self._valid_retirement_receipt(
                body, replica, retiring=retiring, multi_target=multi
            ):
                failures.append(
                    RuntimeError(f"Invalid Sentinel retirement receipt from {endpoint_url}")
                )
                continue
            confirmed_count += 1
            if replica:
                confirmed_replicas.add(replica)
            if answer is None:
                answer = body
        if retiring is not None or require_all:
            if failures or confirmed_count < len(targets):
                raise RuntimeError(
                    f"Sentinel retirement unconfirmed ({confirmed_count}/{len(targets)} endpoints)"
                ) from (failures[0] if failures else None)
            if multi and len(confirmed_replicas) < len(targets):
                raise RuntimeError(
                    "Sentinel retirement unconfirmed: duplicate or missing replica receipts"
                )
        if answer is None:
            raise (failures[0] if failures else RuntimeError("Sentinel control unreachable"))
        return answer

    async def _abroadcast_endpoints(
        self,
        targets: list[str],
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        retiring: str | None = None,
        require_all: bool = False,
    ) -> dict[str, Any]:
        if not targets:
            if retiring is not None or require_all:
                raise RuntimeError("Sentinel retirement unconfirmed: zero active endpoints")
            raise RuntimeError("Sentinel control unreachable: zero active endpoints")
        multi = len(targets) > 1
        results = await asyncio.gather(
            *(
                self._acall_url_named(
                    url,
                    method,
                    path,
                    payload,
                    close_connection=retiring is not None,
                )
                for url in targets
            ),
            return_exceptions=True,
        )
        answer: dict[str, Any] | None = None
        confirmed_replicas: set[str] = set()
        confirmed_count = 0
        failures: list[BaseException] = []
        for endpoint_url, outcome in zip(targets, results, strict=True):
            if isinstance(outcome, BaseException):
                failures.append(outcome)
                continue
            body, replica = outcome
            if retiring is not None and not self._valid_retirement_receipt(
                body, replica, retiring=retiring, multi_target=multi
            ):
                failures.append(
                    RuntimeError(f"Invalid Sentinel retirement receipt from {endpoint_url}")
                )
                continue
            confirmed_count += 1
            if replica:
                confirmed_replicas.add(replica)
            if answer is None:
                answer = body
        if retiring is not None or require_all:
            if failures or confirmed_count < len(targets):
                raise RuntimeError(
                    f"Sentinel retirement unconfirmed ({confirmed_count}/{len(targets)} endpoints)"
                ) from (failures[0] if failures else None)
            if multi and len(confirmed_replicas) < len(targets):
                raise RuntimeError(
                    "Sentinel retirement unconfirmed: duplicate or missing replica receipts"
                )
        if answer is None:
            if failures and isinstance(failures[0], Exception):
                raise failures[0]
            raise RuntimeError("Sentinel control unreachable")
        return answer

    def _spread(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        retiring: str | None = None,
        require_all_endpoints: bool = False,
    ) -> dict[str, Any]:
        """Broadcast to every discovered Sentinel pod, or spread across ILB replicas."""
        if self.has_direct_endpoints:
            try:
                targets = self._resolve_target_endpoints()
            except Exception as exc:
                if retiring is not None or require_all_endpoints:
                    raise RuntimeError("Sentinel retirement unconfirmed: discovery failed") from exc
                raise
            return self._broadcast_endpoints(
                targets or [],
                method,
                path,
                payload,
                retiring=retiring,
                require_all=require_all_endpoints,
            )

        reached: set[str] = set()
        answer: dict[str, Any] | None = None
        failure: Exception | None = None
        for _ in range(self._spread_attempts):
            try:
                body, replica = self._call_named(method, path, payload)
            except Exception as exc:  # noqa: BLE001 - another replica may still answer
                failure = exc
                continue
            if retiring is not None:
                if not self._valid_retirement_receipt(
                    body, replica, retiring=retiring, multi_target=self._expected_replicas > 1
                ):
                    continue
            answer = body if answer is None else answer
            if not replica:
                break
            reached.add(replica)
            if len(reached) >= self._expected_replicas:
                break
        if retiring is not None and (
            answer is None
            or (self._expected_replicas > 1 and len(reached) < self._expected_replicas)
        ):
            raise RuntimeError("Sentinel retirement unconfirmed") from failure
        if answer is None:
            raise failure or RuntimeError("Sentinel control unreachable")
        return answer

    async def _aspread(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        retiring: str | None = None,
        require_all_endpoints: bool = False,
    ) -> dict[str, Any]:
        """Async broadcast to every discovered Sentinel pod, or spread across ILB replicas."""
        if self.has_direct_endpoints:
            try:
                targets = await self._aresolve_target_endpoints()
            except Exception as exc:
                if retiring is not None or require_all_endpoints:
                    raise RuntimeError("Sentinel retirement unconfirmed: discovery failed") from exc
                raise
            return await self._abroadcast_endpoints(
                targets or [],
                method,
                path,
                payload,
                retiring=retiring,
                require_all=require_all_endpoints,
            )

        reached: set[str] = set()
        answer: dict[str, Any] | None = None
        failure: Exception | None = None
        for _ in range(self._spread_attempts):
            try:
                body, replica = await self._acall_named(method, path, payload)
            except Exception as exc:  # noqa: BLE001 - another replica may still answer
                failure = exc
                continue
            if retiring is not None:
                if not self._valid_retirement_receipt(
                    body, replica, retiring=retiring, multi_target=self._expected_replicas > 1
                ):
                    continue
            answer = body if answer is None else answer
            if not replica:
                break
            reached.add(replica)
            if len(reached) >= self._expected_replicas:
                break
        if retiring is not None and (
            answer is None
            or (self._expected_replicas > 1 and len(reached) < self._expected_replicas)
        ):
            raise RuntimeError("Sentinel retirement unconfirmed") from failure
        if answer is None:
            raise failure or RuntimeError("Sentinel control unreachable")
        return answer

    def issue_surrogate(
        self,
        *,
        owner_id: str,
        lease_id: str,
        allowed_origin: str,
        header_name: str,
        real_secret: str,
        ttl_seconds: int = 300,
    ) -> str:
        res = self._call(
            "POST",
            "/v1/surrogates/issue",
            {
                "owner_id": owner_id,
                "lease_id": lease_id,
                "allowed_origin": allowed_origin,
                "header_name": header_name,
                "real_secret": real_secret,
                "ttl_seconds": ttl_seconds,
            },
        )
        return str(res["surrogate_token"])

    def revoke_lease(self, lease_id: str) -> int:
        res = self._spread(
            "POST",
            "/v1/surrogates/revoke",
            {"lease_id": lease_id},
            require_all_endpoints=self.has_direct_endpoints,
        )
        return int(res.get("revoked", 0))

    async def arevoke_lease(self, lease_id: str) -> int:
        res = await self._aspread(
            "POST",
            "/v1/surrogates/revoke",
            {"lease_id": lease_id},
            require_all_endpoints=self.has_direct_endpoints,
        )
        return int(res.get("revoked", 0))

    def set_domain_rules(self, lease_id: str, domain_rules: dict[str, str]) -> bool:
        res = self._spread(
            "POST",
            "/v1/policies/set",
            {"lease_id": lease_id, "domain_rules": domain_rules},
        )
        return bool(res.get("updated"))

    def set_lease_policy_with_ip(
        self,
        *,
        lease_id: str,
        owner_id: str,
        pod_ip: str,
        domain_rules: dict[str, str] | None = None,
        surrogate_ttl_seconds: int | None = None,
    ) -> bool:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        payload: dict[str, Any] = {
            "owner_id": owner_id,
            "pod_ip": pod_ip,
            "domain_rules": dict(domain_rules or {}),
        }
        if surrogate_ttl_seconds is not None and int(surrogate_ttl_seconds) > 0:
            payload["surrogate_ttl_seconds"] = int(surrogate_ttl_seconds)
        res = self._spread(
            "PUT",
            f"/v1/leases/{encoded_lease}/policy",
            payload,
        )
        return bool(res.get("updated"))

    async def aset_lease_policy_with_ip(
        self,
        *,
        lease_id: str,
        owner_id: str,
        pod_ip: str,
        domain_rules: dict[str, str] | None = None,
        surrogate_ttl_seconds: int | None = None,
    ) -> bool:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        payload: dict[str, Any] = {
            "owner_id": owner_id,
            "pod_ip": pod_ip,
            "domain_rules": dict(domain_rules or {}),
        }
        if surrogate_ttl_seconds is not None and int(surrogate_ttl_seconds) > 0:
            payload["surrogate_ttl_seconds"] = int(surrogate_ttl_seconds)
        res = await self._aspread(
            "PUT",
            f"/v1/leases/{encoded_lease}/policy",
            payload,
        )
        return bool(res.get("updated"))

    def mint_model_surrogate(
        self,
        *,
        lease_id: str,
        owner_id: str,
        ttl_seconds: int = 3600,
        pod_ip: str | None = None,
    ) -> str:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        payload: dict[str, Any] = {"owner_id": owner_id, "ttl_seconds": int(ttl_seconds)}
        if pod_ip:
            payload["pod_ip"] = str(pod_ip)
        res = self._call(
            "POST",
            f"/v1/leases/{encoded_lease}/model-surrogate",
            payload,
        )
        return str(res["surrogate_token"])

    async def amint_model_surrogate(
        self,
        *,
        lease_id: str,
        owner_id: str,
        ttl_seconds: int = 3600,
        pod_ip: str | None = None,
    ) -> str:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        payload: dict[str, Any] = {"owner_id": owner_id, "ttl_seconds": int(ttl_seconds)}
        if pod_ip:
            payload["pod_ip"] = str(pod_ip)
        res = await self._acall(
            "POST",
            f"/v1/leases/{encoded_lease}/model-surrogate",
            payload,
        )
        return str(res["surrogate_token"])

    def delete_lease(self, lease_id: str) -> bool:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        res = self._spread("DELETE", f"/v1/leases/{encoded_lease}", retiring=str(lease_id).strip())
        return bool(res.get("deleted"))

    async def adelete_lease(self, lease_id: str) -> bool:
        encoded_lease = urllib.parse.quote(str(lease_id).strip(), safe="")
        res = await self._aspread(
            "DELETE", f"/v1/leases/{encoded_lease}", retiring=str(lease_id).strip()
        )
        return bool(res.get("deleted"))

    def verify_audit(self, lease_id: str | None = None) -> dict[str, Any]:
        suffix = f"?lease_id={urllib.parse.quote(lease_id)}" if lease_id else ""
        return self._call("GET", f"/v1/audit/verify{suffix}")


__all__ = [
    "DEFAULT_K8S_SA_DIR",
    "DEFAULT_SENTINEL_CONTROL_PORT",
    "DEFAULT_SENTINEL_NAMESPACE",
    "DEFAULT_SENTINEL_SERVICE_NAME",
    "SENTINEL_REPLICA_HEADER",
    "ClaimDeletion",
    "ClaimedSandboxEndpoint",
    "InMemorySandboxClaimClient",
    "LiveK8sSandboxClaimClient",
    "SandboxClaimAlreadyExistsError",
    "SandboxClaimCleanupPending",
    "SandboxClaimPort",
    "SentinelControlClient",
    "deterministic_sandbox_claim_name",
    "deterministic_sandbox_claim_prefix",
]
