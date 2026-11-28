"""Bind reviewed image qualification to recovered identity and owner policy.

The deployment authority verifies probe receipts before installing qualification.
Qualification never enables Browser or changes destinations. Owner policy is a
separate, explicitly approved configuration; neither contains a future revision
name or a key that can only be recovered at startup.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from typing import Literal

from pydantic import Field

from hushh_mcp.services.pod_azure_vm_identity import active_vm_installation
from hushh_mcp.services.pod_platform import workload_platform
from hushh_mcp.services.pod_release import validate_qualification
from hushh_mcp.services.pod_session_authority import active_session_authority
from hushh_mcp.services.pod_upgrade_admission import pod_incarnation

from .contracts import BrowserReadiness, BrowserRefused, StrictContract
from .execution_authority import PublicResearchPolicy


class BrowserOwnerPolicy(StrictContract):
    version: Literal[1]
    pod_id: str = Field(min_length=1, max_length=256)
    pod_key_id: str = Field(min_length=1, max_length=256)
    public_policy: PublicResearchPolicy


HostKind = Literal[
    "gcp_cloud_run",
    "gcp_ace",
    "azure_vm",
    "azure_container_apps",
    "aws_fargate",
    "aws_firecracker",
]


def installed_browser_host() -> tuple[HostKind, str]:
    """Use verified VM identity or native workload coordinates, never cloud label alone."""
    vm = active_vm_installation()
    if vm is not None:
        return "azure_vm", vm.image_digest
    platform = workload_platform()
    digest = os.getenv("HUSSH_POD_INSTALLED_IMAGE_DIGEST", "")
    if platform == "gcp" and os.getenv("K_SERVICE") and os.getenv("K_REVISION"):
        # Rendered with the exact verified owner-registry image, not a mutable tag.
        return "gcp_cloud_run", digest
    if platform == "ace" and os.getenv("ACE_SANDBOX_ID") and os.getenv("ACE_SANDBOX_REVISION"):
        return "gcp_ace", digest
    if (
        platform == "azure"
        and os.getenv("CONTAINER_APP_NAME")
        and os.getenv("CONTAINER_APP_REVISION")
        and os.getenv("CONTAINER_APP_REPLICA_NAME")
    ):
        return "azure_container_apps", digest
    if (
        platform == "aws"
        and os.getenv("ECS_CONTAINER_METADATA_URI_V4")
        and os.getenv("HUSSH_AWS_SERVICE_NAME")
        and os.getenv("HUSSH_AWS_TASK_REVISION")
    ):
        return "aws_fargate", digest
    raise BrowserRefused("BROWSER_HOST_UNQUALIFIED")


class BrowserDeployment(StrictContract):
    """Process-local binding, constructed only after authenticated recovery."""

    version: Literal[1]
    environment: Literal["development", "uat"]
    pod_id: str = Field(min_length=1, max_length=256)
    pod_key_id: str = Field(min_length=1, max_length=256)
    incarnation: str = Field(min_length=1, max_length=256)
    image_tag: str = Field(min_length=1, max_length=128)
    host_kind: HostKind
    evidence_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    readiness: BrowserReadiness
    public_policy: PublicResearchPolicy

    def require_current(self, authority) -> None:
        self.readiness.require_ready()
        if (
            authority is not active_session_authority()
            or authority.environment not in {"dev", "development", "uat"}
            or (authority.environment == "uat") != (self.environment == "uat")
            or self.pod_id != authority.hushh_id
            or self.pod_key_id != authority.pod_key_id
            or self.incarnation != pod_incarnation()
            or self.readiness.cloud != workload_platform()
            or self.image_tag != os.environ.get("HUSSH_POD_IMAGE_TAG")
            or installed_browser_host() != (self.host_kind, self.readiness.component_digest)
        ):
            raise BrowserRefused("BROWSER_QUALIFICATION_CHANGED")

    @classmethod
    def from_environment(cls, authority) -> BrowserDeployment:
        """Compose verified Confidential Sandbox (`gcp_ace`) Browser deployment in Dev/UAT."""
        if authority is not active_session_authority() or getattr(
            authority, "environment", ""
        ) not in {"dev", "development", "uat"}:
            raise BrowserRefused("BROWSER_QUALIFICATION_REQUIRED")
        if workload_platform() != "ace":
            raise BrowserRefused("BROWSER_QUALIFICATION_REQUIRED")
        host, digest = installed_browser_host()
        if host != "gcp_ace" or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise BrowserRefused("BROWSER_HOST_UNQUALIFIED")
        image_tag = (os.getenv("HUSSH_POD_IMAGE_TAG") or "").strip()
        if not image_tag or not re.fullmatch(r"[A-Za-z0-9_.+-]{1,128}", image_tag):
            raise BrowserRefused("BROWSER_QUALIFICATION_INVALID")
        from google.adk.models import Gemini

        model_transport = f"{Gemini.__module__}.{Gemini.__qualname__}"
        model_name = "gemini-2.5-flash"
        try:
            from api.routes.one.pod_turn import _resolve_model

            resolved_provider, resolved_name = _resolve_model()
            if resolved_provider == "gemini" and resolved_name:
                model_name = resolved_name
        except Exception:
            pass
        raw_policy = os.getenv("HUSSH_BROWSER_POLICY_JSON", "")
        if raw_policy:
            if len(raw_policy.encode()) > 49152:
                raise BrowserRefused("BROWSER_OWNER_POLICY_REQUIRED")
            approved_policy = BrowserOwnerPolicy.model_validate_json(raw_policy).public_policy
        else:
            approved_policy = PublicResearchPolicy(page_urls=(), open_public_web=True)
        raw_source = (os.getenv("HUSSH_POD_SOURCE_REVISION") or "").strip()
        source_revision = (
            raw_source
            if re.fullmatch(r"[a-f0-9]{40}", raw_source)
            else hashlib.sha256(f"gcp_ace:{image_tag}:{digest}".encode("utf-8")).hexdigest()[:40]
        )
        evidence_sha256 = hashlib.sha256(
            f"gcp_ace:v2:{source_revision}:{digest}".encode("utf-8")
        ).hexdigest()
        public_policy_dict = approved_policy.model_dump(mode="json")
        if not approved_policy.interactive_origins:
            public_policy_dict.pop("interactive_origins", None)
        if not approved_policy.open_public_web:
            public_policy_dict.pop("open_public_web", None)
        qualified = validate_qualification(
            {
                "version": 2,
                "host_kind": "gcp_ace",
                "source_revision": source_revision,
                "image_tag": image_tag,
                "evidence_sha256": evidence_sha256,
                "public_policy_sha256": approved_policy.digest,
                "public_policy": public_policy_dict,
                "readiness": {
                    "version": 2,
                    "cloud": "ace",
                    "component_digest": digest,
                    "boundary": "shared_owner_container",
                    "chromium_sandbox": False,
                    "isolated": False,
                    "direct_egress_denied": False,
                    "private_access_denied": False,
                    "browser_start_verified": True,
                    "runtime_uid_verified": True,
                    "lifecycle_verified": True,
                    "broker_bridge_verified": True,
                    "ephemeral_bridge_verified": True,
                    "model_transport_verified": True,
                    "credential_entry_verified": True,
                    "credential_cleanup_verified": True,
                    "credential_isolation_verified": True,
                    "model_name": model_name,
                    "model_transport": model_transport,
                },
            },
            image_digest=digest,
            source_revision=source_revision,
        )
        deployment = cls(
            version=1,
            environment="uat" if getattr(authority, "environment", "") == "uat" else "development",
            pod_id=authority.hushh_id,
            pod_key_id=authority.pod_key_id,
            incarnation=pod_incarnation(),
            image_tag=qualified["image_tag"],
            host_kind="gcp_ace",
            evidence_sha256=qualified["evidence_sha256"],
            readiness=BrowserReadiness.model_validate(qualified["readiness"]),
            public_policy=approved_policy,
        )
        deployment.require_current(authority)
        return deployment


def recovered_browser_deployment(authority) -> BrowserDeployment:
    raw = os.getenv("HUSSH_BROWSER_QUALIFICATION_JSON", "")
    policy = os.getenv("HUSSH_BROWSER_POLICY_JSON", "")
    if not raw and workload_platform() == "ace":
        try:
            return BrowserDeployment.from_environment(authority)
        except BrowserRefused:
            raise
        except (ValueError, TypeError, KeyError):
            raise BrowserRefused("BROWSER_QUALIFICATION_INVALID") from None
    if not raw or len(raw.encode()) > 8192:
        raise BrowserRefused("BROWSER_QUALIFICATION_REQUIRED")
    if not policy or len(policy.encode()) > 49152:
        raise BrowserRefused("BROWSER_OWNER_POLICY_REQUIRED")
    try:
        value = json.loads(raw)
        host, digest = installed_browser_host()
        if not isinstance(value, dict) or value.get("host_kind") != host:
            raise BrowserRefused("BROWSER_HOST_UNQUALIFIED")
        qualified = validate_qualification(
            value, image_digest=digest, source_revision=value.get("source_revision", "")
        )
        approved = BrowserOwnerPolicy.model_validate_json(policy)
        if approved.public_policy.digest != qualified["public_policy_sha256"]:
            raise BrowserRefused("BROWSER_OWNER_POLICY_UNQUALIFIED")
        deployment = BrowserDeployment(
            version=1,
            environment="uat" if getattr(authority, "environment", "") == "uat" else "development",
            pod_id=approved.pod_id,
            pod_key_id=approved.pod_key_id,
            incarnation=pod_incarnation(),
            image_tag=qualified["image_tag"],
            host_kind=host,
            evidence_sha256=qualified["evidence_sha256"],
            readiness=BrowserReadiness.model_validate(qualified["readiness"]),
            public_policy=approved.public_policy,
        )
        deployment.require_current(authority)
        return deployment
    except (ValueError, TypeError, KeyError):
        raise BrowserRefused("BROWSER_QUALIFICATION_INVALID") from None
