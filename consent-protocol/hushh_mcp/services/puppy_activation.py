"""Short owner-requested wake hints. These never grant device or inference access."""

from __future__ import annotations

import asyncio
import json
import time
from uuid import uuid4

from fastapi import HTTPException

from hushh_mcp.services.pod_binding_contract import (
    POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS,
    pod_supports_device_platform,
)
from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService
from hushh_mcp.services.puppy_placement import puppy_placement_bind

ACTIVATION_SECONDS = 120


def current_activation(row: dict, device_id: str, *, now_ms: int | None = None) -> dict | None:
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if (
        not PodBindingService.puppy_access_approved(row, device_id)
        or row.get("status") != "provisioned"
    ):
        return None
    metadata = row.get("backend_metadata") or {}
    hint = (metadata.get("puppyActivation") or {}).get(device_id)
    if not isinstance(hint, dict) or (
        hint.get("ownerId") != row.get("user_id")
        or hint.get("hushhId") != row.get("hushh_id")
        or hint.get("deviceId") != device_id
        or hint.get("podKeyId") != row.get("pod_key_id")
        or hint.get("serviceUid") != metadata.get("serviceUid")
        or type(hint.get("expiresAt")) is not int
        or not now_ms < hint["expiresAt"] <= now_ms + ACTIVATION_SECONDS * 1000
    ):
        return None
    return hint


async def request_activation(user_id: str, device_id: str) -> dict:
    from db.db_client import get_db
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.trusted_device_service import TrustedDeviceService

    row = await PersonalAgentRegistryRepo().get(user_id)
    device = await asyncio.to_thread(
        TrustedDeviceService().active_device, user_id=user_id, device_id=device_id
    )
    if (
        not row
        or not device
        or row.get("status") != "provisioned"
        or not PodBindingService.puppy_access_approved(row, device_id)
    ):
        raise PodBindingError(
            "PUPPY_OWNER_APPROVAL_REQUIRED", "Enable Puppy on your private pod first.", status=403
        )
    device_platform = str(device.get("platform") or "").strip().lower()
    if not pod_supports_device_platform(row, device_platform):
        raise PodBindingError(
            "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM",
            "Update your private agent before using a Windows or Linux computer.",
            status=409,
        )
    metadata = row["backend_metadata"]
    hint = {
        "id": uuid4().hex,
        "ownerId": user_id,
        "deviceId": device_id,
        "hushhId": row["hushh_id"],
        "podKeyId": row["pod_key_id"],
        "serviceUid": metadata["serviceUid"],
        "expiresAt": int(time.time() * 1000) + ACTIVATION_SECONDS * 1000,
    }
    response = await asyncio.to_thread(
        get_db().execute_raw,
        """UPDATE personal_agent_registry SET backend_metadata=jsonb_set(
            backend_metadata, '{puppyActivation}',
            coalesce(backend_metadata->'puppyActivation','{}'::jsonb) || CAST(:hint AS jsonb), true)
        WHERE user_id=:owner AND hushh_id=:hushh_id AND status='provisioned'
          AND NOT (backend_metadata ? 'erasure')
          AND EXISTS (SELECT 1 FROM trusted_devices d
              WHERE d.user_id = personal_agent_registry.user_id AND d.device_id = :device_id
              AND d.status = 'active'
              AND d.platform IN ('macos', 'windows', 'linux')
              AND (
                  d.platform = 'macos'
                  OR (
                      jsonb_typeof(personal_agent_registry.backend_metadata->'podCapabilities') = 'array'
                      AND personal_agent_registry.backend_metadata->'podCapabilities'
                          @> jsonb_build_array(CAST(:desktop_platforms_cap AS text))
                  )
                  OR (
                      jsonb_typeof(personal_agent_registry.backend_metadata->'podCapabilities') = 'object'
                      AND personal_agent_registry.backend_metadata->'podCapabilities'->:desktop_platforms_cap
                          = 'true'::jsonb
                  )
              ))
          AND ((deployment_target = ANY(:owner_cloud_targets) AND CAST(:sandbox AS jsonb) IS NULL)
            OR (deployment_target = 'ace' AND backend = 'ace'
                AND backend_metadata->>'tenancy' = 'hussh-hosted'
                AND backend_metadata->'hostedAceAdmission' = CAST(:sandbox AS jsonb)
                AND backend_metadata->>'url' = (CAST(:sandbox AS jsonb)->>'url')))
          AND pod_key_id=:pod_key
          AND backend_metadata->>'ingress'='direct'
          AND backend_metadata->>'serviceUid'=:service
          AND backend_metadata->'puppyAccess'->:device_id=CAST(:choice AS jsonb)
          AND backend_metadata->'directReadiness'=CAST(:ready AS jsonb)
        RETURNING user_id, pg_notify('one_user_state_changed',
            json_build_object('type', 'puppy_activation_changed', 'user_id', user_id,
                              'device_id', CAST(:device_id AS text))::text)""",
        {
            **puppy_placement_bind(metadata["puppyAccess"][device_id]),
            "owner": user_id,
            "hushh_id": row["hushh_id"],
            "pod_key": row["pod_key_id"],
            "service": metadata["serviceUid"],
            "device_id": device_id,
            "choice": json.dumps(metadata["puppyAccess"][device_id]),
            "ready": json.dumps(metadata["directReadiness"]),
            "hint": json.dumps({device_id: hint}),
            "desktop_platforms_cap": POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS,
        },
    )
    if not response.data:
        raise PodBindingError(
            "POD_ASSIGNMENT_CHANGED", "Your pod changed. Reconnect and try again.", status=409
        )
    return hint


# Listener delivery and waiters share the serving event loop. The notification
# only shortens the wait. Every decision is based on a fresh authorized read.
_waiters: dict[tuple[str, str], set[asyncio.Event]] = {}


def signal_activation(owner: str, device: str) -> None:
    for signal in _waiters.get((owner, device), ()):
        signal.set()


async def wait_for_activation(owner: str, device: str, previous: str, read_status):
    key = (owner, device)
    signals = _waiters.setdefault(key, set())
    if len(signals) >= 2:
        raise HTTPException(429, "Device status already pending.")
    signal = asyncio.Event()
    signals.add(signal)
    try:
        status = await read_status(device, owner)
        hint = status.get("puppyActivation")
        if (
            status["status"] != "active"
            or status.get("puppyModelSelection")
            or (hint and hint.get("id") != previous)
        ):
            return status
        try:
            await asyncio.wait_for(signal.wait(), timeout=15)
        except TimeoutError:
            # An unchanged response lets the device start the next bounded
            # wait with a fresh read. No second idle delay or extra DB read.
            return {**status, "puppyActivation": None}
        return await read_status(device, owner)
    finally:
        signals.discard(signal)
        if not signals:
            del _waiters[key]
