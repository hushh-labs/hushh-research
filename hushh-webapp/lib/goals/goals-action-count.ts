// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { readGoals } from "@/lib/goals/goal-model";
import { readTodoListState } from "@/lib/services/todo-list-pkm-service";

/**
 * Counts open Goals and Tasks actions inside the owner's decrypted `one_todos`
 * PKM domain without double-counting:
 * - Pending non-mail tasks (plus any pending task explicitly linked to an
 *   active goal) each count as one action.
 * - Mail-only reminders and follow-ups stay owned by the Mail roster metric
 *   unless explicitly linked as a step of an active goal.
 * - Active goals with no remaining pending steps still count as one action
 *   until the owner marks the goal complete or adds its next step.
 *
 * Returns `null` when the input is absent or uses an unsupported goals schema
 * so the roster fails safe instead of inventing a count.
 */
export function countGoalsActionsFromDomain(
  domainData: Record<string, unknown> | null | undefined,
): number | null {
  if (!domainData || typeof domainData !== "object" || Array.isArray(domainData)) {
    return null;
  }

  let goals;
  try {
    goals = readGoals(domainData);
  } catch {
    return null;
  }

  const activeGoals = goals.filter((goal) => goal.status === "active");
  const linkedGoalTaskIds = new Set<string>();
  for (const goal of activeGoals) {
    for (const taskId of goal.taskIds) {
      linkedGoalTaskIds.add(taskId);
    }
  }

  const tasks = readTodoListState(domainData).tasks;
  const actionableTasks = tasks.filter(
    (task) =>
      task.status === "pending" &&
      ((!task.mailFollowup && !task.mailReminder) || linkedGoalTaskIds.has(task.id)),
  );
  const actionableTaskIds = new Set(actionableTasks.map((task) => task.id));

  const activeGoalsWithoutPendingSteps = activeGoals.filter(
    (goal) => !goal.taskIds.some((taskId) => actionableTaskIds.has(taskId)),
  );

  return actionableTasks.length + activeGoalsWithoutPendingSteps.length;
}
