# repo-operations — Anti-Rationalization Table

| Rationalization | Reality |
|---|---|
| "It's cleaner to do this on a second fresh branch beside an open PR" | The Branch Discipline Gate (`.agents/instructions.md`, HARD RULE) allows an ephemeral registered task worktree branched from fresh `origin/<active-base>` for a new task, but forbids spawning duplicate "phase N" branches or leaving temporary worktrees/branches uncleaned after integration. |
| "I'll switch back to their branch later" | NEVER end a task with the developer parked elsewhere. "Later" is how agents have repeatedly stranded the developer — the gate exists because this actually happened. |
| "The red check is in someone else's lane" | "Treating a red check as someone else's problem" — triage and route it to the owning skill; unrouted red checks compound. |
| "Rerun fixed it, moving on" | "Stopping after rerun without monitoring terminal state" — a rerun that lands green without a cause classification is a masked flake or a masked regression. Watch to terminal state. |
| "It merged, so it deployed" | "Treating every merge as an implicit downstream UAT deploy instead of a separate explicit dispatch" — deploys are explicit dispatches with their own evidence. |
| "Hotfix is on main, incident closed" | "Landing a hotfix on main without back-syncing it into the preserved developer branch" leaves the developer branch carrying the bug. Back-sync is part of the fix. |
| "PR feedback authority covers the queue too" | "Not distinguishing PR feedback from queue authority or post-merge deploy authority" — three separate authorities; holding one grants neither of the others. |
| "Env parity probably held since last deploy" | Env/secret parity is verified per rollout, not assumed from history — parity drift is silent until the deploy that hits it. |

## Red Flags

- Mutating files on a stale root checkout instead of syncing the active base (`dev`/`uat`) and working inside a registered task worktree, or leaving task worktrees/branches uncleaned after merge
- A handoff message that does not state the final branch and cleanup performed
- A rerun-to-green with no cause classification recorded
- A deploy claim with no Cloud Build/Cloud Run evidence attached
- An incident closed while the developer branch still lacks the fix

## Field Lessons (2026-09-02 Wallet Release)

- **Deploy-surface edits require local arg-cap and manifest proof before PR:** When `deploy/`, workflow substitutions, or agent manifests change, run `consent-protocol/tests/test_cloudbuild_step_arg_limit.py` (`10,000`-char Cloud Build per-arg cap) and `consent-protocol/scripts/verify_managed_vertex_runtime.py` manifest collection with the lane's `HUSSH_GEMINI_TEXT_MODEL`; rerun pytest after any `mypy` fix because `protocol` halts on `mypy` before reaching `pytest`.
- **A lane's Gemini project differs from its deploy project:** UAT deploys to `hushh-pda-uat` while managed Gemini traffic routes through `hushh-gemini-bridge`; probe the lane's Gemini project before flipping fleet model switches.
- **Prove run conclusions, never watcher exit codes:** Always verify `gh run view <id> --json conclusion` and individual job conclusions rather than trusting `gh run watch --exit-status` alone.
- **Keep serving checkouts parked on the active base:** Never switch a localhost-serving checkout onto a release branch; isolate scratch and release assembly inside ephemeral worktrees and fast-forward the base after landing.
