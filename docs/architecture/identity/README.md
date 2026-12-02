# Hussh IAM Reference

[Architecture](../README.md)


## Visual Map

```mermaid
flowchart TD
  root["IAM Reference"]
  n1["Architecture"]
  root --> n1
  n2["Consent Scope Catalog"]
  root --> n2
  n3["External Dependencies"]
  root --> n3
  n4["Marketplace Contract"]
  root --> n4
  n5["Ria Verification Policy"]
  root --> n5
  n6["Rollout And Environments"]
  root --> n6
  n7["Runtime Surface"]
  root --> n7
  n8["Validation Checklist"]
  root --> n8
  n9["Agent Delegation Boundary"]
  root --> n9
  n10["Hermes Trusted-Device Vault Enrollment"]
  root --> n10
```

This directory is the **source of truth** for Investor + RIA identity, consent IAM policy, and marketplace access contracts.

Identity and consent establish who is acting, what information they may use and which actions they may perform.

These docs use founder language first when they describe architecture:

- `Capability Tokens` map to `VAULT_OWNER`, consent tokens, scoped tokens, and developer tokens.
- `PCHP` maps to the current approval and encrypted scoped export flow.
- `TrustLink / A2A delegation` maps to the current delegated-access implementation surface.

Canonical mapping: [../architecture/founder-language-matrix.md](../../product/terminology.md)
Brand and compatibility rule: [../operations/brand-and-compatibility-contract.md](../../operations/brand-and-compatibility-contract.md)

## Scope

Use this section for production-grade rules and contracts that govern:

1. Actor model (`investor`, `ria`, firm context)
2. Consent-scoped access control
3. RIA verification gate policy
4. Marketplace interaction contracts
5. Environment rollout and validation gates

## Canonical Documents

1. [IAM Architecture](./architecture.md)
2. [Consent Scope Catalog](./consent-scope-catalog.md)
3. [RIA Verification Policy](./ria-verification-policy.md)
4. [Marketplace Contract](./marketplace-contract.md)
5. [Runtime Surface](./runtime-surface.md)
6. [Rollout and Environments](./rollout-and-environments.md)
7. [Validation Checklist](./validation-checklist.md)
8. [External Dependencies](./external-dependencies.md)
9. [Agent Delegation Boundary](./agent-delegation-boundary.md)
10. [Hermes Trusted-Device Vault Enrollment](./hermes-trusted-device-vault-enrollment.md)
11. [Gmail Google Verification Readiness](./gmail-google-verification-readiness.md)
12. [Independent Email Authentication](./independent-email-auth.md)

## Canonical-Only Policy

1. This directory stores implemented/runtime truth only.
2. Planning drafts must not live in this directory.
3. Any IAM behavior change must update these canonical docs in the same PR.

## Core Ecosystem Alignment

IAM decisions in this directory must stay aligned with the repository core stack:

1. Agents + Operons architecture (backend DNA model)
2. MCP consent-gated information access
3. A2A delegation boundaries
4. ADK compliance checks
5. BYOK, consent-first, tri-flow invariants
