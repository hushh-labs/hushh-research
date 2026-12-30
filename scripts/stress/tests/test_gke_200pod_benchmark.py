# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Only a verified disposable cluster may receive the bounded Sandbox jobs."""

import json
from types import SimpleNamespace

import pytest

from scripts.stress import run_gke_200pod_benchmark as wake


def test_sandbox_wake_fence_latency_and_cleanup(monkeypatch):
    args = SimpleNamespace(
        project="hussh-stress-test",
        cluster="hussh-stress-sandbox",
        region="us-central1",
        max_duration_seconds=600,
        budget_cap_usd=50,
        cpu_hour_usd=0.04,
        gib_hour_usd=0.005,
        execute=True,
        lean_only=False,
    )
    ip = "192.0.2.1"
    server = "https://192.0.2.2"
    calls = []
    counts = {}
    interrupt = False

    def ready(second):
        return {
            "conditions": [
                {
                    "type": "Ready",
                    "status": "True",
                    "lastTransitionTime": f"2026-01-01T00:00:{second:02}Z",
                }
            ]
        }

    def fake(cmd, **kwargs):
        calls.append(cmd)
        result = {}
        if "describe" in cmd:
            result = {
                "name": args.cluster,
                "location": args.region,
                "endpoint": ip,
                "autopilot": {"enabled": True},
                "resourceLabels": wake.LABELS,
            }
        if cmd[0] == "kubectl":
            assert cmd[2] == kwargs["env"]["KUBECONFIG"]
            assert cmd[4] == "gke_hussh-stress-test_us-central1_hussh-stress-sandbox"
            if "config" in cmd:
                return SimpleNamespace(stdout=server)
            if "nodes" in cmd:
                result = {
                    "items": [
                        {"metadata": {"name": "new", "uid": "n"}, "status": ready(8)}
                    ]
                    if counts
                    else []
                }
            if "-f" in cmd:
                for job in json.loads(kwargs["input"])["items"]:
                    assert (
                        job["spec"]["template"]["spec"]["runtimeClassName"] == "gvisor"
                    )
                    counts[job["metadata"]["name"]] = job["spec"]["parallelism"]
                if interrupt:
                    raise TimeoutError
            if "pods" in cmd:
                result = {
                    "items": [
                        {
                            "metadata": {
                                "labels": {"shape": shape},
                                "creationTimestamp": "2026-01-01T00:00:00Z",
                            },
                            "spec": {"runtimeClassName": "gvisor", "nodeName": "new"},
                            "status": ready(10 if shape == "lean" else 15),
                        }
                        for shape, count in counts.items()
                        for _ in range(count)
                    ]
                }
        return SimpleNamespace(stdout=json.dumps(result))

    monkeypatch.setattr(wake.subprocess, "run", fake)
    args.cluster = "production"
    with pytest.raises(wake.SafetyFenceViolation):
        wake.benchmark(args)
    assert not calls
    args.cluster = "hussh-stress-sandbox"
    with pytest.raises(wake.SafetyFenceViolation):
        wake.benchmark(args)
    assert all("create" not in cmd for cmd in calls)

    server = f"https://{ip}"
    report = wake.benchmark(args)
    assert counts == {"lean": 100, "standard": 100}
    assert report["pod_create_to_ready_ms"]["lean"]["p95_ms"] == 10000
    assert report["pod_create_to_ready_ms"]["standard"]["p99_ms"] == 15000
    assert report["first_pod_create_to_new_node_ready_ms"]["max_ms"] == 8000
    assert report["monthly_200_pods_lean_savings_usd"] == 8760
    assert "delete" in calls[-1]

    args.lean_only = interrupt = True
    counts.clear()
    with pytest.raises(TimeoutError):
        wake.benchmark(args)
    assert counts == {"lean": 200}
    assert "delete" in calls[-1] and calls[-1][6] == calls[-1][9]
