# Branch And Runtime Ops
Use this reference for repo-operations tasks involving branch preservation,
push safety, local runtime terminals, deploy cadence, and UAT release gates.

## Branch Preservation And Active-Base Worktrees

1. Record `git status --short --branch` and `git worktree list` before branch, CI, deploy, PR, or hotfix work.
2. Keep the primary root workspace parked cleanly on the **active base branch** (`dev` for normal dev work, or `uat` when explicitly operating on UAT) and synced with `origin/<active-base>`. Never park dirty task experiments directly on the root checkout.
3. Create an **ephemeral registered task worktree** from fresh `origin/<active-base>` (under `~/.local/share/hushh-task-worktrees/<task>`, registered in the task ownership register per `.agents/instructions.md`) for code/config edits, merges, or sync PRs. When continuing an active user-named feature branch or open PR worktree, keep working there instead of spawning redundant "phase N" branches.
4. When a fix spans multiple kept branches (`main`, `uat`, `dev`), land to the upstream destination first and cherry-pick or merge cleanly downstream using registered task worktrees; do not invent long-lived aggregation branches.
5. If you discover an orphaned branch or worktree you created earlier, migrate its unique commits onto the right kept target, remove the stray ref and worktree, and state the correction.
6. HARD CLEANUP & MULTI-WORKTREE SYNC RULE: every task worktree binds to a canonical
   base branch (`dev`, `uat`, or `main`) and merges all unique commits into
   `origin/<base>` through the governed PR queue before teardown. Fetch and
   fast-forward the root active-base checkout (`dev` or `uat`) and local base
   tracking refs after merge so parallel checkouts stay in sync. Before clearing
   caches, unlinking `node_modules`/`.venv` symlinks, or removing a worktree,
   audit `git worktree list`, `git status --short`, open PRs, and active
   processes (`ps`/`lsof`) across simultaneous peer worktrees so in-flight peer
   edits and shared dependencies are never disturbed. Verify every unique
   commit/file is represented on `origin/<base>` (`git --no-pager log
   --oneline origin/<base> | grep <subject>`), close any throwaway PR, remove
   only the registered task worktree without `--force`, and delete task-owned
   local/remote temporary branches once merged. Preserve all unrelated peer
   worktrees and untracked env/Firebase configs.
7. DOWNSTREAM DELTA ORCHESTRATION (`main -> uat -> dev`): synchronize `Main -> UAT`,
   `Main -> Dev`, and `UAT -> Dev` downstream by behavior while preserving
   destination-owned migrations and overlays, regenerating destination-scoped
   contracts (`CapabilityGraphV1`, UI contracts) against the target base, and never
   wholesale-promoting `dev` upward into `uat` or `main`.

## Shared Branch A Teammate Is Actively Pushing

Use this when asked to "pull main into" or "update" a feature branch that
another developer is also pushing from a different machine (for example a
long-lived integration branch like `kai-voice-level3`).

1. Identify the canonical branch name exactly. A `feat/<name>` and a bare
   `<name>` (and any `<name>-main` or `backup/<name>-*`) can all coexist on
   `origin`; confirm with `git ls-remote --heads origin '*<name>*'` and treat the
   most recently advanced, least-behind-`main` ref as canonical.
2. `git fetch origin <branch> main` first, then read `git rev-list
   --left-right --count origin/main...origin/<branch>`.
3. If `origin/<branch>` is already `0` behind `origin/main`, the teammate has
   already merged `main`. Do not start a local `git merge origin/main` — that
   races their push and can manufacture hundreds of phantom conflicts against a
   stale local line.
4. In that case, sync local to their authoritative remote with
   `git merge --ff-only origin/<branch>` (or `git switch -c <branch> --track
   origin/<branch>` if absent locally), then verify
   `origin/<branch>..origin/main` is empty.
5. Only run an actual `git merge origin/main` when `origin/<branch>` is
   genuinely behind `main` AND no teammate push is in flight. If a merge yields
   a very large conflict set, the local base is almost always stale — re-fetch
   and re-check canonical identity before resolving anything.
6. Never force-push or reset a shared branch a teammate is pushing. Preserve any
   superseded local line under a `_safety/<name>-...` tag before discarding it.

## Commit And Push Safety

1. Before every commit or push, classify remaining dirty files as included,
   intentionally excluded, or blocking.
2. If the user asks to push the full tree, run secret hygiene first and stage
   the full tree unless a file is unsafe to publish.
3. Before every PR update, verify commits in `origin/<actual-destination>..HEAD`
   carry DCO signoff trailers; confirm the PR target first.
4. After subtree sync, merge, rebase, squash, or automated repair, rerun the
   DCO signoff check before pushing.
5. For `.agents/`, docs, config, scripts, or governance surfaces, rerun the
   governance orchestrator after final local edits.

## Main source changes

Current branch rules require a pull request. Use the ordinary merge queue or the
named-owner PR route in [Admin SOP](admin-release-sop.md). Organization-admin
credentials do not authorize bypassing the required PR, CI or applicable review.
An emergency production deployment is a separate operation and does not permit a
direct source push.

## Runtime Terminals

### Start with the smallest failing journey

1. Record the candidate commit, base and affected surface. Run the exact failing action before editing. Keep one nearby case that already works as a control. Capture status codes, timings and visible results without request bodies, personal data or credentials.
2. Use three agent-owned terminals so proxy, backend and web logs stay separate. Start from the active base or the isolated worktree containing the change. Confirm the configured cloud project, database and pod revision. A local web page can reach shared data and a deployed pod. Use the [reviewer preflight](../../reviewer-app-testing/references/reviewer-rehearsal-preflight.md) before signed-in tests.
3. Replay both cases after the change. For chat, verify the visible response, tool receipt and restored conversation separately. Check interruption, immediate follow-up, background return and reload. Use `?perf=1` for frame pacing and measure the first visible response separately from server completion and cold compilation.
4. Check the fetched base against the tested commit before pushing. Inspect the intersecting change and rerun affected paths if it moved. Preserve any unique work if the earlier base is no longer an ancestor. Run hosted gates on the resulting head. A local pass cannot certify a deployed revision or physical device.

| Order | Command | Ready when |
| --- | --- | --- |
| 1 | `./bin/hushh proxy --mode local` | The intended instance listens on the configured loopback port |
| 2 | `./bin/hushh backend --mode local --reload` | The worker reports application startup complete |
| 3 | `./bin/hushh web --mode local` | The affected route and its required API requests succeed |

Session Naming Standard: At completion, name and summarize the task/session with a clear, professional, descriptive title reflecting the scope (e.g., `Fix Setup Onboarding, Morphy KYC Polish & Local Server Stack`).

Notes:

- `--reload` on the backend is the native hot-restart: code edits auto-restart
  the worker, so most "restart" needs are handled without a manual kill.
- The proxy must be running (terminal 1) before the backend. The backend
  auto-detects an existing proxy listener on `127.0.0.1:<CLOUDSQL_PROXY_PORT>`
  (local default `6543`) and reuses it instead of spawning its own. If you run
  the backend without a standalone proxy, it will still start its own proxy as a
  child — but the canonical, telemetry-isolated flow is the three terminals
  above.
- Visible OS terminal windows (`./bin/hushh terminal proxy|backend|web`) are
  opt-in: use when the developer explicitly wants to watch logs themselves, or
  for a detached long-running session the agent does not need to read.

### What each component binds (all three)

1. Cloud SQL proxy (`./bin/hushh proxy --mode local` →
   `scripts/runtime/run_proxy_local.sh`) binds `127.0.0.1:6543` (local default
   `CLOUDSQL_PROXY_PORT`) to the configured Cloud SQL instance (e.g.
   `hushh-pda-uat:...:hushh-uat-pg`). Confirm in logs:
   `Starting Cloud SQL proxy for <instance> on 127.0.0.1:6543`.
2. Backend (`./bin/hushh backend --mode local --reload`) runs uvicorn on `:8000`
   (ENVIRONMENT=development for local). Confirm: `Uvicorn running on
   http://127.0.0.1:8000` and `Application startup complete`.
3. Keep Turbopack on `:3000`. An external dependency link can escape its resolver root. Stop only the owned listener and retain the activated profile. Never install through the link or change bundlers to work around it.
   Use a physical install in a fresh worktree. On macOS with APFS, from `hushh-webapp`, set `source_web` to the trusted source web directory with a physical install. Run `test -n "$source_web" && test ! -e node_modules && test ! -L node_modules && test ! -L "$source_web/node_modules" && cmp package.json "$source_web/package.json" && cmp package-lock.json "$source_web/package-lock.json" && cp -cR "$source_web/node_modules" node_modules && node ../scripts/ci/reuse-local-node-modules.mjs`. Check free space first. If validation fails, keep the server stopped and use the locked install in a clean checkout.
   Follow the host resource guard. On large hosts, bound V8 old space explicitly for local validation, for example `NODE_OPTIONS=--max-old-space-size=4096 RAYON_NUM_THREADS=2 npm run dev -- --hostname 127.0.0.1 --port 3000` with the local profile active. Measure the listener’s physical footprint after compilation and warm navigation. The heap setting does not cap process memory.

### Connected Chat on localhost

Run `./bin/hushh doctor --mode local` and check the owner and address of each
listener with `lsof -nP -iTCP -sTCP:LISTEN`. A page load only proves the web
server answered. Before a signed rehearsal, check the following in order.

1. Use the exact browser origin, including scheme, hostname and port. Dev allows
   `http://localhost:3000` and `http://127.0.0.1:3000`. These have separate browser
   storage. If a teammate owns `[::1]:3000`, use the IPv4 command above only
   after confirming `127.0.0.1:3000` is free. Keep other sessions untouched.
2. In a headless browser, verify a request from that page to the local API
   succeeds. Check the Dev gateway preflight for the intended method and
   headers. An HTTP 204 without a matching `Access-Control-Allow-Origin`
   blocks the browser. Use an admitted origin instead of widening CORS.
3. Record the web and API commits separately from the serving gateway and Pod
   images. Compare the platform digest when the published image is an index.
   A prepared image or a ready standby alone cannot identify the owner's
   running Pod. Keep synthetic loopback storage separate from personal vaults.
4. Report cold compilation, first visible text, tool completion and restored
   state separately. Label the runtime profile and active capabilities when
   measuring prompt size. Keep signed-in browser work in the background and
   leave the person's selected tab and focus unchanged.

Before running the local pre-PR checks, compare `git diff --stat origin/dev...HEAD`
with `git diff --stat origin/dev HEAD` using the freshly fetched destination.
The first shows your changes since the common ancestor. The check selector
uses the second. If upstream changes pull unrelated code into the check,
reconcile the destination once and rerun the affected checks on the combined
tree. Preserve the history of published branches.

Before a shared Dev deployment, run the workflow's read-only release input
check from the reviewed Main checkout. Use the freshly fetched Dev candidate
and Main control commits. A green application check alone can miss a changed
sandbox reconciler. If the check fails, sync the reviewed tooling downstream
and qualify the new commit before dispatch.

```bash
sha=$(git rev-parse origin/dev)
main=$(git rev-parse origin/main)
PYTHONPATH=scripts/ci python3 - "$sha" "$main" <<'PY'
import sys
from uat_exact_ci import verify_privileged_release_inputs
verify_privileged_release_inputs(sys.argv[1], sys.argv[2])
PY
```

### Native restart playbook (agent-driven)

1. Prefer the built-in hot-reload first: with `--reload` running, a code change
   restarts the backend worker automatically — no manual restart needed.
2. For a full restart, stop only the affected task-owned process. Confirm
   its listener has closed on the intended address before relaunching.
3. Relaunch the same in-session command(s) from the three-terminal list; keep
   each terminal in the agent so telemetry resumes streaming immediately.
   Restart only the component that changed — e.g. backend code edits restart the
   backend terminal, frontend edits restart the web terminal, and the proxy
   rarely needs a restart.
4. Do not claim restart success until backend health and web origin respond
   (probe `./bin/hushh doctor --mode local` and the web origin / backend
   `/docs`).
5. If the frontend does not bind, verify package-local Next resolution and
   repair through canonical bootstrap (`./bin/hushh bootstrap --mode local`)
   before retrying.
6. For container-based local stacks, use `./bin/hushh compose up`,
   `./bin/hushh compose logs <service>`, and `./bin/hushh compose health` for
   the equivalent in-session telemetry and restart loop.

## Merge, Deploy, And UAT

1. `merge to main` means land and monitor through `Main Post-Merge Smoke` only.
2. **Dev intake** owns feature integration; protected UAT accepts selected,
   dependency-complete work and UAT-specific changes. Governed operations/hotfix work may branch from
   `origin/main` and open a PR directly into `main` by actor identity. Required
   CI, queue/Admin SOP and landed smoke still apply. Preserve the legacy train,
   and never transplant a dependent branch onto Main without its dependencies.
   Keep repository `allow_auto_merge` enabled; a Main merge is not a deployment.
3. Deployment is separate on every branch. All explicit deployment entrypoints run from `main`; Dev and UAT application
   content stays in their own protected branches. UAT qualifies its exact
   assembled application revision without a mandatory Dev deployment. Follow
   [Admin SOP](admin-release-sop.md) and the CI runbook's Main-owned release
   control; source synchronization is not deployment authorization.
4. Monitor `PR Validation`, `Queue Validation`, `Main Post-Merge Smoke`,
   `Deploy to UAT`, and RCA-triggered release authority runs until terminal.
5. Core runs in `queued`, `in_progress`, or `requested` state mean the task is
   not complete.
6. For UAT runtime failures, start with the repo RCA command and classify
   secret drift, runtime mounts, DB drift, and semantic breakage before editing.

## Adaptive Smart-Timer Monitoring Contract

Canonical org-wide reference: [Adaptive Smart-Timer Monitoring Skill](https://wiki.hussh.si/wiki/skills/smart-timer-monitoring).

Apply this cadence whenever monitoring CI runs, merge queues, Cloud Builds, Cloud Run deploys, database migrations, TestFlight/App Store builds, or multi-hour runs:

1. **Mandatory Fast-Fail Opening Window (All Runs):** For the first 5 to 6 minutes of any run (including 60+ minute jobs), poll at **60 to 120 seconds** so early lint, typecheck, auth, quota, admission, migration, or build failures are diagnosed and patched immediately. Never start any run with a long blind timer.
2. **Standard Jobs (< 60 min expected duration):** Enforce a **hard 2-minute (`120s`) ceiling**, tightening to **30 to 90 seconds** whenever the active step is a short gate/finalization step or within ~2 minutes of expected completion.
3. **Verified Long Jobs (60+ min expected duration, only after passing the opening window):** Scale proportionally to **~10% of estimated remaining runtime**:
   - **3+ hours remaining:** **15-minute hard cap** (never sit blind for 30 to 60 minutes).
   - **60 to 180 minutes remaining:** **5 to 10 minutes** (e.g., ~5m at 60m remaining, ~10m at 120m remaining).
   - **15 to 60 minutes remaining:** **2 to 5 minutes**.
   - **Automatic landing taper:** Tighten back to **<= 2 minutes (`120s`)** under 15 minutes remaining, and **30 to 60 seconds** in the final 3 minutes.
4. **Failure, Stall, and Noise Discipline:** On any failure, cancel pending timers and diagnose/patch immediately. If a step shows zero progression past its expected ceiling, inspect job logs before rescheduling. Keep unchanged interim check-ins to one concise status line and avoid blocking shell `sleep` loops.

## DB Release Gate

For changes touching DB migrations, DB contracts, or the release manifest:

1. Run DB release-contract verification from the exact code SHA.
2. Run live UAT schema verification and save a report.
3. If UAT lacks a required table, column, function, trigger, or version, apply
   only the specific ordered migration needed and rerun the live guard.
4. Report the DB guard separately from app deploy health.

## Live Environment Checks

1. Branch protection, merge queue, release authority, and production deploy governance need live GitHub or runtime verification.
2. Firebase Auth readiness requires checking shared auth project, API key restrictions, auth domain, authorized domains, phone provider state, and app verification flag separately.
3. Local real-SMS throttling is not proof that UAT auth is misconfigured.

## Native Auth-Health Fallback Retirement

Keep the scheduled GitHub health workflow as fallback until UAT and Production each have two distinct, genuine healthy native scheduled executions for the exact qualified image and identities, and each native timer is restored to `17 * * * *` UTC. A manual execution or image build does not count. Preserve execution, health-event, identity and timer receipts. Only after both environments qualify may a reviewed Main source PR remove the GitHub `schedule` trigger; preserve `workflow_dispatch`, protected-list checks and manual monitoring actions. The operator contract is in [`deploy/observability/README.md`](../../../../deploy/observability/README.md).
