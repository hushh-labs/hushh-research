<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/hussh-one-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/hussh-one-hero-light.svg" />
    <img alt="hussh Private Agent One" src="docs/assets/brand/hussh-one-hero-light.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://one.hussh.si/"><img src="https://img.shields.io/badge/Platform-one.hussh.si-171410?style=flat-square&labelColor=0A0908" alt="hussh One Platform"/></a>
  <a href="https://github.com/hushh-labs/hushh-research/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-8A672B?style=flat-square&labelColor=0A0908" alt="Apache 2.0 License"/></a>
  <a href="docs/architecture/system.md"><img src="https://img.shields.io/badge/Stack-Google_ADK_%C2%B7_GKE_%C2%B7_MCP_%C2%B7_A2A-2D261C?style=flat-square&labelColor=0A0908" alt="Google ADK, GKE, MCP, A2A"/></a>
  <a href="https://discord.gg/fd38enfsH5"><img src="https://img.shields.io/badge/Community-Discord-171410?style=flat-square&labelColor=0A0908&logo=discord&logoColor=D3AF6E" alt="Discord Community"/></a>
</p>

<p align="center">
  <a href="docs/product/README.md">Product</a> &middot;
  <a href="docs/README.md">Documentation Atlas</a> &middot;
  <a href="docs/architecture/system.md">System Architecture</a> &middot;
  <a href="docs/architecture/modules/hosting.md">Confidential Sandbox</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="AGENTS.md">Coding Agents</a>
</p>

> [!IMPORTANT]
> **hussh is your personal agent platform for the digital world: trusted by design, consent-first by default, and accountable only to you.**
> `hussh` is the platform and trust infrastructure; **One** is your private agent. Every design decision follows the [Personal Data Agent identity](docs/product/principles/agent-ontology.md#personal-data-agent-founder-identity): duty of care, discretion, explicit consent, and your information as your private capital.

**One** helps you remember, organize, and act across Web, iOS, and Android. Connect the services you choose, keep your sovereign Vault encrypted with owner-held keys on your own device, and choose where your agent runs: **`hussh` Confidential Sandbox** (isolated single-use GKE pods at `$0` idle compute), **Bring Your Own Cloud** (Google Cloud or Microsoft Azure), or **Local Puppy** on your own computer.

## Visual Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/architecture-topology-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/architecture-topology-light.svg" />
    <img alt="hussh One Three-Layer Sovereign Architecture Topology" src="docs/assets/brand/architecture-topology-light.svg" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  accTitle: hussh One trust boundaries and sovereign runtime placements
  accDescr: The owner device holds the Master Vault Key and reads passively from an encrypted local replica while active turns route over admitted TLS through the stateless Edge Gateway into isolated single-container agent runtimes behind an out-of-sandbox Sentinel egress gate.

  subgraph OwnerDevice["Owner Device (Web · iOS · Android)"]
    app["One App<br/>Master Vault Key never leaves device"]
    replica["Encrypted IndexedDB Replica<br/>0ms to 150ms Passive Reads"]
    puppy["Local Puppy<br/>Owner silicon model relay"]
  end

  subgraph PlatformRing["Zero-Knowledge Platform Ring"]
    hub["Control Plane<br/>id.hussh.si · PCHP Consent · Wake"]
    edge["Stateless TLS Edge Gateway<br/>12h Session · sub-2s Self-Heal"]
    mirror["Encrypted PKM Mirror<br/>AES-256-GCM · sub-50ms Sync"]
  end

  subgraph Runtimes["Single-Container Sovereign Runtime (2 vCPU / 4 GiB)"]
    sandbox["hussh Confidential Sandbox<br/>GKE Autopilot · Dev & UAT Live · Prod 0% Dark Stage"]
    byoc["Owner Cloud Pod (BYOC)<br/>Google Cloud or Microsoft Azure"]
  end

  subgraph Egress["Out-of-Sandbox Egress & Services"]
    sentinel["Stateless Multi-Replica Sentinel Gate<br/>IP-Bound HMAC Leases · Zero-Secret Pods"]
    connectors["Opted-In Services & AI<br/>Vertex AI · Mail · Calendar · Drive · Plaid · MCP"]
  end

  app --> replica
  replica <--> mirror
  app -->|Signed coordination| hub
  app <-->|Direct admitted TLS| edge
  edge --> sandbox
  edge --> byoc
  hub -->|Zero-content wake| sandbox
  hub -->|Zero-content wake| byoc
  edge <-->|Private WebSocket relay| puppy
  sandbox <--> mirror
  byoc <--> mirror
  sandbox --> sentinel
  byoc --> sentinel
  sentinel --> connectors
```

Explore the [system overview](docs/architecture/system.md), the [hosting and Confidential Sandbox boundary](docs/architecture/modules/hosting.md), and the [12-module architecture atlas](docs/architecture/README.md#modules).

## Platform capabilities and live maturity

| Capability | Status | What a person gets and where the boundary sits |
| --- | --- | --- |
| **One & Specialist Agents** | `Live` | Root Google ADK agent coordinating finance (`Kai`), mail, calendar, files, location, browser, voice, and sharing under explicit consent gates. |
| **Zero-Knowledge Personal Vault** | `Live` | Client-side encrypted personal capital unlocked strictly on the owner device; the Master Vault Key never leaves device memory. |
| **hussh Confidential Sandbox (GKE)** | `Live (Dev & UAT)` · `Dark Staging (Prod)` | Single-use gVisor-isolated GKE Autopilot pods (`2 vCPU / 4 GiB`, `$0` idle compute after 10 minutes), stateless TLS Edge Gateway, and multi-replica stateless Sentinel egress mediation across Dev, UAT (Web + iOS TestFlight), and `0%`-traffic Production dark staging. |
| **Owner-Cloud Pods (GCP & Azure BYOC)** | `Live` | Dedicated private agent inside your own Google Cloud project or Azure subscription with customer KMS custody and owner-approved upgrades. |
| **Local Puppy Relay** | `Live` | Run a supported local model on your own computer bound privately to your Confidential Sandbox or BYOC pod with zero silent cloud fallback. |
| **Unified Information Exchange & MCP** | `Live` | Zero-knowledge recipient-sealed exports, single-item Secrets sharing, paid escrow settlement, and `@hushh/mcp` without standalone Drive workers. |
| **Files, Memory & Personal Wiki** | `Live` | Encrypted file library (`4 MiB` incremental CAS chunks), owner-private Personal Wiki, and sub-150ms encrypted local read-through caching. |
| **Supervised Browser & Terminal** | `Preview` | Owner-supervised Chromium and bounded sandbox Terminal with live takeover, model-observation suppression during logins, and immediate stop controls. |

Review the [private-agent north star](docs/product/principles/private-agent-requirements.md) for custody, recovery, revocation, and erasure requirements, and [operational acceptance](docs/operations/acceptance/private-agents.md) for how source capabilities separate from live rollout acceptance.

## Quick start

```bash
git clone https://github.com/hushh-labs/hushh-research.git
cd hushh-research
./bin/hushh bootstrap
./bin/hushh doctor --mode local
```

Run each local runtime component in its own terminal:

```bash
./bin/hushh proxy --mode local
./bin/hushh backend --mode local --reload
./bin/hushh web --mode local
```

See [Getting started](docs/development/guides/getting-started.md) for prerequisites, [environment profiles](docs/operations/environments.md) for backend selection, and the [standalone protocol workflow](consent-protocol/README.md) for backend-only development.

## Repository map

| Home | Responsibility |
| --- | --- |
| [hushh-webapp](hushh-webapp) | Next.js 16, React 19, and Capacitor application for Web, iOS, and Android |
| [consent-protocol](consent-protocol) | FastAPI runtime, PCHP consent protocol, encrypted PKM, Google ADK agents, and MCP server |
| [deploy/agent-sandbox](deploy/agent-sandbox/README.md) | Portable `kubernetes-sigs/agent-sandbox` manifests, warm pool, Sentinel proxy, and network policies |
| [packages](packages) | Shared packages and external developer integrations (`@hushh/mcp`) |
| [docs](docs/README.md) | Five-pillar human and technical documentation atlas across 12 architecture modules |
| [.agents](.agents/README.md) | Portable coding-agent instructions, skills, workflows, subagents, and evaluations |

## Navigate by audience

| Audience | Recommended starting path |
| --- | --- |
| **Product & partners** | [Product overview](docs/product/README.md) · [Capabilities](docs/product/capabilities.md) · [System architecture](docs/architecture/system.md) |
| **Cloud & sandbox engineers** | [Hosting & Confidential Sandbox](docs/architecture/modules/hosting.md) · [Agent Sandbox MicroVM plan](docs/roadmap/personal-agent/agent-sandbox-microvm-plan.md) · [Portable manifests](deploy/agent-sandbox/README.md) |
| **Contributors** | [Contributor guide](contributing.md) · [Repository map](docs/development/repository-map.md) · [Testing guide](TESTING.md) |
| **Operators** | [Operations hub](docs/operations/README.md) · [CI & release governance](docs/operations/releases/ci.md) · [Environments](docs/operations/environments.md) |
| **Coding agents** | [AGENTS.md](AGENTS.md) · [llms.txt](llms.txt) · [`.agents` framework](.agents/README.md) |

## Working with coding agents

This repository is engineered to serve humans and coding agents with equal rigor: human clarity comes first on every page, while exact contracts, invariants, and verification commands live in [AGENTS.md](AGENTS.md), [llms.txt](llms.txt), and collapsible `For coding agents` drawers across the documentation atlas.

<details>
<summary><strong>For coding agents: one-hop entrypoint and mandatory gates</strong></summary>

1. Read [AGENTS.md](AGENTS.md) and [`.agents/instructions.md`](.agents/instructions.md) first; they are the single portable operating contract inherited by every coding agent.
2. Read [llms.txt](llms.txt) for a one-hop machine discovery index of canonical architecture, contract, and operations docs.
3. Route recurring engineering workflows through [`.agents/README.md`](.agents/README.md) and `./bin/hushh agents route-task <workflow-id>`.
4. Never create vendor-specific agent trees (`.claude`, `.codex`, `.qwen`) or duplicate instruction copies.
5. Sign commits with `git commit -s` and pass local pre-PR checks (`./bin/hushh docs verify` and affected package gates) before pushing. Merging to `dev`, `uat`, or `main` never deploys automatically.

</details>

First-party code is licensed under [Apache-2.0](LICENSE).
