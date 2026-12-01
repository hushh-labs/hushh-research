# CI Watch And Heal

Use this workflow pack when the task matches `ci-watch-and-heal`.

## Goal

Monitor PR checks live, classify failures into the correct owner skill, and keep the fix-and-rerun loop tight until CI reaches a terminal state or a real blocker is identified.

## Steps

1. Start with `repo-operations` and use `owner skill only` as the default narrow path.
2. Run the repo-operations Branch Preservation Gate: verify the root checkout is aligned on the active base (`dev` or `uat`), continue fixes inside the active PR worktree/branch when safe, and plan clean worktree removal + downstream syncs after landing.
3. For any merge, Admin bypass, deploy, or rollback transition, follow `.agents/skills/repo-operations/references/admin-release-sop.md`; do not infer the next transition from a green prior stage.
4. Run `./bin/hushh agents ci-status --watch` on the active PR or current branch, and when scheduling asynchronous check-ins follow the Adaptive Smart-Timer Monitoring Contract in `.agents/skills/repo-operations/references/branch-runtime-ops.md` (60-120s fast-fail opening window, 2-minute ceiling on standard runs tightening to 30-90s near completion, and proportional ~10% remaining-time scaling capped at 15 minutes with automatic landing taper for verified 60+ minute jobs).
5. Distinguish the failing stage before editing code:
   `PR Validation` (through `CI Status Gate`) is the authoritative pre-merge blocker, `Queue Validation` is a pass-through that reuses it for an identical merge-group tree, and `Main Post-Merge Smoke` is the merge-to-main completion gate on the real `main` SHA.
6. If the change lands on `main`, continue the monitoring chain through `Main Post-Merge Smoke`. Continue into `Deploy to UAT` only when the user explicitly asked for a UAT deployment or that dispatch has already started.
7. If the fix landed on `main` or an isolated hotfix branch, back-sync the landed `origin/main` commits into the preserved developer branch before handoff.
8. Route each failed check through the owner skill suggested by the monitor before editing code.
9. Pull the failing job logs, apply the smallest fix that addresses the actual check failure, and rerun the local parity bundle.
10. Capture every field listed in `impact_fields` before calling the work complete.

## Common Drift Risks

1. treating CI monitoring as manual follow-up instead of active ownership
2. fixing the wrong subsystem because the failing job was not classified first
3. treating queue failures and post-merge smoke failures as the same class of problem
4. rerunning once and walking away before terminal green
5. treating every merge as an implicit UAT deploy instead of a separate explicit cadence
6. orphaning an uncleaned task worktree or spawning redundant "phase N" branches when continuing an active PR worktree
7. landing a fix on `main` or `uat` without downstream source synchronization and clean active-base restoration
8. setting long blind timers (5 to 18 minutes) on standard CI or deploy runs instead of enforcing the 2-minute fast-fail ceiling and automatic landing taper
