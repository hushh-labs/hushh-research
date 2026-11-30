#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Reversible, non-destructive hibernation and resumption for standalone Drive workers.

Hibernation pauses `drive-work-*` Cloud Scheduler jobs (preserving schedule, OIDC
identity, target URI, and retry configuration) and enforces scale-to-zero
(`minInstanceCount == 0`) on allowlisted Drive worker Cloud Run services without
deleting services, revisions, IAM bindings, or Secret Manager mounts.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

ALLOWED_PROJECTS = frozenset({"hushh-pda-uat", "hushh-pda"})
ALLOWED_MODES = ("hibernate", "resume")
ALLOWLIST_SERVICES = (
    "consent-protocol-drive-worker",
    "consent-protocol-drive-v1-worker",
)
SCHEDULER_PREFIX = "drive-work-"

ApiCaller = Callable[[str, str, dict[str, Any] | None], tuple[int, dict[str, Any]]]
ScaleUpdater = Callable[[str, str, str], None]


def _default_access_token() -> str:
    env_token = os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN", "").strip()
    if env_token:
        return env_token
    return subprocess.check_output(  # noqa: S603 -- Fixed gcloud token lookup, no shell.
        ["gcloud", "auth", "print-access-token"],
        text=True,
        timeout=30,
    ).strip()


def make_api_caller(project: str, token: str) -> ApiCaller:
    def _call(
        method: str, url: str, body: dict[str, Any] | None = None
    ) -> tuple[int, dict[str, Any]]:
        headers = {
            "Authorization": f"Bearer {token}",
            "X-Goog-User-Project": project,
        }
        payload_bytes: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload_bytes = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url, data=payload_bytes, headers=headers, method=method
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310 -- Fixed Google Cloud HTTPS endpoints only.
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as exc:
            return exc.code, {"error": exc.read().decode(errors="replace")[:300]}

    return _call


def _default_scale_to_zero(project: str, region: str, service: str) -> None:
    if project not in ALLOWED_PROJECTS or service not in ALLOWLIST_SERVICES:
        raise ValueError("Unreviewed project or service for scale-to-zero update")
    subprocess.run(  # noqa: S603 -- Allowlisted project and service arguments, no shell.
        [
            "gcloud",
            "run",
            "services",
            "update",
            service,
            f"--project={project}",
            f"--region={region}",
            "--min-instances=0",
            "--quiet",
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=120,
    )


def _min_instance_count(service_payload: dict[str, Any]) -> int:
    template = service_payload.get("template") or {}
    scaling = template.get("scaling") or {}
    raw = scaling.get("minInstanceCount")
    if raw is None:
        return 0
    return int(raw)


def _service_ready(service_payload: dict[str, Any]) -> bool:
    terminal = service_payload.get("terminalCondition") or {}
    if terminal.get("state") == "CONDITION_SUCCEEDED":
        return True
    for cond in service_payload.get("conditions") or []:
        if cond.get("type") == "Ready" and cond.get("state") == "CONDITION_SUCCEEDED":
            return True
    return bool(service_payload.get("latestReadyRevision"))


def _list_drive_jobs(
    api: ApiCaller, project: str, region: str
) -> list[dict[str, Any]]:
    jobs_url = (
        f"https://cloudscheduler.googleapis.com/v1/projects/{project}"
        f"/locations/{region}/jobs"
    )
    code, payload = api("GET", jobs_url, None)
    if code != 200:
        raise RuntimeError(f"Failed listing Cloud Scheduler jobs: HTTP {code} {payload}")
    matched = [
        job
        for job in (payload.get("jobs") or [])
        if isinstance(job, dict)
        and str(job.get("name") or "").rsplit("/", 1)[-1].startswith(SCHEDULER_PREFIX)
    ]
    return sorted(matched, key=lambda item: str(item.get("name") or ""))


def execute_worker_lifecycle(
    *,
    project: str,
    region: str,
    mode: str,
    apply: bool,
    api: ApiCaller,
    scale_to_zero: ScaleUpdater = _default_scale_to_zero,
) -> str:
    if project not in ALLOWED_PROJECTS:
        raise ValueError(f"Unsupported project: {project}")
    if mode not in ALLOWED_MODES:
        raise ValueError(f"Unsupported mode: {mode}")

    heading_verb = "Hibernation" if mode == "hibernate" else "Resumption"
    summary = [
        f"## Standalone Drive Worker {heading_verb} (`{project}`, `mode={mode}`, `apply={str(apply).lower()}`)",
        "",
        "> Non-destructive policy: Cloud Scheduler definitions and Cloud Run worker services/revisions are preserved intact (never deleted).",
        "",
    ]

    drive_jobs = _list_drive_jobs(api, project, region)

    if mode == "hibernate":
        if not drive_jobs:
            summary.append(
                "- Cloud Scheduler `drive-work-*`: 0 jobs present (nothing to pause)"
            )
        for job in drive_jobs:
            full_name = str(job["name"])
            short = full_name.rsplit("/", 1)[-1]
            state = str(job.get("state") or "UNKNOWN")
            schedule = str(job.get("schedule") or "unknown")
            if state == "PAUSED":
                summary.append(
                    f"- Cloud Scheduler job `{short}`: already `PAUSED` (schedule `{schedule}` preserved)"
                )
                continue
            if apply:
                pcode, ppayload = api(
                    "POST",
                    f"https://cloudscheduler.googleapis.com/v1/{full_name}:pause",
                    {},
                )
                if pcode != 200:
                    raise RuntimeError(
                        f"Failed pausing scheduler job {short}: HTTP {pcode} {ppayload}"
                    )
                summary.append(
                    f"- Paused Cloud Scheduler job `{short}` (`{state}` -> `PAUSED`, schedule `{schedule}` preserved)"
                )
            else:
                summary.append(
                    f"- Would pause Cloud Scheduler job `{short}` (currently `{state}`, schedule `{schedule}`)"
                )

        present_services: list[str] = []
        for svc in ALLOWLIST_SERVICES:
            svc_url = (
                f"https://run.googleapis.com/v2/projects/{project}"
                f"/locations/{region}/services/{svc}"
            )
            scode, spayload = api("GET", svc_url, None)
            if scode == 404:
                summary.append(
                    f"- Cloud Run service `{svc}`: absent (re-creatable on demand via deploy enable switch)"
                )
                continue
            if scode != 200:
                raise RuntimeError(
                    f"Failed inspecting Cloud Run service {svc}: HTTP {scode} {spayload}"
                )
            present_services.append(svc)
            min_instances = _min_instance_count(spayload)
            latest_rev = str(spayload.get("latestReadyRevision") or "").rsplit("/", 1)[-1]
            if min_instances == 0:
                summary.append(
                    f"- Cloud Run service `{svc}`: preserved intact at scale-to-zero (`minInstanceCount=0`, revision `{latest_rev}`)"
                )
            elif apply:
                scale_to_zero(project, region, svc)
                summary.append(
                    f"- Scaled Cloud Run service `{svc}` to zero (`minInstanceCount`: `{min_instances}` -> `0`, service preserved)"
                )
            else:
                summary.append(
                    f"- Would scale Cloud Run service `{svc}` to zero (currently `minInstanceCount={min_instances}`)"
                )

        if apply:
            verified_jobs = _list_drive_jobs(api, project, region)
            unpaused = [
                str(j["name"]).rsplit("/", 1)[-1]
                for j in verified_jobs
                if j.get("state") != "PAUSED"
            ]
            if unpaused:
                raise RuntimeError(
                    f"Drive scheduler jobs not PAUSED after hibernation: {unpaused}"
                )
            for svc in present_services:
                svc_url = (
                    f"https://run.googleapis.com/v2/projects/{project}"
                    f"/locations/{region}/services/{svc}"
                )
                rcode, rpayload = api("GET", svc_url, None)
                if rcode != 200:
                    raise RuntimeError(
                        f"Cloud Run service {svc} missing or unreadable after hibernation (HTTP {rcode})"
                    )
                if _min_instance_count(rpayload) != 0:
                    raise RuntimeError(
                        f"Cloud Run service {svc} still has minInstanceCount > 0 after hibernation"
                    )
            summary.append("")
            summary.append(
                f"**Verified live:** {len(verified_jobs)} `drive-work-*` scheduler job(s) `PAUSED`, "
                f"{len(present_services)} standalone Drive worker service(s) preserved intact at `minInstanceCount=0` (zero deletions)."
            )
    else:
        primary_url = (
            f"https://run.googleapis.com/v2/projects/{project}"
            f"/locations/{region}/services/consent-protocol-drive-worker"
        )
        scode, spayload = api("GET", primary_url, None)
        if scode == 404:
            if apply:
                raise RuntimeError(
                    "Cannot resume Drive schedulers while consent-protocol-drive-worker is absent; "
                    "stage the worker first via the governed deploy workflow enable switch."
                )
            summary.append(
                "- Cloud Run service `consent-protocol-drive-worker`: absent (stage via governed deploy workflow before applying resume)"
            )
        elif scode != 200 or not _service_ready(spayload):
            raise RuntimeError(
                f"Cloud Run service consent-protocol-drive-worker is not ready (HTTP {scode})"
            )
        else:
            latest_rev = str(spayload.get("latestReadyRevision") or "").rsplit("/", 1)[-1]
            summary.append(
                f"- Cloud Run service `consent-protocol-drive-worker`: ready (`{latest_rev}`)"
            )

        if not drive_jobs:
            if apply:
                raise RuntimeError(
                    "No drive-work-* Cloud Scheduler jobs exist to resume; "
                    "provision them via the governed deploy workflow enable switch."
                )
            summary.append("- Cloud Scheduler `drive-work-*`: 0 jobs present")
        for job in drive_jobs:
            full_name = str(job["name"])
            short = full_name.rsplit("/", 1)[-1]
            state = str(job.get("state") or "UNKNOWN")
            schedule = str(job.get("schedule") or "unknown")
            if state == "ENABLED":
                summary.append(
                    f"- Cloud Scheduler job `{short}`: already `ENABLED` (schedule `{schedule}`)"
                )
                continue
            if apply:
                rcode, rpayload = api(
                    "POST",
                    f"https://cloudscheduler.googleapis.com/v1/{full_name}:resume",
                    {},
                )
                if rcode != 200:
                    raise RuntimeError(
                        f"Failed resuming scheduler job {short}: HTTP {rcode} {rpayload}"
                    )
                summary.append(
                    f"- Resumed Cloud Scheduler job `{short}` (`{state}` -> `ENABLED`, schedule `{schedule}`)"
                )
            else:
                summary.append(
                    f"- Would resume Cloud Scheduler job `{short}` (currently `{state}`, schedule `{schedule}`)"
                )

        if apply:
            verified_jobs = _list_drive_jobs(api, project, region)
            not_enabled = [
                str(j["name"]).rsplit("/", 1)[-1]
                for j in verified_jobs
                if j.get("state") != "ENABLED"
            ]
            if not_enabled:
                raise RuntimeError(
                    f"Drive scheduler jobs not ENABLED after resume: {not_enabled}"
                )
            summary.append("")
            summary.append(
                f"**Verified live:** {len(verified_jobs)} `drive-work-*` scheduler job(s) `ENABLED` against ready `consent-protocol-drive-worker`."
            )

    return "\n".join(summary) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", choices=sorted(ALLOWED_PROJECTS), required=True)
    parser.add_argument("--region", default="us-central1")
    parser.add_argument("--mode", choices=ALLOWED_MODES, default="hibernate")
    parser.add_argument("--apply", choices=("true", "false"), default="false")
    parser.add_argument("--summary-file", default="")
    args = parser.parse_args()

    token = _default_access_token()
    text = execute_worker_lifecycle(
        project=args.project,
        region=args.region,
        mode=args.mode,
        apply=args.apply == "true",
        api=make_api_caller(args.project, token),
    )
    print(text)
    summary_path = args.summary_file or os.environ.get("GITHUB_STEP_SUMMARY", "")
    if summary_path:
        Path(summary_path).open("a", encoding="utf-8").write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
