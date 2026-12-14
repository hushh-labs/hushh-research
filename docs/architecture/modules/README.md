# Architecture modules

[Architecture](../README.md#modules) · [System overview](../system.md) · [Documentation](../../README.md)

Every subsystem of **`hussh` One** has one dedicated module page explaining its owner journey, trust boundaries, and coding-agent contracts.

## Visual Context

The [system overview](../system.md) owns the end-to-end sovereign system topology; open any module below for its focused subsystem diagram and contracts.

## Twelve subsystem modules

| Module | Scope |
| --- | --- |
| [App and native clients](clients.md) | Web, iOS, and Android shell, local vault unlock, and encrypted local read replica |
| [One and specialists](one.md) | Root Google ADK agent tree, bounded delegation, and external-read quarantine |
| [Identity, vault and consent](identity.md) | `id.hussh.ai` identity proof, client Master Vault Key custody, and revocable PCHP grants |
| [Memory and PKM](memory.md) | Owner-private agent memory, Personal Wiki, and encrypted PKM authority |
| [Files and documents](files.md) | Encrypted personal document library (`4 MiB` CAS chunks) and bounded processing workflows |
| [Connected services](connections.md) | Multi-account OAuth and MCP connectors behind stateless multi-replica Sentinel egress |
| [Sharing and MCP](sharing.md) | Unified Zero-Knowledge Information Exchange, single-item Secrets sharing, escrow, and `@hushh/mcp` |
| [Hosting and lifecycle](hosting.md) | Single-container `hussh` Confidential Sandbox (GKE Autopilot), BYOC (GCP/Azure), and Local Puppy |
| [Browser](browser.md) | Owner-supervised Chromium with direct takeover, saved Secrets login leases, and immediate stop |
| [Puppy](puppy.md) | End-to-end sealed local-computer model relay via Edge Gateway WebSocket |
| [Finance specialist](finance.md) | `Kai` financial analysis, provenance guarantees, and explicit degraded-state reporting |
| [Delivery and operations](delivery.md) | Exact-SHA validation, Merge Queue admission, and explicit release governance |

<details>
<summary><strong>For coding agents: module ownership discipline</strong></summary>

- Read the owning module page here before changing cross-surface APIs, storage schemas, trust boundaries, or deployment topology.
- Keep module pages concise: human clarity and a vertical Mermaid diagram at the top, implementation seams and verification commands inside the bottom `For coding agents` drawer.

</details>
