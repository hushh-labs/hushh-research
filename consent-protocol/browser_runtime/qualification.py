"""Immutable Browser qualification; no activation or cloud credentials.

Stdlib only. The governed release verifies reviewed receipt bytes. This contract
checks their bindings; it does not execute probes or grant owner authority.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any

# Static Browser evidence travels with this release, never with owner policy.
MAX_QUALIFICATION_BYTES = 8192
_GATES = frozenset(
    {
        "isolated",
        "direct_egress_denied",
        "broker_bridge_verified",
        "ephemeral_bridge_verified",
        "private_access_denied",
        "model_transport_verified",
    }
)


@dataclass(frozen=True)
class RuntimeSandboxCapability:
    """Declarative browser and CLI host capability profile across cloud substrates."""

    host_kind: str
    provider: str
    execution_qualified: bool
    v1_legacy_qualified: bool
    chromium_internal_sandbox: bool
    outer_isolation: str
    landlock_fs_confinement: bool
    delivery_strategy: str
    in_container_arbitrary_cli_allowed: bool = False
    cli_worker_boundary: str = "ephemeral_task_worker"
    cli_worker_job_mode: str = "unsupported"
    cli_worker_execution_env: str = ""


BROWSER_HOST_CAPABILITIES: dict[str, RuntimeSandboxCapability] = {
    "gcp_cloud_run": RuntimeSandboxCapability(
        host_kind="gcp_cloud_run",
        provider="gcp",
        execution_qualified=True,
        v1_legacy_qualified=True,
        chromium_internal_sandbox=True,
        outer_isolation="gvisor",
        landlock_fs_confinement=False,
        delivery_strategy="http_push_task",
        cli_worker_job_mode="cloud_run_jobs_v2",
        cli_worker_execution_env="EXECUTION_ENVIRONMENT_GEN2",
    ),
    "gcp_ace": RuntimeSandboxCapability(
        host_kind="gcp_ace",
        provider="ace",
        execution_qualified=True,
        v1_legacy_qualified=False,
        chromium_internal_sandbox=False,
        outer_isolation="gvisor",
        landlock_fs_confinement=False,
        delivery_strategy="resident_inpod",
    ),
    "azure_container_apps": RuntimeSandboxCapability(
        host_kind="azure_container_apps",
        provider="azure",
        execution_qualified=True,
        v1_legacy_qualified=False,
        chromium_internal_sandbox=False,
        outer_isolation="hyperv",
        landlock_fs_confinement=True,
        delivery_strategy="queue_pull_loop",
        cli_worker_job_mode="azure_container_apps_jobs",
        cli_worker_execution_env="Consumption",
    ),
    "azure_vm": RuntimeSandboxCapability(
        host_kind="azure_vm",
        provider="azure",
        execution_qualified=False,
        v1_legacy_qualified=True,
        chromium_internal_sandbox=True,
        outer_isolation="host_docker",
        landlock_fs_confinement=True,
        delivery_strategy="queue_pull_loop",
    ),
    "aws_fargate": RuntimeSandboxCapability(
        host_kind="aws_fargate",
        provider="aws",
        execution_qualified=False,
        v1_legacy_qualified=False,
        chromium_internal_sandbox=False,
        outer_isolation="firecracker",
        landlock_fs_confinement=True,
        delivery_strategy="http_push_task",
    ),
    "aws_firecracker": RuntimeSandboxCapability(
        host_kind="aws_firecracker",
        provider="aws",
        execution_qualified=False,
        v1_legacy_qualified=False,
        chromium_internal_sandbox=True,
        outer_isolation="firecracker",
        landlock_fs_confinement=True,
        delivery_strategy="http_push_task",
    ),
}

_CLOUD_DEFAULT_HOST_KIND: dict[str, str] = {
    "gcp": "gcp_cloud_run",
    "ace": "gcp_ace",
    "azure": "azure_container_apps",
    "aws": "aws_fargate",
}


def get_host_capability(host_kind: str) -> RuntimeSandboxCapability | None:
    return BROWSER_HOST_CAPABILITIES.get(host_kind)


def default_chromium_sandbox_for_cloud(cloud: str) -> bool | None:
    default_host = _CLOUD_DEFAULT_HOST_KIND.get(cloud)
    if default_host is None:
        return None
    return BROWSER_HOST_CAPABILITIES[default_host].chromium_internal_sandbox


def resolve_cli_execution_boundary(
    host_kind: str,
    *,
    worker_configured: bool = False,
) -> str:
    """Resolve Phase 0 Option A vs Option B CLI boundary for `host_kind`.

    `shared_owner_container` never permits unisolated arbitrary CLI packages
    (`in_container_arbitrary_cli_allowed=False`). Arbitrary CLI/git/package
    execution requires an Option A `ephemeral_task_worker` binding; otherwise
    execution fails closed into `restricted_builtin_only` (Option B).
    """
    cap = BROWSER_HOST_CAPABILITIES.get(host_kind)
    if cap is None:
        return "restricted_builtin_only"
    if worker_configured and cap.cli_worker_boundary == "ephemeral_task_worker":
        return "ephemeral_task_worker"
    if cap.in_container_arbitrary_cli_allowed and cap.landlock_fs_confinement:
        return "ephemeral_task_worker"
    return "restricted_builtin_only"


def resolve_cli_worker_job_mode(host_kind: str) -> str:
    """Return declarative ephemeral CLI worker job substrate for `host_kind`."""
    cap = BROWSER_HOST_CAPABILITIES.get(host_kind)
    if cap is None:
        return "unsupported"
    return cap.cli_worker_job_mode


_V2_DEFAULTS = {
    "version": 1,
    "boundary": "isolated_browser",
    "chromium_sandbox": True,
    "browser_start_verified": False,
    "runtime_uid_verified": False,
    "lifecycle_verified": False,
}


def _execution_ready(ready: dict, version: int, host: str) -> bool:
    capability = get_host_capability(host)
    if capability is None:
        return False
    if version == 1:
        return (
            capability.v1_legacy_qualified
            and all(ready[key] is True for key in _GATES)
            and all(
                key not in ready or (type(ready[key]) is type(value) and ready[key] == value)
                for key, value in _V2_DEFAULTS.items()
            )
        )
    return (
        capability.execution_qualified
        and ready.get("version") == 2
        and type(ready.get("version")) is int
        and ready.get("boundary") == "shared_owner_container"
        and ready.get("chromium_sandbox") is capability.chromium_internal_sandbox
        and all(
            ready[key] is False
            for key in ("isolated", "direct_egress_denied", "private_access_denied")
        )
        and all(
            ready.get(key) is True
            for key in (
                "browser_start_verified",
                "runtime_uid_verified",
                "lifecycle_verified",
                "broker_bridge_verified",
                "ephemeral_bridge_verified",
                "model_transport_verified",
            )
        )
    )


def validate_qualification(
    value: object, *, image_digest: str, source_revision: str
) -> dict[str, Any]:
    """Check a reviewed statement against the selected image, never a tag."""
    if not isinstance(value, dict) or set(value) - {"public_policy"} != {
        "version",
        "host_kind",
        "source_revision",
        "image_tag",
        "evidence_sha256",
        "public_policy_sha256",
        "readiness",
    }:
        raise ValueError("invalid Browser qualification")
    if type(value["version"]) is not int or value["version"] not in {1, 2}:
        raise ValueError("unsupported Browser qualification")
    host = value["host_kind"]
    capability = get_host_capability(host) if isinstance(host, str) else None
    if capability is None:
        raise ValueError("unqualified Browser host")
    source = value["source_revision"]
    if not isinstance(source, str) or not re.fullmatch(r"[a-f0-9]{40}", source):
        raise ValueError("Browser qualification requires source provenance")
    if source != source_revision or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_digest):
        raise ValueError("Browser qualification image provenance changed")
    for key, pattern in (
        ("image_tag", r"[A-Za-z0-9_.+-]{1,128}"),
        ("evidence_sha256", r"[a-f0-9]{64}"),
        ("public_policy_sha256", r"[a-f0-9]{64}"),
    ):
        if not isinstance(value[key], str) or not re.fullmatch(pattern, value[key]):
            raise ValueError("invalid Browser qualification evidence")
    ready = value["readiness"]
    required = _GATES | {
        "cloud",
        "component_digest",
        "model_name",
        "model_transport",
    }
    credential_gates = {
        "credential_entry_verified",
        "credential_cleanup_verified",
        "credential_isolation_verified",
    }
    if (
        not isinstance(ready, dict)
        or not required <= set(ready) <= required | set(_V2_DEFAULTS) | credential_gates
        or (value["version"] == 2 and set(ready) - credential_gates != required | set(_V2_DEFAULTS))
    ):
        raise ValueError("invalid Browser readiness evidence")
    if credential_gates & set(ready):
        if not credential_gates <= set(ready) or any(
            type(ready[name]) is not bool for name in credential_gates
        ):
            raise ValueError("incomplete Browser credential qualification")
        if any(ready[name] for name in credential_gates) and not (
            all(ready[name] for name in credential_gates)
            and (ready.get("chromium_sandbox") is True or host == "gcp_ace")
        ):
            raise ValueError("unqualified Browser credential execution")
    if (
        not _execution_ready(ready, value["version"], host)
        or ready["cloud"] != capability.provider
        or ready["component_digest"] != image_digest
    ):
        raise ValueError("Browser execution or image is not qualified")
    for key in ("model_name", "model_transport"):
        text = ready[key]
        if (
            not isinstance(text, str)
            or not 1 <= len(text) <= (128 if key == "model_name" else 256)
            or any(ord(char) < 33 for char in text)
        ):
            raise ValueError("Browser model transport is not qualified")
    if len(json.dumps(value).encode()) > MAX_QUALIFICATION_BYTES:
        raise ValueError("Browser qualification exceeds its bound")
    if "public_policy" in value:
        policy = value["public_policy"]
        digest_policy = dict(policy) if isinstance(policy, dict) else {}
        if digest_policy.get("interactive_origins") == []:
            digest_policy.pop("interactive_origins")
        if digest_policy.get("open_public_web") is False:
            digest_policy.pop("open_public_web")
        open_public_web = policy.get("open_public_web", False) if isinstance(policy, dict) else None
        list_keys = ("page_urls", "static_prefixes", "interactive_origins")
        if (
            not isinstance(policy, dict)
            or set(policy) - {"interactive_origins", "open_public_web"}
            != {"page_urls", "static_prefixes"}
            or type(open_public_web) is not bool
            or (open_public_web and (value["version"] != 2 or host != "gcp_ace"))
            or any(key in policy and not isinstance(policy[key], list) for key in list_keys)
            or not (0 if open_public_web else 1) <= len(policy["page_urls"]) <= 128
            or len(policy["static_prefixes"]) > 32
            or len(policy.get("interactive_origins", [])) > 20
            or (policy.get("interactive_origins") and value["version"] != 2)
            or any(
                not isinstance(url, str) or not 1 <= len(url) <= 4096
                for key in list_keys
                for url in policy.get(key, ())
            )
            or hashlib.sha256(
                json.dumps(digest_policy, sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()
            != value["public_policy_sha256"]
        ):
            raise ValueError("Browser public policy offer changed")
    return value


def qualification_from_receipt(
    raw: bytes, *, expected_sha256: str, image_digest: str, source_revision: str
) -> dict[str, Any]:
    """Verify reviewed receipt bytes before projecting their release statement.

    The receipt is a bounded, sanitized probe summary reviewed with the source.
    The caller supplies its reviewed checksum; build output cannot substitute a
    differently measured image or claim qualification from a shaped hash alone.
    """
    if not raw or len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != expected_sha256:
        raise ValueError("Browser qualification receipt changed")
    receipt = json.loads(raw)
    if not isinstance(receipt, dict) or set(receipt) != {"qualification"}:
        raise ValueError("invalid Browser qualification receipt")
    value = receipt["qualification"]
    if not isinstance(value, dict) or "evidence_sha256" in value:
        raise ValueError("invalid Browser qualification receipt statement")
    return validate_qualification(
        {**value, "evidence_sha256": expected_sha256},
        image_digest=image_digest,
        source_revision=source_revision,
    )


def qualification_environment(
    qualification: dict[str, Any] | None, *, image_digest: str, host_kind: str
) -> dict[str, str]:
    """Only image evidence; never an enable flag or destination configuration."""
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image_digest):
        raise ValueError("Browser qualification requires an immutable image")
    environment = {"HUSSH_POD_INSTALLED_IMAGE_DIGEST": image_digest}
    if qualification is None:
        return environment
    qualified = validate_qualification(
        qualification,
        image_digest=image_digest,
        source_revision=qualification.get("source_revision", ""),
    )
    if qualified["host_kind"] != host_kind:
        raise ValueError("Browser qualification does not match the target host")
    return {
        **environment,
        "HUSSH_BROWSER_QUALIFICATION_JSON": json.dumps(
            qualified, separators=(",", ":"), sort_keys=True
        ),
    }
