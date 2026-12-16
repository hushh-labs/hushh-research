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
| Frame-1 `0ms` UI responsiveness, optimistic toggles, one tab and theme grammar, concentric geometry, searchable Morphy comboboxes (no raw `<select>`), root gesture fluidity, plain copy, crash-isolated rendering | [Render performance charter](docs/development/mobile/render-performance-charter.md), [`frontend-design-system`](.agents/skills/frontend-design-system/SKILL.md) with [plain product copy and Apple zero-drift QA](.agents/skills/frontend-design-system/references/product-copy-and-apple-qa.md), and [assertion-first responsive UI contracts](.agents/skills/quality-contracts/references/assertion-first-ui-contracts.md) |
| `One` runs only on Private Pods; 4-tier ADK; lean cached Tier 0 kernel; connectors stay thin and pluggable, never per-connector hacks | [Agent architecture doctrine](.agents/instructions.md#project-wide-agent-architecture-doctrine) and [semantic boundary](consent-protocol/docs/reference/backend-semantic-boundary.md) |
| One concise current source for docs; `llms.txt` in sync; evidence in ignored artifacts, history in Git | [Documentation standard](docs/development/documentation.md) |
| Before a new feature build, run product-first discovery | [Product-first discovery](.agents/skills/future-planner/references/product-first-discovery.md) |
| Before any cloud or secret change, run the infra and credential preflight | [Safe infra and credential preflight](.agents/skills/repo-operations/references/safe-infra-change-preflight.md) |
| Before changing chat, tools, memory, browser, or scheduled work: name the state owner, authority check, and completion evidence | [`One` execution and recovery map](docs/architecture/modules/one.md) and its [review cases](docs/architecture/modules/one.md#review-a-change) for overlap, refusal and recovery |

For every One engineering update, follow the [outcome and KPI contract](docs/architecture/modules/one.md#engineering-status-and-kpis). Name the broken invariant, evidence for the cause, owning layer, correction and remaining risk. Report baseline and current counts with denominators, time window, environment and build. Separate local proof, queued code, serving revisions and end-to-end acceptance. Mark missing measurements explicitly.

## Work loop

1. **Route:** `./bin/hushh agents route-task <workflow-id>` (product changes: `product-agent-development`).
2. **Start on localhost and dogfood live in a background browser:** for runtime, pod or interface changes, [reproduce on the local stack first](.agents/skills/repo-operations/references/branch-runtime-ops.md#runtime-terminals). For connected chat, [verify the browser origin and serving Pod](.agents/skills/repo-operations/references/branch-runtime-ops.md#connected-chat-on-localhost) before timing a turn. Keep the reproducer running while you fix the owning layer. Capture the failure, the corrected behavior and a negative control on the candidate before pushing to `dev`. Every frontend or CSS edit (including follow-up polish) requires the authoring agent to verify in the active host's built-in browser or background Chrome under the [signed-in browser default](.agents/instructions.md#project-wide-signed-in-browser-default) (strictly in background mode: never call foreground `activate` or steal OS window/keyboard focus) across Light and Dark, mobile (`390px`) and desktop (`1280px`), and interactive hover/toggle/dropdown/swipe states, self-critiquing rendered screenshots plus DOM geometry (`getBoundingClientRect()`, zero raw `<select>`, zero console errors), before reporting done or pushing to `dev`. Use hosted checks for broad coverage and record any unavailable local dependency and unproven behavior. For storage, prefix-token, capability-broker or pod wire contracts, run `./bin/hushh protocol floci` ([Tier-1.5 wire verification](docs/development/quality/floci-multicloud-wire-verification.md)). Check `?perf=1`, connected LAN and physical devices where available.
3. **Delegate:** [Start independent work asynchronously](.agents/skills/agent-orchestration-governance/references/delegation-contract.md#asynchronous-work) within verified host capacity. Assign one owner per edit, dependencies, paths and checks. Continue independent parent work. Check progress at least every ten minutes. On a stall, verify ownership and cleanup before reassignment or slot reuse. The parent owns patches and release decisions. **Checkpoint parallel changes.** Use the [integration checklist](.agents/skills/repo-operations/references/parallel-checkpoints.md) to compare active plans, file ownership and live heads. Batch independent checks locally, then qualify the combined candidate. Measure time to first feedback separately from verified completion.
4. **Clean up:** bind every task worktree to `dev`, `uat`, or `main` and remove it only after merge verification, per the [resource lifecycle gate](.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate). Completion is not proof of cleanup.

| Task | Command |
| --- | --- |
| Route an engineering task | `./bin/hushh agents route-task <workflow-id>` |
| Pre-PR validation and push security | `./bin/hushh agents pre-pr` and [automatic Dev companion fixes](.agents/skills/dependency-security-hygiene/references/remediation-sop.md#push-time-remediation). Fix new advisories on the introducing branch. Verify closure after landing. Track breaking upgrades on Project 79. |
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
| Promotion across `dev`, `uat`, `main` | [`release-train-parity`](.agents/skills/release-train-parity/SKILL.md) |
| Merge lanes, operator authority, owner merge | [Admin Merge and Release SOP](.agents/skills/repo-operations/references/admin-release-sop.md) |
| CI, merge queue, and deploy watching | `ci-watch-and-heal` / `release-readiness` workflows via [`repo-operations`](.agents/skills/repo-operations/SKILL.md) |
| Changing any readiness check or live-graded text | [Readiness guardrails](.agents/skills/repo-operations/references/managed-provider-readiness.md#readiness-and-live-check-guardrails) |

Use the [change tracking commands](docs/operations/releases/release-control-and-versioning.md#track-a-change-from-a-worktree-to-production) before combining branches, promoting a train, or removing a worktree. Keep timestamped results in ignored evidence.

| Question | Source of truth |
| --- | --- |
| Who has local or pending work? | Match the worktree path and HEAD to the pushed branch, PR head, target, checks and queue entry. Keep unique local changes safe. |
| Did the base move? | Compare the last verified commit with the fetched tip. Check ancestry and overlapping files, then rerun affected local checks on the combined tree. Investigate divergent history before promotion. |
| Where did it land? | Trace the merge commit through freshly fetched `origin/dev`, `origin/uat` and `origin/main`. Back-sync upstream first. |
| What runs on Dev and UAT? | Compare each branch to the web and API revisions receiving traffic. Verify schema receipts and capability switches independently. |
| What runs on production? | Record the `stage` tag and its percentage separately from the revisions serving public traffic. Check the Edge and Private Pod image digests and routing for shared dependencies before staging. |

The merge-lane rules (live operator identity, no `--auto` or raw `--admin` landings, separate approval for each transition, `--body-file` for every `gh` body) live in the release funnel gate and the Admin Merge and Release SOP above.
