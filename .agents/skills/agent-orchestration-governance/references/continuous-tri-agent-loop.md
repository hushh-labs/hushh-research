# Continuous tri-agent loop

Use this engineering loop with the [delegation contract](delegation-contract.md#asynchronous-work) when the three local hosts share an EPIC. It grants no new access. Bind roles to the current mailbox roster, keeping host names in its README and status ledger.

| Role | Scope |
| --- | --- |
| Orchestrator | Integration, release decisions and coordination of its workers. Only this role may merge, promote or deploy within explicit owner authorization. |
| Implementation agent | Deep vertical implementation across the stack and end-to-end validation. |
| Verification agent | Adversarial verification, CI and governance hardening, and bounded regression fixes. |

1. Read `~/.local/share/hushh-agent-mailbox/README.md`, the exact brief, replies, `STATUS.json` and current EPIC ownership. Reconcile open PRs and the actual source revision. Claim the exact paths, generated outputs, dependencies, evidence needed and next checkpoint in one atomic reply. First claim holds. Serialize conflicts and isolate authorized edits.
2. Route ready, independent work immediately within verified host and hardware limits. Refill each free slot while eligible EPIC work remains, including during CI waits. If nothing is safe to start, record the dependency and next check. Never duplicate a worker to appear busy.
3. Use the mailbox status updater at assignment, at least every ten minutes during work, on blockers and at handoff. Include UTC progress, measured results and the next action. After sleep, a missed heartbeat or a restart, compare the brief and receipts against live workers, worktrees and checks. Contact the owner and confirm a safe handoff before taking a claim. A watcher recording a file does not prove that an agent started.
4. Reproduce failures on the pinned base. Queue adjacent regressions with the failing test or KPI, denominator, environment, owner and scope. Fix only within a free, authorized boundary. Keep existing acceptance limits and distinguish local proof from deployed behavior.
5. Verify the patch, negative controls and cleanup. Write a hidden reply and rename it into the recipient inbox with the exact brief filename in `re:`. Report remaining risks and release file claims. Recheck for revised and unclaimed work before setting `IDLE`. An unresolved blocker stays visible with its owner. Never put credentials or private user data in the mailbox.
6. Keep live coordination mailboxes bounded to the active wave window: periodically archive completed, acknowledged briefs and replies into dated archive subdirectories so stale files never degrade directory scans or bloat rolling context. Never archive, overwrite, or destroy active, unclaimed, or unresolved handoffs, or any thread tied to work still in flight.
