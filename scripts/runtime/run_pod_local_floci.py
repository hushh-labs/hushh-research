#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Strictly local-only Floci-backed slim pod launcher for localhost E2E testing.

Starts two loopback-only processes inside one supervised lifecycle:
1. A persistent Floci GCP loopback wire server (real GCS REST + Cloud KMS AAD)
   from ``tests.floci_wire_harness.floci_gcp_wire_environment()``.
2. The real slim ``pod_server:app`` bound strictly to ``127.0.0.1`` (default
   port ``8090``), wrapped in a thin ASGI path-prefix router so Confidential
   Sandbox paths (``/u/<hushh_id>/...``) and direct pod paths (``/...``) both
   work identically over HTTP and WebSocket with ``http://localhost:3000`` CORS.

Security guardrail: Unconditionally refuses to boot in any hosted environment
(``uat``, ``staging``, ``prod``, ``production``, or when Cloud Run / Azure
Container Apps runtime markers exist).
"""

from __future__ import annotations

import argparse
import base64
import os
import re
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
PROTOCOL_ROOT = REPO_ROOT / "consent-protocol"
if str(PROTOCOL_ROOT) not in sys.path:
    sys.path.insert(0, str(PROTOCOL_ROOT))

_FORBIDDEN_ENVS = frozenset({"uat", "staging", "prod", "production"})
_SANDBOX_PREFIX_RE = re.compile(r"^/u/[A-Za-z0-9_-]{1,128}(?=/|$)")


def _assert_strictly_local() -> None:
    for var in ("ENVIRONMENT", "HUSHH_DEPLOY_ENV", "DEPLOY_ENV", "APP_ENV"):
        val = (os.getenv(var) or "").strip().lower()
        if val in _FORBIDDEN_ENVS:
            raise SystemExit(f"Refused: local Floci pod launcher cannot run when {var}={val!r}")
    if os.getenv("K_SERVICE") or os.getenv("CONTAINER_APP_NAME"):
        raise SystemExit("Refused: local Floci pod launcher cannot run inside hosted cloud compute")


class _LocalSandboxEdgeWrapper:
    """Strip ``/u/<hushh_id>`` prefix for HTTP + WebSocket parity with Sandbox Edge."""

    def __init__(self, inner_app: Any) -> None:
        self._inner = inner_app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        scope_type = scope.get("type")
        if scope_type in {"http", "websocket"}:
            path = str(scope.get("path") or "")
            match = _SANDBOX_PREFIX_RE.match(path)
            if match:
                new_path = path[match.end() :] or "/"
                scope = {**scope, "path": new_path}
        await self._inner(scope, receive, send)


def main() -> int:
    _assert_strictly_local()
    parser = argparse.ArgumentParser(description="Run a local Floci-backed slim pod on 127.0.0.1")
    parser.add_argument("--port", type=int, default=8090, help="Loopback TCP port (default: 8090)")
    parser.add_argument(
        "--hushh-id",
        default=os.getenv("HUSSH_ID") or "ha1_7o6wt3s4mtydneyytqfswsxtafdlpjwz",
        help="Owner Hussh ID served by this local Floci pod",
    )
    parser.add_argument(
        "--owner-uid",
        default=os.getenv("HUSSH_LOCAL_FLOCI_OWNER_UID") or "G9zGAbWTNQQi1RV8HFq4SF2WUAF2",
        help="Owner Firebase UID for local Floci pod direct voice",
    )
    parser.add_argument(
        "--vertex-project",
        default=os.getenv("GENAI_GOOGLE_CLOUD_PROJECT") or "hushh-vertex-personal54",
        help="Vertex AI project for live model inference via local ADC",
    )
    parser.add_argument(
        "--live-location",
        default=os.getenv("AGENT_ONE_ADK_LOCATION") or "us-central1",
        help="Regional Vertex AI Live location (default: us-central1)",
    )
    args = parser.parse_args()

    from tests.floci_wire_harness import floci_gcp_wire_environment

    with floci_gcp_wire_environment() as floci_env:
        os.environ["ENVIRONMENT"] = "local"
        os.environ["HUSHH_DEPLOY_ENV"] = "local"
        os.environ["HUSSH_POD_MODE"] = "1"
        os.environ["HUSSH_LOCAL_FLOCI_POD"] = "1"
        os.environ["HUSSH_LOCAL_FLOCI_OWNER_UID"] = args.owner_uid
        os.environ["HUSSH_ID"] = args.hushh_id
        os.environ["ACE_SANDBOX_ID"] = "local-floci-ace"
        os.environ["ACE_SANDBOX_REVISION"] = "local-phase1"
        os.environ["POD_AGENT_MEMORY_ENABLED"] = "1"
        os.environ["FLOCI_GCP_ENDPOINT_URL"] = floci_env.endpoint_url
        os.environ["POD_STORAGE_BACKEND"] = "commit_log"
        os.environ["POD_STORAGE_GCS_BUCKET"] = "hushh-local-floci-pod"
        os.environ["POD_STORAGE_GCS_PREFIX"] = f"pods/{args.hushh_id}"
        os.environ["HUSSH_POD_CUSTODY_MODE"] = "owner_kms"
        os.environ["HUSSH_POD_KMS_KEY"] = (
            f"projects/{args.vertex_project}/locations/{args.live_location}"
            "/keyRings/local-floci/cryptoKeys/pod-kek"
        )
        os.environ.setdefault("HUSSH_POD_LOG_KEY", base64.b64encode(os.urandom(32)).decode("ascii"))
        os.environ.setdefault("APP_SIGNING_KEY", "local-floci-pod-signing-key-32bytes!!")
        os.environ.setdefault(
            "VAULT_DATA_KEY",
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        os.environ["HUSHH_GENAI_AUTH_MODE"] = "vertex_adc"
        os.environ["GOOGLE_GENAI_USE_VERTEXAI"] = "true"
        os.environ["GENAI_GOOGLE_CLOUD_PROJECT"] = args.vertex_project
        os.environ["GOOGLE_CLOUD_PROJECT"] = args.vertex_project
        os.environ["GOOGLE_CLOUD_LOCATION"] = args.live_location
        os.environ["AGENT_ONE_ADK_LOCATION"] = args.live_location
        os.environ["ONE_VOICE_LIVE_ENABLED"] = "true"
        os.environ["CORS_ALLOWED_ORIGINS"] = "http://localhost:3000,http://127.0.0.1:3000"

        # Resolve the pod's DEK through real Floci Cloud KMS + GCS on boot.
        from hushh_mcp.services.pod_custody_port import resolve_key_custody_port

        dek = resolve_key_custody_port().resolve_log_key()
        os.environ["HUSSH_POD_LOG_KEY"] = base64.b64encode(dek).decode("ascii")

        import uvicorn

        import pod_server

        print(
            f"[local-floci-pod] Ready on http://127.0.0.1:{args.port}/u/{args.hushh_id} "
            f"(floci_gcp={floci_env.endpoint_url}, vertex={args.vertex_project}@{args.live_location})",
            flush=True,
        )
        wrapped = _LocalSandboxEdgeWrapper(pod_server.app)
        uvicorn.run(wrapped, host="127.0.0.1", port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
