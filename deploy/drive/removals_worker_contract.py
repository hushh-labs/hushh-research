#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Pure verification contracts for the isolated production Drive removals lane.

This lane revokes Drive permissions and expired bulk shares only. It requires
zero Stripe secrets, never widens legacy sharing flags, and never uses the
legacy ``drive-work-*`` scheduler namespace reserved for retirement checks.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

PROJECT = "hushh-pda"
REGION = "us-central1"
SERVICE = "consent-protocol-drive-removals-worker"
RUNTIME_SERVICE_ACCOUNT = "consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com"
SCHEDULER_ACCOUNT = "drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com"
PUBLIC_ORIGIN = "https://api.hushh.ai"
DRAIN_PATH = "/api/internal/drive-work/drain"
JOB_NAME = "drive-removals-prod"
STAGE = "removals"
DEFAULT_RUNTIME_CONFIG_NAME = "BACKEND_RUNTIME_CONFIG_JSON"
CANONICAL_SCHEDULE = "*/5 * * * *"
ALLOWED_SCHEDULES = frozenset({"* * * * *", "*/5 * * * *", "*/15 * * * *"})
WORKER_ORIGIN = re.compile(
    r"https://consent-protocol-drive-removals-worker-[a-z0-9-]+\.a\.run\.app\Z"
)
IMAGE_PATTERN = re.compile(r"gcr\.io/hushh-pda/consent-protocol@sha256:[0-9a-f]{64}\Z")
SHA_PATTERN = re.compile(r"[0-9a-f]{40}\Z")
ALLOWED_RUNTIME_SECRET = re.compile(
    r"(?:BACKEND_RUNTIME_CONFIG_JSON|BACKEND_RUNTIME_CONFIG_JSON_DRIVE_[1-9][0-9]*_[1-9][0-9]*)\Z"
)
REQUIRED_ENV = {
    "ENVIRONMENT": "production",
    "GOOGLE_CLOUD_PROJECT": PROJECT,
    "DRIVE_WORKER_MODE": "true",
    "DRIVE_WORK_DRAIN_ENABLED": "true",
    "DRIVE_WORKER_REMOVALS_ONLY": "true",
    "DRIVE_WORKER_V1_ONLY": "false",
    "DRIVE_ISSUED_MAINTENANCE_ENABLED": "false",
    "DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID": PROJECT,
    "DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL": SCHEDULER_ACCOUNT,
    "DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE": PUBLIC_ORIGIN,
}
REQUIRED_SECRETS = frozenset(
    {
        "BACKEND_RUNTIME_CONFIG_JSON",
        "DB_USER",
        "DB_PASSWORD",
        "APP_SIGNING_KEY",
        "VAULT_DATA_KEY",
        "GOOGLE_DRIVE_OAUTH_CLIENT_ID",
        "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET",
        "EXTERNAL_CONNECTOR_CREDENTIAL_KEY",
        "DRIVE_DOCUMENT_KEY_V1",
        "DRIVE_SHARING_KEY_V1",
    }
)
FORBIDDEN_ENV_PREFIXES = ("STRIPE_",)
FORBIDDEN_ENV_NAMES = frozenset({"APP_FRONTEND_ORIGIN"})
RETRY_POLICY = {
    "retryCount": 3,
    "minBackoffDuration": "10s",
    "maxBackoffDuration": "120s",
    "maxDoublings": 3,
    "maxRetryDuration": "0s",
}
REVIEWED_HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Google-Cloud-Scheduler",
}


class RemovalsContractError(ValueError):
    """Redacted failure when the removals worker or scheduler breaks isolation."""


def verify_removals_worker_revision(
    revision: dict,
    *,
    expected_sha: str,
    expected_image: str,
    expected_runtime_secret: str = DEFAULT_RUNTIME_CONFIG_NAME,
) -> None:
    """Prove a Cloud Run revision is strictly removals-only with zero Stripe bindings."""
    if not SHA_PATTERN.fullmatch(expected_sha):
        raise RemovalsContractError("Expected deploy SHA is invalid")
    if not IMAGE_PATTERN.fullmatch(expected_image):
        raise RemovalsContractError("Expected worker image digest is invalid")
    if not ALLOWED_RUNTIME_SECRET.fullmatch(expected_runtime_secret):
        raise RemovalsContractError("Expected runtime config secret is unreviewed")
    if not isinstance(revision, dict):
        raise RemovalsContractError("Revision payload is invalid")

    labels = (revision.get("metadata") or {}).get("labels") or {}
    if labels.get("deploy-sha") != expected_sha:
        raise RemovalsContractError("Removals worker revision deploy-sha mismatch")

    conditions = (revision.get("status") or {}).get("conditions") or []
    ready = [
        item
        for item in conditions
        if isinstance(item, dict) and item.get("type") == "Ready"
    ]
    if len(ready) != 1 or ready[0].get("status") != "True":
        raise RemovalsContractError("Removals worker revision is not Ready")

    spec = revision.get("spec") or {}
    if spec.get("serviceAccountName") != RUNTIME_SERVICE_ACCOUNT:
        raise RemovalsContractError("Removals worker runtime identity mismatch")

    containers = spec.get("containers") or []
    if len(containers) != 1 or not isinstance(containers[0], dict):
        raise RemovalsContractError("Removals worker must run a single app container")
    container = containers[0]
    if container.get("name") != "drive-worker":
        raise RemovalsContractError("Removals worker container name mismatch")
    if container.get("image") != expected_image:
        raise RemovalsContractError("Removals worker image digest mismatch")

    env_items = container.get("env")
    if not isinstance(env_items, list):
        raise RemovalsContractError("Removals worker environment is unavailable")

    values: dict[str, str] = {}
    secret_refs: dict[str, str] = {}
    for item in env_items:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise RemovalsContractError(
                "Removals worker environment entry is malformed"
            )
        name = item["name"]
        secret_name = ((item.get("valueFrom") or {}).get("secretKeyRef") or {}).get(
            "name"
        )
        upper_name = name.upper()
        upper_secret = str(secret_name or "").upper()
        if name == "DRIVE_REMOVALS_MAINTENANCE_ENABLED":
            raise RemovalsContractError(
                "Removals worker must not set retired API maintenance flag"
            )
        if (
            any(upper_name.startswith(prefix) for prefix in FORBIDDEN_ENV_PREFIXES)
            or name in FORBIDDEN_ENV_NAMES
            or "STRIPE" in upper_secret
        ):
            raise RemovalsContractError(
                "Removals worker must not bind Stripe or checkout origin settings"
            )
        if secret_name is not None:
            secret_refs[name] = str(secret_name)
        elif "value" in item:
            values[name] = str(item["value"])

    for key, expected in REQUIRED_ENV.items():
        if values.get(key) != expected:
            raise RemovalsContractError(
                f"Removals worker isolation flag {key} does not match contract"
            )

    missing_secrets = REQUIRED_SECRETS - set(secret_refs)
    if missing_secrets:
        raise RemovalsContractError("Removals worker is missing required Drive secrets")
    if secret_refs.get("BACKEND_RUNTIME_CONFIG_JSON") != expected_runtime_secret:
        raise RemovalsContractError("Removals worker runtime config secret mismatch")


def verify_removals_scheduler_job(
    job: dict,
    *,
    target_origin: str,
    expected_state: str | None = None,
) -> dict[str, object]:
    """Prove the independent removals scheduler targets only stage='removals'."""
    if JOB_NAME.startswith("drive-work-"):
        raise RemovalsContractError(
            "Removals job must not share the legacy drive-work-* prefix"
        )
    if not WORKER_ORIGIN.fullmatch(target_origin):
        raise RemovalsContractError(
            "Removals scheduler origin is outside the reviewed boundary"
        )
    if expected_state is not None and expected_state not in {"ENABLED", "PAUSED"}:
        raise RemovalsContractError(
            "Expected scheduler state must be ENABLED or PAUSED"
        )
    if not isinstance(job, dict):
        raise RemovalsContractError("Scheduler job payload is invalid")

    expected_name = f"projects/{PROJECT}/locations/{REGION}/jobs/{JOB_NAME}"
    if job.get("name") != expected_name:
        raise RemovalsContractError("Removals scheduler job name mismatch")

    state = job.get("state")
    allowed_states = (
        {expected_state} if expected_state is not None else {"ENABLED", "PAUSED"}
    )
    if state not in allowed_states:
        raise RemovalsContractError("Removals scheduler job state is outside contract")

    schedule = job.get("schedule")
    if schedule not in ALLOWED_SCHEDULES or job.get("timeZone") != "Etc/UTC":
        raise RemovalsContractError("Removals scheduler cadence or timezone is invalid")

    if job.get("attemptDeadline") != "240s":
        raise RemovalsContractError("Removals scheduler attempt deadline is invalid")

    retry = job.get("retryConfig")
    if not isinstance(retry, dict):
        raise RemovalsContractError("Removals scheduler retry policy is missing")
    normalized_retry = {
        "retryCount": retry.get("retryCount"),
        "minBackoffDuration": retry.get("minBackoffDuration"),
        "maxBackoffDuration": retry.get("maxBackoffDuration"),
        "maxDoublings": retry.get("maxDoublings"),
        "maxRetryDuration": retry.get("maxRetryDuration", "0s"),
    }
    if normalized_retry != RETRY_POLICY:
        raise RemovalsContractError("Removals scheduler retry policy is invalid")

    target = job.get("httpTarget")
    if not isinstance(target, dict) or target.get("httpMethod") != "POST":
        raise RemovalsContractError("Removals scheduler HTTP method is invalid")

    uri = target.get("uri")
    if not isinstance(uri, str):
        raise RemovalsContractError("Removals scheduler URI is missing")
    parsed = urlsplit(uri)
    if (
        parsed.scheme != "https"
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or uri != target_origin + DRAIN_PATH
    ):
        raise RemovalsContractError(
            "Removals scheduler URI does not match target origin"
        )

    headers = target.get("headers")
    if headers != REVIEWED_HEADERS:
        raise RemovalsContractError("Removals scheduler HTTP headers are invalid")

    oidc = target.get("oidcToken")
    if (
        not isinstance(oidc, dict)
        or oidc.get("serviceAccountEmail") != SCHEDULER_ACCOUNT
        or oidc.get("audience") != PUBLIC_ORIGIN
    ):
        raise RemovalsContractError(
            "Removals scheduler OIDC identity or audience is invalid"
        )

    raw_body = target.get("body")
    if not isinstance(raw_body, str):
        raise RemovalsContractError("Removals scheduler body is missing")
    try:
        decoded = base64.b64decode(raw_body, validate=True).decode("utf-8")
        parsed_body = json.loads(decoded)
    except (ValueError, UnicodeError, binascii.Error) as exc:
        raise RemovalsContractError("Removals scheduler body is malformed") from exc
    expected_body = json.dumps({"stage": STAGE}, separators=(",", ":"))
    if parsed_body != {"stage": STAGE} or decoded != expected_body:
        raise RemovalsContractError(
            "Removals scheduler body must request only stage=removals"
        )

    return {
        "name": JOB_NAME,
        "state": state,
        "schedule": schedule,
        "uri": uri,
        "audience": PUBLIC_ORIGIN,
        "serviceAccountEmail": SCHEDULER_ACCOUNT,
        "stage": STAGE,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    rev = subparsers.add_parser("verify-revision")
    rev.add_argument("--expected-sha", required=True)
    rev.add_argument("--expected-image", required=True)
    rev.add_argument("--expected-runtime-secret", default="BACKEND_RUNTIME_CONFIG_JSON")
    rev.add_argument("--input", type=Path)

    job = subparsers.add_parser("verify-job")
    job.add_argument("--target-origin", required=True)
    job.add_argument("--expected-state", choices=("ENABLED", "PAUSED"))
    job.add_argument("--input", type=Path)

    args = parser.parse_args(argv)
    raw = args.input.read_text(encoding="utf-8") if args.input else sys.stdin.read()
    try:
        payload = json.loads(raw)
        if args.command == "verify-revision":
            verify_removals_worker_revision(
                payload,
                expected_sha=args.expected_sha,
                expected_image=args.expected_image,
                expected_runtime_secret=args.expected_runtime_secret,
            )
            print("Verified isolated production Drive removals worker revision")
        else:
            verified = verify_removals_scheduler_job(
                payload,
                target_origin=args.target_origin,
                expected_state=args.expected_state,
            )
            print(json.dumps(verified, sort_keys=True))
    except (RemovalsContractError, json.JSONDecodeError, OSError) as exc:
        print(f"Drive removals contract verification failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
