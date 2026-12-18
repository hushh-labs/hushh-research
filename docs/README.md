<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/docs-hub-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/docs-hub-hero-light.png" />
    <img alt="hussh Docs: Start from zero. Build with confidence." src="assets/brand/docs-hub-hero-light.png" width="100%" />
  </picture>
</p>

# Private Agent One documentation

New to **`hussh`**? Start from zero here. **`hussh`** gives every person an encrypted personal vault and explicit consent controls; **One** is the private AI agent that works strictly for you across Web, iOS, and Android.

## Reading order from zero

| Step | Pillar | What you will learn |
| --- | --- | --- |
| **1** | [Product](product/README.md) | What One does for a person, core principles, and user journeys |
| **2** | [Architecture](architecture/README.md) | How devices, isolated sandboxes, encrypted storage, and consent connect |
| **3** | [Development](development/README.md) | Local setup, repository map, testing, and API/native contracts |
| **4** | [Operations](operations/README.md) | Hosting runbooks, environment profiles, CI, and recovery |
| **5** | [Roadmap](roadmap/README.md) | Active architecture proposals and research tracks |

## Visual Map

```mermaid
flowchart TB
  start["1. Start Here (Zero Context)"]
  product["Product<br/>What One is & why it exists"]
  architecture["Architecture<br/>How trust boundaries & 12 modules work"]
  development["Development<br/>Build, test & integrate locally"]
  operations["Operations<br/>Host, monitor & recover"]
  roadmap["Roadmap<br/>Active proposals & agent sandbox plan"]
  agents["Coding Agents<br/>AGENTS.md · llms.txt · .agents/"]

  start --> product
  product --> architecture
  architecture --> development
  architecture --> operations
  product --> roadmap
  agents --> architecture
  agents --> development
```

## Direct links

- **System & hosting:** [How One works](architecture/system.md), [12 subsystem modules](architecture/README.md#modules), and [Hosting & Confidential Sandbox](architecture/modules/hosting.md).
- **Confidential Sandbox:** [Isolation and infrastructure names](architecture/modules/hosting.md#isolation-and-infrastructure-names), [Agent Sandbox plan](roadmap/personal-agent/agent-sandbox-plan.md) and [portable Kubernetes manifests](../deploy/agent-sandbox/README.md).
- **Package references:** [Backend protocol docs](../consent-protocol/docs/README.md) and [Web & mobile app docs](../hushh-webapp/docs/README.md).
- **Authoring & brand rules:** [Documentation standard](development/documentation.md) and [brand and compatibility contract](operations/brand-and-compatibility-contract.md).

<details>
<summary><strong>For coding agents: machine discovery and verification</strong></summary>

- Start at [AGENTS.md](../AGENTS.md), [llms.txt](../llms.txt), and the [development-system guide](../.agents/README.md).
- Verify all documentation edits locally with `./bin/hushh docs verify` and `python3 scripts/licenses/verify_apache_surface.py`.

</details>
