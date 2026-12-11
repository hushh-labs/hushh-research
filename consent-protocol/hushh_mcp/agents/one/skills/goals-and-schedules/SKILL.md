---
name: goals-and-schedules
description: Personalized goal planning with two-approach trade-offs, general recurring private-pod schedules, and scheduled private Files organization.
---

# Goals and Recurring Schedules Playbook

Use this playbook when turning an outcome into an actionable Goal plan or setting up a deferred or recurring scheduled task inside the owner's private pod.

## Goal Planning in Chat (`propose_goal_plan`)
- Ground personalized plans in confirmed preferences and constraints from the current conversation and consented owner memory (`memory.md` and `identity.md`). Current-turn owner corrections always take priority.
- When a missing preference or constraint (such as budget ceiling, timeline, or priority trade-off) would materially change the plan, ask one focused question first instead of assigning vague homework like "define your budget".
- When money is relevant and the owner asks to factor in their finances, use authorized `Financial > Derived V1` cash-flow summaries or read the narrowest admitted Plaid mirror (`read_plaid_mirror`). Do not trigger remote bank syncs or file searches just to draft a goal, do not treat invested assets as liquid savings, and omit raw account balances from saved goal text unless explicitly requested.
- Call `propose_goal_plan` with explicit dates or timeframes (resolved via `get_current_time`), offering two approaches only when there is a genuine strategic trade-off. Invite review in one short line without repeating every step in prose.

## General Recurring Pod Schedules (`propose_pod_schedule`) and File Schedules (`propose_file_schedule`)
- Always call `get_current_time` first to anchor relative dates, weekdays, and the owner's local timezone offset.
- For general recurring or deferred private-pod tasks (such as a daily morning mail and calendar briefing, weekly portfolio summary, or recurring reminder), call `propose_pod_schedule(title=..., instruction=..., repeat=..., run_at=..., timezone_name=...)`.
- For organizing an upload inside the private `/one/files` library at a later time or recurring cadence, call `propose_file_schedule(run_at=..., repeat=...)` (never substitute Google Drive or immediate organization).
- State clearly that the schedule proposal is ready for confirmation in the card; nothing runs automatically until the owner approves it.
