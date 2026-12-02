# How Private Agent One works

[Architecture](README.md) · [Product principles](../product/principles/README.md) · [Documentation](../README.md)

The clients provide one experience across Web, iOS, and Android on `one.hussh.si`. The zero-knowledge control plane coordinates identity, consent, placement, and releases without ever seeing plaintext personal information. **One** executes inside an isolated single-container sovereign runtime, calling bounded specialist tools rather than granting a model unrestricted access to accounts or storage.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/brand/architecture-topology-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/brand/architecture-topology-light.png" />
    <img alt="hussh One Three-Layer Sovereign Architecture Topology" src="../assets/brand/architecture-topology-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  client["Web and native clients (one.hussh.si)"]
  localCache["Encrypted IndexedDB Replica<br/>0ms to 150ms Passive Reads"]
  control["Zero-Knowledge Control Plane<br/>Identity, PCHP Consent, Wake Doorbell, Releases"]
  edge["Stateless TLS Edge Gateway<br/>sub-2s Self-Heal & 12h Session"]
  private["Single-Container Sovereign Agent One Pod<br/>Confidential Sandbox (Dev & UAT Live · Prod 0% Dark) · BYOC · Local Puppy"]
  model["Verified model connection"]
  pkm["Zero-Knowledge Central Encrypted PKM Mirror<br/>Sub-50ms Sync, Scope Paid Sharing & MCP at $0 Wake Cost"]
  storage["Owner encrypted storage and recovery"]
  sentinel["Stateless Multi-Replica Sentinel Egress Gate + HMAC Audit<br/>Out-of-Sandbox Company Key Mediation"]
  services["Consented connected services"]
  client --> control
  client --> localCache
  localCache <--> pkm
  client <-->|Admitted 12h session| edge
  edge --> private
  control -->|Signed coordination| private
  private --> model
  control --> pkm
  private <-->|Encrypted PKM commits| pkm
  private --> storage
  private --> sentinel
  sentinel --> services
```

## Responsibilities

| Component | Owns | Does not establish |
| --- | --- | --- |
| App and native shell | Interaction on `one.hussh.si`, local unlock, `0ms to 150ms` (`<100ms` target) encrypted IndexedDB read replica, approved encryption, review | Authority merely because a control is visible |
| Zero-knowledge control plane | Identity (`id.hussh.si` / `id.hussh.ai`), placement, PCHP consent grants, zero-content wake doorbells, marketplace settlement, and releases | Permission to read any owner's plaintext |
| Zero-Knowledge Central Encrypted PKM Mirror | Durable owner-encrypted ciphertext for `hussh` One accounts (`<50ms` cross-device sync, scoped MCP exports, and Scope Paid Sharing without waking sleeping pods; customer-bucket isolation reserved for BYOC) | Any `hussh`-held vault decryption key |
| Single-container sovereign runtime | `One` and bounded specialists (`Kai`, `Nav`, Mail, Calendar, Drive, Files, Browser, Scheduled Tasks, Live Voice) inside a single `2 vCPU / 4 GiB` container (`$0/hr` asleep) across Confidential Sandbox, BYOC, and Local Puppy | New authority from a model's request or shared-hub fallback for sovereign pod state |
| Stateless multi-replica Sentinel egress gate | Out-of-sandbox destination allowlisting, tamper-evident HMAC audit logs, and stateless injection of `hussh` operator secrets (Google Web OAuth, Plaid, market information, and model keys) outside user pods | Storage of user tokens or plaintext payloads |
| Delivery tooling | Exact-source validation, digest-verified TestFlight signing inputs, `YY.M.N` release control, and explicit environment promotion | Automatic deployment when source merges |

## A turn through the system

The client establishes its owner and current account authority and unlocks the vault in volatile device memory when required. Passive UI reads (Chats sidebar, Rolling Main Chat, Files, and Personal Wiki) render immediately in `0ms to 150ms` (`<100ms` target) from the device's owner-scoped encrypted IndexedDB replica across reload and idle lock without blocking behind a waking sandbox. Active turns route over 12-hour placement-bound sessions through the stateless TLS Edge Gateway while sandboxes pre-warm silently in the background. **One** uses its Google ADK agent tree to select a specialist or tool. That tool validates the operation's consent, owner binding, and current state. Consequential effects require explicit review; uncertain outcomes reconcile rather than replay.

The [runtime view](views/runtime.md) details composition. The [information boundaries](views/information-boundary.md) distinguish encrypted memory, operational metadata, and provider processing. The [deployment view](views/deployment.md) and [hosting module](modules/hosting.md) explain cloud placement.

## Live rollout truth and availability

The root agent is **One**; **Kai** is its finance specialist. Some implementation identifiers retain Kai-era names for backward compatibility and do not define a second top-level product.

- **Development & UAT (Live):** `hussh` Confidential Sandbox runs live on GKE Autopilot (`1.36.4`, `us-central1`) across Dev and UAT (Web and iOS TestFlight) alongside **Bring Your Own Cloud** (Google Cloud / Azure) and **Local Puppy**, with legacy `Shared` retired on Dev and UAT cutover lanes.
- **Production (`0%` Dark Staging + Untouched Live Baseline):** The Production GKE Autopilot Confidential Sandbox cluster, multi-replica stateless `Sentinel` gate, and isolated stage candidates run dark at `0%` public traffic while `100%` of live Production traffic remains on the verified serving baseline pending explicit founder cutover sign-off (`0% -> 10% canary -> 100%`).
- **Capability admission:** Browser and Local Puppy require their own installed acceptance. Read [capability availability](../product/capabilities.md) before interpreting any source diagram as an installed-owner rollout promise.

<details>
<summary><strong>For coding agents: system boundaries, seams, and tracking tracks</strong></summary>

- **Read vs compute plane:** Passive reads hydrate from `hushh-owner-ui-cache` (AES-256-GCM IndexedDB) and the Zero-Knowledge Central Encrypted PKM Mirror (`get_encrypted_scoped_export`), while active turns traverse `pst1.` 12-hour placement sessions via `edge_gateway_app.py`.
- **Single-container runtime invariant:** Every `hussh` Confidential Sandbox pod runs `1` container (`2 vCPU / 4 GiB`, zero mounted service-account tokens, out-of-sandbox `Sentinel` company-key mediation).
- **Related tracking issues:** [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) · [#9511](https://github.com/hushh-labs/hushh-research/issues/9511) · [#9736](https://github.com/hushh-labs/hushh-research/issues/9736) · [#9517](https://github.com/hushh-labs/hushh-research/issues/9517) · [#9370](https://github.com/hushh-labs/hushh-research/issues/9370) · [#5507](https://github.com/hushh-labs/hushh-research/issues/5507).
- **Verification:** Run `./bin/hushh docs verify` after any system topology edit.

</details>
