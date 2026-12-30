---
name: planning-board
description: Use when inspecting, summarizing, creating, triaging, or updating work on the active Hussh Action Items (Project 79) GitHub board or reading historical Project 73 records.
---

# Hussh Planning Board Skill

## Purpose and Trigger

- Primary scope: `planning-board-intake`
- Trigger on `Hussh Action Items` (Project 79) board summaries, issue-backed board item creation, `YY.M.N` milestone binding, triage, and field updates.
- Board selection: `board_ops.py --board action-items` (default, active Project 79, `Inbox -> Accepted -> In Progress -> Ready for QA -> Done` lifecycle). Closed Project 73 (`--board engineering-core`) is retired for new intake and kept strictly for historical read-only queries. Resolve statuses and fields against the live catalog; see the per-board references.
- Avoid overlap with `repo-operations` and `repo-context`.

## Coverage and Ownership

- Role: `owner`
- Owner family: `planning-board`

Owned repo surfaces:

1. `.agents/skills/planning-board`

Non-owned surfaces:

1. `repo-operations`
2. `repo-context`

## Do Use

1. Summarizing board activity by date window or repository slice.
2. Creating issue-backed board work in `hushh-labs/hushh-research`.
3. Updating required board metadata and verifying the resulting project-item state.
4. Normalizing or updating issue labels when the user asks for label hygiene.
5. Writing implementation-task handoffs for human owners and coding agents.

## Do Not Use

1. CI, deploy, branch-protection, or PR-approval workflows.
2. Broad repo-orientation work.
3. Product implementation or docs-home governance.

## Read First

1. `.agents/skills/planning-board/references/engineering-core-board.md`
2. `.agents/skills/planning-board/references/action-items-board.md`
3. `docs/development/repository-map.md`
4. `docs/operations/coding-agent-mcp.md`
5. `.agents/skills/planning-board/references/task-handoff.md`

## Workflow

1. Resolve live issue/project state, the canonical body and existing comments before creating or updating a task; edit the matching writer-owned record instead of posting duplicate updates.
2. Verify the active writer identity before mutation; honor the user's CLI/connector preference. A CLI requirement means using the authenticated `gh` identity, not connector credentials.
3. For implementation tasks, follow `references/task-handoff.md`: use numbered phases starting with Phase 0 planning and alignment; open with Owner, Lead and Environment labels, followed by human-review status; link verified people; write a plain, jargon-free human decision brief with actual review status, and phase-matched agent instructions. Keep paths, code names, commands, timings and technical inventories in agent guidance; never use em or en dashes, and recheck audience placement on every edit.
4. When creating new work, create the issue before its board item; otherwise edit the canonical issue in place.
   For Action Items, intake starts in `Inbox`; use the selected board reference for acceptance, ownership, and scheduling rules.
5. Re-read the issue and board state after editing; verify people/reference links, preserved decisions and actual field values rather than trusting cached output.
6. When reporting work back to the user, always use the stable task shape `#<number> <title>`.
7. When the user asks for labels, treat labels as a first-class part of the task update instead of leaving them implicit.
8. Do not move sprint or reset dates on existing tasks unless the user explicitly asks for that metadata change.
9. Do not use bare issue numbers in summaries, status lists, overdue lists, or change logs when the title is available.
10. When implementation is complete but acceptance remains, use the selected board's review state: `In review` on Project 73 or `Ready for QA` on Project 79. Keep unfinished implementation active; never invent a status option or infer deployment acceptance from source completion.
11. Use `Done` only when the work is accepted and the issue state or acceptance evidence agrees with completion.
12. Main EPICs and their board updates use the same `For humans` and `For coding agents` split. Every PR in the workstream links to the EPIC with `Refs: #<epic>`; update the board when a PR lands or scope moves.
13. Before and after broad cleanups, run `board_ops.py audit-state` and resolve drift deliberately.
14. For duplicate board tasks, preserve scope and traceability in the canonical issue before removing the duplicate project item with `board_ops.py remove-task`. Use the description when comments are disallowed; do not mark duplicates as `Done`.
15. For every plan and EPIC, give the best case, worst case, most likely cause of delay and history used. Follow the [estimate rules](../../instructions.md#estimate-plans-and-epics) when scope changes and score the result at completion.

## Handoff Rules

1. If the task is broad repo orientation, start with `repo-context`.
2. If the task is CI, deploy, or branch protection, use `repo-operations`.
3. If the task becomes product coding or docs governance, route to the correct owner skill for that domain.

## Required Checks

```bash
python3 -m py_compile .agents/skills/planning-board/scripts/board_ops.py
python3 .agents/skills/planning-board/scripts/board_ops.py summary --from 2026-04-01 --to 2026-04-07
python3 .agents/skills/planning-board/scripts/board_ops.py audit-state
```
