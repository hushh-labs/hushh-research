#!/usr/bin/env python3
"""Verify the currently serving Production revisions without changing them."""

from __future__ import annotations

import argparse
import base64
from collections.abc import Callable
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
from typing import Any
import urllib.error
import urllib.request

PROJECT = "hushh-pda"
REGION = "us-central1"
SERVICES = ("consent-protocol", "hushh-webapp")
REPOSITORY = "hushh-labs/hushh-research"
SERVICE_LABEL = "serving.knative.dev/service"
DEPLOYMENT_LABELS = {
    "deploy-env": "production",
    "deploy-source": "deploy-production",
}
PROVENANCE_ENV = {
    "HUSHH_DEPLOY_ENV": "deploy-env",
    "HUSHH_DEPLOY_SOURCE": "deploy-source",
    "HUSHH_DEPLOY_SHA": "deploy-sha",
}
SHA_PATTERN = re.compile(r"[0-9a-f]{40}\Z")
DIGEST_PATTERN = re.compile(r"sha256:[0-9a-f]{64}\Z")
REVISION_PATTERN = re.compile(r"[a-z][a-z0-9-]{0,62}\Z")
VERIFY_DEFAULTS = {
    "frontend_auth_domain_refresh": "false",
    "emergency_source_ref": "",
    "emergency_reason": "",
    "main_approval_sha": "",
    "restoration_validation_run": "",
    "restoration_activation_run_id": "",
    "restoration_activation_attempt": "",
    "scope": "auto",
    "run_predeploy_backup_job": "false",
    "enable_one_email_kyc": "false",
    "drive_live_mode": "preserve",
    "backend_image_source": "build-from-source",
    "phone_rollback_sha": "",
    "phone_rollback_qualification": "uat",
    "phone_phase": "standard",
    "phone_worker_stage_run_id": "",
    "phone_activation_run_id": "",
    "phone_schema_origin_run_id": "",
    "phone_schema_origin_attempt": "",
    "nearby_check_in_cohort": "all",
    "traffic_posture": "stage_dark",
    "promote_dark_train": "false",
}
DARK_STAGE_HOLD_PATH = (
    Path(__file__).resolve().parents[2] / "deploy" / "production-dark-stage-hold.json"
)
SANDBOX_RECONCILE_261219_OPERATION = "reconcile_sandbox_261219"
SANDBOX_ROLLBACK_261219_OPERATION = "rollback_sandbox_261219"
SANDBOX_RECONCILE_261219_SHA = "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52"
SANDBOX_RECONCILE_261219_POD_REPO = (
    "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod"
)
SANDBOX_RECONCILE_261219_POD_TAG = (
    "prod-a654071b0ca0bc48a19446cc2ccde48ae0ddbf52-53180473492-1"
)
SANDBOX_RECONCILE_261219_POD_DIGEST = (
    "sha256:a00e45ef8bd2c96104c516f82262ed21cff075fc4526d057e34289fa7ef2d4ad"
)
SANDBOX_RECONCILE_261219_EDGE_DIGEST = (
    "sha256:5e822d186950b7b890a487b3ef3362a57abb2dc4aa1bd7659f9e64dd2a579c0d"
)
SANDBOX_RECONCILE_261219_EDGE_ALLOWED_DIGESTS = frozenset(
    {
        SANDBOX_RECONCILE_261219_EDGE_DIGEST,
        SANDBOX_RECONCILE_261219_POD_DIGEST,
    }
)
SANDBOX_ROLLBACK_26125_EDGE_REVISION = "sandbox-edge-gateway-00044-tfq"
SANDBOX_ROLLBACK_26125_EDGE_DIGEST = (
    "sha256:2e963f22dc031a68a4aba12aa17d6cc465924975163ac72cb36f63a855843199"
)
SANDBOX_ROLLBACK_26125_POD_DIGEST = (
    "sha256:a854d4bc6c6bdb84b566629533f5735a4e138c951a7e41b391f367e7adcc93b5"
)
SANDBOX_EDGE_SERVICE = "sandbox-edge-gateway"
SANDBOX_CLUSTER = "hussh-one-sandbox-prod"
SANDBOX_AGENTS_NAMESPACE = "hussh-agents"
SANDBOX_SYSTEM_NAMESPACE = "hussh-sandbox-system"
SANDBOX_TEMPLATE_NAME = "hussh-one-sandbox-v1"
SANDBOX_WARM_POOL_NAME = "hussh-one-warm-pool"
SANDBOX_SENTINEL_NAME = "sentinel-egress-proxy"
SENTINEL_DISCOVERY_REPLICAS_ANNOTATION = "hussh.ai/sentinel-discovery-replicas"
CLAIM_UID_LABEL = "agents.x-k8s.io/claim-uid"
POOL_TEMPLATE_LABEL = "hussh.ai/pool"
K8S_SANDBOX_TEMPLATE_PATH = (
    f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{SANDBOX_AGENTS_NAMESPACE}"
    f"/sandboxtemplates/{SANDBOX_TEMPLATE_NAME}"
)
K8S_SANDBOX_WARM_POOL_PATH = (
    f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{SANDBOX_AGENTS_NAMESPACE}"
    f"/sandboxwarmpools/{SANDBOX_WARM_POOL_NAME}"
)
K8S_AGENTS_PODS_PATH = f"/api/v1/namespaces/{SANDBOX_AGENTS_NAMESPACE}/pods"
K8S_SENTINEL_DEPLOYMENT_PATH = (
    f"/apis/apps/v1/namespaces/{SANDBOX_SYSTEM_NAMESPACE}"
    f"/deployments/{SANDBOX_SENTINEL_NAME}"
)
K8S_SENTINEL_SERVICE_PATH = (
    f"/api/v1/namespaces/{SANDBOX_SYSTEM_NAMESPACE}/services/{SANDBOX_SENTINEL_NAME}"
)
K8S_SENTINEL_HPA_PATH = (
    f"/apis/autoscaling/v2/namespaces/{SANDBOX_SYSTEM_NAMESPACE}"
    f"/horizontalpodautoscalers/{SANDBOX_SENTINEL_NAME}"
)
K8S_SENTINEL_PDB_PATH = (
    f"/apis/policy/v1/namespaces/{SANDBOX_SYSTEM_NAMESPACE}"
    f"/poddisruptionbudgets/{SANDBOX_SENTINEL_NAME}"
)
K8S_ALLOWED_PATHS = frozenset(
    {
        K8S_SANDBOX_TEMPLATE_PATH,
        K8S_SANDBOX_WARM_POOL_PATH,
        K8S_AGENTS_PODS_PATH,
        K8S_SENTINEL_DEPLOYMENT_PATH,
        K8S_SENTINEL_SERVICE_PATH,
        K8S_SENTINEL_HPA_PATH,
        K8S_SENTINEL_PDB_PATH,
    }
)
FORBIDDEN_SNAPSHOT_KINDS = frozenset({"Secret", "SandboxClaim"})
OCI_INDEX_MEDIA_TYPES = frozenset(
    {
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
    }
)
OCI_IMAGE_MANIFEST_MEDIA_TYPES = frozenset(
    {
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    }
)
OCI_MANIFEST_ACCEPT = ", ".join(
    (
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    )
)
SANDBOX_TEMPLATE_IMAGE_TAG_ENV = "HUSSH_POD_IMAGE_TAG"
ENV_NAME_PATTERN = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}\Z")
RESOURCE_QUANTITY_PATTERN = re.compile(
    r"[0-9]+(?:\.[0-9]+)?(?:m|Ki|Mi|Gi|Ti|K|M|G|T)?\Z"
)
TRAFFIC_TAG_PATTERN = re.compile(r"[a-z0-9][a-z0-9-]{0,62}\Z")
SNAPSHOT_LEAK_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ipv4", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
    (
        "url_or_host",
        re.compile(
            r"https?://|\.(?:pkg\.dev|run\.app|gserviceaccount\.com|svc\.cluster\.local|googleapis\.com|hussh\.si|hussh\.ai|hushh\.ai|hushh\.si)\b|\bgcr\.io\b",
            re.IGNORECASE,
        ),
    ),
    ("email_or_at", re.compile(r"@")),
    (
        "certificate_or_key",
        re.compile(
            r"BEGIN\s+(?:[A-Z ]+)?(?:CERTIFICATE|PRIVATE KEY|PUBLIC KEY)|LS0tLS1|\bMII[A-Za-z0-9+/]{24,}={0,2}",
            re.IGNORECASE,
        ),
    ),
)


class VerificationError(ValueError):
    """A closed, content-free reason the live serving state is not qualified."""


def load_dark_stage_hold(path: Path = DARK_STAGE_HOLD_PATH) -> dict[str, Any]:
    """Read the checked-in dark-stage hold state without trusting external state."""
    if not path.exists():
        raise VerificationError("dark_stage_hold_missing")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise VerificationError("dark_stage_hold_invalid") from error
    if not isinstance(payload, dict) or not isinstance(payload.get("active"), bool):
        raise VerificationError("dark_stage_hold_invalid")
    return payload


def validate_dispatch(
    inputs: dict[str, str],
    *,
    event_name: str,
    ref: str,
    repository: str,
    hold_path: Path = DARK_STAGE_HOLD_PATH,
) -> str:
    """Fail closed before credentials; preserve deploy as the legacy default."""
    operation = inputs.get("operation") or "deploy"
    if operation not in {
        "maintenance_261219",
        "maintenance_preflight",
        "maintenance_continue",
        "maintenance_abort",
        "maintenance_resume",
        "maintenance_open",
        "maintenance_restored",
        "maintenance_refence",
        "deploy",
        "verify_current",
        "reconcile_fence_49081022416",
        SANDBOX_RECONCILE_261219_OPERATION,
        SANDBOX_ROLLBACK_261219_OPERATION,
    }:
        raise VerificationError("dispatch_operation_invalid")
    if event_name != "workflow_dispatch":
        raise VerificationError("dispatch_event_invalid")
    if ref != "refs/heads/main" or repository != REPOSITORY:
        raise VerificationError("dispatch_source_untrusted")
    if operation in {
        SANDBOX_RECONCILE_261219_OPERATION,
        SANDBOX_ROLLBACK_261219_OPERATION,
    }:
        prefix = (
            "sandbox_reconcile"
            if operation == SANDBOX_RECONCILE_261219_OPERATION
            else "sandbox_rollback"
        )
        expected_keys = {"operation", "sha", *VERIFY_DEFAULTS}
        if set(inputs) != expected_keys:
            raise VerificationError(f"{prefix}_inputs_invalid")
        if inputs.get("sha", "") != SANDBOX_RECONCILE_261219_SHA:
            raise VerificationError(f"{prefix}_sha_invalid")
        if any(inputs.get(name) != expected for name, expected in VERIFY_DEFAULTS.items()):
            raise VerificationError(f"{prefix}_inputs_invalid")
        return operation
    if operation in {"maintenance_abort", "maintenance_resume", "maintenance_open", "maintenance_restored", "maintenance_refence", "maintenance_preflight"}:
        if (os.environ.get("GITHUB_RUN_ATTEMPT") != "1"
                or not SHA_PATTERN.fullmatch(inputs.get("sha", ""))
                or any(inputs.get(k) != v for k, v in VERIFY_DEFAULTS.items())):
            raise VerificationError("maintenance_control_invalid")
        return operation
    if operation in {"maintenance_261219", "maintenance_continue"}:
        required = {
            **VERIFY_DEFAULTS,
            "scope": "all",
            "run_predeploy_backup_job": "true",
            "traffic_posture": "live",
            "promote_dark_train": "true",
            "drive_live_mode": "disable",
        }
        for field in ("phone_rollback_sha", "main_approval_sha"):
            if inputs.get(field) and SHA_PATTERN.fullmatch(inputs[field]):
                required[field] = inputs[field]
        if inputs.get("phone_rollback_qualification") == "main":
            required["phone_rollback_qualification"] = "main"
        if os.environ.get("GITHUB_RUN_ATTEMPT") != "1" or any(
            inputs.get(key) != value for key, value in required.items()
        ):
            raise VerificationError("maintenance_dispatch_invalid")
        operation = "deploy"
    if operation == "deploy":
        if not SHA_PATTERN.fullmatch(inputs.get("sha", "")):
            raise VerificationError("deployment_sha_invalid")
        posture = inputs.get("traffic_posture") or "stage_dark"
        promote_dark = inputs.get("promote_dark_train") or "false"
        if posture not in {"live", "stage_dark"}:
            raise VerificationError("dispatch_traffic_posture_invalid")
        if promote_dark not in {"false", "true"}:
            raise VerificationError("dispatch_promote_dark_train_invalid")
        if posture == "stage_dark" and promote_dark == "true":
            raise VerificationError("dark_stage_conflicting_posture")
        hold = load_dark_stage_hold(hold_path)
        if posture == "live":
            isolated_hotfix = bool(inputs.get("emergency_source_ref", "").strip()) and bool(
                inputs.get("emergency_reason", "").strip()
            )
            restoration = bool(inputs.get("restoration_validation_run", "").strip())
            if hold.get("active") is True:
                if not isolated_hotfix or promote_dark == "true":
                    guidance = str(hold.get("guidance") or "").strip()
                    if guidance:
                        print(guidance, file=sys.stderr)
                    raise VerificationError("dark_stage_hold_active")
            elif not isolated_hotfix and not restoration and promote_dark != "true":
                raise VerificationError("dark_stage_promotion_required")
        return operation

    expected_keys = {"operation", "sha", *VERIFY_DEFAULTS}
    if set(inputs) != expected_keys:
        raise VerificationError("verification_inputs_invalid")
    if inputs.get("sha", "") != "":
        raise VerificationError("verification_inputs_invalid")
    if any(inputs.get(name) != expected for name, expected in VERIFY_DEFAULTS.items()):
        raise VerificationError("verification_inputs_invalid")
    return operation


def _object(value: Any, category: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise VerificationError(category)
    return value


def _read_gcloud_json(resource: str, name: str) -> dict[str, Any]:
    if resource == "services":
        if name not in SERVICES:
            raise VerificationError("unapproved_service")
        args = ["run", "services", "describe", name]
    elif resource == "revisions":
        if not any(name.startswith(f"{service}-") for service in SERVICES):
            raise VerificationError("unapproved_revision")
        if not REVISION_PATTERN.fullmatch(name):
            raise VerificationError("invalid_revision_name")
        args = ["run", "revisions", "describe", name]
    else:
        raise VerificationError("unapproved_resource_type")

    command = [
        "gcloud",
        *args,
        f"--project={PROJECT}",
        f"--region={REGION}",
        "--format=json",
        "--quiet",
    ]
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError("cloud_run_read_unavailable") from error
    if result.returncode != 0:
        raise VerificationError("cloud_run_read_failed")
    try:
        return _object(json.loads(result.stdout), "cloud_run_response_invalid")
    except (json.JSONDecodeError, TypeError) as error:
        raise VerificationError("cloud_run_response_invalid") from error


def _service_revision(service: str, payload: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    metadata = _object(payload.get("metadata"), "service_identity_missing")
    status = _object(payload.get("status"), "service_status_missing")
    if metadata.get("name") != service:
        raise VerificationError("service_identity_mismatch")
    traffic = status.get("traffic")
    if not isinstance(traffic, list):
        raise VerificationError("serving_traffic_missing")
    active: list[dict[str, Any]] = []
    for row_value in traffic:
        row = _object(row_value, "serving_traffic_invalid")
        if "percent" not in row:
            # Cloud Run omits "percent" on 0%-traffic tag-only entries (e.g. stage).
            percent = 0
        else:
            percent = row["percent"]
            if type(percent) is not int or not 0 <= percent <= 100:
                raise VerificationError("serving_traffic_invalid")
        if percent > 0:
            active.append(row)
    if len(active) != 1 or active[0].get("percent") != 100:
        raise VerificationError("serving_traffic_not_exclusive")
    revision = active[0].get("revisionName")
    if not isinstance(revision, str) or not REVISION_PATTERN.fullmatch(revision):
        raise VerificationError("serving_revision_unresolved")
    if not revision.startswith(f"{service}-"):
        raise VerificationError("serving_revision_service_mismatch")
    return revision, metadata


def _safe_config(payload: dict[str, Any]) -> dict[str, Any]:
    spec = _object(payload.get("spec"), "revision_config_missing")
    containers = spec.get("containers")
    if not isinstance(containers, list) or not containers:
        raise VerificationError("revision_container_config_missing")
    safe_containers = []
    for item_value in containers:
        item = _object(item_value, "revision_container_config_invalid")
        safe_containers.append(
            {
                key: item[key]
                for key in (
                    "name",
                    "resources",
                    "ports",
                    "startupProbe",
                    "livenessProbe",
                )
                if key in item
            }
        )
    safe = {
        key: spec[key]
        for key in (
            "serviceAccountName",
            "containerConcurrency",
            "timeoutSeconds",
            "scaling",
            "vpcAccess",
            "executionEnvironment",
            "cpuIdle",
            "startupCpuBoost",
        )
        if key in spec
    }
    safe["containers"] = safe_containers
    return safe


def _config_fingerprint(service_payload: dict[str, Any], revision_payload: dict[str, Any]) -> str:
    service_spec = _object(service_payload.get("spec"), "service_config_missing")
    template = _object(service_spec.get("template"), "service_template_missing")
    template_spec = _object(template.get("spec"), "service_template_config_missing")
    canonical = json.dumps(
        {
            "service_template": _safe_config({"spec": template_spec}),
            "serving_revision": _safe_config(revision_payload),
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _provenance_env(revision_payload: dict[str, Any], labels: dict[str, Any]) -> str:
    spec = _object(revision_payload.get("spec"), "revision_config_missing")
    containers = spec.get("containers")
    if not isinstance(containers, list):
        raise VerificationError("revision_provenance_missing")
    observed: dict[str, str] = {}
    for container_value in containers:
        container = _object(container_value, "revision_container_config_invalid")
        entries = container.get("env") or []
        if not isinstance(entries, list):
            raise VerificationError("revision_provenance_invalid")
        for entry_value in entries:
            entry = _object(entry_value, "revision_provenance_invalid")
            name = entry.get("name")
            if name not in PROVENANCE_ENV:
                continue
            value = entry.get("value")
            if not isinstance(value, str) or name in observed:
                raise VerificationError("revision_provenance_invalid")
            observed[name] = value

    for env_name, label_name in PROVENANCE_ENV.items():
        label_value = labels.get(label_name)
        if not isinstance(label_value, str) or observed.get(env_name) != label_value:
            raise VerificationError("revision_provenance_mismatch")
    source = labels.get("deploy-sha")
    if not isinstance(source, str) or not SHA_PATTERN.fullmatch(source):
        raise VerificationError("revision_source_sha_invalid")
    return source


def _serving_entry(service: str) -> dict[str, Any]:
    service_payload = _read_gcloud_json("services", service)
    revision_name, service_metadata = _service_revision(service, service_payload)
    revision_payload = _read_gcloud_json("revisions", revision_name)
    revision_metadata = _object(revision_payload.get("metadata"), "revision_identity_missing")
    revision_status = _object(revision_payload.get("status"), "revision_status_missing")
    labels = _object(revision_metadata.get("labels"), "revision_provenance_missing")
    conditions = revision_status.get("conditions")
    if not isinstance(conditions, list) or not any(
        isinstance(condition, dict)
        and condition.get("type") == "Ready"
        and str(condition.get("status", "")).lower() == "true"
        for condition in conditions
    ):
        raise VerificationError("serving_revision_not_ready")
    if revision_metadata.get("name") != revision_name:
        raise VerificationError("serving_revision_identity_mismatch")
    if labels.get(SERVICE_LABEL) != service:
        raise VerificationError("serving_revision_service_mismatch")
    for label, expected in DEPLOYMENT_LABELS.items():
        if labels.get(label) != expected:
            raise VerificationError("revision_deployment_source_mismatch")
    source_sha = _provenance_env(revision_payload, labels)
    image_digest = str(revision_status.get("imageDigest") or "").rsplit("@", 1)[-1]
    if not DIGEST_PATTERN.fullmatch(image_digest):
        raise VerificationError("serving_image_digest_invalid")

    service_uid = service_metadata.get("uid")
    service_generation = service_metadata.get("generation")
    revision_uid = revision_metadata.get("uid")
    if (
        not isinstance(service_uid, str)
        or not service_uid
        or type(service_generation) is not int
        or service_generation < 1
        or not isinstance(revision_uid, str)
        or not revision_uid
    ):
        raise VerificationError("serving_resource_identity_missing")
    created_candidate = (service_payload.get("status") or {}).get(
        "latestCreatedRevisionName"
    )
    if created_candidate is not None and not isinstance(created_candidate, str):
        raise VerificationError("latest_created_revision_invalid")
    if created_candidate and not REVISION_PATTERN.fullmatch(created_candidate):
        raise VerificationError("latest_created_revision_invalid")
    candidate_warning = (
        created_candidate if created_candidate and created_candidate != revision_name else ""
    )

    return {
        "service": service,
        "service_uid": service_uid,
        "service_generation": service_generation,
        "traffic_percent": 100,
        "serving_revision": revision_name,
        "serving_revision_uid": revision_uid,
        "ready": True,
        "image_digest": image_digest,
        "app_source_sha": source_sha,
        "configuration_fingerprint": _config_fingerprint(
            service_payload, revision_payload
        ),
        "non_serving_candidate_revision": candidate_warning,
    }


def capture_snapshot() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "project": PROJECT,
        "region": REGION,
        "services": [_serving_entry(service) for service in SERVICES],
    }


def _read_artifact_image_digest(image_ref: str) -> str:
    allowed_refs = {
        f"{SANDBOX_RECONCILE_261219_POD_REPO}:{SANDBOX_RECONCILE_261219_POD_TAG}",
        f"{SANDBOX_RECONCILE_261219_POD_REPO}@{SANDBOX_ROLLBACK_26125_POD_DIGEST}",
    }
    if image_ref not in allowed_refs:
        raise VerificationError("unapproved_artifact_image")
    command = [
        "gcloud",
        "artifacts",
        "docker",
        "images",
        "describe",
        image_ref,
        f"--project={PROJECT}",
        "--format=json",
        "--quiet",
    ]
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError("artifact_image_read_unavailable") from error
    if result.returncode != 0:
        raise VerificationError("sandbox_reconcile_pod_image_missing")
    try:
        payload = _object(json.loads(result.stdout), "artifact_image_response_invalid")
    except (json.JSONDecodeError, TypeError) as error:
        raise VerificationError("artifact_image_response_invalid") from error
    summary = _object(payload.get("image_summary"), "artifact_image_response_invalid")
    digest = summary.get("digest")
    if not isinstance(digest, str) or not DIGEST_PATTERN.fullmatch(digest):
        raise VerificationError("artifact_image_digest_invalid")
    return digest


def _fetch_artifact_manifest_json(
    repo: str, digest: str, *, token: str
) -> tuple[dict[str, Any], str]:
    if repo != SANDBOX_RECONCILE_261219_POD_REPO:
        raise VerificationError("unapproved_artifact_image")
    if not DIGEST_PATTERN.fullmatch(digest):
        raise VerificationError("artifact_image_digest_invalid")
    if not token:
        raise VerificationError("artifact_manifest_unavailable")
    registry, repository = repo.split("/", 1)
    request = urllib.request.Request(
        f"https://{registry}/v2/{repository}/manifests/{digest}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": OCI_MANIFEST_ACCEPT,
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            raw_bytes = response.read()
            content_type = (
                (response.headers.get("Content-Type") or "")
                .split(";", 1)[0]
                .strip()
                .lower()
            )
    except (urllib.error.HTTPError, urllib.error.URLError, OSError, ssl.SSLError) as error:
        raise VerificationError("artifact_manifest_unavailable") from error
    actual_digest = f"sha256:{hashlib.sha256(raw_bytes).hexdigest()}"
    if actual_digest != digest:
        raise VerificationError("artifact_manifest_digest_mismatch")
    try:
        payload = _object(
            json.loads(raw_bytes.decode("utf-8")), "artifact_manifest_invalid"
        )
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError) as error:
        raise VerificationError("artifact_manifest_invalid") from error
    return payload, content_type


def _extract_amd64_child_manifest_digest(
    digest: str, payload: dict[str, Any], content_type: str
) -> str | None:
    media_type = (
        str(payload.get("mediaType") or content_type or "")
        .split(";", 1)[0]
        .strip()
        .lower()
    )
    if media_type in OCI_INDEX_MEDIA_TYPES or "manifests" in payload:
        manifests = payload.get("manifests")
        if not isinstance(manifests, list) or not manifests:
            return None
        amd64_digests: set[str] = set()
        for entry in manifests:
            if not isinstance(entry, dict):
                continue
            annotations = entry.get("annotations")
            if (
                isinstance(annotations, dict)
                and annotations.get("vnd.docker.reference.type")
                == "attestation-manifest"
            ):
                continue
            entry_media_type = (
                str(entry.get("mediaType") or "").split(";", 1)[0].strip().lower()
            )
            if entry_media_type and entry_media_type not in OCI_IMAGE_MANIFEST_MEDIA_TYPES:
                continue
            platform = entry.get("platform")
            if not isinstance(platform, dict):
                continue
            if (
                platform.get("os") != "linux"
                or platform.get("architecture") != "amd64"
                or platform.get("variant")
            ):
                continue
            child_digest = entry.get("digest")
            if isinstance(child_digest, str) and DIGEST_PATTERN.fullmatch(child_digest):
                amd64_digests.add(child_digest)
        if len(amd64_digests) != 1:
            return None
        return next(iter(amd64_digests))
    if (
        media_type in OCI_IMAGE_MANIFEST_MEDIA_TYPES
        and isinstance(payload.get("config"), dict)
        and isinstance(payload.get("layers"), list)
        and DIGEST_PATTERN.fullmatch(digest)
    ):
        return digest
    return None


def _resolve_artifact_amd64_manifest_digest(
    repo: str,
    digest: str,
    *,
    token: str,
    cache: dict[str, str | None],
) -> str | None:
    if digest in cache:
        return cache[digest]
    try:
        payload, content_type = _fetch_artifact_manifest_json(
            repo, digest, token=token
        )
    except VerificationError:
        cache[digest] = None
        return None
    resolved = _extract_amd64_child_manifest_digest(digest, payload, content_type)
    cache[digest] = resolved
    return resolved


def _pod_runtime_digest_matches_target(
    observed_digest: str,
    *,
    expected_pod_digest: str,
    allowed_runtime_digests: frozenset[str],
    token: str,
    amd64_cache: dict[str, str | None],
) -> bool:
    if observed_digest in allowed_runtime_digests:
        return True
    expected_amd64 = _resolve_artifact_amd64_manifest_digest(
        SANDBOX_RECONCILE_261219_POD_REPO,
        expected_pod_digest,
        token=token,
        cache=amd64_cache,
    )
    if expected_amd64 is None:
        return False
    if observed_digest == expected_amd64:
        return True
    observed_amd64 = _resolve_artifact_amd64_manifest_digest(
        SANDBOX_RECONCILE_261219_POD_REPO,
        observed_digest,
        token=token,
        cache=amd64_cache,
    )
    return observed_amd64 is not None and observed_amd64 == expected_amd64


def _read_sandbox_edge_gcloud_json(resource: str, name: str) -> dict[str, Any]:
    if resource == "services":
        if name != SANDBOX_EDGE_SERVICE:
            raise VerificationError("unapproved_service")
        args = ["run", "services", "describe", name]
    elif resource == "revisions":
        if not name.startswith(f"{SANDBOX_EDGE_SERVICE}-"):
            raise VerificationError("unapproved_revision")
        if not REVISION_PATTERN.fullmatch(name):
            raise VerificationError("invalid_revision_name")
        args = ["run", "revisions", "describe", name]
    else:
        raise VerificationError("unapproved_resource_type")

    command = [
        "gcloud",
        *args,
        f"--project={PROJECT}",
        f"--region={REGION}",
        "--format=json",
        "--quiet",
    ]
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError("cloud_run_read_unavailable") from error
    if result.returncode != 0:
        raise VerificationError("cloud_run_read_failed")
    try:
        return _object(json.loads(result.stdout), "cloud_run_response_invalid")
    except (json.JSONDecodeError, TypeError) as error:
        raise VerificationError("cloud_run_response_invalid") from error


def _resolve_gcp_access_token() -> str:
    env_token = os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN", "").strip()
    if env_token:
        return env_token
    for subcommand in (
        ["gcloud", "auth", "print-access-token", "--quiet"],
        ["gcloud", "auth", "application-default", "print-access-token", "--quiet"],
    ):
        try:
            result = subprocess.run(
                subcommand,
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        token = result.stdout.strip()
        if result.returncode == 0 and token:
            return token
    raise VerificationError("gke_auth_unavailable")


def _gke_cluster_connection() -> tuple[str, str, str]:
    command = [
        "gcloud",
        "container",
        "clusters",
        "describe",
        SANDBOX_CLUSTER,
        f"--region={REGION}",
        f"--project={PROJECT}",
        "--format=json",
        "--quiet",
    ]
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError("gke_cluster_read_unavailable") from error
    if result.returncode != 0:
        raise VerificationError("gke_cluster_read_failed")
    try:
        payload = _object(json.loads(result.stdout), "gke_cluster_response_invalid")
    except (json.JSONDecodeError, TypeError) as error:
        raise VerificationError("gke_cluster_response_invalid") from error
    endpoint = payload.get("endpoint")
    master_auth = _object(payload.get("masterAuth"), "gke_cluster_response_invalid")
    ca_b64 = master_auth.get("clusterCaCertificate")
    if (
        not isinstance(endpoint, str)
        or not endpoint
        or any(ch in endpoint for ch in (" ", "\t", "\n", "/", "@", "?"))
        or not isinstance(ca_b64, str)
        or not ca_b64
    ):
        raise VerificationError("gke_cluster_response_invalid")
    try:
        ca_pem = base64.b64decode(ca_b64, validate=True).decode("utf-8")
    except (ValueError, UnicodeDecodeError) as error:
        raise VerificationError("gke_cluster_ca_invalid") from error
    if "BEGIN CERTIFICATE" not in ca_pem:
        raise VerificationError("gke_cluster_ca_invalid")
    token = _resolve_gcp_access_token()
    return endpoint, ca_pem, token


def _read_k8s_json(
    connection: tuple[str, str, str],
    path: str,
    *,
    allow_not_found: bool = False,
) -> dict[str, Any] | None:
    if path not in K8S_ALLOWED_PATHS:
        raise VerificationError("unapproved_k8s_resource")
    endpoint, ca_pem, token = connection
    context = ssl.create_default_context(cadata=ca_pem)
    request = urllib.request.Request(
        f"https://{endpoint}{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, context=context, timeout=20) as response:
            raw = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        if error.code == 404 and allow_not_found:
            return None
        raise VerificationError("gke_read_failed") from error
    except (urllib.error.URLError, OSError, ssl.SSLError, UnicodeDecodeError) as error:
        raise VerificationError("gke_read_unavailable") from error
    try:
        return _object(json.loads(raw), "gke_response_invalid")
    except (json.JSONDecodeError, TypeError) as error:
        raise VerificationError("gke_response_invalid") from error


def _parse_image_ref(image: Any) -> tuple[str, str] | None:
    if not isinstance(image, str) or "@" not in image:
        return None
    cleaned = image.strip()
    if "://" in cleaned:
        cleaned = cleaned.split("://", 1)[1]
    repo, digest = cleaned.rsplit("@", 1)
    if not repo or not DIGEST_PATTERN.fullmatch(digest):
        return None
    return repo, digest


def _revision_is_ready(revision_payload: dict[str, Any]) -> bool:
    status = revision_payload.get("status")
    if not isinstance(status, dict):
        return False
    conditions = status.get("conditions")
    return isinstance(conditions, list) and any(
        isinstance(condition, dict)
        and condition.get("type") == "Ready"
        and str(condition.get("status", "")).lower() == "true"
        for condition in conditions
    )


def _plain_container_env_map(container: dict[str, Any]) -> dict[str, str]:
    entries = container.get("env")
    if not isinstance(entries, list):
        return {}
    values: dict[str, str] = {}
    for entry in entries:
        if not isinstance(entry, dict) or "valueFrom" in entry:
            continue
        name = entry.get("name")
        value = entry.get("value")
        if isinstance(name, str) and isinstance(value, str):
            values[name] = value
    return values


def _assert_allowed_snapshot_resource(
    resource: dict[str, Any] | None,
) -> dict[str, Any] | None:
    if resource is None:
        return None
    kind = str(resource.get("kind") or "")
    if kind in FORBIDDEN_SNAPSHOT_KINDS:
        raise VerificationError("forbidden_snapshot_kind")
    return resource


def _extract_bare_digest(image: Any) -> str | None:
    if not isinstance(image, str):
        return None
    cleaned = image.strip()
    if DIGEST_PATTERN.fullmatch(cleaned):
        return cleaned
    parsed = _parse_image_ref(cleaned)
    return parsed[1] if parsed is not None else None


def _extract_env_names(entries: Any) -> list[str]:
    if not isinstance(entries, list):
        return []
    names: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        if isinstance(name, str) and ENV_NAME_PATTERN.fullmatch(name):
            names.add(name)
    return sorted(names)


def _safe_resource_quantity(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned if RESOURCE_QUANTITY_PATTERN.fullmatch(cleaned) else None


def _extract_resource_pair(
    resources: Any,
    *,
    section: str = "limits",
    fallback_section: str | None = None,
) -> dict[str, str | None]:
    if not isinstance(resources, dict):
        return {"cpu": None, "memory": None}
    primary = resources.get(section)
    primary_map = primary if isinstance(primary, dict) else {}
    fallback = resources.get(fallback_section) if fallback_section else None
    fallback_map = fallback if isinstance(fallback, dict) else {}
    return {
        "cpu": (
            _safe_resource_quantity(primary_map.get("cpu"))
            or _safe_resource_quantity(fallback_map.get("cpu"))
        ),
        "memory": (
            _safe_resource_quantity(primary_map.get("memory"))
            or _safe_resource_quantity(fallback_map.get("memory"))
        ),
    }


def _pod_uses_spot(pod_spec: Any) -> bool:
    if not isinstance(pod_spec, dict):
        return False
    node_selector = pod_spec.get("nodeSelector")
    if isinstance(node_selector, dict):
        for key in ("cloud.google.com/gke-spot", "cloud.google.com/gke-preemptible"):
            if str(node_selector.get(key, "")).strip().lower() == "true":
                return True
    tolerations = pod_spec.get("tolerations")
    if isinstance(tolerations, list):
        for entry in tolerations:
            if not isinstance(entry, dict):
                continue
            if entry.get("key") in {
                "cloud.google.com/gke-spot",
                "cloud.google.com/gke-preemptible",
            } and (
                entry.get("operator") == "Exists"
                or str(entry.get("value", "")).strip().lower() == "true"
            ):
                return True
    return False


def _safe_int(value: Any) -> int | None:
    return value if type(value) is int else None


def _safe_revision_name(value: Any) -> str | None:
    if isinstance(value, str) and REVISION_PATTERN.fullmatch(value):
        return value
    return None


def _safe_traffic_tag(value: Any) -> str | None:
    if isinstance(value, str) and TRAFFIC_TAG_PATTERN.fullmatch(value):
        return value
    return None


def _assert_sandbox_snapshot_leak_free(snapshot: dict[str, Any]) -> None:
    """Defense-in-depth gate: public-repo snapshot must never leak IPs, URLs, emails, or certs."""
    serialized = json.dumps(snapshot, sort_keys=True)
    for label, pattern in SNAPSHOT_LEAK_PATTERNS:
        if pattern.search(serialized):
            raise VerificationError(f"sandbox_snapshot_leak_detected:{label}")


def _allowlisted_edge_gateway_summary(
    service_payload: dict[str, Any],
    revision_payload: dict[str, Any],
    serving_revision: str,
) -> dict[str, Any]:
    service_status = _object(service_payload.get("status"), "service_status_missing")
    revision_spec = _object(revision_payload.get("spec"), "revision_config_missing")
    revision_status = _object(revision_payload.get("status"), "revision_status_missing")
    raw_traffic = service_status.get("traffic")
    traffic_summary: list[dict[str, Any]] = []
    if isinstance(raw_traffic, list):
        for row in raw_traffic:
            if not isinstance(row, dict):
                continue
            percent = row.get("percent") if type(row.get("percent")) is int else 0
            tag = _safe_traffic_tag(row.get("tag"))
            item: dict[str, Any] = {
                "revision_name": _safe_revision_name(row.get("revisionName")),
                "percent": percent,
                "tag_present": tag is not None,
            }
            if tag is not None:
                item["tag"] = tag
            traffic_summary.append(item)
    containers = revision_spec.get("containers")
    primary = (
        containers[0]
        if isinstance(containers, list) and containers and isinstance(containers[0], dict)
        else {}
    )
    image_digest = _extract_bare_digest(
        revision_status.get("imageDigest")
    ) or _extract_bare_digest(primary.get("image"))
    return {
        "revision_name": _safe_revision_name(serving_revision),
        "latest_ready_revision": _safe_revision_name(
            service_status.get("latestReadyRevisionName")
        ),
        "latest_created_revision": _safe_revision_name(
            service_status.get("latestCreatedRevisionName")
        ),
        "ready": _revision_is_ready(revision_payload),
        "image_digest": image_digest,
        "traffic": traffic_summary,
        "resources": _extract_resource_pair(
            primary.get("resources"), section="limits", fallback_section="requests"
        ),
        "env_names": _extract_env_names(primary.get("env")),
    }


def _allowlisted_sandbox_template_summary(
    template: dict[str, Any] | None,
) -> dict[str, Any]:
    checked = _assert_allowed_snapshot_resource(template) or {}
    spec = checked.get("spec") if isinstance(checked.get("spec"), dict) else {}
    pod_template = (
        spec.get("podTemplate") if isinstance(spec.get("podTemplate"), dict) else {}
    )
    pod_spec = (
        pod_template.get("spec") if isinstance(pod_template.get("spec"), dict) else {}
    )
    sandbox_container = _find_container(pod_spec.get("containers"), "sandbox") or {}
    return {
        "image_digest": _extract_bare_digest(sandbox_container.get("image")),
        "resources": _extract_resource_pair(
            sandbox_container.get("resources"),
            section="limits",
            fallback_section="requests",
        ),
        "resource_requests": _extract_resource_pair(
            sandbox_container.get("resources"), section="requests"
        ),
        "spot": _pod_uses_spot(pod_spec),
        "env_names": _extract_env_names(sandbox_container.get("env")),
    }


def _allowlisted_warm_pool_summary(
    warm_pool: dict[str, Any] | None,
) -> dict[str, Any]:
    checked = _assert_allowed_snapshot_resource(warm_pool) or {}
    spec = checked.get("spec") if isinstance(checked.get("spec"), dict) else {}
    status = checked.get("status") if isinstance(checked.get("status"), dict) else {}
    return {
        "replicas": _safe_int(spec.get("replicas")),
        "ready_replicas": _safe_int(status.get("readyReplicas")),
    }


def _allowlisted_sentinel_deployment_summary(
    deployment: dict[str, Any] | None,
) -> dict[str, Any]:
    checked = _assert_allowed_snapshot_resource(deployment) or {}
    spec = checked.get("spec") if isinstance(checked.get("spec"), dict) else {}
    status = checked.get("status") if isinstance(checked.get("status"), dict) else {}
    template = spec.get("template") if isinstance(spec.get("template"), dict) else {}
    pod_spec = template.get("spec") if isinstance(template.get("spec"), dict) else {}
    sentinel_container = _find_container(pod_spec.get("containers"), "sentinel") or {}
    return {
        "image_digest": _extract_bare_digest(sentinel_container.get("image")),
        "replicas": _safe_int(spec.get("replicas")),
        "ready_replicas": _safe_int(status.get("readyReplicas")),
        "updated_replicas": _safe_int(status.get("updatedReplicas")),
        "available_replicas": _safe_int(status.get("availableReplicas")),
        "resources": _extract_resource_pair(
            sentinel_container.get("resources"),
            section="limits",
            fallback_section="requests",
        ),
        "resource_requests": _extract_resource_pair(
            sentinel_container.get("resources"), section="requests"
        ),
        "spot": _pod_uses_spot(pod_spec),
        "env_names": _extract_env_names(sentinel_container.get("env")),
    }


def _allowlisted_sentinel_posture_summary(
    *,
    sentinel_service: dict[str, Any] | None,
    sentinel_hpa: dict[str, Any] | None,
    sentinel_pdb: dict[str, Any] | None,
) -> dict[str, Any]:
    checked_service = _assert_allowed_snapshot_resource(sentinel_service) or {}
    checked_hpa = _assert_allowed_snapshot_resource(sentinel_hpa)
    checked_pdb = _assert_allowed_snapshot_resource(sentinel_pdb)
    svc_meta = (
        checked_service.get("metadata")
        if isinstance(checked_service.get("metadata"), dict)
        else {}
    )
    svc_ann = (
        svc_meta.get("annotations")
        if isinstance(svc_meta.get("annotations"), dict)
        else {}
    )
    hpa_spec = (
        checked_hpa.get("spec")
        if isinstance(checked_hpa, dict) and isinstance(checked_hpa.get("spec"), dict)
        else {}
    )
    pdb_spec = (
        checked_pdb.get("spec")
        if isinstance(checked_pdb, dict) and isinstance(checked_pdb.get("spec"), dict)
        else {}
    )
    return {
        "has_hpa": checked_hpa is not None,
        "has_pdb": checked_pdb is not None,
        "has_discovery_annotation": SENTINEL_DISCOVERY_REPLICAS_ANNOTATION in svc_ann,
        "hpa_min_replicas": _safe_int(hpa_spec.get("minReplicas")),
        "hpa_max_replicas": _safe_int(hpa_spec.get("maxReplicas")),
        "pdb_min_available": _safe_int(pdb_spec.get("minAvailable")),
    }


def capture_sandbox_snapshot() -> dict[str, Any]:
    """Capture strict allowlist-only pre-reconcile/pre-rollback Production sandbox state."""
    connection = _gke_cluster_connection()
    template = _read_k8s_json(connection, K8S_SANDBOX_TEMPLATE_PATH)
    warm_pool = _read_k8s_json(connection, K8S_SANDBOX_WARM_POOL_PATH)
    sentinel_deploy = _read_k8s_json(connection, K8S_SENTINEL_DEPLOYMENT_PATH)
    sentinel_service = _read_k8s_json(connection, K8S_SENTINEL_SERVICE_PATH)
    sentinel_hpa = _read_k8s_json(
        connection, K8S_SENTINEL_HPA_PATH, allow_not_found=True
    )
    sentinel_pdb = _read_k8s_json(
        connection, K8S_SENTINEL_PDB_PATH, allow_not_found=True
    )
    edge_service = _read_sandbox_edge_gcloud_json("services", SANDBOX_EDGE_SERVICE)
    serving_revision, _ = _service_revision(SANDBOX_EDGE_SERVICE, edge_service)
    edge_revision = _read_sandbox_edge_gcloud_json("revisions", serving_revision)
    snapshot = {
        "schema_version": 2,
        "allowlist_only": True,
        "project": PROJECT,
        "region": REGION,
        "cluster": SANDBOX_CLUSTER,
        "sandbox_template": _allowlisted_sandbox_template_summary(template),
        "sandbox_warm_pool": _allowlisted_warm_pool_summary(warm_pool),
        "sentinel_deployment": _allowlisted_sentinel_deployment_summary(sentinel_deploy),
        "sentinel_posture": _allowlisted_sentinel_posture_summary(
            sentinel_service=sentinel_service,
            sentinel_hpa=sentinel_hpa,
            sentinel_pdb=sentinel_pdb,
        ),
        "sandbox_edge_gateway": _allowlisted_edge_gateway_summary(
            edge_service, edge_revision, serving_revision
        ),
    }
    _assert_sandbox_snapshot_leak_free(snapshot)
    return snapshot


def _find_container(containers: Any, name: str) -> dict[str, Any] | None:
    if not isinstance(containers, list):
        return None
    matches = [
        container
        for container in containers
        if isinstance(container, dict) and container.get("name") == name
    ]
    return matches[0] if len(matches) == 1 else None


def _parse_label_selector(selector: Any) -> dict[str, str] | None:
    if not isinstance(selector, str) or not selector.strip():
        return None
    parsed: dict[str, str] = {}
    for part in selector.split(","):
        if "=" not in part:
            return None
        key, value = part.split("=", 1)
        key, value = key.strip(), value.strip()
        if not key or not value:
            return None
        parsed[key] = value
    return parsed or None


def _pod_is_ready(pod: dict[str, Any]) -> bool:
    status = pod.get("status")
    if not isinstance(status, dict) or status.get("phase") != "Running":
        return False
    conditions = status.get("conditions")
    return isinstance(conditions, list) and any(
        isinstance(condition, dict)
        and condition.get("type") == "Ready"
        and str(condition.get("status", "")).lower() == "true"
        for condition in conditions
    )


def _evaluate_sandbox_posture(
    connection: tuple[str, str, str],
    *,
    operation: str,
    expected_pod_digest: str,
    allowed_edge_digests: frozenset[str],
    expected_edge_revision: str | None,
    expected_dynamic_discovery: bool,
    min_sentinel_replicas: int,
    exact_sentinel_spec_replicas: int | None,
    require_no_hpa: bool,
    require_no_discovery_annotation: bool,
    require_no_template_image_tag: bool,
    min_warm_standby_ready: int,
) -> tuple[dict[str, Any], list[str]]:
    failures: list[str] = []
    expected_pod_image = f"{SANDBOX_RECONCILE_261219_POD_REPO}@{expected_pod_digest}"

    # (a) Cloud Run sandbox-edge-gateway
    edge_revision_name = ""
    edge_image_digest = ""
    edge_ready = False
    edge_dynamic_discovery: bool | None = None
    try:
        edge_service = _read_sandbox_edge_gcloud_json("services", SANDBOX_EDGE_SERVICE)
        edge_revision_name, _ = _service_revision(SANDBOX_EDGE_SERVICE, edge_service)
        edge_revision = _read_sandbox_edge_gcloud_json("revisions", edge_revision_name)
        edge_ready = _revision_is_ready(edge_revision)
        if not edge_ready:
            failures.append("sandbox_edge_not_ready")
        if expected_edge_revision is not None and edge_revision_name != expected_edge_revision:
            failures.append("sandbox_edge_revision_mismatch")
        rev_meta = edge_revision.get("metadata")
        rev_labels = rev_meta.get("labels") if isinstance(rev_meta, dict) else None
        if (
            not isinstance(rev_labels, dict)
            or rev_labels.get(SERVICE_LABEL) != SANDBOX_EDGE_SERVICE
        ):
            failures.append("sandbox_edge_service_mismatch")
        rev_spec = edge_revision.get("spec")
        rev_containers = rev_spec.get("containers") if isinstance(rev_spec, dict) else None
        primary_container = (
            rev_containers[0]
            if isinstance(rev_containers, list)
            and rev_containers
            and isinstance(rev_containers[0], dict)
            else None
        )
        spec_parsed = _parse_image_ref(
            primary_container.get("image") if primary_container else None
        )
        status_obj = edge_revision.get("status")
        status_parsed = _parse_image_ref(
            status_obj.get("imageDigest") if isinstance(status_obj, dict) else None
        )
        if (
            spec_parsed is None
            or status_parsed is None
            or spec_parsed[0] != SANDBOX_RECONCILE_261219_POD_REPO
            or status_parsed[0] != SANDBOX_RECONCILE_261219_POD_REPO
            or spec_parsed[1] not in allowed_edge_digests
            or status_parsed[1] not in allowed_edge_digests
        ):
            failures.append("sandbox_edge_image_mismatch")
        else:
            edge_image_digest = status_parsed[1]
        env_map = _plain_container_env_map(primary_container or {})
        edge_dynamic_discovery = env_map.get("HUSSH_SENTINEL_DYNAMIC_DISCOVERY") == "1"
        if edge_dynamic_discovery is not expected_dynamic_discovery:
            failures.append("sandbox_edge_sentinel_discovery_mismatch")
    except VerificationError as error:
        failures.append(str(error))

    # (b) GKE SandboxTemplate/hussh-one-sandbox-v1
    template_digest = ""
    template = _read_k8s_json(connection, K8S_SANDBOX_TEMPLATE_PATH)
    assert template is not None
    template_spec = template.get("spec")
    pod_template = (
        template_spec.get("podTemplate") if isinstance(template_spec, dict) else None
    )
    pod_template_spec = (
        pod_template.get("spec") if isinstance(pod_template, dict) else None
    )
    sandbox_container = _find_container(
        pod_template_spec.get("containers") if isinstance(pod_template_spec, dict) else None,
        "sandbox",
    )
    template_parsed = _parse_image_ref(
        sandbox_container.get("image") if sandbox_container else None
    )
    if (
        template_parsed is None
        or template_parsed != (SANDBOX_RECONCILE_261219_POD_REPO, expected_pod_digest)
    ):
        failures.append("sandbox_template_image_mismatch")
    else:
        template_digest = template_parsed[1]
    sandbox_env_entries = (
        sandbox_container.get("env") if isinstance(sandbox_container, dict) else None
    )
    template_has_image_tag_env = isinstance(sandbox_env_entries, list) and any(
        isinstance(entry, dict) and entry.get("name") == SANDBOX_TEMPLATE_IMAGE_TAG_ENV
        for entry in sandbox_env_entries
    )
    if require_no_template_image_tag and template_has_image_tag_env:
        failures.append("sandbox_template_image_tag_present")

    # (c) GKE Deployment/sentinel-egress-proxy (+ optional HPA / Service posture)
    sentinel_digest = ""
    sentinel_ready_replicas = 0
    sentinel_updated_replicas = 0
    sentinel_spec_replicas: int | None = None
    sentinel_deploy = _read_k8s_json(connection, K8S_SENTINEL_DEPLOYMENT_PATH)
    assert sentinel_deploy is not None
    sentinel_meta = sentinel_deploy.get("metadata")
    sentinel_spec = sentinel_deploy.get("spec")
    sentinel_status = sentinel_deploy.get("status")
    sentinel_template = (
        sentinel_spec.get("template") if isinstance(sentinel_spec, dict) else None
    )
    sentinel_pod_spec = (
        sentinel_template.get("spec") if isinstance(sentinel_template, dict) else None
    )
    sentinel_container = _find_container(
        sentinel_pod_spec.get("containers") if isinstance(sentinel_pod_spec, dict) else None,
        "sentinel",
    )
    sentinel_parsed = _parse_image_ref(
        sentinel_container.get("image") if sentinel_container else None
    )
    if (
        sentinel_parsed is None
        or sentinel_parsed != (SANDBOX_RECONCILE_261219_POD_REPO, expected_pod_digest)
    ):
        failures.append("sentinel_image_mismatch")
    else:
        sentinel_digest = sentinel_parsed[1]
    if isinstance(sentinel_spec, dict) and type(sentinel_spec.get("replicas")) is int:
        sentinel_spec_replicas = sentinel_spec["replicas"]
    if isinstance(sentinel_status, dict):
        if type(sentinel_status.get("readyReplicas")) is int:
            sentinel_ready_replicas = sentinel_status["readyReplicas"]
        if type(sentinel_status.get("updatedReplicas")) is int:
            sentinel_updated_replicas = sentinel_status["updatedReplicas"]
    sentinel_gen = sentinel_meta.get("generation") if isinstance(sentinel_meta, dict) else None
    sentinel_obs_gen = (
        sentinel_status.get("observedGeneration") if isinstance(sentinel_status, dict) else None
    )
    if (
        type(sentinel_gen) is not int
        or type(sentinel_obs_gen) is not int
        or sentinel_obs_gen != sentinel_gen
        or sentinel_spec_replicas is None
        or sentinel_spec_replicas < min_sentinel_replicas
        or (
            exact_sentinel_spec_replicas is not None
            and sentinel_spec_replicas != exact_sentinel_spec_replicas
        )
        or sentinel_ready_replicas < min_sentinel_replicas
        or sentinel_updated_replicas < min_sentinel_replicas
    ):
        failures.append("sentinel_replicas_not_ready")

    if require_no_hpa:
        sentinel_hpa = _read_k8s_json(
            connection, K8S_SENTINEL_HPA_PATH, allow_not_found=True
        )
        if sentinel_hpa is not None:
            failures.append("sentinel_hpa_still_present")
    if require_no_discovery_annotation:
        sentinel_service = _read_k8s_json(connection, K8S_SENTINEL_SERVICE_PATH)
        assert sentinel_service is not None
        svc_meta = sentinel_service.get("metadata")
        svc_ann = svc_meta.get("annotations") if isinstance(svc_meta, dict) else None
        if isinstance(svc_ann, dict) and SENTINEL_DISCOVERY_REPLICAS_ANNOTATION in svc_ann:
            failures.append("sentinel_discovery_annotation_still_present")

    # (d) & (e) GKE SandboxWarmPool/hussh-one-warm-pool standby pods & claimed pod counts
    warm_pool = _read_k8s_json(connection, K8S_SANDBOX_WARM_POOL_PATH)
    assert warm_pool is not None
    wp_meta = warm_pool.get("metadata")
    wp_spec = warm_pool.get("spec")
    wp_status = warm_pool.get("status")
    wp_template_ref = (
        wp_spec.get("sandboxTemplateRef") if isinstance(wp_spec, dict) else None
    )
    wp_ready_replicas = (
        wp_status.get("readyReplicas")
        if isinstance(wp_status, dict) and type(wp_status.get("readyReplicas")) is int
        else 0
    )
    wp_gen = wp_meta.get("generation") if isinstance(wp_meta, dict) else None
    wp_obs_gen = (
        wp_status.get("observedGeneration") if isinstance(wp_status, dict) else None
    )
    wp_selector = _parse_label_selector(
        wp_status.get("selector") if isinstance(wp_status, dict) else None
    )
    if (
        not isinstance(wp_template_ref, dict)
        or wp_template_ref.get("name") != SANDBOX_TEMPLATE_NAME
        or type(wp_gen) is not int
        or type(wp_obs_gen) is not int
        or wp_obs_gen != wp_gen
        or wp_ready_replicas < min_warm_standby_ready
        or wp_selector is None
    ):
        failures.append("warm_pool_not_ready")

    pods_payload = _read_k8s_json(connection, K8S_AGENTS_PODS_PATH)
    assert pods_payload is not None
    pod_items = pods_payload.get("items")
    if not isinstance(pod_items, list):
        raise VerificationError("gke_response_invalid")

    ready_standby_on_target = 0
    standby_total = 0
    claimed_running_total = 0
    claimed_on_target = 0
    claimed_on_prior = 0
    allowed_pod_runtime_digests = frozenset({expected_pod_digest, *allowed_edge_digests})
    amd64_digest_cache: dict[str, str | None] = {}

    for pod in pod_items:
        if not isinstance(pod, dict):
            continue
        meta = pod.get("metadata")
        if not isinstance(meta, dict) or meta.get("deletionTimestamp"):
            continue
        labels = meta.get("labels")
        if not isinstance(labels, dict):
            continue
        if labels.get(POOL_TEMPLATE_LABEL) != SANDBOX_TEMPLATE_NAME:
            continue
        spec = pod.get("spec")
        status = pod.get("status")
        container = _find_container(
            spec.get("containers") if isinstance(spec, dict) else None, "sandbox"
        )
        spec_image = container.get("image") if container else None

        if CLAIM_UID_LABEL in labels:
            if isinstance(status, dict) and status.get("phase") == "Running":
                claimed_running_total += 1
                if spec_image == expected_pod_image:
                    claimed_on_target += 1
                else:
                    claimed_on_prior += 1
            continue

        if wp_selector is not None and all(
            labels.get(k) == v for k, v in wp_selector.items()
        ):
            standby_total += 1
            if not _pod_is_ready(pod) or spec_image != expected_pod_image:
                continue
            container_statuses = (
                status.get("containerStatuses") if isinstance(status, dict) else None
            )
            sandbox_status = _find_container(container_statuses, "sandbox")
            if not sandbox_status or sandbox_status.get("ready") is not True:
                continue
            image_id_parsed = _parse_image_ref(sandbox_status.get("imageID"))
            if (
                image_id_parsed is not None
                and image_id_parsed[0] == SANDBOX_RECONCILE_261219_POD_REPO
                and _pod_runtime_digest_matches_target(
                    image_id_parsed[1],
                    expected_pod_digest=expected_pod_digest,
                    allowed_runtime_digests=allowed_pod_runtime_digests,
                    token=connection[2],
                    amd64_cache=amd64_digest_cache,
                )
            ):
                ready_standby_on_target += 1

    if ready_standby_on_target < min_warm_standby_ready:
        failures.append("warm_pool_standby_pods_not_ready")

    receipt = {
        "schema_version": 1,
        "operation": operation,
        "project": PROJECT,
        "region": REGION,
        "cluster": SANDBOX_CLUSTER,
        "expected_pod_digest": expected_pod_digest,
        "sandbox_edge_gateway": {
            "service": SANDBOX_EDGE_SERVICE,
            "serving_revision": edge_revision_name,
            "ready": edge_ready,
            "traffic_percent": 100 if edge_revision_name else 0,
            "image_digest": edge_image_digest,
            "sentinel_dynamic_discovery": edge_dynamic_discovery,
        },
        "sandbox_template": {
            "name": SANDBOX_TEMPLATE_NAME,
            "namespace": SANDBOX_AGENTS_NAMESPACE,
            "image_digest": template_digest,
            "has_pod_image_tag_env": template_has_image_tag_env,
        },
        "sentinel_deployment": {
            "name": SANDBOX_SENTINEL_NAME,
            "namespace": SANDBOX_SYSTEM_NAMESPACE,
            "image_digest": sentinel_digest,
            "spec_replicas": sentinel_spec_replicas,
            "ready_replicas": sentinel_ready_replicas,
            "updated_replicas": sentinel_updated_replicas,
        },
        "warm_pool": {
            "name": SANDBOX_WARM_POOL_NAME,
            "namespace": SANDBOX_AGENTS_NAMESPACE,
            "reported_ready_replicas": wp_ready_replicas,
            "standby_pods_observed": standby_total,
            "ready_standby_pods_on_target_image": ready_standby_on_target,
        },
        "claimed_agents": {
            "running_total": claimed_running_total,
            "on_target_image": claimed_on_target,
            "on_prior_image": claimed_on_prior,
        },
    }
    return receipt, failures


def _poll_sandbox_verification(
    evaluate: Callable[[], tuple[dict[str, Any], list[str]]],
    *,
    timeout_seconds: int,
    interval_seconds: int,
) -> dict[str, Any]:
    if timeout_seconds < 0 or interval_seconds < 1:
        raise VerificationError("poll_parameters_invalid")
    deadline = time.monotonic() + timeout_seconds
    while True:
        receipt, failures = evaluate()
        if not failures:
            return receipt
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise VerificationError(",".join(dict.fromkeys(failures)))
        time.sleep(min(interval_seconds, remaining))


def verify_sandbox_261219_after(
    *, timeout_seconds: int = 600, interval_seconds: int = 10
) -> dict[str, Any]:
    """Prove 26.12.19 sandbox reconcile converged across Cloud Run and GKE."""
    connection = _gke_cluster_connection()
    return _poll_sandbox_verification(
        lambda: _evaluate_sandbox_posture(
            connection,
            operation=SANDBOX_RECONCILE_261219_OPERATION,
            expected_pod_digest=SANDBOX_RECONCILE_261219_POD_DIGEST,
            allowed_edge_digests=SANDBOX_RECONCILE_261219_EDGE_ALLOWED_DIGESTS,
            expected_edge_revision=None,
            expected_dynamic_discovery=True,
            min_sentinel_replicas=3,
            exact_sentinel_spec_replicas=None,
            require_no_hpa=False,
            require_no_discovery_annotation=False,
            require_no_template_image_tag=False,
            min_warm_standby_ready=2,
        ),
        timeout_seconds=timeout_seconds,
        interval_seconds=interval_seconds,
    )


def verify_sandbox_261219_rollback_before() -> dict[str, Any]:
    """Verify pinned 26.12.5 rollback revision and pod digest before shifting traffic."""
    revision_payload = _read_sandbox_edge_gcloud_json(
        "revisions", SANDBOX_ROLLBACK_26125_EDGE_REVISION
    )
    rev_meta = _object(revision_payload.get("metadata"), "revision_identity_missing")
    rev_labels = _object(rev_meta.get("labels"), "revision_provenance_missing")
    if rev_meta.get("name") != SANDBOX_ROLLBACK_26125_EDGE_REVISION:
        raise VerificationError("sandbox_rollback_revision_mismatch")
    if rev_labels.get(SERVICE_LABEL) != SANDBOX_EDGE_SERVICE:
        raise VerificationError("sandbox_rollback_service_mismatch")
    if not _revision_is_ready(revision_payload):
        raise VerificationError("sandbox_rollback_revision_not_ready")
    rev_spec = _object(revision_payload.get("spec"), "revision_config_missing")
    containers = rev_spec.get("containers")
    if not isinstance(containers, list) or not containers or not isinstance(containers[0], dict):
        raise VerificationError("revision_container_config_missing")
    primary = containers[0]
    spec_parsed = _parse_image_ref(primary.get("image"))
    rev_status = _object(revision_payload.get("status"), "revision_status_missing")
    status_parsed = _parse_image_ref(rev_status.get("imageDigest"))
    expected_edge = (
        SANDBOX_RECONCILE_261219_POD_REPO,
        SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
    )
    if spec_parsed != expected_edge or status_parsed != expected_edge:
        raise VerificationError("sandbox_rollback_edge_image_mismatch")
    env_map = _plain_container_env_map(primary)
    dynamic_discovery = env_map.get("HUSSH_SENTINEL_DYNAMIC_DISCOVERY") == "1"
    if dynamic_discovery:
        raise VerificationError("sandbox_rollback_unexpected_sentinel_discovery")
    pod_ref = f"{SANDBOX_RECONCILE_261219_POD_REPO}@{SANDBOX_ROLLBACK_26125_POD_DIGEST}"
    observed_pod_digest = _read_artifact_image_digest(pod_ref)
    if observed_pod_digest != SANDBOX_ROLLBACK_26125_POD_DIGEST:
        raise VerificationError("sandbox_rollback_pod_digest_mismatch")
    return {
        "schema_version": 1,
        "operation": SANDBOX_ROLLBACK_261219_OPERATION,
        "project": PROJECT,
        "region": REGION,
        "rollback_edge_revision": SANDBOX_ROLLBACK_26125_EDGE_REVISION,
        "rollback_edge_image_digest": SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
        "rollback_edge_sentinel_dynamic_discovery": dynamic_discovery,
        "rollback_pod_image_digest": observed_pod_digest,
    }


def verify_sandbox_261219_rollback_after(
    *, timeout_seconds: int = 600, interval_seconds: int = 10
) -> dict[str, Any]:
    """Prove Production sandbox rolled back cleanly to 26.12.5."""
    connection = _gke_cluster_connection()
    return _poll_sandbox_verification(
        lambda: _evaluate_sandbox_posture(
            connection,
            operation=SANDBOX_ROLLBACK_261219_OPERATION,
            expected_pod_digest=SANDBOX_ROLLBACK_26125_POD_DIGEST,
            allowed_edge_digests=frozenset({SANDBOX_ROLLBACK_26125_EDGE_DIGEST}),
            expected_edge_revision=SANDBOX_ROLLBACK_26125_EDGE_REVISION,
            expected_dynamic_discovery=False,
            min_sentinel_replicas=2,
            exact_sentinel_spec_replicas=2,
            require_no_hpa=True,
            require_no_discovery_annotation=True,
            require_no_template_image_tag=True,
            min_warm_standby_ready=2,
        ),
        timeout_seconds=timeout_seconds,
        interval_seconds=interval_seconds,
    )


def _write_sandbox_step_summary(
    *, title: str, receipt: dict[str, Any] | None, error: str = ""
) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    lines = [f"## {title}", ""]
    if error:
        lines.append(f"- Result: `blocked` ({error})")
    elif receipt is not None:
        edge = receipt["sandbox_edge_gateway"]
        template = receipt["sandbox_template"]
        sentinel = receipt["sentinel_deployment"]
        pool = receipt["warm_pool"]
        claimed = receipt["claimed_agents"]
        lines.extend(
            [
                "- Result: `verified`",
                f"- Cloud Run `sandbox-edge-gateway`: `{edge['serving_revision']}` (`100%`, `{edge['image_digest']}`)",
                f"- GKE `SandboxTemplate/{template['name']}`: `{template['image_digest']}`",
                f"- GKE `Deployment/{sentinel['name']}`: `{sentinel['image_digest']}` (`readyReplicas={sentinel['ready_replicas']}`, `updatedReplicas={sentinel['updated_replicas']}`)",
                f"- GKE `SandboxWarmPool/{pool['name']}`: `{pool['ready_standby_pods_on_target_image']}` ready standby pods on target image",
                f"- `claimed_agents_on_prior_image={claimed['on_prior_image']} (claimed pods keep their image until sleep/wake)`",
            ]
        )
    with Path(summary_path).open("a", encoding="utf-8") as output:
        output.write("\n".join(lines) + "\n")


def _snapshot_sandbox_261219_command(output_path: Path) -> int:
    try:
        snapshot = capture_sandbox_snapshot()
    except VerificationError as error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    _write_snapshot(output_path, snapshot)
    print(
        "Captured allowlist-only Production sandbox snapshot "
        "(zero IPs, URLs, emails, certificates, secrets, or claims)."
    )
    return 0


def _verify_sandbox_261219_after_command(
    *, timeout_seconds: int, interval_seconds: int, output_path: Path | None
) -> int:
    title = "Post-reconcile Production sandbox verification (26.12.19)"
    try:
        receipt = verify_sandbox_261219_after(
            timeout_seconds=timeout_seconds, interval_seconds=interval_seconds
        )
    except VerificationError as error:
        _write_sandbox_step_summary(title=title, receipt=None, error=str(error))
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    if output_path is not None:
        _write_snapshot(output_path, receipt)
    _write_sandbox_step_summary(title=title, receipt=receipt)
    prior_count = receipt["claimed_agents"]["on_prior_image"]
    print(
        "Verified post-reconcile Production sandbox 26.12.19 state. "
        f"claimed_agents_on_prior_image={prior_count} "
        "(claimed pods keep their image until sleep/wake)"
    )
    return 0


def _verify_sandbox_261219_rollback_before_command(output_path: Path | None) -> int:
    try:
        receipt = verify_sandbox_261219_rollback_before()
    except VerificationError as error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    if output_path is not None:
        _write_snapshot(output_path, receipt)
    print(
        "Verified pinned 26.12.5 rollback target "
        f"({SANDBOX_ROLLBACK_26125_EDGE_REVISION}) before traffic shift."
    )
    return 0


def _verify_sandbox_261219_rollback_after_command(
    *, timeout_seconds: int, interval_seconds: int, output_path: Path | None
) -> int:
    title = "Post-rollback Production sandbox verification (26.12.5)"
    try:
        receipt = verify_sandbox_261219_rollback_after(
            timeout_seconds=timeout_seconds, interval_seconds=interval_seconds
        )
    except VerificationError as error:
        _write_sandbox_step_summary(title=title, receipt=None, error=str(error))
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    if output_path is not None:
        _write_snapshot(output_path, receipt)
    _write_sandbox_step_summary(title=title, receipt=receipt)
    prior_count = receipt["claimed_agents"]["on_prior_image"]
    print(
        "Verified post-rollback Production sandbox 26.12.5 state. "
        f"claimed_agents_on_prior_image={prior_count} "
        "(claimed pods keep their image until sleep/wake)"
    )
    return 0


def verify_sandbox_reconcile_261219() -> dict[str, Any]:
    """Verify live consent-protocol SHA and pinned 26.12.19 pod image digest."""
    serving = _serving_entry("consent-protocol")
    if serving["app_source_sha"] != SANDBOX_RECONCILE_261219_SHA:
        raise VerificationError("sandbox_reconcile_live_api_sha_mismatch")
    image_ref = (
        f"{SANDBOX_RECONCILE_261219_POD_REPO}:{SANDBOX_RECONCILE_261219_POD_TAG}"
    )
    observed_digest = _read_artifact_image_digest(image_ref)
    if observed_digest != SANDBOX_RECONCILE_261219_POD_DIGEST:
        raise VerificationError("sandbox_reconcile_pod_digest_mismatch")
    return {
        "schema_version": 1,
        "operation": SANDBOX_RECONCILE_261219_OPERATION,
        "project": PROJECT,
        "region": REGION,
        "expected_sha": SANDBOX_RECONCILE_261219_SHA,
        "live_backend_service": "consent-protocol",
        "live_backend_revision": serving["serving_revision"],
        "live_backend_sha": serving["app_source_sha"],
        "live_backend_image_digest": serving["image_digest"],
        "pod_image_repository": SANDBOX_RECONCILE_261219_POD_REPO,
        "pod_image_tag": SANDBOX_RECONCILE_261219_POD_TAG,
        "pod_image_digest": observed_digest,
    }


def _verify_sandbox_261219_command(output_path: Path | None) -> int:
    try:
        receipt = verify_sandbox_reconcile_261219()
    except VerificationError as error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    if output_path is not None:
        _write_snapshot(output_path, receipt)
    print(
        "Verified live Production consent-protocol SHA and pinned 26.12.19 pod image digest."
    )
    return 0


def _write_snapshot(path: Path, snapshot: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(snapshot, sort_keys=True, indent=2) + "\n", encoding="utf-8")


def _load_snapshot(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise VerificationError("snapshot_invalid") from error
    snapshot = _object(value, "snapshot_invalid")
    if snapshot.get("schema_version") != 1 or snapshot.get("project") != PROJECT or snapshot.get("region") != REGION:
        raise VerificationError("snapshot_identity_mismatch")
    services = snapshot.get("services")
    if not isinstance(services, list) or [row.get("service") for row in services if isinstance(row, dict)] != list(SERVICES):
        raise VerificationError("snapshot_services_invalid")
    return snapshot


def _write_summary(
    *, before: dict[str, Any] | None, after: dict[str, Any] | None,
    backend_health: str, frontend_health: str, error: str = "",
) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    if after is None:
        services: list[dict[str, Any]] = []
        unchanged = False
    else:
        services = after["services"]
        unchanged = before is not None and before["services"] == after["services"]
    workflow_sha = os.environ.get("GITHUB_SHA", "")
    if not SHA_PATTERN.fullmatch(workflow_sha):
        workflow_sha = "unavailable"
    lines = [
        "## Read-only current Production verification", "",
        "This run inspects the serving release; it does not deploy its workflow SHA.",
        f"- Verifier workflow SHA (not application SHA): `{workflow_sha}`",
        f"- Public backend health: `{backend_health}`",
        f"- Public frontend health: `{frontend_health}`",
        f"- Serving state unchanged across checks: `{str(unchanged).lower()}`",
    ]
    if error:
        lines.append(f"- Result: `blocked` ({error})")
    elif unchanged and backend_health == "success" and frontend_health == "success":
        lines.append("- Result: `verified`")
    else:
        lines.append("- Result: `blocked`")
    if services:
        lines.extend([
            "", "| Service | Serving revision | Ready | Traffic | Image digest | Application source SHA | Config fingerprint |",
            "| --- | --- | ---: | ---: | --- | --- | --- |",
        ])
        for row in services:
            lines.append(
                f"| {row['service']} | `{row['serving_revision']}` | yes | "
                f"{row['traffic_percent']}% | `{row['image_digest']}` | "
                f"`{row['app_source_sha']}` | `{row['configuration_fingerprint']}` |"
            )
            candidate = row.get("non_serving_candidate_revision")
            if candidate:
                lines.append(
                    f"\n- {row['service']}: non-serving latest-created candidate `{candidate}`; "
                    "it was not inspected or treated as deployed."
                )
    with Path(summary_path).open("a", encoding="utf-8") as output:
        output.write("\n".join(lines) + "\n")


def _capture_command(path: Path) -> int:
    try:
        _write_snapshot(path, capture_snapshot())
    except VerificationError as error:
        _write_summary(before=None, after=None, backend_health="not_run", frontend_health="not_run", error=str(error))
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    print("Captured sanitized current-serving metadata for two Production services.")
    return 0


def _compare_command(args: argparse.Namespace) -> int:
    try:
        before = _load_snapshot(Path(args.before))
        after = _load_snapshot(Path(args.after))
        unchanged = before["services"] == after["services"]
    except (VerificationError, KeyError, TypeError) as error:
        category = str(error) if isinstance(error, VerificationError) else "snapshot_invalid"
        print(f"BLOCKED: {category}", file=sys.stderr)
        return 1
    health_ok = args.backend_health == "success" and args.frontend_health == "success"
    error = "serving_state_changed_during_check" if not unchanged else "public_health_check_failed" if not health_ok else ""
    _write_summary(
        before=before, after=after, backend_health=args.backend_health,
        frontend_health=args.frontend_health, error=error,
    )
    if error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 1
    print("Current serving state is healthy and unchanged across the read-only check.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("validate-dispatch")
    capture = subparsers.add_parser("capture")
    capture.add_argument("--output", required=True)
    compare = subparsers.add_parser("compare")
    compare.add_argument("--before", required=True)
    compare.add_argument("--after", required=True)
    compare.add_argument("--backend-health", choices=("success", "failed"), required=True)
    compare.add_argument("--frontend-health", choices=("success", "failed"), required=True)
    sandbox_reconcile = subparsers.add_parser("verify-sandbox-261219")
    sandbox_reconcile.add_argument("--output", required=False)
    sandbox_snapshot = subparsers.add_parser("snapshot-sandbox-261219")
    sandbox_snapshot.add_argument("--output", required=True)
    sandbox_after = subparsers.add_parser("verify-sandbox-261219-after")
    sandbox_after.add_argument("--timeout-seconds", type=int, default=600)
    sandbox_after.add_argument("--interval-seconds", type=int, default=10)
    sandbox_after.add_argument("--output", required=False)
    sandbox_rb_before = subparsers.add_parser("verify-sandbox-261219-rollback-before")
    sandbox_rb_before.add_argument("--output", required=False)
    sandbox_rb_after = subparsers.add_parser("verify-sandbox-261219-rollback-after")
    sandbox_rb_after.add_argument("--timeout-seconds", type=int, default=600)
    sandbox_rb_after.add_argument("--interval-seconds", type=int, default=10)
    sandbox_rb_after.add_argument("--output", required=False)
    args = parser.parse_args(argv)
    if args.command == "validate-dispatch":
        input_names = {"operation", "sha", *VERIFY_DEFAULTS}
        inputs = {
            name: os.environ.get(f"INPUT_{name.upper()}", "")
            for name in input_names
        }
        try:
            operation = validate_dispatch(
                inputs,
                event_name=os.environ.get("GITHUB_EVENT_NAME", ""),
                ref=os.environ.get("GITHUB_REF", ""),
                repository=os.environ.get("GITHUB_REPOSITORY", ""),
            )
        except VerificationError as error:
            print(f"BLOCKED: {error}", file=sys.stderr)
            return 1
        with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            output.write(f"operation={operation}\n")
        print(f"Production request validated: {operation}.")
        return 0
    if args.command == "capture":
        return _capture_command(Path(args.output))
    if args.command == "verify-sandbox-261219":
        return _verify_sandbox_261219_command(
            Path(args.output) if args.output else None
        )
    if args.command == "snapshot-sandbox-261219":
        return _snapshot_sandbox_261219_command(Path(args.output))
    if args.command == "verify-sandbox-261219-after":
        return _verify_sandbox_261219_after_command(
            timeout_seconds=args.timeout_seconds,
            interval_seconds=args.interval_seconds,
            output_path=Path(args.output) if args.output else None,
        )
    if args.command == "verify-sandbox-261219-rollback-before":
        return _verify_sandbox_261219_rollback_before_command(
            Path(args.output) if args.output else None
        )
    if args.command == "verify-sandbox-261219-rollback-after":
        return _verify_sandbox_261219_rollback_after_command(
            timeout_seconds=args.timeout_seconds,
            interval_seconds=args.interval_seconds,
            output_path=Path(args.output) if args.output else None,
        )
    return _compare_command(args)


if __name__ == "__main__":
    raise SystemExit(main())
