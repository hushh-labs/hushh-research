# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Gemini/Vertex client and ADK model routed through out-of-sandbox Sentinel :8082."""

from __future__ import annotations

import os
from typing import Any

import httpx
from google.adk.models import Gemini
from google.genai.types import HttpOptions
from google.oauth2.credentials import Credentials

from hushh_mcp.runtime_settings import (
    pod_model_gateway_token,
    pod_model_gateway_url,
    pod_sentinel_model_enabled,
)

from .factory import build_sentinel_direct_genai_client
from .gemini_config import resolve_fleet_model_name


def sentinel_vertex_project() -> str:
    """Resolve the Vertex project targeted through Sentinel :8082."""
    raw = (
        os.getenv("HUSSH_SENTINEL_VERTEX_PROJECT") or os.getenv("GOOGLE_CLOUD_PROJECT") or ""
    ).strip()
    if raw:
        return raw
    deploy_env = (os.getenv("HUSHH_DEPLOY_ENV") or os.getenv("ENVIRONMENT") or "").strip().lower()
    if deploy_env in {"production", "prod"}:
        return "hushh-pda"
    if deploy_env == "uat":
        return "hushh-pda-uat"
    return "hushh-pda-dev"


def sentinel_vertex_location(location: str | None = None) -> str:
    """Resolve the Vertex region/location targeted through Sentinel :8082."""
    return (
        str(location or os.getenv("HUSSH_SENTINEL_VERTEX_LOCATION") or "global").strip() or "global"
    )


def _sentinel_ws_base_url(gateway_url: str) -> str:
    """Preserve ws:// for plaintext in-cluster Sentinel :8082 and wss:// for HTTPS."""
    clean = gateway_url.strip().rstrip("/")
    if clean.startswith("http://"):
        return "ws://" + clean.removeprefix("http://")
    if clean.startswith("https://"):
        return "wss://" + clean.removeprefix("https://")
    return clean


def _configure_sentinel_live_websocket(client: Any, gateway_url: str) -> None:
    """Keep google-genai Live BIDI WebSockets pointed directly at Sentinel :8082.

    ``google.genai`` unconditionally upgrades custom HTTP base URLs to ``wss://``
    and attaches a TLS context, which fails against plaintext in-cluster `:8082`,
    and ``websockets`` defaults to ``proxy=True``, which tries to tunnel cluster
    traffic through ``HTTP(S)_PROXY`` (`:3128`). Binding ``ws://`` + ``proxy=None``
    keeps Live BIDI traffic on the direct Sentinel `:8082` L7 gateway hop while
    all real Vertex OAuth2 credentials and upstream TLS stay inside Sentinel.
    """
    api_client = getattr(client, "_api_client", None)
    if api_client is None:
        return
    ws_base = _sentinel_ws_base_url(gateway_url)
    api_client._websocket_base_url = lambda _http_options=None, _ws=ws_base: _ws
    existing_ctx = getattr(api_client, "_websocket_ssl_ctx", None)
    if ws_base.startswith("ws://"):
        api_client._websocket_ssl_ctx = {"proxy": None}
    elif isinstance(existing_ctx, dict):
        api_client._websocket_ssl_ctx = {**existing_ctx, "proxy": None}
    else:
        api_client._websocket_ssl_ctx = {"proxy": None}


def build_sentinel_genai_client(*, location: str | None = None, timeout_s: float = 120.0) -> Any:
    """Build a ``google.genai.Client`` bound directly to Sentinel :8082 with trust_env=False."""
    if not pod_sentinel_model_enabled():
        raise RuntimeError("Sentinel model authority is unavailable")
    gateway_url = pod_model_gateway_url()
    surrogate = pod_model_gateway_token()
    project = sentinel_vertex_project()
    eff_location = sentinel_vertex_location(location)

    # Static surrogate bearer token keeps google-auth away from GCE metadata, while
    # trust_env=False bypasses HTTP(S)_PROXY (:3128) for direct in-cluster :8082 hops.
    creds = Credentials(token=surrogate)
    bounded_timeout = max(0.5, float(timeout_s))
    sync_http = httpx.Client(trust_env=False, timeout=bounded_timeout)
    async_http = httpx.AsyncClient(trust_env=False, timeout=bounded_timeout)
    http_opts = HttpOptions(
        base_url=gateway_url,
        headers={
            "Authorization": f"Bearer {surrogate}",
            "X-Hussh-Vertex-Location": eff_location,
        },
        httpx_client=sync_http,
        httpx_async_client=async_http,
    )
    client = build_sentinel_direct_genai_client(
        project=project,
        location=eff_location,
        credentials=creds,
        http_options=http_opts,
    )
    _configure_sentinel_live_websocket(client, gateway_url)
    return client


def build_sentinel_gemini_adk_model(
    model: str,
    *,
    vertex_location: str | None = None,
) -> Gemini:
    """Return an ADK ``Gemini`` adapter backed by Sentinel :8082 L7 model gateway."""
    clean_model = resolve_fleet_model_name(str(model or "").strip())
    if not clean_model:
        raise ValueError("Sentinel model identifier is required")
    client: Any = build_sentinel_genai_client(location=vertex_location)
    return Gemini(model=clean_model, client=client)
