# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Bind phone fallbacks to actual Cloud Run identity and readiness."""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, build_opener

PROJECT = "hushh-pda"
REGION = "us-central1"
SERVICE = "consent-protocol"
COLD_HEALTH_ATTEMPTS = 10
COLD_HEALTH_RETRY_DELAY = 3.0
CLOUD_SDK_CA_BUNDLE = "/usr/lib/google-cloud-sdk/lib/third_party/certifi/cacert.pem"


def _ensure_tls_trust_roots() -> None:
    if not os.environ.get("SSL_CERT_FILE") and Path(CLOUD_SDK_CA_BUNDLE).is_file():
        os.environ["SSL_CERT_FILE"] = CLOUD_SDK_CA_BUNDLE


def qualify_runtime(container: dict) -> None:
    if container.get("command") not in (None, []) or container.get("args") not in (
        None,
        [],
    ):
        raise ValueError("phone_rollback_custom_launcher_refused")
    generation = [
        row
        for row in container.get("env", [])
        if row.get("name") == "ACCOUNT_GENERATION_ADMISSION_ENABLED"
    ]
    if generation and (
        len(generation) != 1
        or generation[0].get("value") != "false"
        or "valueFrom" in generation[0]
    ):
        raise ValueError("phone_rollback_generation_branch_unqualified")


def cloud_document(kind: str, name: str) -> dict:
    if kind not in {"services", "revisions"} or not re.fullmatch(
        r"[a-z0-9-]{1,63}", name
    ):
        raise ValueError("phone_fallback_cloud_identity_invalid")
    result = subprocess.run(  # noqa: S603
        [
            "gcloud",
            "run",
            kind,
            "describe",
            name,
            f"--project={PROJECT}",
            f"--region={REGION}",
            "--format=json",
        ],
        capture_output=True,
        check=True,
        timeout=90,
    )
    if len(result.stdout) > 1024 * 1024:
        raise ValueError("phone_fallback_cloud_response_exceeds_bound")
    payload = json.loads(result.stdout)
    if not isinstance(payload, dict):
        raise ValueError("phone_fallback_cloud_response_invalid")
    return payload


def _qualify_revision(
    revision: dict,
    *,
    sha: str,
    image: str,
    run_id: str,
    source: str,
    cold: bool,
    posture: str | None = None,
) -> dict:
    metadata, spec, status = (
        revision.get(key) or {} for key in ("metadata", "spec", "status")
    )
    labels = metadata.get("labels") or {}
    containers = spec.get("containers") or []
    if len(containers) != 1:
        raise ValueError("phone_fallback_container_identity_invalid")
    container = containers[0]
    qualify_runtime(container)
    env = container.get("env") or []
    values = {row.get("name"): row.get("value") for row in env}
    expected = {
        "HUSHH_DEPLOY_ENV": "production",
        "ENVIRONMENT": "production",
        "GOOGLE_CLOUD_PROJECT": PROJECT,
        "HUSHH_DEPLOY_SOURCE": source,
        "HUSHH_DEPLOY_SHA": sha,
        "HUSHH_DEPLOY_RUN_ID": run_id,
    }
    # Retained live readers can predate the posture binding. New staging always supplies it.
    if cold and posture is None and "HUSHH_TRAFFIC_POSTURE" in values:
        posture = "live"
    if posture is not None:
        if posture not in {"stage_dark", "live"}:
            raise ValueError("phone_fallback_posture_invalid")
        expected["HUSHH_TRAFFIC_POSTURE"] = posture
        if (
            posture == "stage_dark"
            and (metadata.get("annotations") or {}).get(
                "autoscaling.knative.dev/minScale", "0"
            )
            != "0"
        ):
            raise ValueError("phone_fallback_dark_min_scale_invalid")
    if cold:
        expected.update(AUTH_PHONE_RECOVERY_ENABLED="false", WORKOS_SSO_ENABLED="false")
    if (
        len(env) != len(values)
        or container.get("command") not in (None, [])
        or container.get("args") not in (None, [])
        or any(values.get(key) != value for key, value in expected.items())
        or any("valueFrom" in row for row in env if row.get("name") in expected)
        or any(
            labels.get(key) != value
            for key, value in {
                "serving.knative.dev/service": SERVICE,
                "deploy-env": "production",
                "deploy-source": source,
                "deploy-sha": sha,
                "github-run-id": run_id,
                "account-deletion-contract": "v201",
            }.items()
        )
        or spec.get("serviceAccountName")
        != f"{SERVICE}-runtime@{PROJECT}.iam.gserviceaccount.com"
        or container.get("image") != image
        or status.get("imageDigest") != image
        or not any(
            row.get("type") == "Ready" and str(row.get("status")).lower() == "true"
            for row in status.get("conditions", [])
        )
    ):
        raise ValueError("phone_fallback_revision_not_qualified")
    return {
        "revision": metadata["name"],
        "source": sha,
        "image": image,
        "project": PROJECT,
        "region": REGION,
        "run_id": run_id,
    }


def qualify_revision(
    revision: dict, *, sha: str, image: str, run_id: str, posture: str | None = None
) -> dict:
    receipt = _qualify_revision(
        revision,
        sha=sha,
        image=image,
        run_id=run_id,
        source="deploy-production-phone-rollback",
        cold=True,
        posture=posture,
    )
    return {**receipt, "recovery": False, "sso": False}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _qualify_maintenance_notice(notice_name: str, notice_image: str) -> None:
    match = re.fullmatch(r"consent-protocol-notice-([0-9]{1,56})", notice_name)
    if not match or not re.fullmatch(
        r"gcr\.io/hushh-pda/maintenance-responder@sha256:[0-9a-f]{64}", notice_image
    ):
        raise ValueError("phone_rollback_maintenance_notice_identity_invalid")
    notice = cloud_document("revisions", notice_name)
    metadata, spec, status = (
        notice.get(key) or {} for key in ("metadata", "spec", "status")
    )
    labels = metadata.get("labels") or {}
    containers = spec.get("containers") or []
    ready = any(
        row.get("type") == "Ready" and str(row.get("status")).lower() == "true"
        for row in (status.get("conditions") or [])
    )
    if (
        metadata.get("name") != notice_name
        or labels.get("serving.knative.dev/service") != SERVICE
        or labels.get("maintenance-notice") != match[1]
        or spec.get("serviceAccountName")
        != f"maintenance-notice-prod@{PROJECT}.iam.gserviceaccount.com"
        or len(containers) != 1
        or containers[0].get("image") != notice_image
        or status.get("imageDigest") != notice_image
        or not ready
    ):
        raise ValueError("phone_rollback_maintenance_notice_unqualified")


def inspect_existing(
    *,
    revision_name: str,
    sha: str,
    image: str,
    run_id: str,
    source: str,
    maintenance_notice: tuple[str, str] | None = None,
) -> dict:
    """Check a serving revision against independently accepted release identity."""
    if (
        source != "deploy-production"
        or not re.fullmatch(r"[1-9][0-9]*", run_id)
        or not re.fullmatch(r"[0-9a-f]{40}", sha)
        or not re.fullmatch(
            r"gcr\.io/hushh-pda/consent-protocol@sha256:[0-9a-f]{64}", image
        )
    ):
        raise ValueError("phone_rollback_existing_release_identity_invalid")
    service = cloud_document("services", SERVICE)
    status = service.get("status") or {}
    latest = status.get("latestReadyRevisionName")
    traffic = status.get("traffic") or []
    positive = [row for row in traffic if int(row.get("percent") or 0) > 0]
    expected_serving = maintenance_notice[0] if maintenance_notice else revision_name
    if (
        (service.get("metadata") or {}).get("name") != SERVICE
        or any(not 0 <= int(row.get("percent") or 0) <= 100 for row in traffic)
        or len(positive) != 1
        or int(positive[0]["percent"]) != 100
        or (
            positive[0].get("revisionName")
            or (latest if positive[0].get("latestRevision") else None)
        )
        != expected_serving
    ):
        raise ValueError("phone_rollback_existing_must_solely_serve_traffic")
    if maintenance_notice is not None:
        _qualify_maintenance_notice(maintenance_notice[0], maintenance_notice[1])
    address = urlparse(str(status.get("url") or ""))
    if (
        address.scheme != "https"
        or address.username
        or address.password
        or address.port
        or not re.fullmatch(
            r"consent-protocol-[a-z0-9]+(?:-[a-z0-9]+)*\.a\.run\.app",
            address.hostname or "",
        )
        or address.path
        or address.query
        or address.fragment
    ):
        raise ValueError("phone_rollback_existing_service_url_invalid")
    receipt = _qualify_revision(
        cloud_document("revisions", revision_name),
        sha=sha,
        image=image,
        run_id=run_id,
        source=source,
        cold=False,
    )
    if receipt["revision"] != revision_name:
        raise ValueError("phone_rollback_existing_revision_mismatch")
    if maintenance_notice is not None:
        return {
            **receipt,
            "deploy_source": source,
            "health": "maintenance_closed",
            "traffic_percent": 0,
            "maintenance_notice": maintenance_notice[0],
        }
    with build_opener(_NoRedirect).open(
        status["url"] + "/health", timeout=10
    ) as response:
        if response.status != 200:
            raise ValueError("phone_fallback_health_failed")
    return {
        **receipt,
        "deploy_source": source,
        "health": "passed",
        "traffic_percent": 100,
    }


def inspect_cold(*, sha: str, image: str, run_id: str) -> dict:
    if not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise ValueError("phone_fallback_run_identity_invalid")
    tag = f"phone-rollback-{run_id}"
    service = cloud_document("services", SERVICE)
    matching = [
        row
        for row in service.get("status", {}).get("traffic", [])
        if row.get("tag") == tag
    ]
    if len(matching) != 1 or int(matching[0].get("percent") or 0) != 0:
        raise ValueError("phone_fallback_must_have_zero_traffic")
    target = matching[0]
    latest = service.get("status", {}).get("latestReadyRevisionName")
    if any(
        int(row.get("percent") or 0) > 0
        and (row.get("revisionName") or (latest if row.get("latestRevision") else None))
        == target["revisionName"]
        for row in service.get("status", {}).get("traffic", [])
    ):
        raise ValueError("phone_fallback_revision_already_serves_traffic")
    address = urlparse(str(target.get("url") or ""))
    if (
        address.scheme != "https"
        or address.username
        or address.password
        or address.port
        or not address.hostname
        or not address.hostname.startswith(tag + "---")
        or not address.hostname.endswith(".a.run.app")
        or address.path
        or address.query
        or address.fragment
    ):
        raise ValueError("phone_fallback_tag_url_invalid")
    receipt = qualify_revision(
        cloud_document("revisions", target["revisionName"]),
        sha=sha,
        image=image,
        run_id=run_id,
        posture=os.environ.get("TRAFFIC_POSTURE", "live"),
    )
    if receipt["revision"] != target["revisionName"]:
        raise ValueError("phone_fallback_tag_revision_mismatch")
    _ensure_tls_trust_roots()
    for attempt in range(COLD_HEALTH_ATTEMPTS):
        try:
            with build_opener(_NoRedirect).open(
                target["url"] + "/health", timeout=10
            ) as response:
                if response.status != 200:
                    raise ValueError("phone_fallback_health_failed")
            break
        except (URLError, TimeoutError):
            # A slow cold start can time out while reading, which urllib does not
            # wrap in URLError. Both stay inside the same bounded retry budget.
            if attempt + 1 >= COLD_HEALTH_ATTEMPTS:
                raise
            time.sleep(COLD_HEALTH_RETRY_DELAY)
    return {**receipt, "health": "passed"}
