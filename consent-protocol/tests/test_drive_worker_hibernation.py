# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests proving Drive worker retirement uses non-destructive hibernation, never DELETE."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = REPO_ROOT / "deploy" / "drive" / "hibernate_worker.py"
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "retire-drive-workers.yml"


def _load_module():
    spec = importlib.util.spec_from_file_location("hibernate_worker", MODULE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_workflow_never_deletes_and_exposes_hibernate_and_resume() -> None:
    raw = WORKFLOW_PATH.read_text(encoding="utf-8")
    assert "DELETE" not in raw
    parsed = yaml.safe_load(raw)
    triggers = parsed.get("on") or parsed[True]
    dispatch = triggers["workflow_dispatch"]["inputs"]
    assert dispatch["mode"]["options"] == ["hibernate", "resume"]
    assert dispatch["mode"]["default"] == "hibernate"
    assert dispatch["apply"]["default"] is False


def test_hibernate_pauses_scheduler_and_preserves_zero_min_worker_without_delete() -> None:
    mod = _load_module()
    calls: list[tuple[str, str]] = []
    scaled: list[tuple[str, str, str]] = []
    job_state = {"state": "ENABLED"}

    def fake_api(
        method: str, url: str, body: dict[str, Any] | None = None
    ) -> tuple[int, dict[str, Any]]:
        calls.append((method, url))
        assert method != "DELETE", "Hibernation must never issue DELETE"
        if url.endswith("/jobs"):
            return 200, {
                "jobs": [
                    {
                        "name": "projects/hushh-pda/locations/us-central1/jobs/drive-work-sharing-prod",
                        "state": job_state["state"],
                        "schedule": "* * * * *",
                    },
                    {
                        "name": "projects/hushh-pda/locations/us-central1/jobs/account-deletion-cleanup-production",
                        "state": "ENABLED",
                        "schedule": "*/15 * * * *",
                    },
                ]
            }
        if url.endswith("drive-work-sharing-prod:pause"):
            assert method == "POST"
            job_state["state"] = "PAUSED"
            return 200, {"state": "PAUSED"}
        if url.endswith("/services/consent-protocol-drive-worker"):
            return 200, {
                "name": "projects/hushh-pda/locations/us-central1/services/consent-protocol-drive-worker",
                "latestReadyRevision": "projects/hushh-pda/locations/us-central1/services/consent-protocol-drive-worker/revisions/consent-protocol-drive-worker-00001-hod",
                "template": {"scaling": {}},
                "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            }
        if url.endswith("/services/consent-protocol-drive-v1-worker"):
            return 404, {"error": "not found"}
        raise AssertionError(f"Unexpected call: {method} {url}")

    summary = mod.execute_worker_lifecycle(
        project="hushh-pda",
        region="us-central1",
        mode="hibernate",
        apply=True,
        api=fake_api,
        scale_to_zero=lambda p, r, s: scaled.append((p, r, s)),
    )

    assert job_state["state"] == "PAUSED"
    assert scaled == [], "Already scale-to-zero worker must not be mutated unnecessarily"
    assert all(method != "DELETE" for method, _ in calls)
    assert "Paused Cloud Scheduler job `drive-work-sharing-prod`" in summary
    assert "consent-protocol-drive-worker-00001-hod" in summary


def test_resume_fails_closed_when_worker_absent_and_resumes_when_ready() -> None:
    mod = _load_module()
    worker_present = {"present": False}
    job_state = {"state": "PAUSED"}

    def fake_api(
        method: str, url: str, body: dict[str, Any] | None = None
    ) -> tuple[int, dict[str, Any]]:
        assert method != "DELETE"
        if url.endswith("/jobs"):
            return 200, {
                "jobs": [
                    {
                        "name": "projects/hushh-pda/locations/us-central1/jobs/drive-work-sharing-prod",
                        "state": job_state["state"],
                        "schedule": "* * * * *",
                    }
                ]
            }
        if url.endswith("/services/consent-protocol-drive-worker"):
            if not worker_present["present"]:
                return 404, {"error": "not found"}
            return 200, {
                "latestReadyRevision": "consent-protocol-drive-worker-00001-hod",
                "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            }
        if url.endswith("drive-work-sharing-prod:resume"):
            assert method == "POST"
            job_state["state"] = "ENABLED"
            return 200, {"state": "ENABLED"}
        raise AssertionError(f"Unexpected call: {method} {url}")

    with pytest.raises(RuntimeError, match="consent-protocol-drive-worker is absent"):
        mod.execute_worker_lifecycle(
            project="hushh-pda",
            region="us-central1",
            mode="resume",
            apply=True,
            api=fake_api,
        )
    assert job_state["state"] == "PAUSED"

    worker_present["present"] = True
    summary = mod.execute_worker_lifecycle(
        project="hushh-pda",
        region="us-central1",
        mode="resume",
        apply=True,
        api=fake_api,
    )
    assert job_state["state"] == "ENABLED"
    assert "Resumed Cloud Scheduler job `drive-work-sharing-prod`" in summary
