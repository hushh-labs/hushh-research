# hussh · Agent Engineering Kernel

**Precision. Discretion. Duty of care.**

"An agent should work for the person whose life it touches." Build **One** around that [personal-agent identity](docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity): owner loyalty, explicit consent, verified outcomes, and thoughtful restraint.

> [!IMPORTANT]
> **Binding Entrypoint:** Read [`.agents/instructions.md`](.agents/instructions.md) before routing, planning, delegating, or changing this repository. Its complete operating contract is binding for this repository and inherited by every development subagent. Package-local instructions refine it within their scope.

This file is a router that every coding host loads on every session. Keep it short: rules live once, in the owner linked below, and are read when the task needs them.

## Canonical agent surfaces (`.agents/` only)

All portable engineering sources belong in **`.agents/`**. Never create `.claude`, `.codex`, `.qwen`, or other vendor-specific instruction, skill, or agent trees, and never generate per-host adapter copies. Tool access and automatic discovery depend on the active host; reading this file does not register MCP servers or subagents automatically.

| Surface | Role |
| --- | --- |
| [`.agents/instructions.md`](.agents/instructions.md) | Complete binding operating contract, craft kernel, bacterial architecture gate, and resource lifecycle gates |
| [`.agents/README.md`](.agents/README.md) | Development-system orientation map and workflow routing |
| [`.agents/skills`](.agents/skills) | Reusable governed procedures and supporting verification scripts |
| [`.agents/workflows`](.agents/workflows) | Task ownership, routing packs, and verification recipes |
| [`.agents/subagents`](.agents/subagents) | Unified read-only engineering specialist fleet |
| [`.agents/evals`](.agents/evals) | Routing and engineering evaluation suites |
| [`.agents/config.json`](.agents/config.json) | Bounded execution and tool connection definitions |
| [`llms.txt`](llms.txt) | One-hop machine discovery index of canonical product, architecture, contract, and operations docs |

## Non-negotiable bars

Each bar has one owner. Read the owner before changing that surface.

| Bar | Owner |
| --- | --- |
| Frame-1 `0ms` UI responsiveness, one tab and theme grammar, plain copy, crash-isolated rendering | [Render performance charter](docs/development/mobile/render-performance-charter.md) and [`frontend-design-system`](.agents/skills/frontend-design-system/SKILL.md) |
| `One` runs only on Private Pods; 4-tier ADK; lean cached Tier 0 kernel; connectors stay thin and pluggable, never per-connector hacks | [Agent architecture doctrine](.agents/instructions.md#project-wide-agent-architecture-doctrine) and [semantic boundary](consent-protocol/docs/reference/backend-semantic-boundary.md) |
| One concise current source for docs; `llms.txt` in sync; evidence in ignored artifacts, history in Git | [Documentation standard](docs/development/documentation.md) |
| Before changing chat, tools, memory, browser, or scheduled work: name the state owner, authority check, and completion evidence | [`One` execution and recovery map](docs/architecture/modules/one.md) |

## Work loop

1. **Route:** `./bin/hushh agents route-task <workflow-id>` (product changes: `product-agent-development`).
2. **Reproduce locally first:** run the [localhost stack](.agents/skills/repo-operations/references/branch-runtime-ops.md#runtime-terminals) for runtime, pod, or UI changes; run `./bin/hushh protocol floci` ([Tier-1.5 wire verification](docs/development/quality/floci-multicloud-wire-verification.md)) for storage, prefix-token, capability-broker, or pod wire contracts. Capture the failure, the fix, and a negative control before pushing to `dev`.
3. **Delegate** independent evidence under the [delegation contract](.agents/skills/agent-orchestration-governance/references/delegation-contract.md); the parent owns patches and release decisions.
4. **Clean up:** bind every task worktree to `dev`, `uat`, or `main` and remove it only after merge verification, per the [resource lifecycle gate](.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate). Completion is not proof of cleanup.

| Task | Command |
| --- | --- |
| Route an engineering task | `./bin/hushh agents route-task <workflow-id>` |
| Pre-PR validation and advisory routing | `./bin/hushh agents pre-pr` |
| Documentation verification | `./bin/hushh docs verify` |
| Multi-cloud wire conformance (Tier-1.5) | `./bin/hushh protocol floci` |
| Route pull-request reviews | `./bin/hushh agents review-route --pr <number> --apply` |
| Inspect open PR inbox (read-only) | `./bin/hushh agents pr-inbox [--base dev\|uat\|main] [--json\|--text]` |
| Governed owner-merge preflight | `./bin/hushh agents admin-merge --pr <number> --sha <head> --receipt <path>` |
| Verify or bump uniform `YY.M.N` version | `./bin/hushh release verify-versions` / `./bin/hushh release bump <YY.M.N\|--next>` |

## Release, merge, and CI

Ordinary feature and fix PRs target `dev`. `config/release-version.json` is the only version source, and release clocks use `UTC`. Before promoting, merging, or watching CI, read the owner for that step:

| Step | Owner |
| --- | --- |
| Branch funnel, `PR Base Policy`, versioning | [Release control and versioning](docs/operations/releases/release-control-and-versioning.md) and the [release funnel gate](.agents/instructions.md#project-wide-release-funnel-feature-switching--uniform-version-gate-hard-rule) |
| Tracing a change from worktree to production | [Track a change from a worktree to production](docs/operations/releases/release-control-and-versioning.md#track-a-change-from-a-worktree-to-production) |
| Promotion across `dev`, `uat`, `main` | [`release-train-parity`](.agents/skills/release-train-parity/SKILL.md) |
| Merge lanes, operator authority, owner merge | [Admin Merge and Release SOP](.agents/skills/repo-operations/references/admin-release-sop.md) |
| CI, merge queue, and deploy watching | `ci-watch-and-heal` / `release-readiness` workflows via [`repo-operations`](.agents/skills/repo-operations/SKILL.md) |
| Changing any readiness check or live-graded text | [Readiness guardrails](.agents/skills/repo-operations/references/managed-provider-readiness.md#readiness-and-live-check-guardrails) |

Four rules hold everywhere:

- Verify the live operator identity and team memberships before calling anything blocked on access.
- Never waive required CI or use raw `--admin` merges. A PR is landed only when a live `mergeQueueEntry` or `MERGED` state proves it; `gh pr merge --auto` is not a landing.
- PR closures, team-ring changes, environment deployments, and native releases each need their own explicit approval.
- Never put credentials or unquoted shell expansions in GitHub text: pass `gh` bodies with `--body-file` or a single-quoted heredoc.
