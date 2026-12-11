# Release iOS to App Store — Evidence & Anti-Rationalization Contract

Durable detail for the `release-ios-appstore` spoke. The compact kernel (SKILL.md) stays lean;
this reference holds the proof standard, the two-gate rules, and the non-obvious failure modes.
Read alongside `docs/operations/mobile/release-ios-appstore.md` (the full runbook).

## What this pipeline actually ships

- One dispatch of the **"Release iOS to App Store"** workflow
  (`.github/workflows/release-ios-appstore.yml`, `runs-on: macos-15`, Xcode 26.3, Node 22) takes a
  green `main` SHA through preparation and optional review submission: web build -> Capacitor sync -> archive ->
  Apple-managed sign -> export/upload to App Store Connect -> set per-version "What's New" ->
  attach the processed build -> (opt-in) submit for public review. Submission is not publication:
  default `MANUAL` release still needs publication after approval. The additional authorized
  `--release-after-approval` flag chooses automatic publication only after Apple approval.
- **Backend is selected per build.** `backend_target=production` is the default; explicit UAT is a legacy diagnostic option.
  `backend_target=production` binds `NEXT_PUBLIC_APP_URL` to `https://one.hussh.ai` (while preserving `NEXT_PUBLIC_PASSKEY_RP_ID=one.hushh.ai` for passkey RP continuity) and the production API.
  The workflow reads production routing through production workload identity and refuses a
  mismatch against the selected target's Firebase identity. Apple signing retains `hushh-pda-uat` Secret Manager custody; a production-backed binary reads its native Firebase configuration from production. Both targets archive with **production APNs**
  entitlements. Record the selected backend and its serving SHA; never infer one from the
  workflow's name or the Firebase secret project.
- **Bundle** `com.hushh.app`; App Store Connect app id `6757718917`; team `WVDK9JW99C`;
  marketing version defaults to the uniform `YY.M.N` version in `config/release-version.json`
  (synchronized into `MARKETING_VERSION` in `hushh-webapp/ios/App/App.xcodeproj/project.pbxproj`
  via `./bin/hushh release bump` on the `UTC` release clock).
  An explicit `--marketing-version` overrides only packaging metadata while preserving the
  exact source SHA and backend provenance. The workflow verifies app and extension versions
  from the archive and uses the effective version in Apple preparation and both receipts.

## Two gates — never collapse them into one

- **Gate 1 (every dispatch).** Stop and get an explicit "yes" before dispatching. Restate the
  workflow name, `--ref main`, the short SHA, the mode (dry-run / prepare-only / submit), the
  selected backend (`uat` or `production`), and the bundle. The dispatcher
  `scripts/release/dispatch-ios-appstore.mjs` also prints this and prompts.
- **Gate 2 (public submission only).** `submit_for_review=true` sends the version to Apple
  review; it does not itself make the app available to users. It maps to `--submit --ack-blockers` on the CLI (a local safety gate the
  dispatcher enforces), and it requires: a separate explicit user instruction, and every
  publish-safety blocker cleared first (see the publish-safety audit note below). Never pass
  `--submit` / set `submit_for_review=true` from an automated or background context, or on
  assumption. The default and near-always-correct mode is **prepare-only**.

## Green-main-only

The build is allowed only from a `main` SHA where **"Main Post-Merge Smoke Gate"** = `success`.
The workflow re-checks with `scripts/ci/require-deploy-sha-on-main.sh` and refuses otherwise; fail
fast locally too. This skill does **not** merge — if the work is not on `main`, tell the user to
merge and verify the selected backend's web/API deploy first, then release. It ships what is
already on `main`.

## Internal TestFlight source boundary

UAT TestFlight runs from trusted Main and signs a qualified protected UAT source.
Ordinary UAT may select an accepted commit in protected history; a later source-only
sync does not replace it. Legacy isolated UAT retains its exact-tip requirement.
Build/signing scripts and configuration must match the reviewed Main authority.
The uninvoked `phone-conflict-flow.mjs`, `verify-signed-in-routes.mjs`,
`benchmark-advisor-matching.mjs` and `build-advisor-preview.mjs` diagnostics,
plus the affected-test selectors, are excluded from that comparison; their
differing test coverage is preserved. The advisor helpers use synthetic inputs
for a local benchmark and preview; neither is called by CI or native packaging.
Other scripts, native helpers and package inputs remain protected. The selected
UAT source still needs accepted backend revision, digest and deployment evidence;
passing tooling parity alone never authorizes an archive.

## Live version and concurrent-release admission

Apply this to TestFlight and App Store releases, including ordinary uploads and distribution recovery.

1. Before choosing packaging, read the app's live iOS pre-release versions, builds, retained
   `buildUploads`, and App Store versions/states. Inspect active release jobs and uploads from
   other developers, workflows and Xcode. The source checkout's `MARKETING_VERSION` and a prior
   receipt are inputs, not the current Apple release baseline. Compare numeric version components,
   not strings, upload times or build numbers alone: `1.4.1 (153)` is an older marketing version
   than `1.4.2 (151)` even when uploaded later. Paginate the relevant collections.
2. For an intended latest/default update, do not target a marketing version below the latest
   intended tester-visible version. Check whether that version's train is still open; a closed
   or approved train may require a higher version. Explicitly requested historical testing is
   different and must not be reported as the latest update. Do not infer that every older build
   is unavailable; check its eligibility and Previous Builds separately.
3. Repackage only through the chosen workflow's supported marketing-version input or a reviewed
   source version change. Verify the effective version in the app, extensions and upload receipt,
   while preserving the authorized source SHA and backend. Already uploaded builds cannot be
   renamed. If the workflow lacks an override, report that limitation; do not silently use the
   App Store release workflow or change public-release state to repair a TestFlight-only task.
4. Use the existing resolver's app-wide build/upload floor, not a remembered next number. Its
   `max + 1` is not an atomic reservation. One workflow's concurrency group does not serialize
   other release workflows or developers' manual uploads. Recheck live versions and in-flight
   uploads before upload; if another release changes the intended baseline or consumes the
   number, reconcile the exact upload outcome before coordinating a fresh allocation. Never
   blindly replay an uncertain upload, cancel a peer's job, or overwrite their release.
5. After processing, read back the complete `marketing version (build)` and intended group's
   eligible versions/builds, automatic-distribution setting and exact tester membership. Include
   existing automatic groups, not only groups named in release configuration. `VALID`, group
   assignment, `autoNotifyEnabled` or a tester-level `INSTALLED` state does not establish that
   this build is the default update, installed on a particular device, or that an email arrived.
6. Separate internal testing, external beta review and public App Store states. External
   `READY_FOR_BETA_SUBMISSION` / no beta-review submission means **not submitted**, not awaiting
   an Apple decision. Public `PENDING_DEVELOPER_RELEASE` means approved but not publicly released.
   Do not publish, withdraw, replace or submit that public version to repair tester visibility;
   preserve the task's separate TestFlight/public-release authorization boundaries.

Apple documents [version-grouped builds](https://developer.apple.com/help/app-store-connect/manage-builds/view-builds-and-metadata/)
and [internal automatic distribution](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
These operator checks complement existing workflow gates; prose is not an automated guard.

## Identity / governance

The actor and rerunner must have current `deploy-production` team membership.
The trusted `scripts/ci/assert-governed-actor.py` (`--surface production`) admission refuses otherwise. Confirm before
Gate 1. Do not weaken branch protection and do not accept Apple Program License Agreements or enter
the Apple ID password — those are the user's to perform.

## Secrets boundary (hard)

The ASC API key (`.p8`, **Admin** role) + Key ID + Issuer ID, the Apple Distribution Certificate `.p12` (`APPSTORE_DISTRIBUTION_CERT_P12_B64`), and the native
`GoogleService-Info.plist`, live only in **GCP Secret Manager** (`hushh-pda-uat`), added by the
user. The workflow uses `GCP_SA_KEY_UAT` for those shared signing/Firebase secrets; a
production-backed build reads only routing values from `hushh-pda` through production workload
identity. It fails fast with a runbook pointer if any of `APPSTORE_CONNECT_API_KEY_P8_B64` / `_KEY_ID` /
`_ISSUER_ID` / `APPSTORE_DISTRIBUTION_CERT_P12_B64` / `IOS_GOOGLESERVICE_INFO_PLIST_B64` is missing. Never print, paste,
`gcloud secrets versions access`, or ask the user to paste these into chat. If one is missing,
point to the runbook — do not work around it.

## Non-obvious failure modes (each has bitten a real run)

1. **Closed marketing-version train.** App Store Connect rejects an upload whose
   `CFBundleShortVersionString` (= `MARKETING_VERSION`) equals a version already approved/closed:
   "Invalid Pre-Release Train ... is closed for new build submissions" / "must contain a higher
   version than the previously approved version". The build-number resolver
   (`scripts/ci/resolve-ios-build-number.py`) only bumps `CFBundleVersion` (the build number), not
   the marketing version. Fix: choose the next explicit `--marketing-version` with the same
   deployed source, or land a committed version bump and verify its matching deployment.
   An approved-but-unreleased App Store version remains a separate Apple-state blocker;
   do not publish or withdraw it incidentally. A `--dry-run` will NOT catch this — dry-run skips the
   upload/ASC-validation leg.
2. **ASC key role too low.** Archive creates a dev asset and export creates a distribution asset,
   both via `-allowProvisioningUpdates`. The API key must be **Admin** (App Manager is not enough
   for the managed distribution certificate). Symptom: a cloud-signing permission error at export.
3. **Concurrent version changes.** The repo allocates build numbers across all trains and
   retained uploads, but that does not select a current marketing version or reserve a number.
   Follow live version and concurrent-release admission above; read back uncertain outcomes
   before retrying, rather than dispatching duplicate builds as Apple history catches up.
4. **dSYM "Upload Symbols Failed"** for Firebase/Google frameworks is **non-fatal** — it does not
   fail the build or the upload. Do not treat it as a failure.
5. **Unaccepted Program License Agreement** silently blocks upload/processing — a user-only fix.

## Proof standard (report honestly)

"Workflow green" is not "in App Store Connect", and a prepare-only run is **not** "submitted for
review". Before calling a release done, capture:

- SHA released (short) and that "Main Post-Merge Smoke Gate" was `success` on that exact SHA.
- Run URL + final status; mode (dry-run / prepare-only / submitted).
- Version + resolved build number from the exact upload run, compared with current Apple
  marketing versions and the intended tester group's default/eligible build selection.
- ASC state from the API or Job summary: uploaded / processing / "What's New" set / build attached
  to the version / review submission created — or, for prepare-only, explicitly "attached, NOT
  submitted for review"; for dry-run, "not uploaded".
- On-device note: prove the selected UAT or production backend against the bundled routing
  contract and the deployed service; TestFlight distribution alone does not establish it.

Keep merge, smoke, dispatch, upload, and (if any) submission as separate evidence. Never call
queued or processing work "done".
The dispatcher binds to the API-returned run ID and re-reads terminal status; its watcher alone
is not authority. ASC receipt fields are read back from Apple, not inferred from write success.

## Anti-rationalization

- "The user said release, so I'll just submit" — no. Release defaults to prepare-only; public
  submission is a distinct Gate 2 with its own explicit yes.
- "Dry-run passed, so the upload is safe" — no. Dry-run does not exercise upload or the
  marketing-version-train check.
- "I'll set the secret to unblock the run" — no. Secrets are user-owned in GCP Secret Manager;
  point to the runbook.
- "Green run means it's on the store" — no. Confirm the ASC version/build/submission state.
- "It's the prod release, so it must hit a prod backend" — no. The selected
  `backend_target` and bundled routing determine the backend; prove and report them.

## Sibling & handoffs

- UAT-backed TestFlight distribution uses the `ship-ios-testflight` sibling. For a
  production-backed build, distribute the exact upload from this workflow with
  `ship-ios-testflight.yml` with only `upload_run_id` set; do not rebuild a UAT binary.
- iOS native/Capacitor/entitlement/plist issues: `mobile-native`.
- UAT Cloud Run + web deploy scope: `uat-scoped-deploy`; production Cloud Run authority: `repo-operations` and the canonical Admin release SOP.
- Publish-safety, consent, or secret-boundary findings: `security-audit`.
- Broad or ambiguous intake: back to `repo-operations`.

The durable Gate 2 checklist is the **Publish-safety blockers** section of
`docs/operations/mobile/release-ios-appstore.md`. Treat that committed runbook as authority; external
working notes may add evidence but cannot waive or replace it.
