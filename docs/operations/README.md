# Operations

[Documentation](../README.md)

Runbooks for hosting, environment profiles, CI admission, explicit releases, observability, and recovery.

> [!CAUTION]
> **Verify Live State Before Mutating:** Confirm active revision state and recorded operations before retrying deployments, cleanup, or cloud mutations. Merging code to any branch never deploys automatically.

## Visual Map

```mermaid
flowchart TB
  source["Reviewed Source Revision"]
  validate["Exact-SHA CI & Merge Queue"]
  release["Explicit Workflow Dispatch"]
  observe["Live Health & Provenance Check"]
  recover["Rollback or Reconciled Cleanup"]

  source --> validate
  validate --> release
  release --> observe
  observe -.->|"Incident or drift"| recover
```

## Operator runbook map

| Operational task | Guide |
| --- | --- |
| Branches, teams, CI, and deployment flow | [CI and releases](releases/ci.md) · [Branch governance](releases/branch-governance.md) · [Release control](releases/release-control-and-versioning.md) |
| Run CI when GitHub runners are short or down | [Cloud Build compute mirror](ci/cloud-build-compute-mirror.md) |
| Avoid repeating a known release or CI mistake | [Delivery lessons](ci/delivery-lessons.md) |
| Local and cloud environment profiles | [Environments](environments.md) · [Configuration and secrets](configuration/env-and-secrets.md) |
| Install or update a private agent | [Private deployment runbook](hosting/dev-pod-first-light-runbook.md) |
| Verify installed runtime acceptance | [Private-agent acceptance](acceptance/private-agents.md) |
| Operate encrypted Files libraries | [Files operations](hosting/private-files-library.md) |
| Remove cloud resources or delete accounts | [Cleanup and deletion](identity/account-deletion-rollout.md) |
| Recover from failure | [Pod recovery](hosting/pod-backup-and-recovery.md) · [Database recovery](production-db-backup-and-recovery.md) · [Source rollback](releases/source-snapshot-rollback.md) |
| Diagnose incidents or capacity | [Observability](observability/observability-architecture-map.md) · [Runtime capacity](hosting/runtime-capacity.md) |
| Release native mobile apps | [TestFlight](mobile/ship-ios-testflight.md) · [App Store](mobile/release-ios-appstore.md) · [Google Play](mobile/ship-android-playstore.md) |

Follow the canonical [Admin release SOP](../../.agents/skills/repo-operations/references/admin-release-sop.md) for any authorized release or incident action.

## Specialized operating guides

- [Releases](releases/README.md): Validate, admit, and explicitly release a selected application revision.
- [Hosting](hosting/README.md): Install, observe, and recover owner-controlled deployments.
- [Configuration](configuration/README.md): Choose runtime profiles and maintain configuration and credential boundaries.
- [Observability](observability/README.md): Understand health, telemetry, and operational incidents.
- [Identity](identity/README.md): Operate account, authentication, and cleanup lifecycle changes.
- [Integrations](integrations/README.md): Operate provider-specific connections and background workflows.
- [Mobile](mobile/README.md): Build and distribute explicitly authorized native releases.
- [Advanced Ops](advanced.md)
- [hussh Brand And Compatibility Contract](brand-and-compatibility-contract.md)
- [MCP Host Operations](coding-agent-mcp.md)
- [hussh Rebrand Classification](hussh-rebrand-classification.md)
- [Historical operational lessons](safe-changes-history.md)
- [Subtree Maintainers](subtree-maintainers.md)

<details>
<summary><strong>For coding agents: release safety invariants</strong></summary>

- Always dispatch `deploy-dev.yml`, `deploy-uat.yml`, and `deploy-production.yml` with `--ref main` while passing the exact tested `sha` for the target branch.
- Docs-only PRs across `dev`, `uat`, and `main` never trigger runtime deployments.

</details>
