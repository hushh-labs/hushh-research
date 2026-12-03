"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { normalizeTodoDate, type FocusBlock, type MeetingFollowup, type TodoItem } from "@/lib/todos/todo-list-model";
import type { ScheduleTask } from "./calendar-focus-blocks";

/**
 * The owner's own tasks, as Schedule uses them.
 *
 * Tasks live in the owner's encrypted To-do domain and are decrypted only here, in the unlocked
 * browser, whichever cloud runs the owner's Calendar. Nothing is inferred: no due date, no Focus
 * suggestion; a locked vault reads no tasks. A task derived from a calendar event (a meeting to
 * join) is not work to schedule, so it never counts.
 */
export function scheduleTasksFrom(items: TodoItem[]): ScheduleTask[] {
  return items
    .filter(task => task.status === "pending" && (task.sourceAgent !== "calendar" || task.meetingFollowup))
    .flatMap(task => {
      const dueDate = normalizeTodoDate(task.date);
      return dueDate ? [{ id: task.id, title: task.title, dueDate, dueTime: task.time, ...(task.focusBlock ? { focusBlock: task.focusBlock } : {}) }] : [];
    });
}

/** A follow-up the owner already has from a meeting's notes, with whether they finished it. */
export type FollowupTask = { id: string; title: string; done: boolean; series: string; item: TodoItem };

export function followupTasksFrom(items: TodoItem[]): FollowupTask[] {
  return items.flatMap(task => task.meetingFollowup && task.status !== "deleted"
    ? [{ id: task.id, title: task.title, done: task.status === "done", series: task.meetingFollowup.series, item: task }] : []);
}

export type ScheduleTasks = {
  tasks: ScheduleTask[]; followups: FollowupTask[]; refresh: () => void;
  /** False only while the owner's To-do store is still being read, so the Schedule does not ask One before its tasks are known. */
  settled?: boolean;
};

export function useScheduleTasks(userId: string, vault: { getVaultKey: () => string | null; vaultOwnerToken: string | null }): ScheduleTasks {
  const { getVaultKey, vaultOwnerToken } = vault;
  const keyReader = useRef(getVaultKey);
  useEffect(() => { keyReader.current = getVaultKey; });
  // Whether the vault is open, not which function answers: the read repeats when it opens or closes.
  const unlocked = Boolean(getVaultKey());
  const [refreshKey, setRefreshKey] = useState(0);
  const [read, setRead] = useState<{ owner: string; tasks: ScheduleTask[]; followups: FollowupTask[] }>({ owner: "", tasks: [], followups: [] });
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
      .then(state => { if (current) setRead({ owner: userId, tasks: scheduleTasksFrom(state.tasks), followups: followupTasksFrom(state.tasks) }); })
      .catch(() => { if (current) setRead({ owner: userId, tasks: [], followups: [] }); });
    return () => { current = false; };
  }, [userId, unlocked, vaultOwnerToken, refreshKey]);
  const refresh = useCallback(() => setRefreshKey(value => value + 1), []);
  const here = read.owner === userId && unlocked;
  // A locked vault has no tasks to wait for; an open one is settled once its read has answered.
  const settled = !unlocked || here;
  return useMemo(() => ({ tasks: here ? read.tasks : NO_TASKS, followups: here ? read.followups : NO_FOLLOWUPS, refresh, settled }), [here, read, refresh, settled]);
}

/** What the owner may confirm from Schedule. Each writes through the existing To-do store, in the unlocked browser. */
export type ScheduleTaskActions = {
  /** After Google acknowledged a Focus booking: remember which task it was for. */
  recordFocusBlock: (taskId: string, block: FocusBlock) => Promise<void>;
  /** Keep a follow-up the notes assigned to the owner. Never reopens one already finished. */
  trackFollowup: (input: { id: string; title: string; followup: MeetingFollowup }) => Promise<void>;
  /** The owner finished a follow-up. It is kept first if it was not yet, then marked done as the owner's own action. */
  completeFollowup: (input: { id: string; title: string; followup: MeetingFollowup }) => Promise<void>;
};

export function useScheduleTaskActions(userId: string, vault: { getVaultKey: () => string | null; vaultOwnerToken: string | null }, onWritten: () => void): ScheduleTaskActions | null {
  const { getVaultKey, vaultOwnerToken } = vault;
  const keyReader = useRef(getVaultKey);
  useEffect(() => { keyReader.current = getVaultKey; });
  const written = useRef(onWritten);
  useEffect(() => { written.current = onWritten; });
  const unlocked = Boolean(getVaultKey());
  return useMemo(() => {
    if (!userId || !unlocked || !vaultOwnerToken) return null;
    const params = () => {
      const vaultKey = keyReader.current();
      if (!vaultKey) throw new Error("Unlock your vault to save this.");
      return { userId, vaultKey, vaultOwnerToken };
    };
    return {
      recordFocusBlock: async (taskId, block) => { await TodoListPkmService.recordFocusBlock(params(), taskId, block); written.current(); },
      trackFollowup: async input => { await TodoListPkmService.trackMeetingFollowup(params(), input); written.current(); },
      completeFollowup: async input => {
        await TodoListPkmService.trackMeetingFollowup(params(), input);
        const task = (await TodoListPkmService.load(params())).tasks.find(item => item.id === input.id);
        if (!task) throw new Error("This task could not be found.");
        await TodoListPkmService.setStatus({ ...params(), task, status: "done" });
        written.current();
      },
    };
  }, [userId, unlocked, vaultOwnerToken]);
}

const NO_TASKS: ScheduleTask[] = [];
const NO_FOLLOWUPS: FollowupTask[] = [];
