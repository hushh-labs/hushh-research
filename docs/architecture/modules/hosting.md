# Hosting and lifecycle

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)  
**Status:** `Live` (`hussh` Confidential Sandbox on Dev & UAT; BYOC GCP/Azure & Local Puppy; `0%` Dark Staging + verified live baseline on Prod) · **Intent:** Explanation & lifecycle reference

People run **One** on one unified single-owner runtime across three placements: **`hussh` Confidential Sandbox** (Google Cloud GKE Autopilot default at `$0` idle compute, live across Dev and UAT and dark-staged at `0%` traffic on Production), **Bring Your Own Cloud** (Google Cloud or Microsoft Azure with customer KMS and customer-bucket ciphertext residency), and **Local Puppy** (owner silicon).

For `hussh` **One** accounts, the Zero-Knowledge Central Encrypted PKM Mirror stores owner-encrypted ciphertext (`hussh` holds zero decryption keys) so devices, Scope Paid Sharing, and MCP serve standing reads in under `50ms` without waking sleeping pods, while active compute runs inside a single `2 vCPU / 4 GiB` container paired with the shared multi-replica stateless `Sentinel` egress gate. Every placement transition, upgrade, wake, and removal stays strictly accountable to the owner.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/confidential-sandbox-flow-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../../assets/brand/confidential-sandbox-flow-light.png" />
    <img alt="hussh Confidential Sandbox on GKE Autopilot and Google ACE Alignment" src="../../assets/brand/confidential-sandbox-flow-light.png" width="100%" />
  </picture>
</p>

```mermaid
stateDiagram-v2
  [*] --> Unplaced: New account
  Unplaced --> ConfidentialSandbox: Default Confidential Sandbox (GKE Autopilot)
  Unplaced --> Provisioning: Choose BYOC (GCP or Azure)
  Unplaced --> LocalPuppy: Pair Local Puppy
  Provisioning --> ByocActive: Verified direct TLS & custody
  ByocActive --> CutoverGrace: Lossless switch to Confidential Sandbox
  CutoverGrace --> ConfidentialSandbox: 3-day safety window or owner confirm
  ConfidentialSandbox --> Sleeping: 600s idle (compacted checkpoint flush)
  Sleeping --> ConfidentialSandbox: ~3s warm claim or sub-2s standby heal
  ByocActive --> Removed: Explicit owner removal
  ConfidentialSandbox --> Removed: Explicit owner removal
```

## Owner journey

1. **Choose deliberately across 3 placements:** New accounts select among **`hussh` Confidential Sandbox** (Google Cloud default across Dev and UAT), **Bring Your Own Cloud** (Google Cloud or Azure), and **Local Puppy**. Legacy `Shared` is retired on Dev and UAT cutover lanes, and `unknown`, `unplaced`, and `pending` states never collapse into Shared.
2. **Switch without information loss:** Moving from BYOC or legacy placement into Confidential Sandbox exports and verifies the sealed commit log head (with clean-shutdown compacted recovery checkpoint flushes) and preserves a 3-day safety window on the prior cloud.
3. **Wake quietly and read immediately:** One cloud-neutral Zero-Content Wake Coalescer wakes Confidential Sandbox (`ace`), `user_gcp`, and `user_azure` identically (~3s fast path for Circle/goal triggers; 15-minute quiet batching for routine connectors; bounded daily wake caps). Returning clients reuse 12-hour placement-bound sessions across wakes while rendering Chats, Files, and Personal Wiki in `0ms to 150ms` (`<100ms` target) from the device's encrypted IndexedDB replica.
4. **Relay, upgrade, or remove transparently:** Puppy pairs through the Edge Gateway WebSocket relay across both Confidential Sandbox and BYOC placements; BYOC updates require owner approval for the exact release; removal reconciles only deployment-owned resources and warns before cloud-only information loss.

## Trust boundary and limits

> [!IMPORTANT]
> **Distinct Placement States & Hard Sandbox Isolation:** `unknown`, `unplaced`, and `pending` are distinct states that never collapse into Shared. `hussh` Confidential Sandboxes run single-use Google Cloud GKE Autopilot `gVisor`-isolated containers (`1.36.4`, `us-central1`) with zero mounted service-account tokens, stateless Edge Gateway TLS routing, `<2s` Kubernetes pod-termination inspection with automatic dead-standby replacement, compacted shutdown recovery checkpoints, and a multi-replica stateless out-of-sandbox `Sentinel` default-deny egress proxy.

- **Environment progression:** Dev and UAT run `hussh` Confidential Sandbox live (Web and iOS TestFlight). Production runs the Confidential Sandbox cluster and dark stage candidates at `0%` public traffic while `100%` of live Production traffic remains held on the verified serving baseline pending explicit founder cutover sign-off ([#9744](https://github.com/hushh-labs/hushh-research/issues/9744)).
- `Session-only lockdown` in Hosting immediately refuses offline background wakes on private pods.

## Implementation and operation

- [Agent Sandbox microVM pool and Google ACE alignment](../../roadmap/personal-agent/agent-sandbox-microvm-plan.md)
- [Portable Kubernetes manifests](../../../deploy/agent-sandbox/README.md)
- [Private deployment operations](../../operations/hosting/dev-pod-first-light-runbook.md)
- [Deployment standard](../deployment-standard.md)
- [Moving a private agent between clouds](../pod-migration.md)
- [Floci multi-cloud wire verification](../../development/quality/floci-multicloud-wire-verification.md)
- Tracking issues: [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) · [#9511](https://github.com/hushh-labs/hushh-research/issues/9511) · [#9736](https://github.com/hushh-labs/hushh-research/issues/9736) · [#9517](https://github.com/hushh-labs/hushh-research/issues/9517) · [#9370](https://github.com/hushh-labs/hushh-research/issues/9370) · [#5507](https://github.com/hushh-labs/hushh-research/issues/5507)

<details>
<summary><strong>For coding agents: hosting & wake invariants</strong></summary>

- **Runtime classification:** `hosted_ace_runtime()` is `private_pod_runtime() == True` and `owner_cloud_agent() == False`; never blur those predicates (`test_personal_sandbox_harness_parity.py`). Cutover UI gating uses `isPooledSandboxSwitchAvailable()` in `hushh-webapp/lib/one/owner-cloud.ts`.
- **Stateless Edge Gateway & self-heal:** `consent-protocol/hushh_mcp/services/agent_sandbox/edge_gateway_app.py` routes `/u/{hushh_id}/...` HTTP and `WS /u/{hushh_id}/api/one/puppy/relay` passthroughs to the claimed sandbox IP, inspects Kubernetes pod termination in `<2s` (`inspect_pod_termination` -> `SANDBOX_HYDRATION_FAILED`), and automatically replaces dead pre-activation standbys.
- **Shutdown checkpoint & 12h sessions:** `consent-protocol/pod_server.py` flushes a compacted recovery checkpoint (`OwnerRecoveryProjection.recover(log, force_save=True)`) on clean shutdown, and `consent-protocol/hushh_mcp/services/pod_session_authority.py` issues 12-hour `pst1.` placement-bound browser sessions (`SESSION_TTL_SECONDS = 43200`) reused across wakes.
- **Zero-content wake law:** `/api/one/pod/wake/signal` rejects any PII/content/token keys (`ZeroContentViolationError`) and dispatches authenticated OIDC `POST /pod/tick` across `ace`, `user_gcp`, and `user_azure`.
- **Verification:** Run `./bin/hushh protocol floci` (Tier-1.5 multi-cloud storage, KMS custody, and prefix-gateway wire conformance; distinct from live cloud qualification), `test_pod_wake_reachability.py`, `test_stage2a_autonomous_wake_and_quarantine.py`, and `hosting-placement-states.test.tsx`.

</details>
