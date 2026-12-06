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

1. **Frame-1 `0ms` UI responsiveness, single-grammar cohesion, and crash-isolated rendering:** Follow the [render performance charter](docs/development/mobile/render-performance-charter.md) and [`frontend-design-system` skill](.agents/skills/frontend-design-system/SKILL.md) across every surface (immediate `pointerdown` feedback, React 19 `<Activity>` retained primary tab and drawer lifecycles with vault-locked teardown, GPU compositor-only springs on `transform`/`opacity` with zero main-thread spring loops, overlay query isolation, per-workspace CSS layout containment, single canonical `Connect` segmented tab strip with zero per-tab layout mutation, flat `20px` side-pane rail symmetry, symmetric `60px / 56px` bottom chrome across breakpoints, `Light | System | Dark` theme ordering with `System` centered, measured live `getBoundingClientRect()` pixel verification, and per-item error boundaries so a malformed record or stale chunk never crashes a workspace).
2. **Natural ADK intelligence with live tool-trace visibility:** Follow the [semantic boundary](consent-protocol/docs/reference/backend-semantic-boundary.md) (lean root tool surface with progressive `SkillToolset` disclosure, immutable per-turn prompt/tool prefixes for context caching, deterministic enforcement at execution and untrusted-read provenance boundaries rather than verbatim/regex or history-blind proposal gates, and sanitized multi-connector tool traces).
3. **One concise current source for docs:** Follow the [documentation standard](docs/development/documentation.md) (human clarity first, coding-agent contracts cleanly separated, zero em/en dashes, and `llms.txt` synchronized). Preserve unique uncommitted work and required evidence before removing any copy, rely on Git history instead of checked-in historical archives, and keep generated review/audit evidence in ignored local or CI artifacts under the [evidence policy](.agents/instructions.md).

## Delegation, worktrees, and local verification

- **Bounded parallel lanes:** Run independent work under the [delegation contract](.agents/skills/agent-orchestration-governance/references/delegation-contract.md), verify owned-process and temporary-resource cleanup after handoff, and close child sessions when supported.
- **Worktree lifecycle:** Bind every task-created worktree to an explicit canonical base branch (`dev`, `uat`, or `main`), merge unique changes into `origin/<base>` through the governed PR flow, fast-forward local base refs before teardown, and permanently remove task-created temporary worktrees after base-branch merge verification, peer-worktree process/dirty-tree/symlink audit, and handoff under the [local resource and process lifecycle gate](.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate); completion alone is not proof of cleanup.
- **Measure locally before pushing to `dev`:** Route the task via `./bin/hushh agents route-task <workflow-id>`. For storage, prefix-token, capability-broker, or pod wire contracts, run Tier-1.5 [Floci loopback wire verification](docs/development/quality/floci-multicloud-wire-verification.md) (`./bin/hushh protocol floci`). For runtime, pod, or UI changes, run the [localhost component stack](.agents/skills/repo-operations/references/branch-runtime-ops.md#runtime-terminals) (`proxy`, `backend --mode local --reload`, and `web --mode local` in agent-owned background terminals, plus connected LAN/physical-device checks when available) to inspect logs, latencies, errors, and `?perf=1` frame pacing in fast local loops.

| Task | Canonical command or skill |
| --- | --- |
| Route an engineering task | `./bin/hushh agents route-task <workflow-id>` |
| Pre-PR validation and advisory routing | `./bin/hushh agents pre-pr` (route open GitHub security advisories via `dependency-security-hygiene` into deduplicated companion PRs and track breaking upgrades on Project 79) |
| Documentation verification | `./bin/hushh docs verify` |
| Multi-cloud wire conformance (Tier-1.5) | `./bin/hushh protocol floci` |
| Route pull-request reviews | `./bin/hushh agents review-route --pr <number> --apply` |
| Governed owner-merge preflight | `./bin/hushh agents admin-merge --pr <number> --sha <head> --receipt <path>` |
| Verify or bump uniform `YY.M.N` version | `./bin/hushh release verify-versions` / `./bin/hushh release bump <YY.M.N\|--next>` |

## CI monitoring, operator authority, and release governance

- **One-way developer funnel, uniform `YY.M.N` versioning, and `UTC` release clock:** Follow [release control and versioning](docs/operations/releases/release-control-and-versioning.md) and `.agents/instructions.md`. Ordinary feature and fix PRs always target `dev`; multi-step work spanning multiple PRs tracks on Project 79 behind an off-by-default runtime switch outside `dev`. Direct PRs to `uat` fail closed in `PR Base Policy` unless they are a converged Release Train promotion (`train/*`, `release/*`, `ops/promote-dev-to-uat*`), a `main -> uat` parity sync (`ops/sync-main-to-uat*`), or an urgent UAT hotfix (`hotfix/uat-*`, requiring immediate back-sync to `dev`). Never hand-edit individual version manifests: `config/release-version.json` is the single source of truth across Web, Backend, Private Pods, iOS, and Android, and all release cutovers, month rollovers (`YY.M.1`), and status timestamps use **`UTC`**.

- **Event-driven CI watching:** Route CI work through `ci-watch-and-heal` or `release-readiness` and the `repo-operations` skill. Monitor active CI, merge queues, Cloud Builds, and deploys with a local event-driven shell watcher (`30-45s` shell poll, waking the model only on failure, conflict, queue ejection, or completion) rather than repeated model timers.
- **Dynamic operator authority and Admin SOP:** Before claiming a PR, review, merge, or deployment is blocked on missing access or another person, verify the authenticated operator's live identity and capabilities (`gh api user`, live `hushh-labs` team memberships including `pipeline-editors`, `deploy-production`, `deploy-uat`, `deploy-dev`, and `allowed-maintainers-to-approve`, plus active local GCP ADC for read-only cloud inspection) and apply the canonical [Admin Merge and Release SOP](.agents/skills/repo-operations/references/admin-release-sop.md).
- **Owner-merge and transition boundaries:** Do not ask an authorized `pipeline-editors` PR author for another reviewer merely because GitHub's native queue cannot count a self-review; prepare the read-only `./bin/hushh agents admin-merge` preflight receipt and run `--apply` only when the owner explicitly authorizes landing that exact verified head. Never waive required CI, never substitute raw `--admin` merge bypasses, and keep merge, deployment, and native release transitions separately authorized.
- **Calendar Release Train by default:** Follow the [release-train-parity skill](.agents/skills/release-train-parity/SKILL.md) as the default promotion contract across `dev`, `uat`, and `main`: back-sync upstream into `dev` first, promote verified batches on named release-train branches with 4-dimension parity checks (code ancestry, schema watermarks, runtime capability flags, and live cloud provenance), deploy UAT from exact qualified SHAs, and gate TestFlight/App Store distributions as separate authorized transitions.
- **Readiness and live-check guardrails:** Before changing any readiness check, probe, grader, or instruction text that a live check grades, follow the [readiness guardrails](.agents/skills/repo-operations/references/managed-provider-readiness.md#readiness-and-live-check-guardrails).
