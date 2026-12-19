# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Import-safe calling policy shared by runtime hydration and release retention.

Provider credentials are direct secret mounts, never values in policy JSON.
This module validates operator configuration; it does not qualify a release.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

CALLING_FLAGS = frozenset(
    {
        "direct_calls_enabled",
        "direct_messages_e2ee_qualified",
        "direct_calls_native_qualified",
        "direct_calls_voip_worker_qualified",
        "direct_calls_tasks_enabled",
    }
)
CALLING_PUBLIC_FIELDS = frozenset(
    {
        "direct_calls_turn_host",
        "direct_calls_turn_provider",
        "direct_calls_task_origin",
        "direct_calls_apns_team_id",
        "direct_calls_apns_key_id",
        "direct_calls_apns_bundle_id",
        "direct_calls_apns_environment",
    }
)
CALLING_ENV_MAP = {key: key.upper() for key in sorted(CALLING_FLAGS | CALLING_PUBLIC_FIELDS)}
_PRIVATE_FIELDS = frozenset(
    {
        "direct_calls_turn_secret",
        "direct_calls_apns_private_key",
        "direct_calls_cloudflare_turn_key_id",
        "direct_calls_cloudflare_turn_api_token",
    }
)
_PROJECTS = {"dev": "hushh-pda-dev", "uat": "hushh-pda-uat", "production": "hushh-pda"}
_TASK_ORIGINS = {
    "dev": {"https://consent-protocol-621416509462.us-central1.run.app"},
    "uat": {"https://api.uat.hushh.ai", "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"},
}


def calling_flag(value: Any) -> str:
    """Only explicit booleans or the existing exact 1/0 policy are admissible."""
    if value is True or isinstance(value, str) and value == "1":
        return "1"
    if value is False or isinstance(value, str) and value == "0":
        return "0"
    raise ValueError("Calling activation must be an explicit boolean or exact 1/0 string")


def relay_host_valid(value: Any) -> bool:
    # Preserve the existing relay policy; URLs, ports and alternate ICE servers
    # must not become credential audiences through the configuration writer.
    return (
        isinstance(value, str)
        and re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?", value) is not None
        and "." in value
        and ".." not in value
        and urlsplit("//" + value).hostname == value
    )


def calling_public_value_valid(key: str, value: Any) -> bool:
    if not isinstance(value, str):
        return False
    if key == "direct_calls_turn_host":
        return relay_host_valid(value)
    if key == "direct_calls_turn_provider":
        return value in {"legacy", "cloudflare"}
    if key == "direct_calls_task_origin":
        return any(value in origins for origins in _TASK_ORIGINS.values())
    if key in {"direct_calls_apns_team_id", "direct_calls_apns_key_id"}:
        return re.fullmatch(r"[A-Z0-9]{10}", value) is not None
    if key == "direct_calls_apns_bundle_id":
        return re.fullmatch(r"[A-Za-z0-9.-]{3,200}", value) is not None
    if key == "direct_calls_apns_environment":
        return value in {"sandbox", "production"}
    return False


def calling_env_value(key: str, value: Any) -> str:
    if key in CALLING_FLAGS:
        return calling_flag(value)
    if (
        key in CALLING_PUBLIC_FIELDS
        and isinstance(value, str)
        and (value == "" or calling_public_value_valid(key, value))
    ):
        return value
    raise ValueError("Calling configuration contains an invalid public setting")


def retained_calling_policy(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, Any]:
    relevant = {
        key: value
        for key, value in existing.items()
        if isinstance(key, str)
        and (key.lower().startswith("direct_calls_") or key.lower() in CALLING_FLAGS)
    }
    if not relevant:
        return {}
    if any(key.lower() in _PRIVATE_FIELDS for key in relevant):
        raise ValueError("Calling credentials require separate secret mounts")
    if set(relevant) - CALLING_ENV_MAP.keys():
        raise ValueError("Calling configuration contains an unsupported policy field")
    if (
        _PROJECTS.get(environment) != project
        or existing.get("environment") != environment
        or existing.get("google_cloud_project") != project
    ):
        raise ValueError("Calling configuration belongs to a different environment or project")
    retained: dict[str, Any] = {}
    for key, value in relevant.items():
        if key in CALLING_FLAGS:
            retained[key] = calling_flag(value) == "1"
        else:
            retained[key] = calling_env_value(key, value)
    origin = retained.get("direct_calls_task_origin", "")
    if origin and origin not in _TASK_ORIGINS.get(environment, set()):
        raise ValueError("Calling task origin belongs to a different environment")
    return retained
