# Admin Merge And Release SOP

This is the canonical authority contract for merging, Admin PR landing, and deploying Hussh environments. Every skill or workflow reaching a merge, deployment, rollback, or promotion decision routes here through `repo-operations` without carrying a competing procedure.

## Authority boundaries

1. Record and preserve the developer's starting branch. Branch switching, approval, merge, deploy, credentials, rollback, and final release decisions stay in the parent session.
2. The ordinary path is PR validation followed by the GitHub merge queue.
3. Admin SOP coordinates an authorized landing. Required CI and combined-result validation apply to every route except the emergency merge in §3D. An owner may explicitly approve their own captured PR head through §3C; ordinary Main reviews remain required for other authors; eligible Dev/UAT maintainers follow §3B. Review exception and queue bypass are distinct.
4. Main source changes require a PR via the queue, §3C or, in an emergency, §3D. Organization-admin credentials never authorize direct pushes.
5. Merge, post-merge smoke, UAT, production, and native release are separate authority transitions. Never infer or dispatch an unrequested later transition.
6. Hosted Cloud Run UAT and production use their own governed GitHub environments and workload identities. Never copy UAT credentials, secrets, or runtime identity into production. Native builds follow their separate release contract (Cloud Run UAT trains and `ship-ios-testflight.yml` interlock via `scripts/ci/verify-uat-native-release-inputs.py` digest verification against currently deployed UAT revisions, while `release-ios-appstore.yml` cuts strictly from green `main` against `production`).

## State machine

### Review routing on every destination

Review requests identify whom to ask; they grant no merge or deploy authority. Precedence on Main, Dev, and UAT:

| Change | Review route |
|---|---|
| CI, release authority, or protected core guidance (including mixed PRs) | `@hushh-labs/pipeline-editors`; ordinary maintainer approval cannot substitute |
| Ordinary Dev/UAT product work | `@hushh-labs/allowed-maintainers-to-approve` (eligible maintainer self-service needs no independent review once required checks pass) |
| Ordinary Main product work | Governed independent maintainer approval; Main enqueuer must belong to `deploy-production` |

CODEOWNERS is reserved exclusively for protected pipeline paths owned by `@hushh-labs/pipeline-editors` (no `*` catch-all) so mixed protected PRs attach only `@hushh-labs/pipeline-editors`. The `PR Review Routing` workflow on `main` requests the group for every ready PR, including forks, and ends red when GitHub refuses. The admin routes refuse a PR whose group is missing. To route one by hand, run:

```bash
./bin/hushh agents review-route --pr <number> --apply
```

Using the protected-edit classifier and authored merge base, this assigns the exact expected Team, removes the other managed Team, preserves individual requests, refuses non-pipeline-editor Team retention on protected PRs, and skips redundant re-requests when an eligible current-head review already exists (omit `--apply` for read-only inspection). Protected edits still require `pipeline-editors` authority and full CI.

### 1. Preserve and refresh

1. Record `git branch --show-current` and `git status --short --branch`.
2. Fetch `origin/main` and the active remote branch; continue on the preserved or task worktree branch without spawning convenience release branches.
3. Inspect destination drift (`maintainer-branch-freshness.md`), reconcile conflicts, and verify affected contracts; the queue qualifies the combined result.

### 2. Prove the exact PR head

Record PR number, base, head branch, exact head SHA, author, review state, mergeability, and live check rollup, confirming:

1. base/lane is permitted by `config/ci-governance.json` and `PR Base Policy`;
2. applicable focused/release validation, DCO, secret hygiene, and governance pass (diagnostic-only hygiene is non-blocking);
3. every required check on the exact head is terminal green (expected path skips recorded; unexpected auxiliary failures block);
4. unresolved conversations and merge conflicts are cleared;
5. head SHA is re-read immediately before mutation.

### 3A. Ordinary merge-queue path

1. Enqueue the exact head via `gh pr merge <pr> --merge --match-head-commit <head-sha>`.
2. Confirm a live `mergeQueueEntry` node (never treat `--auto` or CLI exit alone as queued).
3. Monitor `Queue Validation` to `MERGED` and, on `main`, `Main Post-Merge Smoke` for the landed SHA.
4. When queueing another author's or fork PR on `dev`/`uat`, post an explicit current-head `APPROVED` review first; for blocked self-authored `pipeline-editors` PRs, use §3C rather than asking another reviewer just because GitHub ignores self-review.

### 3B. Ordinary Dev/UAT maintainer landing

Eligible maintainers land their own verified product PRs via the queue without personal `pipeline-editors` review per [Dev/UAT Admin preflight](dev-uat-admin-landing.md). Required CI remains mandatory; merging never deploys.

### 3C. Main merger policy and the named-owner Admin route

Main merging and production deploys separately require live `deploy-production` membership; protected CI/release/`.agents` edits require `pipeline-editors` approval. One explicit operator-approved bounded plan covers both implementing the change and running the two-step exact-head `admin-merge` (`--apply`) on that plan's own verified green `pipeline-editors` PR without a second pause unless scope, risk, or review state changed unexpectedly. PR closures, team-ring edits, cloud deploys, and native releases always remain separate explicit approvals.

**Owner self-approval:** Because GitHub's native queue does not count author self-review, configured `pipeline-editors` authors use the two-step governed Admin route across Main, Dev, UAT, and isolated UAT (ordinary Main/isolated-UAT PRs keep independent latest-push review and combined-result queueing; eligible Dev/UAT product authors use §3B). Ruleset partition mechanics, `merged_unqualified` race handling, and destination-ancestry rules live in [`release-and-pod-authority.md`](release-and-pod-authority.md).

From reviewed tooling synchronized with Main:

```bash
./bin/hushh agents admin-merge --pr <number> --sha <exact-head> --receipt <local-receipt.json>
./bin/hushh agents admin-merge --pr <number> --sha <exact-head> --receipt <local-receipt.json> --apply
```

Step 1 is read-only (writing the local receipt). Step 2 records owner authorization for that exact head and requires the authenticated `pipeline-editors` member to be the PR author, live policy parity, resolved conversations, no outstanding/withdrawn review objection, current successful CI, and immutable evidence for the exact combined merge tree, rechecking before mutation and verifying landed parents/tree (reconciling rather than replaying uncertain responses, and requiring `Main Post-Merge Smoke` on `main`). Merging any destination never dispatches deployment. Keep the root checkout and peer work untouched.

### 3D. Emergency merge past a failed or stuck check

Only the live organization admins may do this, on `dev`, `uat` or `main`, always through a PR:

```bash
./bin/hushh agents emergency-merge --pr <number> --sha <exact-head> --reason "<why it cannot wait>"
./bin/hushh agents emergency-merge --pr <number> --sha <exact-head> --reason "<why it cannot wait>" --apply
```

An owner starts this with one line: `Emergency merge PR <number>: <why it cannot wait>`. The agent then does the rest, in order:

- **Verify live:** the signed-in person is an active organization admin, and the base branch ruleset (`<branch> owner validated merge`) lists `OrganizationAdmin` in `bypass_actors`. An empty list means the override is off. Stop and say so.
- **Name the cause:** say in plain words what holds the PR. All checks green, a change request or an open conversation means this is the wrong door. Stop and use §3E.
- **Plan:** read the full head SHA, run the first command, and show the plan with the failing checks.
- **Ask:** "Merge PR <number> past <check>?" The opening line asks for the plan. Only a yes to this question allows `--apply`.
- **Apply once:** if the head changed, plan again. If the answer from GitHub is unclear, read the PR and never repeat blindly.
- **Report:** the landed commit, the full checks link and their result. On a real failure, propose a fix or a revert at once.

1. The first command only prints the plan. The second checks the admin role, exact head, review group and reason again, posts the reason on the PR, merges that head, starts full checks and records the result on the PR.
2. A coding agent may use it only when the owner names that PR in chat. An approved plan, a green check or an earlier approval is not enough.
3. It never authorizes a deploy or a production release. Production still needs its own checks and request.
4. Never use the GitHub bypass button or `gh pr merge --admin` instead. Admins can, so `Landing Check` looks at every landed commit, starts full checks and opens one issue when a PR landed without a green `CI Status Gate`.
5. Fix or revert as soon as the full checks show a real failure, then close the issue.

`authorization.org_admin_emergency_bypass` in `config/ci-governance.json` owns this rule. Preview and apply it from landed `main` with `python3 scripts/ci/apply-governance.py --org-admin-emergency-bypass [--apply]`. Setting it to `false` and applying again removes the override.

### 3E. Owner guide: which door to use

First find what holds the PR: `gh pr checks <number>` and `gh pr view <number> --json reviewDecision,mergeStateStatus`.

| What holds it | Door | Who |
| --- | --- | --- |
| Nothing, and it is your own `dev` or `uat` PR | Merge queue | Its author |
| Your own PR on a protected path or on `main` | `admin-merge` (§3C) | `pipeline-editors` |
| A change request you disagree with | Reply on the PR, then ask the reviewer to look again or the other pipeline editor to decide. The one who decides approves the current head or dismisses the review with a written reason | `pipeline-editors` |
| A check that is failed or stuck, and it cannot wait | Emergency merge (§3D) | Organization admins |
| Only the iPhone check, and GitHub has no Mac | Wait, or the emergency merge with proof that the same content passed on a Mac | Organization admins |

The emergency merge is for checks. Do not use it to settle a review: green checks mean the ordinary door is open once the review is settled.

A review agent does not hold a pipeline editor's PR over look, structure or taste. It comments. It requests changes there only for a proven security hole, lost or exposed data, or a broken main flow.

An owner only needs one line. The agent finds the steps here:

- `What holds PR <number>?`
- `Emergency merge PR <number>: <why it cannot wait>`

### 4. Establish deploy authority

1. Resolve the exact application revision from protected history (`dev` uses qualified Dev history; `uat` uses qualified UAT history without requiring a Main merge or prior deploy).
2. For Main-backed production approval, resolve the landed Main SHA and require `Main Post-Merge Smoke Gate = success` for that SHA, keeping application source, Main approval, and release tooling distinct.
3. Default UAT scope to `auto`. The workflow compares the target SHA with each service's currently deployed SHA so every merge since the serving baseline is included; record requested and resolved scope, forcing a manual scope only with full delta proof.
4. Read the exact-SHA `uat-verification-plan` artifact for required PKM checks and opt-in BYOK browser diagnostics without inventing a parallel path classifier.

### 5. Dispatch only the requested environment

Curated UAT requires protected `uat` history and exact-source CI (or retained Dev acceptance); follow [`uat-scoped-deploy`](../../uat-scoped-deploy/SKILL.md). Production requires canonical functional CI on protected `main` plus `Main Post-Merge Smoke` (when an Admin merge creates a merge SHA carrying smoke over a tested parent, pass the tested SHA as `sha` and the merge SHA as `main_approval_sha` per [branch governance](../../../../docs/operations/releases/branch-governance.md#dev--uat-branch-preparation)):

```bash
gh workflow run deploy-production.yml --ref main -f scope=<frontend|backend|all> -f sha=<approved-main-sha>
```

Production requires an explicit production request and live `deploy-production` membership; UAT success never authorizes production. Read-only checks follow [Production verification](../../../../docs/operations/releases/ci.md#verify-the-current-production-release); emergencies follow [manual emergency production](../../../../docs/operations/releases/branch-governance.md#manual-emergency-production).

### 6. Monitor and prove

1. Watch dispatched runs via an event-driven watcher until terminal `conclusion` (verify `gh run view <id> --json conclusion`, never watcher exit status alone; see [`anti-rationalization.md`](anti-rationalization.md)).
2. Confirm requested/resolved scope, skipped lanes, release-status artifacts, and touched Cloud Run `(project, region, revision, image digest, deploy SHA/run labels, timeout, traffic, schema/semantic gates, request logs)`. Keep core login, vault, information integrity, active-model chat, authority, compatibility, and rollback blocking; report secondary diagnostics separately ([CI readiness policy](../../../../docs/operations/releases/ci.md#managed-provider-readiness-policy), [`managed-provider-readiness.md`](managed-provider-readiness.md)).
3. Prefer workflow artifacts; for local read-only cloud verification as `kushal@hushh.ai`, pass ephemeral `CLOUDSDK_AUTH_ACCESS_TOKEN` from verified ADC without changing active `gcloud` accounts, broadening IAM, or printing/persisting secrets.
4. Warning-only evaluators never trigger rollback alone; use the workflow's bounded rollback contract rather than ad-hoc `gcloud run deploy` or `update-traffic`.

### 7. Close out

1. Name the exact path executed (`merge queue`, `Admin PR landing`, or `emergency merge`).
2. Report PR, workflow, run, and artifact links; exact head and landed/deployed SHAs; environment, scope, revisions, traffic, and residual risk.
3. Complete [downstream source syncs](maintainer-branch-freshness.md#agent-owned-downstream-completion) (`main -> uat/dev`; `uat -> dev`) without treating syncs as deploy authorization.
4. Restore the preserved developer branch and remove only completed task-owned temporary resources after preserving work and evidence.

## Stop conditions

Stop when the exact head changes, required checks are not terminal green (outside §3D), actor authority is absent, environment identity or provenance is ambiguous, or rollback targets are unproven. All explicit release workflows dispatch from `main` while selecting `dev` or `uat` application SHAs from their protected histories ([Dev Fast Lane](../../../../docs/operations/releases/dev-fast-lane.md)); `inspect-routing` verifies Main-origin cloud identity read-only.
