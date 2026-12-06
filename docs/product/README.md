# One, your private agent

[Documentation](../README.md)

**hussh** is the platform and trust infrastructure; **One** is the private Personal Information Agent working strictly for you. Private compute, model processing, and encryption at rest are separate, explicit choices rather than bundled promises.

**One** helps you remember useful context, organize encrypted documents, connect everyday services, and review requests to share specific slices of your information without exposing your vault.

## Visual Map

```mermaid
flowchart TB
  owner["You set the goal"]
  one["One Root Agent"]
  memory["Encrypted Memory, Wiki & Files"]
  services["Opted-In Services & AI Models"]
  review["Explicit Review for Sensitive Actions"]
  outcome["Verified, Reversible Outcome"]

  owner --> one
  one <--> memory
  one --> services
  services --> review
  review --> outcome
  outcome --> owner
```

## Guides

| Topic | Guide |
| --- | --- |
| Capabilities across hosting choices | [Capabilities and availability](capabilities.md) |
| Loyalty, consent, and duty-of-care ontology | [Personal-agent principles](principles/agent-ontology.md) |
| Custody, recovery, revocation, and erasure | [Private-agent requirements](principles/private-agent-requirements.md) |
| Choosing whom and what to connect | [Connections and invitations](connections/README.md) |
| How One remembers and how sharing differs | [Memory and PKM](../architecture/modules/memory.md) |
| Encrypted files and bounded document workflows | [Files and documents](../architecture/modules/files.md) |
| Scoped requests, circles, and external sharing | [Sharing and MCP](../architecture/modules/sharing.md) |

> [!NOTE]
> A model processes only the information you explicitly disclose; encryption at rest protects storage custody rather than blinding an active model call. See [Identity, vault, and consent](../architecture/modules/identity.md) for the exact trust boundary.

## Further reading

- [hussh Vision](principles/README.md)
- [Product and implementation terminology](terminology.md)

<details>
<summary><strong>For coding agents: product naming contract</strong></summary>

- Use lowercase `hussh` for the platform in prose, capitalized `One` for the root private agent (`Kai` is the finance specialist), and `information` instead of `data` in human prose. Preserve literal compatibility identifiers under [brand and compatibility contract](../operations/brand-and-compatibility-contract.md).

</details>
