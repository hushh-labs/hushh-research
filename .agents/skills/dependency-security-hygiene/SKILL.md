---
name: dependency-security-hygiene
description: Use when checking GitHub Dependabot security advisories during pre-PR readiness, opening deduplicated non-breaking companion security-patch PRs across Dev, UAT, or Main, routing breaking dependency upgrades to Project 79, or maintaining Dependabot manifest alert coverage.
---

# Dependency Security Hygiene Skill

## Purpose and Trigger

- Primary scope: `dependency-security-hygiene-scope`
- Trigger on open GitHub Dependabot vulnerability alerts surfaced by `./bin/hushh agents pre-pr`, non-breaking security dependency patches, breaking-upgrade tracking on Project 79, or `.github/dependabot.yml` alert-coverage maintenance.
- Avoid overlap with `repo-operations`, `security-audit`, `oss-license-governance`, and `planning-board`.

## Coverage and Ownership

- Role: `spoke`
- Owner family: `repo-operations`

Owned repo surfaces:

1. `.github/dependabot.yml`
2. `.agents/skills/dependency-security-hygiene`

Non-owned surfaces:

1. `repo-operations`
2. `security-audit`
3. `oss-license-governance`
4. `planning-board`

## Do Use

1. Evaluating open GitHub Dependabot advisories against the target branch's actual resolved package versions (`dev`, `uat`, `main`).
2. Opening one deduplicated companion security PR for non-major (`patch` and `minor`, including `0.x` minor) security fixes that pass fast local smoke checks.
3. Logging major or smoke-failing security upgrades to Project 79 (`Hussh Action Items`) without blocking unrelated feature PRs.
4. Keeping `.github/dependabot.yml` alert scanning aligned across all repository ecosystems with bulk version-bump PR bloat disabled (`open-pull-requests-limit: 0`).

## Do Not Use

1. Broad CI/CD, merge-queue, or cloud deployment work that belongs to `repo-operations`.
2. Application IAM, consent, vault, or PKM security reviews that belong to `security-audit`.
3. SPDX/Apache-2.0 license or third-party notice governance that belongs to `oss-license-governance`.

## Read First

1. `.github/dependabot.yml`
2. `docs/operations/releases/branch-governance.md`
3. `.agents/skills/repo-operations/references/admin-release-sop.md`
4. `.agents/skills/dependency-security-hygiene/references/remediation-sop.md`
5. `.agents/skills/dependency-security-hygiene/references/anti-rationalization.md`

## Workflow

1. Check the [push-time remediation receipt](references/remediation-sop.md#push-time-remediation) before opening a companion. Run `python3 .agents/skills/dependency-security-hygiene/scripts/check_dependency_advisories.py --base-ref <target>` (invoked automatically as an advisory check inside `./bin/hushh agents pre-pr`).
2. Verify current branch truth first (`already_patched_on_target` or `claimed_by_open_pr`); never trust default-branch alert counts blindly on `dev` or `uat`, and never duplicate an open security PR.
3. For `non_breaking_companion_pr` items (`patch` and `minor`, including `0.x` minor), follow `references/remediation-sop.md`: create a governed ephemeral worktree (`~/.local/share/hushh-task-worktrees/sec-patch-<target>`), apply the minimum `first_patched_version`, run a fast local smoke check, open a signed (`git commit -s`) companion PR, queue auto-merge, and permanently remove the worktree.
4. Protect `uat` TestFlight release cuts: when `uat_signing_input_caution` is set or `ship-ios-testflight.yml` is active, land `main` and `dev` first and hold `uat` until TestFlight completes.
5. For `breaking_project_79_issue` items (major version jumps or smoke-failing upgrades), revert any local trial cleanly and ensure one deduplicated tracking issue exists on Project 79 (`Hussh Action Items`).

## Handoff Rules

1. Route merge-queue, branch-protection, and release-promotion authority to `repo-operations`.
2. Route Project 79 issue creation and board triage to `planning-board`.
3. Route application trust-boundary impact assessment to `security-audit` and license/notice updates to `oss-license-governance`.

## Required Checks

```bash
python3 -m unittest discover -s .agents/skills/dependency-security-hygiene/scripts -p 'test_*.py'
python3 .agents/skills/dependency-security-hygiene/scripts/check_dependency_advisories.py --base-ref dev
python3 .agents/skills/skill-authoring/scripts/skill_lint.py
./bin/hushh docs verify
```
