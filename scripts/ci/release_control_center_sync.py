#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Keep the pinned Release Control Center issue in step with live state.

Two commands, both read-only against Cloud Run and every database:

``collect``
    Reads one lane's serving Cloud Run revisions (and the production ``stage``
    tag) with ``gcloud run services|revisions describe`` and writes a small
    JSON fact file. It never deploys, never changes traffic and never reads a
    database.

``publish``
    Merges the lane fact files and git facts (branch heads, the canonical
    version and the highest release migration at each serving commit) into the
    snapshot already embedded in the issue, renders it with the existing
    ``render_control_center_markdown`` renderer, and rewrites the issue body
    only when the rendered state differs. Operator prose (the notice block,
    store notes, plans and rehearsal text) is carried over unchanged.

Every failure degrades to "keep the previous value"; a lane that cannot be read
is reported, never guessed.
"""

from __future__ import annotations

import argparse
import copy
import datetime as dt
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parents[1]
for _path in (str(_HERE), str(_REPO_ROOT / "scripts" / "ops")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

import release_train_parity as rtp  # noqa: E402
import release_version_control as rvc  # noqa: E402

LANE_SCHEMA = "hussh-release-control-lane-v1"
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHORT_SHA_LEN = 10
DEFAULT_ISSUE = 10174
DEFAULT_REPO = "hushh-labs/hushh-research"
RING_HEADING = "## 1. Live Environment Ring Matrix"

# Lane name -> Cloud Run project, region and the protected branch it serves.
LANES: dict[str, dict[str, str]] = {
    "dev": {"project": "hushh-pda-dev", "region": "us-central1", "branch": "dev"},
    "uat": {"project": "hushh-pda-uat", "region": "us-central1", "branch": "uat"},
    "production": {"project": "hushh-pda", "region": "us-central1", "branch": "main"},
}
SERVICES: dict[str, str] = {"backend": "consent-protocol", "web": "hushh-webapp"}

# Snapshot ring ``environment`` -> (lane, traffic slot). ``stage`` reads the
# zero-traffic ``stage`` tag on the production services.
RING_SOURCES: dict[str, tuple[str, str]] = {
    "production": ("production", "live"),
    "stage_dark": ("production", "stage"),
    "uat": ("uat", "live"),
    "dev": ("dev", "live"),
}

# Statuses the renderer can derive from facts. Any other status (for example
# BLOCKED_SHARED_EDGE) is an operator judgment and survives only while the
# serving revisions it described are unchanged.
DERIVED_STATUSES = frozenset(
    {
        "IN_SYNC",
        "DEPLOY_PENDING",
        "HELD_ON_BASELINE",
        "HOTFIX_DIVERGED",
        "SPLIT_SERVICE",
        "DARK_STAGE_COLD_READY",
        "DARK_STAGE_WARM",
    }
)
SYNCED_RING_FIELDS = (
    "web_revision",
    "backend_revision",
    "web_sha",
    "backend_sha",
    "branch_sha",
    "version",
    "db_schema",
    "public_traffic_percent",
    "status",
)

Describe = Callable[[str, str, str], "dict[str, Any] | None"]


def utc_now() -> str:
    return (
        dt.datetime.now(dt.timezone.utc)
        .replace(microsecond=0)
        .strftime("%Y-%m-%dT%H:%M:%SZ")
    )


# --------------------------------------------------------------------------- collect


def _default_describe(project: str, region: str, service: str) -> dict[str, Any] | None:
    env = dict(os.environ)
    env["CLOUDSDK_CORE_DISABLE_PROMPTS"] = "1"
    return rtp._describe_cloud_run_service(
        project=project, region=region, service=service, env=env
    )


def collect_lane(
    lane: str, *, describe: Describe | None = None, now: str | None = None
) -> dict[str, Any]:
    """Read the serving revision and deploy SHA of each service in one lane."""
    cfg = LANES[lane]
    reader = describe or _default_describe
    services: dict[str, Any] = {}
    errors: list[str] = []
    for key, name in SERVICES.items():
        try:
            doc = reader(cfg["project"], cfg["region"], name)
        except ValueError as exc:
            errors.append(f"{name}: {exc}")
            continue
        if not doc:
            errors.append(f"{name}: describe unavailable")
            continue
        status = doc.get("status") or {}
        live_template = (doc.get("spec") or {}).get("template") or {}
        entry: dict[str, Any] = {
            "revision": str(status.get("servingRevisionName") or ""),
            "sha": rtp._deploy_sha(live_template),
            "stage": None,
        }
        stage = status.get("stage")
        if isinstance(stage, Mapping) and stage.get("revision"):
            entry["stage"] = {
                "revision": str(stage.get("revision") or ""),
                "sha": str(stage.get("commit_sha") or ""),
                "percent": int(stage.get("percent") or 0),
            }
        services[key] = entry
    return {
        "schema": LANE_SCHEMA,
        "lane": lane,
        "collected_at": now or utc_now(),
        "services": services,
        "errors": errors,
    }


# --------------------------------------------------------------------------- git facts


@dataclass
class GitFacts:
    """Read-only git lookups against a local clone (blobless is enough)."""

    repo_root: Path

    def _git(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(  # noqa: S603 - fixed git executable, read-only subcommands
            ["git", "-C", str(self.repo_root), *args],
            text=True,
            capture_output=True,
            check=False,
        )

    def branch_head(self, branch: str) -> str | None:
        for ref in (f"refs/remotes/origin/{branch}", f"refs/heads/{branch}"):
            proc = self._git("rev-parse", "--verify", "-q", f"{ref}^{{commit}}")
            if proc.returncode == 0 and SHA40_RE.fullmatch(proc.stdout.strip()):
                return proc.stdout.strip()
        return None

    def has_commit(self, sha: str) -> bool:
        return (
            bool(SHA40_RE.fullmatch(sha))
            and self._git("cat-file", "-e", f"{sha}^{{commit}}").returncode == 0
        )

    def version_at(self, sha: str) -> str | None:
        if not self.has_commit(sha):
            return None
        proc = self._git("show", f"{sha}:{rvc.CANONICAL_VERSION_REL}")
        if proc.returncode != 0:
            return None
        try:
            return str(
                rvc.load_canonical_release_config(self.repo_root, raw_text=proc.stdout)[
                    "version"
                ]
            )
        except (rvc.UnsafeReleaseBundle, KeyError):
            return None

    def schema_at(self, sha: str) -> int | None:
        if not self.has_commit(sha):
            return None
        migrations = rtp._list_migrations(self.repo_root, sha)
        return max((item["seq"] for item in migrations.values()), default=None)


# --------------------------------------------------------------------------- publish


def extract_operator_notice(body: str) -> str:
    """Return the operator-written block between the header line and the ring table."""
    lines = body.splitlines()
    try:
        start = (
            next(
                i
                for i, line in enumerate(lines)
                if line.startswith("**Last Updated:**")
            )
            + 1
        )
        end = next(i for i, line in enumerate(lines) if line.strip() == RING_HEADING)
    except StopIteration:
        return ""
    if end <= start:
        return ""
    return "\n".join(lines[start:end]).strip()


def _short(sha: str) -> str:
    return sha[:SHORT_SHA_LEN]


def _ring_facts(
    ring_env: str, lanes: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any] | None:
    """Return {web, backend} revision facts for a ring, or None when not fully readable."""
    source = RING_SOURCES.get(ring_env)
    if not source:
        return None
    lane, slot = source
    state = lanes.get(lane)
    if not state:
        return None
    services = state.get("services") or {}
    facts: dict[str, Any] = {}
    for key in ("web", "backend"):
        entry = services.get(key)
        if not entry:
            return None
        target = entry.get("stage") if slot == "stage" else entry
        if (
            not target
            or not target.get("revision")
            or not SHA40_RE.fullmatch(str(target.get("sha") or ""))
        ):
            return None
        facts[key] = target
    return facts


def merge_live_state(
    snapshot: Mapping[str, Any],
    lanes: Mapping[str, Mapping[str, Any]],
    git: GitFacts,
    *,
    testflight: Mapping[str, str] | None = None,
    testflight_recorded: str = "",
) -> tuple[dict[str, Any], list[str]]:
    """Return (updated snapshot, notes). Unreadable facts keep their previous value."""
    new = copy.deepcopy(dict(snapshot))
    notes: list[str] = []
    rings: list[dict[str, Any]] = new.get("rings") or []
    for ring in rings:
        ring_env = str(ring.get("environment") or "")
        source = RING_SOURCES.get(ring_env)
        if not source:
            continue
        lane, _slot = source
        facts = _ring_facts(ring_env, lanes)
        if facts is None:
            notes.append(
                f"{ring.get('name', ring_env)}: live Cloud Run state unavailable, kept previous values"
            )
            continue
        before = {
            field: ring.get(field) for field in ("web_revision", "backend_revision")
        }
        web_sha = str(facts["web"]["sha"])
        backend_sha = str(facts["backend"]["sha"])
        ring["web_revision"] = facts["web"]["revision"]
        ring["backend_revision"] = facts["backend"]["revision"]
        ring["web_sha"] = _short(web_sha)
        ring["backend_sha"] = _short(backend_sha)
        if ring_env == "stage_dark":
            ring["public_traffic_percent"] = int(facts["web"].get("percent") or 0)
        head = git.branch_head(LANES[lane]["branch"])
        if head:
            ring["branch_sha"] = _short(head)
        version = git.version_at(web_sha)
        if version:
            ring["version"] = f"{version} ({_short(web_sha)})"
        schema = git.schema_at(backend_sha)
        if schema is not None:
            ring["db_schema"] = schema
        revisions_changed = before != {field: ring.get(field) for field in before}
        prior_status = str(ring.get("status") or "")
        if revisions_changed or not prior_status or prior_status in DERIVED_STATUSES:
            ring["status"] = rvc.classify_ring_status({**ring, "status": None})

    main_head = git.branch_head("main")
    if main_head:
        canonical = git.version_at(main_head)
        if canonical:
            new["canonical_version"] = canonical

    if testflight and testflight.get("version") and testflight.get("build"):
        for store in new.get("mobile_stores") or []:
            if store.get("channel") == "iOS TestFlight":
                store["version"] = str(testflight["version"])
                store["build_code"] = str(testflight["build"])
                store["status"] = "UPLOADED"
                store["notes"] = (
                    f"Recorded on {testflight_recorded} UTC from the TestFlight upload run."
                )
                break
    return new, notes


def _canonical(snapshot: Mapping[str, Any]) -> str:
    """Render with volatile metadata pinned so only real state differences count."""
    pinned = {**snapshot, "updated_at": "pinned", "live_sync": None}
    return rvc.render_control_center_markdown(pinned)


def ring_changes(old: Mapping[str, Any], new: Mapping[str, Any]) -> list[str]:
    changes: list[str] = []
    old_rings = {str(r.get("environment")): r for r in old.get("rings") or []}
    for ring in new.get("rings") or []:
        prior = old_rings.get(str(ring.get("environment"))) or {}
        for field in SYNCED_RING_FIELDS:
            if prior.get(field) != ring.get(field):
                changes.append(
                    f"{ring.get('name')}: {field} {prior.get(field)!r} -> {ring.get(field)!r}"
                )
    if old.get("canonical_version") != new.get("canonical_version"):
        changes.append(
            f"canonical_version {old.get('canonical_version')!r} -> {new.get('canonical_version')!r}"
        )
    if old.get("mobile_stores") != new.get("mobile_stores"):
        changes.append("mobile_stores: iOS TestFlight row updated")
    return changes


@dataclass(frozen=True)
class PublishPlan:
    body: str | None
    changes: list[str]
    notes: list[str]


def plan_publish(
    current_body: str,
    lanes: Mapping[str, Mapping[str, Any]],
    git: GitFacts,
    *,
    now: str,
    run_url: str = "",
    testflight: Mapping[str, str] | None = None,
) -> PublishPlan:
    """Decide the new issue body. ``body`` is None when nothing should be written."""
    snapshot = rvc.extract_snapshot_from_markdown(current_body)
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("rings"), list):
        return PublishPlan(
            None,
            [],
            ["No embedded snapshot found in the issue body; refusing to write."],
        )
    notice = extract_operator_notice(current_body)
    if notice:
        snapshot = {**snapshot, "operator_notice": notice}
    merged, notes = merge_live_state(
        snapshot, lanes, git, testflight=testflight, testflight_recorded=now[:10]
    )
    if _canonical(merged) == _canonical(snapshot):
        return PublishPlan(None, [], notes)
    merged["updated_at"] = now
    merged["live_sync"] = {
        "source": "release-control-center-sync",
        "run_url": run_url,
        "lanes_read": sorted(
            lane for lane, state in lanes.items() if state.get("services")
        ),
        "db_schema_basis": "highest release migration in the serving backend commit",
    }
    return PublishPlan(
        rvc.render_control_center_markdown(merged),
        ring_changes(snapshot, merged),
        notes,
    )


def load_lane_states(lane_dir: Path) -> dict[str, dict[str, Any]]:
    states: dict[str, dict[str, Any]] = {}
    if not lane_dir.is_dir():
        return states
    for path in sorted(lane_dir.rglob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if (
            isinstance(payload, dict)
            and payload.get("schema") == LANE_SCHEMA
            and payload.get("lane") in LANES
        ):
            states[str(payload["lane"])] = payload
    return states


# --------------------------------------------------------------------------- GitHub I/O


def _gh(*args: str, stdin: str | None = None) -> str:
    proc = subprocess.run(  # noqa: S603 - fixed gh executable, repo-owned arguments
        ["gh", *args],
        input=stdin,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"gh {args[0]} {args[1] if len(args) > 1 else ''} failed (exit {proc.returncode})"
        )
    return proc.stdout


def read_issue_body(repo: str, issue: int) -> str:
    return _gh(
        "issue", "view", str(issue), "--repo", repo, "--json", "body", "--jq", ".body"
    )


def write_issue_body(repo: str, issue: int, body: str) -> None:
    _gh("issue", "edit", str(issue), "--repo", repo, "--body-file", "-", stdin=body)


def _summary(lines: list[str]) -> None:
    for line in lines:
        print(line)
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with Path(target).open("a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")


def _section_headers(body: str) -> list[str]:
    return [line for line in body.splitlines() if line.startswith("#")]


# --------------------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p_collect = sub.add_parser(
        "collect", help="Read one lane's serving Cloud Run state (read-only)"
    )
    p_collect.add_argument("--lane", required=True, choices=sorted(LANES))
    p_collect.add_argument("--output", required=True, type=Path)

    p_publish = sub.add_parser(
        "publish", help="Rewrite the Control Center issue when live state drifted"
    )
    p_publish.add_argument("--lane-dir", required=True, type=Path)
    p_publish.add_argument("--repo", default=DEFAULT_REPO)
    p_publish.add_argument("--issue", type=int, default=DEFAULT_ISSUE)
    p_publish.add_argument(
        "--body-file",
        type=Path,
        help="Read the current body from a file instead of GitHub",
    )
    p_publish.add_argument("--testflight-version", default="")
    p_publish.add_argument("--testflight-build", default="")
    p_publish.add_argument("--run-url", default="")
    p_publish.add_argument(
        "--dry-run",
        action="store_true",
        help="Never write; print lengths and headers only",
    )

    args = parser.parse_args(argv)

    if args.command == "collect":
        state = collect_lane(args.lane)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(
            json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        services = state["services"]
        _summary(
            [f"- Lane `{args.lane}`: read {len(services)}/{len(SERVICES)} services"]
            + [f"  - {err}" for err in state["errors"]]
        )
        return 0

    current = (
        args.body_file.read_text(encoding="utf-8")
        if args.body_file
        else read_issue_body(args.repo, args.issue)
    )
    testflight = (
        {
            "version": args.testflight_version.strip(),
            "build": args.testflight_build.strip(),
        }
        if args.testflight_version.strip() and args.testflight_build.strip()
        else None
    )
    plan = plan_publish(
        current,
        load_lane_states(args.lane_dir),
        GitFacts(_REPO_ROOT),
        now=utc_now(),
        run_url=args.run_url,
        testflight=testflight,
    )
    lines = ["### Release Control Center sync"]
    lines += [f"- Note: {note}" for note in plan.notes]
    if plan.body is None:
        lines.append(
            f"- In sync: issue #{args.issue} already matches live state; nothing written."
        )
        _summary(lines)
        return 0
    lines.append(
        f"- Drift: {len(plan.changes)} field(s) differ from issue #{args.issue}."
    )
    lines += [f"  - {change}" for change in plan.changes]
    if args.dry_run:
        lines.append(f"- Dry run: rendered {len(plan.body)} characters; not written.")
        lines += [f"  - `{header}`" for header in _section_headers(plan.body)]
        _summary(lines)
        return 0
    write_issue_body(args.repo, args.issue, plan.body)
    lines.append(f"- Updated issue #{args.issue}.")
    _summary(lines)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
