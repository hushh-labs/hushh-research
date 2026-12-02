# Agent Sandbox microVM pool and standalone Terminal

[Private-agent remaining work](README.md) · [Roadmap](../README.md) · [Current hosting architecture](../../architecture/modules/hosting.md)

This plan tracks **`hussh` Confidential Sandbox** under [#9744 Stand up FedRAMP-ready Agent Sandbox microVM pool, Terminal capability, and Shared Runtime retirement](https://github.com/hushh-labs/hushh-research/issues/9744) ([Wave 1 PR #9755](https://github.com/hushh-labs/hushh-research/pull/9755), [Wave 2 PR #9762](https://github.com/hushh-labs/hushh-research/pull/9762)) alongside [#9511 Complete One's standalone Browser capability and reusable workspace split-pane UI](https://github.com/hushh-labs/hushh-research/issues/9511). Dev and UAT clusters run live on GKE Autopilot (`1.36.4`, `us-central1`) and Production runs in `0%`-traffic dark staging while `100%` of public traffic holds on the verified baseline pending explicit founder cutover sign-off.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/confidential-sandbox-flow-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../../assets/brand/confidential-sandbox-flow-light.png" />
    <img alt="hussh Confidential Sandbox on GKE Autopilot and Google ACE Alignment" src="../../assets/brand/confidential-sandbox-flow-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart LR
  Client["Clients (Web, iOS, Android, Companion)"] -->|"Auth + Consent"| Hub["Stateless Hub Router"]
  Hub -->|"Exempt Placement"| BYOC["Owner Cloud or Local Puppy"]
  Hub -->|"Warm Claim"| Pool["Pre-Warmed Virgin Sandbox Pool"]
  Pool -->|"Ephemeral Scratch"| Scratch["In-Memory Keyed Scratch (Wiped on Exit)"]
  Pool <-->|"4 MiB Encrypted Chunks"| Obj["Per-User Encrypted Object Store"]
  Pool -->|"Default-Deny Direct Egress"| Proxy["Stateless HA Sentinel Proxy + Audit Chain"]
  Proxy -->|"Allowed HTTPS Only"| Ext["Permitted Destinations"]
```

## For humans

**Owner:** [Kushal Trivedi](https://github.com/kushaltrivedi5)  
**Environment Status:** `Dev (Live)` · `UAT (Live: Web + iOS TestFlight)` · `Production (0% Dark Staging Active; 100% Public Traffic on Verified Baseline)`

### How hosted pods changed and why this aligns with Google ACE

1. **Before (Per-User Cloud Service Model):** Each new signup required provisioning a persistent cloud service and monolithic workspace archive, hitting per-project service limits around a few thousand accounts, charging standing disk/idle costs for dormant users, splitting development across Shared vs Private Pod runtimes, and leaving outbound networking inside the same container as terminal workloads.
2. **Now (Disposable Sandbox Pool + Permanent Owner Identity):** Every hosted person keeps one permanent private HTTPS agent path behind a stateless cluster TLS Edge Gateway and one durable cryptographic identity key unwrapped only into RAM at wake (then immediately wiped from tmpfs before requests arrive). Underneath, execution runs on virgin, single-use pooled sandboxes (`gVisor` today on GKE Autopilot `1.36.4`, ready for `Kata` / `kata-clh` and Google Agent Compute Engine hardware microVMs) that auto-destroy after `10 minutes` (`600s`) of inactivity while persisting workspace files incrementally in `4 MiB` encrypted object chunks.
3. **Open Adoption and Clear Unit Economics:** There is no invite wall or hard weekly turn cap blocking adoption. Concurrency stays naturally bounded at **1 active sandbox per owner** (`USD 0.109/active-hr` or ~`USD 0.018` per 10-minute session), dormant accounts cost roughly **USD 0.003/user-month** in encrypted object storage with **USD 0 idle sandbox compute**, and multi-replica stateless `Sentinel` High Availability handles egress without multiplying per-user gateway cost.
4. **Google ACE and Agent Substrate Resonance:** Built directly on upstream `kubernetes-sigs/agent-sandbox` primitives (`SandboxTemplate`, `SandboxWarmPool`, `SandboxClaim`) so `hussh` aligns 1-to-1 with **Google Agent Compute Engine (ACE)**, **Agent Substrate on GKE**, and **Agent Gateway for GKE** (while retaining Kubernetes cluster portability across Google Cloud, AWS GovCloud, and Azure Gov). Delivers persistent personal-computer UX (zero idle polling, composable Browser + Terminal, `$0` sleep) with `hussh` sovereign advantages: zero plaintext through the central Hub, direct end-to-end sealed **Puppy** WebSocket continuity across disposable sandboxes, zero-DNS-exfiltration `hostAliases`, and out-of-sandbox `Sentinel` credential swapping plus tamper-evident HMAC audit logs.

### Why we moved hosted agents to pooled single-use sandboxes

Moving hosted accounts onto a pre-warmed pool of isolated single-use Kubernetes sandboxes aligns compute cost with concurrent active sessions rather than total signups:

1. **Zero idle compute burn for dormant users:** Inactive accounts exist purely as encrypted cloud objects while active turns claim an untouched sandbox immediately.
2. **Single-use sanitization and one signed base image:** Each claimed sandbox encrypts local scratch with an ephemeral in-memory key, destroys itself permanently when a session ends, and pulls security updates from one immutable `@sha256:` image on next wake.
3. **Incremental encrypted sync:** Only changed `4 MiB` file blocks upload to per-user encrypted object storage, eliminating monolithic archive ceilings and standing block-disk bills.
4. **Out-of-sandbox network gatekeeper and tamper-evident history:** Sandbox containers cannot reach cloud metadata endpoints or direct internet sockets; stateless multi-replica `Sentinel` validates destinations, swaps short-lived operator credentials outside user pods, and appends HMAC-chained audit logs outside sandbox write authority.
5. **Open adoption with single-active-lease concurrency and BYOC/Puppy exemption:** Hosted sandboxes coalesce concurrent activity onto **1 active sandbox per owner** with a `10-minute` idle auto-destroy reaper, while owner-hosted cloud placements (BYOC) and Local Puppy remain exempt and unthrottled.

### Phased rollout

- [x] **Phase 0: Architecture alignment and clean split.** Locked unified microVM runtime and narrowed #9511 to standalone Browser and reusable workspace split-pane UI.
- [x] **Phase 1: Warm-pool sandbox baseline, incremental sync, outside gatekeeper, and standalone Terminal.** Landed Wave 1 contracts ([Wave 1 PR #9755](https://github.com/hushh-labs/hushh-research/pull/9755)), completed live Dev GKE sandbox claim and single-use teardown validation, and greened all CI checks on `dev`.
- [x] **Phase 2: Live Dev routing, outside proxy runtime, and Browser + Terminal composition.** Landed Wave 2 ([PR #9762](https://github.com/hushh-labs/hushh-research/pull/9762)): out-of-sandbox `SentinelProxyRuntime`, live Kubernetes `SandboxClaim` allocation, `hostAliases` zero-DNS-exfiltration resolution, Hub `/api/one/sandbox/claims` endpoints, and Browser-to-Terminal stdin handoff verified live on Dev GKE Autopilot.
- [x] **Phase 3: Direct TLS Edge Gateway, instant local read replica, fast recovery, and Dev Shared Runtime consolidation.** Stateless Edge Gateway, single-use `virgin_standby` lease activation + tmpfs key unlink, `<2s` Kubernetes pod-termination inspection + automatic dead-standby replacement, compacted shutdown checkpoint flush, 12-hour `pst1.` placement-bound session reuse, owner-scoped AES-256-GCM IndexedDB cache (`0ms to 150ms` passive UI reads), offline `pod_mode()` Goals custody parity, and legacy Shared retirement on Dev.
- [x] **Phase 4a: UAT Confidential Sandbox activation, resident scheduling, session continuity, and non-blocking TestFlight digest governance.** Live across Dev and UAT (Web and iOS TestFlight) with resident pod-journal scheduling, wake continuity, orphan-sweep generation resolution, dual-credential switchable Plaid (`sandbox` default), open test-mode UAT Scope Paid Sharing, and digest-only TestFlight native input verification.
- [x] **Phase 4b (Wave A): Shared stateless Sentinel High Availability, canonical `hussh.si` OAuth exchange, and single-container pod consolidation.** Promoted multi-replica stateless `Sentinel` High Availability with cluster-keyed HMAC-SHA256 verification and Edge-to-Sentinel lease reconciliation, consolidated Mail/Calendar/Drive web OAuth and Plaid mediation into `Sentinel`, and retired multi-container sidecars so every user sandbox runs as `1` container (`2 vCPU / 4 GiB`).
- [x] **Phase 4c (Wave B): Native in-pod `Kai`/Plaid, Two-Way Live Voice, Zero-Knowledge PKM Mirror, and Dark Zero-Traffic Production Staging.** Verified in-pod Live Voice, Core Files ADK harness, Zero-Knowledge Central Encrypted PKM Mirror (`<50ms` sync at `$0` wake cost), and provisioned Production Confidential Sandbox (`hussh-one-sandbox-prod`) in `0%`-traffic dark staging alongside untouched live Production traffic.
- [ ] **Phase 4d (Production Cutover & Google ACE Evolution):** Complete `#9511` split-pane UI polish, evaluate Google Agent Compute Engine hardware microVMs with sub-second encrypted memory suspend/resume and Agent Gateway for GKE, and advance Production traffic (`0% -> 10% canary -> 100%`) strictly on explicit founder sign-off.

### Connected plans and sibling tracks

- **[#9511 Standalone Browser & Split-Pane UI](https://github.com/hushh-labs/hushh-research/issues/9511) ([Browser completion plan](browser-completion-plan.md)):** Delivers the desktop split-pane shell (`Browser` + `Activity` + pluggable `Terminal` slot) and Browser login capture continuity.
- **[#9736 Unified Zero-Knowledge Information Exchange](https://github.com/hushh-labs/hushh-research/issues/9736):** Shipped unified exchange, core Postgres secrets authority, and reversible Drive worker hibernation across Dev, UAT, and Main.
- **[#9517 Goals and Tasks](https://github.com/hushh-labs/hushh-research/issues/9517):** Schedules recurring tasks across Pod and local Puppy devices using qualified Browser/Terminal boundaries.
- **[#9370 Personal Wiki Memory](https://github.com/hushh-labs/hushh-research/issues/9370) and [#9429 External AI Archive Imports](https://github.com/hushh-labs/hushh-research/issues/9429) ([Personal Wiki Memory plan](../personal-wiki-memory-plan.md)):** Consumer memory compilation, archive imports, and scoped recall running inside the unified personal runtime.
- **[#5507 Owner-Controlled Private Pods](https://github.com/hushh-labs/hushh-research/issues/5507) ([Private-agent infra roadmap](../hussh-one-infra/README.md)):** Owner-hosted BYOC runtime readiness sharing the unified custody and broker boundary.

## Operational references

- [Deployment standard](../../architecture/deployment-standard.md)
- [Dev pod first-light runbook](../../operations/hosting/dev-pod-first-light-runbook.md)
- [Browser completion plan](browser-completion-plan.md)
- [Portable Kubernetes manifests](../../../deploy/agent-sandbox/README.md)

<details>
<summary><strong>For coding agents: Kubernetes CRDs, Sentinel HA, Edge Gateway, and custody seams</strong></summary>

- **Portable custom resources (`extensions.agents.x-k8s.io/v1beta1`):** Rendered by `consent-protocol/hushh_mcp/operons/agent_sandbox/k8s_manifests.py` and reference YAML in `deploy/agent-sandbox/`. Enforces `envVarsInjectionPolicy: Disallowed`, `volumeClaimTemplatesPolicy: Disallowed`, `automountServiceAccountToken: false`, `readOnlyRootFilesystem: true`, non-root UID `10001`, dropped Linux capabilities (`ALL`), immutable `@sha256:` digests, `SandboxClaim` single-use `shutdownPolicy: DeleteForeground` (`ttlSecondsAfterFinished: 0`), and `NetworkPolicy` ingress/egress fencing (`hussh-consent-hub` on TCP `8080`, `sentinel-egress-proxy` on TCP `3128`).
- **Cluster portability & live GKE Autopilot (`1.36.4`):** Verified running across `hussh-one-sandbox-dev` (`hushh-pda-dev`), `hussh-one-sandbox-uat` (`hushh-pda-uat`), and `hussh-one-sandbox-prod` (`hushh-pda`, `0%` dark staging) using `gvisor` today alongside `microvm` (`kata-clh` hardware microVMs) and `kata` for dedicated Kata node pools, AWS GovCloud EKS, and Azure Gov AKS, reconciled via `deploy/agent-sandbox/reconcile_dev_gke_sandbox.sh` and `scripts/deploy/reconcile-sandbox-cluster.sh` without Terraform per [the deployment standard](../../architecture/deployment-standard.md).
- **Single-use lease and quota gate:** `consent-protocol/hushh_mcp/services/agent_sandbox/lease_manager.py` enforces `WeeklySandboxQuotaLedger` (exempting `puppy` and `is_owner_cloud_target`) and `VirginSandboxLeaseManager` (`SC4_SINGLE_USE_VIOLATION` on reuse attempt, in-place zeroization of `bytearray` scratch keys).
- **Incremental CAS workspace sync:** `consent-protocol/hushh_mcp/services/pod_workspace/cas_sync_store.py` reuses `WorkspaceCheckpointLibrary` HKDF-SHA256 / AES-256-GCM framing over `ObjectStore` with deduplicated `<= 4 MiB` chunks, excluding `.env*`, private keys, `node_modules`, `.venv`, and symlinks, with `WORKSPACE_REVISION_CONFLICT` fencing and `SP 800-88` key-epoch crypto-erase (`forget_workspace`).
- **Stateless multi-replica Sentinel egress & tamper-evident audit:** `consent-protocol/hushh_mcp/operons/agent_sandbox/egress_policy.py` (blocking cleartext HTTP, metadata CIDRs, RFC1918/CGNAT DNS rebinding, reverse-tunnel suffixes, and 8 default-off raw TCP ports) pairs with `consent-protocol/hushh_mcp/services/agent_sandbox/sentinel_egress_proxy.py` (cluster-keyed HMAC-SHA256 stateless `hsur_*` surrogate swap + immediate origin-mismatch revocation + Edge-to-Sentinel lease reconciliation) and `consent-protocol/hushh_mcp/operons/agent_sandbox/tamper_evident_audit.py` (HMAC-SHA256 chained log, failing closed with `AUDIT_UNAVAILABLE`). Base manifest `deploy/agent-sandbox/sentinel-egress-proxy.yaml` runs `replicas: 1` (scaled to multi-replica HA in live UAT and dark Production) with `readOnlyRootFilesystem: true` and UID `10001`.
- **Standalone ADK Terminal tools:** `consent-protocol/hushh_mcp/one_adk/terminal_tools.py` exposes `terminal_start`, `terminal_poll`, `terminal_write`, and `terminal_stop` via `ContextVar` `terminal_session_invocation`, attached in `agent_tree._one_roster_tools` strictly inside `pod_mode()` without inflating `_COMPOSED_INSTRUCTION_CHAR_BUDGET`, backed by `SandboxProcessSessionManager` (`TERMINAL_OWNER_TAKEOVER_ACTIVE`, `SANDBOX_RAW_CREDENTIAL_FORBIDDEN`).
- **Stateless TLS Edge Gateway, fast crash recovery, and durable identity continuity:** `consent-protocol/hushh_mcp/services/agent_sandbox/edge_gateway_app.py`, `k8s_claim_allocator.py`, `virgin_standby.py`, `dev_sandbox_custody_bootstrap.py`, `pod_session_authority.py`, and `consent-protocol/pod_server.py` provide `/u/{hushh_id}/...` HTTP and `/u/{hushh_id}/api/one/puppy/relay` WebSocket passthrough straight to claimed GKE sandbox IPs without Hub visibility, deriving permanent per-owner X25519 keys via HKDF-SHA256, binding `/internal/v1/activate-lease` single-use (`409` on replay), wiping and unlinking `.pod_key_once` immediately (`HUSSH_UNLINK_POD_PRIVATE_KEY_AFTER_LOAD`), inspecting Kubernetes pod termination in `<2s` (`SANDBOX_HYDRATION_FAILED`) while auto-replacing dead standbys, flushing compacted `OwnerRecoveryProjection` checkpoints on clean shutdown, reusing 12-hour `pst1.` sessions across wakes, and pairing with `hushh-webapp/lib/storage/encrypted-owner-ui-cache.ts`, `files-cache.ts`, and `agent-chat-history-cache.ts` for `0ms to 150ms` passive UI reads.

</details>
