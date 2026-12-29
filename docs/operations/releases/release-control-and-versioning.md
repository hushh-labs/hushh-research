# Uniform YY.M.N Release Control and Ring Visibility

[Releases](README.md) · [Operations](../README.md) · [Documentation](../../README.md)  
**Status:** `Live` · **Intent:** How-To and governance reference

> [!IMPORTANT]
> **Audience Rule:** This guide opens in plain language so anyone on the team can see how Hussh plans, versions, stages, and ships releases across Web, Backend, Private Pods, iOS, and Android. Exact coding-agent contracts and CLI commands sit in the collapsible section at the bottom.

Hussh ships more than a hundred pull requests each week across Web, Backend, Private Sovereign Pods, PostgreSQL, iOS, and Android. To move fast without breaking live owners or losing track of what is running where, every surface shares **one human-readable `YY.M.N` version** anchored in `config/release-version.json` (starting at **`26.12.1`** in December 2026, for example `26.12.5`, and rolling cleanly to **`27.1.1`** in January on the **`UTC`** clock), **one enforced developer intake funnel (`dev` -> Release Train -> `uat` -> `main`)**, **one active planning board ([Hussh Action Items, Project 79](https://github.com/orgs/hushh-labs/projects/79))**, **one immutable release bundle per cut**, and **always-on live visibility** on both GitHub and [`metrics.hussh.si/releases`](https://metrics.hussh.si/releases).

## End-to-End Release Flow

```mermaid
flowchart LR
  subgraph Plan["1. Plan on Project 79"]
    intake["Structured Issue Forms<br/>(Plan · Task · Bug)"]
    milestone["Target YY.M.N Milestone<br/>(e.g. 26.12.1 · UTC Clock)"]
  end

  subgraph Build["2. Rolling Dev Intake"]
    dev["Dev Ring (dev.one.hussh.ai)<br/>26.12.1-dev.N<br/>Multi-Step Switches ON"]
  end

  subgraph Freeze["3. Release Train Cut (train/YY.M.N)"]
    bundle["Signed Bundle v26.12.1<br/>Web + Backend + Pod + Native<br/>Unfinished Switches Verified OFF"]
    uat["UAT Ring (uat.one.hussh.ai)<br/>Pre-Release Qualification"]
  end

  subgraph StageAndShip["4. Cold Dark Stage to Production"]
    dark["Cold Dark Stage (stage.one.hussh.ai)<br/>0% Public Traffic · 0 Warm Pods"]
    prod["Live Production (one.hussh.si)<br/>Explicit Pointer Promotion"]
    stores["iOS TestFlight / App Store & Play<br/>Marketing 26.12.1 + Resubmit Sub-Slot"]
  end

  subgraph Visibility["5. Always-On Visibility"]
    dash["Pinned GitHub Control Center<br/>+ metrics.hussh.si/releases"]
  end

  intake --> milestone --> dev
  dev -->|"train/26.12.1"| bundle --> uat
  uat -->|"Pointer promote"| dark -->|"Explicit cutover"| prod
  bundle --> stores
  dev -.-> dash
  uat -.-> dash
  dark -.-> dash
  prod -.-> dash
  stores -.-> dash
```

## Five Core Rules Everyone Uses

### 1. One `YY.M.N` Version and One `UTC` Release Clock Across Every Product

Instead of juggling disconnected version numbers or local laptop timezones across Web, Backend, Private Pods, iOS, and Android, every tier reads from `config/release-version.json` and operates strictly on **`UTC`** (`YYYY-MM-DDTHH:MM:SSZ`, month rollover at `00:00:00Z` on the 1st of the UTC month):

| Surface | Versioning Behavior | Example | Why It Works Cleanly |
| --- | --- | --- | --- |
| **Canonical Source (`config/release-version.json`)** | Single source of truth for `YY.M.N`, `UTC` clock, and Android resubmit slot (`R = 0..9`) | `26.12.1` (`UTC`) | CI `Governance` fails closed if any surface drifts |
| **Dev (Rolling Nightlies)** | Deploys multiple times daily without burning public release numbers | `26.12.1-dev.4+103c31b1` | Fast continuous testing with zero wasted version numbers |
| **Release Bundle & GitHub Releases** | Increments `N` only when freezing a candidate bundle; resets `N = 1` at `00:00:00Z` on the 1st of each UTC month | `v26.12.1` -> `v27.1.1` | Year-and-month clarity plus valid three-part SemVer (zero leading zeros) |
| **Web, Backend & Private Pods** | Synced across `package.json`, `pyproject.toml`, and `pod-release.json` and stamped into telemetry | `26.12.1` | Every chart, log, and bug report filters by exact release train |
| **iOS (TestFlight & App Store)** | Shared `YY.M.N` marketing version (`project.pbxproj` + ASC resolver) paired with monotonic Apple build numbers | `26.12.1 (186)` | Store-only resubmits bump the Apple build number without burning `26.12.2` |
| **Android (Google Play)** | Shared `YY.M.N` `versionName` paired with integer `YYMMNNNNR` (`R = 0..9`) | `26.12.1` (`261200010`) | Supports up to `9,999` cuts per month and `10` Store submissions per cut |

### 2. One-Way Developer Funnel (No Ad-Hoc Feature PRs Straight to UAT)

| Work Type | Branch From | PR Target Branch | Branch Naming Rule |
| --- | --- | --- | --- |
| Ordinary feature, fix, UX polish, dependency update | `origin/dev` | `dev` | `feat/*`, `fix/*`, `chore/*`, `docs/*` |
| Converged Release Train promotion (`dev` -> `uat`) | `origin/uat` (merge `origin/dev` after clean upstream parity) | `uat` | `train/YY.M.N`, `release/*`, `ops/promote-dev-to-uat*` |
| Main-to-UAT governance/hotfix parity sync | `origin/uat` | `uat` | `ops/sync-main-to-uat*`, `ops/backsync-*` |
| Urgent UAT-only customer emergency (requires immediate back-sync to `dev`) | `origin/uat` | `uat` | `hotfix/uat-*`, `uat-hotfix/*` |
| Protected CI, release-control, or Main operations fix | `origin/main` | `main` (then sync downstream to `uat` and `dev`) | `fix/*`, `feat/*`, `ops/*` |

CI (`PR Base Policy`) and local `./bin/hushh agents pre-pr` fail closed if an ordinary feature or fix branch targets `uat` directly, preventing feature leakage and branch divergence across developers.

### 3. Multi-Step Features Use an On/Off Switch

When a large capability takes multiple pull requests over several days (such as Multi-Account Gmail and Calendar or Multimodal Composer):

1. Open one **Product Plan** issue on **Hussh Action Items (Project 79)** naming its runtime On/Off switch.
2. Merge bounded steps into **Dev** daily with the switch turned **ON** in Dev so the team can test active progress immediately.
3. Keep the switch turned **OFF** in **UAT** and **Production** until every step is finished.
4. Because unfinished multi-step features stay switched OFF outside Dev, Hussh can cut and ship `26.12.1` bug fixes or completed features at any moment without waiting and without exposing half-built screens.

### 4. Immutable Bundle Promotion and Cold Dark Staging

```mermaid
stateDiagram-v2
  [*] --> DevNightly: Continuous PR merges into dev
  DevNightly --> BundleFrozen: Cut train/26.M.N (Switches verified OFF)
  BundleFrozen --> UATServing: Promote exact digests to UAT
  UATServing --> ColdDarkStage: Stage at 0% traffic, 1 warm copy per service and 0 warm pods
  ColdDarkStage --> LiveProduction: Authorized cutover after separate hold clearance
  LiveProduction --> HotfixBranch: Urgent live fix branches from serving v26.M.N tag
  HotfixBranch --> LiveProduction: Promote v26.M.(N+1) without sweeping held trunk work
```

- **Never rebuild mutable trunk at Production cutover:** Freezing `v26.M.N` locks one signed manifest of Web, Backend, and Private Pod image digests plus database and mobile compatibility floors. Downstream rings promote that exact verified bundle.
- **Cold dark staging** keeps the public web, API and sandbox Edge revisions serving 100% of traffic. Each staged web and API revision receives the `stage` tag at 0%. The staged API uses a separate Edge tag and a dedicated sandbox pool with zero idle pods. Shared Sentinel configuration, public service scaling and IAM stay unchanged.
- **Before staging** verify that the serving Edge targets the live API. If it targets stage, stop before moving the tag. Dark staging may observe the shared schema and verify the active account-deletion boundary. A required migration, deletion fence or live routing correction needs a separately governed production transition. Never use a dark status receipt as the live rollback source.
- **Capacity and completion** require separate reservations for the staged API and independent fallback. Each is limited to two instances. Keep the SQL reserve, existing revisions and active worker in the calculation. After staging, verify exact tags, public traffic, the staged Edge route, health and retained capacity. Record owner acceptance separately. Release health alone does not prove private owner isolation.
- **Zero-click-gate safety:** Trunk holds unpromoted trains safely behind `deploy/production-dark-stage-hold.json` without adding manual reviewer click-gates. Urgent Production fixes branch cleanly from the live serving `v26.M.N` tag so held trunk work never leaks into a live hotfix.

### 5. Two Places to Check What Is Live in Five Seconds

1. **GitHub:** One **Pinned Hussh Release Control Center Issue** and **Official GitHub Releases** (`Pre-Release` at UAT cut, `Latest Release` upon Production rollout) show live versions, Cloud Run revisions, sandbox warm-pool posture, and Project 79 milestone completion in **`UTC`**.
2. **Hussh Matrix Metrics (`metrics.hussh.si/releases`):** Staff sign in via `id.hussh.ai` to view the live **Release status** screen right alongside crash-free sessions, Cloud Monitoring reliability, and adoption cohorts.

The Control Center keeps itself current. `.github/workflows/release-control-center-sync.yml` runs at the end of every Dev, UAT and production deploy and every TestFlight or Google Play upload, and every 6 hours. It reads the serving Cloud Run revisions (read-only), branch heads, the highest release migration in each serving commit, the private agent image and standby count, the text model and the payment modes, then rewrites the issue only when that state changed. Operator prose (the notice block, store notes, plans and rehearsal text) is kept. A manual ring status such as `BLOCKED_SHARED_EDGE` stays until the revisions it described change. A fact it cannot read keeps its last value and is named in the run summary. Google Play uploads get one row per track, and the public store row stays with the operator. Scheduled runs start only once the workflow is on `main`. The sync can never fail the workflow that calls it.

## Related Guides

- [Delivery and Operations Architecture](../../architecture/modules/delivery.md)
- [Branch Governance](branch-governance.md)
- [CI Configuration Reference](ci.md)
- [Migration Governance](migration-governance.md)

<details>
<summary><strong>For coding agents: contracts, CLI commands, and verification gates</strong></summary>

### Binding Invariants

1. **Single Version Authority (`config/release-version.json`):** Never edit version fields by hand in `hushh-webapp/package.json`, `consent-protocol/pyproject.toml`, `deploy/pod-release.json`, `project.pbxproj`, or `build.gradle`. `release-version-parity` in `scripts/ci/repo_governance_plan.py` fails closed on any surface mismatch or non-`UTC` timezone.
2. **Strict `uat` PR Funnel (`scripts/ci/verify-pr-base-policy.py`):** Direct feature/fix PRs targeting `uat` fail closed locally (`./bin/hushh agents pre-pr`) and in CI (`PR Base Policy`). Ordinary changes target `dev`; only `train/*`, `release/*`, `ops/promote-dev-to-uat*`, `ops/sync-main-to-uat*`, `ops/backsync-*`, and urgent `hotfix/uat-*` branches may target `uat`. A promotion branch (`train/*`, `release/*`, `ops/promote-dev-to-uat*`) also proves its commits: each one must already be on `dev`, `uat` or `main`, be an unchanged copy of a `dev` commit, or only move the release number or rebuild generated contracts. A merge conflict settled with new content is refused, so settle it on `dev` first.
3. **Standardized `UTC` Release Clock:** All month rollovers (`YY.M.1`), release cutovers, deploy tags, and Control Center timestamps use `UTC` (`YYYY-MM-DDTHH:MM:SSZ`), never local workstation timezones.
4. **Active Board Default:** Route all new issue intake and triage to **Hussh Action Items (Project 79)** via `.github/ISSUE_TEMPLATE/01-product-plan.yml`, `02-engineering-task.yml`, `03-bug-regression.yml`, and `python3 .agents/skills/planning-board/scripts/board_ops.py` (which defaults to `--board action-items`). Closed Project 73 (`--board engineering-core`) is read-only historical archive.
5. **Strict `YY.M.N` SemVer & Android `YYMMNNNNR`:** Never emit four-digit years (`2026.12.1`) or zero-padded months/sequences (`26.01.1`, `26.12.01`) on new tags. Android `versionCode` follows `YY * 10_000_000 + M * 100_000 + N * 10 + R` (`R` in `0..9`), enforced by `scripts/ci/release_version_control.py` and `scripts/ci/resolve-android-build-number.py`.
6. **Dark-Stage Hold Contract:** Respect `deploy/production-dark-stage-hold.json` in `.github/workflows/deploy-production.yml`. While `active: true`, use `stage_dark` at 0% public traffic. Only a verified isolated hotfix off the serving `vYY.M.N` tag can deploy live. The hold blocks `promote_dark_train=true` even for hotfixes. Clear the hold separately after explicit founder authorization for the verified train. All migration and release gates still apply. The active stage web, API, gateway, and dark sandbox warm pool (`HUSSH_SANDBOX_WARM_REPLICAS=1` by default, bounded `0..1` with `HUSSH_STAGE_DARK_WARM_REPLICAS=0` as an explicit cold opt-out) each keep one warm copy. After the new stage passes its route proof, the deploy untags older stage API and gateway copies and scales superseded `one-dark-*` warm pools to zero. A failed stage deploy leaves the earlier stage in place.

### Track a change from a worktree to production

A push records a branch. A merge records source integration. A deployment selects an image. Traffic and capability switches determine which behavior owners can use. Each transition needs its own evidence.

```bash
git fetch origin dev uat main
git worktree list --porcelain
git branch -vv
./bin/hushh agents pr-inbox --text
# Set PR to the pull request number under review.
gh pr view "$PR" --json url,author,baseRefName,headRefOid,state,mergeCommit,statusCheckRollup
# For merged PRs, list every canonical branch containing that exact merge.
merge=$(gh pr view "$PR" --json mergeCommit --jq '.mergeCommit.oid // empty')
if test -n "$merge"; then
  git branch -r --contains "$merge" --list origin/dev origin/uat origin/main
fi
git log --left-right --cherry-mark --no-merges --oneline origin/uat...origin/dev
git log --left-right --cherry-mark --no-merges --oneline origin/main...origin/uat
./bin/hushh agents release-parity --require-clean-upstream --live-cloud --require-serving-parity --text
```

1. Match each checkout to its PR by exact head. Inspect `git status --short --branch` and `git log --oneline @{upstream}..HEAD` inside each worktree with an upstream. Fetch that branch before trusting its tracking ref. Protect unpublished work.
2. Use the merge SHA for integration and the exact deployed SHA for runtime ancestry. Check `git merge-base --is-ancestor "$merge" "$deployed"` for each deployed component. Exit 1 means missing ancestry. Inspect equivalent patches, conflict resolutions, reverts and effective flags before judging feature coverage.
3. Stop promotion on conflicting migration numbers, missing upstream changes or unverified runtime identity. Reconcile through the [migration authority](migration-governance.md) and a reviewed back-sync into Dev. Qualify the resulting train again.
4. For each environment record the UTC time, source, web and API revisions, deploy SHAs, image digests, schema evidence and active switches. Resolve Cloud Run traffic to immutable revisions. The newest ready revision can receive zero traffic. Confirm the production `stage` tag on both services at 0% and preserve the public rollback targets. Trace Edge routes and warm pod digests separately because both endpoints may share them.

### Launch the dark stage and TestFlight

Start only when the release is merged to `main`, `Main Post-Merge Smoke Gate` passed on the merge commit, and the public revisions are the ones you expect. Neither command sends public traffic or submits anything to App Store review.

| Commit | What it is | Used for |
| --- | --- | --- |
| `HEAD_SHA` | The release branch head that passed the full check | The application that stage deploys |
| `MAIN_SHA` | The merge commit on `main` with a green smoke gate | Approval, the rollback copy and the TestFlight source |

Both must hold the same files. Compare `git rev-parse "$HEAD_SHA^{tree}"` with `git rev-parse "$MAIN_SHA^{tree}"`.

```bash
gh workflow run deploy-production.yml --ref main -f operation=deploy \
  -f sha="$HEAD_SHA" -f main_approval_sha="$MAIN_SHA" -f scope=all \
  -f backend_image_source=build-from-source -f phone_phase=standard \
  -f phone_rollback_sha="$MAIN_SHA" -f phone_rollback_qualification=main \
  -f drive_live_mode=preserve -f traffic_posture=stage_dark -f promote_dark_train=false

# About 12 minutes later, while the stage deploy is still running without a failure:
gh workflow run release-ios-appstore.yml --ref main -f sha="$MAIN_SHA" \
  -f backend_target=stage_dark -f dry_run=false \
  -f submit_for_review=false -f release_after_approval=false
```

- Leave `production_deploy_run_id` empty. It accepts only a stage deploy of the same commit, and here the commits differ.
- The upload has its own guard. It stops if the stage server does not hold the same files, so an early start can waste a build but cannot ship a mismatch.
- On release `26.12.15` stage took about 40 minutes and TestFlight about 39. On `26.12.16` they took 37 and 35.
- On `26.12.16` the early upload failed because no Mac was assigned within 15 minutes, so the time saved by starting early is not proven yet. If that happens, rerun the whole workflow. Its security clearance does not carry over to a partial rerun.
- A finished upload is not installable yet. Give the build to internal testers with the command below. It takes about 4 minutes.
- Afterwards confirm that the `stage` tag serves the release at 0%, the public revisions are unchanged, and the stage gateway uses the matching agent image. Then record the TestFlight build number in the Release Control Center.

```bash
gh workflow run ship-ios-testflight.yml --ref main -f upload_run_id="$UPLOAD_RUN_ID"
```

If `Validate dispatch and original upload provenance` runs for more than 5 minutes, cancel the run and start it again. It normally takes under 2 minutes, and the uploaded build is not affected.

### CLI Commands

```bash
# Verify zero version drift across Web, Backend, Private Pods, iOS, and Android
./bin/hushh release verify-versions

# Atomically bump config/release-version.json and sync all 7 manifests and lockfiles
./bin/hushh release bump 26.12.2
./bin/hushh release bump --next

# Realign all shipping manifests to config/release-version.json without advancing version
./bin/hushh release sync-versions

# Resolve the runtime release version for a target ring (Dev nightly or UAT/Prod)
./bin/hushh release resolve-version --channel dev --build-seq 1 --sha "$(git rev-parse --short=8 HEAD)" --json

# Compute the next sequential YY.M.N release version and Android versionCode (UTC clock)
./bin/hushh release next-version --json
./bin/hushh release android-code 26.12.1 --resubmit-slot 0

# Inspect full release-train ancestry, schema, version, and live cloud parity
./bin/hushh agents release-parity --require-clean-upstream --live-cloud --text

# Run release version, PR base policy, and documentation governance checks
python3 scripts/ci/test_release_version_control.py
python3 scripts/ci/verify-pr-base-policy.py --self-test
./bin/hushh docs verify
```

</details>
