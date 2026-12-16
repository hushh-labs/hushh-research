# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for the 4-dimension Release Train & Environment Parity Matrix."""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = REPO_ROOT / "scripts" / "ops" / "release_train_parity.py"


def _load_module() -> Any:
    spec = importlib.util.spec_from_file_location("release_train_parity", MODULE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(  # noqa: S603 - isolated temp repo test fixture
        ["git", "-C", str(repo), *args],
        text=True,
        capture_output=True,
        check=True,
    )
    return proc.stdout.strip()


def _init_three_lane_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@hushh.ai")
    _git(repo, "config", "user.name", "Test")

    mig_dir = repo / "consent-protocol" / "db" / "migrations"
    mig_dir.mkdir(parents=True)
    (mig_dir / "448_base.sql").write_text("SELECT 1;\n", encoding="utf-8")
    deploy_dir = repo / "deploy"
    deploy_dir.mkdir(parents=True)
    (deploy_dir / "pod-release.json").write_text(
        '{"version": "2026.11-dev.39"}\n', encoding="utf-8"
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "chore: base")
    _git(repo, "branch", "uat")
    _git(repo, "branch", "dev")
    return repo


def test_clean_ancestry_and_next_calendar_train(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)
    _git(repo, "checkout", "dev")
    (repo / "consent-protocol" / "db" / "migrations" / "449_dev_feature.sql").write_text(
        "SELECT 2;\n", encoding="utf-8"
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat: dev forward change")

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        require_clean_upstream=True,
        now_utc=dt.datetime(2026, 12, 2, tzinfo=dt.timezone.utc),
    )
    assert report["status"] == "ready"
    assert report["blockers"] == []
    assert report["code_parity"]["uat_ahead_of_dev"]["count"] == 0
    assert report["code_parity"]["dev_ahead_of_uat"]["count"] == 1
    assert report["schema_parity"]["collision_count"] == 0
    assert report["calendar_trains"]["release_timezone"] == "UTC"
    assert report["calendar_trains"]["recommended_next_train"] == "26.12.1"
    assert report["calendar_trains"]["recommended_tag"] == "train/26.12.1"
    assert report["calendar_trains"]["recommended_git_tag"] == "v26.12.1"
    assert report["calendar_trains"]["recommended_android_version_code"] == 261200010


def test_version_parity_blocks_when_canonical_manifest_drifts(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)
    _git(repo, "checkout", "dev")
    (repo / "config").mkdir(parents=True, exist_ok=True)
    (repo / "config" / "release-version.json").write_text(
        '{"schema":"hussh-release-version-v1","version":"26.12.1","timezone":"UTC","android_resubmit_slot":0}\n',
        encoding="utf-8",
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "chore: add canonical release version without syncing surfaces")

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        now_utc=dt.datetime(2026, 12, 2, tzinfo=dt.timezone.utc),
    )
    assert report["status"] == "blocked"
    assert report["version_parity"]["lanes"]["dev"]["canonical_present"] is True
    assert report["version_parity"]["lanes"]["dev"]["ok"] is False
    assert any("Version parity on dev:" in b for b in report["blockers"])


def test_blocks_on_unsynced_uat_commits_and_migration_collision(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)

    _git(repo, "checkout", "uat")
    (repo / "consent-protocol" / "db" / "migrations" / "459_feed_realtime.sql").write_text(
        "SELECT 'uat';\n", encoding="utf-8"
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(uat): feed realtime")

    _git(repo, "checkout", "dev")
    (repo / "consent-protocol" / "db" / "migrations" / "459_kyc_redaction.sql").write_text(
        "SELECT 'dev';\n", encoding="utf-8"
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(dev): kyc redaction")

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        require_clean_upstream=True,
    )
    assert report["status"] == "blocked"
    assert report["schema_parity"]["collision_count"] == 1
    assert report["schema_parity"]["collisions"][0]["seq"] == 459
    assert report["code_parity"]["uat_ahead_of_dev"]["count"] == 1
    assert any("Migration sequence collision at 459" in item for item in report["blockers"])
    assert any("Upstream UAT has 1 commit(s)" in item for item in report["blockers"])


def test_live_cloud_flags_fail_closed_if_dev_simulation_leaks_to_uat(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)

    def _fake_fetcher(project: str, _region: str, service: str) -> dict[str, Any] | None:
        if service == "sandbox-edge-gateway":
            return (
                {"status": {"servingRevisionName": "edge-001"}} if project != "hushh-pda" else None
            )
        env = [{"name": "HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED", "value": "1"}]
        if project == "hushh-pda-uat":
            env.append({"name": "HUSHH_DEV_SIMULATION_ENABLED", "value": "true"})
        return {
            "status": {"servingRevisionName": f"{service}-rev"},
            "spec": {
                "template": {
                    "metadata": {"labels": {"deploy-sha": "3" * 40}},
                    "spec": {"containers": [{"env": env}]},
                }
            },
        }

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        include_live_cloud=True,
        live_cloud_fetcher=_fake_fetcher,
    )
    assert report["status"] == "blocked"
    assert any(
        "HUSHH_DEV_SIMULATION_ENABLED must never be active on uat" in b for b in report["blockers"]
    )


def test_live_cloud_closure_verifies_ed25519_verification_keys_and_prod_shared(
    tmp_path: Path,
) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)

    def _complete_sandbox_env(lane: str) -> list[dict[str, Any]]:
        env: list[dict[str, Any]] = [
            {"name": "HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED", "value": "1"},
            {
                "name": "HUSSH_SANDBOX_EDGE_PUBLIC_URL",
                "value": f"https://edge-{lane}.example.run.app",
            },
            {"name": "PERSONAL_AGENT_ENABLED", "value": "true"},
            {"name": "HUSSH_TRUSTED_DEVICE_ENABLED", "value": "true"},
            {"name": "CONSENT_TOKEN_SIGNING_ALG", "value": "ed25519"},
            {"name": "CONSENT_ED25519_KID", "value": f"hushh-consent-{lane}-1"},
            {"name": "CONSENT_ED25519_PRIVATE_KEY", "valueFrom": {"secretKeyRef": {"name": "s"}}},
            {"name": "CONSENT_ED25519_PUBLIC_KEYS", "valueFrom": {"secretKeyRef": {"name": "s"}}},
            {"name": "OWNER_FEED_SIGNING_ALG", "value": "ed25519"},
            {"name": "OWNER_FEED_ED25519_KID", "value": f"hushh-owner-feed-{lane}-1"},
            {
                "name": "OWNER_FEED_ED25519_PRIVATE_KEY",
                "valueFrom": {"secretKeyRef": {"name": "s"}},
            },
            {
                "name": "OWNER_FEED_ED25519_PUBLIC_KEYS",
                "valueFrom": {"secretKeyRef": {"name": "s"}},
            },
            {"name": "HUSSH_CUSTODY_BROKER_SEAL_KEY", "valueFrom": {"secretKeyRef": {"name": "s"}}},
            {
                "name": "HUSSH_SANDBOX_IDENTITY_MASTER_KEY",
                "valueFrom": {"secretKeyRef": {"name": "s"}},
            },
        ]
        if lane == "uat":
            env.append({"name": "POD_HUB_IDENTITY_AUTH_ENABLED", "value": "true"})
        return env

    def _healthy_fetcher(project: str, _region: str, service: str) -> dict[str, Any] | None:
        lane = {"hushh-pda-dev": "dev", "hushh-pda-uat": "uat", "hushh-pda": "production"}[project]
        if service == "sandbox-edge-gateway":
            if lane == "production":
                return None
            return {
                "status": {
                    "servingRevisionName": f"edge-{lane}-001",
                    "url": f"https://edge-{lane}.example.run.app",
                },
                "spec": {
                    "template": {
                        "spec": {
                            "containers": [
                                {
                                    "env": [
                                        {"name": "CONSENT_ED25519_PUBLIC_KEYS"},
                                        {"name": "OWNER_FEED_ED25519_PUBLIC_KEYS"},
                                    ]
                                }
                            ]
                        }
                    }
                },
            }
        env = _complete_sandbox_env(lane) if lane in ("dev", "uat") else []
        return {
            "status": {
                "servingRevisionName": f"{service}-{lane}-rev",
                "url": f"https://{service}-{lane}.example.run.app",
            },
            "spec": {
                "template": {
                    "metadata": {"labels": {"deploy-sha": "3" * 40}},
                    "spec": {"containers": [{"env": env}]},
                }
            },
        }

    def _healthy_prober(url: str) -> tuple[int, dict[str, Any]]:
        if url.endswith("/verification-keys"):
            lane = "uat" if "-uat." in url else "dev"
            return 200, {"keys": {f"hushh-consent-{lane}-1": "pubkey"}}
        return 200, {"status": "ok"}

    ok_report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        include_live_cloud=True,
        live_cloud_fetcher=_healthy_fetcher,
        live_http_prober=_healthy_prober,
    )
    assert ok_report["status"] == "ready", ok_report["blockers"]

    def _broken_vk_prober(url: str) -> tuple[int, dict[str, Any]]:
        if "consent-protocol-uat" in url and url.endswith("/verification-keys"):
            return 503, {}
        return _healthy_prober(url)

    broken_report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        include_live_cloud=True,
        live_cloud_fetcher=_healthy_fetcher,
        live_http_prober=_broken_vk_prober,
    )
    assert broken_report["status"] == "blocked"
    assert any("verification-keys endpoint returned 503" in b for b in broken_report["blockers"])


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "forged_base",
        "wrong_addition",
        "changed_node",
        "changed_payload",
        "missing_mirror",
        "split_mirrors",
        "bad_json",
        "duplicate_node",
        "missing_history",
        "false_zero",
        "other_drop",
        "missing_prior_diff",
        "missing_kind",
        "removed_node",
    ],
)
def test_train_graph_comparison_requires_complete_proof(tmp_path: Path, fault: str | None) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)
    paths = [
        repo / prefix / "contracts/kai/one-capability-graph.v1.json"
        for prefix in ("", "hushh-webapp", "consent-protocol")
    ]

    def commit(graph: dict[str, Any], label: str, *parents: str) -> str:
        if label == "prior" and fault == "missing_prior_diff":
            graph = {k: v for k, v in graph.items() if k != "semantic_diff"}
        text = json.dumps(graph, indent=2, sort_keys=True) + "\n"
        for path in paths:
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(text, encoding="utf-8")
        if label == "train":
            if fault == "split_mirrors":
                paths[-1].write_text("{}", encoding="utf-8")
            if fault == "bad_json":
                for path in paths:
                    path.write_text("{", encoding="utf-8")
            if fault == "other_drop":
                (repo / "guard.py").write_text("enabled = True\n", encoding="utf-8")
        if label == "prior" and fault == "missing_mirror":
            paths[-1].unlink()
        _git(repo, "add", ".")
        args = [arg for parent in parents for arg in ("-p", parent)]
        return _git(repo, "commit-tree", _git(repo, "write-tree"), *args, "-m", label)

    # Use the generator's real envelope, keeping the synthetic node set small.
    graph = json.loads((REPO_ROOT / paths[0].relative_to(repo)).read_text(encoding="utf-8"))
    for key in ("actions", "screens", "services", "entities", "render_surfaces", "workflows"):
        graph[key] = graph[key][:1]
    graph["model_projections"] = {"demo": {"name": "Demo"}}
    graph["platform_projections"] = {"demo": {}}
    graph["workflow_revision_compatibility"]["workflows"] = []
    graph["semantic_diff"] = dict.fromkeys(
        ("added", "removed", "changed", "breaking", "compatible", "deprecated", "migrated"), []
    )
    graph["semantic_diff"]["from_revision"] = None
    old, new = "1" * 16, "2" * 16
    graph["source_revision"] = graph["revision"] = old
    graph["workflow_revision_compatibility"]["current_graph_revision"] = old
    prior = commit(graph, "prior", "main")
    graph["source_revision"] = graph["revision"] = new
    graph["workflow_revision_compatibility"]["current_graph_revision"] = new
    graph["actions"].append({**graph["actions"][0], "capability_id": "new"})
    if fault == "missing_kind":
        del graph["actions"][-1]["kind"]
    if fault == "removed_node":
        graph["actions"].pop(0)
    if fault == "duplicate_node":
        graph["actions"].append(graph["actions"][-1])
    if fault == "changed_node":
        graph["model_projections"]["demo"]["name"] = "Different"
    if fault == "false_zero":
        graph["semantic_diff"]["breaking"] = ["actions:old"]
    base = commit(graph, "common", "main")
    dev = commit(graph, "dev", base)
    merged = _git(repo, "write-tree")
    if fault == "changed_payload":
        graph["platform_projections"]["demo"]["extra"] = True
    graph["semantic_diff"].update(
        from_revision="3" * 16 if fault == "forged_base" else old,
        added=["actions:fake" if fault == "wrong_addition" else "actions:new"],
    )
    train = commit(graph, "train", prior, base)
    upstream = commit(graph, "uat", prior, base if fault == "missing_history" else train)
    head = _git(repo, "commit-tree", merged, "-p", dev, "-p", upstream, "-m", "sync")
    result = mod.compute_merge_fidelity(repo, dev_ref=head, uat_ref=upstream, main_ref="main")
    assert result["violation_count"] == int(fault is not None), result
    assert result["verified_train_graph_comparisons"] == ([head] if fault is None else [])


def test_blocks_on_asymmetric_ours_backsync_merge(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)

    _git(repo, "checkout", "uat")
    svc_dir = repo / "consent-protocol" / "hushh_mcp" / "services"
    svc_dir.mkdir(parents=True, exist_ok=True)
    (svc_dir / "uat_only_fix.py").write_text("UAT_SAFEGUARD = True\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "fix(connect): uat deleted account safeguard")

    _git(repo, "checkout", "dev")
    svc_dir.mkdir(parents=True, exist_ok=True)
    (svc_dir / "dev_feature.py").write_text("DEV_FEATURE = True\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(one): dev sandbox feature")

    # Simulate a dangerous 'take ours' merge that records uat as merged while dropping uat_only_fix.py!
    _git(repo, "merge", "-s", "ours", "uat", "-m", "chore(dev): bad ours merge of uat")

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        require_clean_upstream=True,
    )
    assert report["code_parity"]["uat_ahead_of_dev"]["count"] == 0
    assert report["merge_fidelity"]["violation_count"] == 1
    assert report["status"] == "blocked"
    assert any("Asymmetric merge fidelity violation" in b for b in report["blockers"])


def test_allows_clean_ort_cherry_pick_superset_backsync_merge(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)

    svc_dir = repo / "consent-protocol" / "hushh_mcp" / "services"
    svc_dir.mkdir(parents=True, exist_ok=True)
    _git(repo, "checkout", "main")
    for idx in range(4):
        (svc_dir / f"svc_{idx}.py").write_text(
            f"V = 0\nPAD_1 = 1\nPAD_2 = 2\nPAD_3 = 3\nPAD_4 = 4\nEXTRA_{idx} = False\n",
            encoding="utf-8",
        )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "chore: seed service files on base")
    _git(repo, "checkout", "uat")
    _git(repo, "merge", "--ff-only", "main")
    _git(repo, "checkout", "dev")
    _git(repo, "merge", "--ff-only", "main")

    for idx in range(4):
        (svc_dir / f"svc_{idx}.py").write_text(
            f"V = 1\nPAD_1 = 1\nPAD_2 = 2\nPAD_3 = 3\nPAD_4 = 4\nEXTRA_{idx} = False\n",
            encoding="utf-8",
        )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(dev): initial changes")
    shared_sha = _git(repo, "rev-parse", "HEAD")

    for idx in range(4):
        (svc_dir / f"svc_{idx}.py").write_text(
            f"V = 1\nPAD_1 = 1\nPAD_2 = 2\nPAD_3 = 3\nPAD_4 = 4\nEXTRA_{idx} = True\n",
            encoding="utf-8",
        )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(dev): subsequent advancement")

    _git(repo, "checkout", "uat")
    _git(repo, "cherry-pick", shared_sha)

    _git(repo, "checkout", "dev")
    _git(
        repo,
        "merge",
        "--no-ff",
        "uat",
        "-m",
        "chore(sync): symmetric back-sync of cherry-picked uat",
    )

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        require_clean_upstream=True,
    )
    assert report["merge_fidelity"]["violation_count"] == 0
    assert report["status"] == "ready", report["blockers"]


def test_release_manifest_and_serving_parity_enforcement(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)
    uat_sha = _git(repo, "rev-parse", "uat")

    _git(repo, "checkout", "dev")
    kai_dir = repo / "hushh-webapp" / "components" / "kai"
    kai_dir.mkdir(parents=True, exist_ok=True)
    (kai_dir / "portfolio.tsx").write_text("export const ok = true;\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feat(finance): portfolio redesign")

    def _stale_dev_fetcher(project: str, _region: str, service: str) -> dict[str, Any] | None:
        if service == "sandbox-edge-gateway":
            return None
        return {
            "status": {
                "servingRevisionName": f"{service}-001",
                "url": f"https://{service}.example.run.app",
            },
            "spec": {
                "template": {
                    "metadata": {"labels": {"deploy-sha": uat_sha}},
                    "spec": {"containers": [{"env": []}]},
                }
            },
        }

    report = mod.build_parity_report(
        repo,
        dev_ref="dev",
        uat_ref="uat",
        main_ref="main",
        include_live_cloud=True,
        require_serving_parity=True,
        live_cloud_fetcher=_stale_dev_fetcher,
        live_http_prober=lambda _url: (200, {"status": "ok"}),
    )
    assert "finance" in report["release_manifest"]["features"]
    assert report["live_cloud"]["lanes"]["dev"]["branch_ahead_of_serving"] == 1
    assert report["status"] == "blocked"
    assert any("Serving parity on dev" in b for b in report["blockers"])


def test_cloud_run_reports_the_revision_receiving_traffic_and_the_stage_tag(monkeypatch) -> None:
    mod = _load_module()
    public_sha, stage_sha = "1" * 40, "2" * 40
    service = {
        "status": {
            "url": "https://live.example.run.app",
            "latestReadyRevisionName": "api-new",
            "traffic": [
                {"tag": "stage", "revisionName": "api-new"},
                {"tag": "previous", "revisionName": "api-live", "percent": 100},
            ],
        },
        "spec": {"template": {"metadata": {"labels": {"deploy-sha": stage_sha}}}},
    }

    def describe(*, kind, name, **_kwargs):
        if kind == "services":
            return service
        assert kind == "revisions"
        is_live = name == "api-live"
        return {
            "metadata": {
                "name": name,
                "labels": {"deploy-sha": public_sha if is_live else stage_sha},
            },
            "spec": {
                "containers": [
                    {
                        "env": [
                            {"name": "HUSHH_DEV_SIMULATION_ENABLED", "value": str(is_live).lower()},
                            {"name": "UNRELATED", "value": "never-emit-me"},
                        ]
                    }
                ]
            },
        }

    monkeypatch.setattr(mod, "_describe_cloud_run_resource", describe)
    result = mod.collect_live_cloud_parity(
        lanes={"production": {"project": "demo", "region": "demo"}},
        fetcher=lambda project, region, service: mod._describe_cloud_run_service(
            project=project, region=region, service=service, env={}
        ),
        http_prober=lambda url: (200, {"status": "ok"}),
    )
    lane = result["lanes"]["production"]
    assert lane["backend_revision"] == "api-live"
    assert lane["backend_commit_sha"] == lane["webapp_commit_sha"] == public_sha
    assert (
        lane["backend_stage"]
        == lane["webapp_stage"]
        == {
            "revision": "api-new",
            "commit_sha": stage_sha,
            "percent": 0,
        }
    )
    assert "never-emit-me" not in str(result)
    assert any("HUSHH_DEV_SIMULATION_ENABLED" in error for error in result["safety_violations"])


def test_missing_split_or_unreadable_traffic_cannot_pass_as_latest(monkeypatch) -> None:
    mod = _load_module()
    for traffic in (
        [],
        [{"revisionName": "a", "percent": 60}, {"revisionName": "b", "percent": 40}],
        [{"percent": 100}],
        [{"revisionName": "unreadable", "percent": 100}],
    ):

        def describe(*, kind, traffic=traffic, **_kwargs):
            if kind == "services":
                return {"status": {"traffic": traffic, "latestReadyRevisionName": "new"}}
            return None

        monkeypatch.setattr(mod, "_describe_cloud_run_resource", describe)
        result = mod.collect_live_cloud_parity(
            lanes={"dev": {"project": "demo", "region": "demo"}},
            fetcher=lambda project, region, service: mod._describe_cloud_run_service(
                project=project, region=region, service=service, env={}
            ),
        )
        assert not result["lanes"]["dev"]["closure_ok"]
        assert not result["lanes"]["dev"]["backend_revision"]
        assert any("consent-protocol" in error for error in result["safety_violations"])


def test_serving_parity_checks_both_surfaces_and_rejects_unknown_shas(tmp_path: Path) -> None:
    mod = _load_module()
    repo = _init_three_lane_repo(tmp_path)
    sha = _git(repo, "rev-parse", "dev")

    def report_for(web_sha: str):
        def describe(_project, _region, name):
            return {
                "status": {"servingRevisionName": name},
                "spec": {
                    "template": {
                        "metadata": {
                            "labels": {"deploy-sha": web_sha if name == "hushh-webapp" else sha}
                        }
                    }
                },
            }

        return mod.build_parity_report(
            repo,
            dev_ref="dev",
            uat_ref="dev",
            main_ref="dev",
            include_live_cloud=True,
            live_cloud_fetcher=describe,
            require_serving_parity=True,
        )

    assert mod._rev_exists(repo, sha)
    assert not mod._rev_exists(repo, "f" * 40)
    assert report_for(sha)["status"] == "ready"
    for web_sha in ("", "f" * 40):
        broken = report_for(web_sha)
        assert broken["status"] == "blocked"
        assert broken["live_cloud"]["lanes"]["dev"]["branch_ahead_of_serving"] is None
        assert any("Serving parity on dev" in error for error in broken["blockers"])
