"use client";

import {
  GoalContractError,
  goalInput,
  goalStepTitles,
  isGoalRecord,
  readGoals,
  sameGoalTitle,
  validateGoalCheckin,
  validateGoalEntryKind,
  type Goal,
  type GoalCheckinConfig,
  type GoalEntry,
  type GoalEntryKind,
  type GoalInput,
  type GoalStatus,
} from "@/lib/goals/goal-model";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator, PkmWriteReviewConflict } from "@/lib/services/pkm-write-coordinator";
import {
  buildTodo,
  TODO_LIST_PKM_DOMAIN,
  readTodoListState,
  type TodoWriteParams,
} from "@/lib/services/todo-list-pkm-service";

type GoalWriteParams = TodoWriteParams & { confirmedByUser: true; isCurrent?: () => boolean };
type GoalEditParams = GoalWriteParams & { goalId: string; expectedRevision: number };
export type GoalPlanInput = GoalInput & { taskIds: string[]; steps?: string[] };

function validateLinks(domain: Record<string, unknown>, requested: string[], existing: string[] = []) {
  const saved = new Set(readTodoListState(domain).tasks.filter(task => task.status !== "deleted").map(task => task.id));
  const retained = new Set(existing);
  if (requested.some(id => !retained.has(id) && !saved.has(id))) {
    throw new GoalContractError("task_unavailable");
  }
}

function copyTaskIds(ids: string[]) {
  const taskIds = [...ids];
  if (taskIds.some(id => typeof id !== "string" || !id.trim() || id.length > 240) ||
    new Set(taskIds).size !== taskIds.length) throw new GoalContractError("invalid_goal");
  return taskIds;
}

async function loadDomain({ userId, vaultKey, vaultOwnerToken }: TodoWriteParams) {
  const domain = await PersonalKnowledgeModelService.loadDomainData({
    userId, vaultKey, vaultOwnerToken, domain: TODO_LIST_PKM_DOMAIN,
  });
  void import("@/lib/services/pod-goals-plan-sync")
    .then(({ syncGoalsPlanToPodCustodyBestEffort }) =>
      syncGoalsPlanToPodCustodyBestEffort({ userId, domainData: domain }),
    )
    .catch(() => undefined);
  return domain;
}

/** Existing task writers preserve this sibling, unlike new fields on task rows. */
function writeGoals(
  params: GoalWriteParams,
  operationId: string,
  mutate: (goals: Goal[], domain: Record<string, unknown>, now: string) => Goal[],
  newSteps: ReadonlyArray<{ id: string; title: string }> = [],
  undoSteps?: ReadonlySet<string>,
  deleteLinkedForGoalId?: string,
) {
  if (params.confirmedByUser !== true) throw new GoalContractError("confirmation_required");
  const now = new Date().toISOString();
  let projectedDomain: Record<string, unknown> | null = null;
  return PkmWriteCoordinator.saveMergedDomain({
    userId: params.userId,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    domain: TODO_LIST_PKM_DOMAIN,
    confirmation: { confirmedByUser: true, surface: "web", source: "one_goals_owner_confirmed" },
    idempotencyScope: `one_goals:${operationId}`,
    ...(params.isCurrent && {
      beforeEffect: async () => {
        if (!params.isCurrent?.()) throw new DOMException("Session changed", "AbortError");
      },
      mayPublish: params.isCurrent,
    }),
    build: ({ currentDomainData }) => {
      const goals = readGoals(currentDomainData);
      const next = mutate(goals, currentDomainData, now);
      const privateData = isGoalRecord(currentDomainData._private) ? currentDomainData._private : {};
      const envelope = isGoalRecord(privateData.goals) ? privateData.goals : {};
      const steps = next === goals ? [] : newSteps.map(step => ({ ...buildTodo(step, now), revision: 1 }));
      if (steps.length && privateData.tasks !== undefined && !Array.isArray(privateData.tasks)) {
        throw new GoalContractError("task_unavailable");
      }
      const rawTasks = Array.isArray(privateData.tasks) ? privateData.tasks : [];
      const existingTasks = readTodoListState(currentDomainData).tasks;
      if (steps.some(step => rawTasks.some(task => isGoalRecord(task) && task.id === step.id))) {
        throw new GoalContractError("goal_conflict");
      }
      // Undo only the untouched steps created in this same private goal write.
      // Preserve unknown fields and refuse a partial rollback or a shared step.
      let storedTasks = rawTasks;
      let deletedLinkedIds: Set<string> | null = null;
      if (undoSteps?.size) {
        let removed = 0;
        storedTasks = rawTasks.map(task => {
          if (!isGoalRecord(task) || typeof task.id !== "string" || !undoSteps.has(task.id)) return task;
          if (task.revision !== 1 || task.status !== "pending") throw new GoalContractError("goal_conflict");
          removed++;
          return { ...task, status: "deleted", revision: 2, updatedAt: now, deletedAt: now };
        });
        if (removed !== undoSteps.size) throw new GoalContractError("goal_conflict");
      } else if (deleteLinkedForGoalId) {
        const deletedGoal = goals.find(goal => goal.id === deleteLinkedForGoalId);
        if (deletedGoal?.taskIds.length) {
          const sharedIds = new Set<string>();
          for (const other of next) {
            if (other.id !== deleteLinkedForGoalId && other.status !== "deleted") {
              for (const id of other.taskIds) sharedIds.add(id);
            }
          }
          deletedLinkedIds = new Set(deletedGoal.taskIds.filter(id => !sharedIds.has(id)));
          if (deletedLinkedIds.size > 0) {
            storedTasks = rawTasks.map(task => {
              if (!isGoalRecord(task) || typeof task.id !== "string" || !deletedLinkedIds!.has(task.id)) {
                return task;
              }
              if (task.status === "deleted") return task;
              const currentRev = typeof task.revision === "number" && Number.isSafeInteger(task.revision) ? task.revision : 1;
              return { ...task, status: "deleted", revision: currentRev + 1, updatedAt: now, deletedAt: now };
            });
          }
        }
      }
      const tasks = undoSteps?.size
        ? existingTasks.filter(task => !undoSteps.has(task.id))
        : deletedLinkedIds?.size
          ? existingTasks.filter(task => !deletedLinkedIds!.has(task.id))
          : [...steps, ...existingTasks];
      const nextDomainData = {
        ...currentDomainData,
        _private: {
          ...privateData,
          ...(steps.length || undoSteps?.size || deletedLinkedIds?.size ? { tasks: [...steps, ...storedTasks], updatedAt: now } : {}),
          goals: { ...envelope, schemaVersion: 1, items: next },
        },
      };
      projectedDomain = nextDomainData;
      return {
        unchanged: next === goals,
        domainData: nextDomainData,
        // Match the existing task metadata contract. Goal details and links
        // stay encrypted; task counters are not evidence of goal completion.
        summary: {
          item_count: tasks.length,
          completed_item_count: tasks.filter((task) => task.status === "done").length,
          open_item_count: tasks.filter((task) => task.status === "pending").length,
          last_updated: now,
        },
      };
    },
  }).then((saved) => {
    if (projectedDomain && saved.success) {
      const snapshot = projectedDomain;
      void import("@/lib/services/pod-goals-plan-sync")
        .then(({ syncGoalsPlanToPodCustodyBestEffort }) => {
          if (!params.isCurrent || params.isCurrent()) {
            return syncGoalsPlanToPodCustodyBestEffort({ userId: params.userId, domainData: snapshot });
          }
        })
        .catch(() => undefined);
    }
    return saved;
  });
}

function editGoal(
  params: GoalEditParams,
  update: (goal: Goal, domain: Record<string, unknown>, now: string) => Goal,
  steps: ReadonlyArray<{ id: string; title: string }> = [],
  deleteLinkedForGoalId?: string,
) {
  const { goalId, expectedRevision } = params;
  const operationId = crypto.randomUUID();
  return writeGoals(params, operationId, (goals, domain, now) => {
    const current = goals.find((goal) => goal.id === goalId);
    if (!current || current.status === "deleted" ||
      !Number.isSafeInteger(expectedRevision) || current.revision !== expectedRevision) {
      if (params.isCurrent) throw new PkmWriteReviewConflict("This goal changed. Refresh it before trying again.");
      throw new GoalContractError("goal_conflict");
    }
    const next = update(current, domain, now);
    if (next === current) return goals;
    return goals.map((goal) => goal.id === current.id
      ? { ...next, revision: current.revision + 1, updatedAt: now }
      : goal);
  }, steps, undefined, deleteLinkedForGoalId);
}

function goalIdForDraft(draftId: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(draftId)) {
    throw new GoalContractError("invalid_goal");
  }
  return "goal_" + draftId;
}

/** Owner-confirmed planning only. Scheduling uses its own qualified authority. */
export const GoalsPkmService = {
  async load(params: TodoWriteParams): Promise<{ goals: Goal[] }> {
    return { goals: readGoals(await loadDomain(params)) };
  },

  async loadWorkspace(params: TodoWriteParams, options?: { fresh: true }) {
    const domain = options?.fresh
      ? (await PersonalKnowledgeModelService.loadDomainSnapshot({
          ...params, domain: TODO_LIST_PKM_DOMAIN, force: true,
        })).data
      : await loadDomain(params);
    return { goals: readGoals(domain), tasks: readTodoListState(domain).tasks };
  },

  async findByDraft(params: TodoWriteParams & { draftId: string }): Promise<Goal | null> {
    const goalId = goalIdForDraft(params.draftId);
    const { userId, vaultKey, vaultOwnerToken } = params;
    const { data } = await PersonalKnowledgeModelService.loadDomainSnapshot({
      userId, vaultKey, vaultOwnerToken, domain: TODO_LIST_PKM_DOMAIN, force: true,
    });
    return readGoals(data).find(goal => goal.id === goalId) ?? null;
  },

  /** The goal this chat draft became, on this device or another, or one saved by typing under the same name. */
  async findSavedDraft(params: TodoWriteParams & { draftId: string; title: string }): Promise<Goal | null> {
    const goalId = goalIdForDraft(params.draftId);
    const goals = readGoals(await loadDomain(params));
    return goals.find(goal => goal.id === goalId) ??
      goals.find(goal => goal.status === "active" && sameGoalTitle(goal.title, params.title)) ?? null;
  },

  async create(input: GoalInput & { taskIds?: string[]; steps?: string[] }, params: GoalWriteParams & { draftId?: string }) {
    const fields = goalInput(input);
    const taskIds = copyTaskIds(input.taskIds ?? []);
    const draftId = params.draftId ?? crypto.randomUUID();
    const goalId = goalIdForDraft(draftId);
    const steps = goalStepTitles(input.steps ?? []).map((title, index) => ({
      id: `todo_goal_${draftId}_${index + 1}`,
      title,
    }));
    let linkRejected = false;
    const result = await writeGoals(params, `create:${goalId}`, (goals, domain, now) => {
      // A replay must preserve the first accepted plan, even after a later edit or deletion.
      if (goals.some((goal) => goal.id === goalId)) return goals;
      try {
        validateLinks(domain, taskIds);
      } catch (error) {
        linkRejected = error instanceof GoalContractError && error.code === "task_unavailable";
        throw error;
      }
      return [...goals, {
        ...fields, id: goalId, status: "active", taskIds: [...taskIds, ...steps.map(step => step.id)], revision: 1,
        createdAt: now, updatedAt: now, completedAt: null, deletedAt: null,
      }];
    }, steps);
    return { goalId, result, ...(linkRejected ? { rejection: "task_unavailable" as const } : {}) };
  },

  async saveChatGoal(
    plan: GoalPlanInput,
    params: GoalWriteParams & { draftId: string; isCurrent: () => boolean },
  ) {
    const { draftId, isCurrent } = params;
    if (!isCurrent() || plan.taskIds.length) throw new GoalContractError("invalid_goal");
    const fields = goalInput(plan);
    const steps = goalStepTitles(plan.steps ?? []);
    const goalId = goalIdForDraft(draftId);
    // A lost acknowledgement is ambiguous. Recover by reading, never resubmitting.
    const created = await this.create(plan, params).catch(() => null);
    if (!isCurrent() || created?.rejection) throw new GoalContractError("goal_conflict");
    const { goals, tasks } = await this.loadWorkspace(params, { fresh: true });
    const saved = goals.find(goal => goal.id === goalId);
    const titles = new Map(tasks.filter(task => task.status === "pending" && task.revision === 1)
      .map(task => [task.id, task.title]));
    if (!isCurrent() || !saved || saved.status !== "active" || saved.revision !== 1 ||
        saved.title !== fields.title || saved.outcome !== fields.outcome ||
        saved.category !== fields.category || (saved.targetDate ?? null) !== (fields.targetDate ?? null) ||
        saved.taskIds.length !== steps.length || steps.some((title, index) => {
          const id = `todo_goal_${draftId}_${index + 1}`;
          return saved.taskIds[index] !== id || titles.get(id) !== title;
        })) throw new GoalContractError("goal_conflict");
    return saved;
  },

  async undoChatGoal(params: GoalWriteParams & { draftId: string; isCurrent: () => boolean }) {
    const { draftId, isCurrent } = params;
    const id = goalIdForDraft(draftId);
    if (!isCurrent()) throw new GoalContractError("goal_conflict");
    const undoSteps = new Set<string>();
    const result = await writeGoals(params, `undo:${id}`, (goals, _domain, now) => {
      const saved = goals.find(goal => goal.id === id);
      if (!saved || saved.status !== "active" || saved.revision !== 1 ||
          saved.taskIds.some((taskId, index) => taskId !== `todo_goal_${draftId}_${index + 1}`)) {
        throw new GoalContractError("goal_conflict");
      }
      undoSteps.clear();
      saved.taskIds.forEach(step => undoSteps.add(step));
      if (goals.some(goal => goal.id !== id && goal.taskIds.some(step => undoSteps.has(step)))) {
        throw new GoalContractError("goal_conflict");
      }
      return goals.map(goal => goal.id === id
        ? { ...goal, status: "deleted", deletedAt: now, updatedAt: now, revision: 2 }
        : goal);
    }, [], undoSteps);
    if (!isCurrent() || !result.success) throw new GoalContractError("goal_conflict");
    const { goals, tasks } = await this.loadWorkspace(params, { fresh: true });
    if (!isCurrent() || !goals.some(goal => goal.id === id && goal.status === "deleted") ||
        tasks.some(task => undoSteps.has(task.id) && task.status !== "deleted")) {
      throw new GoalContractError("goal_conflict");
    }
  },

  update(params: GoalEditParams & { update: GoalInput }) {
    const fields = goalInput(params.update);
    const replaceCategory = params.update.category !== undefined;
    return editGoal(params, (goal) => ({
      ...goal, ...fields, category: replaceCategory ? fields.category : goal.category,
    }));
  },

  savePlan(params: GoalEditParams & { plan: GoalPlanInput }) {
    const fields = goalInput(params.plan);
    const taskIds = copyTaskIds(params.plan.taskIds);
    // Allocate once per reviewed edit, outside the coordinator's merge retries.
    const steps = goalStepTitles(params.plan.steps ?? []).map(title => ({ id: `todo_goal_${crypto.randomUUID()}`, title }));
    return editGoal(params, (goal, domain) => {
      validateLinks(domain, taskIds, goal.taskIds);
      if (steps.length && goal.status !== "active") throw new GoalContractError("goal_conflict");
      return { ...goal, ...fields, taskIds: [...taskIds, ...steps.map(step => step.id)] };
    }, steps);
  },

  setStatus(params: GoalEditParams & { status: GoalStatus; deleteLinkedTasks?: boolean }) {
    const { status, deleteLinkedTasks } = params;
    if (!["active", "completed", "archived", "deleted"].includes(status)) {
      throw new GoalContractError("invalid_goal");
    }
    return editGoal(
      params,
      (goal, _domain, now) => goal.status === status ? goal : ({
        ...goal,
        status,
        completedAt: status === "completed" ? now : null,
        deletedAt: status === "deleted" ? now : null,
        // Auto-cancel active check-ins when a goal is completed, archived, or deleted.
        ...(status !== "active" && goal.checkin?.enabled
          ? { checkin: { ...goal.checkin, enabled: false } }
          : {}),
      }),
      [],
      status === "deleted" && deleteLinkedTasks ? params.goalId : undefined,
    );
  },

  appendEntry(
    params: GoalEditParams & {
      entry: { kind: GoalEntryKind; note: string; value?: number; unit?: string };
    },
  ) {
    const kind = validateGoalEntryKind(params.entry.kind);
    const note = params.entry.note.trim();
    if (!note || note.length > 2000) throw new GoalContractError("invalid_goal");
    const entryId = `entry_${crypto.randomUUID()}`;
    return editGoal(params, (goal, _domain, now) => {
      if (goal.status !== "active") throw new GoalContractError("goal_conflict");
      const nextEntry: GoalEntry = {
        id: entryId,
        at: now,
        kind,
        note,
        ...(typeof params.entry.value === "number" && Number.isFinite(params.entry.value)
          ? { value: params.entry.value }
          : {}),
        ...(params.entry.unit?.trim() ? { unit: params.entry.unit.trim().slice(0, 32) } : {}),
      };
      const existing = Array.isArray(goal.entries) ? goal.entries : [];
      return { ...goal, entries: [...existing, nextEntry].slice(-100) };
    });
  },

  updateCheckin(params: GoalEditParams & { checkin: GoalCheckinConfig | null }) {
    const checkin = validateGoalCheckin(params.checkin);
    return editGoal(params, (goal) => {
      if (checkin?.enabled && goal.status !== "active") {
        throw new GoalContractError("goal_conflict");
      }
      return {
        ...goal,
        checkin,
      };
    });
  },

  setTaskLinks(params: GoalEditParams & { taskIds: string[] }) {
    const taskIds = copyTaskIds(params.taskIds);
    return editGoal(params, (goal, domain) => {
      validateLinks(domain, taskIds);
      return JSON.stringify(goal.taskIds) === JSON.stringify(taskIds) ? goal : { ...goal, taskIds };
    });
  },
};
