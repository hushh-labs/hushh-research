---
name: release-train-parity
description: Use when planning or executing Dev, UAT, or Main cross-syncs, Calendar Release Train promotions, or auditing the 4-dimension Environment Parity Matrix (code ancestry, schema watermarks, runtime capability flags, and live cloud provenance).
---

# Hussh Release Train Parity Skill

## Purpose and Trigger

- Primary scope: `release-train-parity-scope`
- Trigger on bidirectional Dev/UAT/Main cross-syncs, upstream-first back-sync before Dev-to-UAT promotion, migration sequence collision checks, Calendar Release Train cuts, and live 4-dimension Environment Parity Matrix audits.
- Avoid overlap with `repo-operations`, `uat-scoped-deploy`, and `subtree-upstream-governance`.

## Coverage and Ownership

- Role: `spoke`
- Owner family: `repo-operations`

Owned repo surfaces:

1. `scripts/ops/release_train_parity.py`
2. `consent-protocol/tests/test_release_train_parity.py`

Non-owned surfaces:

1. `repo-operations`
2. `uat-scoped-deploy`
3. `subtree-upstream-governance`
4. `backend`

## Do Use

1. Auditing code, schema, uniform `YY.M.N` version parity, runtime capability flag, and cloud provenance parity across Dev, UAT, and Production.
2. Enforcing upstream-first back-sync (`Main -> UAT -> Dev`) and resolving code or migration collisions on Dev before promoting Dev to UAT.
3. Computing the next sequential `YY.M.N` release train in **`UTC`**, bumping `config/release-version.json` atomically via `./bin/hushh release bump`, and verifying post-merge parity with zero cherry-pick drift.

## Do Not Use

1. Broad CI triage, branch-protection edits, or production incident recovery; route those to `repo-operations`.
2. Choosing or executing Cloud Run deploy scopes directly; hand off to `uat-scoped-deploy` and `repo-operations`.
3. Synchronizing external `consent-protocol` mirrors; route that to `subtree-upstream-governance`.

## Read First

1. `.agents/skills/release-train-parity/references/parity-matrix-contract.md`
2. `.agents/skills/repo-operations/references/admin-release-sop.md`
3. `.agents/skills/repo-operations/references/maintainer-branch-freshness.md`
4. `docs/operations/releases/branch-governance.md`
5. `docs/operations/releases/migration-governance.md`

## Workflow

1. Fetch fresh `origin/main`, `origin/uat`, and `origin/dev` and run `./bin/hushh agents release-parity --require-clean-upstream --live-cloud --text` plus `./bin/hushh release verify-versions`.
2. Inspect all parity dimensions on the **`UTC`** release clock: code ancestry, symmetric two-parent merge fidelity, database schema watermarks, uniform `YY.M.N` version parity (`config/release-version.json`), live cloud capability closure plus branch-versus-serving SHA drift, and the per-feature/per-author Candidate Release Train Manifest.
3. If upstream `uat` or `main` has commits missing from `dev`, or any migration sequence collision exists, stop upward promotion and back-sync upstream into an isolated `dev` task worktree first.
4. Resolve every merge conflict symmetrically on `dev` (never use `-s ours` or `-X ours` against `uat` or `main`, which `compute_merge_fidelity` blocks automatically), regenerate contracts, and re-sequence any colliding Dev-only migrations above the shared watermark without altering accepted UAT/Main SQL.
5. Prove `dev` green through CI, land the back-sync PR into `dev` under `admin-release-sop.md`, and deploy `dev` so live Dev serves the exact candidate commit.
6. Re-run `./bin/hushh agents release-parity --require-clean-upstream --text`, verify `status=ready`, and confirm every incomplete multi-step Project 79 initiative is switched OFF outside `dev`.
7. Promote converged `dev` into `uat` in a single unified Release Train wave (`train/YY.M.N`, permitted by `verify-pr-base-policy.py`, which blocks direct feature PRs into `uat`) cut from current `uat` with `dev` merged into it, via true merge (never cherry-pick), bump `config/release-version.json` cleanly when cutting a new train (`./bin/hushh release bump --next`), qualify exact UAT source (`scope=all`, `uat_base_sha=<SERVING_UAT_SHA>`), deploy via `uat-scoped-deploy`, back-sync `uat -> dev`, and re-verify `--live-cloud --require-clean-upstream --require-serving-parity`.

## Handoff Rules

1. Route all PR review routing, merge queue / Admin SOP landings, and Main governance updates to `repo-operations`.
2. Route UAT deployment dispatch and Cloud Run service provenance verification to `uat-scoped-deploy`.
3. Route database migration authority or schema contract questions to `backend` and `quality-contracts`.

## Required Checks

```bash
./bin/hushh agents release-parity --text
./bin/hushh release verify-versions
python3 scripts/ops/release_train_parity.py --text
python3 .agents/skills/skill-authoring/scripts/skill_lint.py
```
