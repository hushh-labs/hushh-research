# Admin Merge And Release SOP
This is the canonical authority contract for merging, Admin PR landing, and
deploying Hussh environments. Every skill or workflow that reaches a merge,
deployment, rollback, or environment-promotion decision must route here through
`repo-operations`; it must not carry a competing release procedure.

## Authority boundaries

1. Record and preserve the developer's starting branch. Branch switching,
   approval, merge, deploy, credentials, rollback, and final release decisions
   stay in the parent session.
2. The ordinary path is PR validation followed by the GitHub merge queue.
3. Admin SOP coordinates an authorized landing. Required CI and combined-result
   validation always apply. An owner may explicitly approve their own captured PR
   head through the owner self-approval path below; ordinary Main reviews remain required
   for other authors; eligible Dev/UAT maintainers follow §3B. Review exception and queue bypass are distinct.
4. Main source changes require a PR. Use the queue or the named-owner PR route
   below; organization-admin credentials do not create a direct-push route.
   An emergency deployment does not waive source-merge requirements.
5. Merge, post-merge smoke, UAT, production, and native release are separate
   authority transitions. Do not infer or dispatch a later transition unless
   the user requested it.
6. Hosted Cloud Run UAT and production use their own governed GitHub
   environments and workload identities. Never copy UAT credentials, secrets,
   or runtime identity into production. Native/App Store builds follow their
   separate release contract and may intentionally target a UAT-backed binary;
   do not reinterpret that product contract as Cloud Run credential reuse.
   Cloud Run UAT release trains (`train/YYYY.MM.NN`) and TestFlight (`ship-ios-testflight.yml`)
   interlock without blocking each other: TestFlight preflight verifies that the
   selected `uat` revision is currently deployed and healthy on UAT and validates
   native signing-input digests via `scripts/ci/verify-uat-native-release-inputs.py`
   (`scripts/ci/uat-native-release-input-review.json`) rather than freezing `uat`
   web/backend promotions, while public App Store builds (`release-ios-appstore.yml`)
   cut strictly from green `main` against `production`.

## State machine

### Review routing on every destination

Review requests identify whom to ask; they do not grant merge or deployment
authority. Apply the same precedence on Main, Dev and UAT:

| Change | Review route |
|---|---|
| CI, release authority or protected core guidance, including mixed product/docs PRs | `@hushh-labs/pipeline-editors`; ordinary maintainer approval cannot substitute |
| Ordinary Dev/UAT product work | Request `@hushh-labs/allowed-maintainers-to-approve` for visible routing; eligible maintainer self-service still needs no independent review after required checks |
| Ordinary Main product work | Governed independent maintainer approval; Main requester must belong to the production merger cohort |

CODEOWNERS is reserved exclusively for protected pipeline paths owned by
`@hushh-labs/pipeline-editors` (no catch-all `*` entry). That guarantees mixed
protected PRs attach only `@hushh-labs/pipeline-editors` as their native code
owner across Main, Dev and UAT instead of locking a second maintainer request
alongside it. Content-based protected edits and ordinary product PRs use the
CLI below to assign their single exact Team. These labels never replace native
or queue approval enforcement.

After creating, updating or retargeting a ready PR, run:

```bash
./bin/hushh agents review-route --pr <number> --apply
```

The command uses the existing protected-edit classifier and the PR's authored
merge base. It requests the expected Team, removes the other managed Team and
preserves individual review requests. On protected PRs, any retained
non-pipeline-editor Team refuses reconciliation so target-branch CODEOWNERS
drift is caught immediately. Without `--apply` it is read-only.
A completed eligible current-head review is not requested again merely to force
a Team badge. GitHub still shows the actual person who approved.

PRs opened outside this CLI still get native `@hushh-labs/pipeline-editors`
ownership on protected paths; run the same command for ordinary or
semantic-protected routing. No PR observer or extra Actions run is added. Routing grants no approval, self-service, merge or
deployment permission; protected edits still require pipeline-editor authority.
Explicit owner-authored approval follows the bounded Admin procedure below and
never waives CI.

### 1. Preserve and refresh

1. Record `git branch --show-current` and `git status --short --branch`.
2. Fetch `origin/main` and the active remote branch. Continue on the preserved
   branch; do not create a convenience release branch.
3. Inspect destination changes using `maintainer-branch-freshness.md`. Reconcile
   relevant fixes and conflicts, then verify affected contracts. Age alone does
   not reject a PR; the queue qualifies the resulting combined code.

### 2. Prove the exact PR head

Before queue or Admin action, record the PR number, base, head branch, exact head
SHA, author, review state, mergeability, and check rollup from live GitHub state.

Required pre-merge proof:

1. base/lane is allowed by `config/ci-governance.json` and PR Base Policy;
2. the applicable focused or release validation, DCO, secret hygiene, and
   governance checks pass; diagnostic-only hygiene is not a required PR gate;
3. every required check on the exact current PR head is terminal and successful;
   intentionally skipped path lanes are recorded as evidence, while unexpected
   auxiliary failures still block;
4. unresolved conversations and merge conflicts are cleared; destination drift
   is recorded and the queue validates the current combined result;
5. the head SHA is re-read immediately before the state-changing command.

### 3A. Ordinary merge-queue path

1. Request merge for the exact head with `gh pr merge <pr> --merge
   --match-head-commit <head-sha>`.
2. Confirm actual queue entry from live merge-queue state. Auto-merge enabled or
   a successful CLI response is not by itself proof that the PR entered queue.
3. Monitor `Queue Validation` to terminal state and, if landed, continue through
   `Main Post-Merge Smoke` for the landed `main` SHA.
4. If review blocks queue entry, resolve ordinary review or the owner self-approval
   path below. Do not ask an authorized owner for another person merely because
   GitHub cannot count their self-review. Confirm actual queue entry.

### 3B. Ordinary Dev/UAT maintainer landing

Eligible maintainers may land their own verified product PRs without personal
pipeline-editor review. Follow the [Dev/UAT Admin preflight](dev-uat-admin-landing.md).
CI/core authorization and required CI remain mandatory; merging never deploys.

### 3C. Main merger policy and the named-owner Admin route

Main merging and production deployment require current `deploy-production` membership;
they remain separately requested operations. CI/release/fundamental `.agents` changes need the configured pipeline editors' approval.
An explicit operator-approved bounded plan covers both implementing the change
and executing the two-step exact-head `admin-merge` (`--apply`) for that plan's
own verified `pipeline-editors` PR once all required checks turn green, without
a redundant second pause unless scope, base risk, or review state changed
unexpectedly. Generic admin credentials alone are never authorization. Closing
pull requests, changing GitHub team rings, deploying UAT or Production, and
shipping native releases always remain explicit separate approvals.

**Owner self-approval:** GitHub's native queue admission does not reliably honor
its review-bypass allowance for an author. Do not request another owner merely
because GitHub cannot count a self-review, and do not repeatedly toggle bypass modes.
The configured protected owners have a separate, explicitly approved owner Admin PR route on
Main, Dev, UAT and isolated UAT. Ordinary Main and isolated UAT PRs retain independent/latest-push review,
CODEOWNER review where protected paths require it, and the combined-result queue. Eligible Dev/UAT authors use ordinary
maintainer self-approval through the queue as described in §3B.

The named-owner route preserves these independent protections:

- Baseline `CI Status Gate` from GitHub Actions, admin enforcement, conversation
  resolution and the approved Main merger restriction remain active.
- Each destination's `<branch> owner validated merge` guard requires a PR and
  strict current-base CI for current pipeline-editor self-approval. Other authorized mergers bypass
  this additional freshness layer only; they cannot bypass the ordinary queue
  or baseline CI. Main's trusted queue restricts the actual requester to the
  approved merger cohort. Its native queue writer must not inherit a human-only
  push filter; the reviewed writer-policy rollout preserves native PR/review/CI
  and protected-change guards before removing that filter.
- Only `pipeline-editors` receives the qualified native Team review/queue exceptions.
  The strict CI/PR guard has no bypass actor. A general organization-admin role
  does not confer workflow authority. Native user exceptions cannot
  encode self-authorship or unresolved review objections; the command below
  enforces those additional Admin SOP requirements. Do not claim otherwise.

From reviewed tooling synchronized with Main, use:

```bash
./bin/hushh agents admin-merge --pr <number> --sha <exact-head> --receipt <local-receipt.json>
./bin/hushh agents admin-merge --pr <number> --sha <exact-head> --receipt <local-receipt.json> --apply
```

The first command is read-only apart from fetching Git objects and writing its
local receipt. The second records the owner's authorization to merge that exact
captured head (supplied either by the operator's approved bounded plan for this
change or by a direct merge confirmation). It
requires the authenticated pipeline-editor member to be the PR author, live policy parity,
resolved conversations, no outstanding/withdrawn review objection, the current
successful CI attempt and immutable evidence for the exact current merge tree.
It rechecks before mutation and verifies the landed parents and tree. An uncertain
response is reconciled, never automatically replayed. Main merges additionally
require landed Main smoke. Merging any destination never dispatches deployment.

The direct PR-merge API guards the head SHA, not the captured destination atomically.
Repeated snapshots and native strict status do not remove that race. If another PR
lands during submission, the receipt records `merged_unqualified` and the actual
landed parents/tree before refusing. Do not retry or claim that combined source
passed CI. Preserve both changes and qualify the actual landed revision before any
deployment. Use the native queue when pre-merge combined-result proof is required.

For this direct route only, reconcile the PR's actual current destination if its
tested base changed. Ordinary eligible contributors can use the queue without
this ancestry requirement. A changed source needs its own validation. Missing or failed evidence
is a refusal, not permission to run `gh --admin` directly.

Main activation uses `apply-governance.py --main-merge-policy`. Dev/UAT use
`--branch dev` or `--branch uat` after native protected review and exact Main
authority sources are verified on the destination. Isolated UAT uses
`--branch uat-isolated` from the landed Main policy. It keeps strict classic CI,
CODEOWNER and latest-push reviews, narrows existing exceptions to the named
owners, and leaves the ordinary queue's destination authority in place. Install
and verify the owner guard before granting queue exceptions, then read back the
result. Keep the guard active while any exception is enabled.

The bootstrap of PR #8825 was a separately authorized one-time Admin exception:
the exact merge tree was proven by CI, server-side strict CI was enabled, only the
authenticated owner received temporary queue authority, and the original settings
were restored and read back. That receipt is historical evidence, not a reusable
approval or proof of ordinary queue behavior.

No merge command grants deployment authority or starts an application deployment.
The root checkout and unrelated work remain untouched throughout the landing.

### 4. Establish deploy authority

1. Resolve the selected environment’s exact application revision from its
   protected history. Dev uses its qualified Dev revision; direct UAT uses the
   assembled UAT revision and its exact release qualification. Neither requires
   an application merge to Main or a preceding environment deployment.
2. For Main-backed production approval, resolve the actual landed Main SHA and
   require `Main Post-Merge Smoke Gate = success` for that SHA. Keep application
   source, Main approval and trusted release-tooling revisions distinct.
3. Default UAT scope to `auto`. The workflow compares the target SHA with each
   service's currently deployed SHA, so it safely includes every merge since the
   deployed baseline, not only the latest PR or commit. Record its requested and
   resolved scope. Force `frontend`, `backend`, or `all` only after comparing the
   complete target-to-deployed-service deltas and documenting why the automatic
   resolver is insufficient.
4. Read the exact-SHA verification-plan artifact. It records required PKM checks
   and explicitly requested BYOK browser diagnostics; it never automatically
   selects app-browser execution. Do not invent a second path classifier.

UAT backend changes use the normal `deploy-uat.yml` workflow with reviewed
backend scope. The retired One-chat cutover's historical evidence and recovery
readers remain available; its fixed-source exceptions do not authorize new releases.

### 5. Dispatch only the requested environment

Curated UAT requires protected source history and exact-source CI or retained Dev acceptance.
Production requires canonical functional CI on protected Main and a separate Main smoke; no preceding UAT deployment is mandatory. A distinct `main_approval_sha`
must incorporate the application with an identical Git tree and Main smoke;
see the [promotion contract](../../../../docs/operations/releases/branch-governance.md#dev--uat-branch-preparation).

An Admin landing can create a Main merge SHA carrying smoke while functional CI
belongs to its tested parent. The coding agent resolves the existing
application/Main-approval pair and verifies its frozen base, parents, complete
tree, current CI attempt and separate Main smoke. Supply the tested Main-history
SHA as `sha` and the landed merge as `main_approval_sha`; do not repeat full CI
merely to bridge those identities. Focused evidence cannot stand in for broader
release-core coverage where that is required.

For direct UAT qualification and dispatch, follow the
[UAT-scoped deploy procedure](../../uat-scoped-deploy/SKILL.md).

Production:

```bash
gh workflow run deploy-production.yml --ref main -f scope=<frontend|backend|all> -f sha=<approved-main-sha>
```

For a read-only current-release check, follow the
[Production verification procedure](../../../../docs/operations/releases/ci.md#verify-the-current-production-release).

Production requires an explicit production request and an actor in
the live `deploy-production` team. UAT success does not authorize production.

Approved manual incidents follow the [incident contract](../../../../docs/operations/releases/branch-governance.md#manual-emergency-production).
Only Dev/UAT deployment acceptance is waived; all other release gates remain.

### 6. Monitor and prove

1. Watch each dispatched run until terminal success or a concrete blocker.
2. Confirm requested/resolved scope and skipped lanes.
3. Capture release artifacts plus the touched services' project, discovered
   region, ready revision, image digest/tag, deploy SHA/run labels, timeout,
   traffic, applicable schema/semantic result, and live request or log evidence.
   UAT and production both require exact revision provenance and a consolidated
   release-status artifact; environment-specific semantic gates remain explicit
   in their owning workflow/report. Core login, vault, information integrity,
   active-model chat, authority, compatibility and rollback stay blocking. Report
   secondary feature diagnostics separately, including not-run outcomes; use the
   [CI policy](../../../../docs/operations/releases/ci.md#managed-provider-readiness-policy)
   and [provider diagnosis](managed-provider-readiness.md). Qualify the completed
   policy-changing candidate once with retained functional/core checks plus affected
   boundaries; reuse unchanged evidence. Measure routine 15 to 20 minute targets without
   turning them into permission to skip required proof.
4. Prefer workflow artifacts as authoritative proof. Local admin work as
   `kushal@hushh.ai` uses Application Default Credentials (ADC), independently of
   the selected gcloud CLI account. Refresh ADC, verify the expected
   principal and target project, then prove the exact authorized read. Classify
   authentication failure separately from permission denial; never try unrelated
   identities, broaden IAM, or change impersonation to make a check pass. An
   evidence-only CLI helper may receive an ephemeral `CLOUDSDK_AUTH_ACCESS_TOKEN`
   from the verified ADC in the same process. Approved reviewer
   secret reads must stay in process memory. Never print or persist tokens,
   credential files, secret payloads or provider error bodies, or move credentials
   between environments. Request ADC renewal only when that approved identity
   actually cannot refresh. Local ADC does not replace workflow deployment WIF.
5. A warning-only evaluator does not authorize rollback by itself. Runtime
   health, provenance, schema, or semantic authority failures follow the owning
   workflow's bounded rollback contract. Humans do not repair traffic with an
   ad hoc `gcloud run deploy` or `update-traffic` command.

### 7. Close out

1. State which path ran: merge queue, Admin PR landing, or direct-main emergency
   push. Never collapse those labels.
2. Report PR, workflow, run, and artifact links; exact PR head and landed/deployed
   SHAs; environment; scope; revisions; traffic; and remaining risk.
3. Complete the [agent-owned downstream source syncs](maintainer-branch-freshness.md#agent-owned-downstream-completion)
   in this merge task: Main → UAT/Dev; UAT → Dev. Record landed syncs or the exact
   unresolved reconciliation; source propagation never authorizes deployment.
4. Restore the preserved developer branch and remove only completed task-owned
   temporary resources after preserving their work and evidence. Preserve peer edits.

### Lessons from the 2026-09-02 Wallet release

- **Deploy-surface changes get their own local proof before the PR.** When `deploy/`,
  a workflow substitution string, or an agent manifest changes, run
  `consent-protocol/tests/test_cloudbuild_step_arg_limit.py` (the 10,000-character Cloud Build arg cap,
  per-lane after substitution) and the readiness probe's manifest collection
  (`consent-protocol/scripts/verify_managed_vertex_runtime.py` (its manifest model collection) with the lane's
  `HUSSH_GEMINI_TEXT_MODEL`). A protocol lane that stops at mypy never reaches pytest, so
  a "clean" local run can hide a failing test; rerun the lane after the mypy fix.
- **A lane's Gemini project is not the deploy project.** UAT deploys to `hushh-pda-uat`
  but its Gemini calls go to `hushh-gemini-bridge`; a model admitted in one allowlist can
  still be rejected by the other. Probe the lane's Gemini project directly before flipping
  the fleet model switch for that lane.
- **Prove a run's conclusion, never its watcher.** `gh run watch --exit-status` reported
  exit 0 for a failed UAT deploy; read `gh run view <id> --json conclusion` and the
  job list before acting on a result.
- **The serving worktree never switches branches.** The founder's localhost was served
  from an ADK worktree; while it sat on a release branch, the old
  wording came back on screen. Land from the workstream branch, fast-forward it after
  each landing, and give scratch work its own worktree.

## Stop conditions

Stop rather than improvise when the exact head changes, required checks are not
terminal green, actor authority is absent, environment identity is ambiguous,
provenance does not match, or a rollback target cannot be proved. Ordinary Main
promotion requires reachability from `main` and successful post-merge smoke;
curated/incident source exceptions follow section 5. Dev follows
[Dev Fast Lane](../../../../docs/operations/releases/dev-fast-lane.md): its exact
CI-green SHA must remain in protected Dev history. Dispatch all explicit release
entrypoints from Main; Dev/UAT select application content from their respective
protected histories. Historical matching-branch receipts remain evidence, but
new branch-origin dispatches are refused. Read-only `inspect-routing` verifies
Main-origin cloud identity without deploying. Dev does not require an application merge to `main`.
