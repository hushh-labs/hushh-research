# consent-protocol

> Python FastAPI backend for the Hussh Consent Protocol, MCP server, and agent infrastructure.


## Visual Map

```mermaid
flowchart TD
  root["consent-protocol"]
  n1["App Review Mode Config"]
  root --> n1
  n2["Manifesto"]
  root --> n2
  n3["Mcp Setup"]
  root --> n3
  n4["Monorepo Integration"]
  root --> n4
```

This directory is the package-local documentation home for backend and protocol contributors.

Public architecture prose in this docs home follows the Hussh brand contract, while exact compatibility identifiers stay literal when they name the actual package, CLI, env vars, or runtime surfaces. See [../../docs/operations/brand-and-compatibility-contract.md](../../docs/operations/brand-and-compatibility-contract.md).

Use the package root README for:

- backend orientation
- package quick start
- runtime overview

Use this docs index for:

- backend reference navigation
- protocol concepts
- MCP/developer API docs
- package-local contributor docs

## Package Local Boundaries

This docs home owns:

- backend implementation reference
- consent protocol and PKM concepts
- agent and MCP documentation

It does not own:

- repo-wide contributor onboarding
- cross-cutting operations governance
- root documentation policy

## Documentation

| Goal | Document |
| ---- | -------- |
| Build a new agent or operon | [reference/agent-development.md](./reference/agent-development.md) |
| Unified Information Exchange & scope commerce | [reference/consumer-scope-commerce.md](./reference/consumer-scope-commerce.md) |
| Publish against the developer API / MCP | [reference/developer-api.md](./reference/developer-api.md) |
| Understand information encryption and storage | [reference/personal-knowledge-model.md](./reference/personal-knowledge-model.md) |
| Browse every backend reference doc | [reference/README.md](./reference/README.md) |
| Configure app-review mode for a store submission | [app-review-mode-config.md](./app-review-mode-config.md) |
| Learn the 3-agent debate system | [reference/kai-agents.md](./reference/kai-agents.md) |
| Understand the product-facing One Voice contract | [../../docs/architecture/one/one-voice-runtime-architecture.md](../../docs/architecture/one/one-voice-runtime-architecture.md) |
| Understand the current One Voice Kai compatibility runtime | [../../docs/architecture/one/one-voice-kai-compatibility-runtime.md](../../docs/architecture/one/one-voice-kai-compatibility-runtime.md) |
| Honor the deterministic vs model-semantic decision boundary | [reference/backend-semantic-boundary.md](./reference/backend-semantic-boundary.md) |
| Understand the Private Pod Chromium browser runtime | [reference/private-browser-runtime.md](./reference/private-browser-runtime.md) |
| Review the permission gateway & handshake economics | [PERMISSION_GATEWAY.md](./PERMISSION_GATEWAY.md) · [HANDSHAKE_ECONOMICS.md](./HANDSHAKE_ECONOMICS.md) |
| Understand the consent token model | [reference/consent-protocol.md](./reference/consent-protocol.md) |
| Implement the Hermes trusted-device vault handoff | [reference/trusted-device-vault-handoff.md](./reference/trusted-device-vault-handoff.md) |
| FCM push notification architecture | [reference/fcm-notifications.md](./reference/fcm-notifications.md) |
| Understand MCP runtime and contributor-local setup | [mcp-setup.md](./mcp-setup.md) |
| Implement the MuleSoft trusted connector for Salesforce and Agentforce | [reference/mulesoft-agentforce-secure-relay.md](./reference/mulesoft-agentforce-secure-relay.md) |
| Integrate into a host monorepo (subtree) | [monorepo-integration.md](./monorepo-integration.md) |
| Read the Hussh philosophy | [manifesto.md](./manifesto.md) |

## Related Docs

- Package orientation: [../README.md](../README.md)
- Cross-cutting docs home: [../../docs/README.md](../../docs/README.md)
- Documentation governance: [../../docs/development/documentation.md](../../docs/development/documentation.md)
