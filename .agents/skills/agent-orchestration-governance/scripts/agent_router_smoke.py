#!/usr/bin/env python3
"""Smoke-test repo-global delegation router behavior."""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any


DEFAULT_ROOT = Path(__file__).resolve().parents[4]
ROUTER_PATH = DEFAULT_ROOT / ".agents/skills/agent-orchestration-governance/scripts/delegation_router.py"


def _load_router() -> Any:
    spec = importlib.util.spec_from_file_location("delegation_router", ROUTER_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"unable to load router from {ROUTER_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SCENARIOS: tuple[dict[str, Any], ...] = (
    {
        "name": "frontend-vault-feature",
        "workflow": "new-feature-tri-flow",
        "prompt": "implement a profile route change touching vault cache and frontend loading states",
        "paths": [
            "hushh-webapp/app/profile/page.tsx",
            "hushh-webapp/lib/vault/cache.ts",
        ],
        "required_agents": {"frontend_architect", "security_consent_auditor", "reviewer"},
        "forbidden_agents": {"backend_architect"},
        "should_delegate": True,
    },
    {
        "name": "api-contract-cross-surface",
        "workflow": "api-contract-change",
        "prompt": "change backend API route response contract and Next proxy caller",
        "paths": [
            "consent-protocol/api/routes/account.py",
            "hushh-webapp/app/api/account/export/route.ts",
        ],
        "required_agents": {"backend_architect", "frontend_architect", "reviewer"},
        "should_delegate": True,
    },
    {
        "name": "data-model-uat-parity",
        "workflow": "data-model-audit",
        "prompt": "review migration and UAT schema parity for PKM projection",
        "paths": [
            "consent-protocol/db/migrations/example.sql",
            "docs/architecture/data-model-governance.md",
        ],
        "required_agents": {
            "data_model_architect",
            "backend_architect",
            "security_consent_auditor",
            "reviewer",
        },
        "forbidden_agents": {"product_docs_architect"},
        "should_delegate": True,
    },
    {
        "name": "source-library-local-sqlite-boundary",
        "workflow": "security-consent-audit",
        "prompt": (
            "keep provider files authoritative while local SQLite mapping state "
            "tracks opaque Source Library share references"
        ),
        "paths": [
            "docs/architecture/identity/consent-scope-catalog.md",
            "consent-protocol/docs/reference/personal-knowledge-model.md",
        ],
        "required_agents": {
            "data_model_architect",
            "security_consent_auditor",
            "reviewer",
        },
        "should_delegate": True,
    },
    {
        "name": "product-docs-ontology",
        "workflow": "docs-sync",
        "prompt": "update founder docs for One Kai Nav ontology and roadmap wording",
        "paths": [
            "docs/product/principles/agent-ontology.md",
            "docs/roadmap/one-nav-runtime-plan.md",
        ],
        "required_agents": {"product_docs_architect"},
        "forbidden_agents": {"data_model_architect"},
        "should_delegate": True,
    },
    {
        "name": "release-readiness-parent-only-action",
        "workflow": "release-readiness",
        "prompt": "verify UAT deploy, Cloud Run smoke, and release readiness",
        "paths": [
            ".github/workflows/deploy-uat.yml",
            "deploy/backend.cloudbuild.yaml",
            "scripts/ci/verify_uat_release.py",
        ],
        "required_agents": {"repo_operator"},
        "should_delegate": True,
    },
    {
        "name": "gmail-push-notifications-not-git-push",
        "workflow": "one-email-kyc-hardening",
        "prompt": "verify One Gmail push notifications and encrypted draft storage caveats",
        "paths": [
            "consent-protocol/hushh_mcp/services/one_email_kyc_service.py",
            "docs/architecture/one-email-kyc.md",
        ],
        "required_agents": {
            "backend_architect",
            "security_consent_auditor",
            "product_docs_architect",
        },
        "should_delegate": True,
        "forbidden_parent_only_hits": {"push"},
    },
    {
        "name": "analytics-observability",
        "workflow": "analytics-observability-review",
        "prompt": "verify GA4 event taxonomy and BigQuery dashboard contract",
        "paths": [
            "hushh-webapp/lib/observability/events.ts",
            "docs/operations/observability/observability-event-matrix.md",
        ],
        "required_agents": {"analytics_observability_architect"},
        "should_delegate": True,
    },
    {
        "name": "mobile-native-parity",
        "workflow": "mobile-parity-check",
        "prompt": "audit iOS Android Capacitor native parity for vault unlock",
        "paths": [
            "hushh-webapp/ios/App/App/AppDelegate.swift",
            "hushh-webapp/android/app/build.gradle",
        ],
        "required_agents": {"mobile_native_architect"},
        "should_delegate": True,
    },
    {
        "name": "pr-train-no-paths",
        "workflow": "pr-governance-review",
        "prompt": "scan max PRs and build async PR trains with queue cohorts, patch trains, and decision waves",
        "paths": [],
        "required_agents": {
            "repo_operator",
            "backend_architect",
            "frontend_architect",
            "security_consent_auditor",
            "analytics_observability_architect",
            "reviewer",
        },
        "should_delegate": True,
    },
    {
        "name": "pr-governance-sparse-current-head",
        "workflow": "pr-governance-review",
        "prompt": "audit 123",
        "paths": [],
        "required_agents": {"reviewer"},
        "forbidden_agents": {"backend_architect", "frontend_architect"},
        "should_delegate": True,
    },
    {
        "name": "trivial-no-workflow",
        "workflow": None,
        "prompt": "show the current branch",
        "paths": [],
        "required_agents": set(),
        "should_delegate": False,
    },
    {
        "name": "no-workflow-specialist-intent",
        "workflow": None,
        "prompt": "investigate vault cache loading on the profile UI",
        "paths": [
            "hushh-webapp/app/profile/page.tsx",
            "hushh-webapp/lib/vault/cache.ts",
        ],
        "required_agents": {"frontend_architect", "security_consent_auditor"},
        "forbidden_agents": {"backend_architect"},
        "should_delegate": True,
    },
)


def _agent_names(payload: dict[str, Any]) -> set[str]:
    return {str(lane["agent"]) for lane in payload.get("lanes", [])}


def _native_budget_checks(command, host) -> list[str]:
    empty = host + ["--open-agents", "0"]
    cases = [
        ([], 2, False),
        (host, 2, False),
        (empty, 2, True),
        (empty + ["--monitored"], 0, False),
        (host + ["--open-agents", "1"], 1, False),
        (host + ["--open-agents", "2"], 0, False),
        (host + ["--child-state", "stalled", "--child-state", "running"], 0, False),
        (host + ["--child-state", "cleanup-failed", "--requested-lanes", "1"], 1, True),
        (host + ["--child-state", "idle", "--child-state", "idle"], 0, False),
        (host + ["--child-state", "idle", "--child-state", "stalled"], 0, False),
        (host + ["--child-state", "idle", "--close-hung"], 0, False),
        (empty + ["--close-hung"], 0, False),
        (empty + ["--write-path", "a", "--write-path", "./a"], 0, False),
        (empty + ["--write-path", "a", "--write-path", "b"], 2, True),
        (["--open-agents", "0", "--host-slots", "9", "--requested-lanes", "8", "--max-new-lanes", "8"], 5, False),
    ]
    errors = []
    for args, expected, safe in cases:
        result = subprocess.run(command + args, capture_output=True, text=True)
        payload = json.loads(result.stdout)
        if payload["sidebar_owner_states"] is not None:
            errors.append("sidebar state must be unknown without a roster")
        if "--child-state" in args:
            available = 0 if "--close-hung" in args else args.count("idle")
            if payload["idle_candidates"] != available:
                errors.append(f"budget {args}: expected {available} idle candidates")
        actual = (payload["recommended_new_lanes"], payload["safe_to_spawn_requested_lanes"], result.returncode)
        if actual != (expected, safe, 0 if safe else 1):
            errors.append(f"budget {args}: expected {expected} lanes, safe={safe}, got {actual}")
    return errors


def _sidebar_checks(check, sidebar, current, idle, side_late, cleanup, retained):
    native = [dict(current, owner_type="native"), idle]
    running = {item["owner"]: "running" for item in sidebar}
    for occupied in range(3):
        check(sidebar + native[:occupied], requested=2, code=int(occupied > 0),
              errors=False, open_agents=occupied, observed_sidebar_sessions=len(sidebar),
              sidebar_owner_states=running, idle_candidates=int(occupied == 2),
              recommended_new_lanes=2 - occupied, safe_to_spawn_requested_lanes=occupied == 0)

    # Idle remains observable and holds its claim until explicit release.
    after = [dict(sidebar[0], state="idle"), *sidebar[1:]]
    expected = {**running, "side-0": "idle"}
    for proposed, blocked in (("new/file-0", True), ("new/independent", False)):
        check(after, ("--write-path", proposed), requested=2, code=int(blocked),
              errors=blocked, sidebar_owner_states=expected, observed_sidebar_sessions=len(sidebar),
              idle_candidates=0, open_agents=0, effective_available_slots=0 if blocked else 2)
    check([dict(after[0], paths=[]), *after[1:]], ("--write-path", "new/file-0"),
          sidebar_owner_states=expected)
    check([sidebar[0], sidebar[0]], code=1, sidebar_owner_states=None)

    mixed = sidebar + retained + [side_late, cleanup]
    states = {**running, **{item["owner"]: item["state"] for item in retained}, "late": "running"}
    check(mixed, requested=1, overdue_owners=["late"], idle_candidates=0,
          sidebar_owner_states=states, effective_available_slots=1, observed_sidebar_sessions=len(mixed) - 1)
    check(mixed, ("--close-hung",), code=1, effective_available_slots=0, sidebar_owner_states=states)


def _path_checks(check, root, side_late, sidebar):
    alias = root / "agents.md"
    same_file = alias.exists() and alias.samefile(root / "AGENTS.md")
    for first, second in (
        ("AGENTS.md", "agents.md"),
        ("future/File", "future/file"),
        ("Future/sub/item", "future/sub/item"),
        ("future/File", "future/file/child"),
    ):
        check([dict(side_late, paths=[first])], ("--write-path", second),
              code=int(same_file), errors=same_file)
    check(sidebar, ("--write-path", "new/file-other"))


def _invalid_roster_checks(check, current, idle, late, cleanup, sidebar, retained, future):
    side_late = dict(late, owner_type="sidebar")
    invalid = [
        *[[dict(current, owner_type=kind)] for kind in ("unknown", None, [])],
        [dict(current, paths=[".agents"])],
        [dict(side_late, paths=["future"]), dict(current, paths=["future/sub/file"])],
        [dict(current, paths=[".agents/config.json/child"])],
        [dict(idle, owner_type="sidebar", state="running")],
        [dict(side_late, checkpoint="bad")],
        [late, side_late],
        [dict(current, paths=["one"]), side_late],
        "[", "{}", '[{"owner":"one","owner":"two","state":"idle","paths":[]}]',
        [dict(idle, state="running")],
        [dict(current, checkpoint="not UTC")],
        [dict(current, checkpoint="2026-1-1T1:2:3Z")],
        [dict(current, state="closed")], [future],
        [current, dict(idle, owner="current")], [current, cleanup],
        [dict(current, paths=["../other"])],
    ]
    conflicts = [
        ([dict(side_late, paths=[".agents"])], ".agents/config.json"),
        ([dict(side_late, paths=["future/file"])], "future"),
        (sidebar, "./new/file-0"), ([side_late], "one"), ([cleanup], "./two"), ([late], "one"),
        *((retained, item["paths"][0]) for item in retained),
    ]
    denied = dict(code=1, errors=True, safe_to_spawn_requested_lanes=False,
                  effective_available_slots=0, idle_candidates=0)
    for value in invalid:
        check(value, **denied)
    for value, path in conflicts:
        check(value, ("--write-path", path), **denied)


def _budget_checks(root: Path) -> list[str]:
    command = [sys.executable, str(ROUTER_PATH.with_name("subagent_budget.py")), "--root", str(root), "--json"]
    host = ["--host-slots", "3"]
    failures = _native_budget_checks(command, host)
    now = datetime.now(timezone.utc)

    def worker(owner, age, paths):
        timestamp = (now - timedelta(minutes=age)).strftime("%Y-%m-%dT%H:%M:%SZ")
        return dict(owner=owner, state="running", checkpoint=timestamp, paths=paths)

    late = worker("late", 10, ["one"])
    current = worker("current", 1, ["two"])
    cleanup = dict(owner="cleanup", state="cleanup-failed", paths=["two"])
    idle = dict(owner="idle", state="idle", paths=[])
    sidebar = [dict(worker(f"side-{i}", 1, [f"new/file-{i}"]), owner_type="sidebar") for i in range(11)]
    side_late = dict(late, owner_type="sidebar")
    retained = [dict(owner=state, owner_type="sidebar", state=state, paths=[state])
                for state in ("idle", "stalled", "cleanup-failed", "unclosed")]
    with TemporaryDirectory() as directory:
        roster = Path(directory) / "roster.json"

        def check(value, extra=(), requested=0, code=0, **expected):
            roster.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")
            args = command + host + ["--roster", str(roster), "--requested-lanes", str(requested), *extra]
            result = subprocess.run(args, capture_output=True, text=True)
            payload = json.loads(result.stdout)
            payload["errors"] = bool(payload["errors"])
            actual = {key: payload[key] for key in expected}
            if result.returncode != code or actual != expected:
                failures.append(f"roster {value} {extra}: expected {code} {expected}, got {result.returncode} {actual}")

        for children, overdue, reusable in (
            ([late, current], ["late"], 0),
            ([current, idle], [], 1),
            ([late, cleanup], ["late"], 0),
        ):
            check(children, errors=False, sidebar_owner_states={}, overdue_owners=overdue,
                  idle_candidates=reusable, effective_available_slots=0)
        monitored = ("--monitored",)
        snapshot = {"owners": [retained[0]], "observed_at": current["checkpoint"]}
        check(snapshot, monitored, requested=2, roster_observation="current", sidebar_owner_states={"idle": "idle"})
        check(snapshot, (*monitored, "--write-path", "idle"), code=1, errors=True, roster_observation="current")
        check(snapshot["owners"], roster_observation="static", pending_handoffs=None)
        assigned = dict(retained[0], assignment_id="task-2")
        pending = {"idle": "task-2"}
        accepted = dict(assigned, acknowledged_assignment_id="task-2")
        for record, expected in (
            (assigned, pending), (dict(assigned, acknowledged_assignment_id="task-1"), pending),
            (accepted, {}), (retained[0], {}), (dict(sidebar[0], assignment_id="active"), {}),
            (dict(assigned, state="unclosed"), {}), (dict(assigned, state="cleanup-failed"), {}),
        ):
            check(dict(snapshot, owners=[record]), monitored, pending_handoffs=expected)
        for record, expected in ((assigned, pending), (accepted, {})):
            check(dict(snapshot, owners=[record]), (*monitored, "--write-path", "idle"),
                  code=1, errors=True, pending_handoffs=expected)
        # An unresolved owner retains its path without hiding another owner's handoff.
        interrupted = dict(retained[3], assignment_id="task-3")
        mixed = dict(snapshot, owners=[assigned, interrupted])
        states = {"idle": "idle", "unclosed": "unclosed"}
        check(mixed, monitored, errors=False, sidebar_owner_states=states, pending_handoffs=pending)
        check(mixed, (*monitored, "--write-path", "unclosed"), code=1, errors=True,
              sidebar_owner_states=states, pending_handoffs=pending, safe_to_spawn_requested_lanes=False)
        # A full native budget does not consume an independently hosted sidebar.
        released = dict(accepted, paths=[])
        full = dict(snapshot, owners=[current, worker("peer", 1, []), released])
        check(full, monitored, requested=1, code=1, errors=False, open_agents=2, idle_candidates=0,
              effective_available_slots=0, recommended_new_lanes=0, safe_to_spawn_requested_lanes=False,
              pending_handoffs={}, sidebar_reuse_candidates={"idle": "task-2"})
        check(full, sidebar_reuse_candidates=None)
        check(full, (*monitored, "--close-hung"), code=1, sidebar_reuse_candidates={})
        check(full, (*monitored, "--write-path", "two"), code=1, errors=True, sidebar_reuse_candidates={})
        for record in (accepted, dict(assigned, paths=[]), dict(released, acknowledged_assignment_id="task-1"),
                       dict(released, state="unclosed"), dict(released, state="cleanup-failed"),
                       dict(released, state="running", checkpoint=current["checkpoint"])):
            check(dict(snapshot, owners=[record]), monitored, sidebar_reuse_candidates={})
        for owners in ([assigned, dict(sidebar[0], assignment_id="task-2")],
                       [dict(assigned, assignment_id=" ")], [dict(assigned, state="unloaded")],
                       [dict(retained[0], acknowledged_assignment_id="task-1")],
                       [dict(assigned, acknowledged_assignment_id=None)], [dict(idle, assignment_id="native")]):
            check(dict(snapshot, owners=owners), monitored, code=1, roster_observation="invalid", pending_handoffs=None)
        stale = dict(snapshot, observed_at=late["checkpoint"])
        for value, status in ((snapshot["owners"], "missing"), ({"owners": []}, "missing"),
                              (stale, "expired"), (dict(stale, owners=[]), "expired"),
                              (dict(snapshot, observed_at=worker("future", -60, [])["checkpoint"]), "future"),
                              (dict(snapshot, observed_at="bad"), "invalid")):
            check(value, monitored, code=1, errors=True, roster_observation=status, sidebar_owner_states=None,
                  effective_available_slots=0, idle_candidates=0, safe_to_spawn_requested_lanes=False)
        check(dict(full, observed_at=late["checkpoint"]), monitored, code=1, sidebar_reuse_candidates=None)
        check(stale, code=1, roster_observation="expired")
        check(dict(stale, owners=[assigned]), monitored, code=1, pending_handoffs=None)
        _sidebar_checks(check, sidebar, current, idle, side_late, cleanup, retained)
        _path_checks(check, root, side_late, sidebar)
        _invalid_roster_checks(check, current, idle, late, cleanup, sidebar, retained, worker("future", -60, []))
    return failures


def _phase_checks(root: Path) -> list[str]:
    command = [sys.executable, str(ROUTER_PATH), "--root", str(root)]
    markers = {
        "start": ("scope", "ownership"),
        "mid": ("progress", "overdue"),
        "resume": ("Before edits", "user boundaries", "host roster", "retained paths", "live source"),
        "handoff": ("Review evidence", "cleanup", "release claims", "Start cleared", "verified capacity"),
        "waiting": ("waiting for CI", "continue authorized independent work", "dependencies"),
    }
    errors = []
    solo = "show the current branch"
    for prompt, evidence in ((solo, False), ("git push", False), ("deploy production", True)):
        args = command + ["--prompt", prompt]
        baseline = json.loads(subprocess.check_output(args + ["--json"], text=True))
        if baseline["phase"] != "start":
            errors.append("default phase changed")
        for phase, required in markers.items():
            cli = args + ["--phase", phase]
            result = json.loads(subprocess.check_output(cli + ["--json"], text=True))
            checkpoint = result["checkpoint"]
            if result["phase"] != phase or not all(term in checkpoint for term in required):
                errors.append(f"missing {phase} checkpoint guidance")
            if prompt == solo:
                text = subprocess.check_output(cli + ["--text"], text=True)
                if f"Checkpoint: {checkpoint}" not in text.splitlines():
                    errors.append(f"{phase} JSON and text checkpoints differ")
            for key in ("auto_spawn_authorized", "auto_spawn_source", "should_delegate", "parent_authority", "lanes"):
                if result[key] != baseline[key]:
                    errors.append(f"{phase} changed {key} for {prompt!r}")
            if (result["should_delegate"] is not evidence or result["auto_spawn_authorized"] is not evidence
                    or bool(result["lanes"]) != evidence
                    or any(lane["sandbox_mode"] != "read-only" for lane in result["lanes"])):
                errors.append(f"{phase} changed evidence-only routing for {prompt!r}")
            if prompt != solo and not any("parent-only action" in reason for reason in result["reasons"]):
                errors.append(f"{phase} lost parent-only warning for {prompt!r}")

    for phase in ("start", "mid"):
        result = json.loads(subprocess.check_output(command + ["--phase", phase, "--json"], text=True))
        if result["should_delegate"] is not False or result.get("scope_required"):
            errors.append(f"bare {phase} changed its default decision")

    for phase in ("resume", "handoff", "waiting"):
        cli = command + ["--phase", phase]
        for missing in ([], ["--workflow", "unknown-workflow"], ["--prompt", "  ", "--paths", " , "]):
            response = subprocess.run(cli + missing + ["--json"], capture_output=True, text=True)
            result = json.loads(response.stdout)
            if (response.returncode != 2 or result.get("scope_required") is not True
                    or result["should_delegate"] is not None or result["auto_spawn_authorized"] is not False
                    or result["lanes"] or "Restore scope" not in result["checkpoint"]):
                errors.append(f"{phase} accepted missing scope: {missing}")
        text = subprocess.run(cli + ["--text"], capture_output=True, text=True)
        if text.returncode != 2 or "Restore scope" not in text.stdout or "Should delegate:" in text.stdout:
            errors.append(f"bare {phase} text did not block routing")
        for scope in (["--workflow", "api-contract-change"], ["--paths", "hushh-webapp/app/example.tsx"]):
            result = json.loads(subprocess.check_output(cli + scope + ["--json"], text=True))
            if result.get("scope_required") or result["should_delegate"] is None:
                errors.append(f"{phase} rejected restored scope: {scope}")
    return errors


def run(root: Path) -> list[str]:
    router = _load_router()
    errors = _budget_checks(root)
    errors.extend(_phase_checks(root))
    for scenario in SCENARIOS:
        payload = router.route_delegation(
            root=root,
            prompt=scenario["prompt"],
            paths=scenario["paths"],
            workflow_id=scenario["workflow"],
            phase=scenario.get("phase", "start"),
        )
        agents = _agent_names(payload)
        missing = scenario["required_agents"] - agents
        forbidden = scenario.get("forbidden_agents", set()) & agents
        if bool(payload["should_delegate"]) is not scenario["should_delegate"]:
            errors.append(
                f"{scenario['name']}: expected should_delegate={scenario['should_delegate']}, got {payload['should_delegate']}"
            )
        forbidden_parent_only_hits = scenario.get("forbidden_parent_only_hits", set())
        if forbidden_parent_only_hits:
            reasons = "\n".join(str(reason) for reason in payload.get("reasons", []))
            unexpected = {
                hit for hit in forbidden_parent_only_hits if f"parent-only action terms present: {hit}" in reasons
            }
            if unexpected:
                errors.append(
                    f"{scenario['name']}: unexpected parent-only hits: {', '.join(sorted(unexpected))}"
                )
        if missing:
            errors.append(f"{scenario['name']}: missing required agents: {', '.join(sorted(missing))}")
        if forbidden:
            errors.append(f"{scenario['name']}: unexpected agents: {', '.join(sorted(forbidden))}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description="Smoke-test delegation router scenarios.")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    args = parser.parse_args()
    errors = run(args.root.resolve())
    if errors:
        for error in errors:
            print(f"ERROR: {error}")
        return 1
    print(f"Agent router smoke passed: {len(SCENARIOS)} routing scenarios, CLI phases and budget checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
