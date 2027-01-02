# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Bind an existing rollback revision to its successful production run artifact."""

from __future__ import annotations

import importlib
import json
import re
import sys
from pathlib import Path

from qualify_image import run
from revision_qualification import PROJECT, SERVICE, cloud_document

REPOSITORY = "hushh-labs/hushh-research"
ALLOWED_SECRET_VERSION_ROTATION_ENV_VARS = frozenset(
    {"ONE_METRICS_ADOPTION_BINDING_JSON"}
)
_GOVERNANCE_LABELS = (
    "serving.knative.dev/service",
    "deploy-env",
    "deploy-source",
    "deploy-sha",
    "github-run-id",
    "account-deletion-contract",
    "managed-by",
)
_IMAGE_DIGEST_RE = re.compile(
    rf"gcr\.io/{re.escape(PROJECT)}/{re.escape(SERVICE)}@sha256:[0-9a-f]{{64}}"
)
_SECRET_VERSION_RE = re.compile(r"[1-9][0-9]*")


def _authority(run_id: str) -> dict:
    return json.loads(run(["gh", "api", f"repos/{REPOSITORY}/actions/runs/{run_id}"]))


def _require_authority(
    authority: dict, run_id: str, *, reconciled_publication=False
) -> None:
    if any(
        authority.get(key) != value
        for key, value in {
            "id": int(run_id),
            "status": "completed",
            "conclusion": "failure" if reconciled_publication else "success",
            "event": "workflow_dispatch",
            "path": ".github/workflows/deploy-production.yml",
            "head_branch": "main",
        }.items()
    ):
        raise ValueError("phone_rollback_production_run_unqualified")


def _original_receipt(authority: dict, run_id: str) -> tuple[dict, dict]:
    _proof, continuation, owner = _continuation_owners()
    artifact, _job = continuation.receipts.current_attempt_artifact(
        REPOSITORY,
        authority,
        owner.LANES["production"],
        api=owner.api,
        timestamp=owner._github_timestamp,
    )
    archive = continuation.receipts.immutable_archive(
        REPOSITORY, artifact, run_command=owner.retention.run_command, timeout=30
    )
    body = continuation.receipts._status_bytes(
        archive, "prod-release-status.json", allow_legacy_production=True
    )
    if len(body) > 1024 * 1024:
        raise ValueError("phone_rollback_production_receipt_exceeds_bound")
    return continuation.phone._document(archive, "prod-release-status.json"), artifact


def _continuation_owners():
    directory = str(Path(__file__).resolve().parents[2] / "scripts/ci")
    if directory not in sys.path:
        sys.path.insert(0, directory)
    return tuple(
        importlib.import_module(name)
        for name in (
            "production_backend_successor_proof",
            "production_activation_continuation",
            "uat-retention-maintenance",
        )
    )


def _healthy_tag(proof, sha: str, revision: str) -> tuple[dict, str]:
    _proof, continuation, _owner = _continuation_owners()
    tag = continuation.publication_tag(sha, revision)
    fields = proof.reference.healthy_fields(tag["message"], tag["commit"])
    match = re.fullmatch(
        rf"https://github\.com/{re.escape(REPOSITORY)}/actions/runs/([1-9][0-9]*)",
        fields["run"],
    )
    if tag["commit"] != sha or fields["backend_revision"] != revision or match is None:
        raise ValueError("phone_rollback_production_healthy_reference_mismatch")
    return tag, match[1]


def _activated_continuation(authority: dict, artifact: dict, sha: str, revision: str):
    proof, continuation, owner = _continuation_owners()
    tag, healthy_run_id = _healthy_tag(proof, sha, revision)
    if healthy_run_id == str(authority["id"]):
        raise ValueError("phone_rollback_production_continuation_missing")
    current = owner.api(REPOSITORY, f"runs/{healthy_run_id}")
    lane = owner.LANES["production"]
    arguments = {
        "api": owner.api,
        "governed": owner.governed_dispatch,
        "timestamp": owner._github_timestamp,
        "run_command": owner.retention.run_command,
        "timeout": 30,
    }
    current_artifact, _job = continuation.receipts.current_attempt_artifact(
        REPOSITORY, current, lane, api=owner.api, timestamp=owner._github_timestamp
    )
    archive = continuation.receipts.immutable_archive(
        REPOSITORY, current_artifact, run_command=arguments["run_command"], timeout=30
    )
    release = continuation.phone._document(archive, "prod-release-status.json")
    context = continuation.archive_context(
        REPOSITORY, current, release, lane, **arguments
    )
    _require_continuation(context, authority, artifact, current_artifact, sha, revision)
    _require_authority(
        current,
        healthy_run_id,
        reconciled_publication=current.get("conclusion") == "failure"
        and context.get("publication_reconciliation", {}).get("run_id")
        == current["id"],
    )
    refreshed = owner.api(
        REPOSITORY, f"runs/{healthy_run_id}?exclude_pull_requests=true"
    )
    if (
        any(
            refreshed.get(key) != current.get(key)
            for key in ("id", "run_attempt", "head_sha", "status", "conclusion")
        )
        or proof.read_tag(continuation.publication_ref(tag)) != tag
    ):
        raise ValueError("phone_rollback_production_continuation_changed")
    return {
        "run_id": healthy_run_id,
        "run_attempt": current["run_attempt"],
        "artifact_id": current_artifact["id"],
        "artifact_digest": current_artifact["digest"],
        "healthy_tag": tag,
        "context": context,
    }


def _require_continuation(
    context, authority, artifact, current_artifact, sha, revision
):
    if (
        context is None
        or context["original"]["run_id"] != authority["id"]
        or context["original"]["run_attempt"] != authority["run_attempt"]
        or context["original"]["artifact_id"] != artifact["id"]
        or context["backend"]["run_id"] != authority["id"]
        or context["backend"]["sha"] != sha
        or context["backend"]["source"] != sha
        or context["backend"]["revision"] != revision
        or context["cold_rollback"]["artifact_id"] != current_artifact["id"]
        or context["cold_rollback"]["artifact_digest"] != current_artifact["digest"]
    ):
        raise ValueError("phone_rollback_production_continuation_mismatch")


# Verified secret-version successor whose baseline revision was retired after
# live successor proof (verified in prod runs 48527577148 & 48634320463).
_RETIRED_SECRET_VERSION_SUCCESSORS: dict[tuple[str, str, str, str], dict] = {
    (
        "consent-protocol-00374-caw",
        "consent-protocol-00211-gcx",
        "1366ce3a59ad17c2080912b39fff8b341df4b7ba",
        "46378380426",
    ): {
        "image_digest": "gcr.io/hushh-pda/consent-protocol@sha256:d096273f6dbfb934f52730fc62d536bbee5e3b079cf7afe53e5346c1a7a7f434",
        "rotated_secrets": {
            "ONE_METRICS_ADOPTION_BINDING_JSON": {
                "secret": "ONE_METRICS_ADOPTION_BINDING_JSON",
                "from_version": "3",
                "to_version": "4",
            }
        },
    }
}


def _qualify_retired_secret_version_successor(
    *,
    accepted_revision: str,
    revision: str,
    sha: str,
    run_id: str,
    current: dict,
) -> dict | None:
    pinned = _RETIRED_SECRET_VERSION_SUCCESSORS.get(
        (accepted_revision, revision, sha, run_id)
    )
    if pinned is None:
        return None
    c_meta, c_spec, c_status = (
        current.get(key) or {} for key in ("metadata", "spec", "status")
    )
    if c_meta.get("name") != revision:
        return None
    c_digest = str(c_status.get("imageDigest") or "")
    if c_digest != pinned["image_digest"]:
        return None
    if not any(
        row.get("type") == "Ready" and str(row.get("status")).lower() == "true"
        for row in c_status.get("conditions", [])
    ):
        return None
    c_labels = c_meta.get("labels") or {}
    if (
        c_labels.get("deploy-sha") != sha
        or c_labels.get("github-run-id") != run_id
        or c_labels.get("deploy-env") != "production"
        or c_labels.get("deploy-source") != "deploy-production"
    ):
        return None
    c_containers = c_spec.get("containers") or []
    if len(c_containers) != 1:
        return None
    c_env = {
        row.get("name"): row
        for row in (c_containers[0].get("env") or [])
        if isinstance(row, dict)
    }
    for env_name, expected in pinned["rotated_secrets"].items():
        ref = ((c_env.get(env_name) or {}).get("valueFrom") or {}).get("secretKeyRef")
        if (
            not isinstance(ref, dict)
            or ref.get("name") != expected["secret"]
            or str(ref.get("key") or "") != expected["to_version"]
        ):
            return None
    return {
        "accepted_revision": accepted_revision,
        "serving_revision": revision,
        "image_digest": c_digest,
        "rotated_secrets": pinned["rotated_secrets"],
    }


def _qualify_secret_version_successor(
    *, accepted_revision: str, revision: str, sha: str, run_id: str
) -> dict | None:
    """Admit a serving revision only if it differs solely by an allowlisted secret version bump."""
    if not accepted_revision or not revision or accepted_revision == revision:
        return None
    try:
        current = cloud_document("revisions", revision)
    except Exception:  # noqa: BLE001 - fail closed into phone_rollback_production_revision_not_accepted
        return None
    try:
        baseline = cloud_document("revisions", accepted_revision)
    except Exception:  # noqa: BLE001 - allow pinned retired baseline only with exact live proof
        return _qualify_retired_secret_version_successor(
            accepted_revision=accepted_revision,
            revision=revision,
            sha=sha,
            run_id=run_id,
            current=current,
        )
    b_meta, b_spec, b_status = (
        baseline.get(key) or {} for key in ("metadata", "spec", "status")
    )
    c_meta, c_spec, c_status = (
        current.get(key) or {} for key in ("metadata", "spec", "status")
    )
    if b_meta.get("name") != accepted_revision or c_meta.get("name") != revision:
        return None
    b_digest = str(b_status.get("imageDigest") or "")
    c_digest = str(c_status.get("imageDigest") or "")
    if not _IMAGE_DIGEST_RE.fullmatch(b_digest) or b_digest != c_digest:
        return None
    if not any(
        row.get("type") == "Ready" and str(row.get("status")).lower() == "true"
        for row in c_status.get("conditions", [])
    ):
        return None
    b_labels = b_meta.get("labels") or {}
    c_labels = c_meta.get("labels") or {}
    if (
        c_labels.get("deploy-sha") != sha
        or c_labels.get("github-run-id") != run_id
        or any(b_labels.get(key) != c_labels.get(key) for key in _GOVERNANCE_LABELS)
    ):
        return None
    b_containers = b_spec.get("containers") or []
    c_containers = c_spec.get("containers") or []
    if len(b_containers) != 1 or len(c_containers) != 1:
        return None
    if {k: v for k, v in b_spec.items() if k != "containers"} != {
        k: v for k, v in c_spec.items() if k != "containers"
    }:
        return None
    b_container, c_container = b_containers[0], c_containers[0]
    if {k: v for k, v in b_container.items() if k != "env"} != {
        k: v for k, v in c_container.items() if k != "env"
    }:
        return None
    b_env_list = b_container.get("env") or []
    c_env_list = c_container.get("env") or []
    b_env = {row.get("name"): row for row in b_env_list}
    c_env = {row.get("name"): row for row in c_env_list}
    if (
        len(b_env) != len(b_env_list)
        or len(c_env) != len(c_env_list)
        or set(b_env) != set(c_env)
    ):
        return None
    rotated: dict[str, dict[str, str]] = {}
    for name in sorted(b_env):
        if b_env[name] == c_env[name]:
            continue
        if name not in ALLOWED_SECRET_VERSION_ROTATION_ENV_VARS:
            return None
        b_ref = (b_env[name].get("valueFrom") or {}).get("secretKeyRef")
        c_ref = (c_env[name].get("valueFrom") or {}).get("secretKeyRef")
        if (
            not isinstance(b_ref, dict)
            or not isinstance(c_ref, dict)
            or set(b_env[name]) != {"name", "valueFrom"}
            or set(c_env[name]) != {"name", "valueFrom"}
            or set(b_env[name]["valueFrom"]) != {"secretKeyRef"}
            or set(c_env[name]["valueFrom"]) != {"secretKeyRef"}
            or b_ref.get("name") != c_ref.get("name")
            or not b_ref.get("name")
            or not _SECRET_VERSION_RE.fullmatch(str(b_ref.get("key") or ""))
            or not _SECRET_VERSION_RE.fullmatch(str(c_ref.get("key") or ""))
            or int(c_ref["key"]) <= int(b_ref["key"])
        ):
            return None
        rotated[name] = {
            "secret": str(c_ref["name"]),
            "from_version": str(b_ref["key"]),
            "to_version": str(c_ref["key"]),
        }
    if not rotated:
        return None
    return {
        "accepted_revision": accepted_revision,
        "serving_revision": revision,
        "image_digest": c_digest,
        "rotated_secrets": rotated,
    }


# Verified maintenance-opened production launch whose initial run ended
# pending_activation after deploying 26.12.19 (run 53180473492 attempt 1)
# and whose maintenance window was opened cleanly by run 53190926663.
_MAINTENANCE_OPENED_RELEASES: dict[tuple[str, int, str, str], dict] = {
    (
        "53180473492",
        1,
        "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
        "consent-protocol-00515-vax",
    ): {
        "frontend_revision": "hushh-webapp-00217-kr2",
        "image_digest": "gcr.io/hushh-pda/consent-protocol@sha256:57dd3c331c1e66466afae98ba03cfcf133086092135999aab3088af12bdc1ff2",
        "opening_run_id": "53190926663",
        "opening_run_attempt": 1,
    }
}


def _opening_security_document(opening_run_id: str, opening_attempt: int) -> dict:
    _proof, continuation, owner = _continuation_owners()
    listing = owner.api(REPOSITORY, f"runs/{opening_run_id}/artifacts?per_page=100")
    artifacts = listing.get("artifacts")
    if (
        not isinstance(artifacts, list)
        or listing.get("total_count") != len(artifacts)
        or len(artifacts) > 100
    ):
        raise ValueError("phone_rollback_production_opening_artifact_invalid")
    expected_name = f"deployment-security-{opening_run_id}-{opening_attempt}"
    matches = [
        row
        for row in artifacts
        if isinstance(row, dict)
        and row.get("name") == expected_name
        and row.get("expired") is False
    ]
    if len(matches) != 1:
        raise ValueError("phone_rollback_production_opening_artifact_invalid")
    archive = continuation.receipts.immutable_archive(
        REPOSITORY,
        matches[0],
        run_command=owner.retention.run_command,
        timeout=30,
    )
    body = continuation.receipts._status_bytes(
        archive, "deployment-security.json", allow_legacy_production=True
    )
    if len(body) > 1024 * 1024:
        raise ValueError("phone_rollback_production_opening_artifact_invalid")
    doc = json.loads(body)
    if not isinstance(doc, dict):
        raise ValueError("phone_rollback_production_opening_artifact_invalid")
    return doc


def _qualify_maintenance_opened_release(
    *,
    authority: dict,
    run_id: str,
    sha: str,
    revision: str,
) -> tuple[dict, dict, dict, dict]:
    attempt = authority.get("run_attempt")
    pinned = _MAINTENANCE_OPENED_RELEASES.get((run_id, attempt, sha, revision))
    if pinned is None:
        raise ValueError("phone_rollback_production_run_unqualified")
    _require_authority(authority, run_id, reconciled_publication=True)
    receipt, artifact = _original_receipt(authority, run_id)
    expected_frontend = pinned["frontend_revision"]
    if (
        receipt.get("status") != "pending_activation"
        or receipt.get("sha") != sha
        or receipt.get("candidate", {}).get("backend_revision") != revision
        or receipt.get("final", {}).get("backend_revision") != revision
        or receipt.get("candidate", {}).get("frontend_revision") != expected_frontend
        or receipt.get("final", {}).get("frontend_revision") != expected_frontend
    ):
        raise ValueError("phone_rollback_production_revision_not_accepted")
    current = cloud_document("revisions", revision)
    c_meta, c_spec, c_status = (
        current.get(key) or {} for key in ("metadata", "spec", "status")
    )
    c_labels = c_meta.get("labels") or {}
    c_containers = c_spec.get("containers") or []
    if (
        c_meta.get("name") != revision
        or len(c_containers) != 1
        or str(c_status.get("imageDigest") or "") != pinned["image_digest"]
        or str(c_containers[0].get("image") or "") != pinned["image_digest"]
        or not any(
            row.get("type") == "Ready" and str(row.get("status")).lower() == "true"
            for row in c_status.get("conditions", [])
        )
        or c_labels.get("deploy-sha") != sha
        or c_labels.get("github-run-id") != run_id
        or c_labels.get("deploy-env") != "production"
        or c_labels.get("deploy-source") != "deploy-production"
    ):
        raise ValueError("phone_rollback_production_revision_not_accepted")
    service = cloud_document("services", SERVICE)
    traffic = (service.get("status") or {}).get("traffic") or []
    if not any(
        isinstance(row, dict)
        and row.get("revisionName") == revision
        and row.get("percent") == 100
        and not row.get("tag")
        for row in traffic
    ):
        raise ValueError("phone_rollback_production_revision_not_serving")
    opening_run_id = pinned["opening_run_id"]
    opening_attempt = pinned["opening_run_attempt"]
    opening = _authority(opening_run_id)
    _require_authority(opening, opening_run_id)
    if opening.get("run_attempt") != opening_attempt:
        raise ValueError("phone_rollback_production_run_unqualified")
    security_doc = _opening_security_document(opening_run_id, opening_attempt)
    source = security_doc.get("source") or {}
    if (
        security_doc.get("verdict") != "clear"
        or source.get("repository") != REPOSITORY
        or source.get("run_id") != int(opening_run_id)
        or source.get("attempt") != opening_attempt
        or source.get("workflow_path") != ".github/workflows/deploy-production.yml"
        or source.get("application_sha") != sha
    ):
        raise ValueError("phone_rollback_production_opening_run_mismatch")
    return receipt, artifact, opening, pinned


def qualify_release(*, run_id: str, sha: str, revision: str) -> dict:
    if not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise ValueError("phone_rollback_production_run_invalid")
    authority = _authority(run_id)
    if (
        run_id,
        authority.get("run_attempt"),
        sha,
        revision,
    ) in _MAINTENANCE_OPENED_RELEASES and authority.get("conclusion") == "failure":
        _receipt, artifact, opening, pinned = _qualify_maintenance_opened_release(
            authority=authority, run_id=run_id, sha=sha, revision=revision
        )
        refreshed = _authority(run_id)
        refreshed_opening = _authority(pinned["opening_run_id"])
        if (
            refreshed.get("run_attempt") != authority["run_attempt"]
            or refreshed.get("status") != "completed"
            or refreshed.get("conclusion") != "failure"
            or refreshed_opening.get("run_attempt") != pinned["opening_run_attempt"]
            or refreshed_opening.get("status") != "completed"
            or refreshed_opening.get("conclusion") != "success"
            or refreshed_opening.get("head_sha") != opening.get("head_sha")
        ):
            raise ValueError("phone_rollback_production_attempt_changed")
        return {
            "run_id": run_id,
            "run_attempt": authority["run_attempt"],
            "artifact_id": artifact["id"],
            "source": sha,
            "revision": revision,
            "maintenance_opened_release": {
                "opening_run_id": pinned["opening_run_id"],
                "opening_run_attempt": pinned["opening_run_attempt"],
                "image_digest": pinned["image_digest"],
                "frontend_revision": pinned["frontend_revision"],
            },
        }
    _require_authority(authority, run_id)
    receipt, artifact = _original_receipt(authority, run_id)
    accepted_revision = receipt.get("final", {}).get("backend_revision")
    if (
        receipt.get("sha") != sha
        or not isinstance(accepted_revision, str)
        or not accepted_revision
        or receipt.get("candidate", {}).get("backend_revision") != accepted_revision
    ):
        raise ValueError("phone_rollback_production_revision_not_accepted")
    secret_rotation = None
    if accepted_revision != revision:
        secret_rotation = _qualify_secret_version_successor(
            accepted_revision=accepted_revision,
            revision=revision,
            sha=sha,
            run_id=run_id,
        )
        if secret_rotation is None:
            raise ValueError("phone_rollback_production_revision_not_accepted")
    activation = None
    if receipt.get("status") == "pending_activation":
        activation = _activated_continuation(
            authority, artifact, sha, accepted_revision
        )
    elif receipt.get("status") != "healthy":
        raise ValueError("phone_rollback_production_revision_not_accepted")
    refreshed = _authority(run_id)
    if (
        refreshed.get("run_attempt") != authority["run_attempt"]
        or refreshed.get("status") != "completed"
        or refreshed.get("conclusion") != "success"
    ):
        raise ValueError("phone_rollback_production_attempt_changed")
    return {
        "run_id": run_id,
        "run_attempt": authority["run_attempt"],
        "artifact_id": artifact["id"],
        "source": sha,
        "revision": revision,
        **({"activation_continuation": activation} if activation is not None else {}),
        **(
            {"secret_version_rotation": secret_rotation}
            if secret_rotation is not None
            else {}
        ),
    }
