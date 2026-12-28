"use client";

import {
  TodoListPkmService,
  createTodo,
  type TodoItem,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";
import { normalizeTodoDate } from "@/lib/todos/todo-list-model";

export type ChatPodTaskPayload = {
  id?: string | null;
  task_id?: string | null;
  taskId?: string | null;
  title?: string | null;
  due_at?: string | null;
  dueAt?: string | null;
  notes?: string | null;
  priority?: string | null;
};

export type ChatTaskSessionParams = {
  userId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
};

export type SyncChatCreatedTaskResult =
  | { synced: true; deduplicated: boolean; todo: TodoItem }
  | { synced: false; reason: string };

export type SyncChatCompletedTaskResult =
  | { synced: true; todo: TodoItem }
  | { synced: false; reason: string };

export type RemoveChatTaskResult =
  | { removed: true; todo: TodoItem }
  | { removed: false; reason: string };

function normalizeTaskTitle(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function cleanText(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

export function podTaskSourceId(taskId: string): string {
  const clean = cleanText(taskId);
  if (!clean) return "";
  return clean.startsWith("pod_task:") ? clean : `pod_task:${clean}`;
}

/**
 * Parse ISO date or datetime strings from Pod `create_task` into the local
 * `YYYY-MM-DD` date and optional `HH:MM` time fields used by `TodoListPkmService`.
 */
export function parseChatTaskDue(rawDue: unknown): { date: string | null; time: string | null } {
  const text = cleanText(rawDue);
  if (!text) return { date: null, time: null };

  // Date-only YYYY-MM-DD
  const dateOnly = normalizeTodoDate(text);
  if (dateOnly) return { date: dateOnly, time: null };

  // Authored ISO datetime with explicit local offset (e.g. 2026-12-26T09:30:00+05:30):
  // preserve the owner's authored calendar day and HH:MM without UTC rollover.
  const localOffsetMatch = text.match(
    /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::\d{2}(?:\.\d+)?)?(?:[+-]\d{2}:?\d{2})?$/,
  );
  if (localOffsetMatch) {
    const validDate = normalizeTodoDate(localOffsetMatch[1]);
    if (validDate) {
      return { date: validDate, time: `${localOffsetMatch[2]}:${localOffsetMatch[3]}` };
    }
  }

  // Fallback for UTC Z timestamps or other valid Date strings.
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    return { date: null, time: null };
  }
  const date = [
    parsed.getFullYear(),
    String(parsed.getMonth() + 1).padStart(2, "0"),
    String(parsed.getDate()).padStart(2, "0"),
  ].join("-");
  const time = `${String(parsed.getHours()).padStart(2, "0")}:${String(parsed.getMinutes()).padStart(2, "0")}`;
  return { date: normalizeTodoDate(date), time };
}

function resolvePersistence(params: ChatTaskSessionParams): TodoWriteParams | null {
  const userId = cleanText(params.userId);
  const vaultKey = cleanText(params.vaultKey);
  const vaultOwnerToken = cleanText(params.vaultOwnerToken);
  if (!userId || !vaultKey || !vaultOwnerToken) return null;
  return { userId, vaultKey, vaultOwnerToken };
}

function findMatchingTodo(
  tasks: readonly TodoItem[],
  criteria: { taskId?: string | null; title?: string | null },
): TodoItem | undefined {
  const activeTasks = tasks.filter((item) => item.status !== "deleted");
  const rawId = cleanText(criteria.taskId);
  if (rawId) {
    const prefixed = podTaskSourceId(rawId);
    const byId = activeTasks.find(
      (item) => item.id === rawId || item.sourceId === rawId || item.sourceId === prefixed,
    );
    if (byId) return byId;
  }
  const targetTitle = normalizeTaskTitle(criteria.title);
  if (targetTitle) {
    return activeTasks.find((item) => normalizeTaskTitle(item.title) === targetTitle);
  }
  return undefined;
}

function formatChatTaskNotes(notes: unknown, priority: unknown): string | null {
  const cleanNotes = cleanText(notes);
  const cleanPriority = cleanText(priority).toLowerCase();
  if (cleanNotes) return cleanNotes;
  if (cleanPriority === "high") return "Priority: high";
  return null;
}

/**
 * Persists a personal task/reminder created in Chat (`tasks.create`) into the
 * owner's encrypted `one_todos` PKM domain so it appears immediately in Tasks.
 */
export async function syncChatCreatedTaskToTodoList(
  input: ChatTaskSessionParams & { task: ChatPodTaskPayload | null | undefined },
): Promise<SyncChatCreatedTaskResult> {
  const persistence = resolvePersistence(input);
  if (!persistence) {
    return { synced: false, reason: "vault_locked" };
  }
  const task = input.task;
  const title = cleanText(task?.title);
  if (!title) {
    return { synced: false, reason: "missing_title" };
  }

  const rawPodId = cleanText(task?.task_id ?? task?.taskId ?? task?.id);
  const sourceId = rawPodId ? podTaskSourceId(rawPodId) : null;
  const { date, time } = parseChatTaskDue(task?.due_at ?? task?.dueAt);
  const notes = formatChatTaskNotes(task?.notes, task?.priority);

  let existingTasks: TodoItem[] = [];
  try {
    const state = await TodoListPkmService.load(persistence);
    existingTasks = state.tasks;
  } catch {
    existingTasks = [];
  }

  const activeExisting = existingTasks.filter((item) => item.status !== "deleted");
  const duplicate = activeExisting.find((item) => {
    if (sourceId && (item.sourceId === sourceId || item.id === rawPodId)) return true;
    return normalizeTaskTitle(item.title) === normalizeTaskTitle(title) && (item.date ?? null) === date;
  });
  if (duplicate) {
    return { synced: true, deduplicated: true, todo: duplicate };
  }

  try {
    const created = await createTodo(
      {
        title,
        type: "manual",
        date,
        time,
        source: "agent",
        sourceId,
        notes,
      },
      persistence,
    );
    if (!created.result.success) {
      return { synced: false, reason: "pkm_write_failed" };
    }
    return { synced: true, deduplicated: false, todo: created.task };
  } catch (error) {
    return {
      synced: false,
      reason: error instanceof Error && error.message ? error.message : "pkm_write_error",
    };
  }
}

/**
 * Syncs a chat task completion/reopen (`tasks.complete`) into `TodoListPkmService`.
 */
export async function syncChatCompletedTaskToTodoList(
  input: ChatTaskSessionParams & {
    taskId?: string | null;
    title?: string | null;
    completed: boolean;
  },
): Promise<SyncChatCompletedTaskResult> {
  const persistence = resolvePersistence(input);
  if (!persistence) {
    return { synced: false, reason: "vault_locked" };
  }
  try {
    const state = await TodoListPkmService.load(persistence);
    const matched = findMatchingTodo(state.tasks, {
      taskId: input.taskId,
      title: input.title,
    });
    if (!matched) {
      return { synced: false, reason: "not_found" };
    }
    const nextStatus = input.completed ? "done" : "pending";
    const result = await TodoListPkmService.setStatus({
      ...persistence,
      task: matched,
      status: nextStatus,
    });
    if (!result.success) {
      return { synced: false, reason: "pkm_write_failed" };
    }
    return {
      synced: true,
      todo: { ...matched, status: nextStatus },
    };
  } catch (error) {
    return {
      synced: false,
      reason: error instanceof Error && error.message ? error.message : "pkm_write_error",
    };
  }
}

/**
 * Changes a saved task or reminder the way Chat did (`tasks.reschedule`): its time, title or
 * notes. A field the owner did not mention stays as it is.
 */
export async function syncChatRescheduledTaskToTodoList(
  input: ChatTaskSessionParams & {
    taskId?: string | null;
    title?: string | null;
    dueAt?: string | null;
    newTitle?: string | null;
    notes?: string | null;
  },
): Promise<SyncChatCompletedTaskResult> {
  const persistence = resolvePersistence(input);
  if (!persistence) {
    return { synced: false, reason: "vault_locked" };
  }
  const newTitle = cleanText(input.newTitle), notes = cleanText(input.notes);
  const { date, time } = parseChatTaskDue(input.dueAt);
  if (!date && (cleanText(input.dueAt) || !(newTitle || notes))) {
    return { synced: false, reason: "invalid_due" };
  }
  try {
    const state = await TodoListPkmService.load(persistence);
    const matched = findMatchingTodo(state.tasks, {
      taskId: input.taskId,
      title: input.title,
    });
    if (!matched) {
      return { synced: false, reason: "not_found" };
    }
    const update = {
      ...(date ? { date, time } : {}),
      ...(newTitle ? { title: newTitle } : {}),
      ...(notes ? { notes } : {}),
    };
    const moved = { ...matched, ...update };
    if (Object.entries(update).every(([field, value]) => (matched[field as keyof TodoItem] ?? null) === value)) {
      return { synced: true, todo: moved };
    }
    const result = await TodoListPkmService.update({
      ...persistence,
      taskId: matched.id,
      update,
    });
    return result.success
      ? { synced: true, todo: moved }
      : { synced: false, reason: "pkm_write_failed" };
  } catch (error) {
    return {
      synced: false,
      reason: error instanceof Error && error.message ? error.message : "pkm_write_error",
    };
  }
}

/**
 * Removes a confirmed personal task/reminder (`tasks.remove`) from the owner's
 * encrypted `one_todos` PKM domain. Returns `removed: true` strictly when a
 * matching task was located and the encrypted removal write succeeded.
 */
export async function removeChatTaskFromTodoList(
  input: ChatTaskSessionParams & {
    taskId?: string | null;
    title?: string | null;
  },
): Promise<RemoveChatTaskResult> {
  const persistence = resolvePersistence(input);
  if (!persistence) {
    return { removed: false, reason: "vault_locked" };
  }
  try {
    const state = await TodoListPkmService.load(persistence);
    const matched = findMatchingTodo(state.tasks, {
      taskId: input.taskId,
      title: input.title,
    });
    if (!matched) {
      return { removed: false, reason: "not_found" };
    }
    const result = await TodoListPkmService.remove({
      ...persistence,
      task: matched,
    });
    if (!result.success) {
      return { removed: false, reason: "pkm_write_failed" };
    }
    return { removed: true, todo: matched };
  } catch (error) {
    return {
      removed: false,
      reason: error instanceof Error && error.message ? error.message : "pkm_write_error",
    };
  }
}
