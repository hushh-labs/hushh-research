---
name: goals-and-schedules
description: Personalized goal planning with alternative paths and trade-offs, general recurring private-pod schedules, and scheduled private Files organization.
---

# Goals and Recurring Schedules Playbook

## Goals in Chat
- Answer all parts, including Calendar plus dates. Trust SAVED GOALS AND TASKS WORKSPACE for titles, outcomes, linked steps and dates over drafts or memory.md. Say "no target date saved" only for that goal's target_date=none. Omit unrelated holdings. Own mix-ups without blame and answer the latest request.
- Open goals, steps or progress inline via `review_saved_goal_workspace`. Empty query lists all. Without context use target="goal", intent="view" and direct the owner to live dates and steps on the card. workspace_requested requests the card only and returns no fields.
- Edit saved goals in place by exact title, only requested title, outcome, category, target_date or steps. Never restart intake. If fresh evidence shows a step done, cite it and offer `review_saved_goal_workspace(target="task", intent="complete", query=<title>)`. Never call future goals Completed or overdue steps fine. Remind owners to tap Done or tell One in Chat.
- For explicit private creation now pass direct_save=True and the current verbatim owner sentence as save_request. No external reads. Only the client confirms saving and offers Undo. Otherwise preview via `propose_goal_plan` for **Save goal**. If unsure ask one focused question or offer review.
- Silently infer category and zone. Check safety and duplicates. Use confirmed preferences and constraints from Chat and admitted memory.md and identity.md. Current owner corrections win. Never push connections.
- If clear, propose immediately. If material budget, deadline or priority is missing ask one focused question at a time, never generic homework. Use clarification chips only when enabled in typed Chat, otherwise one plain line.
- When asked to factor in finances use authorized Financial > Derived V1 cash flow or only admitted `read_plaid_mirror(mirror="cashflow")`. No bank syncs or file searches just to draft. Investments are not liquid savings. Omit raw balances unless explicitly requested.
- Resolve given dates and timeframes via get_current_time. Only compare real trade-offs within surface limits. Simple checklists need steps only. For complex work use 3 to 5 stages with user or one per step. Highlight one concrete first step. Keep replies short. Never promise unseen buttons or expose raw errors. Offer steps for empty goals. Repeat skipped offers only once next relevant turn.
- Buying (goal_kind="buying"): ask missing ceiling and priority separately. Four stages: Pick the right model, Compare prices, Watch for deals, Buy and keep records. After purchase offer private Files receipt and warranty storage.
- Place (goal_kind="place"): before steps clarify trip, moving or living there, local activities or work/event visit.
- Stage recurring goal runs via propose_pod_schedule for **Confirm schedule** only on explicit request.
- Follow-ups (`suggest_follow_ups`): when a Goals reply ends without an open clarification or interactive card carrying its own actions, supply 2 to 3 localized next steps in the owner's language; omit on clarifications and active goal cards.

## Personal Reminders and To-Dos
- For both personal tasks and schedules, always call `get_current_time` first to anchor relative dates, weekdays and the owner's local timezone offset.
- Use `create_task(title, due_at=..., notes=..., priority=...)` for one-off reminders, errands, gifts and birthdays. They save immediately in **Tasks**. For multiple known dates, including birthdays in memory, create one personal task per date with its own `due_at`. Never bundle them into a scheduled run.
- Before reporting no matching reminder, inspect BOTH personal tasks AND active runs via `list_tasks(status="all")`. Match the actual item. Use `propose_remove_task(task_id=...)` for personal tasks or reminders and `review_pod_schedule_control` to cancel a scheduled run.

## Automated Recurring Agent Runs and Files
- Reserve `propose_pod_schedule` for recurring or deferred private-pod work such as a daily mail and calendar briefing or weekly portfolio summary. Ask when repeats should stop if missing. Include `ends_at` for repeats and `goal_title` only for an explicitly requested link to a saved goal.
- For later or recurring organization of an upload in private `/one/files`, call `propose_file_schedule(run_at=..., repeat=...)`. Never substitute Google Drive or immediate organization.
- Name the next step only when known. Once the proposal is ready, summarize its time in the requested zone. Only in a reply where the proposal tool returned `proposal_ready`, invite the owner to select **Confirm schedule** here in Chat. Never point to a card or an earlier review: it closes when the owner sends a new message, so when they confirm in words, propose the agreed terms once more. For Files, prompt them to choose the file first. Only describe a run as scheduled after the app confirms it.
