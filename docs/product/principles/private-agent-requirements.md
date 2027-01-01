# Private Agent One: the architectural north star

[Architecture](../../architecture/README.md)

**Founder directive, 2026-08-06.** This is the single architectural source of truth for
the Private Agent workstream. Every plan, persona, harness, diagram, wiki article and
runbook inherits it **by pointer**: cite this file rather than restating it, so there is
one place to change when the vision sharpens.

Where an existing implementation diverges from what is written here, the implementation is
what moves. Do not optimise around the current implementation.

## Visual Map

```mermaid
flowchart TB
  U0["Unplaced owner<br/>choose a placement"]
  subgraph LEGACY["Legacy Shared continuity (pre-cutover migration source only)"]
    S1["Legacy continuity records"] --> S2["Migrated into Private Sandbox<br/>or BYOC on active lanes"]
  end
  U0 -->|"cutover migration"| S1
  subgraph IS["The end state: Unified Single-Owner Private Agent One"]
    P1["One isolated namespace &amp; runtime per person"] --> P2["Persistent memory<br/>that survives restarts"]
    P1 --> P3["Orchestration + sub-agents<br/>running inside the boundary"]
    P1 --> P4["Background services &amp; Goals<br/>working between turns"]
    P2 --> P5["Intelligence that<br/>compounds over time"]
    R1["Encrypted Local Read Replica<br/>0ms - 150ms (hushh-owner-ui-cache)"] <-->|"Sealed sync"| P2
  end
  subgraph HOW["Required trust properties: verify per deployment"]
    Z1["Encrypted custody boundary"] --- Z2["Consent-first"] --- Z3["Portable runtime contracts"]
  end
  LEGACY -->|"cutover"| IS
  IS --- HOW
  HOW --> D1["Hussh Private Sandbox<br/>(GKE Autopilot, active Dev &amp; UAT)"]
  HOW --> D2["Bring Your Own Cloud<br/>(owner GCP or Azure)"]
  HOW --> D3["Local Puppy<br/>(owner silicon model relay)"]
  D1 -->|"lossless verified cutover<br/>with owner approval"| D2
```

## The end state, stated plainly

The gated [Private Files library](../../operations/hosting/private-files-library.md) records
the current owner-bucket implementation, consent boundaries and live acceptance gaps.

**Every person owns an isolated pod.** Inside it runs their complete agent ecosystem:
Agent One, every sub-agent, the orchestration between them, and the background services
that keep working between conversations. It holds **persistent memory** that survives
restarts, and its intelligence **continuously evolves** as it learns that person's world.

From the person's side it behaves exactly as `main` does today. From the system's side it
is theirs, not ours.

Zero Knowledge and consent-first are not features layered on top. They are the properties
the architecture exists to preserve, and no capability ships that weakens them.

### What the stateless environment was, and was not

The shared stateless compute on `main` let agents execute workloads and reach an LLM. It
was a scaffold, a way to make the product work before pods existed. **It was never the
destination.** Statelessness is precisely what a private agent cannot be: an agent with no
memory cannot compound, cannot learn a person, cannot work between turns.

Any design that reintroduces "the agent forgets between requests" is a regression against
this document, however elegant its other properties.

> **Recorded correction (2026-08-06).** An earlier architectural analysis in this
> workstream recommended moving toward attested *stateless* workers, reasoning from
> Apple's Private Cloud Compute. That recommendation was aimed at the wrong target and is
> **withdrawn**. Its one durable finding survives and is adopted below: **attestation and
> statelessness are separable.** PCC bundles them; we need only the first. Per-person,
> *stateful*, continuously-evolving pods with per-pod cryptographic identity is the
> coherent architecture, and it is the one that closes the identity gap without giving up
> persistence.

## Simulation and production are different architectures (founder directive, 2026-08-06)

**This supersedes the deployment matrix recorded earlier the same day.** That matrix was a
3×2 of deployment target × model credential. It is replaced by **one simulation tier and
two production paths**, and the separation is the resolution rather than a narrowing.

### The simulation / validation tier

**hussh-managed pod + hussh Vertex ADC.** Its purpose is to prove the machinery:

- pod interaction and lifecycle behaviour (keep the pod alive across restarts);
- agent harness execution, grounding, orchestration, and **intelligence chaining**;
- performance metrics, and how the agent **evolves over time**;
- end-to-end connectivity with the front end and any connected surface.

**This tier is not a production deployment path.** It runs in the dev project, on hussh's
own model identity, with the HKDF master present: an environment where hussh genuinely can
reach the pod's keys, which is exactly why it may only ever claim "the lifecycle works" and
never "hussh cannot read that pod."

> **Clarified 2026-08-25.** The sentence that used to follow ("and must never become one")
> was read as banning any hussh-operated pod from production. What it correctly bans is
> *this configuration*: hussh's dev project, hussh's model identity, a master key from which
> every pod's keys derive. The hosted production tier (path C below) is a different
> configuration of the same image (dedicated hosting project, per-pod KMS with no master,
> verified per-pod identity, turn-bounded model credentials) and it is held to conditions
> the simulation tier is not asked to meet.

### The production paths

| Path | Compute | Model credential |
|---|---|---|
| **A. User-owned GCP** | the person's own GCP project | their own Vertex ADC |
| **B. Owner-cloud Azure** | the person's own Azure subscription, subject to admission gates | sealed owner AI selection with verified provider authority |
| **C. Hussh-hosted (provisioning disabled)** | dedicated pod per person in a Hussh-funded per-owner GCP project | pod workload identity; explicit dev shared-inference exception, or owner-selected key |

> **Superseded (founder directive, 2026-08-25).** This section previously read "**the
> production paths: exactly two, both user-owned**" and closed with "**No hussh-hosted
> production tier, no exceptions**" (founder, 2026-08-06). That line is withdrawn, and
> path C above is added. The original reasoning is not discarded; it is what the
> conditions below now carry. What changed is the recognition that "connect your Google
> Cloud account" as the *only* door makes day zero unreachable for someone who arrives
> with a Google account and nothing else, and a private agent nobody can start is not a
> private agent. The separation that mattered was never *whose billing account pays*: it
> is **control plane ≠ custodian**, which is a cryptographic property and is stated as
> testable conditions below.

The legacy hosting choices were Shared, owner-project GCP (BYOC) and the person's own
Azure subscription (owner-cloud Azure, founder decision 2026-10-02). Existing assigned pods
and pending provisioning must be preserved; new accounts without a current placement or
setup intent are `unplaced`. Shared requires a recorded choice newer than the last detach;
pending or unreadable placement never falls back to Shared. A one-time legacy continuity
snapshot records eligible completed Shared accounts without changing assignments or pending
setup. This is enforced by `personal_agent_hosting.py`, `owner_hosting_choice.py` and
parked dev migrations 955/958. UAT/production lack the branch's cloud marker; 955 alone
does not preserve their cohort. Production reader/schema graduation remains separate.
Shared is a managed runtime, not a dedicated private pod; source checks do not prove that
migration or placement behavior is deployed.

**Cutover Update (2026-12-11):** Across Dev and UAT (with cold dark-staged Production warm-pool
readiness), `Hussh Shared` chat and legacy hosted-pod GCP-to-Azure migration UI are retired in
favor of one unified single-owner Private-Pod runtime across **Hussh Private Sandbox**
(Google Cloud `gVisor` warm pool, `$0` idle compute, `<2s` Edge Gateway termination self-heal,
compacted shutdown checkpoints, scheduled background autonomy, and 12-hour `pst1.` browser
sessions) and **Bring Your Own Cloud** (`user_gcp`, `user_azure`), paired with **Local Puppy**
(owner-silicon model relay over Edge Gateway WebSocket; see
[#9744](https://github.com/hushh-labs/hushh-research/issues/9744)).

The October 26 hosted pilot decision uses the same immutable runtime image as BYOC,
with explicit hosting adapters and project-local custody. It supersedes the earlier
multi-owner shard proposal. Two synthetic dev owners are the qualification cohort;
the incremental ceiling is US$500, including a US$100 cleanup/uncertainty reserve.
The common renderer and managed inference binding do not establish transactional
admission, deployed isolation, memory readiness or erasure acceptance. The
[deployment standard](../../architecture/deployment-standard.md#one-private-image-explicit-gcp-hosting-authority)
and existing provisioning plan retain those boundaries.

BYOC uses keyless, short-lived service-account impersonation on GCP, and on Azure the
person's own one-time sign-in plus a federated, secretless Hussh identity that can
only observe and restart. Migration between hosting modes remains a recovery and
owner-approval requirement, not a proven one-click capability. The
[migration contract](../../architecture/pod-migration.md) distinguishes log integrity from complete
encrypted object/key portability and keeps incomplete moves disabled. GCP and owner-cloud
Azure are the deployment providers; Azure becomes selectable only as each admission
gate in `deployment-standard.md` gains live evidence
(`docs/architecture/byoc-azure.md`). One person runs one active agent: a
second cloud holds a synced standby, never a second writer
(`docs/roadmap/personal-agent/standby-sync.md`).

<a id="owner-direct-setup-and-google-connectors--qualified-source-status"></a>
### Owner-direct setup and Google connectors: qualified source status

Direct setup requires the exact owner/pod binding, the machine wall's exact denial
body, health and origin-specific CORS checks before endpoint publication. Public
ingress alone establishes none of these. Connector and AI credential writes then
require the pod's own app-role owner session before reading or opening an envelope;
a hub-relayed consent token cannot authorize them. Source owners are
`pod_external_ingress_admission.py`, `pod_ingress.py` and `pod_owner_door.py`.

Private native Google connection uses public-client PKCE, seals the one-time code
and verifier to the owner pod, and redeems the code there. Web/QR handoff carries
only a connector intent: no owner identifier, pod address, code, token or verifier.
It grants no authority. `google-native-connect.ts`, `google-connector-intent.ts`
and `pod_connectors.py` own this contract; native provider and device acceptance
remain separate evidence.

Connecting Google must leave existing access intact. The private agent verifies
the new account, required permissions and prior permissions before saving the
new login. Cancelling sign-in leaves the old login in place. Only an explicit
Disconnect can revoke a connection. Account erasure has its own consent flow.

The web client requests incremental authorization. A combined grant can cover
several clients, so sign-in never calls Google's revoke endpoint, even on
failure or after a successful save. The Pod limits authority to the verified
permissions for the selected connector. It prefers a saved login for the
matching account. Shared credentials can still serve other accounts and
services and must not be deleted on a sign-in receipt alone.

The Hub issues a short-lived receipt without reading credentials. The Pod
checks its owner, placement and key binding before exchange and again before
saving, then verifies the stored credential before reporting success.
Mixed-version peers refuse incompatible receipts. Deploy compatible Hub and
Pod code before the new client. Old clients reaching an old Hub still follow
the old flow until that API is drained. Live Google and device acceptance
remain separate checks.

Gmail watch topics belong to the configured `GOOGLE_CONNECTOR_OAUTH_PROJECT`;
the owner notification project holds the direct push subscription, push identity
and retained dead-letter resources. Delivery targets the exact pod HTTPS origin
with dedicated OIDC identity and subscription checks. Azure requires an explicit
Google notification project and identity in addition to Azure hosting authority.
There is no polling fallback or model invocation on every notification. Sealed
pending work and pagination checkpoints precede acknowledgement; unfinished work
returns 503. Daily renewal uses the authenticated maintenance tick, not a sleeping
process. `pod_gmail_doorbell.py`, `pod_gmail_push_config.py` and
`user_gcp_bootstrap.py` establish these source contracts. Parked dev migration 956
and `pod_notification_checkpoint.py` bind notification mutations to the existing
owner operation; their integration, deployment and live resource/IAM readbacks
remain acceptance gates. Missing prerequisites report notifications unavailable
while preserving independently verified core pod availability.

The hub's signed owner feeds project declared platform metadata and publication
summaries (`pod_owner_feed_envelope.py`); sealing does not make hub-generated
information unknown to the hub. Private connector credentials, provider reads,
derived observations and model processing belong inside the owner pod, subject
to their own consent. Neither a metadata feed nor an identifier-only Gmail ring
authorizes a private read or model processing.

### The hosted production tier: the conditions, each testable

Path C is legitimate **only** while all of these hold. Each names the code that enforces
it, so a claim here can be checked rather than believed:

1. **The pod mints its own keys; hussh only ever receives the public half.**
   `pod_self_registration.py` generates the keypair inside the pod; the control plane
   **pulls** the public half from the creation-time URL it recorded (`pod_key_collector.py`)
   and never accepts a pushed key. Direction is the security property.
2. **No derivable master.** On the hosting lane the pod's seal key is a pod-minted DEK
   wrapped under a **per-pod KMS key** (`byoc_key_custody.resolve_pod_log_key`, the same
   envelope BYOC uses). `HUSSH_POD_KEY_MASTER` (from which a holder could re-derive every
   pod's keys) is **not set on that lane**; the HKDF-master mode remains the
   dev-validation lane only. The hub holds `cloudkms.admin` on the keyring and provably
   **not** encrypt/decrypt on the keys.
3. **No fallback seal key.** Half a configuration refuses: hosted provisioning with the
   KMS keyring or state bucket unset fails loudly rather than degrading to an ephemeral pod.
4. **hussh holds public metadata only:** identifier, pod public key, lifecycle state. No
   hussh vault, no backup-of-record, no readable copy. Ciphertext left behind by a
   migration has a **declared expiry** rather than living indefinitely.
5. **Identity is verified, not asserted.** The pod signs its hub calls with a key the hub
   pulled from it, so presenting one pod's transport cannot let a caller speak for another
   person's agent, on either tier.
6. **The honesty clause, stated in exactly these words wherever the tier is described:**
   *hussh does **not** read this pod, and here is the migration path to where it
   structurally **cannot**.* The hosted tier never earns the sentence "hussh cannot read
   this pod." The user-owned targets earn that one, and the migration button is how a
   person moves from the first sentence to the second.

Where a condition is only partly held, it is named here rather than in a footnote: with the
current fleet-shared pod service account, per-pod key isolation is enforced by KMS key
bindings but **not** by workload identity (a pod that could read a sibling's storage prefix
could ask KMS to unwrap it). Per-pod service accounts are the recorded fix, gated on the
measured 100-per-project ceiling below.

Provisioning and model access must be verified for the selected GCP placement.
BYOC uses the owner's project identity; managed simulation uses the configured
fleet identity. A model connection alone does not establish pod readiness.

### Dated deployment evidence

The 2026-08-25 record reports a live BYOC pod using a digest-pinned image in the
owner's project. `UserGcpBackend._execute_live` and `GcpBackend` are implemented.
This historical observation does not establish the currently serving image,
current IAM, recovery, or direct-access acceptance; those require live readback.

And the only thing keeping hussh-managed pods out of production right now is an
**accident**: `personal_agent_registry` lives in the parked migration lane, so UAT and
production have no such table. That is a schema side-effect, not a control, and it holds
only until someone renumbers `900` into `migrations/`. The boundary needs a guard that
fails closed.

*(Updated 2026-08-25.)* That guard now exists and is explicit rather than incidental:
`hosted_tier_guard.py` permits a hussh-operated live pod create only when the lane
affirmatively opts in, the lane is named, **and** the hosting project is explicitly aimed:
a hosted fleet is never inherited from ambient credentials. The previous stand-in,
`require_simulation_permitted`, was reused for two unrelated things (managed provisioning
and the reviewer phone-verification bypass); those are now separate controls, so opening
the hosted tier can never widen a verification bypass as a side effect.

**Correction, same day.** An earlier revision of this section claimed "the seam already
exists and is the right one," citing `runtime_providers/factory.py`. That is **one axis
off** and the error is worth keeping visible, because it would send an implementer to the
one file that does not need changing.

`factory.py`'s orthogonality is **provider × credential** (Gemini / Anthropic / OpenAI
against ADC / BYOK) and it is genuine. The seam this matrix needs is **target ×
credential**, and it does not exist. Credential mode is currently *coupled* to deployment
target: `_managed_genai_auth_mode` gates on `HUSHH_DEPLOY_ENV`, and `_vertex_project` falls
back to `google.auth.default()`, which bakes in an ambient-Google-identity assumption.

**The real gap is that neither axis is expressible per person.** Both are process-wide
environment variables. `PodSpec` (the one per-user object that crosses the backend seam)
carries neither, and `resolve_compute_backend()` is called with no argument at all three
production call sites. The registry column records what happened; it never decides
anything. So the first change is not credentials or IAM: it is putting both axes on
`PodSpec` and on a per-user column, after which the rest becomes possible.

**This supersedes standing decision D1** ("pods are BYOK-only for now", bound to
`pod_managed_model_enabled`). Managed-model pods are in scope. D1's reasoning (that BYOK
keeps the pod service account zero-role) does not disappear, and it is now a *constraint
on how* a managed cell is built rather than a reason not to build it.

Every cell must preserve the Private Agent properties: the person's holdings stay isolated
and sealed, consent is still required and revocable, and the choice of cell is visible to
the person rather than an invisible operator setting.

### Constraints that survive the separation

**Even in the simulation tier, do not grant `roles/aiplatform.user` to the pod service
account.** Verified live in `hushh-pda-dev`: that account appears in **zero** project IAM
bindings, and it is **fleet-shared** (a project-level grant hands every pod the same
Vertex access at once). Per-pod service accounts do not rescue it: the measured ceiling is
**100 per project**, ten times tighter than the 1000-service Cloud Run ceiling, with a
10/minute creation limit. The shape that works is a **turn-bounded credential**: the hub
mints a short-lived Vertex access token and passes it through the relay exactly as a BYOK
key travels today. This is now a dev-tier concern, but the isolation property is what the
simulation is supposed to be validating, so spending it would make the simulation prove
the wrong thing.

**Never render a hussh service-account key into a runtime hussh does not operate.** Under
the separation this stops being a live design question, because no production path routes
through hussh's model identity. It stays here as doctrine: the existing parity guard blocks
the literal forms, and a base64 blob under a neutral key name would slip past it.

## Deployment-agnostic is a first-class requirement

The hussh **dev** GCP environment exists **purely to validate this architecture**. It is a
simulator for the complete production environment: orchestration, deployment, scaling,
synchronisation, upgrades, recovery, backups, performance, and end-to-end interaction.

The dev environment is not the product. The deployment observations below are dated
2026-08-25 history; they do not identify the currently installed image or prove present
health. Re-earn those observations for a release candidate:

| Target | Purpose | Status (2026-08-25) |
|---|---|---|
| hussh **dev** GCP | validation and simulation only | live |
| hussh **hosted** project | one instance per person; the zero-config door, under the conditions above | building |
| the person's **own** GCP project | they own the compute | live (first BYOC pod served from the person's own registry) |

The migration between rows two and three is a product feature, not an operations task: the
same image, the same HusshID, the same commit log, re-sealed inside the destination pod.

**By configuration, never by architectural change.** This is the test to apply to any
proposed design: *does moving this pod to someone else's project require editing code, or
setting values?* If it requires editing code, the design is wrong.

Practical consequences that follow, and are therefore requirements rather than nice-to-haves:

- No control-plane detail may be baked into a pod image. Configuration arrives at runtime.
- Pod state is **portable**: encrypted, exportable, restorable into a different project.
- Identity is derived from the workload, not borrowed from the hosting platform. A pod
  must be able to prove which pod it is somewhere hussh does not own the IAM.
- Every backend seam (`ComputeBackend`, storage, key custody) stays substitutable.

## The seven requirements, restated against this vision

Isolation, authority, identity, capability, **persistence**, portability, economics: the
same decomposition, now scored against persistent per-person pods rather than a stateless
fleet.

The following observations were recorded on 2026-08-25; they are historical evidence,
not certification of the current revision or deployed fleet. Source review on 2026-09-07
qualifies their limits below. Use `config/pod-completion-ledger.yaml` and its current
revision-bound judge receipt for completion assertions, not this summary table.

| Requirement | What the vision demands | Recorded evidence and remaining limits |
|---|---|---|
| **Isolation** | one person's information unreachable from another's | Separate services and owner checks establish particular boundaries. Cross-owner negative controls and deployed IAM/KMS authority must be verified; runtime identities need permissions for storage, keys and providers. |
| **Authority** | consented, scoped, revocable, non-repudiable | Scoped consent primitives and pod-proposes/hub-authorizes wiring exist. Complete specialist authority threading and durable receipt coverage remain to be proven. |
| **Identity** | the pod proves which person's agent it is, in any project | Per-person service-account and X25519 identity wiring exist. Current live identity after replacement is a separate assertion. |
| **Capability** | the full agent ecosystem runs inside the pod | In-process agents/tools and transitional scoped hub-read doors exist. Registry or import presence alone does not prove consented specialist execution inside a deployed pod. |
| **Persistence** | memory survives restarts and compounds | Sealed-log hydration and memory-provider integration exist; earlier simulation reported recall across two restarts. Current compute-replacement, restore and provider-memory proof remain separate. |
| **Portability** | same image and contracts across managed, owner-project GCP and owner-cloud Azure | The same image boots on Azure (measured 2026-10-02). A disposable native sandbox retry on 2026-10-06 reached the provider and created the sandbox, then refused egress; sandbox and outer resource-group deletion were confirmed. This does not prove owner-information execution or a private bridge. Supported migration and key custody need evidence per placement. AWS is not implemented. |
| **Economics** | cost per person far below value per person | Scale-to-zero configuration and liveness policy reduce avoidable work. They do not measure billed cost or establish a cost target. |

Persistence is a named requirement because the target is a persistent private agent.
The shared multi-tenant runtime retains its own owner-scoped session contract; this
workstream does not make shared agents hold ambient personal memory.

### Memory, custody and audit boundaries

PKM is the information authority. `PodPkmStore` is its consented working replica;
`PodCommitLog` protects recovery history. Agent-experience memory is separate from PKM.
The owner-project Memory Bank adapter in
`consent-protocol/hushh_mcp/services/pod_memory_bank.py` sends readable conversation events
through `directContentsSource.events` to the provider's memory-generation API. Provider
memory is derived experience, not another PKM authority. Owner-project placement and
sealed logs do not make that provider blind to the content it processes.

Memory schema 2 (source-level, 2026-09-10; not yet deployed). Agent-experience memory is
no longer transcript-only. Beside the raw `agent_memory` records, the pod's sealed log
carries curated facts, supersessions and revocations (`agent_memory_fact`,
`agent_memory_supersede`, `agent_memory_revoke`), review checkpoints, the provider-consent
record and a provider-rebuild marker, applied strictly in log order on hydration so a
replay or rebuild cannot resurrect a revoked fact; export returns live records only, and
`consent-protocol/scripts/ops/pod_upgrade.py` refuses to roll a pod that holds tombstones onto an image
older than the tombstone-aware commit. The private agent learns when a conversation is
closed (`POST /api/one/pod/conversation/{id}/close`) and catches up before the next
answer, on the same model object the conversation used; a maintenance tick holds no Puppy
or BYOK credential, so model-driven consolidation is never event-woken. Recall keeps the
observed `load_memory` tool call as the only credited proof (north star Q1) and adds a
deliberate, bounded deviation from explicit-only recall: a curated-facts digest, never raw
transcript, is rendered into One's instruction, sized by the owner's pod configuration
record. Provider-derived memory requires the owner's `cap.memory.provider.process` consent
recorded in the pod before any generate or retrieve; the response names whether recall came
from the provider or fell back to the sealed log, and a fallback is never credited as
provider recall. Per-fact provider erasure is not claimed: a revoked fact is suppressed
and filtered until the deterministic engine rebuild runs. The ledger entry
`the-agent-learns-between-turns` and the extended lifecycle drill measure all of this;
until a live receipt exists the entry is pending.

Behaviour that used to be proposed as environment flags now lives in one owner-controlled,
sealed `pod_config_v1` record in the pod's own log (defaults are the full experience;
newest record for the owner wins). Deployment topology stays on `PodSpec` and the
registry row.

`consent-protocol/hushh_mcp/services/pod_connector_keypair_service.py` registers public
keys only. This does not establish every deployment's runtime-key custody.
`consent-protocol/hushh_mcp/services/byoc_key_custody.py` wraps the recovery key in the
owner's KMS and unwraps it with runtime authority. Confidentiality depends on actual
runtime, KMS and administrative permissions, verified independently from registration.
Ciphertext-only vault routes, specific plaintext-removal migrations and diagnostic
sanitizers each establish bounded protections, not universal encryption or log coverage.

Owner authorization remains mandatory before information access. The designated access
gate in `consent-protocol/hushh_mcp/services/pod_access_audit.py` attempts an audit receipt,
but receipt persistence is best-effort and does not invalidate an otherwise authorized
request. Complete recall coverage and durable receipts remain requirements; an outer-turn
receipt does not prove that every internal read is independently receipted.

Automatic standing grants use the existing consent ledger's dev-only migration 915
renewal guard. A ledger lookup failure refuses issuance; a revoked or denied personal-agent
grant cannot be implicitly reminted or reused. The database serializes renewal, revocation
and expiry, while explicit owner reapproval remains the recovery authority. This is a
source-level correction with disposable PostgreSQL evidence, not deployed acceptance.
Deploy migration 915 before the corresponding runtime; keep its guard during an app
rollback. Removing the guard would restore the renewal defect. Retaining revocation
records remains necessary: the currently uncalled audit-log deletion helper is not an
approved personal-agent erasure path.

Dev migration916 adds the first erasure-admission phase to the existing registry.
An owner-requested deprovision that finds retained resources reserves the current
registry snapshot under the existing owner transaction locks, suspends ordinary
access, and refuses new grants and ordinary registry writes. The existing endpoint
still returns incomplete-erasure409; missing registry or unavailable reservation
also stays incomplete. The public status uses the existing failed state, not active
or first-run setup. Reserved compute still counts toward the fleet cap. This is
source-level, PostgreSQL-tested admission, not a deployed erasure receipt.

The snapshot cannot inventory provider work whose acknowledgement has not arrived.
Ordinary result publication remains refused. A bounded late upgrade acknowledgement
can now be appended to the reservation only when it matches the captured token,
service incarnation and target; conflicting replacement is refused and identical
replay is idempotent. The ordinary upgrade stops after retention. This is evidence
preservation, not proof the provider drained. Additive dev migration917 reserves
provisioning in the existing registry before substrate work, binding the observed
owner/cloud snapshot without timeout takeover. Stage publication compares the
attempt and phase, preserves heartbeat metadata, and retains substrate evidence
before host creation. Managed/BYOC creation refuses name-only adoption and retains
intended project/region/service plus the returned service UID before IAM/readiness.
Failed attempts stay suspended, retaining fleet capacity and recovery authority.
Deferred key publication compares the attempt and observed key. Late creation
evidence can be retained under failed or erasure admission without resuming the
ordinary operation. These controls do not establish deployed recovery, drainage
or complete cleanup. Pod-held log fencing and provider
reconciliation must finish before lifecycle completion. A provisioned snapshot with
no held upgrade can now reach the pod's log fence: the hub observes the captured
service UID, current controller generation and one fully serving revision, rereads
the immutable erasure reservation, and binds its OIDC proof to the exact owner,
attempt and observed incarnation. The pod checks its HusshID/service/revision and
the scoped proof before fencing. Migration capability must be enabled; unsupported
or unavailable targets remain incomplete. This is a fence-only phase: service UID
is the hub's verified observation, not independent pod attestation, and it does not
prove provider drainage. No compute, key, grant or owner identity is deleted by reservation.

Memory Bank recall reserves one bounded operation in the existing `memory_bank.json`
before credentials or retrieval. Protocol 2 records only the attempt, client incarnation
and engine identifier; it stores no query or returned information. A successful response
clears only that exact reservation while preserving generation and erasure state.
Caller cancellation leaves the admitted worker running so its validated response can
record exact completion, without releasing information to the cancelled caller. While
that worker runs, or when its response, persistence or process is lost, admission remains
unresolved without expiry; erasure cannot submit DELETE while recall is outstanding. Generation acknowledgements
merge their exact slot so concurrent recall writes cannot discard them. An admitted
generation worker also survives caller cancellation to preserve a late provider
acknowledgement; lost or uncertain submissions remain unresolved and never resubmit.
Recall rechecks
its owner-bound record before releasing the result. These are source-level safeguards,
not deployed drainage evidence: older clients must be drained before claiming coverage
of previously admitted requests, and unresolved reservations still require reconciliation.
The existing pod erasure-fence endpoint now closes the sealed log and then CAS-fences
Memory Bank admission in `memory_bank.json`. Its `admission_closed` phase preserves
ready, creating and legacy records and outstanding operations; an absent record gets
an explicit marker, never an absence-of-resources receipt. Late creation publication
can retain only a captured-generation/configuration-bound engine acknowledgement.
Startup refuses ordinary initialization under the marker. The trusted internal lifecycle
reconciler can advance it only for the matching owner/attempt and validated protocol-2
initialized engine, with no outstanding recall and matching persisted incarnation.
It then uses the existing generation-reconciliation and deletion sequence. Absent, legacy
and late-creation-only records remain incomplete; startup observation cannot initiate
this transition. Partial fence failures remain incomplete and retries preserve authority.
Protocol 2 alone does not prove older provider work has drained; the trusted coordinator
still owns that prerequisite. The public lifecycle now requests pod-held provider deletion
only after the fresh memory and unchanged initial runtime qualifications below.
The pod exposes fenced engine coordinates through a separate `memory-binding` proof
on the existing migration router. The hub appends that exact serving-revision/engine
binding to the existing erasure reservation and requires database readback before
continuing. Dev migration 918 rejects conflicting retries and preserves the reservation's
immutable snapshot; this observation is neither a deletion receipt nor historical drain
evidence. New compute creation acknowledgements retain initial generation and image
evidence only when the returned image matches a digest-pinned request. Missing optional
metadata still preserves the base service-identity receipt. The coordinator qualifies
only a completed initial provisioning attempt with fresh memory creation provenance,
unchanged first generation and the same resolved serving-image digest; adopted engines,
upgraded pods and unavailable evidence remain incomplete. A separately purpose-bound pod request verifies the
exact persisted engine binding and invokes the existing reconciler with pod-held credentials.
Only its validated provider completion is appended to the registry reservation, with active
guard validation and readback. Dev migration 919 adds exclusive compute admission and
append-only operation acknowledgement/completion to the same reservation. After provider
memory completion, the coordinator verifies the initial service generation, image, UID and
etag before deletion. A restart polls only the retained operation; missing acknowledgement
remains unresolved. Callback waits are bounded, and late retention cannot authorize a second
DELETE. Terminal operation evidence must identify the original service; it does not prove
storage erasure. Version-specific object deletion and separate retained-object inventory
checks still require live acceptance, including soft-delete-disabled and missing-bucket
recovery. Account erasure remains incomplete while storage, keys, grants or owner cleanup
lack verified outcomes. These compute changes are published but not deployed.
The substrate receipt records applied identifiers and a plan digest, including adopted
resources; that alone does not prove exclusive creation. It also retains intended IAM
members, roles and targets from the authored plan, without notes or provider bodies.
Typed resources and IAM obligations survive reported bootstrap exceptions and grant
refusal. These declarations neither prove that a grant was created nor authorize its
revocation; the resource type/ID digest does not authenticate IAM or creation evidence. New source retains intended
resource types and selectively records acknowledged bucket creation with its generation,
project number and creation time. Adopted buckets and missing evidence gain no creation
claim; contradictory returned bucket names fail bootstrap. Receipt-backed cleanup resolves
its configured project number before bucket access, compares creation identity before and
after object cleanup, and uses a current metageneration for bucket deletion. It checks
both live absence and the retained soft-deleted generation; retention is incomplete.
GCS log HTTP runs off the event loop; cancelled write callers wait for their worker
to terminate before cancellation completes. That process-local join is not durable
upload reconciliation or proof of remote completion after a transport error.
Metageneration is not an atomic incarnation precondition. The remaining bucket integration
must preserve the existing lifecycle reservation and recheck the captured writer's disabled
state and bucket identity before final deletion. Current pod writes use single-request
media uploads. Final deletion acknowledgement followed by live-bucket and captured
soft-deleted-generation absence is the required provider-visible outcome; it does not
claim that every earlier HTTP request drained. This inference uses Cloud Storage's
[nonempty-bucket deletion refusal](https://docs.cloud.google.com/storage/docs/json_api/v1/buckets/delete)
and [strongly consistent bucket read-after-delete](https://docs.cloud.google.com/storage/docs/consistency).
Keep exact-object-generation cleanup retryable before final bucket DELETE admission:
retention can pause that work without a bucket DELETE having occurred. Retain final
DELETE admission and acknowledgement separately; acknowledged retries observe, while
uncertain acknowledgements remain unresolved. Dev migration 922 and the coordinator
now draft those bucket stages under the existing immutable erasure reservation. Missing
creation evidence refuses before provider access; final admission rechecks writer
revocation. Other resource cleanup and live acceptance remain open. These bucket
changes are not deployed.
Only bounded identity fields
are retained, never provider response bodies. Pod service-account creation likewise retains
validated project/email and the stable numeric identity; adoption or missing identity creates
no ownership claim. KMS creation receipts retain key name, purpose and creation time;
receipt-backed cleanup checks that identity before examining version destruction. Signing-secret
receipts retain creation identity and verified project aliases. Their cleanup requests stay
bound to the configured project, compare creation identity, use a current etag and verify absence.
Neither a numeric alias nor a resource name selects another project's cleanup authority.
Mail topic, subscription and scheduler creation acknowledgements now retain configured
names and relationships, excluding message contents. These are not immutable provider
incarnations; 409 adoption and missing acknowledgements confer no cleanup ownership.
Dev migration 923 and the owner coordinator retain ordered mail cleanup admission,
acknowledgement and absence under the same erasure reservation. Preflight checks the
database contract before provider access, and uncertain deletes never replay. Shared
image repositories and remaining recovery resources still require reconciliation.
These lifecycle changes are not deployed.
The bootstrap applier requires explicit terminal operation evidence; empty responses do not
prove completion. Polls must match the acknowledged operation and diagnostics omit provider errors. The shared `one-pod` image repository
must not be deleted solely because its derived name appears in a cleanup plan. Before
connecting substrate cleanup, retain typed inventory and resource-specific ownership
alongside the existing erasure reservation, then persist partial outcomes before releasing
bootstrap authority. Dev migration 920 retains the exact captured substrate receipt after
validated compute completion, under the same owner locks and immutable erasure guard.
Dev migration 921 adds append-only runtime credential revocation admission and disabled
receipts. The owner-cloud path checks the captured runtime account's numeric identity,
preserves a distinct bootstrap account and rechecks disabled state after admission.
An admitted retry only observes; it never submits another disable request. This draft
is not deployed and does not prove that previously accepted uploads have drained.
The hub reads inventory back before continuing. This preserves shared and unresolved inventory;
it does not grant cleanup eligibility. Dev migrations 924-930 and the existing coordinator
connect KMS destruction, signing-secret deletion, runtime-account deletion, runtime project-grant
revocation and repository-writer revocation to retained admission and outcome callbacks.
Repository creation evidence comes from the completed provider operation; adopted repositories
without that evidence remain unqualified. Grant cleanup preserves conditional and unrelated
bindings and refuses uncertain write replay. The repository itself is retained.
Dev migration 932 records intentional repository retention after writer-grant removal.
Dev migration 933 groups original bootstrap authorization receipts in the existing reservation.
The coordinator removes other captured grants before the actual minting credential's grant,
rejects duplicate mutation admission, and reconciles completed retries without minting.
Dev migration 934 additionally requires every resource in the captured inventory to match its
recorded terminal outcome or explicit repository retention before bootstrap release.
Unknown, duplicate or uncovered resources keep recovery access reserved. This coverage
check supplements receipt validity; it is not account-deletion authority.
Dev migration 935 connects qualified erasure to the existing account transaction.
It validates terminal receipts and coverage, archives selected receipts and reservation/history
hashes in the existing deletion tombstone, then removes recovery rows atomically. The existing
account-deletion intent and identity-write guards prevent resurrection. Account deletion makes
at most one cleanup attempt outside the transaction and revalidates before retrying. Missing
migrations, historical migration jobs and unresolved obligations retain the existing refusal.
These source changes are not deployed and do not establish live erasure.
The existing live drill remains unavailable until disposable ownership and complete cleanup
satisfy those same contracts.
An already-admitted Memory Bank DELETE worker retains its acknowledgement after caller
cancellation. Lost worker or transport outcomes remain `delete_submitting` and cannot
resubmit DELETE. These source changes require dev rollout and lifecycle acceptance.
Internal Memory Bank erasure reconciliation records durable progress under a log fence.
Pod startup can resume observation of an acknowledged deletion from that durable record
without initializing ordinary memory. It requires the matching owner/attempt log fence;
waiting and unacknowledged submissions remain pending, and startup never submits DELETE.
The existing migration transport refuses redirects while carrying hub proof and exposes
only bounded refusal diagnostics; malformed success responses are typed failures.
New initialization captures the provider resource name and `createTime` in the existing
`memory_bank.json` before admitting use; these are observed provider fields, not the
local record timestamp. New records initialize protocol 2 and empty recall/generation
slots before first use. Only a successful creation response, matching the subsequent
engine observation, can attach creation provenance tied to the reserved object generation.
Discovery, configured-engine adoption and recovery without that acknowledgement do not
acquire freshness evidence. Runtime-image provenance and historical-work reconciliation
remain separate prerequisites for coordinated deletion. The provider fields follow Google's
[ReasoningEngine resource contract](https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1beta1/projects.locations.reasoningEngines).
Erasure refuses missing or mismatched persisted incarnation evidence before provider
access and requires a matching current observation before deletion. Legacy records
remain readable but are not silently upgraded into historical erasure proof. This
does not establish provider-side conditional deletion or inventory uncertain creates.
Provider incarnation evidence alone does not authorize account deletion. Public lifecycle completion still needs
coordinated owner admission, in-flight provider reconciliation, retained retry authority
and verified cleanup of all resources. The account service currently refuses destructive
teardown while required external resources remain; this containment must not be described
as successful erasure. Verify no resurrection through replay, restore or regeneration
before claiming the lifecycle complete. Substrate cleanup rejects malformed inventory
before any deletion; silently dropping an entry cannot count as complete cleanup.


The existing read-only reconciler can enumerate a captured `one-pod` repository:
from `consent-protocol/`, run `PYTHONPATH=. uv run python scripts/ops/pod_reconcile.py
--project <project> --region <region> --repository-created-at <retained-createTime>`
as one command. It uses the existing operator credential loader, checks the repository
incarnation before and after bounded pagination, and emits image names/URIs without tags.
Access failures, malformed responses, duplicate entries and repeated page tokens refuse
rather than report an empty inventory. Every successful observation remains `unresolved`:
it is not an atomic snapshot, an inventory of incomplete uploads, ownership evidence,
or permission to delete shared storage. Dev migration 931 and the existing coordinator
retain this unresolved observation in the owner erasure reservation after the recorded
repository-writer grant is removed. Identical retries validate and read back the retained
observation; it cannot be replaced or removed, and rollback refuses retained evidence.
Optional `--source-image <source-ref> --build-id <id>` (repeat the build ID for
historical versions; `--build-location` defaults to `global`) compares digest-verified
source/destination manifest graphs against successful pod-build log outputs. It emits
`declaredSourceCommit`, not verified source custody: submitted build configuration and
log text do not prove the governed recipe or uploaded source. Even a complete output
match remains `unresolved`; it grants no cleanup authority. Bootstrap release follows
the owner erasure reservation and intentional repository-retention contract below. Raw build logs stay in
process memory. The comparison inventories manifests, not every physical blob. Add
`--verify-source` to compare the generation-pinned source archive against its recorded
SHA-256 and this checkout's Git history without extracting it. This verifies tracked
uploaded content/modes and the submitted recipe; the receipt lists extra and omitted
paths and hashes the uploaded inventory. Non-regular entries, oversized archives,
changed tracked files, or unrecognized execution fields refuse. Extra/missing files
remain explicit and common-executable classification is still unresolved; source
comparison does not prove reproducibility or complete application functionality.

Dev migration 932 appends `repositoryRetention` to the existing owner erasure
reservation, bound to its attempt, repository incarnation and immutable inventory after
confirmed writer-grant removal. Its disposition is `retained_shared`, for
`application_distribution_storage`; the coordinator reads it back before proceeding.
The image copy path receives application blobs, never pod memory or owner-state exports.
Retaining this shared repository deliberately preserves unrelated owner-controlled
contents; it does not describe every package as a verified executable, delete the
repository, or claim physical-byte erasure. Supply-chain comparison is optional audit
evidence, not an account-erasure prerequisite. Owner-state stores, uncertain operations
and final bootstrap release retain their separate cleanup requirements. The current
account guard still refuses incomplete erasure; repository retention alone cannot
remove an account. Rollback refuses retained receipts. The enumeration follows the
[Artifact Registry Docker image list contract](https://docs.cloud.google.com/artifact-registry/docs/reference/rest/v1/projects.locations.repositories.dockerImages/list).

## What this changes about the work

1. **Pod-native persistent memory is on the critical path**, not deferred. An agent that
   forgets is not the product. Agent memory already appends to and hydrates from
   `PodCommitLog` through `pod_memory_service.py`; `PodPkmStore` owns the separate PKM
   working copy. Keep restart/replay and owner-isolation evidence current when either
   storage path changes.
   The local PKM resolver reserves the consent-verified Firebase owner UID before
   hydration and shares one retained initialization task across same-owner callers.
   A cancelled waiter cannot release initialization while SQLite work continues;
   a failed rebuild retains the owner binding for same-owner retry. This is
   process-local initialization protection, not cross-process erasure fencing or
   proof of current information freshness.
2. **Specialists must be re-homed into the pod**, not proxied to the hub indefinitely. A
   pod that forwards every specialist call to a central database is a thin client with a
   local model (an acceptable *transitional* step, never the destination), and it must be
   labelled as transitional wherever it appears.
3. **Per-pod cryptographic identity replaces the fleet-shared account.** This is the gate
   on any cohort larger than the team, and on deployment into a project hussh does not own.
4. **Economy tier becomes the default.** Persistence must not require a warm instance;
   state lives outside the container so scale-to-zero costs nothing but a cold start. On
   the client, the encrypted IndexedDB Read Plane (`hushh-owner-ui-cache`) serves passive UI
   reads in `0ms - 150ms` while sandboxes pre-warm silently, and offline `pod_mode()` Goals
   ([#9517](https://github.com/hushh-labs/hushh-research/issues/9517)) share the same
   DEK-sealed custody envelope.
5. **The hussh dev environment is measured as a simulator.** Its job is to prove upgrades,
   recovery, backup, sync and scale work, not to be the place the product lives.
   *(Updated 2026-08-25: this said "the hussh GCP environment", which now needs the
   distinction. The **dev** project is the simulator. The **hosted** project is a
   production tier under the stated conditions, and it is measured as production:
   per-pod KMS custody, verified identity, real cost per person from a billing export.)*
   Host-absence recovery now compares the registry snapshot captured before an
   external probe. A confirmed absent host clears cloud authorization only through
   a conditional update of that same stable lifecycle and host/authority snapshot.
   Changed observations return retry guidance; unavailable persistence cannot earn
   fresh-setup guidance. Managed selection preserves parked BYOC onboarding through
   the existing cloud resolver and rechecks its resolved authority after probing.
   These are optimistic observation checks, not durable compute-incarnation fencing,
   a provisioning reservation, or complete external-memory erasure.
   Image-upgrade admission now retains its existing registry token after timeout
   or provider failure; elapsed time never permits a second claimant. Known terminal
   publication releases it. PostgreSQL checks cover retention and release. This
   deliberately pauses uncertain upgrades; automated provider reconciliation and
   protection against every other registry writer remain incomplete. Do not clear
   an unresolved token based on age or service health alone. Older running hub
   revisions still use the former expiry rule; drain them before claiming this
   admission guarantee for a deployed environment.
   New hub upgrades also stamp the revision template with an opaque digest of
   the registry attempt; readiness polling refuses another or missing binding
   and requires a real controller generation. This detects a replaced attempt,
   and replacement acknowledgement is persisted through the same registry CAS
   before polling: service UID, generation, attempt, deployed image and requested
   target. Failure to persist stops polling and retains admission. A later timeout
   cannot erase that receipt. The existing upgrade sweep now reconciles stored
   acknowledgements using GET-only backend observation of that exact service UID,
   attempt, image and generation. Unknown or changed observations retain admission;
   a terminal controller verdict publishes through the original token/host CAS.
   PostgreSQL checks prove delayed old-worker success or failure cannot overwrite
   a subsequent claimant. Source/provider-double tests cover restart recovery, not
   live provider success, serving traffic, recall or complete erasure admission.
   Missing acknowledgements still require independent reconciliation; never retry
   their provider mutation just because the worker disappeared. Unrelated writers can preserve template annotations, so a matching
   annotation alone is never a complete recovery proof.
6. **Migration and lossless cutover are first-class product surfaces.** A person who started
   on the hosted tier must be able to move their agent into their own project with one
   click, keeping the same HusshID and everything the agent has learned, with the re-seal
   happening inside the destination pod because hussh structurally cannot perform it.
   Lossless cutover replaces multi-cloud hosted shuffling across `Hussh Private Sandbox`
   (Google Cloud default), `BYOC`, and `Local Puppy`.

## Open questions this document does not yet answer

Raised by the lanes that inherit it, on the first cycle after it was written. Recorded
here rather than resolved silently, because seven lanes each guessing differently is the
drift this file exists to prevent.

**Q1: RESOLVED (founder, 2026-08-06). Can a hussh-managed pod hold a durable key at all?**
`pod_self_registration.py` defines *durable* as storage only that pod's runtime can read,
naming the **user's** project or attested sealed storage (neither of which exists on
hussh-managed GCP). Read strictly, that made persistence unvalidatable on the exact
environment designated as the simulator.

**The resolution is to simulate the full hussh-managed pod lifecycle: keep the pod alive,
chain intelligence across turns and restarts, and validate how the agent evolves over
time.** The simulator's job is to prove *evolution*, not merely that a key survives. So a
hussh-managed pod holds a durable key to make that simulation real, and the thing being
validated is the compounding: continuity across restart, knowledge from an early turn used
much later, and quality that does not decay over a long horizon.

Two consequences worth stating, because they are what make this honest rather than a
loophole:

- The claim the simulator earns is **"the lifecycle works"**, not "hussh cannot read this
  pod." On hussh-managed compute, hussh operates the environment. Sovereignty is the
  customer-owned targets; the hussh tier proves the machinery.
- **"The agent evolved" must be an assertion, not a vibe.** A long-horizon run that nobody
  measures is a soak test with good intentions. It needs a metric, negative controls, and
  an observed recall *tool call*: a model can produce a plausible answer by guessing, and
  only the tool call proves it remembered.

**Q2: Economy-tier-by-default and background-services-between-turns are in tension.** A
pod at `minScale=0` has no process to run background work in. Asserting both without
reconciling them means one lane builds an always-on loop and another builds a scheduler,
both citing this file.

*Working answer:* between-turn work is **event-woken**, not resident. The BYOC bootstrap
already designs exactly this shape. An always-on loop is not the intended reading.

**Q3: Is "one isolated pod per person" a required implementation or a required
property?** The two readings differ by an order of magnitude in economics, because a
service per person carries a hard platform ceiling that scale-to-zero does **not** relieve:
the quota counts services, not instances, so a sleeping pod holds a slot exactly like a
warm one. The only lever that removes the ceiling is the person's own project, which
reframes BYO-Compute from a sovereignty tier into **the scale path**.

*Decision (2026-10-13):* owner isolation is the required property. Managed hosting
will use project shards, multiple owner pods per project and separate identities,
storage boundaries and pod-generated keys wrapped by per-pod KMS custody. The
[capacity and cost worksheet](../../roadmap/personal-agent/pod-autoprovision.md#managed-hosting-selected-design-qualification-required)
defines admission and qualification. No fixed pods-per-project count is qualified.
New Hussh Pods creation is disabled until transactional reservations, sibling
isolation and lifecycle evidence pass. Scale-to-zero reduces active compute but
does not free permanent service or identity slots. Hussh's administration of managed
hosting must remain explicit; it is distinct from an owner-controlled cloud.

## How to use this file

- **Plans and personas** cite it by pointer, per `AGENTS.md`. Do not copy it into a prompt.
- **Any design review** asks two questions of the proposal: *does the agent still remember?*
  and *does this move to another project by configuration alone?*
- **When something in the repo still reflects the stateless scaffold** where it should not,
  evolve it and say so in the commit; the divergence is the finding.

## Sources

- Founder directive, 2026-08-06, realigning execution with the intended architecture.
- Companion records: [hosting module](../../architecture/modules/hosting.md), [Agent Sandbox plan](../../roadmap/personal-agent/agent-sandbox-plan.md), the plan of record and the interface-to-agent routing map in `docs/architecture/`, and the dev fast-lane runbook in `docs/operations/`.
- Tracking issues: [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) · [#9511](https://github.com/hushh-labs/hushh-research/issues/9511) · [#9736](https://github.com/hushh-labs/hushh-research/issues/9736) · [#9517](https://github.com/hushh-labs/hushh-research/issues/9517) · [#9370](https://github.com/hushh-labs/hushh-research/issues/9370) · [#5507](https://github.com/hushh-labs/hushh-research/issues/5507).

## Consent freshness and lifecycle boundaries

Partitioned execution must establish current consent. A valid local signature
alone does not establish that a grant has not been revoked. Admission, bounded
freshness and reconciliation must follow the current owner/runtime contract.

Reset and deletion are different operations. A reset must preserve the identity
and vault bindings its reviewed scope promises to keep; deletion must reconcile
its owned resources and access before final erasure. Verify registered cleanup
tables and the actual cascade rather than assuming a successful request settled
every store. The [account lifecycle runbook](../../operations/identity/account-deletion-rollout.md)
owns operational steps and repair state.
