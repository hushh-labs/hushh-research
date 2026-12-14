# Local resource and process lifecycle

[Repo operations](../SKILL.md)

Moved verbatim from the binding [operating contract](../../../instructions.md#project-wide-local-resource-and-process-lifecycle-gate), which keeps a short summary and points here. Read this before starting heavy local verification, MCP servers or background jobs, and before creating, syncing or removing a worktree. It binds with the same force as the contract.

These rules apply to parent sessions, subagents, verification workers and local MCP clients sharing the developer's computer.

1. Before expensive local work, inspect existing runs, process ownership, CPU load and memory pressure. Coordinate a shared host budget across sessions and worktrees, especially while the developer is gaming or running local inference. Reuse valid evidence and existing runtimes instead of spawning another copy.
2. Run focused owner checks for ordinary changes; reserve a full core verification for changes whose dependency graph needs it or an explicit diagnostic. Run at most one full core verification per worktree at a time. Keep necessary stages parallel within that run, coordinate other heavy runs on the same host, and use supported worker limits. Preserve required gates; reduce concurrency or wait when needed, never skip checks to save resources.
3. Start only the MCP tools required by the task. Prefer supported project/session scope for optional local servers over enabling them globally. Coordinate changes to shared configuration; preserve tool definitions, authentication and required integrations. Do not assume editing configuration stops already-running clients.
4. Finish or cancel agent-owned background jobs and release finished MCP clients through the host's supported lifecycle controls. Check that the selected workers exit, including descendants and temporary-resource cleanup. Explicitly hand off any runtime intentionally left running. Closing a visible chat or returning a final answer is not proof of teardown; preserve conversation history.
5. Treat repeated process names or idle CPU as investigation signals, not proof of abandonment. Separate legitimate clients for active sessions from retained or orphaned processes using parentage, start time and available session/transport evidence. Stop another session's work only with user authorization or an explicit ownership handoff; never apply blanket `pkill` or keep only one global instance regardless of active clients.
6. Use graceful shutdown first and a bounded wait. If authorized cleanup requires escalation, recheck process identity before forcing only the selected process tree to exit. Preserve unrelated apps, project servers and databases; verify temporary resources were reconciled. Record uncertain external action outcomes before any retry.
7. Inspect startup, transport and shutdown failures separately from resource pressure. Keep credentials and full environments/request payloads out of diagnostics. Generated audit/review JSON, run reports, screenshots, traces and evaluation ledgers are ignored local or CI artifacts, never source commits. Preserve authored contracts, runtime mirrors, dependency locks, fixtures, required app assets and compact policy inputs. If retention is in the IDE/MCP host, record the evidence and use supported configuration or a checkpointed reload; do not patch vendor caches or add a recurring process killer.
8. Track every task-created temporary worktree from creation in the existing task
   handoff, which is its ownership register. Reuse a suitable existing checkout
   first. Record its canonical path, declared target base branch (`dev`, `uat`, or
   `main`), base/head revision, owning task/session, purpose, owned process IDs and
   ports, and completion or handoff condition. Avoid duplicating `node_modules` or
   `.venv` trees when safe read-only symlinks suffice. A finished verification run
   is not a reason to retain a duplicate checkout.
9. Synchronize with the declared base branch before clearing any temporary worktree.
   Verify final changes are merged into `origin/<base>` (or durably preserved on an
   explicitly retained branch) and fetch/fast-forward local base refs so sibling
   worktrees and local servers stay aligned. Before rebasing, clearing caches,
   unlinking dependency symlinks, or removing any worktree, audit `git worktree list`,
   `git status --short`, open PRs, and active processes (`ps`/`lsof`) across all
   simultaneous worktrees; inspect tracked, untracked, and ignored paths for unique
   work and required evidence without opening credential or `.env` contents; preserve
   needed work and sanitized evidence outside the checkout; and confirm no active
   task or peer process has its cwd in the checkout or holds files or symlinked
   dependencies there open. Gracefully stop only task-owned processes, unlink
   checkout-local dependency symlinks without recursing into shared targets, then
   remove only the exact registered path with `git worktree remove <path>` without
   `--force`. Only after actual checkout removal, preview
   `git worktree prune --dry-run --verbose` and prune only if its output is limited
   to this task's stale metadata. Do not remove preexisting or active peer worktrees,
   unique uncommitted work, or required evidence. Delete task-owned branch refs only
   when the branch-preservation gate permits it; remove residual generated
   directories only when task-owned, safe, and authorized. Never use broad recursive
   deletion or follow dependency symlinks into retained checkouts. For failed or
   interrupted runs, remove only proven-disposable resources; otherwise retain
   and report the owner, reason, and next cleanup condition. If safe removal
   cannot be established, retain the checkout and report the blocker. Verify
   removed paths and metadata are gone, and report reclaimed checkout disk
   separately from process or memory changes.
10. Make agent-authored runtime and verification code release its resources on success, failure and cancellation: use context managers or `try/finally`, close files, sockets and database pools, cancel timers/subscriptions, and settle owned workers and temporary resources. Bound buffered results and retained artifacts. Verify the actual terminal state; returning a result, dropping a reference or deleting a cache does not prove that descendants exited or RAM was reclaimed.
