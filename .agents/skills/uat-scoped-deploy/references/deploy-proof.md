# UAT Scoped Deploy Proof

## Scope Decision

Default to `scope=auto`, which compares the target SHA with each service's
currently deployed SHA and covers accumulated changes when UAT lags multiple
merges. Record both requested and resolved scope.

Forced overrides require target-to-deployed-service delta proof:

1. `frontend`: every accumulated runtime change is frontend-only.
2. `backend`: every accumulated runtime change is backend-only.
3. `all`: both runtimes, shared deploy contracts, schema plus UI, or unknown cross-surface risk.

If a previous run used an unjustified forced override, name that as evidence drift and return the next run to `scope=auto` (or provide complete target-to-deployed-service delta proof for another override).

## Deploy Command

Follow `.agents/skills/repo-operations/references/admin-release-sop.md` for the
ordinary merge-queue path or an explicitly authorized Admin PR landing. This
spoke owns UAT scope and proof after that authority contract yields the
Main-owned workflow; it does not redefine merge or bypass semantics. New
application source must be an exact SHA in protected `uat` history. A
Main-only SHA is not a normal UAT source.

For a direct UAT candidate, inspect prerequisites from `main` first. In Actions,
select **Deploy to UAT → Run workflow → main → operation=inspect** and leave
`preserve_paused_drive_worker` off. Leave the remaining inputs at their defaults.

```bash
gh workflow run deploy-uat.yml --ref main -f operation=inspect -f preserve_paused_drive_worker=false
```

The workflow defaults this deployment safeguard to `true`. Inspection rejects
enabled release options before authentication, so it requires an explicit
`false`. Inspection only reads serving state. It cannot start, stop or resume
workers and creates no deployment record. Start a separate deployment dispatch
with the default `true`. Never copy the inspection flag into that dispatch.
Any deployment override requires the independent Drive checks below.

The summary identifies protected tip, serving base and current CI status. Wait for
existing pending CI; investigate an existing failure before dispatching more CI.
Only when missing qualification is reported, run full PR Validation on `uat`
with the shown base. After success retain that actual SHA, run, attempt and base.
Inspection may show a newer protected tip; that alone must not trigger another
qualification or silently retarget the frozen release. Deploy with the retained
pins while current authority and serving-baseline checks still pass. Ordinary UAT selects the protected
SHA directly; no manual PR-history chain or serving-commit ancestry is required.
Once selected, that frozen ordinary UAT SHA remains eligible after newer merges
while it remains in protected UAT history; CI, current authority and live-baseline
checks still apply. Never silently substitute the new tip. New deployments reject incomplete pins before
security/capacity jobs; security clearance and under-lock admission remain required:

```bash
gh workflow run ci.yml --ref uat -f scope=all -f uat_base_sha=<serving-uat-sha>
gh workflow run deploy-uat.yml --ref main -f scope=auto \
  -f sha=<validated-uat-sha> -f ci_run_id=<run-id> \
  -f ci_run_attempt=<attempt> -f ci_base_sha=<serving-uat-sha>
```

### Match Drive maintenance to the deployment

A successful inspection verifies the pinned candidate and CI. Before the deploy
command, check the current hosted document configuration, serving drain mode,
standalone worker inventory and scheduler state in the verified UAT region.
Treat a failed inventory read as unknown. Keep operator-paused jobs paused.

- The default is `preserve_paused_drive_worker=false`. Pass `true` only when a
  standalone worker still exists and its jobs are paused on purpose. The
  workflow refuses `true` before the deployment lock when both workers are
  retired, and later when hosted copies are configured.
- When a standalone worker exists and normal maintenance is active, verify the
  runtime scheduler grant before dispatch.
- For a backend change with normal maintenance, isolated UAT or
  `verify_candidate_before_promotion=true` requires a serving
  `consent-protocol-drive-worker` revision and processor compatibility.
  An enabled API drain flag cannot supply that proof. If this recovery is
  required and the worker is retired, stop before dispatch and reconcile
  the recovery path.
- Ordinary protected UAT defaults to post-promotion checks. When both
  standalone workers are retired, record skipped worker and text recovery
  steps. A healthy receipt alone cannot verify backlog recovery.

The locked release rechecks the exact candidate, current full-CI attempt, both
observed serving revisions, schema compatibility and qualified rollback. Different
frontend/backend serving SHAs are supported. Legacy `uat-isolated` recovery retains
its separately reviewed PR-scope contract. Production uses the canonical Admin
SOP: an authorized operator may qualify protected Main directly; an earlier UAT
deployment is not mandatory. Production compatibility and rollback gates remain
required.

Then watch:

```bash
gh run watch <run-id> --exit-status
```

## Required Evidence

1. GitHub run URL, SHA, scope, and conclusion.
2. Step proof that untouched lanes were skipped.
3. Cloud Build duration for each executed lane, plus `frontend_image_wait` from
   the release status artifact (time the lane blocked on the parallel web image
   build) and the pinned `hushh-webapp@sha256:` digest the candidate runs.
4. Cloud Run service tuple from discovery: project, service, region.
5. Latest ready revision, traffic split, image tag, deploy SHA label, GitHub run label, timeout, and key env values.
6. Live behavior proof for the changed surface, including request IDs and logs for API/runtime fixes.

## Region Tuple Guard

Never run `gcloud run services describe <service> --region <assumed-region>` as the first proof command.

Run:

```bash
python3 .agents/skills/uat-scoped-deploy/scripts/cloud_run_service_evidence.py --project hushh-pda-uat --service <service> --format text
```

If the helper cannot find the service, list services in the project and stop with a blocker instead of switching regions by guesswork.

## Verification Selector Contract

Read the `uat-verification-plan` artifact from the exact changed-SHA selector (`scripts/ci/resolve-uat-verification-plan.py`) rather than adding a workflow-local path list. PKM upgrade rehearsal is required only for PKM upgrade/storage/migration contracts, the paid candidate evaluator runs only with `run_live_model_checks=true`, and app-browser reviewer BYOK runs only when explicitly requested with `repeat_reviewer_byok=true` (two read-only passes). A serving SHA is a comparison base only once UAT accepted it for that service; a missing or unaccepted base fails closed while retaining each accepted base's receipt.
