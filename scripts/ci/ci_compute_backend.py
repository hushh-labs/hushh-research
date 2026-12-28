#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Backup CI compute: run the same Linux lanes on Cloud Build.

GitHub Actions stays the only verdict issuer. When the repository variable
``CI_COMPUTE_BACKEND`` asks for it, ``ci.yml`` skips its Linux lane jobs and one
coordinator job runs the *same job definitions* (same SHA, same env, same
steps) as Cloud Build builds, then reports one result per lane job to
``CI Status Gate``. Developers can pre-run the same builds with their own
Google access (``./bin/hushh ci cloudbuild``); the coordinator adopts a
matching successful build instead of running it again.

Rules: docs/operations/ci/cloud-build-compute-mirror.md
"""

# Commands and URLs below are fixed CI tool invocations and https endpoints.
# ruff: noqa: S603, S310
from __future__ import annotations

import argparse
import base64
import datetime as dt
import gzip
import hashlib
import http.client
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloudbuild_spend  # noqa: E402
import cloudbuild_telemetry as telemetry  # noqa: E402
import gha_workflow as gha  # noqa: E402
from cloudbuild_lane_runner import decode_facts  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
POLICY_PATH = ROOT / "config" / "ci-governance.json"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "ci.yml"
CLOUDBUILD_CONFIG = ROOT / "deploy" / "ci.cloudbuild.yaml"
POLICY_KEY = "ci_compute_backend"

MODES = ("github", "cloudbuild", "auto", "shadow")
OFFLOAD_EVENTS = ("pull_request", "merge_group")
ACTIVE = frozenset({"QUEUED", "PENDING", "WORKING"})
INFRA_FAILURE = frozenset({"TIMEOUT", "CANCELLED", "INTERNAL_ERROR", "EXPIRED"})
# Google's limits: https://docs.cloud.google.com/build/docs/configuring-builds/substitute-variable-values
MAX_SUBSTITUTION_CHARS = 4000
FACTS_KEY = "_FACTS_B64"
FACTS_KEY_RE = re.compile(rf"{FACTS_KEY}(?:_(\d+))?")
TAG_RE = re.compile(r"^[\w][\w.-]{0,127}$")
NEEDS_REF = re.compile(r"needs(?:\['([\w-]+)'\]|\.([\w-]+))\.outputs(?:\.([\w-]+)|\['([\w-]+)'\])")


# ---------------------------------------------------------------------------
# Policy (config/ci-governance.json -> ci_compute_backend)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Policy:
    raw: Mapping[str, Any]
    project: str
    region: str
    worker_pool: str
    fallback_machine_type: str
    worker_service_account: str
    submitter_service_account: str
    workload_identity_provider: str
    logs_bucket: str
    developer_group: str
    repository: str
    lanes: tuple[str, ...]
    lane_image: str
    queued_jobs_threshold: int
    oldest_queued_seconds_threshold: int
    xcode_queued_jobs_threshold: int
    xcode_oldest_queued_seconds_threshold: int
    merge_group_lanes_threshold: int
    daily_spend_cap_usd: float
    runner_label_prefix: str
    max_runs_inspected: int
    max_ongoing_builds: int
    max_infra_retries: int
    poll_seconds: int
    bootstrap_slack_minutes: int
    developer_needs: Mapping[str, Mapping[str, str]]
    developer_unit_shards: tuple[str, ...]
    global_pool_enabled: bool = False
    global_pool_region: str = "global"
    global_pool_machine_type: str = "E2_HIGHCPU_8"
    global_pool_max_ongoing_builds: int = 10
    global_pool_lanes: tuple[str, ...] = ()

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any]) -> "Policy":
        auto = raw["auto"]
        cap = raw["quota"]["daily_spend_cap_usd"]
        if type(cap) not in (int, float) or not math.isfinite(cap) or cap < 0:
            raise ValueError("Invalid daily_spend_cap_usd")
        lanes = tuple(raw["lanes"])
        if not lanes or len(set(lanes)) != len(lanes):
            raise ValueError("ci_compute_backend.lanes must be unique and non-empty")
        merge_group_lanes_threshold = int(auto.get("merge_group_lanes_threshold", 4))
        if merge_group_lanes_threshold < 1:
            raise ValueError("Invalid merge_group_lanes_threshold")
        global_pool = raw.get("global_pool") or {}
        global_enabled = bool(global_pool.get("enabled", False))
        global_region = str(global_pool.get("region", "global"))
        global_machine = str(global_pool.get("machine_type", "E2_HIGHCPU_8"))
        global_max = int(global_pool.get("max_ongoing_builds", 10))
        global_lanes = tuple(global_pool.get("lanes") or ())
        if global_max < 0:
            raise ValueError("Invalid global_pool.max_ongoing_builds")
        if any(lane not in lanes for lane in global_lanes):
            raise ValueError("global_pool.lanes must be a subset of ci_compute_backend.lanes")
        return cls(
            raw=raw,
            project=raw["project"],
            region=raw["region"],
            worker_pool=raw.get("worker_pool", ""),
            fallback_machine_type=raw["fallback_machine_type"],
            worker_service_account=raw["worker_service_account"],
            submitter_service_account=raw["submitter_service_account"],
            workload_identity_provider=raw["workload_identity_provider"],
            logs_bucket=raw["logs_bucket"],
            developer_group=raw["developer_group"],
            repository=raw["repository"],
            lanes=lanes,
            lane_image=raw["lane_image"],
            queued_jobs_threshold=int(auto["queued_jobs_threshold"]),
            oldest_queued_seconds_threshold=int(auto["oldest_queued_seconds_threshold"]),
            xcode_queued_jobs_threshold=int(auto["xcode_queued_jobs_threshold"]),
            xcode_oldest_queued_seconds_threshold=int(
                auto["xcode_oldest_queued_seconds_threshold"]
            ),
            merge_group_lanes_threshold=merge_group_lanes_threshold,
            daily_spend_cap_usd=cap,
            runner_label_prefix=auto["runner_label_prefix"],
            max_runs_inspected=int(auto["max_runs_inspected"]),
            max_ongoing_builds=int(raw["quota"]["max_ongoing_builds"]),
            max_infra_retries=int(raw["retry"]["max_infra_retries"]),
            poll_seconds=int(raw["poll_seconds"]),
            bootstrap_slack_minutes=int(raw["bootstrap_slack_minutes"]),
            developer_needs=raw["developer_defaults"]["needs"],
            developer_unit_shards=tuple(raw["developer_defaults"]["unit_shards"]),
            global_pool_enabled=global_enabled,
            global_pool_region=global_region,
            global_pool_machine_type=global_machine,
            global_pool_max_ongoing_builds=global_max,
            global_pool_lanes=global_lanes,
        )


def load_policy(path: Path = POLICY_PATH) -> Policy:
    return Policy.from_mapping(json.loads(path.read_text(encoding="utf-8"))[POLICY_KEY])


def config_digest(cloudbuild_config: bytes, policy: Policy) -> str:
    """Everything outside the tested SHA that shapes a lane build."""
    digest = hashlib.sha256()
    digest.update(cloudbuild_config)
    digest.update(json.dumps(policy.raw, sort_keys=True, separators=(",", ":")).encode())
    return digest.hexdigest()[:16]


# ---------------------------------------------------------------------------
# Lanes: selected by evaluating ci.yml's own job conditions
# ---------------------------------------------------------------------------
@dataclass(frozen=True, order=True)
class Lane:
    job: str
    shard: str = ""

    @property
    def id(self) -> str:
        return f"{self.job}@{self.shard}" if self.shard else self.job

    @property
    def tag(self) -> str:
        return "ln-" + self.id.replace("@", "-").replace("/", "of")


def _github_context(event: str) -> dict[str, Any]:
    return {"event_name": event, "event": {}, "base_ref": "", "ref": "", "sha": ""}


def selection_context(
    needs: Mapping[str, Mapping[str, Any]], event: str, inputs: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """Context in which ci.yml evaluates a lane's ``if:`` on GitHub compute."""
    rendered: dict[str, dict[str, Any]] = {
        name: {"result": "success", "outputs": dict(outputs)} for name, outputs in needs.items()
    }
    rendered.setdefault("preflight-gate", {"result": "success", "outputs": {}})
    # Lane selection is the GitHub-compute answer; offload is decided separately.
    rendered["preflight-gate"]["outputs"]["compute"] = "github"
    return {
        "needs": rendered,
        "inputs": dict(inputs or {}),
        "github": _github_context(event),
        "vars": {},
        "env": {},
    }


def select_lanes(
    workflow: Mapping[str, Any],
    policy: Policy,
    needs: Mapping[str, Mapping[str, Any]],
    event: str,
    inputs: Mapping[str, Any] | None = None,
) -> list[Lane]:
    ctx = selection_context(needs, event, inputs)
    status = {
        "cancelled": lambda: False,
        "always": lambda: True,
        "success": lambda: True,
        "failure": lambda: False,
    }
    lanes: list[Lane] = []
    for job_id in policy.lanes:
        job = workflow["jobs"][job_id]
        if not gha.truthy(gha.evaluate(job.get("if", "success()"), ctx, status=status)):
            continue
        matrix = (job.get("strategy") or {}).get("matrix")
        if matrix is None:
            lanes.append(Lane(job_id))
            continue
        expanded = gha.render_value(matrix, ctx)
        if isinstance(expanded, str):
            expanded = json.loads(expanded)
        if set(expanded) != {"shard"}:
            raise ValueError(f"{job_id}: only a single 'shard' matrix axis is mirrored")
        lanes.extend(Lane(job_id, str(shard)) for shard in expanded["shard"])
    return lanes


def referenced_needs(job: Mapping[str, Any]) -> list[tuple[str, str]]:
    """Needs outputs a job reads in its env/steps (selection, matrix and runner
    routing excluded: the coordinator decides membership, the shard is part of
    the lane id, and runs-on never alters test inputs or verdicts)."""
    body = {key: value for key, value in job.items() if key not in ("if", "strategy", "runs-on")}
    found = set()
    for expression in gha.references(body):
        for match in NEEDS_REF.finditer(expression):
            found.add((match.group(1) or match.group(2), match.group(3) or match.group(4)))
    return sorted(found)


# ---------------------------------------------------------------------------
# Facts, idempotency key and tags
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Facts:
    """The event facts a lane build needs; identical inputs give the same key."""

    event: str
    sha: str
    base_sha: str
    base_ref: str
    pr: str
    pr_head_sha: str
    repository: str
    needs: Mapping[str, Mapping[str, str]]

    def lane_payload(
        self, lane: Lane, workflow: Mapping[str, Any], *, origin: str, run_id: str, run_attempt: str
    ) -> dict[str, Any]:
        job = workflow["jobs"][lane.job]
        relevant: dict[str, dict[str, str]] = {}
        for need, output in referenced_needs(job):
            relevant.setdefault(need, {})[output] = str(self.needs.get(need, {}).get(output, ""))
        return {
            "event": self.event,
            "sha": self.sha,
            "base_sha": self.base_sha,
            "base_ref": self.base_ref,
            "pr": self.pr,
            "pr_head_sha": self.pr_head_sha,
            "repository": self.repository,
            "job": lane.job,
            "shard": lane.shard,
            "needs": relevant,
            "origin": origin,
            "run_id": run_id,
            "run_attempt": run_attempt,
        }


def facts_keys(substitutions: Mapping[str, Any]) -> list[str]:
    """The facts substitutions, in the order the lane step joins them."""
    keys = [key for key in substitutions if FACTS_KEY_RE.fullmatch(key)]
    return sorted(keys, key=lambda key: int(FACTS_KEY_RE.fullmatch(key).group(1) or 0))


def facts_substitutions(payload: Mapping[str, Any], declared: Mapping[str, Any]) -> dict[str, str]:
    """Facts spread over the substitutions the build config declares.

    Facts that fit one value stay plain base64. Larger ones (a long
    ``backend_test_files``) are gzipped and split. Every declared key is always
    sent because MUST_MATCH rejects a build that leaves one out.
    """
    keys = facts_keys(declared) or [FACTS_KEY]
    raw = json.dumps(payload, sort_keys=True).encode()
    blob = base64.b64encode(raw).decode()
    if len(blob) > MAX_SUBSTITUTION_CHARS and len(keys) > 1:
        blob = base64.b64encode(gzip.compress(raw, mtime=0)).decode()
    if len(blob) > MAX_SUBSTITUTION_CHARS * len(keys):
        raise ValueError(
            f"{payload['job']}: lane facts need {len(blob)} characters; "
            f"deploy/ci.cloudbuild.yaml holds {MAX_SUBSTITUTION_CHARS * len(keys)}"
        )
    return {
        key: blob[index * MAX_SUBSTITUTION_CHARS : (index + 1) * MAX_SUBSTITUTION_CHARS]
        for index, key in enumerate(keys)
    }


KEY_FIELDS = ("event", "sha", "base_sha", "base_ref", "repository", "job", "shard", "needs")


def idempotency_key(payload: Mapping[str, Any], cfg: str) -> str:
    material = {name: payload[name] for name in KEY_FIELDS}
    material["cfg"] = cfg
    blob = json.dumps(material, sort_keys=True, separators=(",", ":")).encode()
    return "ck-" + hashlib.sha256(blob).hexdigest()[:40]


def lane_tags(lane: Lane, payload: Mapping[str, Any], key: str) -> list[str]:
    tags = [
        "hussh-ci",
        key,
        f"sha-{payload['sha']}",
        f"ev-{payload['event']}",
        lane.tag,
        f"origin-{payload['origin']}",
    ]
    if payload.get("pr"):
        tags.append(f"pr-{payload['pr']}")
    if payload["origin"] == "github":
        tags.append(f"run-{payload['run_id']}-a{payload['run_attempt']}")
        tags.append(f"att-{payload['run_attempt']}")
    bad = [tag for tag in tags if not TAG_RE.match(tag)]
    if bad:
        raise ValueError(f"Invalid Cloud Build tags: {bad}")
    return tags


# ---------------------------------------------------------------------------
# Decisions (pure, unit tested)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class QueueStats:
    queued_jobs: int
    oldest_queued_seconds: float
    in_progress_jobs: int = 0


@dataclass(frozen=True)
class Decision:
    backend: str
    reason: str


def decide_backend(
    mode: str,
    *,
    event: str,
    fork: bool,
    exact_source: bool,
    lanes_needed: int,
    auth_ok: bool,
    ongoing_builds: int | None,
    queue: QueueStats | None,
    policy: Policy,
    xcode_active: bool = False,
) -> Decision:
    """Pick where this run's Linux lanes execute. Every doubt resolves to GitHub."""
    mode = (mode or "github").strip().lower()
    if mode not in MODES:
        return Decision("github", f"unknown mode '{mode}'")
    if mode == "github":
        return Decision("github", "switch is github")
    if event not in OFFLOAD_EVENTS:
        return Decision("github", f"{event} runs stay on GitHub")
    if exact_source:
        return Decision("github", "exact-source qualification stays on GitHub")
    if fork:
        return Decision("github", "fork pull requests cannot obtain cloud credentials")
    if lanes_needed <= 0:
        return Decision("github", "no Linux lane selected")
    if not auth_ok or ongoing_builds is None:
        return Decision("github", "Cloud Build authentication or inventory unavailable")
    if ongoing_builds + lanes_needed > policy.max_ongoing_builds:
        return Decision(
            "github",
            f"Cloud Build ceiling: {ongoing_builds} ongoing + "
            f"{lanes_needed} needed > {policy.max_ongoing_builds}",
        )
    if mode == "shadow":
        return Decision("shadow", "shadow: GitHub verdict, Cloud Build compared")
    if mode == "cloudbuild":
        return Decision("cloudbuild", "switch is cloudbuild")
    if event == "merge_group" and lanes_needed >= policy.merge_group_lanes_threshold:
        return Decision(
            "cloudbuild",
            f"auto: merge_group with {lanes_needed}/{policy.merge_group_lanes_threshold} "
            "Linux lanes bursts immediately",
        )
    if queue is None:
        return Decision("github", "auto: GitHub queue depth unavailable")
    jobs = policy.xcode_queued_jobs_threshold if xcode_active else policy.queued_jobs_threshold
    age = (
        policy.xcode_oldest_queued_seconds_threshold
        if xcode_active
        else policy.oldest_queued_seconds_threshold
    )
    eligible = queue.queued_jobs >= jobs or queue.oldest_queued_seconds >= age
    return Decision(
        "cloudbuild" if eligible else "github",
        f"auto: Xcode={xcode_active}, Ubuntu queue {queue.queued_jobs}/{jobs} jobs, "
        f"oldest wait {int(queue.oldest_queued_seconds)}/{age}s",
    )


@dataclass(frozen=True)
class BuildRecord:
    id: str
    status: str
    create_time: str
    attempt: str = ""
    origin: str = ""
    run_id: str = ""


@dataclass(frozen=True)
class Action:
    kind: str  # adopt | attach | submit | fail
    build_id: str = ""
    reason: str = ""


def infra_failures(builds: Iterable[BuildRecord]) -> int:
    return sum(1 for b in builds if b.status in INFRA_FAILURE and b.status != "CANCELLED")


def decide_adoption(
    builds: Sequence[BuildRecord],
    *,
    run_attempt: str,
    max_infra_retries: int,
    current_run_id: str = "",
) -> Action:
    """Same key builds: reuse any success, attach only same-run active, retry infra failures once.

    A cancelled build says nothing about the code: CI cancels its own builds
    whenever a pull request is reopened or changes draft state. It is run again
    and never counted as an infrastructure failure. An explicit GitHub re-run
    always gets one fresh build unless a success can be reused. Active builds
    owned by a different run are never attached so every active build has a
    single cancellation and retry owner.
    """
    ordered = sorted(builds, key=lambda b: b.create_time, reverse=True)
    for build in ordered:
        if build.status == "SUCCESS":
            return Action("adopt", build.id, "a matching build already succeeded")
    for build in ordered:
        if build.status in ACTIVE and (not current_run_id or build.run_id == current_run_id):
            return Action("attach", build.id, "a matching build is running")
    # Exclude foreign ACTIVE builds before evaluating terminal history so another
    # run's in-flight build never falls through to fail.
    relevant = [
        build
        for build in ordered
        if not (build.status in ACTIVE and current_run_id and build.run_id != current_run_id)
    ]
    if not relevant:
        return Action("submit", reason="no matching completed or same-run build")
    newest = relevant[0]
    already = any(b.origin == "github" and b.attempt == run_attempt for b in relevant)
    if run_attempt not in ("", "1") and not already:
        return Action("submit", reason=f"explicit GitHub re-run attempt {run_attempt}")
    if newest.status == "CANCELLED":
        return Action("submit", reason="the matching build was cancelled")
    if newest.status == "FAILURE":
        return Action("fail", newest.id, "a matching build failed its checks")
    infra = infra_failures(relevant)
    if newest.status in INFRA_FAILURE and infra <= max_infra_retries:
        return Action("submit", reason=f"infrastructure {newest.status}; retry {infra}")
    return Action("fail", newest.id, f"{newest.status} after {infra} infrastructure attempts")


def conclusion_for(status: str) -> str:
    if status == "SUCCESS":
        return "success"
    if status == "CANCELLED":
        return "cancelled"
    return "failure"


def aggregate(results: Mapping[str, str]) -> dict[str, str]:
    """Collapse lane ids (job@shard) to job results the way GitHub does for a matrix."""
    grouped: dict[str, list[str]] = {}
    for lane_id, result in results.items():
        grouped.setdefault(lane_id.split("@", 1)[0], []).append(result)
    out = {}
    for job, values in grouped.items():
        if "failure" in values:
            out[job] = "failure"
        elif "cancelled" in values:
            out[job] = "cancelled"
        else:
            out[job] = "success"
    return out


# ---------------------------------------------------------------------------
# Cloud Build REST client (stdlib only; token from the caller's own identity)
# ---------------------------------------------------------------------------
Opener = Callable[[urllib.request.Request], Any]


def _http_diagnostic(error: urllib.error.HTTPError, token: str) -> str:
    """Keep only Google's status and a bounded, single-line public diagnostic."""
    try:
        with error:
            body = json.loads(error.read(16384))
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        return "unreadable or truncated error body"
    detail = body.get("error") if isinstance(body, dict) else None
    if not isinstance(detail, dict):
        return "unrecognized error body"
    status = detail.get("status")
    message = detail.get("message")
    # Discard nested details and suppress messages containing credential markers.
    if not isinstance(status, str) or not re.fullmatch(r"[A-Z_]{1,48}", status):
        status = "UNKNOWN"
    if not isinstance(message, str):
        message = ""
    if token:
        message = message.replace(token, "[redacted]")
        status = status.replace(token, "[redacted]")
    message = " ".join(message.split())
    if not message.isprintable() or re.search(
        r"(?i)bearer|authorization|credential|token|password|secret|private.key|api.?key|"
        r"signature|cookie|https?://|ya29\.|gh[pousr]_|github_pat_|AIza|eyJ|[a-z0-9_+=-]{40,}",
        message,
    ):
        message = "[sensitive message withheld]"
    return f"{status} {message[:512]}".strip()


class CloudBuildApi:
    def __init__(
        self, project: str, region: str, token: Callable[[], str], opener: Opener | None = None
    ) -> None:
        self.project = project
        self.region = region
        self._token = token
        self._open_result = opener or (lambda request: urllib.request.urlopen(request, timeout=5))
        self._open = opener or (lambda request: urllib.request.urlopen(request, timeout=60))
        self.base = (
            f"https://cloudbuild.googleapis.com/v1/projects/{project}/locations/{region}/builds"
        )
        self._region_clients: dict[str, CloudBuildApi] = {region: self}

    def for_region(self, region: str) -> "CloudBuildApi":
        if region in self._region_clients:
            return self._region_clients[region]
        clone = CloudBuildApi(self.project, region, self._token, self._open)
        clone._open_result = self._open_result
        clone._region_clients = self._region_clients
        self._region_clients[region] = clone
        return clone

    def _call(self, method: str, url: str, body: Any = None) -> Any:
        token = self._token()
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
        )
        try:
            with self._open(request) as response:
                raw = response.read()
        except urllib.error.HTTPError as error:
            diagnostic = _http_diagnostic(error, token)
            print(f"Cloud Build {method} HTTP {error.code}: {diagnostic}", file=sys.stderr)
            raise
        if method == "GET" and not raw:
            raise ValueError("Empty Cloud Build response")
        return json.loads(raw) if raw else {}

    def create(self, build: Mapping[str, Any]) -> str:
        operation = self._call("POST", self.base, build)
        return operation["metadata"]["build"]["id"]

    def _build_page(
        self, filter_expr: str, page_size: int, page_token: str = "", *, fields: str = ""
    ) -> dict[str, Any]:
        params = {"filter": filter_expr, "pageSize": page_size}
        if fields:
            params["fields"] = fields
        if page_token:
            params["pageToken"] = page_token
        query = urllib.parse.urlencode(params)
        return self._call("GET", f"{self.base}?{query}")

    def list_builds(
        self, filter_expr: str, page_size: int = 50, *, max_pages: int = 20
    ) -> list[dict[str, Any]]:
        builds: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        seen_tokens: set[str] = set()
        page_token = ""
        for _ in range(max_pages):
            page = self._build_page(filter_expr, page_size, page_token)
            if not isinstance(page, Mapping):
                raise ValueError("Invalid Cloud Build list page response")
            rows = page.get("builds", [])
            if not isinstance(rows, list):
                raise ValueError("Invalid Cloud Build builds list")
            for row in rows:
                build_id = row.get("id") if isinstance(row, Mapping) else None
                if isinstance(build_id, str) and build_id:
                    if build_id in seen_ids:
                        continue
                    seen_ids.add(build_id)
                builds.append(row)
            next_token = str(page.get("nextPageToken") or "")
            if not next_token:
                return builds
            if next_token in seen_tokens:
                raise RuntimeError(
                    f"Cloud Build list_builds repeated nextPageToken for region {self.region}"
                )
            seen_tokens.add(next_token)
            page_token = next_token
        raise RuntimeError(
            f"Cloud Build list_builds truncated after {max_pages} pages for region {self.region}"
        )

    def get(self, build_id: str) -> dict[str, Any]:
        return self._call("GET", f"{self.base}/{build_id}")

    def cancel(self, build_id: str) -> None:
        self._call("POST", f"{self.base}/{build_id}:cancel", {})

    def ongoing(self) -> int | None:
        # One regional snapshot for admission. A partial count cannot prove spare capacity.
        active = " OR ".join(f'status="{status}"' for status in sorted(ACTIVE))
        page = self._build_page(active, page_size=200)
        builds = page.get("builds", [])
        if page.get("nextPageToken") or not isinstance(builds, list):
            return None
        return len(builds)

    def missing_permissions(self, permissions: Sequence[str]) -> list[str]:
        url = (
            f"https://cloudresourcemanager.googleapis.com/v1/projects/"
            f"{self.project}:testIamPermissions"
        )
        granted = set(
            self._call("POST", url, {"permissions": list(permissions)}).get("permissions", [])
        )
        return [name for name in permissions if name not in granted]

    def pool_config(self, pool: str) -> tuple[str, str | None] | None:
        """Read the current SKU and the start of its provable configuration epoch."""
        try:
            request = urllib.request.Request(
                f"https://cloudbuild.googleapis.com/v1/{pool}",
                headers={"Authorization": f"Bearer {self._token()}"},
            )
            with self._open_result(request) as response:
                info = json.loads(response.read(65536))
            machine = info["privatePoolV1Config"]["workerConfig"]["machineType"]
            # GET addresses the exact policy pool. The response canonicalizes the
            # project ID to its numeric project number, unlike build.options.pool.
            if not isinstance(machine, str) or not machine:
                return None
            return machine, info.get("updateTime")
        except Exception:
            print("Cloud Build pool configuration unavailable.", file=sys.stderr)
            return None

    def pool_machine(self, pool: str) -> str | None:
        config = self.pool_config(pool)
        return config[0] if config else None

    def read_object(self, bucket: str, name: str) -> bytes | None:
        url = (
            f"https://storage.googleapis.com/storage/v1/b/{bucket}/o/"
            f"{urllib.parse.quote(name, safe='')}?alt=media"
        )
        request = urllib.request.Request(url, headers={"Authorization": f"Bearer {self._token()}"})
        try:
            with self._open_result(request) as response:
                limit = 256 * 1024
                data = response.read(limit + 1)
                return data if len(data) <= limit else None
        except urllib.error.HTTPError:
            return None


def _run_id_from_tags(tags: Sequence[str]) -> str:
    for tag in tags:
        if not isinstance(tag, str) or not tag.startswith("run-"):
            continue
        rest = tag[4:]
        run_id, sep, _attempt = rest.partition("-a")
        return run_id if sep else rest
    return ""


def record_of(build: Mapping[str, Any]) -> BuildRecord:
    tags = build.get("tags", [])
    attempt = next((t[4:] for t in tags if t.startswith("att-")), "")
    origin = next((t[7:] for t in tags if t.startswith("origin-")), "")
    run_id = _run_id_from_tags(tags)
    return BuildRecord(
        build["id"], build.get("status", ""), build.get("createTime", ""), attempt, origin, run_id
    )


# Added to each step by the server. Everything else in a step is compared, so a
# field nobody has reviewed blocks reuse instead of slipping through.
SERVER_STEP_FIELDS = frozenset({"status", "timing", "pullTiming", "exitCode"})
# Ways to put files, credentials or outputs into a build without touching its steps.
FOREIGN_BUILD_INPUTS = ("dependencies", "gitConfig", "images", "artifacts")
FOREIGN_OPTIONS = ("secretEnv", "volumes", "automapSubstitutions")
SUBSTITUTION_REF = re.compile(r"\$(?:(\$)|\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))")


def normalize_steps(steps: Any) -> list[dict[str, Any]]:
    """Comparable step definitions (drops server-added status and timing fields)."""
    return [
        {
            name: value
            for name, value in step.items()
            if name not in SERVER_STEP_FIELDS and value not in (None, [], "", False)
        }
        for step in (steps or [])
    ]


def substitute(value: Any, values: Mapping[str, str]) -> Any:
    """Fill in ``$NAME``, ``${NAME}`` and ``$$`` once, as Cloud Build does.

    A name missing from ``values`` raises KeyError. Filled-in text is never
    expanded again.
    """
    if isinstance(value, str):
        return SUBSTITUTION_REF.sub(
            lambda m: "$" if m.group(1) else values[m.group(2) or m.group(3)], value
        )
    if isinstance(value, Mapping):
        return {key: substitute(item, values) for key, item in value.items()}
    if isinstance(value, list):
        return [substitute(item, values) for item in value]
    return value


def build_trust_problems(
    build: Mapping[str, Any],
    *,
    policy: Policy,
    config: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> list[str]:
    """Why an existing build must not be reused for ``payload``; empty means trusted.

    Labels are only an index: anyone allowed to create builds can label one.
    A build counts only if it ran as the worker identity, with the canonical
    steps from the trusted base config, for exactly the requested inputs.
    Google returns steps with the variables already filled in, so the trusted
    steps are filled in with the values we expect before they are compared.
    """
    problems = []
    account = str(build.get("serviceAccount", "")).rsplit("/", 1)[-1]
    if account != policy.worker_service_account:
        problems.append(f"service account {account or 'default'} is not the CI worker")
    if build.get("availableSecrets") or build.get("secrets"):
        problems.append("build requests secrets")
    if build.get("source"):
        problems.append("build carries uploaded source")
    problems += [f"build sets {name}" for name in FOREIGN_BUILD_INPUTS if build.get(name)]
    options = build.get("options") or {}
    problems += [
        f"build sets options.{name}" for name in ("env", *FOREIGN_OPTIONS) if options.get(name)
    ]
    if build.get("logsBucket") != f"gs://{policy.logs_bucket}/logs":
        problems.append("logs bucket differs")
    subs = build.get("substitutions") or {}
    expected = {
        "_SHA": payload["sha"],
        "_BASE_SHA": payload["base_sha"],
        "_PR": payload.get("pr", ""),
        "_RESULTS_BUCKET": policy.logs_bucket,
    }
    for name, value in expected.items():
        if subs.get(name, "") != value:
            problems.append(f"{name} does not match")
    if subs.get("_LANE_IMAGE") != policy.lane_image:
        problems.append("lane image differs")
    keys = facts_keys(config.get("substitutions") or {}) or [FACTS_KEY]
    undeclared = sorted(set(subs) - {*expected, "_LANE_IMAGE", *keys})
    if undeclared:
        problems.append(f"undeclared substitutions {', '.join(undeclared)}")
    try:
        # Only the keys the trusted config joins; the worker never sees any other.
        # Decoding is strict base64, so these values cannot carry shell text below.
        parts = {key: subs.get(key, "") for key in keys}
        facts = decode_facts("".join(parts.values()))
    except (ValueError, TypeError):
        return problems + ["lane facts unreadable"]
    values = {
        **expected,
        **parts,
        "_LANE_IMAGE": policy.lane_image,
        "BUILD_ID": str(build.get("id", "")),
    }
    try:
        trusted_steps = substitute(normalize_steps(config.get("steps")), values)
    except KeyError as error:
        return problems + [f"base branch steps use unknown variable {error.args[0]}"]
    if normalize_steps(build.get("steps")) != normalize_steps(trusted_steps):
        problems.append("steps differ from the base branch deploy/ci.cloudbuild.yaml")
    if set(facts) != set(payload):
        problems.append("lane fact names differ")
    if facts.get("event") != payload["event"]:
        problems.append(f"built for {facts.get('event')}, requested {payload['event']}")
    for name in (*KEY_FIELDS, "pr", "pr_head_sha"):
        if name != "event" and facts.get(name) != payload[name]:
            problems.append(f"lane fact {name} does not match")
    return problems


def trusted_records(
    builds: Iterable[Mapping[str, Any]],
    *,
    policy: Policy,
    config: Mapping[str, Any],
    payload: Mapping[str, Any],
    notes: list[str] | None = None,
) -> list[BuildRecord]:
    records = []
    for build in builds:
        problems = build_trust_problems(build, policy=policy, config=config, payload=payload)
        if problems:
            message = f"ignored build {build.get('id', '?')}: {'; '.join(problems)}"
            print(message, file=sys.stderr)
            if notes is not None:
                notes.append(message)
            continue
        records.append(record_of(build))
    return records


def gcloud_token(adc: bool) -> Callable[[], str]:
    command = (
        ["gcloud", "auth", "application-default", "print-access-token"]
        if adc
        else ["gcloud", "auth", "print-access-token"]
    )
    cache: dict[str, Any] = {}

    def token() -> str:
        if not cache or time.time() - cache["at"] > 1800:
            cache["value"] = subprocess.run(
                command, check=True, capture_output=True, text=True
            ).stdout.strip()
            cache["at"] = time.time()
        return cache["value"]

    return token


def build_body(
    policy: Policy,
    config: Mapping[str, Any],
    payload: Mapping[str, Any],
    tags: Sequence[str],
    timeout_minutes: int,
    *,
    use_global_pool: bool = False,
) -> dict[str, Any]:
    """One lane build. Always the dedicated worker identity, never the default SA."""
    options: dict[str, Any] = dict(config.get("options") or {})
    options["logging"] = "GCS_ONLY"
    if use_global_pool:
        options.pop("pool", None)
        options["machineType"] = policy.global_pool_machine_type
    elif policy.worker_pool:
        options["pool"] = {"name": policy.worker_pool}
        options.pop("machineType", None)
    else:
        options["machineType"] = policy.fallback_machine_type
    return {
        "steps": config["steps"],
        "timeout": f"{(timeout_minutes + policy.bootstrap_slack_minutes) * 60}s",
        "options": options,
        "substitutions": {
            "_SHA": payload["sha"],
            "_BASE_SHA": payload["base_sha"],
            "_PR": payload.get("pr", ""),
            **facts_substitutions(payload, config.get("substitutions") or {}),
            "_LANE_IMAGE": policy.lane_image,
            "_RESULTS_BUCKET": policy.logs_bucket,
        },
        "tags": list(tags),
        "serviceAccount": (
            f"projects/{policy.project}/serviceAccounts/{policy.worker_service_account}"
        ),
        "logsBucket": f"gs://{policy.logs_bucket}/logs",
    }


def console_url(policy: Policy, build_id: str, region: str = "") -> str:
    location = region or policy.region
    return (
        f"https://console.cloud.google.com/cloud-build/builds;region={location}/"
        f"{build_id}?project={policy.project}"
    )


# ---------------------------------------------------------------------------
# GitHub queue depth (auto mode)
# ---------------------------------------------------------------------------
def github_get(path: str, token: str) -> Any:
    request = urllib.request.Request(
        f"https://api.github.com/{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        return json.loads(response.read())


def _parse_time(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def queue_stats(
    jobs: Iterable[Mapping[str, Any]],
    prefix: str | Sequence[str],
    now: dt.datetime,
) -> QueueStats:
    prefixes = (prefix,) if isinstance(prefix, str) else tuple(prefix)
    queued = running = 0
    oldest = 0.0
    for job in jobs:
        if job["status"] not in ("queued", "in_progress"):
            continue
        if not any(label.startswith(item) for label in job["labels"] for item in prefixes):
            continue
        if job["status"] == "in_progress":
            running += 1
        else:
            queued += 1
            oldest = max(oldest, (now - _parse_time(job["created_at"])).total_seconds())
    return QueueStats(queued, oldest, running)


def read_queue(repository: str, token: str, policy: Policy) -> QueueStats:
    """Bound requests and preserve API order. Any failed read aborts the sample."""
    root = f"repos/{repository}/actions/runs"

    def fetch(path: str, key: str) -> list[Mapping[str, Any]]:
        records = github_get(root + path, token)[key]
        if not isinstance(records, list):
            raise ValueError(f"invalid GitHub {key} response")
        return records

    def active_runs(status: str) -> list[Mapping[str, Any]]:
        return fetch(f"?status={status}&per_page=50", "workflow_runs")

    def latest_jobs(run_id: int) -> list[Mapping[str, Any]]:
        return fetch(f"/{run_id}/jobs?filter=latest&per_page=100", "jobs")

    with ThreadPoolExecutor(max_workers=4) as pool:
        runs = pool.map(active_runs, ("queued", "in_progress"))
        # A run can transition between the two reads. Count it only once.
        ids = dict.fromkeys(run["id"] for page in runs for run in page)
        pages = pool.map(latest_jobs, list(ids)[: policy.max_runs_inspected])
        jobs = [job for page in pages for job in page]
    prefixes: tuple[str, ...] = (policy.runner_label_prefix,)
    if os.environ.get("CI_SPOT_RUNNERS_ENABLED", "").strip().lower() == "true":
        prefixes = (*prefixes, "ci-spot-")
    return queue_stats(jobs, prefixes, dt.datetime.now(dt.timezone.utc))


# ---------------------------------------------------------------------------
# Lane execution shared by the GitHub coordinator and the developer command
# ---------------------------------------------------------------------------
_UNSET: Any = object()


@dataclass
class LaneRun:
    lane: Lane
    payload: dict[str, Any]
    key: str
    timeout_minutes: int
    build_id: str = ""
    action: str = ""
    status: str = ""
    infra_attempts: int = 0
    notes: list[str] = field(default_factory=list)
    attempts: list[tuple[str, Mapping[str, Any]]] = field(default_factory=list)
    attempt_targets: list[tuple[str, str | None]] = field(default_factory=list)
    machine: str | None = None
    region: str = ""
    poll_region: str = ""
    regional_machine: Any = _UNSET
    owner_run_id: str = ""


def _current_run_owner(run: LaneRun) -> str:
    origin = str(run.payload.get("origin") or "")
    run_id = str(run.payload.get("run_id") or "")
    if origin == "github":
        return run_id
    if origin == "dev":
        return run_id or f"dev-{os.getpid()}"
    return run_id


def _is_not_older(candidate_time: str, reference_time: str) -> bool:
    if not reference_time:
        return True
    if not candidate_time:
        return False
    try:
        return _parse_time(candidate_time) >= _parse_time(reference_time)
    except ValueError:
        return candidate_time >= reference_time


def _global_api(
    api: CloudBuildApi, policy: Policy, *, require_enabled: bool = True
) -> CloudBuildApi | None:
    if (
        (require_enabled and not policy.global_pool_enabled)
        or not policy.global_pool_region
        or policy.global_pool_region == policy.region
    ):
        return None
    for_region = getattr(api, "for_region", None)
    if not callable(for_region):
        return None
    candidate = for_region(policy.global_pool_region)
    if candidate is None or candidate is api:
        return None
    return candidate


def _api_for_region(region: str, api: CloudBuildApi, policy: Policy) -> CloudBuildApi:
    if region and region != policy.region:
        global_client = _global_api(api, policy, require_enabled=False)
        if global_client is not None:
            return global_client
    return api


def _api_for_run(run: LaneRun, api: CloudBuildApi, policy: Policy) -> CloudBuildApi:
    return _api_for_region(run.poll_region or run.region, api, policy)


def _resolve_submit_target(
    run: LaneRun,
    api: CloudBuildApi,
    policy: Policy,
    *,
    regional_machine: Any = _UNSET,
    global_client: CloudBuildApi | None = None,
    global_slots: int | None = None,
) -> tuple[CloudBuildApi, str, str | None, bool]:
    """Recompute (api, region, machine, use_global) atomically from current policy and free slots."""
    use_global = False
    if (
        policy.global_pool_enabled
        and run.lane.job in policy.global_pool_lanes
        and policy.global_pool_max_ongoing_builds > 0
    ):
        client = global_client if global_client is not None else _global_api(api, policy, require_enabled=True)
        if client is not None:
            if global_slots is None:
                try:
                    ongoing = client.ongoing()
                except Exception:
                    ongoing = None
                slots = (
                    max(0, policy.global_pool_max_ongoing_builds - ongoing)
                    if type(ongoing) is int and ongoing >= 0
                    else 0
                )
            else:
                slots = global_slots
            if slots > 0:
                use_global = True
                return client, policy.global_pool_region, policy.global_pool_machine_type, True
    if regional_machine is _UNSET and not use_global:
        regional_machine = (
            api.pool_machine(policy.worker_pool)
            if policy.worker_pool
            else policy.fallback_machine_type
        )
    return api, policy.region, regional_machine, False


def prepare(
    lanes: Sequence[Lane],
    facts: Facts,
    workflow: Mapping[str, Any],
    policy: Policy,
    cfg: str,
    *,
    origin: str,
    run_id: str = "",
    run_attempt: str = "",
) -> list[LaneRun]:
    runs = []
    for lane in lanes:
        payload = facts.lane_payload(
            lane, workflow, origin=origin, run_id=run_id, run_attempt=run_attempt
        )
        timeout = int(workflow["jobs"][lane.job].get("timeout-minutes", 60))
        runs.append(LaneRun(lane, payload, idempotency_key(payload, cfg), timeout))
    return runs


def submit_attempt(
    run: LaneRun,
    api: CloudBuildApi,
    policy: Policy,
    config: Mapping[str, Any],
    *,
    target_region: str | None = None,
    target_machine: str | None = None,
    use_global: bool | None = None,
) -> None:
    region = target_region if target_region is not None else (run.region or policy.region)
    is_global = bool(region and region != policy.region) if use_global is None else use_global
    if is_global:
        machine: str | None = policy.global_pool_machine_type
        target_api = _api_for_region(region, api, policy)
    else:
        machine = target_machine if target_machine is not None else run.machine
        # Never stamp a default-pool-only SKU (like E2_HIGHCPU_8) onto a regional private pool build.
        if policy.worker_pool and machine in cloudbuild_spend.DEFAULT_POOL_RATES:
            machine = None if run.regional_machine is _UNSET else run.regional_machine
        target_api = api
    run.region = region
    run.poll_region = region
    run.machine = machine
    body = build_body(
        policy,
        config,
        run.payload,
        lane_tags(run.lane, run.payload, run.key),
        run.timeout_minutes,
        use_global_pool=is_global,
    )
    # Always distinguish a failed lookup from an unsupported, unpriced SKU.
    known_skus = (
        set(cloudbuild_spend.DEFAULT_POOL_RATES)
        if is_global or not policy.worker_pool
        else set(telemetry.RATES)
    )
    sku = machine if machine in known_skus else "unknown"
    body["tags"].append(f"machine-{sku if machine else 'unresolved'}")
    run.build_id = target_api.create(body)
    run.status = "QUEUED"
    run.owner_run_id = _current_run_owner(run)
    run.attempts.append(("submit", {"id": run.build_id, "status": run.status}))
    run.attempt_targets.append((region, machine))


def start_lanes(
    runs: Sequence[LaneRun], api: CloudBuildApi, policy: Policy, config: Mapping[str, Any]
) -> str | None:
    """Resolve once for both developer and GitHub submissions, including their retries."""
    machine = (
        api.pool_machine(policy.worker_pool) if policy.worker_pool else policy.fallback_machine_type
    )
    # Reuse one single global client instance across inventory, adoption, submission, and retries.
    global_client = _global_api(api, policy, require_enabled=False)
    global_slots = 0
    if (
        policy.global_pool_enabled
        and global_client is not None
        and policy.global_pool_lanes
        and policy.global_pool_max_ongoing_builds > 0
    ):
        try:
            global_ongoing = global_client.ongoing()
        except Exception:
            global_ongoing = None
        if type(global_ongoing) is int and global_ongoing >= 0:
            global_slots = max(0, policy.global_pool_max_ongoing_builds - global_ongoing)
    search_apis: list[tuple[str, CloudBuildApi]] = [(policy.region, api)]
    if global_client is not None:
        search_apis.append((policy.global_pool_region, global_client))
    for run in runs:
        run.regional_machine = machine
        target_api, target_region, target_machine, use_global = _resolve_submit_target(
            run,
            api,
            policy,
            regional_machine=machine,
            global_client=global_client,
            global_slots=global_slots,
        )
        run.region = target_region
        run.poll_region = target_region
        run.machine = target_machine
        start(
            run,
            target_api,
            policy,
            config,
            search_apis=search_apis,
            submit_region=target_region,
            submit_machine=target_machine,
            submit_use_global=use_global,
        )
        if run.action == "submit" and use_global:
            global_slots -= 1
    return machine


def _search_trusted_builds(
    run: LaneRun,
    lookup_pairs: Sequence[tuple[str, CloudBuildApi]],
    policy: Policy,
    config: Mapping[str, Any],
    *,
    primary_api: CloudBuildApi,
) -> tuple[list[BuildRecord], dict[str, tuple[str, Mapping[str, Any]]]]:
    candidates_by_id: dict[str, tuple[str, Mapping[str, Any]]] = {}
    existing: list[BuildRecord] = []
    seen_record_ids: set[str] = set()
    # Require complete, error-free inventories across every searched region before
    # deciding to submit a new build (never swallow a lookup failure and duplicate).
    for region_name, client in lookup_pairs:
        rows = client.list_builds(f'tags="{run.key}"')
        if not isinstance(rows, list):
            if (
                isinstance(CloudBuildApi, type) and isinstance(client, CloudBuildApi)
            ) or client is primary_api:
                raise ValueError(f"invalid Cloud Build list response for region {region_name}")
            continue
        records = trusted_records(
            rows,
            policy=policy,
            config=config,
            payload=run.payload,
            notes=run.notes,
        )
        rows_by_id = {b.get("id"): b for b in rows if isinstance(b, Mapping) and b.get("id")}
        for record in records:
            if record.id in seen_record_ids:
                continue
            seen_record_ids.add(record.id)
            existing.append(record)
            if record.id in rows_by_id:
                candidates_by_id[record.id] = (region_name, rows_by_id[record.id])
    return existing, candidates_by_id


def start(
    run: LaneRun,
    api: CloudBuildApi,
    policy: Policy,
    config: Mapping[str, Any],
    *,
    search_apis: Sequence[tuple[str, CloudBuildApi]] | None = None,
    submit_region: str | None = None,
    submit_machine: str | None = None,
    submit_use_global: bool | None = None,
) -> None:
    target_api = api
    if search_apis is None:
        lookup_pairs: list[tuple[str, CloudBuildApi]] = [(run.region or policy.region, target_api)]
    else:
        lookup_pairs = list(search_apis)
    existing, candidates_by_id = _search_trusted_builds(
        run, lookup_pairs, policy, config, primary_api=target_api
    )
    current_run_id = _current_run_owner(run)
    action = decide_adoption(
        existing,
        run_attempt=run.payload["run_attempt"],
        max_infra_retries=policy.max_infra_retries,
        current_run_id=current_run_id,
    )
    run.action = action.kind
    run.notes.append(action.reason)
    run.infra_attempts = infra_failures(existing)
    if action.kind == "submit":
        submit_attempt(
            run,
            target_api,
            policy,
            config,
            target_region=submit_region,
            target_machine=submit_machine,
            use_global=submit_use_global,
        )
    else:
        run.build_id = action.build_id
        source_region, selected = candidates_by_id[run.build_id]
        run.poll_region = source_region
        run.region = source_region
        run.machine = None
        run.status = selected.get("status", "")
        run.owner_run_id = record_of(selected).run_id
        run.attempts.append((action.kind, selected))
        run.attempt_targets.append((source_region, None))


def _find_replacement_build(
    run: LaneRun,
    api: CloudBuildApi,
    global_client: CloudBuildApi | None,
    policy: Policy,
    config: Mapping[str, Any],
    *,
    attach_owner_id: str = "",
    failed_create_time: str = "",
) -> tuple[str, str, Mapping[str, Any]] | None:
    """Re-query both regions for a succeeded, owner-active, or newer failed replacement."""
    lookup_pairs: list[tuple[str, CloudBuildApi]] = [(policy.region, api)]
    if global_client is not None:
        lookup_pairs.append((policy.global_pool_region, global_client))
    existing, candidates_by_id = _search_trusted_builds(
        run, lookup_pairs, policy, config, primary_api=api
    )
    prior_ids = {
        str(build.get("id"))
        for _, build in run.attempts
        if isinstance(build, Mapping) and build.get("id")
    }
    if run.build_id:
        prior_ids.add(run.build_id)
    ordered = sorted(
        (rec for rec in existing if rec.id not in prior_ids and rec.id in candidates_by_id),
        key=lambda rec: rec.create_time,
        reverse=True,
    )
    for rec in ordered:
        if rec.status == "SUCCESS":
            source_region, selected = candidates_by_id[rec.id]
            return "adopt", source_region, selected
    for rec in ordered:
        if rec.status in ACTIVE and (not attach_owner_id or rec.run_id == attach_owner_id):
            source_region, selected = candidates_by_id[rec.id]
            return "attach", source_region, selected
    for rec in ordered:
        if rec.status == "FAILURE" and _is_not_older(rec.create_time, failed_create_time):
            source_region, selected = candidates_by_id[rec.id]
            return "fail", source_region, selected
    return None


def _apply_replacement_build(
    run: LaneRun,
    replacement: tuple[str, str, Mapping[str, Any]],
    failed_status: str,
) -> None:
    action_kind, source_region, selected = replacement
    run.build_id = str(selected["id"])
    run.poll_region = source_region
    run.region = source_region
    run.machine = None
    run.status = str(selected.get("status", ""))
    run.action = action_kind
    run.owner_run_id = record_of(selected).run_id
    verb = {
        "adopt": "adopted",
        "attach": "attached to",
        "fail": "honored failed",
    }.get(action_kind, action_kind)
    run.notes.append(
        f"{verb} replacement build {run.build_id[:8]} after infrastructure {failed_status}"
    )
    run.attempts.append((action_kind, selected))
    run.attempt_targets.append((source_region, None))


def wait_all(
    runs: Sequence[LaneRun],
    api: CloudBuildApi,
    policy: Policy,
    config: Mapping[str, Any],
    deadline: float,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    global_client = _global_api(api, policy, require_enabled=False)
    awaiting_owner_retry: dict[int, tuple[str, str]] = {}
    while True:
        pending = [
            r
            for r in runs
            if r.status in ACTIVE or not r.status or id(r) in awaiting_owner_retry
        ]
        if not pending:
            return
        if time.time() > deadline:
            for run in pending:
                awaiting_owner_retry.pop(id(run), None)
                run.status = "TIMEOUT"
                run.notes.append("coordinator deadline reached")
            return
        sleep(policy.poll_seconds)
        for run in pending:
            current_run_id = _current_run_owner(run)
            if id(run) in awaiting_owner_retry:
                failed_status, failed_create_time = awaiting_owner_retry[id(run)]
                replacement = _find_replacement_build(
                    run,
                    api,
                    global_client,
                    policy,
                    config,
                    attach_owner_id=run.owner_run_id,
                    failed_create_time=failed_create_time,
                )
                if replacement is not None:
                    awaiting_owner_retry.pop(id(run), None)
                    _apply_replacement_build(run, replacement, failed_status)
                continue
            poll_api = _api_for_run(run, api, policy)
            build = poll_api.get(run.build_id)
            run.status = build.get("status", "")
            run.attempts[-1] = (run.attempts[-1][0], build)
            if run.status in INFRA_FAILURE and run.infra_attempts < policy.max_infra_retries:
                failed_status = run.status
                failed_create_time = str(build.get("createTime") or "")
                is_owner = (
                    not current_run_id
                    or not run.owner_run_id
                    or run.owner_run_id == current_run_id
                )
                attach_owner_id = current_run_id if is_owner else run.owner_run_id
                replacement = _find_replacement_build(
                    run,
                    api,
                    global_client,
                    policy,
                    config,
                    attach_owner_id=attach_owner_id,
                    failed_create_time=failed_create_time,
                )
                run.infra_attempts += 1
                if replacement is not None:
                    _apply_replacement_build(run, replacement, failed_status)
                    continue
                if not is_owner:
                    run.notes.append(
                        f"waiting for owner {run.owner_run_id} replacement after "
                        f"infrastructure {failed_status}"
                    )
                    awaiting_owner_retry[id(run)] = (failed_status, failed_create_time)
                    continue
                run.notes.append(f"retrying after infrastructure {failed_status}")
                retry_api, retry_region, retry_machine, use_global = _resolve_submit_target(
                    run,
                    api,
                    policy,
                    regional_machine=run.regional_machine,
                    global_client=global_client,
                    global_slots=None,
                )
                submit_attempt(
                    run,
                    retry_api,
                    policy,
                    config,
                    target_region=retry_region,
                    target_machine=retry_machine,
                    use_global=use_global,
                )


def summary_rows(runs: Sequence[LaneRun], policy: Policy) -> list[str]:
    rows = ["| Lane | Result | Action | Build |", "| --- | --- | --- | --- |"]
    for run in runs:
        link = (
            f"[{run.build_id[:8]}]({console_url(policy, run.build_id, run.poll_region or run.region)})"
            if run.build_id
            else "-"
        )
        rows.append(
            f"| {run.lane.id} | {conclusion_for(run.status)} ({run.status}) | "
            f"{run.action}: {'; '.join(run.notes)} | {link} |"
        )
    return rows


def _append(path_env: str, text: str) -> None:
    path = os.environ.get(path_env)
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(text)


def _set_output(name: str, value: str) -> None:
    if "\n" in value:
        _append("GITHUB_OUTPUT", f"{name}<<HUSSH_EOF\n{value}\nHUSSH_EOF\n")
    else:
        _append("GITHUB_OUTPUT", f"{name}={value}\n")


def tested_workflow() -> dict[str, Any]:
    """ci.yml of the tested SHA (job definitions are data; parity with GitHub).

    The coordinator itself, the policy and deploy/ci.cloudbuild.yaml come from
    the trusted base checkout; CI_COMPUTE_TESTED_WORKFLOW points at the tested
    SHA's ci.yml extracted next to it.
    """
    return gha.load_yaml(Path(os.environ.get("CI_COMPUTE_TESTED_WORKFLOW") or WORKFLOW_PATH))


def yaml_at(ref: str, path: str) -> tuple[bytes, dict[str, Any]]:
    """A YAML file as committed at ``ref`` (never the working tree)."""
    try:
        raw = subprocess.run(
            ["git", "show", f"{ref}:{path}"], cwd=ROOT, check=True, capture_output=True
        ).stdout
    except subprocess.CalledProcessError as error:
        raise SystemExit(
            f"{ref[:12]} has no {path}; backup compute must be on the base "
            "branch before it can run."
        ) from error
    with tempfile.TemporaryDirectory() as temp:
        copy = Path(temp, Path(path).name)
        copy.write_bytes(raw)
        return raw, gha.load_yaml(copy)


def base_cloudbuild_config(base_sha: str) -> tuple[bytes, dict[str, Any]]:
    """deploy/ci.cloudbuild.yaml as committed on the base, never the tested head."""
    return yaml_at(base_sha, "deploy/ci.cloudbuild.yaml")


def needs_outputs(
    raw_needs: Mapping[str, Any],
    workflow: Mapping[str, Any],
    event_name: str,
    event: Mapping[str, Any],
) -> dict[str, dict[str, str]]:
    """Needs outputs as lanes see them, from ``toJSON(needs)`` of the calling job.

    Inside Preflight Gate its own outputs do not exist yet, so they are derived
    by evaluating that job's ``outputs:`` expressions from ci.yml itself.
    """
    out = {name: dict(value.get("outputs") or {}) for name, value in raw_needs.items()}
    if "preflight-gate" not in out:
        ctx = {"needs": raw_needs, "github": {"event_name": event_name, "event": event}}
        out["preflight-gate"] = {
            name: gha.render(expression, ctx)
            for name, expression in workflow["jobs"]["preflight-gate"]["outputs"].items()
            if name not in {"compute", "mirrored_lanes"}
        }
    return out


def facts_from_github(env: Mapping[str, str], workflow: Mapping[str, Any]) -> Facts:
    """Event facts from the GitHub event payload of the running workflow."""
    event_name = env["GITHUB_EVENT_NAME"]
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    pull = event.get("pull_request") or {}
    group = event.get("merge_group") or {}
    base_ref = env.get("GITHUB_BASE_REF") or str(group.get("base_ref", ""))
    needs = needs_outputs(
        json.loads(env.get("CI_COMPUTE_NEEDS_JSON") or "{}"), workflow, event_name, event
    )
    return Facts(
        event=event_name,
        sha=env["GITHUB_SHA"],
        base_sha=str(group.get("base_sha") or (pull.get("base") or {}).get("sha", "")),
        base_ref=base_ref.removeprefix("refs/heads/"),
        pr=str(pull.get("number", "")) if pull else "",
        pr_head_sha=str((pull.get("head") or {}).get("sha", "")),
        repository=env["GITHUB_REPOSITORY"],
        needs=needs,
    )


def is_fork(env: Mapping[str, str]) -> bool:
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    head_repo = ((event.get("pull_request") or {}).get("head") or {}).get("repo") or {}
    return (
        bool(event.get("pull_request")) and head_repo.get("full_name") != env["GITHUB_REPOSITORY"]
    )


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
def spend_fallback(spend: Mapping[str, Any], policy: Policy) -> str | None:
    cost = spend["estimated_usd"]
    if cost is None:
        return "daily_spend_unavailable"
    if cost >= policy.daily_spend_cap_usd:
        return "daily_spend_cap_exceeded"
    return None


def cmd_plan(_: argparse.Namespace) -> int:
    """GitHub step: decide github | cloudbuild | shadow. Never fails the job."""
    env = os.environ
    queue = None
    policy = None
    try:
        policy = load_policy()
        workflow = tested_workflow()
        facts = facts_from_github(env, workflow)
        lanes = select_lanes(workflow, policy, facts.needs, facts.event)
        mode = env.get("CI_COMPUTE_BACKEND", "github").strip().lower()
        auth_ok = env.get("CI_COMPUTE_AUTH_OUTCOME") == "success"
        ongoing = None
        fork = is_fork(env)
        exact_source = bool(env.get("CI_COMPUTE_EXACT_SOURCE"))
        if (
            auth_ok
            and mode in ("cloudbuild", "auto", "shadow")
            and facts.event in OFFLOAD_EVENTS
            and lanes
            and not fork
            and not exact_source
        ):
            api = CloudBuildApi(policy.project, policy.region, gcloud_token(False))
            ongoing = api.ongoing()
        if ongoing is not None:
            # Facts that cannot be sent keep the run on GitHub instead of failing it.
            declared = gha.load_yaml(CLOUDBUILD_CONFIG).get("substitutions") or {}
            for run in prepare(lanes, facts, workflow, policy, "", origin="github"):
                facts_substitutions(run.payload, declared)
        if (
            mode == "auto"
            and ongoing is not None
            and ongoing + len(lanes) <= policy.max_ongoing_builds
            and not (
                facts.event == "merge_group" and len(lanes) >= policy.merge_group_lanes_threshold
            )
        ):
            queue = read_queue(env["GITHUB_REPOSITORY"], env.get("GH_TOKEN", ""), policy)
        decision = decide_backend(
            mode,
            event=facts.event,
            fork=fork,
            exact_source=exact_source,
            lanes_needed=len(lanes),
            auth_ok=auth_ok,
            ongoing_builds=ongoing,
            queue=queue,
            policy=policy,
            xcode_active=facts.needs["preflight-gate"]["ios"] == "true"
            if queue is not None
            else False,
        )
        if decision.backend != "github":
            # Admission happens before GitHub skips Linux jobs. A later fallback
            # cannot reinstate skipped jobs and must never turn them green.
            spend = cloudbuild_spend.snapshot(api, policy)
            reason = spend_fallback(spend, policy)
            if reason:
                decision = Decision("github", reason)
                if path := env.get("CI_COMPUTE_TELEMETRY_FILE"):
                    report = {
                        "mode": "github",
                        "fallback_reason": reason,
                        "rolling_24h": spend,
                        "daily_spend_cap_usd": policy.daily_spend_cap_usd,
                    }
                    try:
                        Path(path).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                        _set_output("admission_report", "true")
                    except OSError:
                        print("Admission telemetry unavailable", file=sys.stderr)
            _append(
                "GITHUB_STEP_SUMMARY",
                f"24h CI estimate USD {spend['estimated_usd']} / {policy.daily_spend_cap_usd} "
                f"({spend.get('uncertainty') or 'priced'}). "
                f"fallback_reason: {reason or 'none'}\n\n",
            )
    except Exception as error:  # noqa: BLE001 - every planner doubt keeps GitHub compute
        decision = Decision("github", f"planner error: {type(error).__name__}: {error}")
    _set_output("compute", decision.backend)
    if decision.backend == "cloudbuild" and policy is not None:
        _set_output("mirrored_lanes", "," + ",".join(policy.lanes) + ",")
    _append(
        "GITHUB_STEP_SUMMARY",
        f"### Linux lane compute\n\n**{decision.backend}**: {decision.reason}\n",
    )
    if queue is not None:
        print(
            f"in_progress={queue.in_progress_jobs} queued={queue.queued_jobs} "
            f"planned={len(lanes)} oldest={int(queue.oldest_queued_seconds)}s "
            f"-> compute={decision.backend}"
        )
    else:
        print(f"compute={decision.backend} ({decision.reason})")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    """GitHub coordinator: run the selected lanes on Cloud Build, report per job."""
    env = os.environ
    mode = args.mode
    policy = load_policy()
    workflow = tested_workflow()
    config_bytes = CLOUDBUILD_CONFIG.read_bytes()  # base checkout (see ci.yml)
    config = gha.load_yaml(CLOUDBUILD_CONFIG)
    cfg = config_digest(config_bytes, policy)
    facts = facts_from_github(env, workflow)
    lanes = select_lanes(workflow, policy, facts.needs, facts.event)
    api = CloudBuildApi(policy.project, policy.region, gcloud_token(False))
    runs = prepare(
        lanes,
        facts,
        workflow,
        policy,
        cfg,
        origin="github",
        run_id=env.get("GITHUB_RUN_ID", ""),
        run_attempt=env.get("GITHUB_RUN_ATTEMPT", "1"),
    )
    if runs and facts.event == "pull_request" and facts.pr:
        import cloudbuild_reaper

        cloudbuild_reaper.reap(api, policy, config, facts, env)
    machine = start_lanes(runs, api, policy, config)
    longest = max((r.timeout_minutes for r in runs), default=0)
    wait_all(
        runs,
        api,
        policy,
        config,
        deadline=time.time() + (longest + policy.bootstrap_slack_minutes) * 60,
    )
    results = {run.lane.id: conclusion_for(run.status) for run in runs}
    jobs = aggregate(results)
    if mode == "cloudbuild":
        for job, result in jobs.items():
            _set_output(job, result)
    else:
        _set_output("shadow_results", json.dumps(jobs, sort_keys=True))
    _append(
        "GITHUB_STEP_SUMMARY",
        "\n".join([f"### Cloud Build lanes ({mode})", "", *summary_rows(runs, policy), ""]) + "\n",
    )
    print(json.dumps({"mode": mode, "jobs": jobs}, sort_keys=True))
    data = None
    try:
        data = telemetry.report(runs, policy, machine, api.read_object)
        _append("GITHUB_STEP_SUMMARY", telemetry.summary(data))
    except Exception as error:
        print(f"Cloud Build telemetry incomplete ({type(error).__name__}).", file=sys.stderr)
    if path := env.get("CI_COMPUTE_TELEMETRY_FILE"):
        output = {
            "mode": mode,
            "event": facts.event,
            "sha": facts.sha,
            "base_sha": facts.base_sha,
            "auth_health": facts.needs.get("preflight-gate", {}).get("auth_health") == "true",
            "jobs": jobs,
            "lanes": results,
            "telemetry": data,
        }
        try:
            Path(path).write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
        except OSError as error:
            print(f"Cloud Build telemetry write failed ({type(error).__name__}).", file=sys.stderr)
    failed = [job for job, result in jobs.items() if result != "success"]
    return 1 if (mode == "cloudbuild" and failed) else 0


def _build_exclusively_owned_for_cancel(
    build: Mapping[str, Any],
    *,
    expected_tag: str,
    expected_attempt: str = "",
) -> bool:
    """Verify exact single-run GitHub ownership before cancelling an active build."""
    status = build.get("status")
    if status is not None and status not in ACTIVE:
        return False
    tags = build.get("tags")
    if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
        return False
    if "hussh-ci" not in tags or expected_tag not in tags:
        return False
    origin_tags = [t for t in tags if t.startswith("origin-")]
    if origin_tags != ["origin-github"]:
        return False
    run_tags = [t for t in tags if t.startswith("run-")]
    if run_tags != [expected_tag]:
        return False
    if expected_attempt:
        expected_att_tag = f"att-{expected_attempt}"
        att_tags = [t for t in tags if t.startswith("att-")]
        if att_tags != [expected_att_tag]:
            return False
    sha_tags = [t.removeprefix("sha-") for t in tags if t.startswith("sha-")]
    if len(sha_tags) != 1 or not re.fullmatch(r"[0-9a-fA-F]{40}", sha_tags[0]):
        return False
    build_sha = sha_tags[0].lower()
    pr_tags = [t.removeprefix("pr-") for t in tags if t.startswith("pr-")]
    if len(pr_tags) > 1 or any(not pr.isdigit() or int(pr) <= 0 for pr in pr_tags):
        return False
    build_pr = pr_tags[0] if pr_tags else ""
    subs = build.get("substitutions")
    if isinstance(subs, Mapping):
        if "_SHA" in subs:
            sub_sha = subs.get("_SHA")
            if not isinstance(sub_sha, str) or sub_sha.lower() != build_sha:
                return False
        sub_pr = subs.get("_PR")
        if sub_pr not in (None, ""):
            if str(sub_pr) != build_pr:
                return False
    return True


def cmd_cancel(_: argparse.Namespace) -> int:
    """Cancellation parity: cancel only active builds owned by this cancelled run."""
    env = os.environ
    policy = load_policy()
    run_id = (env.get("GITHUB_RUN_ID") or "").strip()
    attempt = (env.get("GITHUB_RUN_ATTEMPT") or "1").strip()
    if not run_id or not re.fullmatch(r"[0-9A-Za-z_-]+", run_id) or not re.fullmatch(r"[0-9]+", attempt):
        print("Skipping Cloud Build cancel: invalid GitHub run identity.", file=sys.stderr)
        return 0
    tag = f"run-{run_id}-a{attempt}"
    att_tag = f"att-{attempt}"
    api = CloudBuildApi(policy.project, policy.region, gcloud_token(False))
    apis = [api]
    global_client = _global_api(api, policy, require_enabled=False)
    if global_client is not None:
        apis.append(global_client)
    active_filter = " OR ".join(f'status="{status}"' for status in sorted(ACTIVE))
    query = f'tags="{tag}" AND tags="{att_tag}" AND tags="origin-github" AND ({active_filter})'
    candidates: list[tuple[CloudBuildApi, dict[str, Any]]] = []
    for client in apis:
        for build in client.list_builds(query):
            candidates.append((client, build))
    for client, build in candidates:
        if not _build_exclusively_owned_for_cancel(
            build,
            expected_tag=tag,
            expected_attempt=attempt,
        ):
            print(f"Preserved build {build.get('id', '?')} (unverified ownership)")
            continue
        client.cancel(build["id"])
        print(f"Cancelled {build['id']}")
    return 0


def _git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, capture_output=True, text=True
    ).stdout.strip()


def developer_facts(args: argparse.Namespace, policy: Policy) -> Facts:
    remote = f"https://github.com/{policy.repository}.git"
    needs = {name: dict(values) for name, values in policy.developer_needs.items()}
    if args.pr:
        merge_ref = f"refs/pull/{args.pr}/merge"
        _git("fetch", "--quiet", remote, f"+{merge_ref}:refs/remotes/hussh-ci/pr-{args.pr}")
        sha = args.sha or _git("rev-parse", f"refs/remotes/hussh-ci/pr-{args.pr}")
        parents = _git("show", "-s", "--format=%P", sha).split()
        if len(parents) != 2:
            raise SystemExit(f"{sha} is not a pull request merge commit")
        return Facts(
            "pull_request",
            sha,
            parents[0],
            args.base_ref,
            str(args.pr),
            parents[1],
            policy.repository,
            needs,
        )
    if not args.sha:
        raise SystemExit("Pass --pr <number> or --sha <commit>.")
    sha = _git("rev-parse", f"{args.sha}^{{commit}}")
    base = args.base_sha or _git("rev-parse", f"{sha}^1")
    return Facts(args.event, sha, base, args.base_ref, "", "", policy.repository, needs)


def cmd_submit(args: argparse.Namespace) -> int:
    """Developer command: pre-run lanes with your own Google identity (ADC)."""
    policy = load_policy()
    project = args.project or policy.project
    api = CloudBuildApi(project, policy.region, gcloud_token(adc=True))
    try:
        missing = api.missing_permissions(["cloudbuild.builds.create"])
    except (urllib.error.URLError, subprocess.CalledProcessError) as error:
        print(
            f"Could not check your Google access ({error}). Run "
            "`gcloud auth application-default login` and retry.",
            file=sys.stderr,
        )
        return 2
    if missing:
        print(
            f"Your Google identity cannot submit builds on {project}.\n"
            f"Ask to be added to the {policy.developer_group} group (the only grant "
            "developers need), or use the Cloud Console with your own sign-in.",
            file=sys.stderr,
        )
        return 2
    facts = developer_facts(args, policy)
    workflow = yaml_at(facts.sha, ".github/workflows/ci.yml")[1]
    config_bytes, config = base_cloudbuild_config(facts.base_sha)
    cfg = config_digest(config_bytes, policy)
    if args.lane == "all":
        lanes = []
        for job in policy.lanes:
            matrix = (workflow["jobs"][job].get("strategy") or {}).get("matrix")
            lanes += [Lane(job, s) for s in policy.developer_unit_shards] if matrix else [Lane(job)]
    else:
        job, _, shard = args.lane.partition("@")
        if job not in policy.lanes:
            raise SystemExit(f"Unknown lane {job}. Lanes: {', '.join(policy.lanes)}")
        lanes = [Lane(job, shard)]
    reason = spend_fallback(cloudbuild_spend.snapshot(api, policy), policy)
    if reason:
        print(f"{reason}. Use GitHub compute.", file=sys.stderr)
        return 2
    runs = prepare(lanes, facts, workflow, policy, cfg, origin="dev")
    start_lanes(runs, api, policy, config)
    for run in runs:
        print(
            f"{run.lane.id}: {run.action} {run.build_id} "
            f"{console_url(policy, run.build_id, run.region)}"
        )
    if args.wait:
        longest = max(r.timeout_minutes for r in runs)
        wait_all(
            runs,
            api,
            policy,
            config,
            deadline=time.time() + (longest + policy.bootstrap_slack_minutes) * 60,
        )
        print("\n".join(summary_rows(runs, policy)))
        return 0 if all(r.status == "SUCCESS" for r in runs) else 1
    print(f"Submitted {sha_short(facts.sha)}; the official run adopts these when they succeed.")
    return 0


def sha_short(sha: str) -> str:
    return sha[:12]


def cmd_identity(_: argparse.Namespace) -> int:
    """Print the workload identity inputs for google-github-actions/auth."""
    policy = load_policy()
    print(f"provider={policy.workload_identity_provider}")
    print(f"service_account={policy.submitter_service_account}")
    print(f"project={policy.project}")
    return 0


def cmd_lanes(args: argparse.Namespace) -> int:
    policy = load_policy()
    workflow = gha.load_yaml(WORKFLOW_PATH)
    needs = json.loads(args.needs)
    for lane in select_lanes(workflow, policy, needs, args.event):
        print(lane.id)
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("plan").set_defaults(func=cmd_plan)
    run = sub.add_parser("run")
    run.add_argument("--mode", choices=("cloudbuild", "shadow"), required=True)
    run.set_defaults(func=cmd_run)
    sub.add_parser("cancel").set_defaults(func=cmd_cancel)
    sub.add_parser("identity").set_defaults(func=cmd_identity)
    submit = sub.add_parser("submit", help="Developer: run lanes with your own access")
    submit.add_argument("--pr", type=int)
    submit.add_argument("--sha", default="")
    submit.add_argument("--base-sha", default="")
    submit.add_argument("--base-ref", default="dev")
    submit.add_argument("--event", choices=OFFLOAD_EVENTS, default="pull_request")
    submit.add_argument("--lane", default="all")
    submit.add_argument("--project", default="")
    submit.add_argument("--wait", action="store_true")
    submit.set_defaults(func=cmd_submit)
    lanes = sub.add_parser("lanes", help="Print the lanes ci.yml selects for given outputs")
    lanes.add_argument("--event", default="pull_request")
    lanes.add_argument("--needs", required=True, help="JSON: {job: {output: value}}")
    lanes.set_defaults(func=cmd_lanes)
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
