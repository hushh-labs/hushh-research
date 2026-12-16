# Verified activity scoring rollout

Status: UAT verified-source pilot authorized; production is pending.

## Rules and scope

A new immutable period starts visible points and direct referral totals at zero.
Completed actions after that boundary earn 10 once. Signup remains In progress;
qualification needs existing identity/setup/risk checks and either one verified
completed action or 900 server-bounded active seconds. Presence earns no points.
Historical scores, invitation links and earned claims remain recorded. Existing
referrals do not become new signups again; new-period attribution must start
after the boundary. A PKM save shared across agent views earns once.

The initial UAT scope is `verified_sources`: provider-confirmed hosted email,
executed Calendar proposals, owner-confirmed canonical PKM saves (including task
information). These three sources are the approved first pilot. Other operations
are not counted. Failed, uncertain, no-op and duplicate effects do not earn points. The server verifies a task-information save without
reading encrypted task text or claiming it verified an underlying real-world task.

Private-runtime assertions and optional analytics do not authorize awards.
Private/direct flows and other product operations remain outside this pilot. Web and native rules disclose that boundary. See the
[private completion authority note](../../architecture/one/referral-private-completions.md).
`all_features` remains blocked by the coverage catalog. Both code and a database
constraint restrict `verified_sources` activation to UAT; production is unchanged.

## Installation and release order

1. Integrate the app through Dev intake, then the governed UAT promotion lane;
   qualify both the app and Matrix PRs through existing checks. Core migrations
   480-481 are shared and inactive until operator activation; reader 483 is UAT-only.
   No CI/CD pipeline is changed. Matrix main must remain unmerged while production is pending because
   its normal main push deploys production.
2. The canonical UAT app migration lane installs 480 (receipts/periods), 481
   (presence), then 483 (the exact reviewed Matrix reader
   artifact). Matrix remains the authored SQL source; the UAT artifact is pinned
   to commit `e0f8ced3c08956799dc9bdc81c5c1667aac3931c`, payload SHA-256
   `b7fe862e87f8998b95259124e765ed5d53ce1bbddcfba79e03a74e4136dc30a9`.
3. Reader installation must recognize the existing predecessor and preserve its
   owners, OIDs and ACLs. Missing ownership, source-read privileges or an unknown
   predecessor fail before replacement and require the established SQL owner.
   Never grant extra roles, switch identities or weaken the guard to proceed.
   Earlier inert migrations may remain if the per-entry reader migration fails;
   deployment and activation stop. Installation itself never starts a period.
4. Deploy the qualified app through the existing UAT workflow, using exact
   protected source and serving-base proof. Verify both serving frontend and
   backend Cloud Run revisions (`consent-protocol` and `hushh-webapp`) are
   `Ready` at the exact same `deploy-sha` and pass the existing UAT semantic
   checks. Note that `Deploy to UAT` with `scope: auto` can advance only one
   service (for example, a frontend-only deploy), leaving `consent-protocol`
   and `hushh-webapp` on different `deploy-sha` labels; align both services to
   the same qualified `uat` SHA with a `scope: all` UAT deploy before running
   Step 5.
5. From an authorized `hushh-pda-uat` operator shell checked out at the exact
   aligned `<verified-sha>` (with local `CLOUDSDK_AUTH_ACCESS_TOKEN` exported
   for the verified ADC principal), run the existing bounded UAT operator
   helper, first without `--apply`:

   ```text
   python scripts/ops/configure_referral_uat.py scoring-period --source-sha <verified-sha> --period-id uat-verified-actions-20261208
   ```

   After reviewing its dry-run output, use the same command with `--apply` under
   the existing authorized operator identity. The user has authorized this UAT
   reset; the remaining requirements are aligned serving proof and database
   authority.
   The existing UAT drain must be enabled and its target, audience and service
   account must match the serving backend. Dry-run reports its cadence. Apply
   updates only that existing job to run each minute before activating the period;
   it creates no account, grant or scheduler. A later database failure can leave
   the existing UAT job running faster without starting a new period.
   The helper uses the verified serving revision's fixed UAT connection and
   process-only bindings. It does not configure prizes/schedulers or accept an
   alternate production target. Do not print or persist credentials.
6. Activation requires the installed period-aware Matrix reader and an explicit
   transaction. Publisher/attribution locks serialize the boundary; NOWAIT source
   fences refuse a busy writer without waiting into an award deadlock. Drain or
   retry through the approved operation if busy. The immutable source/score floors
   and initial zero snapshot commit together. Replaying the same identity keeps
   its original start and floors. The existing snapshot notification refreshes
   open referral dashboards; policy refresh wakes presence for the new period.
7. Inspect One and the current Matrix dashboard with `environment=uat`. Their
   totals use the same receipt-bound scores, period-bound snapshots and referral
   attribution cohort. Completed actions update the score ledger immediately.
   The authenticated server drain publishes before optional reconciliation/jobs,
   so a busy backlog cannot skip publication. Its healthy one-minute cadence
   works without an open One referral page. Use the existing Matrix Refresh
   control to load the new publication; automatic Matrix polling is not claimed.
   No Matrix runtime deployment is needed for the SQL-only reader change. Keep
   production pending after UAT verification.

## Acceptance and preservation

- Initial visible points/referral totals are zero; old pinned snapshots cannot
  restore historical standings. Existing earned claims remain accessible.
- With the One referral page closed, one verified supported action adds exactly
  10 in the ledger; the next authenticated drain publishes it for Matrix Refresh.
  A busy optional-job backlog must not suppress that publication. Retries add
  zero, including separate audit/settlement commits crossing the period boundary.
- New signup is In progress. After setup, 899 active seconds do not qualify;
  900 do. A verified completed action qualifies without waiting for the timer.
- First beats, hidden/idle/offline gaps, overlapping devices and sequence replay
  cannot create extra time. Binding and persisted setup wake reporting promptly;
  normal response latency does not halve the reporting cadence.
- Lost responses and completed background effects reconcile from trusted records
  even without an open dashboard. Historical/other-owner evidence remains excluded.
- Source identities/timestamps contain no email, Calendar or task content. Owner
  records cascade on account deletion and survive PKM reset for deduplication;
  global period policy history remains. Browser roles have no direct access.

Application rollback may retain compatible inactive schema. SQL rollback refuses
to erase completion, presence or activated-period history. Preserve the Matrix
reader before-image and use a reviewed forward correction for installed reader
history. The shared release manifest installs compatible inactive core schema
before the new binary. UAT-only reader installation/activation never authorizes a
production reset; production promotion remains pending.

## Current UAT activation checklist

- **Check the installed reader before replay.** Migration 483 pins Matrix #448.
  A subsequent Matrix rollout can replace those functions independently of One.
  Have the established SQL owner run Matrix's read-only
  [projection verifier](https://github.com/hushh-labs/hussh-matrix-dashboard/blob/b69d7e2f7794083e4c836bb4cc71cab9351d5953/scripts/verify-referral-projection.sql) and compare the three signatures,
  definitions, owners and grants with the release being preserved. The original
  failure message can also indicate an unexpected definition or security setting.
- **Preserve the reviewed successor.** For Matrix
  [b69d7e2f](https://github.com/hushh-labs/hussh-matrix-dashboard/commit/b69d7e2f7794083e4c836bb4cc71cab9351d5953),
  replay and pending ledger execution verify all three function definitions
  together. The source uses LF. The verified UAT installation retained CRLF
  in the function bodies. Each complete set has its own pinned hashes. Mixed
  sets and altered bodies fail verification. A match retains the reader, including viewer verification status
  and suppression of cached profile names. The existing ownership, source access
  and public execution checks still apply. Stop on any unrecognized installation.
  Adding a successor to the predecessor list would allow a downgrade.
  Keep historical SQL, applied checksums and ledger rows intact. If the adapter
  is reverted, pause UAT replay until the SQL owner verifies compatibility.
- **Remaining operator step for UAT zero-start + live scores:** Align `consent-protocol` and `hushh-webapp` to the same qualified `uat` SHA using `Deploy to UAT` (`scope: all`), then run Step 5 (`configure_referral_uat.py scoring-period` dry-run followed by `--apply`) under an authorized `hushh-pda-uat` operator identity.
- **Verification after activation:** Confirm OneApp UAT (`uat.one.hussh.ai`) and Matrix Dashboard (`metrics.hussh.si`, `environment=uat`, click **Refresh**) both start from `0` coins and `0` new-period referrals (Qualified and In progress) and increment by `+10` on verified completed actions.
