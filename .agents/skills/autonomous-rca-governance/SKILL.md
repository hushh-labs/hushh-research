---
name: autonomous-rca-governance
description: Use when a core runtime, CI, or UAT release surface is failing and the task is to classify the failure, choose the smallest safe remediation, rerun authoritative checks, and preserve machine-readable RCA artifacts.
---

# Hussh Autonomous RCA Governance Skill

## Purpose and Trigger

- Primary scope: `autonomous-rca-governance-intake`
- Trigger on core runtime, CI, deploy, and semantic-release failures that need repeated RCA and a structured remediation loop.
- Avoid overlap with broad repo discovery or product implementation that is not anchored to a failing authority surface.

## Coverage and Ownership

- Role: `owner`
- Owner family: `autonomous-rca-governance`

Owned repo surfaces:

1. `.agents/skills/autonomous-rca-governance`
2. `scripts/ops/verify-env-secrets-parity.py`
3. `scripts/ops/verify_uat_release.py`
4. `scripts/ci/verify-runtime-config-contract.py`
5. `scripts/ci/cloudrun-rollback.sh`

Non-owned surfaces:

1. `repo-operations`
2. `backend-runtime-governance`
3. `quality-contracts`
4. `contributor-onboarding`

## Do Use

1. Distinguishing `secret_missing` vs `runtime_mount_legacy` vs `runtime_behavior_failed`, and any of those from `check_unevaluable` (the check never ran, so nothing is known).
2. Running repeated RCA for UAT, core runtime, or CI failures with machine-readable artifacts.
3. Tightening the repo-local RCA taxonomy, resume artifacts, or canonical RCA command surface.
4. Applying tiered First-Principles RCA (3x5 Whys, Quick 3-Why Chain, or Three Lenses) to incidents, regressions, and recurring bottlenecks via [three-whys-rca.md](references/three-whys-rca.md).

## Do Not Use

1. Broad feature work that is not anchored to a failing core authority surface.
2. Docs-home or taxonomy work that does not change the RCA loop itself.
3. Production promotion decisions.

## Read First

1. `docs/operations/releases/ci.md`
2. `docs/operations/configuration/env-and-secrets.md`
3. `.agents/skills/repo-operations/SKILL.md`
4. `.agents/skills/quality-contracts/SKILL.md`

## Workflow

1. Start with `./bin/hushh agents rca --surface <uat|runtime|ci>` and preserve the generated report. CI observes the current branch's existing PR by default; use paired `--ci-pr <number> --ci-sha <full-sha>` for a frozen candidate. It never starts a suite on missing or refused hosted evidence. `--run-local-ci` is an explicit local execution request, not a monitoring step.
2. Classify failures before editing anything. Domain classes, each meaning "a check RAN and found this": `secret_missing`, `runtime_mount_missing`, `runtime_mount_legacy`, `runtime_behavior_failed`, `semantic_verifier_failed`, `smoke_overlay_dependency_leak`, `db_contract_drift`, `runtime_contract_drift`, and `core_ci_failed`.
3. Read `unevaluable_checks` FIRST, before any domain class. Reported separately and **not** a domain class, `check_unevaluable` means the runner could not ask the question, so nothing was verified; each entry names the check, reason, and would-be domain class.
   - Status is three-state: `healthy`, `blocked`, `unevaluable` (exit codes `0`, `1`, `2`); `can_push_branch` is false for the last two.
   - **Never remediate a domain class from an unevaluable check.** On 2026-08-29 UAT falsely reported `db_contract_drift` when `verify_runtime_db_contract.sh` died at `import asyncpg`, while the semantic verifier died at `import dotenv` with no classification at all (two opposite lies, six lines apart).
   - Keep the local runner aligned with `.github/workflows/deploy-uat.yml`, which separates `semantic_verifier_failed` from `runtime_behavior_failed` and tests `db_outcome == "failure"` rather than `!= "success"` so skipped checks never become drift.
4. Run tiered First-Principles RCA before patching (see [three-whys-rca.md](references/three-whys-rca.md) and the canonical [hussh Wiki standard](https://wiki.hussh.si/wiki/reference/first-principles-three-whys-rca)):
   - **P0/P1 incidents, production regressions, and recurring failures (2+ occurrences):** run the full **3x5 Whys Multi-Track RCA** across **Occurrence** (specific cause), **Detection** (why QA/checks missed it), and **Systemic** (organizational/harness cause), plus a **countermeasure verification window** to confirm recurrence stopped.
   - **Routine single-surface bugs (P2 / isolated regressions):** run a **Quick 3-Why Chain** cutting past symptoms to root cause.
   - **Strategy, architecture, and recurring bottleneck reviews:** apply the **Three Lenses** (*Why do I care?*, *Why is this happening?*, *Why have we not solved it yet?*).
   - **Evidence discipline and advisory enforcement:** anchor every link on observable evidence (logs, tests, traces, receipts, commit diffs), never blame; branch when multiple causes contribute; choose a controllable fix (or pair external causes with a local guardrail and escalation path). PR Sentinel enforces this as advisory review on P0/P1 and recurring-failure fixes; never add a blocking CI gate that slows emergency hotfixes.
5. Apply the smallest safe remediation for the highest-signal blocking class first. For provider failures, use the Admin SOP's [execution-bound diagnosis](../repo-operations/references/managed-provider-readiness.md).
6. Run the smallest affected authoritative check after remediation, including a negative control for a real security regression. Reuse unchanged exact evidence. Run the final core mirror once; do not repeat a full local suite while hosted validation runs. Repeat only to investigate a concrete regression or after an environment repair.
7. Do not call the RCA task complete while a relevant core run for the touched SHA is still `queued`, `in_progress`, or `requested`; keep monitoring until GitHub reaches a terminal state.
8. Stop only when the blocking classifications are empty and the relevant core run chain is terminal green, or a real permissions/product boundary is explicit.
9. Advisory doc/skill drift should be recorded, but it must not block the loop unless it masks a core runtime failure.

## Handoff Rules

1. Use `repo-operations` when the fix is primarily in deploy workflows, Cloud Run, or Secret Manager wiring.
2. Use `backend-runtime-governance` when the fix is in backend runtime ownership or service behavior.
3. Use `quality-contracts` when the authoritative proof is missing or the semantic gate itself is wrong.
4. Use `contributor-onboarding` when bootstrap/doctor/runtime files cause false RCA signals.

## Required Checks

Select only the affected surface; these are alternatives, not a three-surface sweep.

```bash
./bin/hushh agents rca --surface ci --text
python3 -m py_compile .agents/skills/autonomous-rca-governance/scripts/rca_runner.py
```
