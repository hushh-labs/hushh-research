# Architecture

[Documentation](../README.md)

Start with [how the system works](system.md), then jump directly to the module that owns your question. Every subsystem below leads with clear trust boundaries and diagrams before linking to deep coding-agent contracts.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/brand/one-how-it-works-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/brand/one-how-it-works-light.png" />
    <img alt="How hussh One protects your information across Your Device, Isolated Agent One, and Approved Services" src="../assets/brand/one-how-it-works-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  clients["Owner Devices<br/>Web · iOS · Android · Local Replica"]
  control["hussh Control Plane<br/>Identity · Consent · Placement"]
  edge["Stateless TLS Edge Gateway"]
  runtime["Unified Sovereign Agent Runtime<br/>Confidential Sandbox · BYOC · Local Puppy"]
  one["One & Specialists<br/>Kai · Mail · Files · Browser · Terminal · Voice"]
  information["Encrypted Per-Owner Namespace<br/>PKM Mirror · Wiki · Chat · Files"]
  services["Sentinel Egress & Connected Services"]

  clients --> control
  clients <--> edge
  edge --> runtime
  control --> runtime
  runtime --> one
  one <--> information
  one --> services
```

## Modules

| Module | Purpose |
| --- | --- |
| [App and native clients](modules/clients.md) | Unified Web, iOS, and Android experience with local vault unlock, encrypted IndexedDB read replica (`0ms to 150ms`), and reviewed actions |
| [One and specialists](modules/one.md) | Root Google ADK agent coordinating bounded specialists (`Kai`, Mail, Calendar, Files, Browser, Voice, Sharing) under explicit consent |
| [Identity, vault and consent](modules/identity.md) | Strict separation between identity proof (`id.hussh.ai`), client key custody, and revocable consent tokens |
| [Memory and PKM](modules/memory.md) | Owner-private agent memory, encrypted Personal Wiki, and Zero-Knowledge Central Encrypted PKM Mirror |
| [Files and documents](modules/files.md) | Encrypted file explorer (`4 MiB` incremental CAS chunks) and bounded document workflows with separate processing approval |
| [Connected services](modules/connections.md) | Multi-account OAuth and MCP connections mediated via stateless multi-replica Sentinel egress with prompt-injection quarantine |
| [Sharing and MCP](modules/sharing.md) | Unified Zero-Knowledge Information Exchange, single-item Secrets sharing, paid escrow settlement, and `@hushh/mcp` |
| [Hosting and lifecycle](modules/hosting.md) | Single-container sovereign runtime (`2 vCPU / 4 GiB`, `$0` idle) across `hussh` Confidential Sandbox (GKE Autopilot), Bring Your Own Cloud (GCP/Azure), and Local Puppy |
| [Browser](modules/browser.md) | Owner-supervised Chromium inside a qualified sandbox with direct takeover, saved Secrets login leases, and immediate stop controls |
| [Puppy](modules/puppy.md) | Trusted local-computer model relay bound to an owner's BYOC pod or `hussh` Confidential Sandbox Edge Gateway relay |
| [Finance specialist](modules/finance.md) | `Kai` financial analysis under One's task authority with explicit provenance and transparent degraded states |
| [Delivery and operations](modules/delivery.md) | Exact-SHA validation, Merge Queue admission, and explicit environment promotion |

## Detailed views and references

- [System and runtime views](views/README.md): composition, execution, hosting, and information boundaries.
- [Private-agent requirements](../product/principles/private-agent-requirements.md): custody, recovery, revocation, and erasure guarantees.
- [Repository orientation](../development/repository-map.md): locate the implementing packages.
- [Engineering architecture principles](engineering-principles.md): concrete module and ownership rules.
- [Implementation references](../development/references.md): API, routes, persistence, and specialist contracts.
- [Roadmap](../roadmap/README.md): active architecture proposals and research tracks.

## Further reading

- [AI Reference](ai/README.md)
- [API Contracts](../development/contracts/api-contracts.md)
- [Back navigation graph](../development/contracts/back-navigation-graph.generated.md)
- [Bring your own AI: the person's own model key on their own agent](bring-your-own-ai.md)
- [The private agent in the person's own Azure subscription](byoc-azure.md)
- [Cache Coherence Reference](../development/contracts/cache-coherence.md)
- [CRD And Financial Verification API](crd-scraping-api.md)
- [Information Model Governance](data-model-governance.md)
- [Information Provenance Ledger](data-provenance-ledger.md)
- [The deployment standard](deployment-standard.md)
- [ADR: WorkOS Enterprise SSO Integration](enterprise-sso-workos-adr.md)
- [hussh Kai Index](finance/README.md)
- [Frontend Native Surface Map](../development/contracts/frontend-native-surface-map.md)
- [ADR: Proposed hosted Confidential Space memory runtime and key custody](hosted-confidential-memory-custody-adr.md)
- [Proposed private managed tier: private, always on, resumable, operator cannot read](private-managed-tier-design.md)
- [hussh Research: HushhTech UAT Client Disposition Matrix](hushh-tech-uat-client-disposition-matrix.md)
- [HushhTech UAT Client](hushh-tech-uat-client.md)
- [hussh IAM Reference](identity/README.md)
- [Serialized Interaction Runtime](interaction-runtime.md)
- [Interface-to-agent routing: what actually reaches an agent](interface-to-agent-routing.md)
- [Live Memory source journal backend contract](live-memory-journal-backend-contract.md)
- [Live Memory P0 acceptance stories and evidence](live-memory-p0-acceptance-stories.md)
- [Live Memory source admission contract](live-memory-source-contract.md)
- [ADR: Continuous living memory and an owner-controlled always-on runtime](living-memory-freshness-adr.md)
- [Loading Policy (App-Wide)](loading-policy.md)
- [Memory workspace and private-analysis boundary](memory-workspace.md)
- [Modules](modules/README.md)
- [hussh One Index](one/README.md)
- [One Location Agent](one-location-agent.md)
- [One Location Place Taxonomy](one-location-place-taxonomy.md)
- [Paid-answer UAT provider review, 13 October 2026](paid-answer-provider-review-2026-10-13.md)
- [Personal Gmail Information Requests](personal-gmail-information-requests.md)
- [PKM Cutover Runbook](pkm-cutover-runbook.md)
- [ADR: PKM Storage and JSONB Boundaries](pkm-storage-adr.md)
- [The pod information door: how a keyless pod reads a DB-backed specialist](pod-data-door.md)
- [Moving a private agent between clouds](pod-migration.md)
- [Personal World Model and the Preference Subscription Fabric](preference-subscription-fabric.md)
- [Private Agent One: plan of record](private-agent-one-plan-of-record.md)
- [Public Profile Discovery and One-time PKM Claim](public-profile-discovery.md)
- [Request scope recovery evidence, 13 October 2026](request-scope-recovery-2026-10-13.md)
- [Route Contracts](../development/contracts/route-contracts.md)
- [Runtime DB Fact Sheet (Sanitized)](runtime-db-fact-sheet.md)
- [Runtime Topology Maintenance](runtime-topology-maintenance.md)
- [Schema Migration Discipline (Expand/Contract)](schema-migration-discipline.md)
- [UI contracts: Back and Search contribution scaffold](../development/contracts/ui-contract-contributor-guide.md)
- [Architecture and shared explanations](wiki-architecture-parity.md)

<details>
<summary><strong>For coding agents: architecture verification & boundary rules</strong></summary>

- Always inspect the owning module page (`docs/architecture/modules/*.md`) before modifying cross-surface contracts, trust boundaries, or storage schemas.
- **Read Plane vs Compute Plane:** Passive UI reads hydrate from the owner-scoped encrypted IndexedDB replica (`hushh-webapp/lib/storage/encrypted-owner-ui-cache.ts`, `hushh-webapp/lib/files/files-cache.ts`, `hushh-webapp/lib/agent/agent-chat-history-cache.ts`) while sandboxes pre-warm silently behind the Edge Gateway.
- **Active tracking tracks:** [Agent Sandbox plan](../roadmap/personal-agent/agent-sandbox-plan.md) · [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) · [#9511](https://github.com/hushh-labs/hushh-research/issues/9511) · [#9736](https://github.com/hushh-labs/hushh-research/issues/9736) · [#9517](https://github.com/hushh-labs/hushh-research/issues/9517) · [#9370](https://github.com/hushh-labs/hushh-research/issues/9370) · [#5507](https://github.com/hushh-labs/hushh-research/issues/5507).
- Verify Mermaid changes and links locally via `./bin/hushh docs verify`.

</details>
