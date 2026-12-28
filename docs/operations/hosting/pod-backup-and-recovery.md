# Pod backup and recovery: what exists, what runs, and what a person would lose

[Operations](../../README.md)

## Recovering a retained managed placement

The existing adoption route can recover an incorrectly `needs_reinit` Dev managed
placement only after read-only native checks confirm its recorded project number,
service incarnation, installed image, runtime identity and encryption/signing public
keys. Recovery changes only registry status and its timestamp. It creates no host,
rotates no key and issues no consent grant. A changed placement, pending lifecycle
operation, retired account or deletion tombstone refuses recovery. Keep the actual
failed-state snapshot for the database comparison; a projected live status is used
only in memory to validate the retained placement. Fleet-project absence never
authorizes reinitializing a managed placement in another project.

The older implementation observations below are historical; this recovery contract
does not establish current installed-image durability or full account erasure.

**Dated 2026-08-07; materially updated 2026-08-08.** The operational half of
[the north star](../../product/principles/private-agent-requirements.md): if a person's private agent
is defined by memory that accumulates, then losing that memory is the product's worst
failure, and this is the record of how close we are to being able to prevent it.

**What was true on 2026-08-07, and is worth keeping because it explains the shape of
everything below:** the durability stack was designed, tested, and **never constructed**.
`resolve_pod_storage()` was referenced from its own definition and from tests — nowhere
else in `consent-protocol/`. `PodCommitLog` was constructed in exactly three places: that
unreachable resolver, the multi-pod simulation script, and the test suite. No deployed pod
on any target had ever written a durable record.

**What is true on 2026-08-08.** The stack is constructed and reached, for **agent memory
only**:

| | Written from a pod? | Survives a cold boot? |
|---|---|---|
| Agent memory (`PodMemoryService`) | yes — appended to the sealed commit log | yes — replayed on first use after boot |
| PKM (`PodPkmStore`) | **no** — zero production writers (read-only replay shim via `pod_pkm_resolver.py` for V1 owners) | n/a; nothing is written to survive |
| Session history | **no** — `InMemorySessionService` on `pod_turn.py` (encrypted `one_adk_sessions` / `pod.adk.session.v1` lives on the typed One ADK chat lane) | no on legacy `/api/one/pod/turn` |
| Per-pod identity key | **no** — ephemeral (task #114) | no |

So this is now a **runbook for the memory path and still a design review for the rest**.
Read §1 and §4 for exactly what moved. The distinction matters operationally: `api/routes/one/pod_turn.py`
accepts client-supplied `pkmContext` and invokes `pod_pkm_resolver.local_grounding` for V1 owners (gated off once an owner switches to Personal Wiki primary mode on `dev`), while `PodPkmStore` still has zero production writers so no structured PKM record is persisted from `pod_turn.py`.

## Erasure verification corrections (2026-09-05)

Artifact Registry deletion is asynchronous. The substrate executor checks the returned
operation identity, observes completion without a provider error, and requires repository
absence before recording a successful removal. Pending operations remain incomplete and
preserve recovery authority for retry. A repository already absent on retry is accepted.
See the [provider deletion contract](https://docs.cloud.google.com/artifact-registry/docs/reference/rest/v1/projects.locations.repositories/delete).

KMS versions scheduled for destruction remain incomplete until their state is
`DESTROYED`. These checks do not establish complete account erasure: Memory Bank
erasure, retained object versions, soft deletion, and restore prevention still need
their own lifecycle evidence. The account deletion guard continues to refuse a clean
deletion claim while external resources have not been proven erased.

## Visual Map

```mermaid
flowchart TB
  subgraph BUILT["Built and tested"]
    L["PodCommitLog<br/>AES-256-GCM sealed<br/>SHA-256 chained"]
    O["ObjectStore Protocol<br/>Local · GCS · Azure Blob"]
    S["CommitLogPodStorage &amp; OwnerRecoveryProjection<br/>compacted shutdown checkpoints &amp; replay"]
    I["PodPkmStore<br/>SQLite index (zero pod writers)"]
    L --- O
    S --- L
    I -.->|"read-only V1 local grounding"| L
  end
  subgraph RUN["Active inside Private Pods"]
    M["PodMemoryService &amp; PodAdkSessionRepository<br/>durable across cold boots"]
    W["Personal Wiki (&lt;prefix&gt;/wiki/v1/)<br/>encrypted object persistence (dev)"]
  end
  S -->|"resolve_pod_storage() wired"| M
```

## The five things that are true today

### 1. The whole stack is unreachable, not merely off — ✅ HALF CLOSED (2026-08-08)

The usual shape of an unfinished feature is a flag defaulting to off. This was one step
further back: `POD_STORAGE_BACKEND` selected `commit_log` correctly and failed loud on a
missing bucket or key — and **nothing called the function that read it**. Turning the flag
on changed nothing, because the code that would honour it never ran.

**What changed.** `resolve_pod_storage()` now has a production caller:
`pod_memory_service._resolve_log()`, reached from `resolve_pod_memory_service()` when the
process is a pod. So `CommitLogPodStorage` is instantiated for real, and agent memory is
appended to the sealed log as it is made and replayed on first use after a boot.

**What has not changed.** Structured PKM writes on `pod_turn.py`. `api/routes/one/pod_turn.py` accepts client-supplied `pkmContext` and optional `pod_pkm_resolver.local_grounding` for V1 owners (gated off per-owner once Personal Wiki primary mode is active on `dev`), while `PodPkmStore` still has zero production writers. Read every claim below about `PodPkmStore` with that split in mind:
**agent memory (and on `dev`, `<prefix>/wiki/v1/` Personal Wiki objects) is durable, while `PodPkmStore` is not written from a pod.**

### 2. `backup()` records a pointer; nothing writes what it points at

`CommitLogPodStorage.backup` appends one `storage_pointer` record naming a blob — its ref,
wrapping key id, algorithm, size, and timestamp. `EncryptedBlobRef` is constructed at
exactly one site in the codebase: inside `restore()`, reading a record back. **No code
anywhere produces the ciphertext the pointer names.**

So even fully wired, `backup()` would be a manifest of blobs that do not exist. The seam is
right — no plaintext crosses it, which is the property that makes it legible — but the
half that moves bytes has not been written.

### 3. The inert default is success-shaped

`NullPodStorage.backup` performs no I/O and returns a dictionary carrying a status string,
a backend id, and the HusshID. A caller that does not inspect the status field cannot
distinguish it from a completed backup. This is the same failure mode as a `200` on an
empty page, and it is worth fixing before anything calls `backup()` in earnest: the moment
a caller exists, "did the backup work?" must not be answerable only by string comparison.

### 4. Neither renderer emits any of the four variables the stack needs — ✅ CLOSED for hushh-managed GCP (2026-08-08)

`POD_STORAGE_BACKEND`, `POD_STORAGE_GCS_BUCKET`, `HUSSH_POD_LOG_KEY`,
`HUSSH_POD_MEMORY_KEY` and `HUSSH_POD_PRIVATE_KEY` appeared in **no** deploy renderer, on
either target, and in no file under `deploy/` or `scripts/deploy/`. On every pod deployed
before this: the log key was absent, so the commit log could not be constructed; memory
was off; storage resolved to Null; the pod identity key was ephemeral.

**What changed.** `gcp_backend._durable_state_env` emits `POD_STORAGE_BACKEND`,
`POD_STORAGE_GCS_BUCKET`, `POD_STORAGE_GCS_PREFIX` (one prefix per owner — this is what
keeps one pod's log out of another's replay), `HUSSH_POD_LOG_KEY`, `HUSSH_POD_MEMORY_KEY`
and `POD_AGENT_MEMORY_ENABLED`. All six or none: `resolve_pod_storage` fails loud on a
partial config, so half a setting would turn a missing value into a pod that refuses to
boot. `scripts/deploy/backend-deploy.sh` supplies the two inputs in the dev block —
`${PROJECT_ID}-pod-state` and the `HUSSH_POD_KEY_MASTER` secret.

`POD_AGENT_MEMORY_ENABLED` is in that list for a reason worth remembering: it defaults OFF
and was set by nothing anywhere, so shipping the memory key alone would have handed every
pod a sealing key it never used — durability that reads as configured and behaves as
amnesia. The flag and the key are now emitted together or not at all.

**Verified live, not inferred.** A pod provisioned through `GcpBackend` had all six read
back *from Cloud Run* and reached `live`. (A first attempt failed its startup probe on
`APP_SIGNING_KEY must be set` — the harness had not mirrored the hub's
`HUSSH_POD_SIGNING_KEY_SECRET`. Recorded because it looks exactly like the new env block
breaking boot, and is not. It also shows the startup probe is genuinely HTTP: a TCP probe
would have been satisfied by gunicorn's bind before the worker died.)

**At the original review:** pod identity and BYOC key custody were open. The
following dated section records the BYOC correction; current recovery still needs
verification against the serving image.

### 5. The user-owned GCP bootstrap designs the substrate — and now connects it (fixed 2026-08-11)

`UserGcpBackend.render_bootstrap_plan` provisions the person's own KMS key, a
CMEK-encrypted GCS bucket, a least-privilege pod service account, the Cloud Run service, a
Pub/Sub topic, a subscription, a Cloud Scheduler job that re-arms the Gmail watch before
its 7-day expiry, and (added 2026-08-11) a Secret Manager entry holding the pod's own
signing key — and grants the pod exactly the IAM to match.

**Until 2026-08-11 it never set `POD_STORAGE_GCS_BUCKET` to that bucket.** Worse than
disconnected: `render_deploy_config` reused the managed renderer wholesale, so a BYOC pod
was rendered pointing at **hushh's** bucket, carrying **hushh-derived plaintext** log and
memory keys, and with **no runtime identity** — meaning the project's default compute
account. `byoc_key_env`, the function written to prevent exactly the first two, had no
caller.

All of it is now joined and asserted against the rendered artifact rather than the helper.
Verified live in `hushh-byoc-test`: a pod ran as `one-pod-…@<user-project>`, wrote to
`one-pod-…-blobs`, carried `HUSSH_POD_KMS_KEY` and no plaintext key of any kind, and
passed an HTTP `/health` startup probe.

**Custody changed with it, and the change was forced by execution.** This runbook and the
custody module both said the log key was wrapped "at bootstrap" by hushh's impersonated
token. Against a real project that returns `403 useToEncrypt denied`: the bootstrap account
holds `cloudkms.admin` and deliberately neither encrypter nor decrypter, so it cannot use
the key it creates. The pod now mints and wraps its own key on **first boot**, guarded by
`ifGenerationMatch=0` so two cold starts cannot write two keys and orphan each other's
records. hussh's inability to read a person's history is now a property of the IAM policy
the bootstrap writes, not a sentence in a document.

## Answering the question directly: is GCS required?

**A durable object store is required.** The commit log is the system of record;
SQLite is a rebuildable projection. On the supported GCP deployment paths,
`GcsObjectStore` supplies durable storage with generation-based conditional writes.
The local filesystem adapter supports local development and tests; it does not
establish another supported cloud deployment.

BYOC bootstrap provisions the owner-project bucket and its KMS policy. Recovery
requires both the encrypted objects and access to their original key material.

## What recovery would and would not restore

Assume, for the sake of the design review, that the stack is wired. Then:

**Restored by a replay:** every record the pod ever appended, in order, chain-verified —
and from those, the SQLite index, rebuilt by `PodPkmStore.rebuild`.

**Not restored, because nothing writes them:** the blobs named by `storage_pointer`
records. Anything held only in process memory. The pod's identity key, which is generated
at startup and is ephemeral by configuration.

**Not restored, by design:** a pod that was reaped. The reap path tears down the **host and
only the host** — the registry row, the HusshID, the phone hash, the pod public key and the
A2A address all survive, deliberately, so the owner pays one cold start instead of weeks of
idle warm floor. But with no commit log, "re-provisioned" returns an *address*, not an
agent that remembers. The idle cutoff defaults to **168 hours**.

Two things about the reap worth stating plainly:

- It is not attached anywhere. `server.py` has no attach point for the reconcile worker, by
  a deliberate decision, and the sweep needs two independent flags.
- **The schema has no truthful source of pod idleness.** `personal_agent_registry` has no
  last-activity column, and `updated_at` has no `ON UPDATE` trigger and is never written —
  so it is effectively the row's creation time. Wiring an adapter that reads it would reap
  by row AGE, not inactivity. That gap must close before the sweep runs anywhere a wrong
  answer costs someone their warm pod.

**Account deletion does deprovision the agent.** `DELETE` on the account calls
`PersonalAgentProvisioningService.deprovision`, which revokes the standing read, tombstones
the HusshID and deletes the row — account teardown, a different act from a reap. That path
is wired; it was wired before this review and is not a gap.

## Four defects a real backup story has to close

### Replay cost grows without bound

`replay()` walks the chain backwards from the head pointer, one object fetch per record,
**strictly serial** — the next key is inside the record just decrypted, so nothing can be
prefetched or parallelised. On GCS each fetch is two HTTPS round trips (metadata for the
generation, then media), giving roughly `2(n+1)` round trips for `n` records.

There is no snapshot and no compaction anywhere in the module. A pod with a long history
pays that cost on every cold start, which collides directly with an economy tier that
scales to zero. **A snapshot record — a sealed materialised state at sequence `N`, with
replay starting there — is the single highest-value addition to the log.**

### A truncation to a valid prefix passes verification

Chain verification is genuinely strong against *alteration*: each record binds its
predecessor's hash, AES-GCM authenticates each record, and a missing record raises. The
sequence check asserts the replayed sequences are contiguous from 1.

A rollback satisfies all of that. `head.json` is **not sealed** — it is plain JSON holding
a sequence, a key and a hash. An actor who can write to the bucket and who kept an earlier
copy of `head.json` can restore it; the chain from that older head verifies perfectly and
the sequences are contiguous from 1. Nothing persists a high-water sequence to compare
against, so history is silently truncated.

The fix is small and should land with the snapshot work: **persist the highest sequence
ever observed outside the log's own head** and refuse a head that moves backwards.

### Erasure has no mechanism

Records are append-only and each is sealed with the log key. A deletion is a *forward*
record expressing an intent; the content it deletes remains in the earlier sealed records
forever. There is no compaction, no rewrite, and no per-record key.

So the only true erasure lever is destroying the log key, which erases **everything** — and
nothing manages that key's lifecycle today. For a consent-first product that owes people
removal on request, per-record or per-epoch key derivation is not an optimisation; it is
the mechanism by which "delete my information" becomes a true statement.

**Historical incident, 2026-09-02 — erasure after a UI pod deletion.** The dev
incident recorded a removed registry row followed by account deletion while owner-cloud
resources survived. A later rowless helper attempted to recover coordinates from setup
jobs and deletion tombstones, but it was disconnected from the active account route.
That helper and its obsolete tests were retired on 2026-09-08; they are not evidence of
current recovery behavior. The existing owner reservation now retains cleanup authority,
and account deletion refuses unresolved external resources. See the
[private-agent erasure contract](../../product/principles/private-agent-requirements.md).
`tests/test_personal_agent_provisioning_service.py` verifies preservation of registry and
tombstones on refusal; HTTP refusal tests verify that account identity survives.
The owner's cloud project remains owner-controlled and is never deleted by this workflow.

**Update 2026-09-04 — hushh gives its own access back at erasure.** The observation
above named `one-bootstrap@` with ten admin roles as residue, and the fix that followed
addressed the *anchor* rather than that account. So teardown kept deleting the person's
infrastructure while leaving hushh's `roles/iam.serviceAccountTokenCreator` binding on
the bootstrap account standing: after an account was erased, hushh could still mint
900-second tokens as an identity holding `storage.admin`, `secretmanager.admin`,
`cloudkms.admin` and `run.admin` inside that person's project, indefinitely, with the
product reporting the account as erased.

Account deletion now revokes that binding as the **last** action of the teardown plan
(`service_account_iam_binding`, priority 120). Last is load-bearing: it is the identity
every other delete runs as, so giving it up earlier strands teardown in a project hushh
has just lost the only way back into. If the revoke itself fails, the grant is still
there and a retry can still mint.

**What is deliberately NOT done: the account is not deleted** (founder decision,
2026-09-04). Deleting `one-bootstrap@` would be a larger irreversible act in a project
hushh does not own, and it is not what ends hushh's access -- the binding is. The person
keeps their own account to delete or reuse; hushh keeps nothing. This is the same command
`deploy/iam/authorize_byoc_project.sh` documents as the revoke, now performed on the
person's behalf instead of left as homework nobody knows they have.

The honest bound is unchanged from that script: a token already minted lives out its
remaining 900 seconds, because Google does not revoke issued access tokens. Erasure ends
future authority and at most fifteen more minutes of the old. Guard:
`consent-protocol/tests/test_byoc_substrate_teardown_is_loud.py` -- five tests covering
the ordering, the omission when either identity is unknown, the read-modify-write that
keeps the person's own bindings, idempotency on a deleted account, and a refused revoke
raising instead of minting a clean-erase summary over surviving access.

### One key, one blast radius

`HUSSH_POD_LOG_KEY` seals every record for the life of the pod. There is no rotation, no
epoch, and no re-seal path. Rotating it makes prior history unreadable; not rotating it
means one key compromise exposes the entire history.

## The order to do this in

Each step is a precondition for the next, so the sequence is not a preference.

1. **Construct the stack.** Give `resolve_pod_storage()` a production caller and render the
   four variables on both targets. Until this, nothing else on this list is observable.
2. **Write the blob half of `backup()`**, or narrow the contract to say the log *is* the
   backup and remove the pointer path. Both are defensible; shipping neither is not.
3. **Point the bootstrap's bucket at `POD_STORAGE_GCS_BUCKET`.** Path A's substrate already
   exists in the plan.
4. **Make the inert default distinguishable** from a real write at the type level, not by a
   status string.
5. **Snapshot and compaction**, with the high-water sequence landing in the same change —
   they touch the same code and the anti-rollback fix is nearly free alongside it.
6. **Key epochs**, which is what makes both rotation and erasure possible.
7. **A real last-activity column** before the reap sweep is enabled anywhere.

## The test that would keep this honest

The parity test's `REQUIRED_SLOTS` is two entries long — the hub URL and the consent public
keys. Adding the persistence variables to it turns every backend red until each one
answers, which is the cheapest way to make the gaps above unskippable rather than merely
written down here.

And the acceptance bar for step 1 is not a passing test. It is: **restart a pod and have it
remember.** Two processes, one write, one read, state proven to survive the gap — the same
probe that proved memory is erased today.

## Sources

- Verified reading of `pod_storage.py`, `pod_commit_log.py`, `pod_pkm_store.py`, `user_gcp_backend.py`, `personal_agent_reconcile_worker.py`, `runtime_settings.py` and `api/routes/account.py`, plus an exhaustive caller search for the storage resolver and commit log across `consent-protocol/`, 2026-08-07.
- Companion records: [the north star](../../product/principles/private-agent-requirements.md) and [the plan of record](../../architecture/private-agent-one-plan-of-record.md).

## Upgrading a running pod to the hub's current image

A heal converges a pod to the digest it already runs, on purpose: a heal must never
silently change what a person is running. The consequence, found on 2026-09-02, was
that nothing else moved a pod either. The founder's first user-owned pod stayed on an
image five commits behind the hub that built it and served that older code's 502 on
the calendar door while every hub-side test was green.

Normal upgrades install the immutable release approved by the owner for the
current pod incarnation. Publishing an image offers it; publication alone does
not install it. Legacy maintenance follows the separately authorized
[first-light runbook](./dev-pod-first-light-runbook.md#one-time-legacy-bootstrap-exception).

- **GCP backend** (`UserGcpBackend.upgrade`, `GcpBackend.upgrade`): copies the approved
  immutable image into the person's own registry, replaces the Cloud Run service in
  place (PUT, never delete and create, so the URL survives), waits for Ready, and
  raises rather than records when the new revision does not come up. Cloud Run keeps
  serving the previous revision in that case.
- **Service** (`PersonalAgentProvisioningService.upgrade_pod`): reads everything from
  the registry row and uses the retained exact approval. `record_image_upgrade`
  conditionally publishes verified image facts and any explicitly reviewed
  capability or VM configuration metadata through `merged_upgrade_metadata`.
  A terminal VM power receipt may be retired; an unresolved one stays fenced.
  Status, `provisioned_at`, identity keys and unrelated substrate facts are
  preserved. An image-only approval cannot select a VM host or enable Browser.
  Verify encrypted recovery, identity and the installed digest before completion.
- **Sweep**: the reconcile worker processes a bounded batch per pass once
  `PERSONAL_AGENT_UPGRADE_SWEEP_ENABLED=true` (`PERSONAL_AGENT_UPGRADE_BATCH`,
  default 3). Keep `PERSONAL_AGENT_UPGRADE_APPROVAL_REQUIRED=true`: only an
  exact-release approval with compatible predecessor evidence admits installation.
  Deferral and existing operations retain their own state; pods need not match
  the hub's latest offered image. A retry limit does not clear an unresolved lease.
- **Upgrade admission and publication**: `upgrade_pod` claims an exact, unique lease
  with one conditional UPDATE against the observed registry host and authority
  fields. A competing claim skips with `in_progress`. Before calling the backend,
  the service verifies that the same lease and stable host binding remain present.
  Result publication requires that lease, the provisioned state, and the same stable
  binding; a stale worker cannot publish completion or clear a successor's lease.
  Metadata changes are merged, preserving concurrent heartbeat observations and
  unrelated keys. A held lease never expires by age. Unknown provider outcomes
  remain reserved until existing reconciliation establishes a terminal result;
  quiet logs or elapsed time cannot admit another worker. These registry checks do not
  establish the Cloud Run service's unique incarnation or prove safe erasure.
- **Provider incarnation**: live backend admission retains the returned Cloud Run
  `metadata.uid` as `backend_metadata.serviceUid` and carries it through readiness.
  Image upgrades require that recorded UID before copying or replacing an image.
  The client's own pre-PUT read must match it and supply `resourceVersion`; the
  caller's supplied prior version must also match that read. A stale body is
  refused before PUT rather than silently rebased onto newer configuration.
  The response and every readiness observation must also match. See Google's
  [ObjectMeta contract](https://cloud.google.com/run/docs/reference/rest/v1/ObjectMeta).
  Legacy rows without UID refuse upgrades; a name lookup alone never backfills
  their identity. Owner-authorized recovery must establish that binding first.
  Existing create-conflict adoption and IAM operations by name remain separate
  ownership gaps. UID checks do not drain admitted work or establish erasure safety.
- **Operator hand**: `uv run python scripts/ops/pod_upgrade.py --list | --user-id <uid> | --all`
  from a hub environment. `--image <tag>` rolls a pod back to a tag that still exists.

Guard: `consent-protocol/tests/test_pod_image_upgrade_path.py`, the ledger item
`pod-image-has-a-supported-upgrade-path`.

## Orphans: an identity deleted out of band (2026-09-13)

Account deletion through the app erases the database first and the Firebase identity
last (`AccountDeletionLifecycleService` drains the identity after the row is gone), so
the normal order never leaves a pod without an owner. The reverse shape does happen:
an identity deleted in the Firebase console, a test account swept by hand, the
2026-09-12 demo reset. What survives is a registry row, a HusshID, and a billing pod
with a bucket and KMS material in a project that nobody can ever sign in to release.
Until 2026-09-13 nothing in the system looked for this; the invoice would have found
it first.

**The sweep** is the fourth pass of the reconcile worker
(`personal_agent_reconcile_worker._erase_orphans`), gated by the same two switches as
the rest (`PERSONAL_AGENT_ENABLED`, `PERSONAL_AGENT_RECONCILE_ENABLED`), no new flag.
Per pass it reads every registry row's owner (`fetch_owner_rows`, every status, because
a row stuck at `awaiting_agent_record` bills the same) and asks Firebase per owner.
The decision ladder is fail-closed at every step:

| Answer from Firebase | What the sweep does |
|---|---|
| user record found | forget any earlier absence |
| timeout, outage, credential error, any raise | **unknown**: forget any earlier absence, never act |
| `UserNotFoundError`, first time | remember the instant, act later |
| absent, but most owners checked read absent (3 or more and over half) | **refuse the pass**, log `orphan_sweep_refused` at ERROR: that is the identity backend answering for the wrong project, not an orphan wave |
| absent for at least 10 minutes (two passes) | erase, at most 5 per pass |

**The erasure is the account route's own cascade**, `AccountService().delete_account`,
which is what makes the leftover set honest: an orphan leaves behind exactly what a
person's own deletion leaves behind (the retained accountability tables listed in
`ACCOUNT_ERASURE_RETAINED_TABLES`, nothing that bills). The pod, the substrate where the
lane allows teardown, the HusshID tombstone and every user-keyed table go together. A
result without `success: true` is counted as `orphan_erase_failed`; the failing owner
stays on the absence clock.

**A failing owner backs off (2026-10-06).** Each failure holds that owner back for 5
minutes, doubling to 6 hours, and logs one `personal_agent.orphan_erase_blocked
reason=<code> attempt=<n> retry_in_s=<s>` line per step; while held back the owner takes
none of the 5 slots, so one stuck erasure cannot starve the rest. Success, or the
identity coming back, clears it; the reason is a bounded code such as `POD_REFUSED_403`
or else the error type, and `personal_agent.erasure_admission_unavailable` now carries
the same `code=` (never the message). The backoff lives in memory in the sweep holder,
so a new holder starts fresh: that only retries sooner, never erases sooner, because the
10-minute absence confirmation still gates every attempt.

The absence clock is worker-local (the loop runs in every gunicorn worker), so two
workers can each erase the same orphan; erasure is idempotent, so the second one counts
a no-op. Read the outcome from the scan line:
`Reconcile scan: … N orphans erased (M pending confirmation) …` and the per-owner
`personal_agent.orphan_erased hushh_id=… absent_for_s=…` at WARNING.

Guard: `consent-protocol/tests/test_personal_agent_orphan_sweep.py` (14 cases: unknown
is never absent, absence must persist, mass absence refuses, structurally inert without
all three callables, bounded per pass, one failure never stops the batch, cloud error
bodies are redacted).

## Detecting an update, honestly (2026-09-03)

The founder's rule is that an upgrade is *a software update when the person opens the
app*. A software update starts with knowing the installed version, and until 2026-09-03
nothing on the login path could say one: the status carried no version, and the pod
image carried no build identity at all.

**The pod says what it runs, the hub says what it wants, and the difference is the
update.**

- `Dockerfile.pod` bakes `POD_IMAGE_TAG` into `HUSSH_POD_IMAGE_TAG`. The Dev owner
  image bakes its build tag. The UAT and Production sandbox image bakes only
  `src-<source sha>`, and the cluster overrides it with the release name, so one
  digest can serve either environment. `/pod/info` reports it as
  `imageTag` with the Cloud Run `revision`; a pod built outside Cloud Build reports
  nothing rather than a guess.
- The heartbeat now carries that self-report (`imageTag`, `revision`, and the
  `memoryBankEngine` below). It is the one self-report the hub accepts: a health claim
  is unfalsifiable, an image tag is checkable against the row. It lands under
  `backend_metadata.observed`, a key of its own, never on the deployed record
  (`source_image` / `image_digest`), so "what I deployed" and "what the pod says it is"
  can disagree and the disagreement is logged as `personal_agent.image_drift` instead of
  papered over. Bodyless beats from older pods stay valid.
- `GET /api/one/personal-agent/status` compares them on read, zero new I/O:
  `runningImage`, `targetImage`, `updateAvailable`, `updateInProgress` (the upgrade
  lease is fresh), `updateFailed` + `updateError` (three failures on this image). Tri-state
  like `hostReady`: a field is **absent** when its evidence is absent (no lane target,
  nothing recorded), never coerced to `false`. Tag equality, not digest equality: the
  person's copy is a digest in their own registry and the hub's target is a tag.
- The update is narrated as its own lifecycle stage, `updating` (progress 97, below
  `authority_live`), before the outcome (`upgraded` / `upgrade_noop` / `upgrade_failed`)
  is written under `authority_live`; the previous revision keeps serving throughout.
  A feed event `personal_agent_updated` is written only when the revision actually
  moved.
- In the app: the presence chip reads **Updating** while the lease is fresh, its
  tooltip names an available update or the last failure, the "Private agent" rail
  carries an *Updating your private agent* card, and the status poll keeps going (every
  15s) while an update is available or in flight so the chip goes available -> updating
  -> current without a reload (`decideFollow(updateMoving)`).

Guard: `tests/test_pod_update_detection.py`, `__tests__/feed/agent-update-detection.test.ts`.

**Two sweep defects seen on the first deploy of this (2026-09-03), both fixed in the follow-up:**

- **An older hub revision moved a pod backwards.** During a rollout Cloud Run keeps the
  previous hub revision's instances alive for a while, and each instance sweeps against
  its own `HUSSH_ONE_POD_IMAGE`; revisions 00060 and 00061 alternately moved the founder's
  pod forward and back (a ~90s PUT and a restart each time) until the old instances
  drained. The upgrade now records `backend_metadata.imageSetByRevision` (the hub's
  `K_REVISION`), and `set_by_newer_hub` makes an older revision skip any row a newer one
  already wrote. Revision names are zero-padded and monotonic per service, so string
  order is deploy order.
- **The second worker's lease claim raised instead of yielding.** The lease value is
  `<iso>|<target>` and the claim SQL cast the whole string to `timestamptz`; every
  contested claim surfaced as `DatabaseExecutionError`. It now casts
  `split_part(..., '|', 1)`.
- The reconcile worker's failure line carries `detail=`, because `error=ImageCopyError`
  alone said nothing about which grant or repo refused. **Since 2026-09-04 that detail is
  REDACTED, not raw** — the comment above it always forbade logging the message, and the
  message reads `403 Client Error: Forbidden for url: …/namespaces/<their project>/…`, so
  every failed sweep was writing a person's own project id into hub logs. URLs,
  `projects/<id>` and `namespaces/<id>` paths and token-shaped runs are stripped; the
  status code, which is the diagnosis, survives.
- **What that detail said, first time out:** `could not start blob upload for sha256:…: HTTP 403`
  on a pod whose project was authorised before the copy-writer grant existed
  (`artifact_repo_grant_copy_writer`). The copy into the person's own `one-pod` repository is
  refused, the marker caps at three attempts, and the pod stays on its build.
- **CLOSED 2026-09-04 — the heal step exists and no longer needs an operator.** `upgrade_pod`
  re-applies the person's substrate and retries **once**, and only for a refusal that can
  actually be fixed that way. `ImageCopyError` now carries `status` and `side`, and
  `heals_with_substrate` is true only for a **403 against the DESTINATION** — the person's own
  registry, which `artifact_repo_grant_copy_writer` exists to permit. A 403 reading the
  **source** is hushh's own registry: re-granting in their project would change nothing and
  would only hide the real cause behind a retry, so it is deliberately not healed.

  Ensuring the substrate before *every* upgrade would be the obvious fix and the wrong one —
  many API calls into someone else's cloud on a path that almost always needs none of them.
  Healing on the specific refusal costs nothing in the common case. One retry, never a loop:
  if the substrate applied and the push still refuses, the cause is not this one and the
  failure is recorded exactly as before.

  The orchestrator ASKS rather than names — `getattr(exc, "heals_with_substrate", False)` —
  because `personal_agent_provisioning_service` is the common layer that
  `test_deployment_boundary_holds` refuses to let name a provider. Guards:
  `tests/test_pod_image_upgrade_path.py`, four tests covering the classification, the heal,
  the deliberate non-heal, and the single retry.
- **A second retry also stacked once more** because the second worker judged the cooldown on a
  row it had read before the first worker's failure landed; `upgrade_pod` now re-reads the row
  after the lease claim.

## Memory Bank on the person's own Vertex (2026-09-03)

Founder decision: the pod's ADK memory is **Vertex AI Memory Bank in the person's
project**. Until now recall was keyed word-overlap over the sealed commit log; Memory
Bank is the first non-lexical retrieval in the system.

- **The pod creates its own engine.** Verified live in a BYOC project: the bootstrap
  account holds no Vertex role (`aiplatform.reasoningEngines.list` denied) and the hub
  cannot mint as the pod (`iam_bootstrap_can_run_as_pod` is actAs, not tokenCreator).
  The pod's service account already holds `roles/aiplatform.user`, so
  `pod_memory_bank.ensure_memory_bank` finds-or-creates a Memory-Bank-only Agent Engine
  named `one-pod-memory-<hushh_id>` at the pod's own region (Agent Engine is regional;
  `POD_MEMORY_BANK_LOCATION`, rendered by `UserGcpBackend`), off the boot path, and
  records the id once in the pod's own object store (`memory_bank.json`).
- **Over REST, not the ADK class.** `VertexAiMemoryBankService` imports
  `google-cloud-aiplatform`, which pins `google-genai<2` and cannot share a graph with ADK
  2.x (`pyproject.toml` keeps the `gcp` extra out on purpose; the founder's pod created its
  engine and then hit `ImportError`, 2026-09-03). `build_rest_memory_bank_service` makes the
  generation and recall calls directly on the pod's ADC. Generation acknowledgement
  and subsequent operation lookup are tracked durably as described below;
  `memories:retrieve` remains synchronous. Startup/resolution failures populate `memoryBankError`;
  runtime bank failures are logged by exception type and fall back to the sealed log.
- **Composite, log underneath.** `build_pod_memory_service(bank=...)` commits each event to
  the sealed log before attempting the bank; `search_memory` asks the bank first and falls back to
  the log. `load_memory` stays bound and observable (`pod_memory.recall
  backend=memory_bank|commit_log`); `preload_memory` stays off. A bank failure is logged
  and never fails a turn.
- **Visible.** `/pod/info` reports `memoryBackend`, `memoryBankEngine`, `memoryBankError`;
  the heartbeat carries the engine id to the row.
- **Erasure remains incomplete (2026-09-05 correction).** The bootstrap token cannot
  delete the engine. Account deletion now refuses an unverified external-resource
  cascade before destroying the pod. Completing deletion requires a pod-held erasure
  step, durable lifecycle fence, provider verification and strict aggregate receipt.
- Rendered for BYOC pods only (`POD_MEMORY_BACKEND=memory_bank`); managed pods stay on the
  commit log.

Guard: `tests/test_pod_memory_bank.py`.

### Sealed-log write visibility (2026-09-05)

The memory service seals each event, awaits its log append, and only then adds it to
the searchable in-process index. A refused append cannot leave an uncommitted fact
recallable until restart. If a later event fails, earlier committed events remain
available both before and after restart. This is per-event durability, not an atomic
session write or retry deduplication guarantee. A lost acknowledgement after a real
commit still requires replay to establish durable state.

Memory Bank readiness is resolved per text turn. A turn started before the bank is
ready uses the sealed log; a subsequent turn can use the ready bank. Historical
backfill into Memory Bank is not established by this behavior.

### Recovery record and creation reservation (2026-09-05)

The existing `memory_bank.json` binds recovery coordinates to project, region and
owner display name. Missing storage, denied reads, invalid JSON and mismatched bindings
cannot trigger creation. Before a provider create call, the pod atomically reserves
this same object with `status: creating` and reads it back. This proves write authority
and prevents competing boots from issuing another create.

After a timeout or restart with a pending reservation, recovery only lists existing
engines. A complete, unambiguous matching inventory can finish the record with compare
and swap. An empty, denied, incomplete or ambiguous inventory remains unresolved;
absence does not prove an earlier create can never finish. The reservation must not
be deleted merely to retry. This conservative recovery can require operator
reconciliation after a definitively failed creation; automatic failure reconciliation
and operation-level erasure tracking remain incomplete.

**Rollback constraint:** do not downgrade a pod with a pending reservation to an image
that predates this contract. Older readers treat a record without `engineId` as missing
and can create again. Preserve the reservation and sealed log, reconcile the provider
inventory, and only use a reservation-aware recovery image. A recorded engine ID proves
recovery coordinates, not live provider health or completed external erasure.

The REST memory adapter independently checks the session/recall owner before examining
events or requesting provider credentials. This reinforces the existing pod turn gate;
it does not replace consent or turn authorization.

### Durable generation acknowledgement (2026-09-06)

The existing `memory_bank.json` now tracks one generation attempt through
`submitting` and `pending`, alongside its owner/project/region/engine binding. It
contains only operational metadata. Before submission the adapter reserves the slot
with compare and swap and confirms the durable write. A lost provider response,
process cancellation or unconfirmed acknowledgement write leaves the reservation
intact across restart. It must not be cleared merely to retry.

A later turn polls the recorded operation. Only an exact operation identity and a
valid terminal result release its slot; malformed responses, denied lookups and
nonterminal results remain incomplete. A terminal failure clears the completed
attempt but reports failure; it does not submit that turn again. Concurrent writers
and late completion cannot overwrite a newer record generation or lifecycle state.

Generation returns an asynchronous operation under the provider's
[generation contract](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/projects.locations.reasoningEngines.memories/generate).
The generic [operation lookup](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/operations/get)
does not require an engine segment in the name. The adapter associates the operation
with the engine through the acknowledgement to its own configured-engine POST, then
requires that exact identity on polls. It accepts project/region operations or
operations explicitly nested under that same engine; other shapes fail closed.
An authenticated GET of the configured engine establishes its project-number alias.
All requests retain the configured regional host and disable redirects. These are
contract and synthetic-test checks; a live provider receipt is still required.

While generation is busy or unresolved, later turns remain in the sealed log and
explicit recall remains available. This is not a queue: skipped bank submissions
are not automatically backfilled. Retrieval availability does not prove generation
health. Error/status reporting retains exception classes rather than private text.

**Rollback constraint:** use a generation-aware recovery image once the record has
`status: ready` and `generationProtocol: 1`. Older images may ignore these fields or
refuse the record. Never remove an unresolved slot or downgrade to bypass it. This
tracking is a prerequisite for draining writes before erasure; it does not implement
provider deletion, an erasure fence, restore protection or completed account deletion.

Recovery tombstones retain their supplied metadata atomically. If that write fails
or its acknowledgement is uncertain, the registry adapter propagates failure; it
does not retry a reduced record without cloud coordinates. An installation lacking
the existing tombstone-metadata migration must report incomplete cleanup until its
schema is aligned. This preserves recovery information but does not make the
append-only tombstone writer an idempotent erasure coordinator.

### Irreversible log admission fence (2026-09-07)

The existing commit log exposes an internal, owner-bound `fence_for_erasure`
primitive. It publishes an authenticated erasure-attempt marker through the same
`head.json` generation compare-and-swap used by append. An append that wins first
is included in the preserved prior head; one that loses to the fence cannot
publish a successor. Same-attempt reconciliation is idempotent. A different owner
or attempt, corrupted marker or unconfirmed write cannot establish success.

Ordinary replay, cached agent-memory access, PKM access, storage-pointer restore
and migration export/import refuse a fenced log. Its prior head is sealed under
the existing log key, alongside the owner and attempt. No ordinary unfreeze or
replay-through-fence capability exists. The marker has an invalid legacy sequence
and omits legacy record coordinates, so the inspected older append/replay
implementations refuse it instead of treating it as an empty log.

**Rollback constraint:** preserve the marker and use a fence-aware recovery image.
Historical source compatibility is not installed-fleet evidence. Never restore
an old head or import a pre-fence bundle to bypass closure. Detecting a malicious
rollback to an older valid head remains an additional recovery obligation.

**Scope:** this is a storage admission prerequisite, not enabled account erasure.
There is no public erasure endpoint or destructive lifecycle activation in this
change. The trusted lifecycle caller must establish consent, durable attempt and
compute-incarnation authority before invoking it. The separate Memory Bank
reservation now has internal erasure reconciliation described below; the two objects are not
an atomic transaction. An already admitted writer can upload an unreferenced
encrypted object after closure, and an already admitted SQLite mutation can finish
locally. Read admission checks do not drain in-flight requests. Object versions,
provider operations, caches, keys and backups still require complete cleanup and
verified recovery before any account-deletion completion assertion can pass.

Custody diagnostics retain fixed refusal reasons and HTTP status, never provider
bodies, bucket/object coordinates or credential-bearing transport exceptions.
Key responses must contain valid base64 material; malformed responses and uncertain
reads remain failures and cannot trigger a replacement key. Custody requests refuse
redirects. Memory hydration and recall telemetry retain counts and backend choice
without owner identifiers or information content. Turn failures retain the existing
public status and exception class while omitting private error text and exception
chains from rendered diagnostics. The keyless-pod database-wall classification still
inspects its cause chain in memory; it does not log those messages.

## Only the pod can vouch for its model (2026-09-03)

The receipt Pillar 6 needs before voice moves to the pod, "the person's own project can
reach `gemini-live-2.5-flash-native-audio`", cannot be produced by any hub-side identity
(see above). `GET /pod/diagnostics/model?model=...&location=...` runs a free
`countTokens` as the pod itself; the owner reaches it through the same door as
`/pod/info`: `GET /api/one/u/{hushh_id}/diagnostics/model?model=...`. A bidi-only live
model answers with a typed "not supported" that still proves it exists; a 404 is the one
answer that says it does not; a 403 names the missing role.

Guard: `tests/test_pod_model_diagnostic.py`.


### Internal Memory Bank erasure reconciliation (2026-09-07)

`reconcile_memory_bank_erasure` on the existing REST adapter requires the same
owner/attempt's authenticated log fence. It compare-and-swaps the existing
`memory_bank.json` into `erasing`, preserving the captured engine, lifecycle
incarnation, expected provider creation time and unresolved generation slot.
Ordinary initialization, generation and retrieval refuse this state. A late
generation acknowledgement can update only its matching slot without reopening
memory. An unacknowledged creation or generation remains incomplete.

Before deletion, a configured-engine GET must match the expected creation time.
Its independently observed canonical project alias is persisted for operation
validation after restart, when the engine itself may already be absent. The
adapter persists `delete_submitting` before an empty-body DELETE with `force=true`,
then records its exact operation as `delete_pending`. A valid terminal response
and exact-resource404 establish `provider_deleted`; the durable record remains.
Lost deletion acknowledgements never trigger another DELETE, even after restart.
They remain incomplete and require separately verified reconciliation.

This uses the existing [provider deletion contract](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/projects.locations.reasoningEngines/delete).
That API documents no atomic incarnation precondition. The creation-time check is
an observation, so trusted registry/replacement fencing is still required before
public activation. This internal method is not wired to account teardown and does
not establish provider retention, backup erasure, restoration safety or complete
account deletion. Keep pod credentials and both fences until those obligations
are proven. Use an erasure-aware recovery image; never remove the record or
restore a pre-fence snapshot to regain access.

## Memory schema 2: record kinds, tombstones and rollback (2026-09-10)

Source-level; not yet deployed. The sealed commit log now carries these agent-memory
kinds beside `agent_memory` (raw transcript): `agent_memory_fact` (a curated fact),
`agent_memory_supersede` (a correction that retires one record and adds another),
`agent_memory_revoke` (a tombstone for one or more records), `agent_memory_review`
(a checkpoint recording how far the review has read), `agent_memory_provider_consent`
(the owner's decision on provider-derived memory) and `agent_memory_provider_rebuild`
(when the stale provider engine was last deleted and replaced with a fresh empty engine). Hydration
applies them strictly in log order and drops dead records, so a replay, a restore or
a rebuild cannot resurrect a revoked fact; export returns live records only; the
tombstones survive the in-process bound. The pod's own configuration is the same
shape: one `pod_config_v1` record, newest wins.

Recovery consequence: an image that predates the tombstone-aware memory service
would hydrate every record and serve revoked facts again. `consent-protocol/scripts/ops/pod_upgrade.py`
reads `memoryTombstones` from the pod's `/pod/info` and refuses (exit 2) to roll a
pod that holds tombstones onto an image older than `MEMORY_TOMBSTONE_MIN_IMAGE_COMMIT`;
the reconcile sweep only moves forward. Provider memory (Vertex Memory Bank) supports
whole-engine deletion only, so a revoked fact marks the engine stale and suppresses provider recall (`suppressed_stale`) until the
deterministic `/pod/tick` rebuild deletes the old engine and provisions a fresh empty engine (`rebuilt_empty`, without backfilling historical sealed records or wiki pages); the
rebuild is a behaviour of the pod configuration record, not an environment flag, and
per-fact provider erasure is never claimed.
