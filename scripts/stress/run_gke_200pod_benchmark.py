#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Measure GKE Sandbox scheduling and readiness, excluding application startup.

Run with --help for inputs. Supply regional Autopilot request prices. Default is an offline cost plan.
--execute requires gcloud, kubectl and the GKE auth plugin. Redirect stdout to
save the JSON receipt. The project budget cutoff and teardown remain required.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from dataclasses import asdict
from datetime import datetime
from ipaddress import IPv4Address
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.stress.safety_fence import (  # noqa: E402
    DeadlineGuard,
    SafetyFenceViolation,
    validate_safety_fence,
    validate_target_url,
)
from scripts.stress.scorecard import LatencySummary  # noqa: E402

SHAPES = {"lean": (1, 2), "standard": (2, 6)}
LABELS = {"env": "stress", "disposable": "true", "auto-teardown": "true"}


def job(shape: str, count: int, duration: int) -> dict:
    cpu, gib = SHAPES[shape]
    resources = {"cpu": str(cpu), "memory": f"{gib}Gi"}
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"name": shape},
        "spec": {
            "parallelism": count,
            "completions": count,
            "activeDeadlineSeconds": duration,
            "backoffLimit": 0,
            "template": {
                "metadata": {"labels": {"shape": shape}},
                "spec": {
                    "runtimeClassName": "gvisor",
                    "automountServiceAccountToken": False,
                    "restartPolicy": "Never",
                    "terminationGracePeriodSeconds": 1,
                    "containers": [
                        {
                            "name": "wake",
                            "image": "registry.k8s.io/pause:3.10",
                            "resources": {"requests": resources, "limits": resources},
                        }
                    ],
                },
            },
        },
    }


def ready_at(item: dict) -> datetime | None:
    for condition in item.get("status", {}).get("conditions", []):
        if condition["type"] == "Ready" and condition["status"] == "True":
            return datetime.fromisoformat(condition["lastTransitionTime"])
    return None


def measure(kube, counts: dict[str, int], guard: DeadlineGuard) -> dict:
    def items(kind):
        return json.loads(kube("get", kind, "-o", "json"))["items"]

    baseline = {n["metadata"]["uid"] for n in items("nodes")}
    jobs = [
        job(shape, count, int(guard.remaining_seconds))
        for shape, count in counts.items()
    ]
    kube(
        "create", "-f", "-", payload={"apiVersion": "v1", "kind": "List", "items": jobs}
    )
    while True:
        pods = items("pods")
        if len(pods) > 200 or any(
            p.get("status", {}).get("phase") == "Failed" for p in pods
        ):
            raise RuntimeError("Benchmark pod failed or was replaced")
        if len(pods) == 200 and all(ready_at(p) for p in pods):
            break
        time.sleep(min(3, guard.remaining_seconds))

    samples = {shape: [] for shape in counts}
    nodes = set()
    first = min(
        datetime.fromisoformat(p["metadata"]["creationTimestamp"]) for p in pods
    )
    for pod in pods:
        shape = pod["metadata"]["labels"]["shape"]
        if pod["spec"]["runtimeClassName"] != "gvisor":
            raise SafetyFenceViolation("Unexpected runtime class")
        nodes.add(pod["spec"]["nodeName"])
        created = datetime.fromisoformat(pod["metadata"]["creationTimestamp"])
        samples[shape].append((ready_at(pod) - created).total_seconds() * 1000)
    if {k: len(v) for k, v in samples.items()} != counts:
        raise RuntimeError("Pod count mismatch")

    scaled = []
    for node in items("nodes"):
        meta = node["metadata"]
        if meta["name"] not in nodes:
            continue
        nodes.remove(meta["name"])
        if meta["uid"] not in baseline:
            ready = ready_at(node)
            if ready is None:
                raise RuntimeError("New benchmark node is no longer Ready")
            scaled.append((ready - first).total_seconds() * 1000)
    if nodes or any(ms < 0 for group in [*samples.values(), scaled] for ms in group):
        raise RuntimeError("Incomplete node observations or inconsistent timestamps")
    return {
        "pod_create_to_ready_ms": {
            k: asdict(LatencySummary.from_samples(v)) for k, v in samples.items()
        },
        "first_pod_create_to_new_node_ready_ms": asdict(
            LatencySummary.from_samples(scaled)
        ),
    }


def benchmark(args) -> dict:
    if not re.fullmatch(r"hussh-stress-[a-z0-9-]{1,26}[a-z0-9]", args.cluster):
        raise SafetyFenceViolation("Expected a hussh-stress-* cluster")
    if not re.fullmatch(r"[a-z]+-[a-z]+[0-9]+", args.region):
        raise SafetyFenceViolation("Invalid cluster region")
    policy = validate_safety_fence(
        project=args.project,
        target_url=f"https://{args.cluster}.{args.project}.internal",
        max_duration_seconds=args.max_duration_seconds,
        budget_cap_usd=args.budget_cap_usd,
    )
    if not all(
        math.isfinite(x) and x > 0
        for x in (args.cpu_hour_usd, args.gib_hour_usd, policy.budget_cap_usd)
    ):
        raise SafetyFenceViolation("Invalid prices or budget")
    counts = {"lean": 200} if args.lean_only else {"lean": 100, "standard": 100}
    rates = {
        s: cpu * args.cpu_hour_usd + gib * args.gib_hour_usd
        for s, (cpu, gib) in SHAPES.items()
    }
    estimate = (
        sum(rates[s] * n for s, n in counts.items())
        * (policy.max_duration_seconds + 120)
        / 3600
    )
    guard = DeadlineGuard(
        max_duration_seconds=policy.max_duration_seconds,
        budget_cap_usd=policy.budget_cap_usd,
    )
    guard.check(estimated_spent_usd=estimate)
    report = {
        "plan_only": not args.execute,
        "requested_pods": counts,
        "requested_compute_usd": round(estimate, 2),
        "monthly_200_pods_730h_usd": {
            s: round(r * 200 * 730, 2) for s, r in rates.items()
        },
        "monthly_200_pods_lean_savings_usd": round(
            (rates["standard"] - rates["lean"]) * 200 * 730, 2
        ),
    }
    if not args.execute:
        return report

    with TemporaryDirectory() as temp:
        config = str(Path(temp) / "config")
        env = {**os.environ, "KUBECONFIG": config}
        namespace = f"wake-{uuid.uuid4().hex}"
        context = f"gke_{policy.project}_{args.region}_{args.cluster}"

        def run(*cmd, payload=None, cleanup=False):
            if not cleanup:
                guard.check()
            return subprocess.run(
                cmd,
                input=json.dumps(payload) if payload else None,
                env=env,
                timeout=120 if cleanup else min(90, guard.remaining_seconds),
                check=True,
                text=True,
                stdout=subprocess.PIPE,
            ).stdout.strip()

        def kube(*cmd, **kwargs):
            return run(
                "kubectl",
                "--kubeconfig",
                config,
                "--context",
                context,
                "--namespace",
                namespace,
                *cmd,
                **kwargs,
            )

        target = (args.cluster, "--project", policy.project, "--region", args.region)
        cluster = json.loads(
            run("gcloud", "container", "clusters", "describe", *target, "--format=json")
        )
        if (
            cluster.get("name") != args.cluster
            or cluster.get("location") != args.region
            or cluster.get("autopilot", {}).get("enabled") is not True
            or not LABELS.items() <= cluster.get("resourceLabels", {}).items()
        ):
            raise SafetyFenceViolation(
                "Expected the labeled disposable Autopilot cluster"
            )
        ip = IPv4Address(cluster["endpoint"])
        if ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip.is_link_local:
            raise SafetyFenceViolation("Invalid cluster endpoint")
        endpoint, _ = validate_target_url(f"https://{ip}", allow_stress_ip=str(ip))
        run("gcloud", "container", "clusters", "get-credentials", *target)
        if (
            kube(
                "config",
                "view",
                "--minify",
                "-o",
                "jsonpath={.clusters[0].cluster.server}",
            )
            != endpoint
        ):
            raise SafetyFenceViolation("Unexpected Kubernetes API endpoint")
        try:
            kube("create", "namespace", namespace)
            report.update(measure(kube, counts, guard))
        finally:
            kube(
                "delete",
                "namespace",
                namespace,
                "--ignore-not-found",
                "--timeout=110s",
                cleanup=True,
            )
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--region", default="us-central1")
    parser.add_argument("--cluster", default="hussh-stress-sandbox")
    parser.add_argument("--cpu-hour-usd", type=float, required=True)
    parser.add_argument("--gib-hour-usd", type=float, required=True)
    parser.add_argument("--budget-cap-usd", type=float, default=500)
    parser.add_argument("--max-duration-seconds", type=int, default=1800)
    parser.add_argument("--lean-only", action="store_true")
    parser.add_argument("--execute", action="store_true")

    def stop(*_):
        raise SystemExit(143)

    signal.signal(signal.SIGTERM, stop)
    print(json.dumps(benchmark(parser.parse_args()), indent=2))


if __name__ == "__main__":
    main()
