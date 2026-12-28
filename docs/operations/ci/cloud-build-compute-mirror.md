# Cloud Build Compute Mirror

[Operations](../README.md) · [CI and releases](../releases/ci.md)

**Status:** Provisioned and smoke-verified, off by default | **Intent:** How-To + Reference | **Audience:** All Contributors and Coding Agents

When GitHub runners are busy, PR Validation can send its Linux lanes to
Google Cloud Build. Both backends use the same commit, lanes, shards, check
names and pass or fail rules.

## The rules

1. **GitHub Actions is the only verdict issuer.** Cloud Build never posts a
   check or status. The `Cloud Build Lanes` job reads each build's result and
   hands it to `CI Status Gate` under the original lane job names.
2. **Same entrypoint.** Each build runs the lane's job definition from
   `.github/workflows/ci.yml` at the tested commit: its env, steps, services and
   timeouts are read from that file, not restated. A step the mirror cannot
   reproduce fails the lane; nothing is skipped silently.
3. **Same commit.** Pull requests use GitHub's merge commit; merge queue entries
   use their own queue commit.
4. **Same lane selection and shards.** Lanes are chosen by evaluating the same
   `if:` conditions over the same Preflight Gate outputs. Web unit runs 1/3 to
   3/3 (or the UI contract plan), protocol runs three partitions and protocol
   database runs eight shards with a pgvector service.
5. **Right-sized machine tiers.** GitHub's Linux runner has 4 CPUs and 16 GB. The mirror
   splits lanes by memory profile: lightweight lanes (`Governance`, `MCP Package`, and
   `Integration`) run on Global default-pool `E2_HIGHCPU_8` (8 CPUs, 8 GB) when Global
   default-pool capacity is available (falling back to the regional pool when full),
   while memory-heavy lanes (`Web Core`, `Web Unit`, `Web Targeted`, `Protocol`,
   `Protocol Database`, and `Android Native`) remain on `16 GB`+ regional Cloud Build
   machines (`e2-standard-8` or `e2-standard-16` in the private pool, or
   `E2_HIGHCPU_32` without a pool), which keeps `tsc` and multi-worker suites out of
   the 8 GB memory ceiling.
6. **macOS stays on GitHub.** `iOS Native` runs on the `xcode-27` runner in
   every mode.
7. **One switch, instant rollback.** The repository variable `CI_COMPUTE_BACKEND`
   decides. Unset or `github` is exactly today's behaviour.
8. **Every build is labelled** with the commit, event, lane, pull request,
   GitHub run and an idempotency key, and links back from the job summary.
9. **Pull request code on Cloud Build never sees Secret Manager, Cloud Run,
   Cloud SQL or KMS.** The lane worker can write CI logs and results.
   Its access to the optional CI image repository is read-only.

## When to use it

1. Run the affected checks on your machine first.
2. Under normal load, let the free GitHub runners do the work. The organization
   has 20 Linux slots.
3. Use Cloud Build when jobs are waiting (four queued, or one waiting 30
   seconds) or when a merge-queue batch selects four or more Linux lanes.
   Running jobs alone on an ordinary pull request are not a reason.
4. Do not run `--lane all` as a routine step on an ordinary pull request. Name
   the one lane you need.

## The switch

| `CI_COMPUTE_BACKEND` | What happens |
| --- | --- |
| unset or `github` | Today's behaviour. The planner steps and `Cloud Build Lanes` are skipped. |
| `cloudbuild` | Linux lanes run on Cloud Build; their GitHub jobs show as skipped. |
| `auto` | Use Cloud Build when any Ubuntu load threshold below is met. |
| `shadow` | Both run. GitHub's result counts; the gate summary compares the two. |

To roll back, set the variable to `github` or delete it. The next run uses
GitHub runners. Running builds finish or are cancelled with their GitHub run.

Forks, runs without cloud credentials, manual runs and exact-source
qualifications stay on GitHub. The planner also keeps GitHub if it cannot
read Cloud Build inventory or if ongoing builds plus selected lanes exceed 96.

### How auto chooses a backend

Use the trusted base policy. Across `dev`, `uat`, and `main`, merge-queue
(`merge_group`) batches selecting at least four Linux lanes burst immediately
to Cloud Build when ongoing build quota and daily spend allow, keeping GitHub's
20 Linux runners free for preflight and control jobs. For pull requests with
iOS Native selected, auto requires at least 6 queued Ubuntu jobs or an oldest
wait of 60 seconds; otherwise four queued Ubuntu jobs or a 30-second wait
qualifies. Running pull request jobs alone cannot trigger a burst. Explicit
shadow and cloudbuild modes retain their queue overrides.

Before paid admission, all three modes check rolling regional execution
over the preceding 24 hours. At or above the configured USD 200 estimate,
GitHub retains the lanes. Incomplete inventory also keeps the lanes on
GitHub. The step summary and admission artifact explain spend fallbacks.
A manual developer submission refuses further work in either case.
GitHub and developer submissions record the observed pool SKU in a machine tag.
A failed lookup records `machine-unresolved`. For untagged or unresolved builds,
use an explicit machine override first. Otherwise read the exact configured
pool once per inventory and use its rate only for builds started at or after
its last update. Older or unverifiable history uses the highest supported
rate. The artifact counts pool-priced builds separately. Default-pool builds count toward the cap at their known `machineType` rate or
the highest supported rate when untyped. Unrecognized private pools,
invalid explicit tags, contradictory machine
evidence, and malformed build records still deny admission.
This check cannot reserve budget across concurrent preflights or stop
already admitted work. The estimate excludes disk and network costs.

The planner samples this repository only, with up to four concurrent requests,
30 distinct active runs and 100 latest jobs per run. A failed read discards the
sample and keeps GitHub. Check `ci_compute_backend.auto` in
`config/ci-governance.json` for the thresholds on an older base.

```mermaid
flowchart TB
  pf["Preflight Gate<br/>chooses compute"] -->|github| gh["Linux lane jobs<br/>on GitHub runners"]
  pf -->|cloudbuild| cb["Cloud Build Lanes<br/>one build per lane or shard"]
  gh --> gate["CI Status Gate<br/>same names, same rules"]
  cb --> gate
  ios["iOS Native<br/>always GitHub"] --> gate
```

## Parallel queues

GitHub and Cloud Build can both be busy at once. These rules keep one lane from
running twice and keep stale work from wasting quota.

- **Run once.** Each lane gets an idempotency key: a hash of the event, commit,
  base, lane, shard, the Preflight outputs the job reads, and the build config.
  Before submitting, the coordinator looks for builds with that key.
  - Succeeded: reuse it.
  - Queued or running (same run): wait for it; active builds owned by a different
    run are never attached so each active build has a single cancellation and retry
    owner.
  - Failed its checks: fail the lane. An explicit GitHub re-run submits once more.
  - Cancelled: run it again. A cancellation says nothing about the code.
  - Timed out or infrastructure error: retry once, then fail. An explicit GitHub
    re-run submits once more.
- **Never trust a label alone.** Anyone who can create builds can add labels.
  A build is reused only when it ran as the CI worker identity, its steps equal
  `deploy/ci.cloudbuild.yaml` from the base branch with the expected values
  filled in, it declares no other variables, it requests no secrets, and
  its commit, base, event, pull request, lane, log and result destinations equal
  the request, with no uploaded source and no extra build environment. Anything else is
  ignored, logged, and run fresh.
- **Pull request results never satisfy the merge queue.** The event is part of
  the key and is checked again before reuse.
- **Bounded download.** Fetching the code normally takes about a minute. A stalled
  fetch is stopped after 4 minutes and tried again in an empty folder, three times
  at most, then the build fails.
- **Cancellation parity.** A cancelled GitHub run cancels the builds it started.
  A new PR head attempts to cancel verified older GitHub builds for that PR.
  Only queued or working builds with earlier run IDs and different head and merge SHAs qualify.
- **Trusted tooling.** The coordinator, the policy, the build config and the lane
  runner come from the base commit. Only the job definition (`ci.yml`) and the
  code under test come from the tested commit, exactly as on GitHub.

## Who can use it

Any member of `developers@hushh.ai` can run lanes ahead of the official run with
their own Google sign-in. No shared secret, no copied token.

```bash
gcloud auth application-default login            # once
./bin/hushh ci cloudbuild --pr 1234 --lane all    # or --lane protocol-check
./bin/hushh ci cloudbuild --pr 1234 --lane web-full-suite-check@2/3 --wait
```

The builds carry the same key, so the official PR Validation run reuses a
matching success instead of running again. If your access is missing, the
command stops and says: ask to be added to `developers@hushh.ai`. That group
membership is the only thing to request; nobody gets individual grants.

Without a terminal, open Cloud Build in the Cloud Console for `hussh-ci-compute`
with your own Google sign-in to watch builds and read logs.

## Cost and quota

- `e2-standard-16` private pool workers bill per build minute. A full pull
  request is about 13 builds.
- Private pool quota: 2,400 concurrent CPUs in `us-central1`. The ceiling of 96
  builds at 16 CPUs uses 1,536 (64% of quota, retaining 864 CPUs headroom). On 24 December 2026 a ceiling of 24 sent 26 of 57
  runs back to GitHub runners.
- Default pool quota: 128 CPUs per region. 32 CPU machines fit only 4 at once and
  further builds wait in the Cloud Build queue, so lower the ceiling before
  removing the private pool.
- API quota: 90 build creations and 900 build reads per minute for the project.
- Logs and results live in `gs://hussh-ci-cloudbuild-logs-ci` for 14 days.
- Optional immutable dependency snapshots live in `gs://hussh-ci-dependency-cache`
  (regional `us-central1`, uniform bucket-level access, 30-day lifecycle delete).

## Regional dependency cache (`gs://hussh-ci-dependency-cache`)

`config/ci-governance.json` activates `dependency_cache_bucket: "hussh-ci-dependency-cache"`
with strict zero-trust pull request isolation:

- **Worker SA (`hussh-ci-cloudbuild-worker@hussh-ci-compute.iam.gserviceaccount.com`):**
  read-only `roles/storage.objectViewer` on `gs://hussh-ci-dependency-cache`.
  Pull request code cannot create, overwrite, or delete cached objects.
- **Trusted seeder SA (`hussh-ci-cache-seeder@hussh-ci-compute.iam.gserviceaccount.com`):**
  create-only `roles/storage.objectCreator` on `gs://hussh-ci-dependency-cache`
  (paired with `ifGenerationMatch=0` immutable writes in `scripts/ci/cloudbuild_cache.py`).
- **Clean miss fallback:** while the bucket is empty, unreachable, or stale,
  `cloudbuild_cache.py` logs the miss and falls back to normal installs without
  failing any lane.
- **Byte-identical runtime keys:** `deploy/ci-dependency-cache-seed.cloudbuild.yaml`
  runs inside the exact pinned `ci_compute_backend.lane_image` digest so glibc,
  Node, npm, Python, uv, and Java versions match worker lanes byte-for-byte.

One-time bucket, lifecycle, IAM, and dedicated Workload Identity Federation setup
(run with local Application Default Credentials; keep seeder OIDC separate from
`hushh-research-ci` so `pull_request` and `merge_group` runs can never impersonate
the seeder):

```bash
P=hussh-ci-compute; R=us-central1
CACHE_BUCKET=gs://hussh-ci-dependency-cache
WORKER=hussh-ci-cloudbuild-worker@$P.iam.gserviceaccount.com
SEEDER=hussh-ci-cache-seeder@$P.iam.gserviceaccount.com

gcloud storage buckets create "$CACHE_BUCKET" --project="$P" --location="$R" \
  --uniform-bucket-level-access --public-access-prevention
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":30}}]}' > cache-lifecycle.json
gcloud storage buckets update "$CACHE_BUCKET" --lifecycle-file=cache-lifecycle.json

gcloud iam service-accounts create hussh-ci-cache-seeder --project="$P"
gcloud storage buckets add-iam-policy-binding "$CACHE_BUCKET" \
  --member="serviceAccount:$WORKER" --role=roles/storage.objectViewer --condition=None
gcloud storage buckets add-iam-policy-binding "$CACHE_BUCKET" \
  --member="serviceAccount:$SEEDER" --role=roles/storage.objectCreator --condition=None
gcloud projects add-iam-policy-binding "$P" --condition=None \
  --member="serviceAccount:$SEEDER" --role=roles/logging.logWriter
gcloud projects add-iam-policy-binding "$P" --condition=None \
  --member="serviceAccount:$SEEDER" --role=roles/artifactregistry.reader
```

Seed `web`, `mcp`, and `uv` snapshots from a trusted `dev` or `main` commit
(pass `_KINDS="web mcp uv gradle next"` to include Gradle and Next.js caches;
`deploy/ci-dependency-cache-seed.cloudbuild.yaml` runs on the `hussh-ci-mirror`
private pool tagged `machine-e2-standard-16` so rolling 24h spend admission prices
every seed run accurately):

```bash
TRUSTED_SHA=$(git rev-parse origin/dev)
LANE_IMAGE=$(python3 -c 'import json; print(json.load(open("config/ci-governance.json"))["ci_compute_backend"]["lane_image"])')
gcloud builds submit --no-source --project=hussh-ci-compute --region=us-central1 \
  --service-account="projects/hussh-ci-compute/serviceAccounts/hussh-ci-cache-seeder@hussh-ci-compute.iam.gserviceaccount.com" \
  --config=deploy/ci-dependency-cache-seed.cloudbuild.yaml \
  --substitutions="_TRUSTED_SHA=${TRUSTED_SHA},_LANE_IMAGE=${LANE_IMAGE},_KINDS=web mcp uv"
```

## One-time setup (provisioned)

The dedicated zero-secret GCP CI compute project `hussh-ci-compute` (project
number `834516781809`) is provisioned and smoke-verified (build
`ac4e4636-4da0-4090-8447-3bd2d7f27fe9`). Isolating CI compute in its own
zero-secret project keeps pull request code away from `hushh-pda-dev`,
production/UAT secrets, Cloud Run, Cloud SQL, and KMS without changing existing
triggers on `hushh-pda-dev`. Any future infrastructure or IAM changes still
follow the
[safe infra preflight](../../../.agents/skills/repo-operations/references/safe-infra-change-preflight.md).
Names match `ci_compute_backend` in `config/ci-governance.json`.

The worker service account requires both `roles/storage.objectUser` and
`roles/storage.legacyBucketWriter` strictly on `gs://hussh-ci-cloudbuild-logs-ci`
(bare `roles/storage.objectCreator` is insufficient for Cloud Build `GCS_ONLY`
log bucket validation and flushing).

```bash
P=hussh-ci-compute; R=us-central1; N=834516781809
BUCKET=gs://hussh-ci-cloudbuild-logs-ci
WORKER=hussh-ci-cloudbuild-worker@$P.iam.gserviceaccount.com
SUBMITTER=hussh-ci-cloudbuild-submitter@$P.iam.gserviceaccount.com
GROUP=group:developers@hushh.ai

# Log bucket: uniform access, no public access, 14 day lifecycle.
gcloud storage buckets create "$BUCKET" --project="$P" --location="$R" \
  --uniform-bucket-level-access --public-access-prevention
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":14}}]}' > lifecycle.json
gcloud storage buckets update "$BUCKET" --lifecycle-file=lifecycle.json

# Worker: runs pull request code; scoped strictly to the CI log bucket.
# Cloud Build GCS_ONLY log buckets require roles/storage.objectUser plus
# roles/storage.legacyBucketWriter on the bucket to validate and flush logs.
gcloud iam service-accounts create hussh-ci-cloudbuild-worker --project="$P"
gcloud storage buckets add-iam-policy-binding "$BUCKET" \
  --member="serviceAccount:$WORKER" --role=roles/storage.objectUser
gcloud storage buckets add-iam-policy-binding "$BUCKET" \
  --member="serviceAccount:$WORKER" --role=roles/storage.legacyBucketWriter

# Submitter: what PR Validation signs in as.
gcloud iam service-accounts create hussh-ci-cloudbuild-submitter --project="$P"
gcloud projects add-iam-policy-binding "$P" --condition=None \
  --member="serviceAccount:$SUBMITTER" --role=roles/cloudbuild.builds.editor
gcloud projects add-iam-policy-binding "$P" --condition=None \
  --member="serviceAccount:$SUBMITTER" --role=roles/cloudbuild.workerPoolViewer
gcloud iam service-accounts add-iam-policy-binding "$WORKER" --project="$P" \
  --member="serviceAccount:$SUBMITTER" --role=roles/iam.serviceAccountUser
gcloud storage buckets add-iam-policy-binding "$BUCKET" \
  --member="serviceAccount:$SUBMITTER" --role=roles/storage.objectViewer

# Dedicated identity pool: only ci.yml, only pull_request and merge_group.
gcloud iam workload-identity-pools create github-actions-ci-mirror \
  --project="$P" --location=global
gcloud iam workload-identity-pools providers create-oidc hushh-research-ci \
  --project="$P" --location=global --workload-identity-pool=github-actions-ci-mirror \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.event_name=assertion.event_name,attribute.job_workflow_ref=assertion.job_workflow_ref \
  --attribute-condition="assertion.repository == 'hushh-labs/hushh-research' && assertion.job_workflow_ref.startsWith('hushh-labs/hushh-research/.github/workflows/ci.yml@') && assertion.event_name in ['pull_request', 'merge_group']"
gcloud iam service-accounts add-iam-policy-binding "$SUBMITTER" --project="$P" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/github-actions-ci-mirror/attribute.repository/hushh-labs/hushh-research"

# Developers: group bindings only, never user: bindings.
gcloud projects add-iam-policy-binding "$P" --condition=None --member="$GROUP" --role=roles/cloudbuild.builds.editor
gcloud iam service-accounts add-iam-policy-binding "$WORKER" --project="$P" \
  --member="$GROUP" --role=roles/iam.serviceAccountUser
gcloud storage buckets add-iam-policy-binding "$BUCKET" --member="$GROUP" --role=roles/storage.objectViewer

# Private pool with 16 vCPUs / 64 GB per worker.
gcloud builds worker-pools create hussh-ci-mirror --project="$P" --region="$R" \
  --worker-machine-type=e2-standard-16 --worker-disk-size=100

# Turn it on in shadow first; roll back by setting github.
gh variable set CI_COMPUTE_BACKEND --repo hushh-labs/hushh-research --body shadow
```

Do not reuse `github-actions-dev/providers/hushh-research-dev` or
`github-actions-dev-deployer`: they carry deploy powers and are bound to other
events. Onboarding a developer means adding them to `developers@hushh.ai` in
Google Workspace, nothing else.

## Pre-baked CI image (release owner only)

PR #11837 adds a build recipe. The default lane image remains
`mirror.gcr.io/library/ubuntu:24.04` until a reviewed digest change lands.
Use a reviewed checkout containing the recipe. Confirm the Artifact Registry
Docker repository `ci` exists in `hussh-ci-compute`, region `us-central1`.
Set `CI_IMAGE_PUBLISHER` to the dedicated publisher service account email.
It needs source read, logging and repository write access. Keep publisher
credentials and write access out of lane jobs.

From the repository root, run the recipe in Bash. The temporary build context
contains only the four inputs so repository ignore rules cannot drop the
bootstrap script or Gradle wrapper.

```bash
( set -eu; context=$(mktemp -d); trap 'rm -rf "$context"' EXIT
  cp deploy/ci-base.Dockerfile scripts/ci/cloudbuild-lane-bootstrap.sh \
    hushh-webapp/android/gradle/wrapper/gradle-wrapper.{jar,properties} "$context/"
  gcloud builds submit "$context" --project=hussh-ci-compute --region=us-central1 \
    --service-account="projects/hussh-ci-compute/serviceAccounts/${CI_IMAGE_PUBLISHER:?}" \
    --config=deploy/ci-base-image.cloudbuild.yaml --format='value(results.images[0].digest)' )
```

1. Record the successful build ID and returned digest. Smoke-test that exact
   digest in isolated Web Core, Protocol and Android lanes. Check for
   `Verified CI base image, skipping package installation.` and compare
   results and artifacts with the Ubuntu lanes. A missing or stale tool cache
   triggers normal Ubuntu setup. A successful fallback alone does not prove
   the image is ready.
2. After smoke passes, change only `ci_compute_backend.lane_image` in
   `config/ci-governance.json` through review. Use
   `us-central1-docker.pkg.dev/hussh-ci-compute/ci/ci-base@sha256:<64 hex digits>`
   with the returned digest. Never pin a tag. Run
   `python3 scripts/ci/test_ci_compute_backend.py`.
3. Compare cold pulls, setup and total elapsed time on equivalent runs.
   Restore the prior Ubuntu image value through review if results diverge.
   Changing the image leaves the backend switch and verdict authority intact.

## Target state and full outage mode

Today GitHub is primary (`primary: github` in the policy). The target is the
reverse: Cloud Build runs the lanes first and GitHub Actions is the automatic
backup, so a runner shortage or a GitHub Actions outage needs no manual step.
This section is design only; nothing in it is built or applied.

**What stops when GitHub Actions is down.** The required `CI Status Gate` check
is pinned to the GitHub Actions app (id 15368), merge queue `merge_group` runs
never start, the deploy workflows cannot run, and TestFlight uploads stop.

**Design answers (not built yet).**

1. **One verdict identity.** A dedicated "Hussh CI" GitHub App publishes
   `CI Status Gate` from real exit codes, whichever engine ran the lanes. Both
   engines publish as that one App, so the ruleset pin moves once, at cutover,
   and never again. Its private key lives only in Secret Manager, readable only
   by a separate verdict publisher identity (never the worker, which runs pull
   request code), and in a protected Actions environment unavailable to forks.
   Lane config is always read from the base branch.
2. **Backup trigger.** If Cloud Build has not started a lane within 10 minutes,
   Actions runs it.
3. **Deploys.** `scripts/ops/cloudbuild_release.sh` (to be written) runs the dev, uat
   and dark production lanes on Cloud Build. Dark production deploys at 0%
   traffic under the stage tag. Production, dark and live, is limited to the
   `deploy-production` team; shifting live traffic also needs the founder's
   explicit yes and respects any production freeze.
4. **iOS.** A documented local command on a team Mac with the same scripts and
   signing inputs builds the app. Upload stays a separately approved step.

**Cutover, in order.**

1. Run `shadow` until about 20 consecutive runs match.
2. Create the Hussh CI App and re-pin the rulesets (founder yes).
3. Teach `scripts/ci/require-deploy-sha-on-main.sh` (checks app id 15368) and
   `scripts/ci/queue_combined_result.py` (reads Actions jobs and artifacts) to
   accept the Hussh CI App.
4. Set `primary` to `cloudbuild`.

Until then, if GitHub Actions is down, follow this section; never bypass the
required check by hand.

## Lowering the cost of a burst

**Now.** Paid machines start only when jobs are queued. `deploy/ci.cloudbuild.yaml`
uses a blobless partial clone (`--filter=blob:none`) so every lane retains full
commit history while cutting download volume, and restores pre-seeded dependency
archives (`web`, `mcp`, `uv`, `next`, `gradle`) from `gs://hussh-ci-dependency-cache`.

**Proposed, not built.** Interruptible (Spot) runners on Google Kubernetes Engine
that scale to zero, with a fast local disk and a dependency cache in the same
network. The [disabled blueprint](gke-spot-arc-nvme-runners.md) creates nothing.
Its cost and speed have not been measured, and it cannot run most lanes yet.

## Known gaps

- In `cloudbuild` mode, `queue_combined_result.py` reuses a large
  (>= 3,000-file) pull request receipt only when every non-mirrored GitHub job
  and `Cloud Build Lanes` succeeded AND the attempt-bound
  `cloudbuild-telemetry` artifact proves all 18 mirrored Linux lanes (including
  Governance, all 8 database shards, and unit shards, plus `auth_health: true`
  when auth-health paths changed) succeeded for the exact base and event;
  missing, expired, shadow-mode, or incomplete verdicts fail closed and rerun
  combined checks.
- GitHub Actions caches do not share storage with Cloud Build. Cloud Build
  restores its own seeded 5-kind dependency cache (`web`, `mcp`, `uv`, `next`,
  `gradle`) from `gs://hussh-ci-dependency-cache` and fails open to clean
  installs on a lockfile miss until re-seeded by
  `deploy/ci-dependency-cache-seed.cloudbuild.yaml` using the isolated seeder
  identity. Explicit workflow setup steps still run.
- Artifacts go to the log bucket, not the GitHub run.
- Pull request code can make its own lane pass on either engine; code review
  and the base-branch tooling are the guard, as today.

<details>
<summary><strong>For coding agents: contracts</strong></summary>

- Policy: `config/ci-governance.json` key `ci_compute_backend`. Code reads names from it; never hardcode identities.
- Coordinator: `scripts/ci/ci_compute_backend.py` (`plan`, `run`, `cancel`, `submit`, `identity`, `lanes`).
- Build: `deploy/ci.cloudbuild.yaml`, one build per lane or shard, no publish step, no secrets.
- Cache seeder: `deploy/ci-dependency-cache-seed.cloudbuild.yaml`, trusted `dev`/`main` commits only, isolated create-only seeder SA.
- Lane runner: `scripts/ci/cloudbuild_lane_runner.py` with `scripts/ci/gha_workflow.py` (GitHub expression rules) and `scripts/ci/cloudbuild-lane-bootstrap.sh`.
- Contracts: `python3 scripts/ci/test_ci_compute_backend.py` proves selection parity, the unchanged default graph, gate wiring, the decision tables and adoption trust.
- Adding an action to a Linux lane needs an equivalent in the lane runner, or the parity test fails.

</details>
