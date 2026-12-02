# Architecture modules

[Architecture](../README.md#modules) · [System overview](../system.md) · [Documentation](../../README.md)

Every subsystem of **`hussh` One** has one dedicated module page explaining its owner journey, trust boundaries, live environment status, and coding-agent verification contracts.

## Visual Context

The [system overview](../system.md) owns the end-to-end three-layer sovereign topology; open any module below for its focused subsystem diagram and invariants.

## Twelve subsystem modules

| Module | Status | Scope |
| --- | --- | --- |
| [App and native clients](clients.md) | `Live` | Web, iOS, and Android shell, local vault unlock, and `<100ms` encrypted local read replica |
| [One and specialists](one.md) | `Live` | Root Google ADK agent tree, bounded delegation, and 6-surface external-read quarantine |
| [Identity, vault and consent](identity.md) | `Live` | `id.hussh.si` identity proof, client Master Vault Key custody, and revocable PCHP grants |
| [Memory and PKM](memory.md) | `Live` | Owner-private agent memory, Personal Wiki (Dev & UAT live), and encrypted PKM authority |
| [Files and documents](files.md) | `Live` | Encrypted personal document library (`4 MiB` CAS chunks) and bounded processing workflows |
| [Connected services](connections.md) | `Live` | Multi-account OAuth and MCP connectors behind stateless multi-replica Sentinel egress |
| [Sharing and MCP](sharing.md) | `Live` | Unified Zero-Knowledge Information Exchange, single-item Secrets sharing, escrow, and `@hushh/mcp` |
| [Hosting and lifecycle](hosting.md) | `Live (Dev & UAT)` · `Dark Staging (Prod)` | Single-container `hussh` Confidential Sandbox (GKE Autopilot), BYOC (GCP/Azure), and Local Puppy |
| [Browser](browser.md) | `Preview` | Supervised Chromium with owner takeover, saved Secrets login leases, and immediate stop |
| [Puppy](puppy.md) | `Live` | End-to-end sealed local-computer model relay via Edge Gateway WebSocket |
| [Finance specialist](finance.md) | `Live` | `Kai` financial analysis, provenance guarantees, and explicit degraded-state reporting |
| [Delivery and operations](delivery.md) | `Live` | Exact-SHA CI, Merge Queue admission, `YY.M.N` release control, and separate environment deploys |

<details>
<summary><strong>For coding agents: module ownership discipline</strong></summary>

- Read the owning module page here before changing cross-surface APIs, storage schemas, trust boundaries, or deployment topology.
- Keep module pages concise (Hybrid Tiered: human clarity and Mermaid visual map at the top, implementation seams and test commands inside the bottom `For coding agents` drawer).

</details>
