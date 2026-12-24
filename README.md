<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/hussh-one-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/hussh-one-hero-light.png" />
    <img alt="hussh One: Your private AI. Your information." src="docs/assets/brand/hussh-one-hero-light.png" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://one.hussh.si/"><strong>one.hussh.si</strong></a> &middot;
  <a href="#what-one-puts-in-your-hands">Overview</a> &middot;
  <a href="#how-it-protects-your-information">How It Works</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="docs/README.md">Docs</a> &middot;
  <a href="#community">Community</a> &middot;
  <a href="LICENSE">Apache-2.0</a>
</p>

Most AI tools ask you to hand over your emails, calendar, finances, and documents to servers you do not control. **`hussh`** flips that model: your personal vault is encrypted with a key only you hold, you choose where your agent runs, and **One** is your private [Personal Information Agent](docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity) across Web, iOS, and Android that works strictly for you.

## What One puts in your hands

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/one-product-ecosystem-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/one-product-ecosystem-light.png" />
    <img alt="What hussh One puts in your hands: Personal Vault, One and Specialists, Explicit Consent, Sovereign Compute" src="docs/assets/brand/one-product-ecosystem-light.png" width="100%" />
  </picture>
</p>

- **A Private Vault Only You Can Unlock:** Your notes, documents, and personal memory are encrypted on your device before anything reaches cloud storage. Not even `hussh` holds your decryption key.
- **One Agent, Focused Specialists:** Ask **One** to organize email and calendar, search encrypted files, analyze your finances (through **Kai**, One's finance specialist), browse the web under your supervision, or talk hands-free with live voice.
- **Share by Explicit Consent, Never by Default:** Whenever you want to share one receipt, one financial summary, or one specific slice of context with a person, advisor, or external AI tool (using our consent protocol `PCHP` and `@hushh/mcp`), you approve the exact scope and can revoke it anytime.
- **Run Your Agent Wherever You Trust Most:** Choose between managed single-use cloud sandboxes, your own cloud account, or your own computer.

## Choose where your agent runs

Every person starts with the same private app on Web, iOS, or Android and chooses where **One** executes:

1. **`hussh` Private Sandbox (Managed, `$0` idle):** Ready in seconds on isolated single-use Google Cloud containers (`2 vCPU / 4 GiB`), encrypted at rest, with access controlled and audited. Your sandbox wakes on demand, wipes local scratch when done, and retires after 10 minutes of inactivity. `hussh` operates this environment and can technically reach the agent's data there; your vault stays sealed with your own key.
2. **Bring Your Own Cloud (BYOC):** Deploy **One** inside your own Google Cloud project or Microsoft Azure subscription, with data and keys stored in your account. On Google Cloud, `hussh` keeps setup and update access so it can run your agent, and you can revoke it any time. On Azure, changes need your sign-in.
3. **Your Own Computer (`Puppy`):** Connect **One** to a local AI model running right on your laptop or desktop so prompts stay on your personal hardware with zero silent cloud fallback.

## Visual Map

<a id="how-it-protects-your-information"></a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/one-how-it-works-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/one-how-it-works-light.png" />
    <img alt="How hussh One protects your information across Your Device, Isolated Agent One, and Approved Services" src="docs/assets/brand/one-how-it-works-light.png" width="100%" />
  </picture>
</p>

```mermaid
flowchart TB
  device["Your Device<br/>Web · iOS · Android · Vault Keys"]
  control["hussh Control Plane<br/>Identity · Consent · Wake"]
  edge["Stateless TLS Edge Gateway"]
  runtime["Isolated Agent One Runtime<br/>Managed Sandbox · Your Cloud · Your Computer"]
  storage["Encrypted Personal Storage"]
  sentinel["Out-of-Sandbox Sentinel Proxy"]
  services["Only Services You Approve"]

  device -->|"Signed consent"| control
  device <-->|"Direct encrypted TLS"| edge
  edge --> runtime
  control -->|"Zero-content wake"| runtime
  runtime <-->|"Ciphertext only"| storage
  runtime --> sentinel
  sentinel --> services
```

Explore [System Architecture](docs/architecture/system.md), [Hosting and Private Sandbox](docs/architecture/modules/hosting.md), and the [12-module architecture atlas](docs/architecture/README.md#modules).

## Start here by persona

| Who you are | Best starting path |
| --- | --- |
| **New to `hussh`** | [Product overview](docs/product/README.md) · [Personal Information Agent principles](docs/product/principles/agent-ontology.md) |
| **Cloud & sandbox engineers** | [System architecture](docs/architecture/system.md) · [Hosting & Private Sandbox](docs/architecture/modules/hosting.md) · [Agent sandbox plan](docs/roadmap/personal-agent/agent-sandbox-plan.md) |
| **App & protocol builders** | [Getting started](docs/development/guides/getting-started.md) · [Repository map](docs/development/repository-map.md) · [Contributor guide](contributing.md) |
| **Operators & self-hosters** | [Operations runbooks](docs/operations/README.md) · [Environments](docs/operations/environments.md) · [Portable Kubernetes manifests](deploy/agent-sandbox/README.md) |
| **Coding agents** | [AGENTS.md](AGENTS.md) · [llms.txt](llms.txt) · [`.agents` framework](.agents/README.md) |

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
| [consent-protocol](consent-protocol) | FastAPI runtime, consent protocol (`PCHP`), encrypted memory, Google ADK agents, and MCP server |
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
