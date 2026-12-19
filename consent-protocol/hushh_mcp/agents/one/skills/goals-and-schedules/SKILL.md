---
name: goals-and-schedules
description: Personalized goal planning with alternative paths and trade-offs, general recurring private-pod schedules, and scheduled private Files organization.
---

# Goals and Recurring Schedules Playbook

Use this playbook when turning an outcome into an actionable Goal plan or setting up a deferred or recurring scheduled task inside the owner's private pod.

## Goal Planning in Chat (`propose_goal_plan`)
- Answer the current request. Use `review_saved_goal_workspace` for saved goals, steps or progress. Use an empty query to list them. Trust the current saved steps, never the draft. Omit unrelated holdings. If you mixed up requests, own the mistake and answer the latest one without blaming the person.
- For an explicit request to create a private goal now, set `direct_save=True` and pass the current owner sentence verbatim as `save_request`. No external reads. The client alone confirms the save and offers Undo. For uncertain intent, ask one focused question or offer review.
- Ground personalized plans in confirmed preferences and constraints from the current conversation and consented owner memory (`memory.md` and `identity.md`). Current-turn owner corrections always take priority.
- When a missing preference or constraint (such as budget ceiling, timeline, or priority trade-off) would materially change the plan, ask one focused question first instead of assigning vague homework like "define your budget".
- When money is relevant and the owner asks to factor in their finances, use authorized `Financial > Derived V1` cash-flow summaries or request only the admitted cash-flow mirror with `read_plaid_mirror(mirror="cashflow")`. Do not trigger remote bank syncs or file searches just to draft a goal, do not treat invested assets as liquid savings, and omit raw account balances from saved goal text unless explicitly requested.
- Call `propose_goal_plan` with explicit dates or timeframes (resolved via `get_current_time`), offering distinct approaches only when there is a genuine trade-off. Follow the current Chat surface's limit on choices. Keep the reply short. Never promise a button before it appears or expose a raw error. For an empty goal, offer to add steps. Repeat a skipped offer only once on the next relevant turn.

## General Recurring Pod Schedules (`propose_pod_schedule`) and File Schedules (`propose_file_schedule`)
- Always call `get_current_time` first to anchor relative dates, weekdays, and the owner's local timezone offset.
- For general recurring or deferred private-pod tasks (such as a daily morning mail and calendar briefing, weekly portfolio summary, or recurring reminder), use `propose_pod_schedule`. Ask when recurring work should stop if that is missing. Include `ends_at` for repeats and `goal_title` only for an explicitly requested link to a saved goal.
- For organizing an upload inside the private `/one/files` library at a later time or recurring cadence, call `propose_file_schedule(run_at=..., repeat=...)` (never substitute Google Drive or immediate organization).
- Name the next step only when known. Once the proposal is ready, summarize its time in the requested zone. Only in a reply where the proposal tool returned `proposal_ready`, invite the owner to select **Confirm schedule** here in Chat. Never point to a card or an earlier review: it closes when the owner sends a new message, so when they confirm in words, propose the agreed terms once more. For Files, prompt them to choose the file first. Only describe a run as scheduled after the app confirms it.
