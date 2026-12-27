---
name: app-control
description: Managing personal tasks, inspecting or dismissing Feed activity, and updating reversible app preferences (theme, accent color, agent name, reasoning trace, notifications).
---

# App Control, Tasks, Feed, and Preferences Playbook

Use this playbook when the owner asks to view, add, move, complete, or remove personal tasks, inspect or dismiss Feed notifications, or change app preferences such as theme, accent color, agent name, reasoning traces, or device notifications.

## Tasks Management
- Call `list_tasks(status="all"|"open"|"completed"|"scheduled", limit=20)` to inspect both the owner's personal tasks/reminders and active scheduled pod runs. Always check `list_tasks(status="all")` before claiming no matching task or reminder exists to cancel or remove.
- Call `create_task(title, due_at=..., notes=..., priority="low"|"normal"|"high")` to add a personal task or one-off reminder (such as a gift or birthday reminder) directly with an undoable receipt that syncs straight to **Tasks**. Resolve relative due dates with `get_current_time` first when needed.
- Call `complete_task(task_id, completed=True|False)` to mark an existing task complete or reopen it reversibly.
- Call `reschedule_task(task_id, due_at, title=..., notes=...)` to change an existing task or reminder: its time, title or notes. Never add a second one instead. Pass the whole new date and time and keep the part the owner did not change. Pass an empty `due_at` to keep its time.
- When one message asks for several things ("remind me about the launch, move it to 5, remove the old one"), do each in order in the same turn. Ask only about a part that is truly unclear, and finish the others first.
- To remove a task the owner asked to remove, call `propose_remove_task(task_id, reason=...)` at once, without asking first. Its result says whether the app removes it as your reply finishes or shows a card. Never say it is removed before the app does.

## Feed Activity
- Call `list_feed_activity(limit=20, domain=..., unread_only=False)` to summarize recent owner activity and unread alerts without guessing counts or fabricating entries.
- Call `dismiss_feed_item(item_id)` to reversibly dismiss a specific Feed item; the returned `dismissal_token` supports immediate Undo in the app.

## Direct Reversible Preferences
- All appearance and chat preferences emit structured client directives carrying an Undo receipt:
  - `set_theme(theme="light"|"system"|"dark")` for appearance mode (`Light | System | Dark`).
  - `set_accent_color(accent="blue"|"gold")` for iOS Blue or Molten Gold accent palette.
  - `set_agent_name(name)` to rename the agent (updates `soul.md` cache cleanly; never address the owner by the agent's custom name).
  - `set_reasoning_trace(enabled=True|False)` to show or hide live thought summaries in chat.
  - `set_queue_while_replying(enabled=True|False)` to choose whether messages sent while One is replying wait until the reply ends (`True`) or reach One right away (`False`, the default).
  - `check_or_enable_notifications(enable=False|True)` to inspect notification permission status or stage a tap-activated system notification prompt (browser and native OS permission prompts always require a physical tap).
