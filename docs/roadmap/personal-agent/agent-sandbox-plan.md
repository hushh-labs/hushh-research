# Agent Sandbox pool and standalone Terminal

[Private-agent tracks](README.md) · [Roadmap](../README.md) · [Hosting architecture](../../architecture/modules/hosting.md)

**`hussh` Confidential Sandbox** runs isolated, single-use personal agent sandboxes on Google Cloud GKE Autopilot (`us-central1`) built directly on upstream `kubernetes-sigs/agent-sandbox` primitives (`SandboxTemplate`, `SandboxWarmPool`, `SandboxClaim`). Each sandbox is a `gVisor` container, not a microVM. See [isolation and infrastructure names](../../architecture/modules/hosting.md#isolation-and-infrastructure-names) for what runs today and what is planned.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/confidential-sandbox-architecture-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../../assets/brand/confidential-sandbox-architecture-light.png" />
    <img alt="hussh Confidential Sandbox lifecycle: Wake (~3s), Work (Isolated), Sleep ($0 Idle)" src="../../assets/brand/confidential-sandbox-architecture-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  client["Clients<br/>Web · iOS · Android · Puppy"]
  hub["Stateless Control Plane & Edge Gateway"]
  byoc["Your Own Cloud (BYOC) or Computer (Puppy)"]
  pool["Pre-Warmed Single-Use Sandbox Pool<br/>2 vCPU / 4 GiB · gVisor"]
  scratch["Ephemeral In-Memory Encrypted Scratch"]
  obj["Per-User 4 MiB Encrypted Object Store"]
  proxy["Stateless HA Sentinel Egress + HMAC Audit"]
  ext["Only Approved Destinations & Models"]

  client -->|"Auth & Consent"| hub
  hub -->|"BYOC / Local"| byoc
  hub -->|"Warm Claim"| pool
  pool --> scratch
  pool <-->|"Incremental 4 MiB Chunks"| obj
  pool -->|"Default-Deny Direct Egress"| proxy
  proxy -->|"Allowed HTTPS Only"| ext
```

## Architecture and unit economics

1. **Disposable compute with permanent owner identity:** Every hosted person keeps one permanent private HTTPS agent path behind a stateless cluster TLS Edge Gateway and one durable cryptographic identity key unwrapped strictly into RAM at wake (and unlinked from tmpfs before requests arrive). Underneath, active sessions claim a virgin single-use container (`gVisor` on GKE Autopilot) that auto-destroys after `10 minutes` (`600s`) of inactivity.
2. **Zero idle compute burn:** Dormant accounts exist solely as incremental `4 MiB` encrypted object chunks (`~USD 0.003/user-month` storage, `$0` idle sandbox compute). Concurrency stays naturally bounded at **1 active sandbox per owner** (`USD 0.109/active-hr` or `~USD 0.018` per 10-minute session), while owner-hosted cloud placements (BYOC) and Local Puppy remain unthrottled.
3. **Out-of-sandbox network gatekeeper and tamper-evident audit:** Sandbox containers run with zero raw operator credentials and cannot reach cloud metadata endpoints or direct internet sockets. Stateless multi-replica `Sentinel` enforces destination allowlists, injects short-lived operator credentials outside user pods, and appends tamper-evident HMAC-chained audit logs outside sandbox write authority.
4. **Ready to move when Google's service is:** One's identity, encrypted history and network rules stay outside the sandbox, so the place it runs can change. Google has not published a migration path from GKE Agent Sandbox to Agent Compute Engine. Moving needs its own qualification.

## Known limits

Work on these comes before any change of sandbox technology. Tracked in [#9744](https://github.com/hushh-labs/hushh-research/issues/9744).

- **Long histories start slowly.** A start reads the whole encrypted history, which grows with every chat message.
- **The Edge Gateway runs as one instance.** It keeps lease records in memory, so a second instance is not safe yet.
- **Deploys delete ready spares.** The warm pool uses the `Recreate` update strategy, so the next start can wait for a new machine.

## Google Agent Compute Engine evaluation

Start when Google opens the preview to customers. Adopt it only if every check passes:

1. Pause and restore keep one owner per sandbox, with no keys readable from a saved snapshot.
2. Erasing an account also erases its snapshots.
3. The default-deny network rules still hold after a restore.
4. Start time, failure rate and cost per active hour beat the Confidential Sandbox on the same workload.
5. An agent can move back without losing history.

## Architecture milestones

- [x] **Warm-pool single-use sandboxes and incremental CAS sync:** Single-use `SandboxClaim` lifecycle, ephemeral in-memory scratch encryption, `4 MiB` encrypted object-store sync, and standalone ADK Terminal execution.
- [x] **Stateless Edge Gateway and instant local read replica:** Direct TLS passthrough (`/u/{hushh_id}/...`), sub-2s dead-standby self-healing, 12-hour placement-bound session reuse, and owner-scoped AES-256-GCM IndexedDB read caching (`0ms to 150ms`).
- [x] **Stateless multi-replica Sentinel HA and single-container consolidation:** Consolidated multi-container sidecars into one `2 vCPU / 4 GiB` container per sandbox with cluster-keyed HMAC-SHA256 out-of-sandbox egress mediation and canonical `hussh.si` OAuth exchange.
- [x] **In-pod Kai, Live Voice, and Zero-Knowledge PKM Mirror:** Native in-pod financial analysis, two-way live voice, and sub-50ms cross-device encrypted PKM mirroring at `$0` wake cost.
- [ ] **Agent start reliability:** Close the known limits above and measure starts during a deploy.
- [ ] **Google Agent Compute Engine evaluation:** Run the checks above once the customer preview opens.
- [ ] **Split-pane workspace:** Finish the standalone Browser and Terminal workspace UI.

## Related tracks and references

- [Hosting and lifecycle architecture](../../architecture/modules/hosting.md)
- [Browser workspace plan](browser-completion-plan.md)
- [Personal Wiki Memory plan](../personal-wiki-memory-plan.md)
- [Private-agent infrastructure roadmap](../hussh-one-infra/README.md)
- [Deployment standard](../../architecture/deployment-standard.md)
- [Portable Kubernetes manifests](../../../deploy/agent-sandbox/README.md)

<details>
<summary><strong>For coding agents: Kubernetes CRDs, Sentinel HA, Edge Gateway, and custody seams</strong></summary>

- **Portable custom resources (`extensions.agents.x-k8s.io/v1beta1`):** Rendered by `consent-protocol/hushh_mcp/operons/agent_sandbox/k8s_manifests.py` and reference YAML in `deploy/agent-sandbox/`. Enforces `envVarsInjectionPolicy: Disallowed`, `volumeClaimTemplatesPolicy: Disallowed`, `automountServiceAccountToken: false`, `readOnlyRootFilesystem: true`, non-root UID `10001`, dropped Linux capabilities (`ALL`), immutable `@sha256:` digests, `SandboxClaim` single-use `shutdownPolicy: DeleteForeground` (`ttlSecondsAfterFinished: 0`), and `NetworkPolicy` ingress/egress fencing (`hussh-consent-hub` on TCP `8080`, `sentinel-egress-proxy` on TCP `3128`).
- **Cluster portability:** Runs `gvisor` on GKE Autopilot. The renderer also accepts `microvm` and `kata`, which are not deployed or qualified. Reconciled via `deploy/agent-sandbox/reconcile_dev_gke_sandbox.sh` and `scripts/deploy/reconcile-sandbox-cluster.sh` without Terraform per [the deployment standard](../../architecture/deployment-standard.md).
- **Single-use lease and quota gate:** `consent-protocol/hushh_mcp/services/agent_sandbox/lease_manager.py` enforces `WeeklySandboxQuotaLedger` (exempting `puppy` and `is_owner_cloud_target`) and `VirginSandboxLeaseManager` (`SC4_SINGLE_USE_VIOLATION` on reuse attempt, in-place zeroization of `bytearray` scratch keys).
- **Incremental CAS workspace sync:** `consent-protocol/hushh_mcp/services/pod_workspace/cas_sync_store.py` reuses `WorkspaceCheckpointLibrary` HKDF-SHA256 / AES-256-GCM framing over `ObjectStore` with deduplicated `<= 4 MiB` chunks, excluding `.env*`, private keys, `node_modules`, `.venv`, and symlinks, with `WORKSPACE_REVISION_CONFLICT` fencing and `SP 800-88` key-epoch crypto-erase (`forget_workspace`).
- **Stateless multi-replica Sentinel egress & tamper-evident audit:** `consent-protocol/hushh_mcp/operons/agent_sandbox/egress_policy.py` pairs with `consent-protocol/hushh_mcp/services/agent_sandbox/sentinel_egress_proxy.py` (cluster-keyed HMAC-SHA256 stateless `hsur_*` surrogate swap + immediate origin-mismatch revocation + Edge-to-Sentinel lease reconciliation) and `consent-protocol/hushh_mcp/operons/agent_sandbox/tamper_evident_audit.py` (HMAC-SHA256 chained log, failing closed with `AUDIT_UNAVAILABLE`).
- **Standalone ADK Terminal tools:** `consent-protocol/hushh_mcp/one_adk/terminal_tools.py` exposes `terminal_start`, `terminal_poll`, `terminal_write`, and `terminal_stop` via `ContextVar` `terminal_session_invocation`, attached in `agent_tree._one_roster_tools` strictly inside `pod_mode()`, backed by `SandboxProcessSessionManager` (`TERMINAL_OWNER_TAKEOVER_ACTIVE`, `SANDBOX_RAW_CREDENTIAL_FORBIDDEN`).
- **Stateless TLS Edge Gateway & durable identity continuity:** `consent-protocol/hushh_mcp/services/agent_sandbox/edge_gateway_app.py`, `k8s_claim_allocator.py`, `virgin_standby.py`, `dev_sandbox_custody_bootstrap.py`, `pod_session_authority.py`, and `consent-protocol/pod_server.py` provide `/u/{hushh_id}/...` HTTP and `/u/{hushh_id}/api/one/puppy/relay` WebSocket passthrough straight to claimed GKE sandbox IPs without Hub visibility, deriving permanent per-owner X25519 keys via HKDF-SHA256, binding `/internal/v1/activate-lease` single-use (`409` on replay), unlinking `.pod_key_once` immediately, inspecting pod termination in `<2s`, flushing compacted `OwnerRecoveryProjection` checkpoints on shutdown, reusing 12-hour `pst1.` sessions across wakes, and pairing with encrypted IndexedDB caches for `0ms to 150ms` passive reads.

</details>
