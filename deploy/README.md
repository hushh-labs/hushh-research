# Hussh Deployment Package

This directory contains Cloud Build definitions and environment-provisioning
helpers used by the governed GitHub deployment workflows. It is not a manual
Cloud Run deployment runbook.

## Release authority

Use the canonical
[Admin merge and release SOP](../.agents/skills/repo-operations/references/admin-release-sop.md)
for merge queue, explicit Admin PR landing, exact-SHA UAT/production dispatch,
monitoring, evidence, rollback, and branch restoration.

Runtime traffic authority belongs to these workflows:

1. [Deploy to Dev](../.github/workflows/deploy-dev.yml)
2. [Deploy to UAT](../.github/workflows/deploy-uat.yml)
3. [Deploy UAT One Chat Backend Only](../.github/workflows/deploy-uat-one-chat.yml)
4. [Deploy to Production](../.github/workflows/deploy-production.yml)

The existing Dev/UAT workflows also expose a fixed private
[PLG qualification target](plg/README.md). Its typed isolated receipt is not
shared-environment acceptance or authority to promote production traffic.

Humans dispatch governed workflows. Do not deploy images, mutate Cloud Run
traffic, or repair CORS/runtime variables with direct `gcloud builds submit`,
`gcloud run deploy`, `gcloud run services update`, or `update-traffic` commands.
The workflow identity, provenance labels, bounded verification, and rollback
receipts are part of the release contract.

## Normal UAT dispatch

The workflow runs from reviewed `main`; the application comes from protected
`uat` history. Direct UAT does not require a preceding Dev deployment. Qualify
the exact protected UAT tip against the actual accepted serving base. Main smoke
alone cannot qualify a Main-only application SHA.

Use the Main-owned **Deploy to UAT** workflow with `operation=inspect`.
Leave `preserve_paused_drive_worker` off for this read-only inspection. Its validator
rejects enabled release options before authentication. Inspection reports
the protected source, serving revisions and current CI status. It cannot
change workers or deploy services.

```bash
gh workflow run deploy-uat.yml --ref main -f operation=inspect -f preserve_paused_drive_worker=false
```

Wait for any current qualification to finish. Investigate a failed check before
retrying. When inspection reports missing qualification, run **PR Validation**
on the protected UAT branch using the observed serving base. Inspect again
after success to obtain the exact run, attempt and base.

```bash
gh workflow run ci.yml --ref uat -f scope=all -f uat_base_sha="$SERVING_BASE"
```

Start a separate deployment from Main with the verified pins. Keep the deployment
default `preserve_paused_drive_worker=false` unless the independent
[Drive checks](../.agents/skills/uat-scoped-deploy/references/deploy-proof.md) find paused standalone workers to preserve.

```bash
gh workflow run deploy-uat.yml --ref main -f operation=deploy -f scope=auto \
  -f sha="$QUALIFIED_UAT_SHA" -f ci_run_id="$CI_RUN_ID" \
  -f ci_run_attempt="$CI_RUN_ATTEMPT" -f ci_base_sha="$SERVING_BASE"
```

New deployments require all qualification pins and validate them before security,
capacity or mutation jobs start. Admission repeats current CI, reviewed authority,
protected-tip and live-base proof under the mutation lock. The separate protected
Deployment Security job remains mandatory. Operators need no personal cloud
admin login or copy of its credential. An inspection result grants no release authority.

`scope=auto` compares each serving service with the selected application and covers
accumulated changes. Force a lane only with complete target-to-serving delta proof.
Ordinary UAT requires an explicit qualified SHA. Review the full
PR delta from the serving base before merging. If other developers' changes
would be included, obtain explicit approval for the identified PRs or prepare
an isolated candidate. The legacy isolated path also requires
`approved_scope='<serving-backend-SHA>:<serving-frontend-SHA>:<PR-number>=<PR-head-SHA>'`.
There the landed tree must match the pinned PR head, and the
PR comparison base must match the qualified serving tree. A concurrent landing
that changes the approved delta or a serving-base change requires requalification.
Use the separately protected `uat-isolated` source when the shared branch
contains changes outside the approved scope. Start it at the observed serving
SHA and land the reviewed release PR there. Dispatch the full qualification from
Main with the exact isolated application commit, its Git tree and the observed
serving baseline:

```bash
gh workflow run ci.yml --ref main -f scope=all \
  -f uat_candidate_sha=<protected-isolated-tip> \
  -f uat_candidate_tree=<git-tree-of-isolated-tip> \
  -f uat_base_sha=<observed-serving-base>
```

Each selected lane tests a disposable checkout at the application SHA with
reviewed Main validation tooling. Deployment uses the original application
tree and rechecks shared build recipes, credentialed migration controls, the
exact Main CI attempt and both serving revisions. Set `source_branch=uat-isolated`
on inspection and deployment from the protected `main` caller. Both sources
share the same UAT runtime and release lock.

A failed first deploy attempt can be ignored during selection only with complete,
rechecked job/step evidence that its explicit runtime-mutation boundary and all
mutators were skipped. Legacy failures without that marker, reruns, unknown
operations and uncertain outcomes remain blocked. This only allows inspection of
older independently qualified receipts; it never supplies acceptance by itself.

UAT defaults `backend_image_source=auto`. When the exact accepted Dev backend
attempt records a verified executable image, UAT revalidates that same
run/attempt/artifact pin and copies its immutable digest into UAT's registry.
The canonical image resolver checks the copied manifest and requires its
executable digest to equal Dev's accepted digest. Frontend images continue to
build with UAT configuration.

Historical Dev receipts without image metadata use the existing source build.
Present but invalid image metadata, missing source images, copy permission
failures and digest mismatches stop the run; they cannot silently trigger a
source build. An operator may explicitly select `build-from-source`, or require
proof with `promote-from-dev`. All UAT migration, provider, candidate, semantic,
worker, traffic, provenance and rollback gates still run. Image reuse removes a
duplicate build; actual deployment duration still requires hosted measurement.
See [the repository-scoped IAM plan](iam/README.md#uat-image-promotion) before
enabling cross-project image reads. IAM grants require separate authorization.

After migrations and preservation checks, a frontend image can roll out at zero
traffic in the same Cloud Build as the backend candidate and provider probes.
A still-building image waits in an independent branch after backend image and
runtime-IAM verification. Its exact run/attempt image build must succeed before
the existing manifest resolver verifies raw bytes and pins the executable digest.
The canonical frontend steps consume only that pin; GitHub collects its original
native [build-step output](https://docs.cloud.google.com/build/docs/api/reference/rest/v1/projects.builds#Results)
instead of resolving the tag again. The raw manifest artifact is fetched by that
immutable index and independently revalidated. Exact build-step wait timing is
reported separately from pin collection; wait can overlap provider probes and
does not by itself measure critical-path cost. A failed image build,
digest mismatch or missing/misbound receipt fails the required build or release.
The UAT scheduling adapter derives every frontend check,
secret binding and deploy step from the shared frontend template, with separate
substitutions for its runtime identity, image and capacity. The whole build must
succeed before candidate verification, paired analytics smoke or exact-revision
traffic promotion. Frontend-only scopes and historical targets without the
prebuilt-image contract retain the existing serial frontend deploy. Release
receipts and summaries identify the shared build so
overlapped rollout time is not reported as a zero-second deployment.

Worker rollback captures and scheduler verification use one response per
observation. A paused scheduler is resumed and read again before its state,
target, OIDC identity, audience and stage body are verified. These reads retain
the existing worker startup, trigger-completion and rollback gates.

UAT keeps the backend's maximum concurrency at 20 and sets
`_CLOUD_RUN_SCALING_CONCURRENCY_TARGET=0.20`. The default 60% target seeks about
12 concurrent requests per instance, while one instance admits at most 16 live
streams across its workers. A 20% target requests earlier scaling at about four average concurrent
requests, preserving shared ingress headroom for Profile, auth and Voice.
The 16-stream instance cap, three-stream owner cap, five-instance limit and DB
pool budgets remain enforced. This utilization target cannot eliminate burst
or maximum-capacity refusals; genuine saturation still returns 503 with its
retry delay. The optional Cloud Build substitution defaults empty for other
lanes, preserving their existing scaling target. See the
[Cloud Run scaling controls contract](https://docs.cloud.google.com/run/docs/configuring/scaling-controls).

For the One chat external Vertex cutover, including its pre-vault intro head,
the reviewed deploy-uat-one-chat.yml workflow updates the existing consent-protocol service
without touching the frontend, Drive worker, schedulers, secrets, or database.
Dispatch it with an exact green main SHA after the Main Post-Merge Smoke Gate
succeeds. It rejects accumulated backend image and release-input changes outside
its cutover allowlist. Four Location files already on main are admitted only at
their reviewed Git blob IDs; a later edit to those files blocks this lane. It
creates a zero-traffic backend candidate, and uses a temporary Cloud Run Job
under the UAT runtime identity to require a synthetic Gemini response from the
external project. The Job must be deleted before traffic promotion. The workflow
then promotes only the backend revision, verifies full traffic, and removes the
candidate's direct tag URL. On failure it removes that tag, attempts to restore
the prior backend traffic, and publishes the result as a release artifact. This
partial deployment does not advance the full UAT release tag; normal UAT
selection ignores its environment record when resolving the full-release
baseline. The synthetic model check is a deployment gate, not an authenticated
end-to-end chat acceptance test.

Production is a separate explicit authority transition. UAT success does not
authorize it, and UAT credentials or runtime identities must never be reused in
production.

### Email OTP in UAT

`EMAIL_AUTH_ENABLED_UAT=true` enables the independent email sign-in rollout.
It defaults off. The runtime configuration compiler owns its four nonsecret
settings; encryption and verification keys never enter runtime configuration JSON.
Provision three distinct base64-encoded 32-byte secrets in `hushh-pda-uat`:
`EMAIL_AUTH_VERIFIER_KEY`, `EMAIL_AUTH_PAYLOAD_KEY`, and `EMAIL_AUTH_LOOKUP_KEY`.
Keep these stable across redeploys, especially the lookup key used for persistent
mailbox budgets and bindings. UAT backend deployment binds the existing `MAIL_API_KEY`
secret as `EMAIL_AUTH_MAIL_API_KEY`.

Before building enabled candidates, the UAT workflow validates key readiness and
the packaged risk manifest, proves that the existing mail API accepts the One
consumer with a deliberately invalid request that cannot send mail, and refreshes
delegated `gmail.send` authority for `one@hushh.ai` using the candidate's credential
source. A generic non-One key or a sender refresh failure blocks rollout.

After migration and schema verification, the workflow activates the same reviewed
policy through `scripts/email_auth_policy.py` using its already-attested UAT
connection. The activation receipt retains the actor, release SHA and risk version.
The backend candidate must expose enabled email capabilities before promotion.
Manifest activation does not renew evidence expiry; refresh the reviewed snapshot
before its recorded deadline. No company administrator setup or WorkOS is involved.

Traffic rollback preserves the database policy and keys. The process enable flag
does not disable other running revisions: drain or disable every enabled issuer
and delivery worker before applying migration359's destructive rollback or
scrubbing challenges. Do not rotate keys or delete policy records as a traffic
rollback shortcut.

## Hosted revision maintenance

UAT and production deployments complete after release verification, artifact publication, quick
zero-traffic tag retirement, and the final health assertion. Old revision deletion runs in **Capacity Maintenance**,
hourly and independently of deployment events. Maintenance
uses the matching environment without creating a deployment record. Its failure does
not change the release result.

The authority job verifies the source repository, workflow, governed actor and
release artifact before cloud authentication. Deployment observations never authorize deletion.
The helper independently selects a
completed, healthy source and verifies live provenance. The narrow passkey-association
failure case may use its proven serving backend and the immediately preceding
healthy UAT release's frontend after verifying both against live revision
provenance. A UAT run that passed every release gate and failed solely while
retiring old tags may use its healthy artifact after job and live revision
provenance checks. Other failed deployments and no-op runs grant no cleanup authority.
Retried UAT releases can retain duplicate artifact names. Cleanup resolves these
only through the current run attempt and its unique successful upload step, then
verifies the immutable artifact ID and archive digest. Unproven or ambiguous
attempts remain blocked; existing release health and live provenance checks still apply.

Maintenance runs hourly or by explicit governed manual request; no deployment
event starts it. GitHub delivered only 3-6 of the 24 daily runs of its former
minute-17 cron on 2026-10-12..14, so **Capacity Maintenance Clock** is now its only
schedule: each clock run checks both environments without cloud credentials, sends
one repository dispatch only when maintenance is due, scoped to the due environments
(`capacity-maintenance-tick`, `-tick-uat` or `-tick-production`), and re-arms itself
after a 60-minute wait in the `capacity-maintenance-clock` environment (a wait timer,
so no runner is held). A tick has exactly the scheduled pass's authority within its
scope. Quiet hours add no maintenance run, and a scoped pass's title lets the other
environment's checkpoint guard skip it without reading its jobs. Scheduled requests and
ticks coalesce without cancelling active work, and manual requests keep independent
identities. Cancelling the clock's waiting run stops it until its next delivered
cron. Each mutation pass verifies
its source against live traffic, removes unused tags, and saves drain evidence in
`uat-retention-state` or `production-retention-state`. A later hourly pass deletes
only eligible revisions after the maximum request timeout plus 60 seconds. A backend
with 3,600-second requests therefore keeps its approximately 61-minute drain without
occupying a sleeping runner. Settled and unchanged future deadlines skip cloud setup,
including a second due check under the environment lock.

Cleanup execution is bounded to 300 seconds, with teardown/checkpoint time reserved.
Partial progress remains due; uncertain provider outcomes keep sanitized intent in the
same receipt and block conflicting deployments until observation establishes completion.
If source or health preflight fails before another mutation, the pass republishes
its validated restored checkpoint unchanged. Missing or invalid checkpoints are
never fabricated; unresolved intents still block deployment. A failed pass that
published no checkpoint is recovered through that same maintenance run after the
repaired tooling lands on main.
The historical guard-only refusal from the reviewed `f454c67` tooling can be
qualified from its authenticated exact-attempt job, checkout source blobs and
terminal diagnostic. That proof only continues the history walk; it creates no
checkpoint and never exempts the earlier health failure or an uncertain mutation.
Missing, different or ambiguous evidence retains the publication refusal.
If the intended revision still exists after an uncertain delete, do not retry blindly:
operator reconciliation is required. Traffic, service incarnation, expanded candidates
or protected-set changes invalidate the clock; expired evidence cannot authorize deletion.
Current, latest, predeploy rollback and actual last-known-good revisions stay protected.

Only a short maintenance pass shares its environment's rollout/rollback lock; all
participants queue without replacing pending deployments. Backend and paired-release admission checks conservatively count every retained UAT database revision while cleanup is deferred, so overlapping drains cannot silently exceed the database budget. A frontend-only release is classified as zero incremental SQL demand only when the live web runtime and new candidate have no declared database bindings; this is checked under the deploy lock and again before candidate smoke and traffic promotion. Unverifiable web configuration blocks the release. This is a reviewed application contract: runtime configuration checks cannot prove arbitrary image code will never access a database. The frontend identity should ultimately have access only to its own named secrets.

Both UAT deploy workflows poll capacity for at most five minutes, including
query and final-verification time, before taking
the `deploy-uat` mutation lock. A backend request (including One chat and `auto`)
waits in the backend request group; an explicit `scope=frontend` request uses a
separate group and can proceed while backend revisions drain. GitHub's
`queue: max` holds at most 100 pending runs per group; a further run is canceled.
For backend admission, an exact job inventory drift with extra unprofiled jobs and no missing profiled jobs is retried within the five-minute check. Exhaustion returns `DEFERRED_CAPACITY`
with the original SHA/scope for a governed operator retry; it does not dispatch
an automatic release or produce a healthy release receipt. The check never admits while that drift
persists and reports the extra names if it times out. Missing profiled jobs,
authentication and query errors, and malformed reports fail immediately. Once
admitted, the deployment rechecks the exact SHA,
actor, scope, and connection budget under the mutation lock before any writes.

UAT inventory reads use at most three concurrent service collections, followed
by at most three job describes. Each service still reads its revision inventory
after its description and verifies every reachable non-database revision. Every
read must complete successfully before budget evaluation. The two fresh admission
snapshots and the independent under-lock check remain sequential; no inventory is
cached between them. Production retains serial collection. Query subprocesses
inherit the existing admission process group and five-minute deadline.

The UAT deploy request promptly wakes a verified Capacity Maintenance first pass;
later short scheduled passes can free old revisions after drainage. If no eligible source
is found, a governed operator should verify the live healthy release run and dispatch `capacity-maintenance.yml`
for `environment=uat`, that `healthy_release_run_id`, and `apply=true`. The
maintenance workflow verifies the source and live traffic before deletion. If
there is no eligible source or capacity remains blocked after the bounded wait,
escalate for capacity review; do not bypass the admission gate.

Production's source-only selection skips cloud authentication after a settled
pass, or while every retained drain deadline is still in the future. A completion
receipt binds the environment, project, healthy release and latest completed
deployment observation. Missing or expired receipts and newer deployments cause
a fresh pass; a failed deployment is an inspection signal, never cleanup
authority. Production alone permits a terminal run whose only failed step is
post-release tag retirement: all required release steps and the canonical healthy
artifact must pass before cloud authentication. Before cleanup, serving revisions
must additionally prove that artifact's SHA, source run, immutable image and
readiness. Failed maintenance artifacts still cannot restore drain authority.
This reuses the existing workflow and timer, with no new cron runs.

The default capacity phase reserves the next deployment's candidate revisions.
UAT resolves deployment scope before admission: a frontend-only release reserves
no new database service revisions, while a backend release reserves both the
backend and Drive worker candidates. All retained database revisions and jobs
remain counted in either case.
The exceptional One chat backend-only lane reserves only its backend candidate.
Post-release reporting uses `--phase post-release`, which counts current retained
revisions, jobs and the administrative reserve without adding another hypothetical
deployment. Actual over-budget capacity remains blocking in both phases.
Manual Cloud Run changes outside governed releases require an explicit maintenance
dispatch; the settled-receipt optimization does not claim to detect those changes.

### Restore the accepted Production template

When a failed non-serving latest revision prevents ordinary retirement, an
operator can dispatch `capacity-maintenance.yml` with the matching
`healthy_release_run_id`, `environment=production`, `apply=true` and
`restore_serving_template=true`. Use this separately from bridge creation,
worker adoption and operational-reference adoption.

Under the existing deployment lock, Maintenance restores the accepted serving
template to that same immutable revision. It validates the native request first,
preserves traffic, IAM and all revision UIDs, and creates no additional workload.
A durable receipt precedes submission. Provider completion and settled latest
pointers must agree before ordinary retention can drain and delete an eligible
failed revision. An uncertain result blocks deployment until Maintenance observes
and reconciles it; the provider request is never automatically replayed.

### Fixed production capacity bridge

When the serving, latest-created and rollback-protected backend revisions consume
the next release's admission budget, a governed operator may dispatch the existing
maintenance workflow with `environment=production`, the verified healthy serving
`healthy_release_run_id`, `apply=true` and `production_capacity_bridge=true`.
Scheduled passes and UAT cannot create this bridge. Both source checks force a
fresh inspection, and mutation still holds the production deployment lock.

The fixed `serving_backend_clone_v2` profile creates one zero-traffic revision
from the reviewed healthy image digest, preserving its runtime identity, bindings
and service controls. It uses one instance, one explicit Gunicorn worker,
asyncpg maximum four and SQLAlchemy pool two without overflow: six connections.
The frozen image hardcodes two workers in its shell CMD, so `WEB_CONCURRENCY=1`
alone is insufficient. The explicit direct launcher preserves `server:app`,
Gunicorn configuration, Uvicorn worker class, 120-second timeout, eight-second
graceful timeout and port 8080. An unreviewed image or source launcher is rejected.

V1's two-slot async pool could not boot this frozen application: consent and
referral listeners each retain one slot, leaving none for mandatory market-cache
startup. V2 preserves the known healthy async ceiling and leaves two slots beyond
those listeners. The failed v1 remains counted at eight; it is not called healthy.
For three retained 80-connection backends, creation admission is
`240 + failed-v1 8 + v2 6 + readiness 16 + reserve 30 = 300`.
Only this fixed maintenance operation omits a hypothetical worker candidate,
because it creates no worker revision. Every existing worker, revision and job
still counts. Ordinary application release admission remains unchanged.

The operation supports the verified source's `latest` secret selectors only.
It pins enabled numeric versions after verifying that every version since source
creation has the same value. Changed, disabled, missing or ambiguous history
blocks creation. Payload comparisons happen only in memory; receipts contain
numeric resource names and evidence flags, never payloads or payload digests.
Source/service drift before mutation or configuration drift afterwards also blocks
completion. The clone may execute the existing runtime's background work; zero
traffic is not a promise of zero database writes.

Before the provider request, `completed.json.capacity_bridge` records durable
intent. A timeout never authorizes another create: a later pass observes only
that exact deterministic revision. Explicit manual v2 recovery may supersede
the unresolved v1 only after observing its exact deterministic revision and
verifying its frozen image, pins, configuration, eight-connection bound, unchanged
service controls and zero positive traffic. Enabled numeric pins are rechecked.
The predecessor must remain latest-created, but may be unready while Cloud Run
keeps the serving revision latest-ready. This observation does not establish
health; the successor still requires provider readiness and HTTP verification.
The complete original intent is retained as predecessor evidence, explicitly
observed unhealthy. Durable successor intent records both identities before
provider submission; an absent or mismatched predecessor cannot authorize creation.
Until successor readiness, frozen configuration,
unchanged positive traffic, HTTP health and connection admission are proven,
the receipt blocks conflicting deployment. The temporary health tag is removed
by ordinary retention. A verified rerun accepts its removal without recreating
the revision. The former latest revision and failed v1 are deleted only through
the existing 3,660-second drain and ordinary protection checks. Serving `00268`
and recovery `00265` remain protected. After those deletions,
`160 + v2 6 + backend candidate 80 + worker candidate 6 + readiness 16 + reserve 30 = 298`
admits the ordinary backend release. A verified successor resolves creation
uncertainty through the explicit link; it never relabels v1 healthy.

If creation fails or its provider outcome is uncertain, preserve the checkpoint
and all protected revisions. Reconcile via maintenance before another deployment;
do not delete the bridge or a recovery anchor, shorten drainage, rewrite serving
traffic, increase the connection limit, or retry creation blindly. A failed latest
revision can require operator investigation before live readiness is provable.
A failed v2 has no room for another automatic recovery candidate. Preserve its
intent and stop creation attempts rather than broadening the profile or budget.
This is maintenance evidence, not a healthy application release or permission
to promote the clone. An ordinary release and its existing rollback contract
remain responsible for application rollout.

## What lives here

| Path | Purpose |
| --- | --- |
| `backend.cloudbuild.yaml` | Backend image build and Cloud Run candidate deployment used by governed workflows |
| `backend-image.cloudbuild.yaml` | Build-only backend image; lanes pin its digest before the migration fence |
| `frontend.cloudbuild.yaml` | Frontend Cloud Run candidate deployment (deploys a pinned digest with `_SKIP_IMAGE_BUILD=true`; builds and deploys by tag otherwise) used by governed workflows |
| `frontend-image.cloudbuild.yaml` | Build-only frontend image; lanes start it in parallel with the backend image build and pin its digest |
| `iam/` | Environment-specific workload-identity and IAM provisioning helpers |
| `marketplace/` | Marketplace job/scheduler provisioning helpers |
| `observability/` | Observability infrastructure provisioning helpers |
| `app_store_deployment.md` | Native App Store deployment reference |

Cloud Build files are implementation inputs. Their presence does not authorize
direct human builds or traffic changes.

### Akshat's personal backend

The Main-owned personal backend workflow binds `RGlodAkshat` to
`hushh-pda-uat/us-central1/backend-dev-akshat` and grants
`i-akshat@hush1one.com` invoker and viewer access on that service. The
initial approval for `5f4dcb772a66a303fb925f267246bc2e17b0ba9f` remains
available through the pinned archive path.

Land the UAT capacity entry before creating the Cloud Run service. Provision
the dedicated `backend-dev-akshat-pg` Cloud SQL instance, initialize the
`backend_dev_akshat` database from the approved source, and verify startup
under its own database role. Provision the same-name Artifact Registry
repository, the `hushh-pda-uat-backend-dev-akshat-builds` source bucket,
separate `backend-dev-akshat` and `backend-dev-akshat-build` service
accounts, and the four `BACKEND_DEV_AKSHAT_*` secrets. Scope runtime and
builder access to their own resources. The existing UAT WIF deployer
submits the build and deploys the image.

Configure the isolated Firebase project `hushh-akshat-sandbox-auth` for
the sandbox runtime and localhost session signer. Enable the Google sign-in
provider for sandbox test accounts and authorize `localhost`. The approved backend
source resolves its Firebase project through Google ADC. Verify that a
sandbox Firebase token works and a shared-project token is refused. Use
sandbox test accounts and fixtures.

For a new source, run the canonical CI workflow on `New_memory_architecutre`
and wait for its Branch Validation Gate. The branch must keep Main's CI and
release tooling and contain the original sandbox baseline. CI tests the actual
branch SHA with the usual change selection against Main. Each dispatch accepts
the exact, current, green branch tip without a per-commit owner review.

```bash
gh workflow run ci.yml --ref New_memory_architecutre -f scope=auto
# After Branch Validation Gate succeeds on the intended branch SHA:
gh workflow run deploy-personal-backend.yml --ref main -f sandbox=akshat -f "sha=$sha"
```

The Main checkout creates the archive, then the deployer writes an immutable
generation to the dedicated bucket. The sandbox build publishes an immutable
image digest. The revision uses the dedicated Azure Entra client with
`HUSHH_SANDBOX_MANAGED_AI_PROVIDER=azure_openai` and a revision tag bound to the
source, deploy recipe and workflow attempt.

The original approved source still requires the pinned Git tar mode and its
generation-qualified object and compressed SHA-256. This path does not enable
Azure.

Download the `backend-dev-akshat-receipt` artifact to the exact source
worktree's Git metadata directory. Run the launcher from a checkout of the
Main tooling and pass the path to the exact source worktree.

```bash
source_tree=/path/to/akshat-source
receipt="$(git -C "$source_tree" rev-parse --path-format=absolute --git-path hushh-personal-backend)"
gh run download "$run_id" -R hushh-labs/hushh-research \
  --name backend-dev-akshat-receipt --dir "$(dirname "$receipt")"
deploy/dev-personal-backend.sh "$source_tree" --check
deploy/dev-personal-backend.sh "$source_tree"
```

The launcher uses Akshat's gcloud login for the Cloud Run tunnel. For the
frontend, supply `HUSHH_SANDBOX_FIREBASE_WEB_CONFIG` from the dedicated
Firebase web app and `GOOGLE_APPLICATION_CREDENTIALS` for its impersonated
`localhost-sandbox-auth` service account. Verify the frontend on
`http://localhost:3000` after the proxy reaches the pinned backend. Set
`HUSHH_SANDBOX_PHONE_TESTS=1` when using the registered fictional numbers
with a source that supports this test setting. Test codes belong only in the
dedicated Firebase project's Auth configuration. Do not enable real SMS billing
for this fixture flow.

## Environment and secret contracts

Canonical owners:

1. [Environment and secrets](../docs/operations/configuration/env-and-secrets.md)
2. [Environment key matrix](../docs/operations/configuration/env-secrets-key-matrix.md)
3. [Branch governance](../docs/operations/releases/branch-governance.md)
4. [CI configuration](../docs/operations/releases/ci.md)
5. [Migration governance](../docs/operations/releases/migration-governance.md)

Hosted Gemini uses environment-specific Cloud Run identity through Vertex ADC.
Do not mount a Gemini API key or `GOOGLE_APPLICATION_CREDENTIALS` into the
runtime. Database releases use the governed `DB_*` and Cloud SQL contracts; do
not restore a parallel `DATABASE_URL` deployment path.

Dev, UAT, and production each select their own home Vertex project (`hushh-pda-dev`,
`hushh-pda-uat`, `hushh-pda`). The [managed profiles](../consent-protocol/config/managed-ai-runtime.json)
select `gemini-helium` for Dev, UAT and both dark and live production.
Before promoting this profile, verify the production allowlist, a successful
[`probe_gemini_generation_contract.py`](../consent-protocol/scripts/probe_gemini_generation_contract.py)
baseline for `gemini-helium` on `hushh-pda` at `global`, and an active in-place
Provisioned Throughput order for that model and endpoint. Keep
`gemini-4-hydrogen` admitted for rollback.
All three use `global` for text, `us-central1` for Live Voice and `gemini-embedding-001` for embeddings.

GitHub deployment environments expose only the environment-specific WIF
provider and deploy service account. Production WIF setup is owned by
`deploy/iam/setup_production_github_wif.sh`; never provision a parallel provider
or restore a JSON service-account key.

### One adoption pilot source

The normal `hushh-pda-uat` backend deployment keeps the adoption source off
unless the reviewed UAT application revision contains
`deploy/metrics-uat-secret-versions.txt`. After the source owner approves the
pilot population, reconciliation, identity and capacity, commit one line of
three space-separated positive Secret Manager version numbers, in this order:
`ONE_METRICS_UAT_ADOPTION_SECRET`, `ONE_METRICS_UAT_ADOPTION_BINDING_JSON`, and
`ONE_METRICS_UAT_REPORTING_POLICY_JSON`. Store the values in Secret Manager and
grant the UAT backend identity access to those resources. Use the matching UAT
signing key in the Metrics collector's separate Secret Manager binding.

Land the backend deploy wiring on Main and sync the same tooling into UAT
before exact-source qualification. Verify the selected revision's secret
references, Firebase and Cloud SQL authorities, signed collector request,
and rollback target before accepting the source. Roll back through the
governed release path to the prior source-off revision, or remove the
version file from the next qualified UAT deployment.

For the canonical Production backend in `hushh-pda`, the separate opt-in file
is `deploy/metrics-production-secret-versions.txt`. After independent
closed-day reconciliation and runtime qualification, pin two positive version
numbers on one line, signing first and binding second. The secrets are
`ONE_METRICS_ADOPTION_SECRET` and `ONE_METRICS_ADOPTION_BINDING_JSON`.
The collector needs the matching Production signing key. The binding carries
the revision of the existing Production PLG population policy. Omitting the
file keeps this source off on the next normal release.

For the independent closed-day reference, the One database owner runs
`consent-protocol/.venv/bin/python consent-protocol/scripts/ops/one_adoption_reference.py --day YYYY-MM-DD --population-revision DIGEST`
from a clean, reviewed checkout in the existing authorized Production operator
session. The session supplies the source's effective population and Firebase
settings and the normal libpq connection. The operation verifies the connected
Production cluster and role, uses one read-only repeatable-read snapshot, and
enumerates confirmed effects per eligible owner. Return the aggregate receipt to
Metrics with the population rules. An incomplete or unauthorized read produces
no totals. Keep the collector held until the independent reference is accepted.

## Verification model

Every hosted deployment must prove:

1. governed actor and environment;
2. exact deployable SHA and required upstream gate;
3. requested and resolved scope plus skipped lanes;
4. migration/schema result when applicable;
5. ready revision, image, provenance labels, timeout, and traffic;
6. runtime/semantic checks selected by the workflow;
7. bounded rollback result when an authority failure requires it;
8. terminal workflow status and uploaded release evidence.

Backend traffic rollback uses `activate_release.py --qualify-rollback-source`:
the exact source must declare account policy v1 and migrations 423 and 425.
Migration 425 is the conservative source floor for retired-phone admission.
For an incompatible serving baseline, the Production operator can explicitly
select `phone_rollback_qualification=main` and a separate Main-qualified
`phone_rollback_sha`. The fallback and primary must have identical backend
runtime inputs and generated contracts. The workflow builds the selected source
with its canonical recipe, pins the exact build's native image digest, verifies
the packaged reader, and stages the fallback at zero traffic with recovery and
WorkOS disabled. The standard fenced migration, live core checks and final
fallback revalidation remain required. Failed candidate retries retain the
explicit Main qualification. The default independent route still requires its
UAT image receipt.

Pre-phone backend rollback is refused even when phone state appears empty;
the existing release lifecycle does not prove phone-transfer quiescence.
Initial producer admission still uses `--qualify-source` and migration 423, so
upgrading a pre-phone producer remains possible. Source qualification does not
replace schema, runtime health, provider-settlement or device acceptance proof.

Initial production phone-schema qualification accounts for retained and deleted
issuers. The recorded pre-phone restoration and its exact parallel predecessor
require canonical source-policy, producer-absence and scoped Git equality checks;
they gain no phone-reader or rollback authority. Build inventory uses metadata
listing plus bounded full readback, and joins every synchronous submission to its
exact governed workflow attempt. The reviewed legacy workflow is pinned in full.
Cold receipts retain the staged fallback producer separately from the primary
source/image probed by that same build; a probe never invents a serving revision.
Completed skipped steps may have equal valid start/end timestamps; unmatched
builds and incomplete or active producers still refuse qualification.

Deleted readiness jobs require the complete Cloud Run activity/system audit join:
redacted create request, full UID-bound job creation, effective execution template,
delete request and matching job/execution deletion. Source/image pairs must join
acknowledged builds. Only reviewed packaged probes and the three exact historical
document-readiness bodies qualify. The approved rollout probe's production-
equivalent legacy body is restricted to the selected plan source/image pairs.
The retained October 2 readiness image separately requires its original immutable
release archive. Missing evidence, changed launchers, overrides, unknown jobs or
changed incarnations refuse proof. No extra IAM role or Cloud Asset dependency
is required; operational receipts retain fingerprints and release metadata only.

The UAT expensive-lane selector is
`scripts/ci/resolve-uat-verification-plan.py`. It alone decides when PKM upgrade
rehearsal or reviewer BYOK proof is required. It compares from a service's
serving SHA only once UAT accepted that exact SHA for that service. The trusted
"Prove UAT comparison bases" step checks this with the exact-SHA acceptance
reader (`scripts/ci/verify-predecessor-acceptance.py`, a bounded search of recent
runs), and refuses a SHA that has no healthy `deployed/uat/<sha8>-*` tag without
searching. A candidate still serving after its acceptance failed is no base, so
the next release that deploys that service runs both the PKM upgrade rehearsal
and reviewer BYOK. Dev still compares from its serving SHAs. Paid candidate PKM evaluation and RIA live-model checks retain the explicit
`run_live_model_checks=true` dispatch input. UAT backend releases always run
core provider checks from the exact candidate image and runtime identity. Ordinary
UAT deployment explicitly selects `core` readiness for the configured provider:
One chat and Drive text scopes, structured output and research attribution/schema
proof remain mandatory. The execution-bound receipt records the qualification
mode; an HTTP success alone cannot pass it. Search, images, PDFs, voice, Live audio
and the broader capability exam are separate full diagnostics. A missing diagnostic
is recorded as not run, never as a successful feature qualification.

The provider selection in `config/managed-ai-runtime.json` remains authoritative.
Core mode does not probe an unused alternate or grant fallback. Existing full-mode
fallback requires its complete bound evidence; trust failures still veto release.
The API and both Drive workers must bind the same verified provider. Enabling a new
capability still requires its own qualification. See the [CI readiness policy](../docs/operations/releases/ci.md#managed-provider-readiness-policy).

Azure's canonical PWM schema and six-case attribution evaluation remain
independent safety checks. An explicit identity, attribution or schema violation
blocks release even when the alternate provider succeeds. The terminal receipt
carries a closed trust-failure flag so log-ingestion order cannot erase a failure.
The execution-bound aggregate is uploaded as `uat-managed-provider-readiness.json`.
After the migration gate passes, UAT derives its Cloud Build scheduling from the
shared backend template with `scripts/ci/uat_backend_build_config.py`. Only the
pinned, zero-traffic UAT candidate may warm alongside the provider jobs. The
required aggregate joins that candidate and the configured provider's core proof
before selection or promotion. Full diagnostics retain both provider results. The generated config refuses an unexpected DAG.
Shared Dev and standard Production releases overlap the same way, but keep their own
Vertex verdict: the probe holds its result, and the final required step refuses the
build unless that exact build passed. Traffic never moves before it. A failed gate can
now leave an unused candidate with no traffic. Preview, cold phone and any other shape
use the shared template, which still runs the Vertex gate before deployment.

Backend images compile dependency bytecode while installing the locked graph,
so cold instances and probe jobs can read it with runtime bytecode writes disabled.
The schema guard batches relation, visible-column and public-function catalog
reads into three queries while retaining every contract check and ordered report.
Migration bodies still replay under their existing lock and transaction policy.
The Drive worker overlaps isolated E5 admission with scanner freshness/EICAR
attestation, joins both before readiness, and settles cancelled tasks before exit.
Its fixed `drive_worker_startup` timing fields identify each stage without logging
document content. The shared 180-second startup budget and all isolation limits
remain authoritative. The same public synthetic E5 admission emits fixed
`drive_worker_embedding_admission` phases for Torch setup, SentenceTransformers
import, model construction and encoding, with wall and child-process CPU
milliseconds. The enclosing startup `embedding` wall time also includes semaphore,
child startup, IPC and validation. Startup uses one public admission child with
170 seconds inside the unchanged 180-second overall budget, preserving work
already spent loading the cold model. Private queries retain their 100-second
child limit and never emit these metrics; missing or malformed metrics do not
change readiness. No extra model call is made.
Compare completed full-release timings before claiming a
deployment-duration improvement; cache seeding and infrastructure waits can vary.

Worker scheduler capture validates the complete fixed-job records from one
unlimited JSON inventory. After worker promotion, setup verifies the actual worker
origin, scheduler identity and a fresh full inventory once. An enabled job whose
entire normalized configuration already matches needs no update; missing,
drifting or paused jobs use the existing setup helper and a fresh verification.
The three explicit trigger/completion checks remain ordered and mandatory.
The unchanged path removes 15 serial Cloud SDK invocations across capture/setup.
`drive_worker_release` timing lines separate candidate deployment, attestation,
invoker grant, traffic promotion, scheduler configuration and completion waits;
they contain fixed stage names and elapsed seconds only.

Search citations identify received provider sources; they do not imply fresh
page retrieval. Exact public-page review uses the existing public-network fence.

The selected UAT Azure adapters use workload federation rather than stored keys.
Live input is resampled from the existing 16 kHz client contract to 24 kHz Azure
PCM; output remains 24 kHz. Playback acknowledgements come from the player clock
and fence interrupted context. Older Voice clients use the same selected
processor. Without playback acknowledgements, an in-flight interruption truncates output
at zero and may discard already-heard context. Completed generated turns remain
in conversation history for ordinary follow-ups; completion is not proof of playback.
No transcript is replayed to another provider. BYOK and non-UAT processor selection retain
their existing contracts. Local E5 Drive/action embeddings are unchanged. The
768-dimensional Location prototype separates cache generations by model and
processor; this migration does not activate it or backfill a production index.

The older SHA-bound one-time exception remains separately guarded. Its legacy
text-only receipts do not satisfy the current execution-bound core gate or
full capability qualification.
Provenance, IAM, authorization, schemas, preservation and candidate health remain
mandatory. A diagnostic source-overlay job is useful during development, but
only the immutable candidate image qualifies a release.

## Read-only operator diagnostics

Read-only inspection is allowed when it does not mutate runtime state. Prefer
workflow artifacts, then use repository helpers such as:

```bash
python3 .agents/skills/uat-scoped-deploy/scripts/cloud_run_service_evidence.py \
  --project hushh-pda-uat \
  --service hushh-webapp \
  --service consent-protocol \
  --format text
```

Discover service project/region tuples before describing them. Keep tokens,
credentials, secret values, vault material, and decrypted information out of
logs and artifacts.

## Infrastructure changes

One-time IAM, API enablement, backup posture, scheduler, observability, or secret
changes are infrastructure administration—not application deployment. Route
them through `repo-operations`, verify the target project and actor first, and
use the owning idempotent helper where one exists. Never turn an infrastructure
repair command into an alternative release path.

## Troubleshooting

1. Classify CI, deploy, runtime, schema, provenance, or semantic failure before
   editing.
2. Start with `./bin/hushh agents rca --surface uat --text` for UAT failures.
3. Inspect the exact failing GitHub job/step and its artifacts.
4. Apply the smallest owner-routed correction, rerun local parity, and dispatch
   a new governed workflow from an eligible SHA.
5. Do not mask a failed workflow with a manual Cloud Run mutation.

## Location command runtime deployment

Talk to One now uses bounded recording, ordinary Gemini transcription and
semantic Location planning. Deploy the matching generated contracts and the
complete ordered release migration manifest with the backend. The Location
repair requires migrations 213–219 in addition to the existing command schema;
rebuild and sync native web assets before
packaging the apps. The existing fleet model configuration supplies command
reasoning. No Live API key, ASR pack, intent-ranker pack, or model-pack registry is
required by the command path. One Live Voice (Gemini Live on Vertex ADC) is a separate,
flag-gated adapter: `_ONE_VOICE_LIVE_ENABLED`, `_VERTEX_LIVE_MODEL_ID` and
`_VERTEX_LIVE_LOCATION` pin the model and region, and there is still no API key.
Voice sessions, their child model calls, and the pre-traffic Live probe use the
environment's project in `consent-protocol/config/managed-ai-runtime.json`
(Dev: `hushh-pda-dev`, UAT: `hushh-pda-uat`, Production: `hushh-pda`). The legacy
`hushh-vertex-personal54` bridge and per-surface `_HUSHH_ONE_VOICE_VERTEX_PROJECT`
override are retired.

The model-pack publication workflow is retired. Preserve historical release
records without treating them as current prerequisites. Follow the
[command runtime contract](../docs/architecture/one/one-voice-runtime-architecture.md)
for checkpoint, receipt and rollback requirements. Provider access and physical
device acceptance remain release evidence, not conclusions from a static build.

### Capacity scaling acceptance

Configured connection exposure is not the number of active database sessions.
The admission report accounts for actual worker overrides, both pools, retained
revisions, scoped candidates, jobs and administrative reserve. Cleanup success and
capacity admission are reported separately. Unprofiled database jobs remain a
blocking inventory gap until their owner registers or reconciles them.

Scaling changes require measured traffic/latency/session/pool/CPU/memory evidence,
a matching live/profile connection budget and a priced cost projection. The approved
2026-10-13 activity has a US$2,000 incremental monthly ceiling including verification,
UAT stays zonal, and production regional HA is scheduled for 2026-10-14 22:00–23:00
America/Los_Angeles after backup, recovery and verification prerequisites pass.
This is an execution window, not evidence that HA has been enabled.

Use the existing read-only UAT load probe at 5, 10 and 20 requests/s, then 40
requests/s for five minutes, with at most 40 workers and no live model calls.
Require no server errors/pool acquire timeouts, p95 <=2s, p99 <=5s, sufficient
generator throughput, sustained CPU <70% and memory <80%. Stop at the first
failing stage. UAT evidence does not establish production's maximum throughput.

The 2026-10-13 UAT baseline on `consent-protocol-02115-faq` completed 3,000
read-only requests at 5 requests/s with no server errors, but its steady memory
utilization remained 86.9–87.85% of 4 GiB. UAT therefore selects 6 GiB at unchanged
2 CPU, five maximum instances and existing connection pools. This is a candidate
working-set adjustment, not passing burst evidence. Repeat the same 5 requests/s
stage before increasing load. Maximum incremental RAM allocation at all five
instances for 730 hours is US$52.56/month at current Tier 1 instance-based list
pricing; actual allocation and the remaining verification resources must be
reconciled against the approved ceiling. Production memory remains unchanged.
