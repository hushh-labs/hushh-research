// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Projects active Goals and Tasks planning metadata into Private Pod Agent-Custody
 * (`PUT /api/one/pod/goals-plan`) when the owner is connected to a Confidential
 * Sandbox or BYOC Private Pod.
 *
 * Plane C secrets never enter this payload; background consumption on the Pod
 * remains strictly fenced by `session_only_lockdown` and `background_prep_enabled`.
 */

import { readGoals, type Goal } from "@/lib/goals/goal-model";
import { ApiService } from "@/lib/services/api-service";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { readTodoListState, type TodoItem } from "@/lib/services/todo-list-pkm-service";

const MAX_PROJECTED_GOALS = 32;
const MAX_PROJECTED_TASKS = 64;
const MAX_TASK_LINKS_PER_GOAL = 32;
const POD_GOALS_SYNC_TIMEOUT_MS = 6_000;

export interface ProjectedGoalWire {
  id: string;
  title: string;
  outcome: string;
  status: "active" | "paused" | "completed" | "cancelled";
  target_date: string | null;
  task_ids: string[];
  revision: number;
  updated_at: string;
}

export interface ProjectedTaskWire {
  id: string;
  title: string;
  status: "pending" | "done";
  due_at: string | null;
  revision: number;
  updated_at: string;
}

export interface PodGoalsPlanWirePayload {
  goals: ProjectedGoalWire[];
  tasks: ProjectedTaskWire[];
  source_updated_at: string;
}

const lastSyncedFingerprintByUser = new Map<string, string>();

function mapGoalStatus(status: Goal["status"]): ProjectedGoalWire["status"] | null {
  if (status === "active") return "active";
  if (status === "completed") return "completed";
  if (status === "archived") return "paused";
  return null;
}

function mapGoal(goal: Goal): ProjectedGoalWire | null {
  const mappedStatus = mapGoalStatus(goal.status);
  if (!mappedStatus) return null;
  const title = goal.title.trim().slice(0, 240);
  if (!title) return null;
  return {
    id: goal.id,
    title,
    outcome: (goal.outcome ?? "").trim().slice(0, 1000),
    status: mappedStatus,
    target_date: goal.targetDate ?? null,
    task_ids: (goal.taskIds ?? []).slice(0, MAX_TASK_LINKS_PER_GOAL),
    revision: Math.max(1, Math.trunc(goal.revision || 1)),
    updated_at: (goal.updatedAt ?? "").slice(0, 64),
  };
}

function mapTask(task: TodoItem): ProjectedTaskWire | null {
  if (task.status !== "pending" && task.status !== "done") return null;
  const title = task.title.trim().slice(0, 240);
  if (!title) return null;
  const scheduledDate = task.date
    ? task.time
      ? `${task.date}T${task.time}`
      : task.date
    : null;
  const dueCandidate = scheduledDate ?? task.focusBlock?.start ?? null;
  return {
    id: task.id,
    title,
    status: task.status,
    due_at: typeof dueCandidate === "string" ? dueCandidate.slice(0, 64) : null,
    revision: Math.max(1, Math.trunc(task.revision || 1)),
    updated_at: (task.updatedAt ?? "").slice(0, 64),
  };
}

export function buildPodGoalsPlanPayload(
  domainData: Record<string, unknown> | null | undefined,
): PodGoalsPlanWirePayload | null {
  if (!domainData || typeof domainData !== "object") return null;
  let goals: Goal[] = [];
  try {
    goals = readGoals(domainData);
  } catch {
    goals = [];
  }
  const todoState = readTodoListState(domainData);
  const projectedGoals = goals
    .map(mapGoal)
    .filter((item): item is ProjectedGoalWire => item !== null)
    .slice(0, MAX_PROJECTED_GOALS);

  const openFirstTasks = [...todoState.tasks].sort((left, right) => {
    if (left.status === right.status) return 0;
    return left.status === "pending" ? -1 : 1;
  });
  const projectedTasks = openFirstTasks
    .map(mapTask)
    .filter((item): item is ProjectedTaskWire => item !== null)
    .slice(0, MAX_PROJECTED_TASKS);

  const latestTimestamp = [
    ...projectedGoals.map((g) => g.updated_at),
    ...projectedTasks.map((t) => t.updated_at),
  ]
    .filter(Boolean)
    .sort()
    .at(-1) ?? "";

  return {
    goals: projectedGoals,
    tasks: projectedTasks,
    source_updated_at: latestTimestamp,
  };
}

export async function syncGoalsPlanToPodCustody(input: {
  userId: string;
  domainData: Record<string, unknown> | null | undefined;
}): Promise<boolean> {
  const cleanUser = (input.userId || "").trim();
  if (!cleanUser || typeof ApiService.ownerPodRequest !== "function") {
    return false;
  }
  const payload = buildPodGoalsPlanPayload(input.domainData);
  if (!payload) return false;

  const fingerprint = JSON.stringify({ goals: payload.goals, tasks: payload.tasks });
  if (lastSyncedFingerprintByUser.get(cleanUser) === fingerprint) {
    return true;
  }

  const isPrivatePod = await ownerContentIsPrivate().catch(() => false);
  if (!isPrivatePod) return false;

  const response = await ApiService.ownerPodRequest(
    "goals-plan",
    {
      method: "PUT",
      signal: AbortSignal.timeout(POD_GOALS_SYNC_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    false,
  );
  if (!response.ok) return false;
  lastSyncedFingerprintByUser.set(cleanUser, fingerprint);
  return true;
}

export function syncGoalsPlanToPodCustodyBestEffort(input: {
  userId: string;
  domainData: Record<string, unknown> | null | undefined;
}): void {
  void syncGoalsPlanToPodCustody(input).catch(() => undefined);
}

export function resetPodGoalsPlanSyncCacheForTests(): void {
  lastSyncedFingerprintByUser.clear();
}
