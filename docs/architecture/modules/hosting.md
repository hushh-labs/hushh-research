# Hosting and lifecycle

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)

Every person runs **One** on the same unified architecture and chooses where their private agent executes:

- **`hussh` Private Sandbox (Managed):** Ready immediately on single-use `gVisor`-isolated containers on Google Cloud GKE Autopilot (`2 vCPU / 4 GiB`, `$0` idle compute after 10 minutes of inactivity). Encrypted at rest, with access controlled and audited. `hussh` operates this environment.
- **Bring Your Own Cloud (BYOC):** Runs **One** inside your own Google Cloud project or Microsoft Azure subscription, with data, keys, and storage in your own account. On Google Cloud, `hussh` keeps an owner-revocable setup and update grant. On Azure, changes need your sign-in.
- **Your Own Computer (`Puppy`):** Connects **One** to a local AI model running on your own laptop or desktop with zero silent cloud fallback.

Standing reads across devices, sharing, and MCP resolve in under `50ms` from the Zero-Knowledge Central Encrypted PKM Mirror (`hussh` holds zero decryption keys) without waking sleeping compute, while active sessions route through a stateless TLS Edge Gateway and an out-of-sandbox multi-replica `Sentinel` egress gate.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/brand/confidential-sandbox-architecture-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../../assets/brand/confidential-sandbox-architecture-light.png" />
    <img alt="hussh Private Sandbox lifecycle: Wake (~3s), Work (Isolated), Sleep ($0 Idle)" src="../../assets/brand/confidential-sandbox-architecture-light.png" width="100%" />
  </picture>
</p>

```mermaid
stateDiagram-v2
  [*] --> Unplaced: New account
  Unplaced --> PrivateSandbox: Managed Sandbox (GKE Autopilot)
  Unplaced --> Provisioning: Bring Your Own Cloud (GCP / Azure)
  Unplaced --> LocalPuppy: Pair Your Computer (Puppy)
  Provisioning --> ByocActive: Direct TLS & custody verified
  ByocActive --> CutoverGrace: Lossless placement switch
  CutoverGrace --> PrivateSandbox: 3-day safety window or confirm
  PrivateSandbox --> Sleeping: 10m idle (compacted checkpoint)
  Sleeping --> PrivateSandbox: ~3s warm claim or fast heal
  ByocActive --> Removed: Explicit owner removal
  PrivateSandbox --> Removed: Explicit owner removal
```

## Isolation and infrastructure names

Use these names in docs, skills, tool descriptions and replies. Each managed agent runs in a `gVisor` container, not a microVM.

| Name | What it is | Status, checked 2026-12-17 |
| --- | --- | --- |
| **`hussh` Private Sandbox** | Our managed agent: one single-use `gVisor` container per person on GKE Autopilot, using GKE Agent Sandbox | Running |
| **`ace` in our code** | The internal key for the Private Sandbox above. It does not mean the agent runs on Google Agent Compute Engine | Running |
| **[Google Agent Compute Engine](https://cloud.google.com/blog/topics/ai-infrastructure/introducing-agent-compute-engine-and-expanded-agent-governance/)** | Google's managed microVM service for agents, with pause and restore | Announced 2026-10-22. Google says preview comes in the coming months. Not used by `hussh` |
| **[Agent Substrate on GKE](https://docs.cloud.google.com/kubernetes-engine/ai-ml/about-agent-substrate)** | Google's open-source runtime that pauses and restores agents, on `gVisor` or microVMs | Needs GKE Standard 1.37 or later. Autopilot and E2 machines are not supported. Not used by `hussh` |
| **Kata microVM (`microvm`, `kata`)** | Runtime classes our manifest renderer accepts | Not deployed or qualified |

## Owner journey

1. **Choose your placement deliberately:** Select **`hussh` Private Sandbox**, **Bring Your Own Cloud** (Google Cloud or Azure), or **Your Own Computer (`Puppy`)**. Unplaced, unknown, and pending states stay distinct and never silently degrade.
2. **Switch clouds without information loss:** Moving between BYOC and Private Sandbox exports and verifies the sealed commit-log head (flushing compacted recovery checkpoints on shutdown) and retains a 3-day safety window on the previous placement.
3. **Wake quietly and read immediately:** A cloud-neutral Zero-Content Wake Coalescer wakes Private Sandbox, GCP BYOC, and Azure BYOC identically (~3s fast path for interactive triggers; 15-minute quiet batching for routine connectors). Returning clients reuse 12-hour placement-bound sessions while rendering Chats, Files, and Personal Wiki in `0ms to 150ms` from the device's encrypted local cache.
4. **Relay, upgrade, or remove transparently:** Puppy pairs through the Edge Gateway WebSocket relay; BYOC updates require owner approval for the exact release; removal cleans up only deployment-owned resources and warns before cloud-only information loss.

## Trust boundary and isolation

> [!IMPORTANT]
> **Zero-Secret Pods and Out-of-Sandbox Egress:** `hussh` Private Sandboxes run single-use `gVisor`-isolated containers on GKE Autopilot (`us-central1`) with zero mounted service-account tokens, stateless Edge Gateway TLS routing, sub-2s dead-standby self-healing, compacted shutdown checkpoints, and a stateless multi-replica `Sentinel` default-deny egress proxy.

- Enabling `Session-only lockdown` in Hosting immediately blocks offline background wakes on private pods.

### Who can read what

State only these claims in product copy, docs, and One's replies.

| Placement | What is protected | What `hussh` can technically reach |
| --- | --- | --- |
| Owner vault (PKM, passphrase or device key) | Sealed with a key only the owner holds | Ciphertext only |
| `hussh` Private Sandbox | Isolated container per person, encrypted at rest, access controlled and audited | The agent's data. The hub wraps the pod data key with a server secret (`hub_aead` by default), the pod identity derives from an operator-held master seed, and model prompts pass in plaintext through `Sentinel` |
| Bring Your Own Cloud on Google Cloud | Data and keys stay in the owner's project | A standing token-creator grant on an admin-class bootstrap account, used for setup and updates. It could grant decrypt or deploy an image running as the pod. The owner can revoke it |
| Bring Your Own Cloud on Azure | Data and keys stay in the owner's subscription | Standing read and restart only; every write needs the owner's sign-in ([Azure BYOC](../byoc-azure.md)) |

Never say "keys only you hold" or "`hussh` cannot read" about the Private Sandbox or Google Cloud BYOC.

## Related references

- [Agent Sandbox plan and Google Agent Compute Engine evaluation](../../roadmap/personal-agent/agent-sandbox-plan.md)
- [Portable Kubernetes manifests](../../../deploy/agent-sandbox/README.md)
- [Private deployment operations](../../operations/hosting/dev-pod-first-light-runbook.md)
- [Deployment standard](../deployment-standard.md)
- [Moving a private agent between clouds](../pod-migration.md)
- [Floci multi-cloud wire verification](../../development/quality/floci-multicloud-wire-verification.md)

<details>
<summary><strong>For coding agents: hosting & wake invariants</strong></summary>

- **Runtime classification:** `hosted_ace_runtime()` is `private_pod_runtime() == True` and `owner_cloud_agent() == False`; never blur those predicates (`test_personal_sandbox_harness_parity.py`). Cutover UI gating uses `isPooledSandboxSwitchAvailable()` in `hushh-webapp/lib/one/owner-cloud.ts`.
- **Stateless Edge Gateway & self-heal:** `consent-protocol/hushh_mcp/services/agent_sandbox/edge_gateway_app.py` routes `/u/{hushh_id}/...` HTTP and `WS /u/{hushh_id}/api/one/puppy/relay` passthroughs to the claimed sandbox IP, inspects Kubernetes pod termination in `<2s` (`inspect_pod_termination` -> `SANDBOX_HYDRATION_FAILED`), and automatically replaces dead pre-activation standbys.
- **Shutdown checkpoint & 12h sessions:** `consent-protocol/pod_server.py` flushes a compacted recovery checkpoint (`OwnerRecoveryProjection.recover(log, force_save=True)`) on clean shutdown, and `consent-protocol/hushh_mcp/services/pod_session_authority.py` issues 12-hour `pst1.` placement-bound browser sessions (`SESSION_TTL_SECONDS = 43200`) reused across wakes.
- **Zero-content wake law:** `/api/one/pod/wake/signal` rejects any PII/content/token keys (`ZeroContentViolationError`) and dispatches authenticated OIDC `POST /pod/tick` across `ace`, `user_gcp`, and `user_azure`.
- **Verification:** Run `./bin/hushh protocol floci`, `test_pod_wake_reachability.py`, `test_stage2a_autonomous_wake_and_quarantine.py`, and `hosting-placement-states.test.tsx`.

</details>
