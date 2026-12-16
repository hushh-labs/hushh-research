---
name: agent-orchestration-governance
description: Use when changing repository engineering agents, subagent concurrency or depth, delegation policy, or handoff verification rules in hushh-research.
---

# Hussh Agent Orchestration Governance Skill

## Purpose and Trigger

- Primary scope: `agent-orchestration-governance-intake`
- Trigger on repo-scoped custom agents, canonical host configuration limits, delegation policy, child handoff contracts, or workflow orchestration changes.
- Avoid overlap with `skill-authoring` for generic skill taxonomy and `repo-context` for broad repository intake.

## Coverage and Ownership

- Role: `owner`
- Owner family: `agent-orchestration-governance`

Owned repo surfaces:

1. `.agents/subagents`
2. `.agents/config.json`
3. `.agents/skills/agent-orchestration-governance`
4. `.agents/workflows/agent-orchestration-governance`
5. `AGENTS.md`
6. `docs/operations/README.md`
7. `docs/operations/coding-agent-mcp.md`
8. `.agents/routing`
9. `.agents/instructions.md`
10. `.agents/README.md`

Non-owned surfaces:

1. `repo-context`
2. `skill-authoring`
3. `repo-operations`
4. `future-planner`

## Do Use

1. Adding or tightening repo-scoped custom agents.
2. Changing subagent concurrency/depth limits or delegation policy.
3. Defining authority boundaries, parent-only actions, or child handoff shape.
4. Keeping agents thin and routed through existing owner/spoke skills.

## Do Not Use

1. Broad repo scans that should start with `repo-context`.
2. Generic skill creation or taxonomy work that belongs to `skill-authoring`.
3. Domain implementation after the correct owner lane is clear.
4. Recursive multi-agent expansion beyond bounded defaults without evidence.

## Read First

1. `AGENTS.md`
2. `.agents/skills/agent-orchestration-governance/references/delegation-contract.md`
3. `.agents/skills/skill-authoring/references/skill-contract.md`
4. `.agents/skills/skill-authoring/references/truth-first-operating-kernel.md`
5. `docs/operations/coding-agent-mcp.md`
6. `.agents/skills/agent-orchestration-governance/references/anti-rationalization.md`

## Workflow

1. Verify that a custom agent is justified; prefer skills/workflows when role specialization is not needed.
2. Keep the fleet at the curated sweet spot: broad read-only evidence lanes, not one agent per skill.
3. Preserve the repo-wide delegation checkpoint and truth-first handoff shape in `AGENTS.md` and `delegation-contract.md`.
4. Keep custom-agent Markdown files thin: role, sandbox, nicknames, root craft/bacterial-architecture inheritance hook, concise instructions, and skill routing.
5. Treat `.agents/subagents/*.md` as the only authored fleet; no host projections or copies are created.
6. Keep custom agents read-only. Apply the [asynchronous work checkpoint](references/delegation-contract.md#asynchronous-work) to independent lanes. Only explicitly authorized isolated workers may edit disjoint files. Branch operations, approval, merge, deploy, secrets and final decisions stay with the parent/governor.
7. Reject vendor directories and per-host adapters; read `.agents` through root `AGENTS.md`. Release finished child sessions through supported host controls and verify closure.
8. Keep global limits bounded at `max_threads = 6` and `max_depth = 1` unless a later review proves otherwise.
9. Route product-direction, founder-language, One/Kai/Nav, PKM, voice/action, and PR north-star lanes through the Founder Wiki North-Star Probe when material; repo/wiki divergence is `current_state_vs_north_star_drift`.
10. Run agent validation, fleet audit, router smoke, canonical-source check, skill lint, and repo/docs governance checks after orchestration changes.

11. Reconcile the [Code Persona](../../../docs/development/engineering-principles.md#coordinate-work-through-completion)
at start and after interruptions. Use the existing router with `--phase resume`
after a restart, `--phase handoff` on a worker result and `--phase waiting`
before a dependency wait. Check the live roster separately. A routing suggestion
cannot verify a session, clear ownership, permit writes or authorize a release.
When the scope changes, update active assignments before continuing.
Send a blocker or changed assumption as soon as it affects another lane.
At completion or the next checkpoint, identify the base, owned paths, observed
outcome and remaining dependency in the existing handoff. The parent checks
whether intervening changes invalidate that evidence before integrating it.

## Handoff Rules

1. Broad repo intake routes to `repo-context`.
2. Generic skill-system authoring routes to `skill-authoring`.
3. CI, deploy, or runtime-governance follow-up routes to `repo-operations`.
4. Future-state agent-lattice planning routes to `future-planner`.
5. Domain implementation routes to the relevant owner skill.

## Required Checks

```bash
python3 .agents/skills/skill-authoring/scripts/truth_first_smoke.py
python3 .agents/skills/agent-orchestration-governance/scripts/agent_orchestration_check.py
python3 -m py_compile .agents/skills/agent-orchestration-governance/scripts/agent_orchestration_check.py .agents/skills/agent-orchestration-governance/scripts/delegation_router.py .agents/skills/agent-orchestration-governance/scripts/agent_fleet_audit.py .agents/skills/agent-orchestration-governance/scripts/agent_router_smoke.py .agents/skills/agent-orchestration-governance/scripts/subagent_budget.py
python3 .agents/skills/agent-orchestration-governance/scripts/agent_fleet_audit.py --text
python3 .agents/skills/agent-orchestration-governance/scripts/agent_router_smoke.py
./scripts/ci/repo-governance-check.sh
python3 .agents/skills/skill-authoring/scripts/skill_lint.py
./bin/hushh agents audit
```
