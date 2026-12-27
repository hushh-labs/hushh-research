# Agent Orchestration Governance

Use this workflow pack when the task matches `agent-orchestration-governance`.

## Goal

Define or tighten repo-scoped engineering subagent definitions, bounded subagent limits, and delegation authority without creating a second skill system or introducing uncontrolled fan-out.

## Steps

1. Start with `agent-orchestration-governance`.
2. Open only the required reads listed in `workflow.json` plus the touched agent or skill manifests.
3. Verify first that a repo-scoped custom agent is justified; prefer existing skills and workflows when a new role boundary is unnecessary.
4. Keep repo custom agents thin, narrow, read-first, and inheritance-first for model family.
5. Keep repo custom agents inheritance-first: reference the Principal Craft Kernel and Bacterial Software Architecture Gate in `AGENTS.md`, then add only role-specific priorities.
6. Keep `default_reasoning_effort` pins only for curated high-risk evidence lanes; broad parent-model overrides still need a documented reason.
7. Enforce hardware-elastic concurrency with N-level lexicographic monotonic lattice decay (`Carbon: medium, high` -> `Neon: medium, high, xhigh` -> `Hydrogen: low, medium, high`):
   - `.agents/config.json` `max_threads = 6` and `max_warm_specialists = 2` are constrained-host fallback defaults only when live host capacity is unverified, never upper ceilings; capable hosts scale elastically to 10, 20, 50, or 100+ concurrent disjoint cloud-backed lanes bounded by verified CPU, RAM, disk, API, and compositor headroom while preserving hard hardware locks (single-browser, single-compile, capped heavy test runners)
   - `max_depth = 6` depth ceiling (`Model(child) <= Model(parent)` with per-model supported thinking windows, cross-tier step-down or strict same-tier thinking step-down for `depth >= 2`, warm-specialist reuse first, and immediate sequential disposal of one-shot terminal leaves)
8. Encode authority boundaries explicitly:
   - `governor` synthesizes and recommends final outcomes
   - child agents return evidence, not final authority
9. Require every delegated child result to include:
   - scope covered
   - files or surfaces inspected
   - findings or conclusion
   - assumptions
   - validations run
   - unresolved risks
10. Treat self-maintenance as local validation plus the existing `Governance` CI lane; do not add autonomous rewrite behavior in wave 1.
11. Run the dedicated agent-orchestration validation first, then the governance check, skill lint, workflow listing, repo audit, and docs verification.
12. Hand off to `skill-authoring`, `repo-context`, `repo-operations`, or `future-planner` when the task leaves orchestration governance.

## Common Drift Risks

1. using custom agents to replace skills instead of specializing execution lanes
2. allowing recursive fan-out beyond the bounded defaults
3. pinning models by default and overriding the user-selected runtime model without a documented reason
4. giving read-first agents write capability without an explicit reason
5. forgetting the workflow-pack, CI, and docs updates when adding a new owner skill
6. letting child-agent conclusions be mistaken for final merge, deploy, or governance authority
