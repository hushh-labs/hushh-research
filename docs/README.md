<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/docs-hub-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/docs-hub-hero-light.png" />
    <img alt="hussh Docs" src="assets/brand/docs-hub-hero-light.png" width="100%" />
  </picture>
</p>

# Private Agent One documentation

**One** is your private Personal Information Agent. `hussh` provides the consent protocol, encrypted personal-capital vault, and sovereign runtimes connecting your information, chosen AI models, and everyday services.

## Choose your path

| Pillar | What you will find |
| --- | --- |
| [Product](product/README.md) | What One does, core principles, and user journeys |
| [Architecture](architecture/README.md) | System design, trust boundaries, and 12 subsystem modules |
| [Development](development/README.md) | Setup guides, repository layout, testing, and technical contracts |
| [Operations](operations/README.md) | Hosting runbooks, environment profiles, CI, and recovery |
| [Roadmap](roadmap/README.md) | Active architecture proposals and research tracks |

## Visual Map

```mermaid
flowchart TB
  start["Start with Your Question"]
  product["Product<br/>Principles & journeys"]
  architecture["Architecture<br/>12 modules & boundaries"]
  development["Development<br/>Guides & contracts"]
  operations["Operations<br/>Hosting, CI & recovery"]
  roadmap["Roadmap<br/>Proposals & research"]
  agents["Coding Agents<br/>AGENTS.md · llms.txt · .agents/"]

  start --> product
  start --> architecture
  architecture --> development
  architecture --> operations
  product --> roadmap
  agents --> architecture
  agents --> development
```

## Direct links

- **Architecture atlas:** [System overview](architecture/system.md), [12 subsystem modules](architecture/README.md#modules), and [Hosting & Confidential Sandbox](architecture/modules/hosting.md).
- **Confidential Sandbox & microVMs:** [Agent Sandbox microVM architecture](roadmap/personal-agent/agent-sandbox-microvm-plan.md) and [portable Kubernetes manifests](../deploy/agent-sandbox/README.md).
- **Package references:** [Backend protocol docs](../consent-protocol/docs/README.md) and [Web & mobile app docs](../hushh-webapp/docs/README.md).
- **Authoring & brand rules:** [Documentation standard](development/documentation.md) and [brand and compatibility contract](operations/brand-and-compatibility-contract.md).

<details>
<summary><strong>For coding agents: machine discovery and verification</strong></summary>

- Start at [AGENTS.md](../AGENTS.md), [llms.txt](../llms.txt), and the [development-system guide](../.agents/README.md).
- Verify all documentation edits locally with `./bin/hushh docs verify` and `python3 scripts/licenses/verify_apache_surface.py`.

</details>
