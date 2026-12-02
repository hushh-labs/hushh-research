<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/hussh-one-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/hussh-one-hero-light.png" />
    <img alt="hussh One: Your agents. Your information." src="docs/assets/brand/hussh-one-hero-light.png" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://one.hussh.si/"><strong>one.hussh.si</strong></a> &middot;
  <a href="docs/README.md">Docs</a> &middot;
  <a href="docs/architecture/system.md">Architecture</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="AGENTS.md">Agents</a> &middot;
  <a href="#community">Community</a> &middot;
  <a href="LICENSE">Apache-2.0</a>
</p>

**hussh** is a sovereign personal agent platform, trusted by design, consent-first by default, and accountable only to you. **One** is your private [Personal Information Agent](docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity) across Web, iOS, and Android: your encryption keys stay on your device, your vault stays private, and every external action requires your explicit consent.

## What One does

- **Encrypted personal vault and memory:** Organize your Personal Knowledge Model, Personal Wiki, and encrypted files unlocked strictly on your own device with sub-150ms local reads.
- **Bounded specialists under one agent:** Coordinate finance (`Kai`), mail, calendar, files, location, live voice, supervised browser, and terminal workflows behind explicit consent scopes.
- **Zero-knowledge sharing and MCP:** Share scoped encrypted slices, single-item Secrets, and consented exports through the Personal Consent Handshake Protocol (`PCHP`) and `@hushh/mcp`.
- **Flexible sovereign hosting:** Run your agent inside **`hussh` Confidential Sandbox** (isolated single-use containers on GKE Autopilot at `$0` idle compute), **Bring Your Own Cloud** (Google Cloud or Microsoft Azure with your own KMS), or **Local Puppy** on your own computer.

## Visual Map

```mermaid
flowchart TB
  device["Your Device<br/>Web · iOS · Android · Vault Keys"]
  control["hussh Control Plane<br/>Identity · PCHP Consent · Wake"]
  edge["Stateless TLS Edge Gateway"]
  runtime["Isolated Agent One Runtime<br/>Confidential Sandbox · BYOC · Local Puppy"]
  storage["Encrypted PKM & Object Store"]
  sentinel["Out-of-Sandbox Sentinel Egress"]
  services["Opted-In Models & Services"]

  device -->|"Signed consent"| control
  device <-->|"Direct TLS"| edge
  edge --> runtime
  control -->|"Zero-content wake"| runtime
  runtime <-->|"Ciphertext only"| storage
  runtime --> sentinel
  sentinel --> services
```

Dive deeper in [System Architecture](docs/architecture/system.md), [Hosting and Confidential Sandbox](docs/architecture/modules/hosting.md), and the [12-module architecture atlas](docs/architecture/README.md#modules).

## Quick start

```bash
git clone https://github.com/hushh-labs/hushh-research.git
cd hushh-research
./bin/hushh bootstrap
./bin/hushh doctor --mode local
```

Start each local service in its own terminal:

```bash
./bin/hushh proxy --mode local
./bin/hushh backend --mode local --reload
./bin/hushh web --mode local
```

See [Getting started](docs/development/guides/getting-started.md) for prerequisites, [environments](docs/operations/environments.md) for profiles, and [consent-protocol](consent-protocol/README.md) for standalone backend development.

## Repository map

| Directory | Purpose |
| --- | --- |
| [hushh-webapp](hushh-webapp) | Next.js 16, React 19, and Capacitor app for Web, iOS, and Android |
| [consent-protocol](consent-protocol) | FastAPI runtime, PCHP consent protocol, encrypted PKM, Google ADK agents, and MCP server |
| [deploy/agent-sandbox](deploy/agent-sandbox/README.md) | Portable `kubernetes-sigs/agent-sandbox` manifests, warm pool, Sentinel proxy, and network policies |
| [packages](packages) | Shared packages and external developer integrations (`@hushh/mcp`) |
| [docs](docs/README.md) | Product, architecture, development, operations, and roadmap documentation |
| [.agents](.agents/README.md) | Portable coding-agent instructions, skills, workflows, and verification gates |

## Community

- **Join the community:** Connect with builders and users in our [Community chat](https://discord.gg/fd38enfsH5).
- **Contribute:** Read the [Contributor guide](contributing.md) and [Testing guide](TESTING.md) to open your first pull request.
- **Issues and feedback:** File bugs, architecture questions, and proposals in [GitHub Issues](https://github.com/hushh-labs/hushh-research/issues).
- **License:** First-party code is open source under [Apache-2.0](LICENSE).

## Working with coding agents

Human clarity leads every page in this repository, while machine-readable operating contracts, invariants, and verification commands live in [AGENTS.md](AGENTS.md), [llms.txt](llms.txt), and collapsible `For coding agents` sections across the docs.

<details>
<summary><strong>For coding agents: entrypoint and verification gates</strong></summary>

1. Read [AGENTS.md](AGENTS.md) and [`.agents/instructions.md`](.agents/instructions.md) first; they form the portable operating contract inherited by every coding agent.
2. Read [llms.txt](llms.txt) for a one-hop index of canonical architecture, contract, and operations docs.
3. Route recurring workflows through [`.agents/README.md`](.agents/README.md) and `./bin/hushh agents route-task <workflow-id>`.
4. Never create vendor-specific agent trees (`.claude`, `.codex`, `.qwen`) or duplicate instruction copies.
5. Sign commits with `git commit -s` and run `./bin/hushh docs verify` and affected package checks before pushing. Merging never deploys automatically.

</details>
