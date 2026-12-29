# Account deletion rollout and rollback

[Operations](../README.md)

## UAT native identity

The UAT iOS build keeps its existing default Analytics registration and named
identity routing, but both must belong to UAT. Source, runtime and bundled-plist
checks reject a production identity. Production packaging retains its production
Firebase configuration. Existing Google OAuth identifiers may be explicitly
allowed by UAT without sharing its Firebase user store. Installed clients require
an update and fresh sign-in; source validation does not qualify physical-device
Google sign-in, SMS or push delivery.

## Visual Map

```mermaid
flowchart LR
  build[Build immutable backend] --> qualify[Check v201 revisions, changed paths and DB guards]
  qualify -->|Unproven boundary| fence[Pause account deletion]
  qualify -->|Verified routine rollout| schema[Apply and verify schema]
  fence --> schema
  schema --> candidate[Verify candidate and frontend]
  candidate --> drain[Prove cleanup worker and retire legacy revisions]
  drain --> enable[Re-enable account deletion]
```

## Current Dev application — 10 November 2026

Fresh read-only observation at 10 November 08:31:20 UTC identified Dev source
`84692d554b6f`, ledger through 987, the original profile/vault still present and
no admitted full-account deletion. Its original removal remains incomplete with
70 dispatches, 70 acknowledgements and four worker exits. This supersedes the
serving-source statement in the older full browser/revision receipt below; no
new candidate deployment or browser acceptance is implied.

**Account erasure in this work is Dev-only.** UAT domain/Auth preparation is
separate and does not gate Dev account-deletion acceptance.

**Prepared deferred-cleanup candidate; Dev deployment authorized after required checks.** The isolated Dev candidate
on `fix/dev-account-retirement-20261109` extends the existing deletion worker,
cloud-removal journal and generation admission. Migration 988 freezes the original
placement, authorization history and cleanup operation under a fresh account-deletion
approval. Admission requires real executor exits, settled requests, stopped compute
and Memory, and fenced writers. It does not claim retained Storage or key material
is physically absent. Local erasure removes the ordinary registry/setup rows and
settles isolated Dev Firebase; the original journal remains available by its frozen
owner hash and operation after the account fields are scrubbed. Qualified continuation
cannot reopen the account. A terminal archive also permits local erasure if cloud
cleanup finishes first. Rollback refuses while any handoff exists.

Before admitting account deletion, the hub verifies that the existing bootstrap
impersonation authority is usable independently of Firebase and the vault. Handoff
also writes the existing `deprovision_requested` tombstone marker atomically, so the
current allocator advances the phone's HusshID generation instead of reusing the
old global bucket/key namespace, including after a new Firebase UID is created.

The additive `cloud_cleanup` status reports physical cleanup separately from
`account_deleted` and `ready_to_start_fresh`. The UI requires explicit acknowledgement
before **Delete account now** and then offers **Start fresh** / **Done** after identity
and local erasure settle. The existing generation allocator and normal verified
new-identity admission remain authoritative; email alone never reconnects accounts.
Deleted SMS proof, history, vaults and pod consent are not restored. A project with
pending retired cleanup is reserved against new admission; select another project
through existing setup rather than overlap IAM ownership. Personal projects remain.

The existing account-cleanup drain also continues retired cloud operations. It
selects the original journal at native deadlines, overlaps independent KMS work,
and applies a 15-minute retry backoff. A joined read/credential failure can recover;
unsettled provider mutations still require observation and keep writes blocked.
The child holds the existing release lock on its own journal database session and
checks it before native dispatch. It invalidates and closes that physical
session on every exit, including setup failure, so autocommit settings and session
locks cannot contaminate ordinary request transactions. Startup is bounded to 30 seconds and execution
to 300 seconds; timeout terminates and joins the actual process without inventing
success. Final archives hash the duplicate recovery payload while retaining the
original journal for qualified audit and settlement.

The original operator can inspect/resume a handed-off record without active account
rows, verify the remaining native incarnations, adopt the actual qualified source,
and finalize only after the supervisor joins its real worker and SQL proves all
native settlements. Storage and KMS timers may overlap; secrets and final IAM/bootstrap
access remain until dependent cleanup settles. Use actual provider timestamps for
the next observation, not a polling loop. Existing 30-day keys and retained objects
keep their original timers. New isolated Dev resources request zero Storage soft-delete
retention and a 24-hour key destruction period at creation; existing resources are
not rewritten. See [Storage policy semantics](https://docs.cloud.google.com/storage/docs/soft-delete)
and [key destruction](https://docs.cloud.google.com/kms/docs/destroy-restore).

If the existing bootstrap impersonation binding is unavailable **before retirement**,
`recover_dev_cloud_removal.py owner-authority-template --dev --owner <exact-owner>
--attempt <original-attempt> --project <original-project>` renders an owner-run Python
file. Review its SHA-256 and displayed operation digest, project number and resources.
The person runs it with their own `gcloud auth login`; report-only is the default.
Mutation additionally requires `--apply --operation-digest <reviewed-digest>
--template-sha256 <reviewed-file-sha>`. It validates the verified Google actor, exact
native project and bootstrap incarnation, rejects redirects, and restores only the
original service-account-scoped Token Creator binding with the native IAM etag.
It requires no database access, vault secret or token upload. Retain its intent and
readback receipt with the original operation. An uncertain write is observed before
any retry. The original bootstrap cleanup releases that binding; unrelated and
concurrent IAM entries stay intact. This fallback does not authorize project roles,
new identities, resource creation or deletion of the personal project.

| Outcome | Live Dev acceptance |
|---|---|
| Account deleted | Pending; candidate is not deployed and the existing account remains |
| Fresh journey | Pending real sign-out/sign-in, empty vault/history and separate placement |
| Cloud erasure | Pending native Storage absence and key destruction; no elapsed-time claim |

The finished candidate passed 159 focused backend/database/operator checks, 283
frontend deletion/session checks and the 522-case navigation pack; typecheck and
UI contract verification passed. Native cloud/browser acceptance remains pending.
The broader quality diagnostic reports 77 passing cases and two existing direct-DB
route checks failing. Both finding vectors match Dev `dbc4e4b3cb7b` exactly
(five direct-access lines and thirteen import lines); the candidate adds neither.
These are retained for the CI workstream, without changing its policy or those routes.
The earlier local core attempt stopped at `skill-lint` and the architecture
baseline ratchet; later stages were not reached. Current landed CI policy makes
those global hygiene checks diagnostic, rather than required PR gates. The 38
candidate-owned size findings remain recorded diagnostic debt. Secret scanning
passed with pinned Gitleaks 8.24.2. This correction changes no pipeline policy and
does not certify the finished candidate: its affected checks, exact-source CI and
governed Dev deployment remain required before live acceptance.
The candidate was refreshed against Dev `26f4156f5796`, including its new encrypted
message-draft integration. A reproduced failure showed local cleanup swallowing
draft-removal errors. Confirmed Reset/delete now keeps departure retryable until
that purge settles; ordinary sign-out remains nonblocking. The regression failed
on the prior behavior; 188 focused client cases and typecheck passed after the
correction. UI generation and its 522 navigation cases passed. Backend/SQL
contracts are unchanged, so their prior evidence is retained. The user lifted the
Dev deployment hold on 10 November, conditional on all required checks passing.
The candidate now incorporates Dev `233d1471e9f6`, preserving its landed CI
changes and current phone-deletion flow. No candidate deployment is claimed.

Focused candidate evidence covers pending/completed handoffs, wrong digest and direct
rewrites, project-admission fencing, original-journal continuation, native KMS shells,
owner-template IAM/redirect safety, full 420/421 replay with Files preimages, rollback,
and client confirmation/terminal states. No CI policy or protected workflow is changed.
The managed pilot stays paused. PR [9008](https://github.com/hushh-labs/hushh-research/pull/9008)
merged through the UAT queue at `19b0f25e7c890207c0e60817f05a1a25a0f05a8a`
after exact-head and combined checks passed. No UAT deployment or identity erasure
is implied. Dev continuation is [#9228](https://github.com/hushh-labs/hushh-research/pull/9228); this candidate
neither deploys nor erases UAT. Its source port does not complete Dev account
retirement, fresh signup or physical cloud erasure.

PR [9057](https://github.com/hushh-labs/hushh-research/pull/9057) passed
[exact-source CI](https://github.com/hushh-labs/hushh-research/actions/runs/42317327082)
and the governed [Dev deployment](https://github.com/hushh-labs/hushh-research/actions/runs/42322308693).
The configuration-only [Auth rollout](https://github.com/hushh-labs/hushh-research/actions/runs/42448861004)
first selected Dev Firebase on source `328f02b7448d`. The later
[Dev deployment](https://github.com/hushh-labs/hushh-research/actions/runs/42619172270)
serves application `bc03cfb74802`, backend `consent-protocol-00362-8jk` and frontend
`hushh-webapp-00312-q9k`, observed at 100% traffic. Its
[exact-source CI](https://github.com/hushh-labs/hushh-research/actions/runs/42615919865)
passed. The earlier complete migration-987 qualification preserves all 82 prior
ledger checksums; its semantic and Scheduler evidence remains retained.
The canonical browser and backend now select isolated Dev Auth in `hushh-pda-dev`.
All 156 retained identities are activated with their original UIDs and credentials.
The shipped browser bundle and Dev SDK permissions passed native readback.
Fresh owner Google sign-in is verified against the Dev token issuer/audience and
backend session-status response, retaining the original UID and generation zero.
An authenticated vault check returns `hasVault=true`; the current secure session
opens the retained cloud-removal prerequisite through normal Delete account
confirmation, without a new provider execution. History/decrypted-content and native acceptance
remain separate checks; the earlier full interface receipt below predates the cutover.

The current Dev interface also passed one actual Delete account confirmation
under the isolated Dev issuer, followed by the expected GCP prerequisite screen.
Fresh attested Dev SQL qualifies the complete Firebase-erasure function, ACL and
trigger contract; the original cloud-removal plan is unchanged. Its 70 provider
dispatches have matching bound acknowledgements and all four workers have verified
exits. No owner Firebase mutation is unsettled. Full account deletion is not yet
admitted: the account and vault remain, and cloud-removal finalization is false.
The interface shows 10/17, the exact provider time, Sign out, Refresh status and
Close, with Delete hidden/disabled and no new approval or execution control.
No second deletion confirmation or provider execution was submitted.

The earlier owner interface passed normal password unlock, server-confirmed owner
and generation zero, pending 10/17, exact provider time and Close/reopen checks.
Retention hides approval and continuation; Sign out, Refresh status and Close stay
available. Apple Events and background launch preserved foreground focus. The
four historical full-account entries retaining shared identities and four historical
phone entries with authority mismatch hold no active leases. They must not inherit
a new Firebase realm. Application acceptance does not mean physical erasure.

## Dev legacy cloud-removal repair — 5 November 2026

**Operational, cleanup pending.** The interface repair in
PR [9017](https://github.com/hushh-labs/hushh-research/pull/9017) passed
[exact-source CI](https://github.com/hushh-labs/hushh-research/actions/runs/42276334032)
and the governed [Dev deployment](https://github.com/hushh-labs/hushh-research/actions/runs/42281354953).
Native readback confirmed source `534354d6a374afdeeeb60758913e445e62a43096`,
backend `consent-protocol-00358-t55` and frontend `hushh-webapp-00308-dmm`,
both Ready at 100% traffic. No pod image was built. The retained removal executor
remains pinned to `9dcabd53478f7d5eba9941680e2fe18941c9a7d4`; the interface
release does not change its provider authority.

Native qualification passed the complete migration-986 function family, ACLs,
owner, schema bound and trigger. All 81 earlier ledger rows kept their filename,
checksum and status. Applied 985 remains byte-identical. Migrations 982–984 remain
reserved for the paused managed pilot.

The original personal GCP removal fenced a legacy pod with missing modern
creation provenance. PR [8983](https://github.com/hushh-labs/hushh-research/pull/8983)
added bounded native recovery to the existing row and repaired background Profile
admission and the UI exit. Its worker disabled the exact runtime identity, then
exited without proving cached-token denial; the memory-only probe was lost.
Never invent creation or denial evidence, re-enable the identity, or replace the
original plan, owner approval and dispatch history.

Migration 986 permits an append-only `adopt-operator` event only during the
reconciled pre-data IAM phase: fresh matching owner approval, genuine supervised
prior exits, matched provider acknowledgements with no pending operation, removed
temporary grants, unchanged native coordinates and a clean qualified serving
source are required. A fresh matching disabled-identity observation and retained
disable acknowledgement admit compute retirement alone. After terminal compute,
the existing BYOC port verifies the disabled runtime and independent live bootstrap.
Its distinct `native_writer_disabled_after_compute` receipt admits downstream
cleanup without claiming cached-token denial. Rollback refuses retained successor
evidence or an unjoined executor. Full 420/421/985/986 replay preserves and
qualifies the complete successor family.

The owner renewed approval through the normal background interface. Source
adoption retained the original plan digest. Execution 4 exited zero after the
supervisor joined the actual worker. Native receipts establish compute and Memory
engine deletion, with scheduler, queue and applicable messaging resources removed
or already absent. All 70 provider requests have matching acknowledgements; all
four executions have retained exits. Both temporary IAM grants were removed.

Current progress is **10 of 17 cleanup checks**. A complete native inventory
observed **144 soft-deleted object generations**. Its latest `hardDeleteTime` is
**2026-11-13 07:03:50.404 UTC**. At or after that time, observe native inventory
first; do not continuously poll, repeat settled DELETEs or infer absence from the
clock. This is the earliest next observation, not a total completion date. Storage,
key and final custody checks remain fenced; later provider retention may require
another wait. The personal project and shared image repository are retained.

The 9 November native KMS readback makes that later wait concrete: the exact
retained key has one **ENABLED** version, no scheduled destruction, no automatic
rotation, and `destroyScheduledDuration=2592000s` (**30 days**). Google's
[CryptoKey contract](https://docs.cloud.google.com/kms/docs/reference/rest/v1/projects.locations.keyRings.cryptoKeys)
makes that duration immutable. The pinned executor waits for Storage before
starting key destruction. Therefore the November Storage checkpoint is not an
account-erasure deadline: this route still requires a further 30-day key wait
from the actual admitted destruction request, then native destroyed-version
readback and final custody cleanup. Empty KMS key metadata is deliberately
retained; it is not live key material or proof of destroyed versions.

Independent source review confirmed that SQL permits KMS intent after terminal
compute/Memory and disabled-writer evidence, but the Python executor serializes
it behind Storage. There is no qualified early-KMS operator command. Changing
that ordering for this already-running plan also requires a new, qualified
post-data source-adoption contract; do not patch the pinned checkout, forge its
revision, rewrite applied 986, or dispatch an unjournaled destroy. Keep the
existing recovery route during the deployment hold. Do not retry soft-deleted
objects: Google's [object deletion API](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/delete)
cannot permanently delete them before their native hard-delete time.

For continuation, use a clean checkout of the pinned operator source above,
`scripts/ops/recover_dev_cloud_removal.py status --dev`, the same retained owner,
attempt, project, actor and original manifest. Obtain fresh normal owner approval
before new provider mutations, then `execute --dev --apply --manifest-sha256 …`.
Do not prepare a replacement plan or re-adopt after information deletion began. An
unrelated Hub update does not change the retained executor identity; incompatible
schema changes must preserve forward recovery. Credentials stay in memory/private
pipes. Session loss supplies neither executor exit nor provider settlement.

The live UI shows **Waiting for your cloud provider** with Refresh status only.
Close returned to the account view; Sign out reached the public landing page.
Every Apple Events action kept Chrome hidden and foreground focus unchanged.
Closing or signing out does not cancel the retained cleanup. This request keeps
the account; full account deletion has not completed. The separate Firebase audit
below made no identity mutations. The managed pilot and its PR workflow remain paused.

## Firebase Auth separation

**Dev web/server cutover deployed; owner Google sign-in and retained cleanup status verified.** The user accepts one fresh
sign-in and a native app update. Preserve original Firebase UIDs, application
owner generations, encrypted vaults, history, pod placement and pending deletion
journals. Email alone must not merge or replace an owner. Firebase documents
[UID-preserving import](https://firebase.google.com/docs/auth/admin/import-users);
imports can overwrite existing identifiers, so target collision checks and exact
readback are required before importing a retained cohort.

### UAT isolation completion — 14 November 2026

UAT still serves the shared production Firebase realm; its isolated cutover is
not yet accepted. `uat.id.hussh.ai` and `dev.id.hussh.ai` both pass strict HTTPS
handler checks. UAT's existing SDK service identity now has a staged UAT-only
credential; tested Auth permissions in production and Dev are empty. Staging a
credential does not select it in any live service.

The reported historical Parth phone-cleanup UID is natively absent in its original
shared realm. Its exact provisional UAT job settled through the unchanged guarded
lifecycle producer as `completed/not_found`, with UID, proof and claim scrubbed.
No production identity was deleted. Seven additional provisional intents settled under that original realm: two
confirmed absent and five existing production identities protected and retained.
No legacy phone intent remains pending at this observation; the migration fence
rechecks this before dispatch. Protected identities are never reported erased.

The existing Auth operator now has an explicit UAT v2 manifest and operation
context. It preserves the two reviewed, credential-free target identities without
updates. Absent identities import in ordered batches of at most 1,000 with
`allowOverwrite=false`. Every request is hashed and persisted before dispatch in
both the private receipt and existing native trigger comments. Observation never
replays a provider request; `continue-stage` and `continue-activation` explicitly
continue only after exact readback settles prior requests. UAT adds a temporary
INSERT fence on cleanup tombstones and requires zero unresolved legacy phone
intents before provider dispatch. It preserves unresolved app owners and their
identity/generation bindings; email does not confer migration authority.

UAT login isolation qualifies its existing release/journal guards and attested SQL
session. It does not apply Dev-only physical-erasure migrations 987/988 or certify
UAT physical erasure. Exact-source checks, reviewed import and activation receipts,
client/admin selection and normal owner sign-in remain release acceptance gates.

### Environment-specific sign-in domains

| Environment | Intended callback domain | Firebase Auth status |
| --- | --- | --- |
| Production | `id.hussh.ai` | Existing `hushh-pda` realm; domain and provider unchanged |
| Dev | `dev.id.hussh.ai` | `hushh-pda-dev`; original 156 UIDs retained |
| UAT | `uat.id.hussh.ai` | Callback/provider prepared in `hushh-pda-uat`; live UAT still uses the shared realm pending UID-preserving migration |

The Google `403 org_internal` incident came from the Dev project's existing
internal-only `Hushh Metrics Dev` brand. Enabling Firebase's auto-created Google
client inherited that brand. A correct project/client prefix did not qualify the
actual audience. The Dev provider now explicitly reuses the established `Hushh`
Google client `1006304528804-3dnrnqrga1nrv9p823bos2itrg5bra1c.apps.googleusercontent.com`.
This changes Google federation, not the Firebase token issuer or administrator.
The metrics client/brand remain unchanged. Google documents
[external client admission](https://docs.cloud.google.com/identity-platform/docs/web/google).

A fresh Console readback preserves all 57 existing origin/redirect entries and
adds only three origins and three callbacks, including the temporary Dev Firebase
callback. The production callback remains intact. Native Dev Auth URI checks
select the Hussh client for both Dev callbacks and refuse an unapproved domain.
The prior Dev provider configuration is retained in Dev Secret Manager for
rollback; no private credential appears in receipts. No user identity changed.

Both new domains are registered on their existing Hosting sites, with the exact
provider-requested DNS and certificate-validation records. Cloudflare native
readback and public DNS agree; production DNS is unchanged.
At the 9 November 16:25 UTC observation, both domains are `HOST_ACTIVE` and
`OWNERSHIP_ACTIVE`, with certificates `CERT_ACTIVE`. Strict HTTPS checks
return 200 for both `/__/auth/handler` and `/__/auth/iframe`. The unrelated
`/__/firebase/init.json` returns 404 even on the working default Dev auth site;
it is not the readiness oracle for these auth-only sites. The domain
prerequisites now pass; application selection remains held with the CI repair.
The Dev bundle still uses `hushh-pda-dev.firebaseapp.com`; no frontend build was
triggered by these provider and DNS changes. Google login is verified through
that working fallback; custom-domain owner login, native sign-in and UAT
namespace migration remain unqualified.

The existing Microsoft registration retains its two prior callbacks and adds
the working Dev fallback plus both new domain callbacks. Native Graph readback
verifies the exact five-entry set and unchanged application settings. Both
Firebase realms now have the matching Microsoft provider. Apple retains its
existing service identifier, team and key: all 15 old domain/return entries
remain, with four additive entries for the two domains. Fresh saved readback
shows 19 entries; anonymous checks accept all seven old return URLs and both
new callbacks while refusing an unregistered callback. UAT's Apple provider is
prepared with that existing registration. Provider configuration does not
claim a completed Microsoft or Apple owner sign-in.

The reported Dev `+91` code-send failure exposed an empty SMS region allowlist
in both new realms. Phone sign-in and billing were enabled, but no countries
were admitted. Each realm now explicitly allows `IN`, with native readback
confirming every unrelated setting is unchanged. Production is untouched; no
SMS or identity request was made by this repair. Real SMS delivery remains
pending one owner retry; other regions are not yet admitted. Firebase documents
that [new projects allow no SMS regions by default](https://firebase.google.com/docs/auth/web/phone-auth).

UAT's custom domain and provider configuration remain prepared for separate
Auth work. This account-erasure task performs no UAT import, activation, erasure,
schema change or application cutover. The unpublished UAT preflight experiment
was removed from the active candidate; its local Git history and sanitized
read-only receipts remain recoverable. Dev completion does not depend on UAT
ledger adoption, target reconciliation or batch-import work.

The existing `hushh-pda-dev` project is Firebase-enabled and Auth is initialized.
A disabled, task-created synthetic identity retained its UID through import and
native readback, then was deleted with native absence verified. This initial fixture changed no existing identity. The current disabled cohort
is recorded below. SDK import does not prove full
application erasure or a Google/native sign-in journey.

The Dev-owned Google provider, email/password and phone providers are now enabled;
authorized domains retain the two Dev Firebase defaults and `dev.one.hussh.ai`,
and now include `dev.id.hussh.ai`.
The new erasure service removed a separate disabled synthetic Dev identity with
native absence, then completed local erasure, raw-ID scrubbing and generation
retirement in disposable PostgreSQL. The fixture is absent and its local cluster
is stopped. This qualifies that provider/database boundary; the live interface
and native client cutover still require their own evidence.

Fresh lifecycle inventory selects 156 identities with current, validated,
unfenced actor/vault roots. The earlier 160-identity presence preview included
three retired identities and a providerless identity referenced only by
`pod_lifecycle_events`; preserve those records and exclude them from ordinary
active-account import. Historical presence alone is not import authority. All 156 passed disabled staging and subsequent activation under the reviewed
UID/generation manifest, restoring their original enabled states.
Eighteen claim-bearing identities retain mail markers and one WorkOS provenance
boundary; no admin claim key was present. WorkOS membership must be pinned before activation. A Dev-only canonical
SDK credential is staged in `DEV_FIREBASE_SDK_CREDENTIALS_JSON`. Live services
now use that existing Dev service account through canonical credential version
425; native permission testing grants Dev user management and none of the tested
production Auth permissions. The existing
Apple service now retains all 13 prior website entries plus the Dev domain and
return URL. Native preflight accepts both Dev and production callbacks and rejects
an unregistered URL. The Dev Apple provider is configured with native readback;
actual owner sign-in remains unqualified. Eight cohort identities have an Apple link.

The existing Dev project also has iOS `com.hushh.app` and Android `com.hussh.app`
Firebase app registrations. Their downloaded configurations match the Dev project,
sender and app identifiers. The canonical iOS configuration now selects Dev;
no installed native build has been verified. Provider and installed-device
acceptance remain open. The native sync follow-up
derives iOS `GIDClientID` and its Google callback from the selected Firebase
configuration. It rejects inconsistent client/callback pairs before copying,
preserves unrelated declarations and deep links, and is idempotent. Its regression
failed against the old implementation; 23 nearest checks and the actual downloaded
Dev configuration passed in a disposable fixture. No native build or device sign-in
is claimed. The callback fix landed through
[#9063](https://github.com/hushh-labs/hushh-research/pull/9063), with exact-source
CI and Team Authorization passing; it required no hub or pod redeployment.
Dev web-push VAPID is staged. Dev Sandbox APNs now has a topic-specific key for
`com.hushh.app`; its private material was transferred in memory to Dev Secret
Manager and the installed key/team configuration survived a fresh Firebase reload.
All 17 prior Apple keys remain present. This qualifies configuration persistence,
not device delivery. The production APNs channel within the Dev Firebase app and
physical-device phone/push acceptance remain unqualified. No Auth cutover or
personal identity import accompanied this setup.

The report-first `scripts/ops/firebase_identity_migration.py` operator preserves the
reviewed UID/generation cohort. `plan` writes a private hashed manifest; `stage`
requires explicit Dev, `--apply`, its reviewed hash and a new receipt path. It
imports disabled identities with `allowOverwrite=false` and an operation-bound
marker. After a governed hub deployment, `plan --staging-receipt` can refresh the
live source pin only for the unchanged, settled disabled cohort; it never imports
again or changes its historical receipt. `observe` reconciles uncertainty without submitting another import.
Native function/ACL qualification and durable deletion, generation and Firebase
mutation fences survive operator-session loss; the original session must retain
its exclusive lease for dispatch. No applied migration or database role changes.

After client/credential qualification, `activation-plan` binds exact disabled
preimages and the verified staging receipt. `activate` changes only enabled state
and the temporary claim, using individual administrator updates that cannot
recreate a missing UID. Each dispatch is checkpointed before HTTP in the private
receipt and the existing native fence comments. `observe-activation` never replays
an uncertain update. Mixed cohorts, stale receipts, extra authentication methods,
owner retirement and foreign records refuse. Unknown outcomes retain fences. The activation manifest also fingerprints current
WorkOS attribution or explicit absence. Active membership rows are locked across
the native update and readback; retirement and offboarding refuse. No membership
is created or inferred from email.
UAT replacement generations may preserve frozen WorkOS provenance only with an
independent Google credential, no deprovisioning marker and no captured profile,
identity or owner membership. The activation plan pins that absence and generation;
each update rechecks it. Replacement-generation SSO enrollment remains refused.
These operations require exclusive target-Auth administrator custody; SQL fences
do not constrain an unrelated Firebase administrator.

34 focused competing-session, interruption, credential-preservation and batch-resolution
cases pass. The operator reuses the existing owner batch resolver on the original
qualified SQL connection. A fresh 156-owner plan retained its exact manifest and
reduced observed proxy-to-exit time from 33 to seven seconds; activation timing
is not yet measured.
A real disposable Dev identity passed both staging and operator activation,
retaining its UID, password hash, salt and original password sign-in. Its native
absence and local PostgreSQL shutdown are verified. This is operator qualification;
156 personal identities passed disabled staging, exact native readback and fence
removal on operator source `eb338d1cccdb`. Operation
`bdb9c786-8098-4bd7-b5c3-6fda69eda8c3` used one import POST (HTTP 200), with no
source identity mutation. Activation on executor source `cdc2cabca6cd` completed for all 156 identities with
exact native readback, preserved credentials and released fences. The worker exited
zero; its SQL proxy exited and released its port. Source/production identities
were not mutated. [PR #9101](https://github.com/hushh-labs/hushh-research/pull/9101)
merged at `7e02cfe58395` after [exact-source CI](https://github.com/hushh-labs/hushh-research/actions/runs/42448729098)
passed on `843ce2e1a165`. The subsequent configuration rollout reuses application
source `328f02b7448d`; merging the operator did not itself redeploy the application.
Workspace now authorizes the existing Dev SDK OAuth client
`111315199141203280235` for `gmail.send` only. Native delegated-token minting
for the configured sender passed; no email was sent. All seven pre-existing
Workspace entries remain unchanged. No service account, project or mailbox was
created. The canonical support-mail SDK credential now belongs to Dev; the
qualified delegation permits only Gmail sending and does not grant production Auth access.
Two unused legacy Dev SDK secret copies are now disabled with native access
refusal; their exact version coordinates remain in the private retirement receipt.
Fresh checks found no references among nine all-region Dev services or five
us-central1 jobs. Canonical SDK version 425 selects Dev. The previous production
credential copy in version 423 remains enabled for paired rollback; fresh Dev
owner/interface acceptance now passes, while governed credential and old-revision
retirement remain outstanding. Complete
credential containment is therefore not yet claimed. No production IAM or
service-account key was changed.

Read-only Dev inventory qualified 279 guarded tables and found 217 vault owners.
156 match source Firebase identities: 146 have email and ten have neither email
nor phone. Of 61 unmatched vault owners, 42 have Firebase-shaped UIDs, two have
fixture-like names and 17 remain otherwise unclassified. These are unresolved
mappings, not deletion candidates. Of the unmatched set, 51 lack retained email,
one has a synthetic email, six have unmatched email and three have email now
assigned to a different source UID. Email equality does not authorize a merge.
Preserve all records. The target now holds the 156 verified activated identities; the temporary import
markers are removed. No source identity was mutated during this work.

Before broad acceptance, reconcile those mappings and qualify any registered Dev owners beyond
vault roots; preserve provider links, verified claims, password/MFA configuration
and account generations. Qualify web and native Google/Apple/phone paths, direct
pod admission, encrypted recovery and pending removal status on the target realm.
Remove production Auth-write authority from every credential available to Dev,
including the retained primary messaging/support credential and incompatible
retained runtime copies. A named SDK app alone does not provide credential containment.
Short-lived SQL locks do not serialize a later provider import against erasure
after process loss. Use the existing durable deletion release fence only for the
bounded, qualified import batch; recheck eligibility after installation, retain
intent before dispatch and reconcile uncertain outcomes without blind replay.
Do not hold a long freeze while unrelated client prerequisites remain unfinished.

The rollout reuses the single environment Firebase configuration and existing
build propagation and primary-project parity. An explicit backend erasure-realm
pin must agree with that canonical app. No second browser Auth configuration is
introduced. Dev web/server selection is now isolated; UAT and production were not
changed. Fresh isolated deletion intents use the pinned Dev authority; historical
shared-authority intents retain their original target and cannot inherit the new realm.
Installed Dev migration 987 extends the existing journal with immutable project-bound
authority and monotonic native-deletion evidence. Fresh isolated requests delete
only the pinned Dev identity after other provider cleanup settles; local erasure
and generation retirement require native `USER_NOT_FOUND`. An uncertain deletion
is observed without replay. Historical full-account and phone intents cannot
inherit a new Firebase target from current runtime configuration. Migration
adoption qualifies the complete function, trigger and ACL family; rollback refuses
after an isolated intent is admitted. Native qualification passed the complete
installed function, metadata, ACL, trigger and column family. A signed,
exact-operation status read can finish the device purge after the
identity disappears; it cannot authorize continuation or ordinary account access.
DB erasure alone does not fulfil the existing privacy promise to delete sign-in
information. Shared project membership by itself is not a continuing retention
purpose.

### Phone-only Firebase identities

Phone-only does not mean orphaned. A complete native read-only audit found 92
candidates among 3,382 Firebase users. Cross-plane indexed identity guards found
seven candidates with production vaults. Nineteen candidates have a different
verified application owner claiming the same phone across UAT/production; four
UAT phone-orphan intents report `firebase_authority_mismatch`. These categories
can overlap. Protect established owners and retain exact purpose-bound evidence;
never delete by suffix, missing email, age or absence from Dev alone.

The disjoint cross-plane result is seven protected vault owners, 15 additional
verified-owner conflicts and 70 unattributed phone-only identities. Dev also
retains two authority-mismatch cleanup intents. None of the current conflicting
verified claimants has a full-account deletion tombstone or retired generation;
their claims cannot be cleared as deletion leftovers. The audit mutated no
Firebase identity. Native request logging is disabled, so the inspected activity
surface does not establish how these UIDs were created. Firebase's current user
list alone cannot distinguish SMS proof, phone sign-in and historical cleanup.
Full-account deletion currently retains the shared Firebase UID; it does not
unlink its email. Phone-orphan deletion uses a separate exact-UID, keyed-proof
contract and revalidates the identity before mutation.

[PR 8975](https://github.com/hushh-labs/hushh-research/pull/8975) links SMS proof to
the existing email UID, but is a separate unmerged forward fix, not historical
cleanup. Its linked-account deletion adapter discards retained SMS proof while
the interface still offers deletion; the existing deletion contract correctly
refuses that request. Historical reconciliation and that integration gap must
be resolved without replacing vault ownership or bypassing shared-auth authority.

Migration `201_account_deletion_tombstones.sql` and the tombstone-aware runtime
form one compatibility boundary. Applying the migration before the runtime is
necessary, but it is not sufficient on its own: a full deletion that was
already in flight before the DDL committed can finish without crossing either
root trigger, and a legacy account can lack one of the two root rows.

The current local follow-up adds draft migrations 418–421. Cleanup retains only
required existing encrypted custody; registration generations and cloud-removal
recovery are not enabled by source tests. Migration 421 records exact destructive
admission before dispatch and permits only unapproved, inert-review cancellation.
It retains cancelled history and blocks legacy restore/deprovision bypasses. Both
application consumers and the qualified migration chain must be installed before
these controls can be offered. See the [readiness decision](../acceptance/private-agents.md)
for source versus deployed evidence.

## Reopened browser incident — 25 October 2026

This follow-up is source qualification until an exact-SHA release and deployed
owner journey prove otherwise. The 16:30–16:31 IST report matched a 271.6-second
DELETE that returned `ACCOUNT_DELETION_PAUSED`. UAT run
[40186576195](https://github.com/hushh-labs/hushh-research/actions/runs/40186576195)
failed migration 200 on an `actor_profiles` lock. It retained the root fences and
never deployed its candidate. Serving code was `24545d1`, not the newer staged
provider lifecycle. The reported owner binding was checked in memory; private
account identifiers and credentials do not belong in release evidence.

Background verification must keep the sealed recovery surface mounted. The
retained Account query cannot reopen Profile until authoritative session
admission succeeds. A release pause must be checked before provider or Files
work. New workers hold a shared dedicated-session admission lease through all
owned work; fence installation/removal takes its exclusive counterpart. Lost
sessions, unresolved dispatch receipts and erasing Files retain the pause.
Cancelling Files work joins every started provider thread, including siblings
of a failed DELETE. Local completion is separate from remote absence proof.

The Dev predeploy drain also found a historical fenced Files library whose
encrypted upload session had expired without a recorded local observation time.
An exact GCS session 404 can qualify `expired` only after purpose-bound session
custody, the fixed provider URI and fresh original-bucket identity are verified.
[Google documents both 404 and 410 as invalid session URIs](https://cloud.google.com/storage/docs/resumable-uploads#session-uris).
Generic missing status retains its conservative age requirement; conflicts,
changed custody or bucket identity, redirects and unavailable providers remain
unsettled. This terminal write receipt does not authorize deletion or establish
object absence: the normal owner approval, erasure and retention proofs still
apply. No historical local clock is backdated.

Deletion is confined to its selected environment. The reviewed shared Google
project hashes live in
`consent-protocol/config/account-deletion-authority.json`. Google revocation
covers every client in that project, so separate client IDs do not contain its
effect. See [Google's revocation contract](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke).
For those grants, the immutable inventory records `retain_shared_google`.
Explicit local-erasure confirmation permits removal of this environment's
custody while retaining shared access. It permits no refresh, shared watch stop
or revocation. Environment-exclusive grants retain the existing verified path.
Changing the policy invalidates the prior descriptor; uncertain effects require
reconciliation and cannot be converted into local approval.

Forward migration 423 requires producer receipt version 2 on fresh preparation
and rejects incompatible or shared-authority dispatch before external calls.
Historical version-1 receipts remain intact. New preparation requires the
installed contract. Application rollback retains this additive authority and
requires forward recovery for incompatible pending operations. Old synchronous
revisions cannot be protected retroactively by a receipt guard: deployment must
retire pre-contract consumers before removing the existing release fence.

`deploy/account-deletion/activate_release.py` composes the existing scheduler,
fresh HTTP-completion verifier and catalog-boundary SQL for shared Dev, UAT and
production. It qualifies exact serving SHA/run, installed producer contract and
old-revision retirement before activation. Commerce preview remains separate.
Failed activation cannot produce healthy acceptance. Current release tooling is
preserved when checking out an older target; incompatible source is refused.

Cleanup inspection/removal stays available when new provisioning is disabled.
GCP substrate teardown still refuses before reservation or irreversible work
when its independent control is off. The GCP account blocker uses the existing
reviewed cloud-removal path before explicit account continuation; Azure retains
its existing account-removal authority. These controls do not enable new
provisioning or certify physical removal of provider-retained copies.

## Surgical follow-up boundary — 24 October 2026

Fresh main `217007c715` is integrated locally, retaining its immutable 412–415
recovery-index migrations and bounded keyset erasure. Lifecycle authority now uses
418–421. The HTTP regression follows real 202 preparation and a durable worker claim
through finalization: 501 segments/300 revisions retain 700 ms statement limits,
trace correlation, peer preservation and atomic rollback. A failed final erasure
retains provider-cleanup authority; it does not delete Firebase identity or revoke
providers after the keys are gone. Source qualification does not enable enrollment
or certify a deployed environment.

The last verified serving account erasure removes local credentials before best-effort
provider release. A successful local deletion therefore cannot establish
project/account-wide OAuth revocation or recover a failed release after keys are
gone. The local follow-up now distinguishes confirmed Google revocation,
absence of only the submitted token and unconfirmed failures; durable staged
cleanup remains required before deployed acceptance is complete.

Local source now composes preparation, the existing cleanup worker, ordinary-use
fences, and the atomic erasure consumer. The forward migration retains original
encrypted custody through failure and replay. Refresh dispatch is journaled;
replacement authority is sealed into the same row before identity verification.
Late capture preserves custody without renewing a stale worker's authority.
Drive picker information survives cleanup-only rotation. Lost or uncertain
provider effects are retained for reconciliation, not replayed.

The API returns accepted cleanup separately from completed deletion. A
purpose-bound Firebase-verified status read survives refresh and terminal raw-ID
scrubbing; it grants no account or vault access. The privacy gate shows durable
progress without sign-out. Unsupported external-key revocation requires explicit
confirmation bound to the inventory digest, and cannot excuse uncertain OAuth
revocation. Locked-vault deletion collects that confirmation in the existing
final step, writes it into the initial cleanup receipt, and returns the person
to login with a pending notice once the durable operation is acknowledged.
Historical operations without recorded approval use the purpose-bound cleanup
confirmation, then sign out to login when that approval is recorded.
The UAT-only local reset now requires database attestation and empty
provider custody before following the same staged SQL path.

The latest focused checks passed **260 backend** and **167 frontend** cases,
including real disposable PostgreSQL, API/auth integration and the progress UI.
These are local contract results. The forward lifecycle migrations **418–421**
require replacement-account compatibility, combined-candidate qualification and
governed deployment. Main's migration 416 retains its separate owning contract. This is not deployed deletion or same-login registration evidence.

The agreed correction retains credentials only in their existing encrypted
custody, fences ordinary use, commits cleanup intent before provider calls and
persists exact outcomes before final erasure. Preparing a tombstone must also
phase-gate the existing push and marketing deletion triggers. Stop all affected
watches before revoking an associated grant. Provider failures remain repairable;
unsupported key revocation requires explicit local-erasure terms.

Same-login registration remains unavailable until the environment-local account
authority and its consumers are qualified. The local `419_account_generations`
authority now preserves Firebase's UID and immutable retired-account tombstones,
with an opaque owner for each replacement. Two complete erase/enroll cycles passed
on disposable PostgreSQL, including concurrent enrollment, exact cleanup replay,
old custom-token refusal and unchanged-owner write fencing. Removing the retired
UPDATE guard caused the same regression to fail. Anonymous/authenticated SQL
roles cannot call enrollment or read its ledger; future identity-table DDL inherits
the guard through migration 201's existing discovery.

The verifier and session-status response distinguish verified Firebase identity,
application owner and generation. Generation admission is **on** for shared Dev
and UAT: `ACCOUNT_GENERATION_ADMISSION_ENABLED` comes from
`vars.ACCOUNT_GENERATION_ADMISSION_DEV_ENABLED` / `_UAT_ENABLED`, default `true`.
The isolated commerce sandbox and production keep it off. Production's phone
rollback, cold fallback, reader probe and restoration gates still require it
absent or `false`, so enabling it there needs those gates changed first. A deleted
account whose generation-0 row is retired with confirmed cleanup and settled
Firebase writes is offered the existing start-fresh review on its next sign-in;
any other history stays **Action required**, except legacy erasures accepted
under [Legacy generation settlement (437, 438)](#legacy-generation-settlement-437-438). Federated and purpose-bound email
recovery had no deployed acceptance before this enablement; the UAT owner story
is the first.

Startup refuses generations only beside a truthy `HUSSH_TECH_CLIENT_ENABLED`
(`hushh_mcp/runtime_readiness.py`). Each deploy workflow decides the flag once in
"Decide account generation admission before the deletion fence", before any fence
installs. UAT runs that step for every scope, before runtime secrets sync, and
refuses that pairing there, normalizing the client flag exactly as startup does.
Secrets sync also publishes the client flag to the runtime config that the serving
revision reads, so UAT refuses a truthy client flag while the serving backend still
admits generations. To turn on the HushhTech exchange, first deploy the backend with
`ACCOUNT_GENERATION_ADMISSION_UAT_ENABLED=false`, then set the client flag. A
configuration error therefore fails before it can strand deletions behind a failed
release, or restart the serving revision into a refused startup. The workflow runs
from main but deploys any target SHA, so the step turns admission on only when the
target contains the web owner split. The marker is the owner ratchet test; older
targets deploy with it off.
WorkOS generation-0 memberships are supported (427). Replacement SSO enrollment
and the HushhTech custom-auth exchange return explicit unavailable outcomes before
provider mutation or exchange; they never bind an old callback to the latest owner.

Web surfaces read the validated application owner (`useAuth().userId`), not the
Firebase UID; it equals the UID for generation 0 and is `acct_…` for a
replacement. Turning the flag off afterwards is forward-only for anyone who
already started fresh: their replacement owner becomes unreachable
(`AUTH_ACCOUNT_NOT_FOUND`) until it is turned back on, and the 419 rollback script
refuses after any enrollment. Treat `false` as an incident stop, not a rollback.

Known limits while the remaining consumers qualify:

- A replacement inherits the shared Firebase record's verified phone, display name
  and photo. Drive grants addressed to the Google subject or email stay visible to
  the same person.
- Developer and MCP lookup by email or phone still resolves to the Firebase UID, so
  consent requests to a replacement account fail closed. The review-mode mint has
  no owner binding: never delete the environment-wired reviewer.
- UAT display-name and welcome-marker writes reach the shared production identity.
  An unsettled receipt blocks that identity's enrollment until it settles exactly;
  never settle one by hand.
- Approving a new device from a replacement account, and the native Siri request and
  entity bindings, still bind the Firebase UID on both sides of a proof, so they
  fail closed for that account until both sides carry the owner together. A ratchet
  test (`__tests__/lib/auth/application-owner-ratchet.contract.test.ts`) refuses new
  Firebase-UID owner arguments and UID-to-owner comparisons elsewhere in the web app.
- Departure cleanup knows a replacement owner only while this page has admitted it.
  Re-verification that withdraws the owner keeps it as the departing owner, and push
  cleanup accepts the session's Firebase UID as the same session. When admission
  offers start fresh in place of the terminal sign-out, the web first runs that
  sign-out's device purge for the departing owner. A backend without admission
  cannot prove a replacement owner erased, so it signs that owner out
  (`session_invalid`) and keeps its device state. Three cases still fall back to
  the Firebase UID:
  - a cold start that signs out while session validation is unavailable;
  - a terminal deletion seen first on a second device after a cold start;
  - start fresh offered after a reload or cold start.

  A deleted replacement owner is never admitted again, so its previews, push
  registration and durable copies then stay on that device until app information is
  cleared. Closing these cases needs a device-persisted, hash-only
  identity-to-owner binding, plus the Firebase identity in the web, iOS and
  Android preview-key records.
- The private Drive and V1 workers run without the flag. They still resolve `acct_`
  owners, but skip the generation-0 retirement recheck for queued work.
- With the flag on, owner-to-Firebase mapping reads the database and takes the
  owner's lifecycle locks shared on its own connection. Code that holds the owner
  graph lock must resolve the external identity first (`fresh_owner_record`); PWM
  invitations and research-ready email do. Profile research, Magic admission,
  business suggestions, developer access and passkey session mints still run that
  read on the event loop, so contention on one owner's lock can stall a worker for
  up to three seconds. Research-ready email still matches the Firebase UID, so a
  replacement owner does not receive it yet.
- The first release that turns admission on rolls back to a revision without it. A
  replacement account created in that window gets `AUTH_ACCOUNT_NOT_FOUND` until a
  later healthy release turns it on again. The two services roll back separately:
  a frontend-only rollback restores the pre-split web app beside the admission
  backend, which can start a replacement whose owner-keyed requests that web app
  then sends under the Firebase UID.
- Email sign-in codes issued by a revision without admission are consumed and then
  refused (`enrollment_expired`) by the first revision with it, for their five-minute
  lifetime. The person requests a new code.

An owner-to-Firebase mapping is suitable for reads; it cannot authorize a deferred
Firebase mutation across retirement. Device and passkey mints now map the exact
captured application owner to its external UID and stamp owner/lane claims in the
custom token. They never change global Firebase claims. Browser device approval
returns that same application owner and distinguishes unavailable authority from
invalid proof. The 101 focused device/passkey/auth cases pass. Email now captures external UID,
application owner, environment, purpose and reservation provenance before delivery.
A code for an existing identity can never recreate a missing Firebase user.
Enrollment uses its consumed database proof, not custom-token authentication time.
Proof consumption and exact generation activation commit together under identity
lock 199; token minting follows outside that transaction. A final owner/policy/
expiry check controls token release. Lost enrollment responses recover through a
new ordinary code, without replaying activation. Historical unknown cleanup stays
Action required unless the legacy settlement accepts it. Codes and enrollment tickets remain memory-only; the existing
challenge store holds encrypted destinations and keyed proof digests.

The local federated recovery path accepts independently fresh Google, Apple or
Microsoft identity proof only for explicit registration review. It does not admit
a retired account to private information. The owner confirms the exact prior
generation, cleanup operation and enrollment receipt. SQL stores the authentication
time and review digest, refusing changed proof on replay, expired proof and missing
receipt fields. Historical cleanup without qualified evidence stays **Action
required**, apart from the reviewed legacy settlement (437, 438). Unknown submission responses require status reconciliation, never an
automatic second enrollment. Normal session admission follows a confirmed result.
The frontend withdraws an old application principal before showing this recovery.

Full-account deletion now retains the external Firebase identity in every
environment. The existing `firebase_shared_identity_retained` classification is
kept for compatibility; it no longer implies a development-only policy. Only
verified provisional phone-orphan cleanup or a separately authorized enterprise
quarantine may use their narrower identity operations. Drain legacy deletion
workers before enabling replacement accounts: this change cannot undo an already
dispatched identity deletion.

Migration 419 records remote identity-write dispatch before provider calls,
using the existing owner 171→198 barriers and the enrollment identity-199 lock.
Its minimal receipts contain hashes, purpose, project, operation and settlement;
no names, credentials or SDK payloads. Dispatched or uncertain writes block both
enrollment and direct replacement INSERTs. Local erasure may still finish; only
an exact late settlement can release that enrollment barrier. There is no expiry
or automatic replay. Display-name and welcome-marker writes use an owned,
no-retry/no-redirect session with Google's documented
[Identity Platform update API](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v1/projects.accounts/update).
Restoring the pinned SDK retry policy made the same transport regression fail
with five POSTs instead of one. The pinned Firebase SDK otherwise retries mutation
POSTs after read/status errors;
never change its shared session per call to work around that behavior.

The retirement cutoff includes a 60-second issuer-clock lead margin, then requires
independently fresh sign-in; refresh-token `iat` never supplies that proof.
Migrations 418–421 are registered with matching contracts and are now applied on shared Dev and UAT. On 24 October, the latest
focused recovery checks passed 248 backend and 379 frontend cases, plus 41 native
privacy cases. The real PostgreSQL rehearsal passed two erase/enroll cycles in
127.87 seconds, including changed-proof replay, direct-INSERT refusal and a pending
current-generation identity write. TypeScript and changed-source lint passed.
These focused results overlap prior suites; they are not the final combined mirror
or live acceptance. The subsequent email checks passed all 46 existing and new
cases against disposable PostgreSQL. The full-schema two-cycle rehearsal passed
in 127.76 seconds, including concurrent email enrollment, immutable capture,
stale-code refusal, response-loss recovery and fresh email registration. The
email frontend/API checks passed 112 cases. Remaining generation consumers and
combined acceptance still precede activation.

The reviewed implementation direction separates that
external identity from an immutable application owner per account generation:
generation 0 retains its existing owner key; a replacement uses a new opaque key.
Resolve this binding only during fresh authenticated admission, never inside an
old job, callback or grant. Vault, device, native, provider and pod contracts must
carry the explicit application owner before replacement enrollment is enabled.
No global Firebase claims, identity deletion, email-based relinking or transparent
SQL parameter rewriting can substitute for this boundary.

## Database erasure runtime boundary

Full account erasure runs its complete synchronous SQL transaction on one worker
thread, including connection acquisition, lifecycle locks and commit or rollback.
The server event loop remains available for heartbeats and unrelated requests.
Before taking any domain or lifecycle lock, the transaction sets local lock and
statement timeouts to 3 and 20 seconds respectively. These limits cancel SQL in
PostgreSQL; an HTTP or coroutine timeout alone cannot stop a database thread.
They bound individual statements, rather than the total erasure duration.

A failed statement rolls back the tombstone and erasure together and releases
the account barriers before returning the existing `ACCOUNT_DELETION_FAILED`
response. In the serving legacy path, provider release and Firebase cleanup are
post-commit only; the staged replacement above moves provider settlement before
local erasure and preserves the person's shared Firebase identity.
Clients must still confirm active status before retaining the session after a
reported rollback; an untyped transport failure remains an uncertain outcome.
Failed optional-table deletes log only the table name and elapsed time for
diagnosis, without record contents or credentials.

The regression rehearsal uses an empty disposable PostgreSQL database: it holds
a row lock during erasure, proves bounded rollback without a tombstone or lost
account rows, and then reads active account status while the row lock is still
held. The event-loop regression separately proves a blocked database worker does
not prevent the server heartbeat from running.

## Owner-cloud erasure boundary

Account deletion also requires its owner's cloud inventory to settle. Preserve
the reserved attempt, exact resource incarnations and original setup evidence;
stop writers and reconcile uncertain provider operations before deleting their
dependencies. An accepted cloud DELETE or destroyed key is not resource-absence
evidence. Retention and protected provider objects remain explicit outcomes.

The local Azure correction uses dev-only migration 960 to retain the producer's
provider-revocation counters and the exact `connector_history_v1` coverage marker
from a validated v4 pod tombstone. Old zero-counter checkpoints remain readable;
they do not prove historical grant coverage and must not be backfilled. Its
read-only preflight probes the complete producer shape against the installed
checkpoint validator before the pod destroys keys. Deploy the hub decoder and
schema acceptance before approving an image that emits the marker: older hub
decoders reject additional response fields. Rolling 960 back locks the
registry against new reservations and refuses existing Azure reservations or
new retained outcomes. Other erasure schema rollback requires its own fenced,
drained release procedure; an application rollback does not recover deleted keys.

Before requesting key destruction, the hub now makes an authenticated, read-only
`crypto-erase/preflight` call bound to the exact owner, service and revision.
Its proof cannot authorize deletion. Missing or incompatible old-image support
returns `POD_ERASURE_COMPATIBILITY_REQUIRED` before any destructive POST; update
or repair that image first. The pod still independently checks schema acceptance
and provider revocation before destroying keys. Inspection of cleanup terms must
never call the destructive owner-access preparation port.

Dev-only 961 records the original Azure setup nonce and coordinates in the
existing job before its first write. Same-cloud retries preserve prior bindings
in that job; stale bound workers require reconciliation, and protected history
cannot be cleared or moved to another cloud. The 64-binding cap refuses another
binding while allowing terminal bookkeeping. Owner locks serialize replacement
with erasure reservation; disabled or missing guards refuse admission. This fence
prevents subsequent setup stages and internal ARM write retries. Setup/rebuild
cancellation joins the actual local execution, including queued and repeated
cancellation, before reporting interruption. That exit is not proof that a cloud
operation has settled; teardown remains refused until provider operations settle.

The local owner flow now composes read-only inspection, exact resource/retention
approval, fresh Microsoft authorization and the existing joined cleanup worker.
Ordinary account deletion refuses before pod erasure when this backend needs that
review. Checkpoint-only pod erasure precedes cloud cleanup; every subsequent ARM
DELETE, including Hussh’s own role removal, uses the fresh delegated grant and the
same durable request/acknowledgement/settlement journal. No synthetic legacy
revocation receipt is created. Retained legacy receipts remain validated.
The checkpoint-only port receives that exact delegated backend explicitly;
general placement resolution must not replace it with standing federation.
Admin ADC can independently verify cloud IAM and resource state during rehearsal;
it never substitutes for the provider's owner OAuth revocation receipt. Unknown
revocation preserves encrypted retry custody and blocks final key destruction.

The callback cannot approve terms or fall through into setup. Execution records a
bounded, nonce-hashed authorization outcome before spawning; early failure and
expiry remain visible without retaining tokens or provider bodies. Inspection
failures return directly. Settings retains the account until the independent
finalization transaction passes. The new flow is source-qualified only: 962 is selected in the dev manifest
for governed rehearsal, together with 963’s complete archive projection.
Destructive admission remains unavailable until both contracts are installed;
selection does not establish disposable live acceptance. See [Azure lifecycle](../../architecture/byoc-azure.md#erasure-heal-and-update-recovery-as-implemented).

## Remove cloud while keeping the account

The local follow-up adds **Remove cloud** to onboarding’s account menu and Hosting.
Discovery is read-only; the action is offered only when the installed schema
supports it. It opens a distinct **Remove cloud, keep account?** review. It does
not invoke account deletion. Vault unlock, exact resource/retention terms and
provider authority remain required. Opening the menu starts no inspection or
mutation. Native clients currently direct this operation to the website.

Dev-only migration972 binds this purpose to the existing erasure attempt and
resource journal. Azure execution rechecks that separate approval before OAuth
redemption and every worker admission. GCP reuses the recorded direct resource
erasure backend; it does not borrow Azure’s access-only capability. Approval
expires after ten minutes; a reviewed retry resumes the same retained operation.
Progress reads stop while hidden, on terminal/attention states, at their bounded
deadline and on closing. A running worker offers status refresh, not another
execution. Unknown progress is not rendered as verified resource counts.

Finalization requires qualified absence/retention evidence and reconciled setup
history. It atomically archives that proof, clears live cloud coordinates and
keys, advances the placement epoch, and retains the stable Hussh identity and
prior-home snapshots. The account, Firebase identity, vault and PKM stay. The
person chooses hosting again; Shared is never silently selected. A lost final
response is recoverable only while that exact released identity remains current.
An old response cannot remove or relabel a replacement pod. Unresolved historical
resources block completion; pending saves or provider timeouts do not release
custody. Eventual full account deletion removes this operation through its
existing independent transaction.

**Check hosting** observes only recorded owner resources through cloud control
APIs, without waking the pod. Confirmed absence, unreadable resources, a changed
incarnation and a running cleanup are distinct outcomes. Existing **Link existing
pod**, **Reconnect** and owner-approved Azure rebuild retain their own authority.
Reconnect repairs transport; it cannot recreate missing compute. Earlier cloud
homes remain visible when their cleanup cannot be proven. There is no
subscription-wide automatic reaper, label-only adoption or unattended deletion
of discovered resources.

This follow-up is locally verified source, not installed-cloud acceptance.
Migration972 remains dev-only; UAT/production do not acquire deletion authority
from a frontend deployment. Governed dev rehearsal must verify the exact schema,
owner review, cancellation/retry and resulting provider absence before availability
is claimed.

## GCP runtime quota grants

Dev-only migration 964 extends the existing runtime-grant erasure journal with a
`quota` slot. New GCP setup discloses both Vertex AI User and Service Usage
Consumer on the owner's project; the latter permits quota consumption, not API
enablement or billing changes. Each grant needs exact added-binding provenance,
the deleted service account's numeric identity and observed policy absence.
Repository release and finalization refuse a missing quota receipt or ambiguous
provenance. Older Vertex-only receipts remain readable. Apply 964 before admitting
the new bootstrap plan; do not backfill creation evidence from current IAM.
Drain quota-writing workers before schema rollback. Rollback also locks the custody
tables and refuses unresolved provision attempts, quota plans or retained receipts;
an application rollback cannot remove an unjournaled cloud grant.

## OAuth-project Gmail cleanup

Dev-only963 preserves the owner-specific full topic name, creation observation
and original operator IAM grants through notification retries, final provisioning,
host publication and erasure archival. Apply the schema before enabling the new
five-resource notification plan; old schemas refuse that plan before topic writes.
Legacy four-resource checkpoints remain readable. Rollback refuses retained
operator custody and requires forward recovery.

Cleanup uses verified attached consent-plane credentials for the OAuth developer
project; owner-project impersonation never supplies that authority. Delete only
the exactly bound, created topic after independently qualified subscription
cleanup, both original added grants, exclusive current IAM and a complete empty
subscription listing. Adopted/shared/conditional topics and unknown DELETE
outcomes remain pending. Pub/Sub exposes no immutable incarnation or conditional
DELETE token; the existing owner lifecycle fence remains mandatory. This is local
source evidence, not live operator-project cleanup acceptance.

## Private Azure setup and cleanup

Dev-only 961 records original setup bindings and bounded provider receipts in
`byoc_setup_jobs.stages`; it adds no credential store or second operation ledger.
Its latest verified dev ledger read (2026-10-15, 20:22 UTC) stops at 959. Recheck
that ledger before deploying: an applied migration must never be edited.

Fresh setup, approved updates and rebuilds hold a dedicated database session
until their actual thread exits. Version-2 hosted intents bind the original pod
identity, setup nonce and exact permitted requests. Updates additionally bind the
lease, operation, release, target and capability approval. Files dispatch requires
the current exact checkpoint. SQL restricts resource kinds independently of the
supplied request list; rebuild cannot recreate the group, identity, keys or
storage. Reject invalid rebuild intent before claiming a job.

The worker's exit, Azure's acceptance and Azure's terminal result are separate
receipts. Reserve acknowledgement, terminal and exit capacity before dispatch;
ordinary progress writes cannot spend it. A lost write response remains
unresolved and cannot be automatically replayed. Late results for admitted
writes remain retainable after erasure has fenced new work.

Interrupted cleanup may poll the original acknowledged operation using its
retained header kind, immutable URL/hash and request ID. Reconciliation requires
current owner/worker approval and never sends another DELETE. Reject changed
subscriptions and normalized path escapes before requesting the operation.
Legacy asynchronous receipts without a known header kind remain unresolved;
resource404 alone does not settle them. Independent absence still follows a
terminal provider receipt. Provider-retained copies need separate disclosure.

Cleanup now retains a fresh final GET-set receipt and actual worker exit as
separate, append-only execution receipts in the same erasure record. The final
readback binds the exact plan and retained resource-state digests; missing or
reappearing resources in that evidence refuse completion. The joined thread
runner fences cancelled dispatch and waits for exit-receipt persistence before
closing its dedicated session, including repeated cancellation. An exit may
truthfully be failed or cancelled with unresolved provider work. Receipt writes
can finish after approval expires; new mutations cannot. Neither receipt proves
provider-retained copies were purged, and source composition keeps public cleanup unavailable unless the complete
archive, retention and final account-deletion schema is installed.

The local full-inventory path additionally compares every canonical resource's
kind, API version, parent coverage and expected identity/configuration before
execution. It removes the exact `one-chat` deployment before its account, refuses
unknown/incompletely listed deployments and requires a verified empty listing
before parent removal. Parent authority is checked at dispatch, so observing an
already-deleted child can still recover after its parent disappears.

The retained cleanup state now holds SQL-derived original setup history. Its
hash must still match the protected setup job; oversized evidence refuses before
the first cleanup write. Final archival keeps that actual history and resource
receipts, and schema rollback refuses retained Azure live/archive custody.

[Key Vault deleted-record](https://github.com/Azure/azure-rest-api-specs/blob/220ad9c6554fc7d6d10a89bdb441c1e3b36e3285/specification/keyvault/resource-manager/Microsoft.KeyVault/stable/2023-07-01/keyvault.json),
[Storage deleted-record](https://github.com/Azure/azure-rest-api-specs/blob/220ad9c6554fc7d6d10a89bdb441c1e3b36e3285/specification/storage/resource-manager/Microsoft.Storage/stable/2023-05-01/storage.json)
and [AI account deleted-record](https://learn.microsoft.com/en-us/rest/api/aiservices/accountmanagement/deleted-accounts/get?view=rest-aiservices-accountmanagement-2024-10-01)
observations retain only exact resource identities and provider dates/policy.
Storage recovery handles and raw response bodies are excluded. A missing record
never establishes physical purge; no Storage purge date is invented. Read-only
observations may finish after mutation approval expires. Final active-resource
receipts bind the retention observations; source checks alone do not establish live cleanup or account-finalization
acceptance.

If replacement polling fails, only the existing exact incarnation/revision/image
verdict may settle that original request. Timeout remains unresolved. The explicit
`RoleAssignmentExists` denial is a terminal refusal, not an uncertain write.
Optional registry-image pruning is excluded from governed hosted updates until
its data-plane deletion has equivalent durable receipts; retain the predecessor.

These receipts do not qualify historical workers or authorize group-wide
resource deletion. Before full cleanup, reconcile every retained setup attempt,
stop old writers and upgrades, establish exact resource ownership and obtain
fresh owner authority through the existing deletion attempt. Preserve unrelated
resources. Record soft-delete and purge-protection retention separately from
logical erasure; never report cleanup solely from key destruction or an accepted
DELETE. The dev offer remains unavailable until the selected schema, owner interface and
disposable live cleanup have qualified together.
Once every retained backend revision carries the v201 contract, ordinary
rollouts keep account deletion available. The deploy first verifies the live
unfenced database, including both tombstone triggers, the DDL guard, every UID
write guard and the identity-presence backfill. It runs the same verifier after
migrations and still proves a fresh cleanup-scheduler drain before reporting a
healthy release. Migration 350 is the sole reviewed unrelated exception: its
Circle chat SQL files must match pinned hashes and the manifest must add only
that migration. The verifier change in this release is also pinned to its
reviewed hash. A changed account-deletion path, any other migration change,
an older revision, a stale fence, or failed verification takes the fenced path.
The same decision applies in UAT and production. A failed routine rollout to a
v201 revision does not install a new fence during rollback.

## Forward rollout authority gate

The release owner must complete this sequence for each environment:

1. Disable or gateway `DELETE /api/account/delete` on every serving revision.
2. Drain in-flight account-deletion requests and record that the request count
   is zero. Do not infer a drain from low traffic.
3. Apply migration 201 and verify both `BEFORE DELETE` root triggers on
   `actor_profiles` and `vault_keys`, plus every catalog-installed INSERT and
   changed-identity UPDATE guard. Verify the DDL event trigger is enabled so a
   later `CREATE TABLE` or `ALTER TABLE` cannot add an unguarded UID column.
   Confirm the versioned installer completed its hash-only
   `account_identity_presence` backfill and that exact UID lookup uses that
   table's primary-key index; the request path must not scan every UID column.
4. Shift 100% of traffic to a tombstone-aware bridge revision. If an old
   revision must remain temporarily, it must contain the same namespace-171,
   then namespace-198 lock and tombstone checks.
5. Provision a dedicated least-privilege Cloud Scheduler service account, pin
   its exact email and backend-origin OIDC audience on the runtime, and verify
   the enabled Cloud Scheduler job with
   `deploy/account-deletion/setup_cleanup_scheduler.sh`. The target must be the
   exact HTTPS `POST /api/account/deletion-cleanup/drain?limit=10` endpoint and
   must carry a Google-signed OIDC token. Never place a reusable credential in
   Scheduler headers or job metadata.
   The deploy identity also needs `logging.logEntries.list` so the release gate
   can require a fresh execution-log
   `type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished` record
   for that exact job and URI with a concrete HTTP 2xx response. A changed
   `lastAttemptTime`, a missing HTTP status, or an earlier successful run is not
   completion evidence.
6. Run the two-connection stale-writer rehearsal. A writer waiting behind a
   deletion's namespace-171 lock must resume only after commit and fail with
   SQLSTATE `23514`; it must persist zero rows.
7. Re-enable account deletion only after steps 1-6 are evidenced.

Migration 201, its backend lifecycle runtime, and the web/native invalidation
UX must deploy as `scope=all`. The shared scope resolver
(`scripts/ci/resolve-deploy-scope.py`, used by UAT and production) rejects a
narrower manual override whenever any account-lifecycle boundary file differs
from either serving service.

## Production procedure

`.github/workflows/deploy-production.yml` runs the same controls as UAT. Every
backend deploy does these steps in order:

1. Build the backend image once and pin its exact linux/amd64 digest. With
   `backend_image_source=promote-from-uat`, copy the digest UAT verified for
   this SHA into the production registry instead of rebuilding (see
   [CI: deploy image pipeline](../releases/ci.md#deploy-image-pipeline)); the pin and every
   later check are unchanged.
2. Qualify the unfenced path against every retained backend revision, changed
   files and the live database. If any proof fails, install the deletion fence
   on `hushh-pda:us-central1:hushh-vault-db` (database `hushh_vault`).
3. Reassert any required fence, run the production release migrations, then
   verify the migration 201 boundary and record the tombstone count.
4. Deploy that exact digest with no traffic, tagged
   `account-deletion-<run id>`, and check the candidate's `v201` label, image,
   SHA, and health before promotion.
5. Only after the release is classified healthy, configure and verify the
   Scheduler job, run it, and wait for a fresh HTTP 2xx `AttemptFinished` log.
   Then retire every pre-v201 backend revision, verify the boundary again, and
   remove a fence if this release required one.

The workflow does all of this itself. The step names and their order are
pinned by `consent-protocol/tests/test_account_deletion_release_workflow.py`.

Production dispatches share one global concurrency group, `deploy-production`,
with `cancel-in-progress: false`. Two releases can never interleave the fence.

Production facts:

- Scheduler job: `account-deletion-cleanup-production` in `us-central1`,
  target `POST https://api.hushh.ai/api/account/deletion-cleanup/drain?limit=10`,
  OIDC audience `https://api.hushh.ai`.
- Scheduler identity:
  `account-deletion-cleanup@hushh-pda.iam.gserviceaccount.com`. It holds no
  project roles; the Scheduler service agent mints its short-lived OIDC token.
- Deploy-identity access beyond the normal deploy roles: the custom project
  role `accountDeletionSchedulerOperator` (Scheduler jobs get, list, create,
  update, run, pause and enable; locations list), `roles/logging.viewer` so the gate can read `AttemptFinished`
  logs, and `iam.serviceAccounts.actAs` on the cleanup service account only.
  Grant actAs through `roles/iam.serviceAccountUser` on that one account; the
  setup script also needs its `iam.serviceAccounts.get` to describe the
  account instead of trying to create it.

  Release quarantine uses `cloudscheduler.jobs.pause`; restoring a paused job
  uses `cloudscheduler.jobs.enable` (the permission for the resume API). Both
  belong to this existing bounded role, not a separate administrator grant.

A production release reports `healthy` only when activation succeeds. A failed
fenced transition keeps deletion closed (SQLSTATE `55000`) until a proven
recovery. A routine verified v201 rollout keeps deletion available even if its
candidate fails and traffic rolls back to v201.

### Recovery when a failed deploy leaves the fence installed

Prefer a new governed production deploy of a healthy SHA; its activation step
removes the fence with all of its evidence. Remove the fence by hand only when a
redeploy is not possible, and only in this order:

1. Confirm that 100% of traffic is on a revision labelled
   `account-deletion-contract=v201`, and that no pre-v201 backend revision
   remains (use `gcloud run revisions list` and read the labels).
2. Through the Cloud SQL Auth Proxy, run
   `deploy/account-deletion/verify_release_boundary.sql` against `hushh_vault`
   and confirm it succeeds.
3. Only then run `deploy/account-deletion/remove_release_fence.sql`. It drops
   both fence triggers in one transaction and refuses to commit if either one
   remains.

If the boundary check fails, leave the fence installed. Account deletion that
fails closed is the safe state.

In UAT a retained fence sustains itself. Every later backend deploy fails the
unfenced preflight (`expected_fence_count=0`) and takes the fenced path, and
only a release classified healthy reaches the activation step that removes the
fence. Meanwhile the cleanup drain stays HTTP 200 and reports
`paused_reason=release_fence_installed`, so the scheduler itself never fails;
watch the stalled alert below instead. Before any manual step, confirm that no
Deploy UAT run is in progress or queued. This adds no removal authority: use
the ordered steps above, and never adopt another release's fence.

For the recorded 27 October restoration, a verified application was already
serving when the hosted activation command selected system Python without its
database driver. An explicitly recorded admin continuation used the unchanged
canonical `activate_release.py`, the verified project Python environment and
the original expected source/run. It repeated the complete schema, document
barrier, Scheduler delivery, retained-consumer and traffic checks before removing
the fence. This was a bounded operational exception, not hand-written SQL or
a successful hosted receipt. Preserve the failed workflow and separate repair
evidence; do not generalize it into permission to adopt another release's fence.

Before step 7, also prove that operational scripts cannot delete and recreate
`actor_profiles` or `vault_keys`. Migration 201 deliberately interprets either
root deletion as full-account erasure. `fix_partial_vault_rows.py` is therefore
inspection-only, and the local reviewer mirror must use in-place root upserts.

This rollout closes the cross-device lifecycle bug; it does not by itself
settle every legal-retention decision. Existing retention policies continue to
govern append-only or regulated evidence such as
`fabric_receipts`, `consent_audit`,
`consent_audit_receipts`, and
`internal_access_events`, and the UAT-only `hushh_tech_link_events` identity
ledger. Their documented retention/redaction policy, rather than an incidental
cascade, controls whether they survive an account deletion. Although the
tamper-evident receipt chain remains retention-controlled,
`consent_audit_receipts.subject_id` is a raw account UID: migration 201 must
backfill it into `account_identity_presence` and reject new receipts for a
tombstoned UID so retention cannot become account resurrection.

The UAT schema also contains personal-agent/BYOC tables that are still parked
and flag-off in the release migration tree. Account deletion must never erase
their provider coordinates and leave an external agent or customer-cloud setup
running. There is no in-repo consumer for the parked
`personal_agent_deletion_tombstones` design. Therefore any BYOC job, lifecycle
event whose registry is missing, provisioned/non-unprovisioned registry status,
external provider coordinate, or existing deprovision intent blocks account deletion with
`ACCOUNT_DELETION_EXTERNAL_RESOURCES_REQUIRE_DEPROVISIONING` and rolls back the
whole database transaction. Only a registry proven `unprovisioned` with no
external coordinates may be removed directly. This remains a no-ship gate for
enabling personal-agent/BYOC provisioning: an owned provider deprovisioner and
independent absence proof must land before deletion can safely report success
for a provisioned account.

Live-catalog erasure coverage also includes
`one_location_visibility_preferences`,
`one_location_visibility_exclusions` (both owner and excluded-user roles),
`kai_location_referrals` (owner, referrer, and candidate roles), and the
personal-agent tables above. `hushh_tech_link_events` is deliberately excluded
from this transactional delete set because its append-only trigger requires an
explicit redaction design under the existing retention policy. This change does
not introduce a new release-approval authority; the normal release SOP applies.

The in-process 60-second cleanup loop is a latency optimization only. Cloud Run
may freeze an instance after a response, so the external scheduler is the
durability path for pending Firebase deletion/quarantine work.

### Shared identity and repeat sign-in

A shared Firebase identifier is supported across environments. A non-production
environment cannot delete that shared production principal. Backend erasure
still fences the environment's current application account permanently; signing in again
with that UID cannot restore the erased account. Normal and lost-vault deletion
report `ready_to_start_fresh` only after Firebase removal is confirmed. A
terminal tombstone preserves the installed-client `AUTH_ACCOUNT_NOT_FOUND` code
with additive `account_lifecycle: deleted`; current clients show a persistent
neutral deletion notice instead of a generic login loop. This discriminator
does not establish provider cleanup or authorize re-enrollment.

For repeat onboarding before terminal erasure, use the authorized account-reset
flow. A genuinely new Firebase UID is independent of the previous tombstone.
Same-UID re-registration uses the environment-scoped account-generation contract.
It is on in shared Dev and UAT (see the generation status above): signing in again
offers the start-fresh review, and a confirmed review admits a new opaque owner.
Existing owners remain unchanged; retired authority must never reach a replacement
generation. Separate Firebase projects are an alternative, not a prerequisite.
Never clear a tombstone, reconnect by email or mutate a production identity as an
incident workaround.

Full-account cleanup now records `identity_retained` when validated nonproduction
authority deliberately preserves the shared identity. The hashed tombstone stays;
its raw cleanup UID and next-attempt timestamp are cleared, and the existing
`quarantined` bookkeeping state stops automatic retries. This does not mean that
Firebase was disabled, deleted or remotely logged out. Exact claim matching and
the non-null-UID guard refuse late settlements. Genuine provider/configuration
failures and provisional phone-orphan cleanup remain retryable. The deletion
response reports `ready_to_start_fresh` only when Firebase removal is confirmed,
so it stays `false` while the shared identity is retained. Where generations are
on, the next sign-in reaches start-fresh through `registration-status` instead.

### Start-fresh recovery screens

Each registration screen offers only a step that can change its answer:

- Fresh proof comes from a Google, Apple or Microsoft sign-in (`registration_review`)
  or a new email code (its purpose-bound enrollment). Any other session (phone,
  password, custom token) can't supply it, during the identity wait or after it, so
  that screen asks the person to sign out and choose a sign-in option, with Sign out
  first; the title names a phone sign-in only when the session's own token says so.
  The native app verifies Google and Apple only; a Microsoft sign-in is sent to the
  web instead of a button that always fails.
- `historical_cleanup_unconfirmed` and `identity_write_unconfirmed` are support-led
  (`support@hushh.ai`). Neither expires or replays on its own (see migration 419
  above), so the screen offers Email support and Sign out, with no refresh or polling.
- Refresh appears only on the review, where its answer can change, and reads
  "Checking…" while pending at every recovery mount. Forced validations coalesce: at
  most one runs and one waits. Sign out is never disabled.
- Dev and UAT builds trace this journey in the browser console; filter by `[KARMA]`.
  Lines carry an opaque operation, sequence and elapsed time, then enums only:
  `registration.shown` (state, reason, verification, the session's sign-in method,
  rendered controls), `registration.refresh_*` and `session.validation_*` (outcome,
  duration), `email_code.code_stale` (code, status) and `phone_transfer.transfer_refused`.
  `lib/observability/journey-trace.ts` gates them on `resolveAppEnvironment()`, so
  production prints nothing, whatever debug flag is set.

## Maintainer UAT backend-only erasure

The test-account helper uses `AccountService.erase_uat_backend_account`, not
the public full-account deletion route. Execution requires exact email/UID
binding, a non-production runtime, and attestation of the connected UAT
PostgreSQL cluster using the existing server-identity contract.

It reuses canonical transactional erasure and its retention policy, but skips
provider credential snapshots and revocation. The same UID locks protect a
terminal tombstone containing no raw Firebase UID or cleanup intent. Existing
external-cleanup intents fail closed rather than being canceled. Firebase
sign-in and shared provider grants remain intact; the erased UID cannot
recreate its UAT account. This is erasure, not same-UID fixture repair.

Verify remaining owner/email-linked rows independently. Catalog discovery is
not authority for broad follow-on deletes or removal of append-only evidence.
Shared backups and any separately retained evidence remain subject to their
existing retention review; this operation is not a claim of legal clearance.

## Deletion visibility and realtime reconciliation

Committed full-account admission makes the exact owner unavailable immediately
through its tombstone. It publishes the existing metadata-only connection-graph
event in that same transaction. Foreground web and native clients consume it
through the shared feed stream. Failed admission or rollback emits no update.
Provider cleanup may remain pending; visibility retirement is not an
erasure-completion receipt.

Capture affected peers before removing relationships: mutual/trusted connections,
pending requests, Circle members and pending invitees, direct Location shares,
access requests and referrers, SMS contacts, and matched public-link submissions.
UI invitation/submission projections exclude retired identities while their
cleanup inventory remains intact. Reconciliation uses exact application owners;
a recreated account generation does not inherit the departed owner's graph.

Clients fence older profile, directory and SMS-roster reads when reconciliation
starts. Authoritative profile 404/410 clears identity and actions, including during
catalog pagination. A temporary provider/read failure remains retryable. Resume
and reconnect repair missed updates; offline devices reconcile when they return.
Unrelated public-profile viewers also revalidate the lightweight public record
every 30 seconds. Visible directory reads become eligible after two minutes and
are checked on the shared 30-second clock; network browsing repairs on the
two-minute clock. These are fallback freshness bounds, not immediate
subscriber notifications for unrelated strangers.
Notification delivery is best-effort, while every subsequent server read enforces
the committed retirement barrier. Existing native push remains at final erasure;
provider fan-out does not delay deletion admission.

## Deletion completion: early drain and owner notice

A committed full-account admission (self, lost-vault or phone-linked deletion)
wakes the serving instance's in-process cleanup loop, so erasure starts at once
instead of at the next 60 s tick. The wake only shortens the wait: the same
release admission, `SKIP LOCKED` lease and single erasure transaction run, and
the `*/2` scheduler drain stays the authority. Done means the committed
`erasure_phase='erased'` transition. The shared Firebase identity policy settles
as `quarantined` with `firebase_shared_identity_retained`; that is the designed
retained-identity success state. Isolated Dev identity erasure follows its
separately qualified Firebase journal. Start-fresh eligibility comes from the
verified server outcome for the selected environment.

After that commit, and outside release admission, the worker sends the
`account_deleted` notice from `one@hushh.ai` to the retained sign-in's verified
email. Delivery is at most once: the erased transition commits once and is never
claimed again, Hussh never stores the address (the One mailbox keeps its Sent
copy, as for every account notice), and an uncertain or failed send is logged
rather than replayed. An erasure that commits after the worker's 90 s claim
budget sends no notice; that loss is accepted. There is no backfill. Outside production the notice
goes only to the test-mode `SUPPORT_EMAIL_TEST_TO` inbox (UAT); shared Dev runs
in live mode and skips it. Look for `account_security_email.accepted
kind=account_deleted`, `account_deletion.notice_skipped reason=...` or
`account_deletion.notice_failed`. None of these lines carries a recipient or
identifier.

The web follows the cleanup status's `retry_after_seconds` (3 s) while erasure
runs, then re-checks registration once just after `retry_at`. The 60 s identity
wait after erasure is a security gate and is not shortened. Registration review,
verification and attention states are never polled automatically; cleanup
attention and confirmation states keep the read-only 2/5/10/30 s status ladder.

## Required monitoring

Retiring a feature does not retire its erasure obligation. Historical
`one_kyc_workflows` mail records remain in the optional-table cleanup for
account reset, full deletion, and UAT backend-only erasure. Delete them by
the current owner's UID before deleting the account spine; the legacy
foreign key otherwise sets the owner to null. This does not restore the
retired KYC intake feature or change audit retention.

Alert the IAM on-call when any of these conditions occurs:

- the `account-deletion-cleanup-*` scheduler is disabled or its last attempt
  failed;
- `account_deletion.cleanup_scheduler_failed` appears in Cloud Logging;
- a due tombstone remains in `pending`, `retry_pending`, or `quarantined` for
  more than ten minutes;
- a `running` claim remains older than the five-minute lease-reclaim window;
- `quarantine_incomplete` is returned by the synchronous cleanup attempt;
- `account_deletion.cleanup_stalled` appears in Cloud Logging. The drain logs
  `account_deletion.cleanup_paused` at WARNING while a release pause holds due
  work, and escalates to ERROR `account_deletion.cleanup_stalled` once a due
  deletion has waited ten minutes. Both carry an enumerated `reason`
  (`release_fence_installed`, `release_lock_unavailable`,
  `lifecycle_roots_missing` or `admission_check_failed`), the due count and the
  oldest due age. `reason=release_fence_installed` means a failed release
  retained the fence; follow
  [Recovery when a failed deploy leaves the fence installed](#recovery-when-a-failed-deploy-leaves-the-fence-installed).
  The managed log metric `obs_account_deletion_cleanup_stalled_count` and the
  `[Managed] One Account Deletion Cleanup Stalled` policy alert on this event.

The rollout evidence must include scheduler state, exact target URI and method,
exact OIDC service-account email and audience, oldest due-intent age, counts by
cleanup status, and a successful bounded drain. Raw Firebase UIDs must not
appear in evidence.

## Rollback authority gate

Once any tombstone exists, an arbitrary pre-201 traffic rollback is forbidden.
An old verifier ignores tombstones, and unchanged-UID UPDATE guards intentionally
permit cleanup mutations; routing deleted identities to that code can recreate
state outside the intended bridge.

Backend traffic rollback additionally requires the target revision's exact
`deploy-sha` to pass the preserved current activation tool's `--qualify-rollback-source`
check. A `v201` label alone is insufficient: some such revisions erase Files
before reaching the SQL fence. The shared rollback helper enforces source
qualification for Dev, UAT, production and late Drive-worker rollback; missing,
unavailable or legacy source refuses the traffic mutation. An already-serving
no-op is not compatibility proof. This rollback check also requires migration 425
in the target source manifest, preserving retired-phone admission. It refuses
pre-phone sources even when phone state appears empty; the current lifecycle does
not prove phone-writer quiescence. Initial producer admission still uses the
separate `--qualify-source` check. Keep the installed fence on release failure.

Never drop a non-empty tombstone table. A code rollback leaves the additive
schema and triggers in place. Schema rollback is limited to an unused migration
whose table is still empty and follows the checked rollback script.

## Lost-response recovery

The session-status and authenticated lifecycle checks acquire shared UID locks
in namespace order 171 then 198 before reading the tombstone. If an exclusive
deletion barrier remains held longer than the bounded lookup window, the API
returns `423 AUTH_ACCOUNT_DELETION_IN_PROGRESS` with `Retry-After: 2`, not a
generic availability error. Web and native clients must retain their privacy
gate and boundedly re-probe on that state; they must never release cached Vault
content while it is unresolved.

Clients treat a network failure after submitting deletion as an uncertain
outcome. Immediately before `DELETE /api/account/delete`, retain the exact
UID-bound Firebase token used for that operation in memory. Probe
`GET /api/account/session-status` with that captured token first. Only if the
result remains inconclusive and Firebase can still issue a token should the
client force-refresh once and re-probe; a post-delete fresh token may be
impossible. `AUTH_ACCOUNT_NOT_FOUND` from either status probe or a repeated
delete is a successful terminal deletion outcome: clear local user state and
return to login. Any other lost or uncertain response remains fail-closed: a
momentary `active` probe can be a pre-commit database snapshot while deletion
is still finishing, so the client must clear local user state and must not offer
automatic Retry. This avoids requiring a now-erased `VAULT_OWNER` token to
repeat an already-committed destructive operation or racing that commit.

The independent managed-Dev audit found an additional incomplete contract. Managed
GCP pods may persist commit-log memory and Files under `pods/{hushhId}/` in a
shared bucket and derive keys from a shared master. Existing completion requires
BYOC setup and Memory Bank receipts, so it cannot establish managed completion.
Fresh managed creation is hard-disabled by the hosted-tier guard, independently
of deployment flags; existing registered resources still require cleanup.
Keep this path refused while its owner-prefix generations, retention, historical
memory modes and exact compute incarnation remain unqualified. Do not synthesize
BYOC receipts, delete a shared bucket/master, or report compute absence as account
erasure. The reported UAT owner had no registered pod/BYOC/lifecycle rows in the
2026-10-25T12:28Z read-only observation. This is scope evidence for that incident,
not a proof of managed-Dev deletion or a deployment result.

Shared-authority classification uses the configured registration and retained
owner/subject metadata before opening any token. It supplies no provider credential
and still requires the digest-bound local-copy confirmation. This metadata does
not prove the token’s historical client or external validity; report local-copy
erasure and retained external authority. Exclusive and unknown grants keep their
existing custody and verification requirements.

Connector v2 cleanup reads frozen JSONB row snapshots, whose timestamp fields are
ISO strings. Credential opening normalizes that representation before comparing
the encrypted envelope’s exact expiry; it still rejects changed owner, connector,
generation, version and expiry. The nearest credential regression covers typed
and JSON snapshots plus substituted expiry, and runs in the required deletion
check. A first read-only probe without complete adapter configuration is
unevaluable; it must not be classified as corrupt stored credentials.

Mixed provider inventories treat an explicitly approved, scoped shared Google
watch as retained while allowing unrelated exclusive grants to finish. Pending,
uncertain, unapproved or incorrectly scoped watch receipts still block revocation.
The focused dispatch regression fails against the previous implementation.

The existing CI backend path filter also selects deletion deployment helpers,
Dev/UAT/production workflows, their runtime-configuration writers and image build
inputs. Infrastructure-only edits therefore run Protocol and Integration,
including the required deletion pack. The path-contract regression rejects
excluded lifecycle/runtime inputs. Live console or secret changes still require
environment-bound runtime attestation; path selection is not deployed proof.

### Staged phone-reader rollout

Production phone recovery is enabled only after every retained backend revision
qualifies for the strict 425+431 admission floor. The first rollout deploys the
phone-aware candidate with `AUTH_PHONE_RECOVERY_ENABLED=false`, verifies the
runtime gates, and retains deletion fences while the canonical lifecycle
retirement drains incompatible readers. A subsequent backend release may enable recovery when the fresh
revision inventory passes. `AUTH_PHONE_RECOVERY_PROD_ENABLED=false` remains the
producer kill switch; it does not erase pending work or stop recovery consumers.

Before the first rollout, `phone_rollback_sha` selects an independently accepted
UAT backend source. Main-owned tooling verifies its packaged public admission
chain without cloud credentials, pins the copied production image digest, and
stages a zero-traffic reader with production bindings and recovery disabled.
Exact source comparisons preserve phone dispatch, reconciliation and notices.
The actual revision must pass runtime, health and generation-branch checks before
creating the primary. The selected revision is revalidated before promotion and
used by rollback, final classification and retention. Protected-document reader
authority is independently checked before rebinding only that backend entry.

WorkOS remains directly disabled from revision creation. The initial 427 rollout
qualifier separately verifies complete issuer history and empty membership and
SSO mutation authority. A missing history, unknown source or issued authority
blocks this initial rollout; it does not authorize SSO activation or an older
reader. Release artifacts retain the plan, exact image probe, selected revision
and these aggregate checks without phone numbers, OTPs or owner identifiers.

The removed restoration revision `consent-protocol-00305-zuy` retains one direct
closure observation from successful production run `40475676949`, attempt 2.
The WorkOS qualifier authenticates that exact immutable archive through the
existing restoration receipt owner and checks its pinned original member digest.
Only audit requests within that observation's original horizon may use it.
Later same-name events, changed source or creation identity, reappearance and
contrary completion evidence refuse observation reuse. The carried observation stays
separate from current inventory; fresh complete history, empty authority and
stable live inventory remain required. This evidence grants no retained-reader
or SSO activation authority and cannot be recursively carried from a new receipt.

The final cold installed-schema proof also seals its complete WorkOS receipt
beside the existing digest. Once lifecycle maintenance removes restoration
revision `consent-protocol-00309-nir`, that original live observation can preserve
its closure through the cold audit horizon. The operational reference or fully
authenticated healthy activation/ordinary archive identifies the exact cold
proof; its original upload, schema snapshot UID and receipt digest are checked.
Fresh receipts preserve that original pointer separately from their live rows.
They cannot turn a carried row into a new direct observation, cover a later
same-name event, or qualify another retired issuer.

The exact reviewed production restoration may appear in serving state or retained
history without belonging to main ancestry. Its canonical source proof classifies
it as pre-phone only after checking that the new phone authority writers are
absent. WorkOS still requires directly disabled current and historical issuers.
A healthy restoration serving reference additionally requires its immutable
operation and release receipts; failed or rolled-back attempts cannot qualify.
This classification supplies no phone rollback anchor. The independent reader
still needs the full 425+431 source, image and runtime qualification above.


The consumer comparison also permits one ordered, whole-file reporting change:
`0c32dc1cba` to `d5f5175957` for `api/routes/account.py` and
`account_deletion_lifecycle_service.py`. Only scheduler reporting and the retained
integer-returning drain facade differ; phone and deletion authority remain
unchanged. Both files remain in the complete consumer hash inventory. A changed
old or new body, reversed pair, or unrelated drift is refused. The new client
accepts the older cleanup response and still purges durable device copies only
after confirmed erasure. This is not qualification to replay the fallback's old
migration adapter or roll back that client purge. Primary migration execution
must retain the tombstone filters for migrations 135 and 428. Image, runtime,
schema, fence and WorkOS checks remain independent.

The forward cleanup upgrade from the whole-file bodies at `84b80bcab6` to
`49dafdc2f1` is also reviewed as one coupled change: committed-erasure wakeup,
the same supervised guarded drain, completion-notice support, the dormant 437
legacy-settlement contract and its LangGraph lock update. All six files must
match that ordered pair together, and migration 437 must match its reviewed
source. A partial upgrade, edited body, reversed pair or unrelated consumer
change refuses qualification. The existing 28-file consumer inventory and
independent migration manifest remain authoritative. This supplies source
compatibility only; it cannot change the original operational application's
identity, replay an old migration adapter, enable phone recovery or settle
production legacy generations.

## Phone recovery action admission (431)

Migration `431_phone_recovery_actions.sql` adds bounded, non-authorizing recovery
continuations and own-device action receipts. Producers use the existing
`AUTH_PHONE_RECOVERY_ENABLED` flag. Turning it off retains status/readback and
completed cleanup; it does not erase pending work. Shared codes never grant
cross-owner transfer or device authority; the only cross-owner deletion is the
separately gated phone-linked deletion (436) below. Account erasure cascades the
new metadata. Unknown device dispatches retain their consumed proof event and
cannot be automatically submitted again.

## Phone-linked account deletion (436)

Migration `436_phone_linked_account_deletions.sql` adds hash-only admission
receipts for deleting the account that holds a verified number after the
requester proves that number. `HUSHH_PHONE_LINKED_DELETION_ENABLED` is unset by
default: on outside production, off in any production runtime until enabled
explicitly; `AUTH_PHONE_RECOVERY_ENABLED` still gates producers. Real numbers
need a fresh transfer-grade SMS proof whose authentication event is single-use.
The configured fixture code counts only for configured UAT fixture numbers in
UAT or the isolated fixture runtime, never in a production runtime and never
through the Dev reviewer transport; five wrong codes cancel the operation.
Reviewer fixtures are refused with `PHONE_LINKED_ACCOUNT_PROTECTED`.

Preparation is opaque: it never reveals whether a number has an account.
Confirmation rechecks the holder's binding, records admission before dispatch,
and runs the existing full-account erasure, whose admission transaction rechecks
the binding again under the holder's exclusive lifecycle locks. A refusal returned
by the erasure (release fence, private-agent cleanup, phone transfer, stale
binding) commits nothing and is final for that operation; a raised outcome is
settled only from the committed full-account tombstone and is never dispatched
again. An admitted deletion links the number to the requester in the same request,
under the proof that authorized it, before cleanup wakes. If that link fails, the
receipt stays admitted and the person sends one more code. A number still held by a
deleted account's retained Firebase sign-in is claimed through `/phone/claim` with
fresh real SMS proof; no Firebase identity changes. An explicit OTP claim no longer treats a holder with a committed
full-account deletion as an owner; background hydration and provisional
phone-orphan intents never release a binding. Erasure of either account detaches
consumed receipts instead of cascading them: the erased owner's raw id is cleared
once its tombstone exists and an erased holder's phone digest is blanked, so a spent
proof stays single-use and the requester can still read the outcome. An erased
requester's receipts are deleted once they can no longer be replayed (configured
test-code proofs, or SMS dispatched more than ten minutes earlier); unconsumed
operations still cascade. Retained receipts prune in bounded batches ninety days after
expiry, or ten minutes after dispatch once their requester is erased. Every prune skips
rows another transaction holds, and prepare() prunes in its own short transaction, so
pruning never waits on an erasure. Rollback refuses to drop retained receipts.

Production rollback qualification now requires both migrations 425 and 431 in
its immutable source. A 425-only image exposes the former unguarded device DELETE
contract and is not an eligible fallback. The packaged reader probe also calls
the actual legacy DELETE entry with no proof and requires rejection before the
canonical writer. Primary and independent cold readers must be separately
qualified against real runtime identity, image, schema and admission state.

Capacity admission counts retained backend and Drive-worker revisions, both
candidate roles, readiness jobs and the admin reserve. A rejected budget is not
permission to delete the protected rollback, shrink pools or increase the limit.
A staged capacity transition requires its own qualified anchor, full request
drain and worker compatibility evidence before primary admission. Local tests,
green CI and UAT acceptance do not alone prove this production transition.

### Capacity-bounded first production transition

A cold runtime checkpoint is not a healthy release. The `cold` phase binds a
qualified independent UAT source to a pinned production image, a pre-published
schema intent, closed producer history, backup/release fences, installed empty
phone metadata and the original healthy Git object. Unknown submissions or
partial migration cannot be retried as a new empty first rollout. The bounded
health-tag lease is retired and the actual cold revision is revalidated before
publishing the operational proof.

The independent Production `protected-configuration-health` monitor is a
non-database observer only after `deploy/observability/auth_health_inventory.py`
qualifies its exact retained UID, namespace, creation, generation and whole task
specification. Its pinned image was joined to successful Cloud Build
`0f80cc7e-2265-4639-9a1a-199359b20600`; every image input in its generation-bound
source archive equals the reviewed repository body. The fixed entrypoint checks
protected lists and readiness and writes its own lease and health log. It does
not invoke the application or a phone/SQL writer.

Capacity collection retains this job in the complete inventory, verifies all
active execution specifications and reports its zero database contribution.
Phone qualification separately closes its exact immutable audit birth and every
effective completed execution, including failed executions. Before/after phone
producer equality excludes only this independently requalified observer, so its
addition does not invalidate an earlier closed producer snapshot. Changed images,
arguments, environment, sidecars, volumes, identities, missing history, execution
overrides, job replacement and deletion refuse qualification. All other jobs
retain the existing producer/history and capacity rules; this grants no new
deployment source, schema mutation, recovery activation or traffic authority.
A Production release of an application that predates this helper restores it
from current tooling beside the capacity and phone tools after checking out that
application, so the same owner qualifies the observer instead of failing to load.
Generations 2 and 3 replaced only the image, each rebuilt by the same recipe from Main:
Cloud Build `0ba45608-a030-4202-90b0-71062604cb15` from `1af94024` with unchanged job bodies,
then `e0b7d6c3-bf93-40e3-8615-dd1745489bdb` from `bb9f6e8a`, whose job bodies add only bounded,
redacted failure diagnostics. History must contain each exact reviewed replacement once, in
order, and each execution keeps the task of the generation it was created under; any further
change still refuses until reviewed.

Its explicit backend scope selects qualification work without moving primary
traffic. The subsequent standard release still applies the ordinary
account-lifecycle atomicity gate across the actual serving backend and frontend
sources; a lifecycle change requires both services.

The production capacity owner counts every retained backend and worker revision,
readiness jobs and reserve. Keep its existing300-slot limit and pools. Under the
shared deployment lock, capacity maintenance may publish a separately typed
operational backend reference from the exact immutable proof; its historical
healthy commit/message remain unchanged. Preparation is read-only, the intent is
uploaded before CAS, and uncertain Git/cloud mutations require readback. Later
passes reuse the same reference rather than republishing or renewing it.
Operational publication revalidates the installed database through the existing
read-only owner. Its maintenance job prepares the frozen protocol Python runtime
and the production lane's pinned Cloud SQL Auth Proxy before starting the
five-minute cleanup budget, and uses that interpreter for publication and cleanup.
System Python alone does not supply the declared database driver, and the Cloud
SDK does not install this proxy. This setup changes no credential, lock, proof
or drain authority.

The `worker` phase prepares and immutably publishes the existing private worker
intent, then stages exactly one zero-traffic revision. It preserves IAM, service
controls, Scheduler state, current traffic and the candidate configuration version.
UID/spec, scanner/EICAR and readiness checks remain mandatory. Staging admits no
backend traffic or healthy application release. Maintenance can retain this
qualified worker as the explicit fallback while the ordinary300-second worker
drain retires the obsolete fallback. A staged receipt expires after six hours;
activation preparation cannot renew that original clock.

The `standard` phase consumes the exact staged image/config/revision without a
second worker or image build, then runs the ordinary backend gates. If legacy
readers remain, deletion activation reports `pending_activation`, retains the
release fences and skips the healthy tag. The canonical3660-second backend drain
runs outside a hosted wait through the same maintenance owner. Only an exact
pending receipt grants the distinct pending-retirement context; it is never
relabelled as healthy.

The `activate` phase names the original deployment run and original application
SHA. It revalidates runtime UIDs, schema, phone rollback, document mode and normal
health/provenance gates, then resumes the existing activation owner with the
original runtime run ID. It executes no build, DDL, backend promotion or worker
release. Healthy publication requires actual fence removal, zero incompatible
readers and fresh Scheduler-delivery proof; its Git result is read back.

That continuation still has the original recovery-disabled process environment.
Complete the transition with a `standard` rollout of the same application SHA,
using the now-qualified current backend as rollback. The organization switch and
fresh retained-reader inventory must permit recovery; verify the new revision's
direct flag and actual journey. Until that standard release replaces the
continuation, admission preserves its exact backend source and refuses an
intervening frontend-only release that would discard its activation basis.

### Recurring worker staging

After a healthy release, the same worker phase accepts a typed current-healthy
basis instead of an operational annotation. It joins the exact current Git tag,
canonical healthy attempt/archive, actual backend and worker UIDs, protected
mode and candidate's exact UAT/Dev image acceptance. The registry copy uses that
accepted immutable digest. The original prepared intent embeds this basis;
readers and native staging/activation revalidate it before mutation. Source-only
qualification grants no runtime or cleanup authority.

Maintenance may use this staged worker with the explicit current healthy release
run, without inventing an operational reference. It preserves the healthy phone
rollback while retiring only the obsolete worker through the existing drain.
Then the standard backend rollout fits the unchanged budget. Once the new healthy
release independently selects the previous backend as rollback, ordinary backend
retention can drain the older cold reader. Changed tags, attempts, UIDs, image,
mode, configuration or Scheduler state fail closed. Qualified cleanup-only
workflow failures retain the existing canonical health classifier; application
failures and failed activation continuations remain ineligible.

A retained document receipt may record effective delivery disabled separately
from `stored_enabled`. Cold qualification, staging, standard reuse and same-source activation
preserve that effective mode while checking both stored flags exactly. The stage
or pending release is independently requalified; cold qualification revalidates
the current healthy basis or its exact operational origin. Ordinary forward reader and
rollback checks still run. This does not activate retained document intake.

A frontend-only healthy release carries the unchanged backend's exact original
run, source and revision identities as an untrusted selector. Maintenance and
worker admission independently qualify that run's immutable ordinary backend
receipt, activated identity and phone rollback. The current frontend receipt and
healthy tag remain authoritative. Pending origins, chained frontend origins and
missing or changed identity proofs refuse cleanup; no historical scan substitutes
an older apparently healthy release.

## Legacy generation settlement (437, 438)

Erasures that committed before provider cleanup receipts existed carry migration
418's `legacy_unconfirmed` marker, and migration 419 kept their generation zero
unconfirmed, so a returning owner met a permanent **Action required**. Migration
`437_account_legacy_generation_settlement.sql` adds one reviewed exception and
settles nothing by itself. `settle_legacy_account_generation(identity_hash)`
confirms a retired generation zero only when its owner is its identity; its
tombstone carries exactly the legacy marker with no provider cleanup id,
inventory, claim or retry; the legacy identity cleanup kept the identity
(`firebase_shared_identity_retained`, or the maintainer
`uat_backend_only_erasure`); its Firebase writes are settled; and no row remains
for the owner in any of the five provider custody tables. The history guard
admits exactly that transition from that function, and the row is immutable again
afterwards; every other write meets the unchanged 419 rules. A settled legacy
generation means the erasure is **accepted for re-enrollment**. Provider-side
revocation was never verified for these erasures.

The UAT overlay `438_uat_legacy_generation_settlement.sql` settles qualifying rows
on each replayed release (25 owners on 2026-10-28: 10 shared-identity erasures
from 23-25 October and 15 maintainer backend-only erasures). Shared Dev, which has
no overlay lane, is settled by a reviewed operator run of the same statement.
Production receives only the dormant capability; before admission is enabled
there, record read-only production aggregates of these shapes and decide the
legacy rule and any Google-grant notice.

Deleted or absent identities (`deleted`, `firebase_user_not_found`) stay
unconfirmed because their UIDs cannot sign in again. Remaining custody, an owner
that is not the identity, unsettled identity writes, a non-terminal cleanup and
any other outcome also stay **Action required**. A settled owner follows the
unchanged path: the cutoff, fresh Google, Apple or Microsoft verification, the
start-fresh review and enrollment. Phone-only sign-ins still cannot complete that
review. An email code requested before settlement is refused once; a new code
works. Operators identify legacy settlements as rows whose `cleanup_operation`
equals `account_legacy_cleanup_reference(identity_hash, generation)`. Both
rollbacks refuse (forward recovery). A replay of 419 restores its stricter guard
until 437 runs again and leaves settled rows unchanged.

## Cloud cleanup compatibility and exit

Before a new GCP removal reservation, inspection qualifies the recorded owner,
creation acknowledgement and fresh native runtime identity. A missing provenance
record or changed runtime refuses before suspending the owner. Execution repeats
that qualification before the pod fence and retains the independent Memory
receipt, durable readback and fresh runtime check afterward. This ordering does
not repair an existing fenced operation or authorize legacy recovery.

Pending cleanup offers the existing sign-out action without cancelling or
replaying the approved operation. Provider retention remains pending; progress
counts verified cleanup checks rather than claiming every check is a resource.
A background Profile pane can mount after normal admission without waiting for
an animation frame that a hidden tab may never receive. Visibility does not
bypass authentication, vault admission or owner fencing. Native/provider
acceptance and each environment release remain separate from source tests.
