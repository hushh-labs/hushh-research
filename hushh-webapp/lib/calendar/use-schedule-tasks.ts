"use client";

import { useEffect, useRef, useState } from "react";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { normalizeTodoDate, type TodoItem } from "@/lib/todos/todo-list-model";
import type { ScheduleTask } from "./calendar-schedule-brief";

/**
 * The owner's own pending tasks that have a real due date, for the Focus time suggestion.
 *
 * Tasks live in the owner's encrypted To-do domain and are decrypted only here, in the
 * unlocked browser, whichever cloud runs the owner's Calendar. A task derived from a
 * calendar event (a meeting to join) is not work to schedule, so it never counts.
 * Nothing is inferred: no due date, no suggestion; a locked vault reads no tasks.
 */
export function scheduleTasksFrom(items: TodoItem[]): ScheduleTask[] {
  return items
    .filter(task => task.status === "pending" && task.sourceAgent !== "calendar")
    .flatMap(task => {
      const dueDate = normalizeTodoDate(task.date);
      return dueDate ? [{ id: task.id, title: task.title, dueDate, dueTime: task.time }] : [];
    });
}

export function useScheduleTasks(userId: string, vault: { getVaultKey: () => string | null; vaultOwnerToken: string | null }): ScheduleTask[] {
  const { getVaultKey, vaultOwnerToken } = vault;
  const keyReader = useRef(getVaultKey);
  useEffect(() => { keyReader.current = getVaultKey; });
  // Whether the vault is open, not which function answers: the read repeats when it opens or closes.
  const unlocked = Boolean(getVaultKey());
  const [refreshKey, setRefreshKey] = useState(0);
  const [tasks, setTasks] = useState<{ owner: string; items: ScheduleTask[] }>({ owner: "", items: [] });
  // Tasks change elsewhere; look again when the person returns to this page.
  useEffect(() => {
    const again = () => { if (document.visibilityState === "visible") setRefreshKey(value => value + 1); };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => { document.removeEventListener("visibilitychange", again); window.removeEventListener("focus", again); };
  }, []);
  useEffect(() => {
    const vaultKey = keyReader.current();
    if (!userId || !vaultKey || !vaultOwnerToken) return;
    let current = true;
    void TodoListPkmService.load({ userId, vaultKey, vaultOwnerToken })
      .then(state => { if (current) setTasks({ owner: userId, items: scheduleTasksFrom(state.tasks) }); })
      .catch(() => { if (current) setTasks({ owner: userId, items: [] }); });
    return () => { current = false; };
  }, [userId, unlocked, vaultOwnerToken, refreshKey]);
  return tasks.owner === userId && unlocked ? tasks.items : NO_TASKS;
}

const NO_TASKS: ScheduleTask[] = [];
