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


DEFAULT_ROOT = Path(__file__).resolve().parents[4]
CONFIG_RELATIVE_PATH = Path(".agents/config.json")
DEFAULT_RECOVERY_SLOT = 1
DEFAULT_MAX_NEW_LANES = 2
EXPECTED_MAX_THREADS = 6
EXPECTED_MAX_DEPTH = 6
EXPECTED_MAX_WARM_SPECIALISTS = 2
CHILD_STATES = ("running", "idle", "stalled", "cleanup-failed", "unclosed")
MODEL_TIER_ORDER = ("hydrogen", "neon", "carbon")
THINKING_TIER_ORDER = ("low", "medium", "high", "xhigh")
MODEL_SUPPORTED_THINKING: dict[str, tuple[str, ...]] = {
    "carbon": ("medium", "high"),
    "neon": ("medium", "high", "xhigh"),
    "hydrogen": ("low", "medium", "high"),
}
MODEL_TIER_ALIASES = {
    "hydrogen": "hydrogen",
    "flash_lite": "hydrogen",
    "flash-lite": "hydrogen",
    "gemini-4-hydrogen": "hydrogen",
    "neon": "neon",
    "flash": "neon",
    "gemini-4-neon": "neon",
    "gemini-3.8-flash": "neon",
    "carbon": "carbon",
    "pro": "carbon",
    "gemini-4-carbon": "carbon",
}
MODEL_TIER_RANK = {tier: index + 1 for index, tier in enumerate(MODEL_TIER_ORDER)}
THINKING_TIER_RANK = {tier: index + 1 for index, tier in enumerate(THINKING_TIER_ORDER)}


def normalize_model_tier(value: str | None) -> str | None:
    if value is None:
        return None
    return MODEL_TIER_ALIASES.get(value.strip().lower())


def normalize_thinking_tier(value: str | None) -> str | None:
    if value is None:
        return None
    normalized = value.strip().lower()
    return normalized if normalized in THINKING_TIER_RANK else None


def validate_monotonic_delegation(
    parent_model: str,
    parent_thinking: str,
    child_model: str,
    child_thinking: str,
    *,
    depth: int = 1,
    child_can_delegate: bool = False,
) -> list[str]:
    """Enforce N-level 2D monotonic lattice decay across Carbon -> Neon -> Hydrogen."""
    errors: list[str] = []
    p_model = normalize_model_tier(parent_model)
    c_model = normalize_model_tier(child_model)
    p_think = normalize_thinking_tier(parent_thinking)
    c_think = normalize_thinking_tier(child_thinking)
    if p_model is None:
        errors.append(f"unknown parent_model tier: {parent_model!r}")
    if c_model is None:
        errors.append(f"unknown child_model tier: {child_model!r}")
    if p_think is None:
        errors.append(f"unknown parent_thinking tier: {parent_thinking!r}")
    if c_think is None:
        errors.append(f"unknown child_thinking tier: {child_thinking!r}")
    if depth < 1 or depth > EXPECTED_MAX_DEPTH:
        errors.append(f"delegation depth {depth} outside allowed 1..{EXPECTED_MAX_DEPTH}")
    if errors:
        return errors

    assert p_model is not None and c_model is not None
    assert p_think is not None and c_think is not None
    p_supported = MODEL_SUPPORTED_THINKING[p_model]
    c_supported = MODEL_SUPPORTED_THINKING[c_model]
    if p_think not in p_supported:
        errors.append(
            f"unsupported parent thinking for {p_model}: allowed {p_supported}, got {p_think}"
        )
    if c_think not in c_supported:
        errors.append(
            f"unsupported child thinking for {c_model}: allowed {c_supported}, got {c_think}"
        )
    if errors:
        return errors

    p_m_rank, c_m_rank = MODEL_TIER_RANK[p_model], MODEL_TIER_RANK[c_model]
    p_t_rank, c_t_rank = THINKING_TIER_RANK[p_think], THINKING_TIER_RANK[c_think]

    if c_m_rank > p_m_rank:
        errors.append(
            f"monotonic model violation: child {c_model} (rank {c_m_rank}) exceeds parent {p_model} (rank {p_m_rank})"
        )
    elif c_m_rank == p_m_rank:
        if c_t_rank > p_t_rank:
            errors.append(
                f"monotonic thinking violation on {p_model}: child {c_think} (rank {c_t_rank}) exceeds parent {p_think} (rank {p_t_rank})"
            )
        elif depth >= 2 and c_t_rank == p_t_rank:
            errors.append(
                f"non-decaying sub-orchestration at depth {depth}: ({c_model}, {c_think}) must step down from ({p_model}, {p_think})"
            )
    if c_model == "hydrogen" and child_can_delegate:
        errors.append("hydrogen is a terminal leaf tier and must not enable subagent delegation")
    return errors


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


def _load_agent_config(root: Path) -> tuple[int | None, int | None, int | None, list[str]]:
    config_path = root / CONFIG_RELATIVE_PATH
    errors: list[str] = []
    if not config_path.exists():
        return None, None, None, [f"missing config file: {config_path}"]
    try:
        data = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))["read_framework_source"](config_path)
    except Exception as exc:  # pragma: no cover - surfaced by CLI
        return None, None, None, [f"{config_path}: failed to parse JSON: {exc}"]
    agents = data.get("agents")
    if not isinstance(agents, dict):
        return None, None, None, [f"{config_path}: missing agents object"]
    max_threads = agents.get("max_threads")
    max_depth = agents.get("max_depth")
    max_warm = agents.get("max_warm_specialists")
    if not isinstance(max_threads, int):
        errors.append(f"{config_path}: agents.max_threads must be an integer")
        max_threads = None
    if not isinstance(max_depth, int):
        errors.append(f"{config_path}: agents.max_depth must be an integer")
        max_depth = None
    if not isinstance(max_warm, int):
        errors.append(f"{config_path}: agents.max_warm_specialists must be an integer")
        max_warm = None
    return max_threads, max_depth, max_warm, errors


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate roster field")
    return fields


def _read_roster(path: Path) -> tuple[int, int, list[str], list[tuple[str, str]]]:
    children = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_fields)
    if not isinstance(children, list):
        raise ValueError("expected a JSON array of child sessions")
    now = datetime.now(timezone.utc)
    owners, overdue, claims = set(), [], []
    idle = 0
    for index, item in enumerate(children):
        if not isinstance(item, dict) or item.keys() - {"owner", "state", "checkpoint", "paths"}:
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
        idle += state == "idle"
        if state == "running" or "checkpoint" in item:
            stamp = item.get("checkpoint")
            try:
                checkpoint = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            except (TypeError, ValueError):
                raise ValueError(f"expected UTC checkpoint YYYY-MM-DDTHH:MM:SSZ for {owner}") from None
            if checkpoint.isoformat().replace("+00:00", "Z") != stamp:
                raise ValueError(f"expected UTC checkpoint YYYY-MM-DDTHH:MM:SSZ for {owner}")
            if checkpoint > now:
                raise ValueError(f"future checkpoint for {owner}")
            if state == "running" and now - checkpoint >= timedelta(minutes=10):
                overdue.append(owner)
    return len(children), idle, overdue, claims


def compute_budget(
    root: Path,
    *,
    open_agents: int | None,
    requested_lanes: int,
    recovery_slot: int,
    max_new_lanes: int | None = None,
    close_hung: bool = False,
    host_slots: int | None = None,
    write_paths: tuple[str, ...] = (),
    idle_agents: int | None = None,
    roster: Path | None = None,
    parent_model: str | None = None,
    parent_thinking: str | None = None,
    child_model: str | None = None,
    child_thinking: str | None = None,
    depth: int | None = None,
    child_can_delegate: bool = False,
) -> SubagentBudget:
    max_threads, max_depth, max_warm, errors = _load_agent_config(root)
    if host_slots is not None and host_slots < 1:
        errors.append("host_slots must include at least the parent")
    overdue, claims = [], []
    if roster is not None:
        try:
            open_agents, idle_agents, overdue, claims = _read_roster(roster)
        except (OSError, ValueError) as exc:
            errors.append(f"invalid roster: {exc}")
    claims.extend(("parent/proposed", name) for name in write_paths)
    claimed: dict[Path, str] = {}
    for owner, name in claims:
        path = Path(name)
        if (path.is_absolute() or ".." in path.parts or not path.parts or not name.strip()
                or name.endswith("/") or "\x00" in name or "*" in name):
            errors.append(f"expected a repository-relative file for {owner}: {name}")
        elif path in claimed:
            errors.append(f"duplicate write claim: {path} ({claimed[path]}, {owner})")
        claimed[path] = owner
    if open_agents is not None and open_agents < 0:
        errors.append("open_agents must be >= 0")
    if idle_agents is not None and not 0 <= idle_agents <= (open_agents or 0):
        errors.append("idle count must be within the retained child count")
    if requested_lanes < 0:
        errors.append("requested_lanes must be >= 0")
    if recovery_slot < 1:
        errors.append("recovery_slot must be >= 1")
    if max_new_lanes is not None and max_new_lanes < 1:
        errors.append("max_new_lanes must be >= 1")
    if max_threads is not None and max_threads != EXPECTED_MAX_THREADS:
        errors.append(
            f"agents.max_threads constrained-host fallback default must stay {EXPECTED_MAX_THREADS}; found {max_threads}"
        )
    if max_depth is not None and max_depth != EXPECTED_MAX_DEPTH:
        errors.append(f"agents.max_depth must stay {EXPECTED_MAX_DEPTH}; found {max_depth}")
    if max_warm is not None and max_warm != EXPECTED_MAX_WARM_SPECIALISTS:
        errors.append(
            f"agents.max_warm_specialists constrained-host fallback default must stay {EXPECTED_MAX_WARM_SPECIALISTS}; found {max_warm}"
        )
    lattice_inputs = (parent_model, parent_thinking, child_model, child_thinking, depth)
    if any(item is not None for item in lattice_inputs) or child_can_delegate:
        if any(item is None for item in (parent_model, parent_thinking, child_model, child_thinking)):
            errors.append(
                "supply --parent-model, --parent-thinking, --child-model, and --child-thinking together for lattice checks"
            )
        else:
            errors.extend(
                validate_monotonic_delegation(
                    parent_model or "",
                    parent_thinking or "",
                    child_model or "",
                    child_thinking or "",
                    depth=1 if depth is None else depth,
                    child_can_delegate=child_can_delegate,
                )
            )

    configured_threads = max_threads if isinstance(max_threads, int) else 0
    # Hardware-elastic scaling: verified --host-slots controls real capacity (10, 20, 50, 100+
    # disjoint cloud-backed lanes); config max_threads is strictly the constrained-host fallback
    # default when host_slots is unverified, never an upper ceiling on capable workstations.
    limit = host_slots if host_slots is not None else configured_threads
    effective_available = max(0, limit - recovery_slot - (open_agents or 0))
    if close_hung or errors:
        effective_available = 0
    verified = host_slots is not None and open_agents is not None
    wave_cap = (
        max_new_lanes
        if max_new_lanes is not None
        else (effective_available if verified else DEFAULT_MAX_NEW_LANES)
    )
    recommended = min(max(requested_lanes, 0), max(wave_cap, 0), effective_available)
    safe = verified and requested_lanes <= recommended and not errors and not close_hung
    guidance = [
        "Scale elastically with verified --host-slots (10/20/50/100+ disjoint cloud-backed lanes); .agents/config.json max_threads=6 and max_warm_specialists=2 are constrained-host fallback defaults only, while max_depth=6 remains the monotonic Carbon -> Neon -> Hydrogen depth ceiling.",
        "Reserve one thread for recovery, synthesis, or governor-style follow-up.",
        "Request independent disjoint lanes up to verified host capacity; two is only the unverified CLI fallback.",
        "Inspect active/warm subagents first and reuse warm Carbon/Neon domain specialists (constrained-host fallback default <= 2; scale intentionally with verified RAM/disk headroom) via append-only tail messages before spawning.",
        "Sequentially dispose one-shot terminal leaves on handoff and drain warm specialists + branched workspaces at wave end to protect RAM and disk.",
        "Preserve hard hardware-stability locks regardless of parallel agent count: single-browser lock, single-compile lock, and capped heavy test runners.",
        "If close_agent hangs once in a turn, stop close/spawn attempts and continue locally.",
        "If a child returns too much output, ask it for a compact handoff instead of re-waiting.",
    ]
    idle_candidates = idle_agents
    if close_hung or errors:
        idle_candidates = 0
    elif idle_agents:
        if idle_agents > EXPECTED_MAX_WARM_SPECIALISTS:
            if host_slots is None or host_slots <= configured_threads:
                guidance.insert(
                    0,
                    f"Constrained-host warm-pool fallback exceeded ({idle_agents} idle > {EXPECTED_MAX_WARM_SPECIALISTS}). Sequentially dispose excess idle subagents to reclaim RAM, slots, and disk workspaces.",
                )
            else:
                guidance.insert(
                    0,
                    f"Retaining {idle_agents} warm specialists above constrained-host default ({EXPECTED_MAX_WARM_SPECIALISTS}); keep retained pools intentional within live RAM/disk headroom and drain on wave completion.",
                )
        guidance.insert(0, f"Check {idle_agents} idle session(s) for reusable ownership before spawning. Idle sessions still occupy slots.")
    if overdue:
        guidance.insert(0, f"Check live state and request a compact update from {', '.join(overdue)}. Retain slots and ownership.")
    if not verified:
        guidance.insert(0, "Estimate only. Supply verified --host-slots and --open-agents, child states or a roster before dispatch.")
    return SubagentBudget(
        host_slots=host_slots,
        idle_candidates=idle_candidates,
        overdue_owners=overdue,
        max_threads=configured_threads,
        max_depth=max_depth if isinstance(max_depth, int) else 0,
        open_agents=open_agents,
        recovery_slot=recovery_slot,
        requested_lanes=max(requested_lanes, 0),
        default_max_new_lanes=max_new_lanes if max_new_lanes is not None else DEFAULT_MAX_NEW_LANES,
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
        f"Constrained-host fallback defaults: max_threads={payload.max_threads}, max_depth={payload.max_depth} (depth ceiling)",
        f"Host slots including parent: {payload.host_slots if payload.host_slots is not None else 'unknown'}",
        f"Open agents supplied: {payload.open_agents}",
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
    parser.add_argument("--host-slots", type=int, help="Verified total host slots including parent.")
    children = parser.add_mutually_exclusive_group()
    children.add_argument("--open-agents", type=int)
    children.add_argument("--roster", type=Path, help="Local JSON array of retained owners, states, UTC checkpoints and paths.")
    children.add_argument("--child-state", action="append", choices=CHILD_STATES,
                          help="Repeat for every retained child. All consume a slot.")
    parser.add_argument("--write-path", action="append", default=[], help="Repeat per file per owner to detect duplicate claims.")
    parser.add_argument("--requested-lanes", type=int, default=DEFAULT_MAX_NEW_LANES)
    parser.add_argument("--recovery-slot", type=int, default=DEFAULT_RECOVERY_SLOT)
    parser.add_argument(
        "--max-new-lanes",
        type=int,
        default=None,
        help="Optional per-wave dispatch cap. Omit on verified hosts to scale elastically with --host-slots.",
    )
    parser.add_argument(
        "--close-hung",
        action="store_true",
        help="Set after a close_agent call hangs/freezes in the current turn.",
    )
    parser.add_argument("--parent-model", help="Parent model tier (carbon, neon, hydrogen or host alias).")
    parser.add_argument("--parent-thinking", help="Parent thinking tier (xhigh, high, medium, low).")
    parser.add_argument("--child-model", help="Proposed child model tier (carbon, neon, hydrogen or host alias).")
    parser.add_argument("--child-thinking", help="Proposed child thinking tier (xhigh, high, medium, low).")
    parser.add_argument("--depth", type=int, help="Proposed hop depth (1..6).")
    parser.add_argument(
        "--child-can-delegate",
        action="store_true",
        help="Set when the proposed child retains subagent delegation tools.",
    )
    parser.add_argument("--json", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    payload = compute_budget(
        args.root.resolve(),
        host_slots=args.host_slots,
        roster=args.roster,
        open_agents=len(args.child_state) if args.child_state else args.open_agents,
        write_paths=tuple(args.write_path),
        idle_agents=args.child_state.count("idle") if args.child_state else None,
        requested_lanes=args.requested_lanes,
        recovery_slot=args.recovery_slot,
        max_new_lanes=args.max_new_lanes,
        close_hung=args.close_hung,
        parent_model=args.parent_model,
        parent_thinking=args.parent_thinking,
        child_model=args.child_model,
        child_thinking=args.child_thinking,
        depth=args.depth,
        child_can_delegate=args.child_can_delegate,
    )
    if args.json:
        print(json.dumps(asdict(payload), indent=2))
    else:
        print(_text(payload))
    return 0 if payload.safe_to_spawn_requested_lanes else 1


if __name__ == "__main__":
    raise SystemExit(main())
