# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Puppy direct inference authority is narrower than general private pod access."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping

from hushh_mcp.services.compute_backend import is_owner_cloud_target, owner_cloud_bind
from hushh_mcp.services.dev_simulation_guard import deploy_lane
from hushh_mcp.services.hosted_ace_placement import retained_hosted_ace_placement


def puppy_sandbox_relay_enabled(lane: str | None = None) -> bool:
    environment = deploy_lane() if lane is None else lane
    return environment == "dev" and os.getenv(
        "HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "1"
    ).strip().lower() in {"1", "true", "on"}


def puppy_sandbox_ready(row: Mapping | None, *, withdrawal: bool = False) -> bool:
    placement = retained_hosted_ace_placement(row)
    if not placement or not row or (not withdrawal and not puppy_sandbox_relay_enabled()):
        return False
    from hushh_mcp.services.pooled_sandbox_cutover import _edge_public_base_url

    meta = row["backend_metadata"]
    ready = meta.get("directReadiness")
    return bool(
        row.get("status") == "provisioned"
        and "erasure" not in meta
        and meta.get("ingress") == "direct"
        and meta.get("pool") == "agent_sandbox_warm_pool"
        and meta.get("service") == "sandbox-edge-gateway"
        and placement.url == f"{_edge_public_base_url()}/u/{placement.hushh_id}"
        and row.get("pod_key_id")
        and row.get("pod_pubkey")
        and meta.get("serviceUid")
        and isinstance(ready, Mapping)
        and ready.get("verified") is True
        and ready.get("url") == placement.url
        and ready.get("podKeyId") == row["pod_key_id"]
        and ready.get("serviceUid") == meta["serviceUid"]
    )


def puppy_runtime_matches(binding: Mapping) -> bool:
    """Check both new admissions and stored device grants against this pod."""
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime

    if not hosted_ace_runtime():
        return is_owner_cloud_target(binding.get("deployment_target"))
    url = os.getenv("POD_URL", "")
    owner = os.getenv("HUSSH_ID")
    return (
        puppy_sandbox_relay_enabled()
        and binding.get("deployment_target") == "ace"
        and binding.get("hosting_mode") is None
        and binding.get("environment") == deploy_lane()
        and binding.get("hushh_id") == owner
        and binding.get("url") == url
        and url.startswith("https://")
        and url.endswith(f"/u/{owner}")
    )


def puppy_placement_matches(row: Mapping, choice: Mapping) -> bool:
    if "sandboxAdmission" in choice:
        return puppy_sandbox_ready(row) and (
            choice["sandboxAdmission"] == row["backend_metadata"]["hostedAceAdmission"]
        )
    return is_owner_cloud_target(row.get("deployment_target"))


# Recheck the authorized placement at each write, including device polling races.
PUPPY_PLACEMENT_SQL = """
    NOT (backend_metadata ? 'erasure')
    AND EXISTS (SELECT 1 FROM trusted_devices d
        WHERE d.user_id = personal_agent_registry.user_id AND d.device_id = :device_id
        AND d.status = 'active' AND d.platform = 'macos')
    AND ((deployment_target = ANY(:owner_cloud_targets) AND CAST(:sandbox AS jsonb) IS NULL)
      OR (deployment_target = 'ace' AND backend = 'ace'
          AND backend_metadata->>'tenancy' = 'hussh-hosted'
          AND backend_metadata->'hostedAceAdmission' = CAST(:sandbox AS jsonb)
          AND backend_metadata->>'url' = (CAST(:sandbox AS jsonb)->>'url')))
"""


def puppy_placement_bind(choice: Mapping) -> dict:
    admission = choice.get("sandboxAdmission")
    return {**owner_cloud_bind(), "sandbox": json.dumps(admission) if admission else None}
