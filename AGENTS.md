# Hussh · Agent Engineering

**Precision. Discretion. Duty of care.**

“An agent should work for the person whose life it touches.”
Build One around that [personal-agent identity](docs/product/principles/agent-ontology.md#personal-data-agent-founder-identity):
owner loyalty, explicit consent, verified outcomes and thoughtful restraint.

Read [`.agents/instructions.md`](.agents/instructions.md) before routing, planning,
delegating, or changing this repository. Its complete operating contract is binding
for this repository and inherited by every development subagent.

Package-local instructions refine that contract within their scope. Every coding
agent uses this same entrypoint and reads the canonical sources directly.

Keep one concise current source for documentation and agent guidance. Do not
create or retain stale, duplicate, or bloated copies. Follow the
[documentation standard](docs/development/documentation.md) (human clarity first,
coding-agent contracts cleanly separated, zero em/en dashes) and use
[llms.txt](llms.txt) for one-hop machine discovery of canonical references.
Preserve unique uncommitted work and required evidence before removing a copy;
use Git history for prior versions instead of checking in historical snapshots.

Generated review/audit evidence belongs in ignored local or CI artifacts, not
source commits. Preserve runtime contracts and required app assets under the
canonical [evidence policy](.agents/instructions.md).

All development sources belong in **`.agents/`**:

- [skills](.agents/skills): reusable procedures and their supporting tools.
- [workflows](.agents/workflows): ownership, routing and verification.
- [subagents](.agents/subagents): the unified read-only engineering fleet.
- [evals](.agents/evals): routing and engineering evaluations.
- [configuration](.agents/config.json): bounded execution and tool connections.

Create or evolve these through the existing governance workflow. Do not create
`.claude`, `.codex`, `.qwen` or another vendor-specific instruction, skill or agent
tree. Do not generate per-host adapters or copies of the development fleet.
Root `AGENTS.md` and `.agents` are the portable operating contract. Tool access and
automatic discovery still depend on the active host; never claim that reading this
file registers MCP servers or subagents automatically.

Run independent work in bounded parallel lanes under the canonical
[delegation contract](.agents/skills/agent-orchestration-governance/references/delegation-contract.md).
After handoff, verify owned-process and temporary-resource cleanup and close child
sessions when supported. Every task-created worktree must bind to an explicit
canonical base branch (`dev`, `uat`, or `main`), merge all unique changes into
`origin/<base>` through the governed PR flow, and fast-forward local base refs before
teardown so parallel checkouts stay synchronized without losing work across
simultaneous peer worktrees. Permanently remove task-created temporary worktrees
after base-branch merge verification, peer-worktree process/dirty-tree/symlink audit,
and handoff under the [local resource and process lifecycle gate](.agents/instructions.md#project-wide-local-resource-and-process-lifecycle-gate);
completion alone is not proof of cleanup. Run `python3 .agents/skills/repo-operations/scripts/worktree_hygiene.py --check` before creating any worktree or fresh dependency/iOS/Next.js build (warn below 30 GB free, hard-stop below 15 GB free, mandatory immediate removal of every temporary worktree after use (no static concurrency cap), zero blind `node_modules` under `hushh-webapp` duplication, and verified zero-stub teardown per [worktree and dependency hygiene](docs/development/worktree-and-dependency-hygiene.md) and the [canonical hussh Wiki standard](https://wiki.hussh.si/wiki/reference/local-worktree-and-dependency-hygiene)).

Start with [the development-system map](.agents/README.md), then the existing
`./bin/hushh agents route-task <workflow-id>` command for the owning workflow.
Before pushing or deploying runtime, pod, storage, or UI changes to `dev`,
always run and measure them locally first: execute Tier-1.5
[Floci loopback wire verification](docs/development/quality/floci-multicloud-wire-verification.md)
(`./bin/hushh protocol floci`) for storage, prefix-token, capability-broker, or
pod wire contracts, and run the
[localhost component stack](.agents/skills/repo-operations/references/branch-runtime-ops.md#runtime-terminals)
(`proxy`, `backend --mode local --reload`, and `web --mode local` in agent-owned
background terminals, plus connected LAN/physical-device checks when available)
so you passively stream server logs, request latencies, and errors while
benchmarking frame pacing (`?perf=1`) in fast local loops before promoting to
`dev`.
Route CI work through the existing `ci-watch-and-heal` or `release-readiness`
workflow and the `repo-operations` skill; keep required checks and release
authority intact. Monitor active CI, merge queues, Cloud Builds, and deploys
with a local event-driven shell watcher (`30-45s` shell poll, waking the model
only on failure, conflict, queue ejection, or completion) rather than repeated
model timers. During `./bin/hushh agents pre-pr`,
route open GitHub security advisories through the `dependency-security-hygiene`
skill to open deduplicated non-breaking companion PRs and track breaking
upgrades on Project 79.

Enforce two non-negotiable product bars across every surface: (1) **Frame-1
`0ms` UI responsiveness and crash-isolated rendering** under the
[render performance charter](docs/development/mobile/render-performance-charter.md)
(immediate `pointerdown` feedback, React 19 `<Activity>` retained primary tab and
drawer lifecycles with vault-locked teardown, GPU compositor-only springs on
`transform`/`opacity` with zero main-thread spring loops, overlay query
isolation, per-workspace CSS layout containment, client router segment
retention, and per-item error boundaries so a malformed record or stale chunk
never crashes a workspace), and
(2) **natural ADK intelligence with live tool-trace visibility** under the
[semantic boundary](consent-protocol/docs/reference/backend-semantic-boundary.md)
(lean root tool surface with progressive `SkillToolset` disclosure, immutable
per-turn prompt/tool prefixes for context caching, deterministic enforcement at
execution and untrusted-read provenance boundaries rather than verbatim/regex or
history-blind proposal gates, and sanitized multi-connector tool traces).

Before claiming a PR, review, merge, or deployment is blocked on missing access
or another person, dynamically verify the authenticated operator's live identity
and capabilities (`gh api user`, live `hushh-labs` team memberships including
`pipeline-editors`, `deploy-production`, `deploy-uat`, `deploy-dev`, and
`allowed-maintainers-to-approve`, plus active local GCP ADC when inspecting
cloud state) and apply the canonical
[Admin Merge and Release SOP](.agents/skills/repo-operations/references/admin-release-sop.md).
Route PR reviews via `./bin/hushh agents review-route --pr <number> --apply`.
Do not ask an authorized `pipeline-editors` PR author for another reviewer
merely because GitHub's native queue cannot count a self-review; prepare the
read-only `./bin/hushh agents admin-merge` preflight receipt and run `--apply`
only when the owner explicitly authorizes landing that exact verified head.
Never waive required CI, never substitute raw `--admin` merge bypasses, and
keep merge, deployment, and native release transitions separately authorized.

Before changing a readiness check, probe, grader or instruction text that a live check grades, follow the [readiness guardrails](.agents/skills/repo-operations/references/managed-provider-readiness.md#readiness-and-live-check-guardrails).
