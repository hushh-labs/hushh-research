# hussh · Agent Engineering Kernel

**Precision. Discretion. Duty of care.**

"An agent should work for the person whose life it touches." Build **One** around that [personal-agent identity](docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity): owner loyalty, explicit consent, verified outcomes, and thoughtful restraint.

> [!IMPORTANT]
> **Binding Entrypoint:** Read [`.agents/instructions.md`](.agents/instructions.md) before routing, planning, delegating, or changing this repository. Its complete operating contract is binding for this repository and inherited by every development subagent. Package-local instructions refine it within their scope.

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

## Non-negotiable product and documentation bars

1. **Frame-1 `0ms` UI responsiveness, single-grammar cohesion, plain copy, and crash-isolated rendering:** Follow the [render performance charter](docs/development/mobile/render-performance-charter.md), [`frontend-design-system` skill](.agents/skills/frontend-design-system/SKILL.md) (including [plain product copy and Apple zero-drift QA](.agents/skills/frontend-design-system/references/product-copy-and-apple-qa.md)), and [assertion-first responsive UI contracts](.agents/skills/quality-contracts/references/assertion-first-ui-contracts.md) across every surface (immediate `pointerdown` feedback, React 19 `<Activity>` retained primary tab and drawer lifecycles with vault-locked teardown, GPU compositor-only springs on `transform`/`opacity` with zero main-thread spring loops, overlay query isolation, per-workspace CSS layout containment, single canonical `Connect` segmented tab strip with zero per-tab layout mutation, flat `20px` side-pane rail symmetry, symmetric `60px / 56px` bottom chrome across breakpoints, `Light | System | Dark` theme ordering with `System` centered, measured live `getBoundingClientRect()` pixel verification, and per-item error boundaries so a malformed record or stale chunk never crashes a workspace).
2. **Agent-native modular harness, 4-tier ADK architecture, and connector abstraction:** Follow the [semantic boundary](consent-protocol/docs/reference/backend-semantic-boundary.md) and [agent architecture doctrine](.agents/instructions.md#project-wide-agent-architecture-doctrine). `One` chat executes exclusively on Private Pods (`Confidential Sandbox` and `Deploy to Your Own Cloud`), never on a Shared Hub chat runtime; the control plane coordinates only identity, consent, and pod routing. Mail, Calendar, Drive, Contacts, Plaid, Stripe, Location, and MCP are thin pluggable **connectors**, never bespoke harness architectures; never patch a systemic harness flaw with a per-connector hack, platform-skewed custody flag, or English string-matching shim. Keep `One`'s immutable cached Tier 0 Root Kernel lean (`~2,200-2,500` tokens for Vertex prefix caching) for identity, Core Files harmony (`soul.md`, `identity.md`, `memory.md`, `style.md`), universal response craft (executive synthesis first, prioritized action items, scannable tables, labeled in-app links, zero filler), first-party catalog-validated Morphy-One Google A2UI v1.0 (`hussh.ai:morphy-one/v1`) across all environments, and the abstract connector protocol; author all domain and connector playbooks strictly in single-source progressive ADK `SkillToolset` (`SKILL.md` L2 / `references/` L3, pre-attaching only the canonical Voice Gateway skill on real-time Live Audio); keep live Core Files in the fresh Tier 3 tail with immediate invalidation on edit; and enforce one unified Pod Custody Policy across Web, iOS, and Android plus one typed silent-continuation protocol and sanitized multi-connector tool traces.
3. **One concise current source for docs, discovery, and infra preflight:** Follow the [documentation standard](docs/development/documentation.md) (human clarity first, coding-agent contracts cleanly separated, zero em/en dashes, and `llms.txt` synchronized), [product-first discovery](.agents/skills/future-planner/references/product-first-discovery.md) before new feature builds, and [safe infra and credential preflight](.agents/skills/repo-operations/references/safe-infra-change-preflight.md) before cloud or secret changes. Preserve unique uncommitted work and required evidence before removing any copy, rely on Git history instead of checked-in historical archives, and keep generated review/audit evidence in ignored local or CI artifacts under the [evidence policy](.agents/instructions.md).

## Delegation, worktrees, and local verification

- **Bounded parallel lanes:** Run independent work under the [delegation contract](.agents/skills/agent-orchestration-governance/references/delegation-contract.md), verify owned-process and temporary-resource cleanup after handoff, and close child sessions when supported.
- **Checkpoint parallel changes.** Use the [integration checklist](.agents/skills/repo-operations/references/parallel-checkpoints.md) to compare active plans, file ownership and live heads. Batch independent checks locally, then qualify the combined candidate. Measure time to first feedback separately from verified completion.
- **Worktree lifecycle:** Bind every task-created worktree to an explicit canonical base branch (`dev`, `uat`, or `main`), merge unique changes into `origin/<base>` through the governed PR flow, fast-forward local base refs before teardown, and permanently remove task-created temporary worktrees after base-branch merge verification, peer-worktree process/dirty-tree/symlink audit, and handoff under the [local resource and process lifecycle gate](.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate); completion alone is not proof of cleanup.
- **Start on localhost.** Route via `./bin/hushh agents route-task <workflow-id>`. For runtime, pod or interface changes, [reproduce on the local stack first](.agents/skills/repo-operations/references/branch-runtime-ops.md#runtime-terminals). For connected chat, [verify the browser origin and serving Pod](.agents/skills/repo-operations/references/branch-runtime-ops.md#connected-chat-on-localhost) before timing a turn. Keep the reproducer running while you fix the owning layer. Capture the failure, the corrected behavior and a negative control on the candidate before pushing to `dev`. Use hosted checks for broad coverage. Record any unavailable local dependency and the unproven behavior.
- For storage, prefix-token, capability-broker or pod wire contracts, run Tier-1.5 [Floci loopback wire verification](docs/development/quality/floci-multicloud-wire-verification.md) with `./bin/hushh protocol floci`. Check `?perf=1`, connected LAN and physical devices where available.

| Task | Canonical command or skill |
| --- | --- |
| Route an engineering task | `./bin/hushh agents route-task <workflow-id>` |
| Pre-PR validation and advisory routing | `./bin/hushh agents pre-pr` (route open GitHub security advisories via `dependency-security-hygiene` into deduplicated companion PRs and track breaking upgrades on Project 79) |
| Documentation verification | `./bin/hushh docs verify` |
| Multi-cloud wire conformance (Tier-1.5) | `./bin/hushh protocol floci` |
| Route pull-request reviews | `./bin/hushh agents review-route --pr <number> --apply` |
| Inspect open PR inbox (read-only) | `./bin/hushh agents pr-inbox [--base dev\|uat\|main] [--author <login>] [--json\|--text]` |
| Governed owner-merge preflight | `./bin/hushh agents admin-merge --pr <number> --sha <head> --receipt <path>` |
| Verify or bump uniform `YY.M.N` version | `./bin/hushh release verify-versions` / `./bin/hushh release bump <YY.M.N\|--next>` |

## One system design map

Before changing chat, a tool, memory, browser or scheduled work, use the [execution and recovery map](docs/architecture/modules/one.md). Identify the state owner, authority check and evidence for completion. Follow the [review cases](docs/architecture/modules/one.md#review-a-change) for overlapping work, refusal and recovery. Route product changes through `./bin/hushh agents route-task product-agent-development`.

For every One engineering update, follow the [outcome and KPI contract](docs/architecture/modules/one.md#engineering-status-and-kpis). Name the broken invariant, evidence for the cause, owning layer, correction and remaining risk. Report baseline and current counts with denominators, time window, environment and build. Separate local proof, queued code, serving revisions and end-to-end acceptance. Mark missing measurements explicitly.

## Worktree and release map

Use the [change tracking commands](docs/operations/releases/release-control-and-versioning.md#track-a-change-from-a-worktree-to-production) before combining branches, promoting a train, or removing a worktree. Keep timestamped results in ignored evidence.

| Question | Source of truth |
| --- | --- |
| Who has local or pending work? | Match the worktree path and HEAD to the pushed branch, PR head, target, checks and queue entry. Keep unique local changes safe. |
| Did the base move? | Compare the last verified commit with the fetched tip. Check ancestry and overlapping files, then rerun affected local checks on the combined tree. Investigate divergent history before promotion. |
| Where did it land? | Trace the merge commit through freshly fetched `origin/dev`, `origin/uat` and `origin/main`. Back-sync upstream first. |
| What runs on Dev and UAT? | Compare each branch to the web and API revisions receiving traffic. Verify schema receipts and capability switches independently. |
| What runs on production? | Record the `stage` tag and its percentage separately from the revisions serving public traffic. Check the Edge and Private Pod image digests and routing for shared dependencies before staging. |

## CI monitoring, operator authority, and release governance

- **One-way developer funnel, uniform `YY.M.N` versioning, and `UTC` release clock:** Follow [release control and versioning](docs/operations/releases/release-control-and-versioning.md) and `.agents/instructions.md`. Ordinary feature and fix PRs always target `dev`; multi-step work spanning multiple PRs tracks on Project 79 behind an off-by-default runtime switch outside `dev`. Direct PRs to `uat` fail closed in `PR Base Policy` unless they are a converged Release Train promotion (`train/*`, `release/*`, `ops/promote-dev-to-uat*`), a `main -> uat` parity sync (`ops/sync-main-to-uat*`), or an urgent UAT hotfix (`hotfix/uat-*`, requiring immediate back-sync to `dev`). Never hand-edit individual version manifests: `config/release-version.json` is the single source of truth across Web, Backend, Private Pods, iOS, and Android, and all release cutovers, month rollovers (`YY.M.1`), and status timestamps use **`UTC`**.

- **Event-driven CI watching:** Route CI work through `ci-watch-and-heal` or `release-readiness` and the `repo-operations` skill. Monitor active CI, merge queues, Cloud Builds, and deploys with a local event-driven shell watcher (`30-45s` shell poll, waking the model only on failure, conflict, queue ejection, or completion) rather than repeated model timers.
- **Dynamic operator authority and Admin SOP:** Before claiming a PR, review, merge, or deployment is blocked on missing access or another person, verify the authenticated operator's live identity and capabilities (`gh api user`, live `hushh-labs` team memberships including `pipeline-editors`, `deploy-production`, `deploy-uat`, `deploy-dev`, and `allowed-maintainers-to-approve`, plus active local GCP ADC for read-only cloud inspection) and apply the canonical [Admin Merge and Release SOP](.agents/skills/repo-operations/references/admin-release-sop.md).
- **Owner-merge and transition boundaries:** Do not ask an authorized `pipeline-editors` PR author for another reviewer merely because GitHub's native queue cannot count a self-review. One explicit operator-approved bounded plan covers both implementing the change and running the two-step `./bin/hushh agents admin-merge` receipt and `--apply` on that plan's own verified green head (no second pause unless scope or review state changed unexpectedly). Never waive required CI, never substitute raw `--admin` merge bypasses, and keep PR closures, GitHub team-ring changes, environment deployments, and native releases explicitly approved as separate transitions.
- **No fire-and-forget `--auto` auto-merge and same-session twin check:** Never treat `gh pr merge --auto` as a completed or queued landing (auto-merge on self-authored `main` PRs stalls indefinitely because GitHub cannot count self-review). Verify a live `mergeQueueEntry` node or terminal `MERGED` state before reporting done. After landing a Release Train, hotfix, or parity sync, run `./bin/hushh agents pr-inbox` to flag open sibling/twin PRs sharing that scope, and close proven already-landed twins only after live diff verification and explicit owner sign-off.

| PR lane and author | Required landing route |
| --- | --- |
| `dev` / `uat`, own ordinary PR (`allowed-maintainers-to-approve`) | Run `gh pr merge <pr> --merge --match-head-commit <sha>` directly into the merge queue (no personal review required) and verify live `mergeQueueEntry`. |
| `dev` / `uat`, teammate or external fork PR (`author != enqueuer`) | Post an explicit current-head `APPROVED` review (`allowed-maintainers-to-approve`, or `pipeline-editors` for protected paths) first, even when GitHub displays `CLEAN`, then enqueue via `gh pr merge <pr> --merge --match-head-commit <sha>`. |
| `main` or protected `pipeline-editors` own PR | Run two-step `./bin/hushh agents admin-merge` preflight receipt, then `--apply` on the exact verified green head under the approved bounded plan (or direct owner confirmation); follow with `Main Post-Merge Smoke` and downstream syncs. |
| `main`, teammate / independent PR | Obtain independent current-head approval (`pipeline-editors` for protected paths), enqueue via a `deploy-production` merger, and verify live `mergeQueueEntry` plus `Main Post-Merge Smoke`. |
- **Calendar Release Train by default:** Follow the [release-train-parity skill](.agents/skills/release-train-parity/SKILL.md) as the default promotion contract across `dev`, `uat`, and `main`: back-sync upstream into `dev` first, promote verified batches on named release-train branches with 4-dimension parity checks (code ancestry, schema watermarks, runtime capability flags, and live cloud provenance), deploy UAT from exact qualified SHAs, and gate TestFlight/App Store distributions as separate authorized transitions.
- **Readiness and live-check guardrails:** Before changing any readiness check, probe, grader, or instruction text that a live check grades, follow the [readiness guardrails](.agents/skills/repo-operations/references/managed-provider-readiness.md#readiness-and-live-check-guardrails).
- **Zero-leak GitHub CLI and public comment hygiene:** Never post raw credentials, OAuth access tokens, or unquoted shell expansions to GitHub PR comments, review comments, PR descriptions, or issues. Always pass `gh` bodies via `--body-file` or a single-quoted heredoc (`<<'EOF'`), never double-quoted strings or unquoted `<<EOF` containing `$(gcloud ...)` or `$TOKEN` expansions. In handoff runbooks, instruct operators to export `CLOUDSDK_AUTH_ACCESS_TOKEN` in their local shell rather than embedding inline command-substitution token assignments.
