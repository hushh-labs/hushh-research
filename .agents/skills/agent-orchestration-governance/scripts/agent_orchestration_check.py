#!/usr/bin/env python3
"""Validate repo-scoped Codex agent orchestration surfaces."""

from __future__ import annotations

import runpy

import argparse
import json
import re
import sys
from pathlib import Path



DEFAULT_ROOT = Path(__file__).resolve().parents[4]
CONFIG_RELATIVE_PATH = Path(".agents/config.json")
AGENTS_RELATIVE_PATH = Path(".agents/subagents")
SKILLS_RELATIVE_PATH = Path(".agents/skills")
WORKFLOWS_RELATIVE_PATH = Path(".agents/workflows")
DELEGATION_ROUTER_RELATIVE_PATH = Path(
    ".agents/skills/agent-orchestration-governance/scripts/delegation_router.py"
)
DELEGATION_CONTRACT_RELATIVE_PATH = Path(
    ".agents/skills/agent-orchestration-governance/references/delegation-contract.md"
)
SUBAGENT_BUDGET_RELATIVE_PATH = Path(
    ".agents/skills/agent-orchestration-governance/scripts/subagent_budget.py"
)
CODING_AGENT_MCP_RELATIVE_PATH = Path("docs/operations/coding-agent-mcp.md")
BACTERIAL_ARCHITECTURE_RELATIVE_PATH = Path(
    "docs/architecture/engineering-principles.md"
)
CODE_PERSONA_RELATIVE_PATH = Path(
    "docs/development/engineering-principles.md"
)
SKILL_CONTRACT_RELATIVE_PATH = Path(
    ".agents/skills/skill-authoring/references/skill-contract.md"
)

EXPECTED_AGENTS = {
    "local_model_judge",
    "analytics_observability_architect",
    "governor",
    "reviewer",
    "repo_operator",
    "rca_investigator",
    "data_model_architect",
    "frontend_architect",
    "backend_architect",
    "mobile_native_architect",
    "product_docs_architect",
    "security_consent_auditor",
    "voice_systems_architect",
    # Wave 2 -- the per-domain principal lanes for the Private Agent platform,
    # added alongside the north star. Same contract as wave 1: read-only,
    # advisory-only, thin Markdown with shared craft left in AGENTS.md.
    "chief_systems_architect",
    "ai_platform_engineer",
    "cloud_platform_engineer",
    "site_reliability_engineer",
    "validation_simulation_engineer",
    "documentation_architect",
}
REQUIRED_KEYS = {"name", "description", "developer_instructions", "sandbox_mode"}
READ_ONLY_BASELINE = EXPECTED_AGENTS
ALLOWED_REASONING_EFFORTS = {"high", "xhigh"}
DEVELOPER_INSTRUCTIONS_MAX_LINES = 48
DEVELOPER_INSTRUCTIONS_MAX_CHARS = 3000
NICKNAME_RE = re.compile(r"^[A-Za-z0-9 _-]+$")
SKILL_BLOCK_HEADER = "Use these repo-local skills when they fit the lane:"
GOVERNOR_AUTHORITY_RULE = "only you may produce final merge, deploy, or plan recommendations"
NON_GOVERNOR_AUTHORITY_RULE = "You are advisory-only. Do not self-authorize merge, deploy, release, or governance decisions."
PRINCIPAL_CRAFT_RULE = "Apply the repo-wide Principal Craft Kernel"
BACTERIAL_ARCHITECTURE_RULE = "Bacterial Software Architecture Gate from AGENTS.md"
DISALLOWED_CRAFT_DUPLICATION_TOKENS = [
    "Project-Wide Principal Craft Kernel",
    "Operate as a principal-level software engineer",
    "Optimize in this order:",
    "Engineering style:",
    "Calibration standards:",
    "Margaret Hamilton",
    "Grace Hopper",
    "Barbara Liskov",
    "Leslie Lamport",
    "John Carmack",
    "Steve Jobs",
    "Project-Wide Bacterial Software Architecture Gate",
    "A gene is the smallest useful capability",
    "A eukaryotic monorepo backbone",
]
TRUTH_FIRST_HEADER = "Truth-first protocol:"
TRUTH_FIRST_TOKENS = [
    "already_exists",
    "partially_exists",
    "missing",
    "future_state_only",
    "wrong_direction",
    "needs_verification",
    "claim_inspected",
    "classification",
    "evidence_checked",
    "current_repo_truth",
    "real_gap",
    "suggested_boundary",
    "risk_if_prompt_is_accepted_blindly",
    "scope_covered",
    "inspected_surfaces",
    "assumptions",
    "validations_run",
    "unresolved_risks",
]
STALE_DELEGATION_AUTHORIZATION_TOKENS = [
    "The user has explicitly allowed delegation or the active workflow has an approved delegation step.",
    "The user asked for information only and did not authorize delegation.",
]


def missing_markers(text: str, markers: list[str]) -> list[str]:
    return [marker for marker in markers if marker not in text]


def load_source(path: Path) -> dict:
    try:
        return runpy.run_path(str(Path(__file__).resolve().parents[4] / ".agents/skills/agent-orchestration-governance/scripts/framework_source_boundary.py"))["read_framework_source"](path)
    except Exception as exc:  # pragma: no cover - surfaced directly to CLI
        raise ValueError(f"{path}: failed to parse framework source: {exc}") from exc


def load_skill_ids(root: Path) -> set[str]:
    skill_ids: set[str] = set()
    for manifest_path in (root / SKILLS_RELATIVE_PATH).glob("*/skill.json"):
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception as exc:  # pragma: no cover - surfaced directly to CLI
            raise ValueError(f"{manifest_path}: failed to parse JSON: {exc}") from exc
        skill_id = manifest.get("id")
        if isinstance(skill_id, str) and skill_id:
            skill_ids.add(skill_id)
    return skill_ids


def validate_config(root: Path, errors: list[str]) -> None:
    config_path = root / CONFIG_RELATIVE_PATH
    if not config_path.exists():
        errors.append(f"missing config file: {config_path}")
        return
    config = load_source(config_path)
    agents = config.get("agents")
    if not isinstance(agents, dict):
        errors.append(f"{config_path}: missing [agents] table")
        return
    if agents.get("max_threads") != 6:
        errors.append(
            f"{config_path}: agents.max_threads constrained-host fallback default must equal 6"
        )
    if agents.get("max_depth") != 6:
        errors.append(f"{config_path}: agents.max_depth must equal 6")
    if agents.get("max_warm_specialists") != 2:
        errors.append(
            f"{config_path}: agents.max_warm_specialists constrained-host fallback default must equal 2"
        )
    if agents.get("model_tier_order") != ["hydrogen", "neon", "carbon"]:
        errors.append(
            f"{config_path}: agents.model_tier_order must equal ['hydrogen', 'neon', 'carbon']"
        )
    if agents.get("thinking_tier_order") != ["low", "medium", "high", "xhigh"]:
        errors.append(
            f"{config_path}: agents.thinking_tier_order must equal ['low', 'medium', 'high', 'xhigh']"
        )
    expected_supported = {
        "carbon": ["medium", "high"],
        "neon": ["medium", "high", "xhigh"],
        "hydrogen": ["low", "medium", "high"],
    }
    if agents.get("model_supported_thinking") != expected_supported:
        errors.append(
            f"{config_path}: agents.model_supported_thinking must equal {expected_supported}"
        )
    if agents.get("monotonic_lattice_decay") is not True:
        errors.append(f"{config_path}: agents.monotonic_lattice_decay must equal true")


def validate_delegation_router(root: Path, errors: list[str]) -> None:
    router_path = root / DELEGATION_ROUTER_RELATIVE_PATH
    if not router_path.exists():
        errors.append(f"missing delegation router: {router_path}")
        return
    router_text = router_path.read_text(encoding="utf-8")
    required_markers = [
        "auto_spawn_authorized",
        "parent_authority",
        "default_reasoning_effort",
        "recommended_model_tier",
        "lattice_policy",
        "repo_global_auto_spawn",
        "repo_intent_lane_match",
        "phase",
    ]
    for marker in required_markers:
        if marker not in router_text:
            errors.append(f"{router_path}: delegation router missing marker '{marker}'")


def validate_delegation_contract(root: Path, errors: list[str]) -> None:
    contract_path = root / DELEGATION_CONTRACT_RELATIVE_PATH
    if not contract_path.exists():
        errors.append(f"missing delegation contract: {contract_path}")
        return
    contract_text = contract_path.read_text(encoding="utf-8")
    for token in STALE_DELEGATION_AUTHORIZATION_TOKENS:
        if token in contract_text:
            errors.append(
                f"{contract_path}: stale delegation authorization wording conflicts with repo-global read-only evidence policy"
            )
    required_markers = [
        "repo-global read-only evidence policy",
        "Pre-Authorized Evidence Lanes",
        "Final authority stays with the parent session or `governor`",
    ]
    for marker in required_markers:
        if marker not in contract_text:
            errors.append(f"{contract_path}: delegation contract missing marker '{marker}'")


def validate_subagent_budget_policy(root: Path, errors: list[str]) -> None:
    budget_path = root / SUBAGENT_BUDGET_RELATIVE_PATH
    if not budget_path.exists():
        errors.append(f"missing subagent budget tool: {budget_path}")
        return
    budget_text = budget_path.read_text(encoding="utf-8")
    required_budget_markers = [
        "DEFAULT_RECOVERY_SLOT = 1",
        "DEFAULT_MAX_NEW_LANES = 2",
        "EXPECTED_MAX_THREADS = 6",
        "EXPECTED_MAX_DEPTH = 6",
        "EXPECTED_MAX_WARM_SPECIALISTS = 2",
        "MODEL_TIER_ORDER = (\"hydrogen\", \"neon\", \"carbon\")",
        "THINKING_TIER_ORDER = (\"low\", \"medium\", \"high\", \"xhigh\")",
        "MODEL_SUPPORTED_THINKING",
        "validate_monotonic_delegation",
        "live host state is not exposed",
        "close_hung",
    ]
    for marker in required_budget_markers:
        if marker not in budget_text:
            errors.append(f"{budget_path}: subagent budget tool missing marker '{marker}'")

    contract_path = root / DELEGATION_CONTRACT_RELATIVE_PATH
    coding_agent_mcp_path = root / CODING_AGENT_MCP_RELATIVE_PATH
    doc_markers = [
        "effective-spawn budget",
        "reserve one thread",
        "two read-only evidence lanes",
        "close stale child threads sequentially",
        "close freeze circuit breaker",
    ]
    for path in [contract_path, coding_agent_mcp_path]:
        if not path.exists():
            errors.append(f"missing subagent budget policy doc: {path}")
            continue
        text = path.read_text(encoding="utf-8")
        for marker in doc_markers:
            if marker not in text:
                errors.append(f"{path}: subagent budget policy missing marker '{marker}'")


def parse_skill_block(path: Path, instructions: str, errors: list[str]) -> list[str]:
    match = re.search(
        rf"{re.escape(SKILL_BLOCK_HEADER)}\n(?P<block>(?:- [^\n]+\n)+)",
        instructions,
    )
    if not match:
        errors.append(f"{path}: developer_instructions must include the standardized skill block header")
        return []

    block = match.group("block").strip().splitlines()
    skills = []
    for line in block:
        if not line.startswith("- "):
            errors.append(f"{path}: malformed skill line in developer_instructions: {line}")
            continue
        skills.append(line[2:].strip())
    return skills


def validate_agent_file(path: Path, skill_ids: set[str], seen_names: set[str], errors: list[str]) -> None:
    agent = load_source(path)
    missing = sorted(REQUIRED_KEYS - agent.keys())
    if missing:
        errors.append(f"{path}: missing required keys: {', '.join(missing)}")
        return

    name = agent["name"]
    if not isinstance(name, str) or not name:
        errors.append(f"{path}: name must be a non-empty string")
        return
    description = agent["description"]
    if not isinstance(description, str) or not description.strip():
        errors.append(f"{path}: description must be a non-empty string")
    instructions = agent["developer_instructions"]
    if not isinstance(instructions, str) or not instructions.strip():
        errors.append(f"{path}: developer_instructions must be a non-empty string")
        return
    instruction_lines = len(instructions.splitlines())
    if instruction_lines > DEVELOPER_INSTRUCTIONS_MAX_LINES:
        errors.append(
            f"{path}: developer_instructions too long: {instruction_lines} lines > {DEVELOPER_INSTRUCTIONS_MAX_LINES}; keep agent Markdown thin and move shared craft to AGENTS.md"
        )
    instruction_chars = len(instructions)
    if instruction_chars > DEVELOPER_INSTRUCTIONS_MAX_CHARS:
        errors.append(
            f"{path}: developer_instructions too long: {instruction_chars} chars > {DEVELOPER_INSTRUCTIONS_MAX_CHARS}; keep agent Markdown thin and move shared craft to AGENTS.md"
        )
    for token in DISALLOWED_CRAFT_DUPLICATION_TOKENS:
        if token in instructions:
            errors.append(
                f"{path}: developer_instructions duplicates Principal Craft Kernel text `{token}`; use the AGENTS.md inheritance hook instead"
            )
    sandbox_mode = agent["sandbox_mode"]
    if not isinstance(sandbox_mode, str) or not sandbox_mode.strip():
        errors.append(f"{path}: sandbox_mode must be a non-empty string")
        return
    reasoning_effort = agent.get("default_reasoning_effort")
    if name in EXPECTED_AGENTS:
        if reasoning_effort not in ALLOWED_REASONING_EFFORTS:
            errors.append(
                f"{path}: baseline agents must set default_reasoning_effort to high or xhigh"
            )

    if path.stem != name:
        errors.append(f"{path}: filename stem must match name '{name}'")

    if name in seen_names:
        errors.append(f"{path}: duplicate agent name '{name}'")
    seen_names.add(name)

    if sandbox_mode != "read-only" and name in READ_ONLY_BASELINE:
        errors.append(f"{path}: wave-1 baseline agent '{name}' must use sandbox_mode = \"read-only\"")

    referenced_skills = parse_skill_block(path, instructions, errors)
    for skill_id in referenced_skills:
        if skill_id not in skill_ids:
            errors.append(f"{path}: referenced repo-local skill does not exist: {skill_id}")

    if TRUTH_FIRST_HEADER not in instructions:
        errors.append(f"{path}: missing truth-first protocol block")
    for token in TRUTH_FIRST_TOKENS:
        if token not in instructions:
            errors.append(f"{path}: truth-first protocol missing token '{token}'")
    if name in EXPECTED_AGENTS and PRINCIPAL_CRAFT_RULE not in instructions:
        errors.append(f"{path}: missing Principal Craft Kernel inheritance hook")
    if name in EXPECTED_AGENTS and BACTERIAL_ARCHITECTURE_RULE not in instructions:
        errors.append(f"{path}: missing Bacterial Software Architecture inheritance hook")

    instructions_lower = instructions.lower()
    if name == "governor":
        if GOVERNOR_AUTHORITY_RULE not in instructions_lower:
            errors.append(f"{path}: governor must explicitly contain the final-authority rule")
    else:
        if NON_GOVERNOR_AUTHORITY_RULE not in instructions:
            errors.append(f"{path}: non-governor baseline agents must explicitly contain the advisory-only rule")

    nicknames = agent.get("nickname_candidates")
    if nicknames is not None:
        if not isinstance(nicknames, list) or not nicknames:
            errors.append(f"{path}: nickname_candidates must be a non-empty list when present")
        else:
            if len(set(nicknames)) != len(nicknames):
                errors.append(f"{path}: nickname_candidates must be unique")
            for nickname in nicknames:
                if not isinstance(nickname, str) or not NICKNAME_RE.fullmatch(nickname):
                    errors.append(f"{path}: invalid nickname '{nickname}'")


def validate_platform_agent_sources(root: Path, errors: list[str]) -> None:
    import runpy
    boundary = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))
    boundary["validate_platform_agent_sources"](root, errors)


def validate_canonical_framework(root: Path, errors: list[str]) -> None:
    import runpy
    boundary = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))
    boundary["validate_canonical_framework"](root, errors)


def validate_source_confinement(root: Path, errors: list[str]) -> None:
    import runpy
    boundary = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))
    boundary["validate_source_confinement"](root, errors)


def validate_agents(root: Path, errors: list[str]) -> None:
    validate_platform_agent_sources(root, errors)
    agents_dir = root / AGENTS_RELATIVE_PATH
    if not agents_dir.exists():
        errors.append(f"missing agents directory: {agents_dir}")
        return
    files = sorted(agents_dir.glob("*.md"))
    if not files:
        errors.append(f"{agents_dir}: no custom agent files found")
        return

    skill_ids = load_skill_ids(root)
    seen_names: set[str] = set()
    for path in files:
        validate_agent_file(path, skill_ids, seen_names, errors)

    missing_expected = sorted(EXPECTED_AGENTS - seen_names)
    if missing_expected:
        errors.append(
            f"{agents_dir}: missing required baseline agents: {', '.join(missing_expected)}"
        )
    extra_agents = sorted(seen_names - EXPECTED_AGENTS)
    if extra_agents:
        errors.append(
            f"{agents_dir}: unexpected repo-scoped agents outside the curated wave-1 baseline: {', '.join(extra_agents)}"
        )


def validate_bacterial_architecture_contract(root: Path, errors: list[str]) -> None:
    agents_path = root / "AGENTS.md"
    doctrine_path = root / BACTERIAL_ARCHITECTURE_RELATIVE_PATH
    persona_path = root / CODE_PERSONA_RELATIVE_PATH
    skill_contract_path = root / SKILL_CONTRACT_RELATIVE_PATH
    if not doctrine_path.exists():
        errors.append(f"missing bacterial architecture doctrine: {doctrine_path}")
        return
    if not agents_path.exists():
        errors.append(f"missing root agent contract: {agents_path}")
        return

    import runpy
    try:
        agents_text = runpy.run_path(str(root / "scripts/ops/audit_agents_md_alignment.py"))["load_operating_contract"](root)
    except ValueError as error:
        errors.append(str(error))
        return
    doctrine_text = doctrine_path.read_text(encoding="utf-8")
    for marker in [
        "Project-Wide Bacterial Software Architecture Gate",
        BACTERIAL_ARCHITECTURE_RELATIVE_PATH.as_posix(),
        "`gene`",
        "`operon`",
        "`organ`",
        "Preserve every working output",
        "staged ratchet",
    ]:
        if marker not in agents_text:
            errors.append(f"{agents_path}: bacterial architecture gate missing marker '{marker}'")
    for marker in [
        "## Three Scales",
        "### Gene",
        "### Operon",
        "### Organ",
        "## Compatibility-Preserving Retrofit",
        "Working behavior is the baseline",
        "What This Rule Does Not Mean",
    ]:
        if marker not in doctrine_text:
            errors.append(f"{doctrine_path}: bacterial architecture doctrine missing marker '{marker}'")

    linked_contracts = {
        persona_path: [
            "Bacterial Engineering Instinct",
            BACTERIAL_ARCHITECTURE_RELATIVE_PATH.relative_to("docs").as_posix(),
            "Every line must earn its cost",
            "could someone “yoink”",
            "`gene`",
            "`operon`",
            "`organ`",
            "Copy-pasteability is a portability test",
        ],
        skill_contract_path: [
            "Bacterial Software Architecture Gate",
            "small, modular, and self-contained",
            "preserving canonical authority",
        ],
    }
    for path, markers in linked_contracts.items():
        if not path.exists():
            errors.append(f"missing bacterial architecture linked contract: {path}")
            continue
        text = path.read_text(encoding="utf-8")
        for marker in markers:
            if marker not in text:
                errors.append(f"{path}: bacterial architecture inheritance missing marker '{marker}'")


def run_self_test() -> list[str]:
    failures: list[str] = []
    import runpy
    import tempfile
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        for host in (".codex", ".claude"):
            directory = root / host / "agents"
            directory.mkdir(parents=True)
            (directory / "duplicate.toml").write_text('name = "duplicate"\n')
        errors: list[str] = []
        validate_platform_agent_sources(root, errors)
        if len(errors) != 2:
            failures.append("vendor roots must be rejected even when they contain only discovery entries")
    boundary = runpy.run_path(str(Path(__file__).with_name("framework_source_boundary.py")))
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        (root / ".agents").mkdir()
        external = root / "external.json"
        external.write_text('{"agents": {"max_threads": 6, "max_depth": 6}}')
        (root / ".agents/config.json").symlink_to(external)
        errors = []
        boundary["validate_source_confinement"](root, errors)
        if not any("config.json" in error for error in errors):
            failures.append("canonical JSON configuration must not escape .agents")
        role = root / "role.md"
        role.write_text('---\n{"name": "fixture"}\n---\nRole instructions.\n')
        if boundary["read_framework_source"](role) != {"name": "fixture", "developer_instructions": "Role instructions.\n"}:
            failures.append("Markdown role metadata and exact instruction body must be preserved")
        for text in ('---\n{"name":"a","name":"b"}\n---\nbody',
                     '---\n{"developer_instructions":"hidden"}\n---\nbody',
                     '---\n[]\n---\nbody', 'name = "legacy"'):
            role.write_text(text)
            try:
                boundary["read_framework_source"](role)
            except ValueError:
                continue
            failures.append("malformed or ambiguous role metadata must be refused")
    paths = ["app/CLAUDE.md", "pkg/.codex/agents/a.toml", "pkg/AGENTS.md", ".agents/README.md"]
    if boundary["nested_vendor_sources"](paths) != ["app/CLAUDE.md", "pkg/.codex/agents/a.toml"]:
        failures.append("nested tracked vendor sources must be rejected without rejecting canonical instructions")
    agent_markers = [PRINCIPAL_CRAFT_RULE, BACTERIAL_ARCHITECTURE_RULE]
    complete_agent = "; ".join(agent_markers)
    if missing_markers(complete_agent, agent_markers):
        failures.append("complete agent fixture should pass inheritance validation")
    without_bacterial = complete_agent.replace(BACTERIAL_ARCHITECTURE_RULE, "")
    if missing_markers(without_bacterial, agent_markers) != [BACTERIAL_ARCHITECTURE_RULE]:
        failures.append("agent inheritance removal fixture should fail on the bacterial hook")

    skill_markers = [
        "Bacterial Software Architecture Gate",
        "small, modular, and self-contained",
        "preserving canonical authority",
    ]
    complete_skill = (
        "Every skill inherits the Bacterial Software Architecture Gate from AGENTS.md: "
        "keep procedures small, modular, and self-contained while preserving canonical authority."
    )
    if missing_markers(complete_skill, skill_markers):
        failures.append("complete skill fixture should pass inheritance validation")
    for marker in skill_markers:
        if missing_markers(complete_skill.replace(marker, ""), skill_markers) != [marker]:
            failures.append(f"skill inheritance removal fixture should fail on {marker!r}")
    load_contract = runpy.run_path(str(DEFAULT_ROOT / "scripts/ops/audit_agents_md_alignment.py"))["load_operating_contract"]
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        (root / ".agents").mkdir()
        (root / "AGENTS.md").write_text("Read `.agents/instructions.md` before acting.\n")
        source = root / ".agents/instructions.md"
        source.write_text("Binding fixture contract.\n")
        if load_contract(root) != "Binding fixture contract.\n":
            failures.append("root pointer must load its canonical operating contract")
        source.unlink()
        try:
            load_contract(root)
        except ValueError:
            pass
        else:
            failures.append("a missing canonical operating contract must be rejected")
        source.write_text("Binding fixture contract.\n")
        (root / "AGENTS.md").write_text("A different instruction set.\n")
        try:
            load_contract(root)
        except ValueError:
            pass
        else:
            failures.append("a root entrypoint bypass must be rejected")
    budget_mod = runpy.run_path(str(Path(__file__).with_name("subagent_budget.py")))
    check_lattice = budget_mod["validate_monotonic_delegation"]
    if check_lattice("carbon", "high", "neon", "xhigh", depth=1, child_can_delegate=True):
        failures.append("Carbon(high) -> Neon(xhigh) cross-tier step-down at depth 1 must pass")
    if check_lattice("neon", "xhigh", "neon", "high", depth=2, child_can_delegate=True):
        failures.append("Neon(xhigh) -> Neon(high) at depth 2 must pass strict step-down validation")
    if check_lattice("neon", "medium", "hydrogen", "low", depth=3, child_can_delegate=False):
        failures.append("Neon(medium) -> Hydrogen(low) terminal leaf at depth 3 must pass")
    if check_lattice("neon", "medium", "hydrogen", "high", depth=3, child_can_delegate=False):
        failures.append("Neon(medium) -> Hydrogen(high) cross-tier terminal leaf at depth 3 must pass")
    if not check_lattice("carbon", "xhigh", "neon", "high", depth=1):
        failures.append("Carbon(xhigh) must fail because Carbon supports medium and high only")
    if not check_lattice("neon", "high", "neon", "low", depth=2):
        failures.append("Neon(low) must fail because Neon supports medium, high, and xhigh only")
    if not check_lattice("neon", "medium", "hydrogen", "xhigh", depth=2):
        failures.append("Hydrogen(xhigh) must fail because Hydrogen supports low, medium, and high only")
    if not check_lattice("neon", "medium", "carbon", "medium", depth=1):
        failures.append("Neon -> Carbon upward model escalation must fail")
    if not check_lattice("neon", "medium", "neon", "high", depth=1):
        failures.append("Neon(medium) -> Neon(high) upward thinking escalation must fail")
    if not check_lattice("neon", "medium", "neon", "medium", depth=2):
        failures.append("non-decaying equal coordinate at depth >= 2 must fail")
    if not check_lattice("neon", "medium", "hydrogen", "low", depth=2, child_can_delegate=True):
        failures.append("Hydrogen with subagent delegation enabled must fail terminal-leaf check")
    compute_budget = budget_mod["compute_budget"]
    elastic_24 = compute_budget(
        DEFAULT_ROOT,
        host_slots=24,
        open_agents=2,
        requested_lanes=20,
        recovery_slot=1,
    )
    if (
        not elastic_24.safe_to_spawn_requested_lanes
        or elastic_24.effective_available_slots != 21
        or elastic_24.recommended_new_lanes != 20
    ):
        failures.append(
            "verified capable hosts (host_slots=24) must scale elastically above fallback max_threads=6"
        )
    elastic_100 = compute_budget(
        DEFAULT_ROOT,
        host_slots=100,
        open_agents=0,
        requested_lanes=64,
        recovery_slot=1,
    )
    if (
        not elastic_100.safe_to_spawn_requested_lanes
        or elastic_100.effective_available_slots != 99
        or elastic_100.recommended_new_lanes != 64
    ):
        failures.append(
            "verified high-headroom hosts (host_slots=100) must allow 64+ disjoint lanes without static clamping"
        )
    unverified_fallback = compute_budget(
        DEFAULT_ROOT,
        host_slots=None,
        open_agents=None,
        requested_lanes=2,
        recovery_slot=1,
    )
    if (
        unverified_fallback.safe_to_spawn_requested_lanes
        or unverified_fallback.effective_available_slots != 5
        or unverified_fallback.recommended_new_lanes != 2
    ):
        failures.append(
            "unverified hosts must still fall back conservatively to constrained-host defaults (max_threads=6, 2 lanes estimate)"
        )
    return failures


def validate_delegation_policies(root: Path, errors: list[str]) -> None:
    workflow_dir = root / WORKFLOWS_RELATIVE_PATH
    if not workflow_dir.exists():
        errors.append(f"missing workflows directory: {workflow_dir}")
        return
    for path in sorted(workflow_dir.glob("*/workflow.json")):
        try:
            workflow = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:  # pragma: no cover - surfaced directly to CLI
            errors.append(f"{path}: failed to parse JSON: {exc}")
            continue
        policy = workflow.get("delegation_policy")
        if not isinstance(policy, dict):
            continue
        if policy.get("auto_spawn_read_only_evidence_lanes") is not True:
            errors.append(f"{path}: delegation_policy must explicitly enable read-only evidence lanes")
        expected_router = DELEGATION_ROUTER_RELATIVE_PATH.as_posix()
        if policy.get("router") != expected_router:
            errors.append(f"{path}: delegation_policy.router must point to {expected_router}")
        phase_checkpoints = policy.get("phase_checkpoints")
        if phase_checkpoints != ["start", "mid"]:
            errors.append(f"{path}: delegation_policy.phase_checkpoints must equal ['start', 'mid']")
        lanes = policy.get("lanes")
        if not isinstance(lanes, dict) or not lanes:
            errors.append(f"{path}: delegation_policy.lanes must be a non-empty object")
            continue
        if "writer_lane_exception" in lanes:
            errors.append(f"{path}: writer_lane_exception must not be nested inside delegation_policy.lanes")
        for lane_name, lane in lanes.items():
            if not isinstance(lane, dict):
                errors.append(f"{path}: delegation lane '{lane_name}' must be an object")
                continue
            agent = lane.get("agent")
            effort = lane.get("reasoning_effort")
            if agent not in EXPECTED_AGENTS:
                errors.append(f"{path}: delegation lane '{lane_name}' references unknown agent '{agent}'")
            if effort not in ALLOWED_REASONING_EFFORTS:
                errors.append(f"{path}: delegation lane '{lane_name}' must use high or xhigh reasoning")
        writer_exception = policy.get("writer_lane_exception")
        if writer_exception is not None:
            if workflow.get("id") != "pr-governance-review":
                errors.append(f"{path}: writer_lane_exception is only allowed for pr-governance-review")
            if not isinstance(writer_exception, dict):
                errors.append(f"{path}: writer_lane_exception must be an object")
                continue
            if "agent" in writer_exception:
                errors.append(f"{path}: writer_lane_exception must not reference a repo-scoped agent")
            if writer_exception.get("scope") != "pr-governance-review":
                errors.append(f"{path}: writer_lane_exception.scope must equal pr-governance-review")
            if writer_exception.get("executor") != "workflow-local-pr-train-worker":
                errors.append(f"{path}: writer_lane_exception.executor must be workflow-local-pr-train-worker")
            allowed_actions = set(writer_exception.get("allowed_actions") or [])
            required_actions = {
                "edit_standardized_maintainer_comment",
                "post_standardized_maintainer_comment",
                "request_changes",
                "close_superseded_pr",
                "acknowledge_harvest",
                "enqueue_exact_head_queue_candidate",
            }
            if not required_actions <= allowed_actions:
                missing = ", ".join(sorted(required_actions - allowed_actions))
                errors.append(f"{path}: writer_lane_exception.allowed_actions missing {missing}")
            required_gates = set(writer_exception.get("required_gates") or [])
            for gate in {
                "operator_approved_train_set",
                "exact_head_sha",
                "green_ci_status_gate",
                "clean_mergeability",
                "no_hard_collision_edge",
                "comment_and_report_contract",
            }:
                if gate not in required_gates:
                    errors.append(f"{path}: writer_lane_exception.required_gates missing {gate}")
            forbidden_actions = set(writer_exception.get("forbidden_actions") or [])
            for action in {"branch_switching", "commits", "pushes", "code_patches", "secrets", "deploys", "direct_merge_to_main"}:
                if action not in forbidden_actions:
                    errors.append(f"{path}: writer_lane_exception.forbidden_actions missing {action}")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Validate repo-scoped Codex agent orchestration surfaces.")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT, help="repo root to validate")
    parser.add_argument("--self-test", action="store_true", help="exercise inheritance-removal fixtures")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.self_test:
        failures = run_self_test()
        if failures:
            for failure in failures:
                print(f"ERROR: {failure}", file=sys.stderr)
            return 1
        print("Agent orchestration inheritance self-test passed.")
        return 0
    root = args.root.resolve()
    errors: list[str] = []
    validate_source_confinement(root, errors)
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    validate_config(root, errors)
    validate_delegation_router(root, errors)
    validate_delegation_contract(root, errors)
    validate_subagent_budget_policy(root, errors)
    validate_bacterial_architecture_contract(root, errors)
    validate_agents(root, errors)
    validate_canonical_framework(root, errors)
    validate_delegation_policies(root, errors)

    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1

    config_path = root / CONFIG_RELATIVE_PATH
    agent_files = sorted(p.name for p in (root / AGENTS_RELATIVE_PATH).glob("*.md"))
    print("Agent orchestration surfaces valid.")
    print(f"Config: {config_path.relative_to(root)}")
    print(f"Agents: {', '.join(agent_files)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
