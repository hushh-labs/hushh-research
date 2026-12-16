#!/usr/bin/env python3
"""Compute the safe repo-scoped subagent fan-out budget.

This is a static guardrail. The active host may not expose live open-thread
state to this script, so callers must pass any known open child count.
"""

from __future__ import annotations

import argparse
import json
import runpy
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from stat import S_ISDIR


DEFAULT_ROOT = Path(__file__).resolve().parents[4]
CONFIG_RELATIVE_PATH = Path(".agents/config.json")
DEFAULT_RECOVERY_SLOT = 1
DEFAULT_MAX_NEW_LANES = 2
EXPECTED_MAX_THREADS = 6
EXPECTED_MAX_DEPTH = 1
OBSERVATION_TTL = timedelta(minutes=10)
CHILD_STATES = ("running", "idle", "stalled", "cleanup-failed", "unclosed")


@dataclass(frozen=True)
class SubagentBudget:
    max_threads: int
    max_depth: int
    host_slots: int | None
    open_agents: int | None
    idle_candidates: int | None
    overdue_owners: list[str]
    recovery_slot: int
    requested_lanes: int
    default_max_new_lanes: int
    close_hung: bool
    effective_available_slots: int
    recommended_new_lanes: int
    safe_to_spawn_requested_lanes: bool
    live_state_source: str
    guidance: list[str]
    errors: list[str]
    observed_sidebar_sessions: int | None = None
    sidebar_owner_states: dict[str, str] | None = None
    roster_observation: str = "static"
    pending_handoffs: dict[str, str] | None = None
    sidebar_reuse_candidates: dict[str, str] | None = None


def _load_agent_config(root: Path) -> tuple[int | None, int | None, list[str]]:
    config_path = root / CONFIG_RELATIVE_PATH
    errors: list[str] = []
    if not config_path.exists():
        return None, None, [f"missing config file: {config_path}"]
    try:
        data = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))["read_framework_source"](config_path)
    except Exception as exc:  # pragma: no cover - surfaced by CLI
        return None, None, [f"{config_path}: failed to parse JSON: {exc}"]
    agents = data.get("agents")
    if not isinstance(agents, dict):
        return None, None, [f"{config_path}: missing agents object"]
    max_threads = agents.get("max_threads")
    max_depth = agents.get("max_depth")
    if not isinstance(max_threads, int):
        errors.append(f"{config_path}: agents.max_threads must be an integer")
        max_threads = None
    elif max_threads != EXPECTED_MAX_THREADS:
        errors.append(f"agents.max_threads must stay {EXPECTED_MAX_THREADS}; found {max_threads}")
    if not isinstance(max_depth, int):
        errors.append(f"{config_path}: agents.max_depth must be an integer")
        max_depth = None
    elif max_depth != EXPECTED_MAX_DEPTH:
        errors.append(f"agents.max_depth must stay {EXPECTED_MAX_DEPTH}; found {max_depth}")
    return max_threads, max_depth, errors


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate roster field")
    return fields


def _utc(stamp, label: str) -> datetime:
    error = f"expected UTC {label} YYYY-MM-DDTHH:MM:SSZ"
    try:
        parsed = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        raise ValueError(error) from None
    if parsed.isoformat().replace("+00:00", "Z") != stamp:
        raise ValueError(error)
    return parsed


def _sidebar_handoffs(children: list[dict]) -> tuple[dict[str, str], dict[str, str]]:
    """Separate intake from possible reuse. Only the parent can authorize dispatch."""
    seen, pending, reusable = set(), {}, {}
    for item in children:
        fields = item.keys() & {"assignment_id", "acknowledged_assignment_id"}
        if not fields:
            continue
        owner = item["owner"]
        if item.get("owner_type") != "sidebar" or "assignment_id" not in fields:
            raise ValueError(f"expected a sidebar assignment for {owner}")
        for field in fields:
            value = item[field]
            if not isinstance(value, str) or not value or value.strip() != value or not value.isprintable():
                raise ValueError(f"invalid {field} for {owner}")
        assignment = item["assignment_id"]
        if assignment in seen:
            raise ValueError(f"duplicate assignment_id for {owner}")
        seen.add(assignment)
        if item["state"] != "idle":
            continue
        if item.get("acknowledged_assignment_id") != assignment:
            pending[owner] = assignment
        elif not item["paths"]:
            reusable[owner] = assignment
    return pending, reusable


def _read_roster(path: Path, monitored: bool):
    children = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_fields)
    now = datetime.now(timezone.utc)
    observation = "missing" if monitored else "static"
    allowed = {"owner", "owner_type", "state", "checkpoint", "paths"}
    if isinstance(children, dict):
        allowed.update(("assignment_id", "acknowledged_assignment_id"))
        if children.keys() - {"observed_at", "owners"}:
            raise ValueError("unexpected snapshot fields")
        observation = "missing"
        if "observed_at" in children:
            age = now - _utc(children["observed_at"], "observed_at")
            if age < timedelta(0):
                observation = "future"
            else:
                observation = "expired" if age >= OBSERVATION_TTL else "current"
        children = children.get("owners")
    if not isinstance(children, list):
        raise ValueError("expected a JSON array of child sessions")
    owners, overdue, claims = set(), [], []
    idle = 0
    sidebar: dict[str, str] = {}
    for index, item in enumerate(children):
        if not isinstance(item, dict) or item.keys() - allowed:
            raise ValueError(f"invalid child record at index {index}")
        owner, state, paths = item.get("owner"), item.get("state"), item.get("paths")
        if not isinstance(owner, str) or not owner.strip() or owner.strip() != owner or not owner.isprintable():
            raise ValueError(f"invalid owner at index {index}")
        if owner in owners:
            raise ValueError(f"duplicate owner: {owner}")
        owners.add(owner)
        if state not in CHILD_STATES:
            raise ValueError(f"invalid state for {owner}")
        if not isinstance(paths, list) or not all(isinstance(name, str) for name in paths):
            raise ValueError(f"expected paths array for {owner}")
        claims.extend((owner, name) for name in paths)
        owner_type = item.get("owner_type", "native")
        if owner_type not in ("native", "sidebar"):
            raise ValueError(f"invalid owner_type for {owner}")
        if owner_type == "sidebar":
            sidebar[owner] = state
        elif state == "idle":
            idle += 1
        if state == "running" or "checkpoint" in item:
            checkpoint = _utc(item.get("checkpoint"), f"checkpoint for {owner}")
            if checkpoint > now:
                raise ValueError(f"future checkpoint for {owner}")
            if state == "running" and now - checkpoint >= timedelta(minutes=10):
                overdue.append(owner)
    pending, reusable = _sidebar_handoffs(children) if observation == "current" else (None, None)
    return len(children) - len(sidebar), idle, sidebar, overdue, claims, observation, pending, reusable


ClaimKey = tuple[int, int, tuple[str, ...]]


def _claim_key(root: Path, path: Path, fold_case: bool) -> ClaimKey:
    """Anchor proposed components to the nearest existing filesystem identity."""
    for prefix in (path, *path.parents):
        try:
            info = (root / prefix).stat()
        except FileNotFoundError:
            continue
        suffix = path.relative_to(prefix).parts
        if not suffix and S_ISDIR(info.st_mode):
            raise IsADirectoryError(f"directory claim: {path}")
        if fold_case:
            suffix = tuple(part.casefold() for part in suffix)
        return info.st_dev, info.st_ino, suffix
    raise FileNotFoundError(root)


def _validate_path_claims(root: Path, claims: list[tuple[str, str]]) -> list[str]:
    """Check retained and proposed file claims together, in roster order."""
    errors: list[str] = []
    # Probe an existing checkout entry without creating a case-test file.
    fold_case = False
    if claims:
        try:
            fold_case = (root / ".AGENTS").samefile(root / ".agents")
        except FileNotFoundError:
            pass
        except OSError as exc:
            errors.append(f"cannot verify checkout case behavior: {exc.strerror}")
    claimed: dict[ClaimKey, str] = {}
    required_dirs: dict[ClaimKey, str] = {}
    for owner, name in claims:
        path = Path(name)
        if (path.is_absolute() or ".." in path.parts or not path.parts or not name.strip()
                or name.endswith("/") or "\x00" in name or "*" in name):
            errors.append(f"expected a repository-relative file for {owner}: {name}")
            continue
        try:
            key = _claim_key(root, path, fold_case)
        except IsADirectoryError:
            errors.append(f"expected a file, found a directory for {owner}: {path}")
            continue
        except OSError as exc:
            errors.append(f"cannot verify write claim for {owner}: {path} ({exc.strerror})")
            continue
        if key in claimed:
            errors.append(f"duplicate write claim: {path} ({claimed[key]}, {owner})")
            continue
        # A missing component cannot be both a file and a parent, in either order.
        device, inode, parts = key
        conflict = required_dirs.get(key)
        for depth in range(1, len(parts)):
            parent = (device, inode, parts[:depth])
            conflict = conflict or claimed.get(parent)
            required_dirs.setdefault(parent, owner)
        if conflict:
            errors.append(f"overlapping file and directory claims: {path} ({conflict}, {owner})")
        claimed[key] = owner
    return errors


def _budget_guidance(
    *, sidebar: dict[str, str] | None, idle_candidates: int | None,
    overdue: list[str], verified: bool,
) -> list[str]:
    guidance = [
        "Keep .agents/config.json at max_threads=6 and max_depth=1.",
        "Reserve one thread for recovery, synthesis, or governor-style follow-up.",
        "Request independent lanes up to the effective budget; two is only the CLI fallback.",
        "Close or summarize old child threads sequentially before spawning a new wave.",
        "If close_agent hangs once in a turn, stop close/spawn attempts and continue locally.",
        "If a child returns too much output, ask it for a compact handoff instead of re-waiting.",
    ]
    if sidebar:
        guidance.insert(0, "Sidebar sessions share ownership and checkpoints. Verify sidebar capacity separately.")
    if idle_candidates:
        guidance.insert(0, f"Check {idle_candidates} idle session(s) for reusable ownership before spawning. Idle sessions still occupy slots.")
    if overdue:
        guidance.insert(0, f"Check live state and request a compact update from {', '.join(overdue)}. Retain slots and ownership.")
    if not verified:
        guidance.insert(0, "Estimate only. Supply verified --host-slots and --open-agents, child states or a roster before dispatch.")
    return guidance


def compute_budget(
    root: Path,
    *,
    open_agents: int | None,
    requested_lanes: int,
    recovery_slot: int,
    max_new_lanes: int,
    close_hung: bool,
    host_slots: int | None = None,
    write_paths: tuple[str, ...] = (),
    idle_agents: int | None = None,
    roster: Path | None = None,
    monitored: bool = False,
) -> SubagentBudget:
    max_threads, max_depth, errors = _load_agent_config(root)
    if host_slots is not None and host_slots < 1:
        errors.append("host_slots must include at least the parent")
    overdue, claims = [], []
    sidebar = pending = reusable = None
    observation = "missing" if monitored else "static"
    if roster is not None:
        try:
            open_agents, idle_agents, sidebar, overdue, claims, observation, pending, reusable = _read_roster(roster, monitored)
        except (OSError, ValueError) as exc:
            observation = "invalid"
            errors.append(f"invalid roster: {exc}")
    if observation not in ("current", "static"):
        errors.append(f"{observation} roster observation. Retain prior claims and refresh observed_at from the host.")
        # Still check supplied paths, but never publish stale state as a transition or release.
        sidebar = open_agents = idle_agents = None
    claims.extend(("parent/proposed", name) for name in write_paths)
    errors.extend(_validate_path_claims(root, claims))
    if open_agents is not None and open_agents < 0:
        errors.append("open_agents must be >= 0")
    if idle_agents is not None and not 0 <= idle_agents <= (open_agents or 0):
        errors.append("idle count must be within the retained child count")
    if requested_lanes < 0:
        errors.append("requested_lanes must be >= 0")
    if recovery_slot < 1:
        errors.append("recovery_slot must be >= 1")
    if max_new_lanes < 1:
        errors.append("max_new_lanes must be >= 1")

    configured_threads = max_threads if isinstance(max_threads, int) else 0
    limit = min(configured_threads, host_slots) if host_slots is not None else configured_threads
    effective_available = max(0, limit - recovery_slot - (open_agents or 0))
    if close_hung or errors:
        effective_available = 0
    recommended = min(max(requested_lanes, 0), max(max_new_lanes, 0), effective_available)
    verified = host_slots is not None and open_agents is not None
    safe = verified and requested_lanes <= recommended and not errors and not close_hung
    idle_candidates = 0 if close_hung or errors else idle_agents
    if not monitored or not verified:
        reusable = None
    elif close_hung or errors:
        reusable = {}
    guidance = _budget_guidance(
        sidebar=sidebar, idle_candidates=idle_candidates, overdue=overdue, verified=verified
    )
    return SubagentBudget(
        host_slots=host_slots,
        idle_candidates=idle_candidates,
        overdue_owners=overdue,
        max_threads=configured_threads,
        max_depth=max_depth if isinstance(max_depth, int) else 0,
        open_agents=open_agents,
        observed_sidebar_sessions=len(sidebar) if sidebar is not None else None,
        sidebar_owner_states=sidebar,
        roster_observation=observation,
        pending_handoffs=pending,
        sidebar_reuse_candidates=reusable,
        recovery_slot=recovery_slot,
        requested_lanes=max(requested_lanes, 0),
        default_max_new_lanes=max_new_lanes,
        close_hung=close_hung,
        effective_available_slots=effective_available,
        recommended_new_lanes=recommended,
        safe_to_spawn_requested_lanes=safe,
        live_state_source="operator-supplied; live host state is not exposed to this script",
        guidance=guidance,
        errors=errors,
    )


def _text(payload: SubagentBudget) -> str:
    lines = [
        "Subagent Budget",
        f"Configured cap: max_threads={payload.max_threads}, max_depth={payload.max_depth}",
        f"Host slots including parent: {payload.host_slots if payload.host_slots is not None else 'unknown'}",
        f"Open native agents supplied: {payload.open_agents}",
        f"Roster observation: {payload.roster_observation}",
        f"Pending handoffs for parent review: {json.dumps(payload.pending_handoffs) if payload.pending_handoffs is not None else 'unknown'}",
        f"Sidebar reuse candidates for parent verification: {json.dumps(payload.sidebar_reuse_candidates) if payload.sidebar_reuse_candidates is not None else 'unknown'}",
        f"Observed sidebar sessions: {payload.observed_sidebar_sessions if payload.observed_sidebar_sessions is not None else 'unknown'}",
        f"Idle candidates for reuse: {payload.idle_candidates if payload.idle_candidates is not None else 'unknown'}",
        f"Overdue checkpoints: {', '.join(payload.overdue_owners) or 'none reported'}",
        f"Reserved recovery slot: {payload.recovery_slot}",
        f"Default max new lanes: {payload.default_max_new_lanes}",
        f"close_agent hung this turn: {payload.close_hung}",
        f"Requested new lanes: {payload.requested_lanes}",
        f"Effective available slots: {payload.effective_available_slots}",
        f"Recommended new lanes now: {payload.recommended_new_lanes}",
        f"Safe to spawn requested lanes: {payload.safe_to_spawn_requested_lanes}",
        f"Live state source: {payload.live_state_source}",
        "Guidance:",
    ]
    lines.extend(f"- {item}" for item in payload.guidance)
    lines.append("Errors:")
    if payload.errors:
        lines.extend(f"- {item}" for item in payload.errors)
    else:
        lines.append("- none")
    return "\n".join(lines)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Compute safe subagent fan-out budget.")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--host-slots", type=int, help="Verified native host slots including parent.")
    parser.add_argument("--monitored", action="store_true",
                        help="Require --roster with owners and UTC observed_at (YYYY-MM-DDTHH:MM:SSZ) less than 10 minutes old.")
    children = parser.add_mutually_exclusive_group()
    children.add_argument("--open-agents", type=int, help="Retained native children.")
    children.add_argument("--roster", type=Path, help="All retained owners with owner_type native (default) or sidebar, state, UTC checkpoint and paths.")
    children.add_argument("--child-state", action="append", choices=CHILD_STATES,
                          help="Repeat for every retained native child. All consume a slot.")
    parser.add_argument("--write-path", action="append", default=[], help="Repeat per file per owner to detect duplicate claims.")
    parser.add_argument("--requested-lanes", type=int, default=DEFAULT_MAX_NEW_LANES)
    parser.add_argument("--recovery-slot", type=int, default=DEFAULT_RECOVERY_SLOT)
    parser.add_argument("--max-new-lanes", type=int, default=DEFAULT_MAX_NEW_LANES)
    parser.add_argument(
        "--close-hung",
        action="store_true",
        help="Set after a close_agent call hangs/freezes in the current turn.",
    )
    parser.add_argument("--json", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    payload = compute_budget(
        args.root.resolve(),
        host_slots=args.host_slots,
        roster=args.roster,
        monitored=args.monitored,
        open_agents=len(args.child_state) if args.child_state else args.open_agents,
        write_paths=tuple(args.write_path),
        idle_agents=args.child_state.count("idle") if args.child_state else None,
        requested_lanes=args.requested_lanes,
        recovery_slot=args.recovery_slot,
        max_new_lanes=args.max_new_lanes,
        close_hung=args.close_hung,
    )
    if args.json:
        print(json.dumps(asdict(payload), indent=2))
    else:
        print(_text(payload))
    return 0 if payload.safe_to_spawn_requested_lanes else 1


if __name__ == "__main__":
    raise SystemExit(main())
