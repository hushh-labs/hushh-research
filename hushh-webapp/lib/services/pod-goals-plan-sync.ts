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

import { recordGoalTaskProgressed } from "@/lib/agent/memory-autowriter-telemetry";
import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { readGoals, type Goal } from "@/lib/goals/goal-model";
import { ApiService } from "@/lib/services/api-service";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { readTodoListState, type TodoItem } from "@/lib/services/todo-list-pkm-service";
import { normalizeTodoDate } from "@/lib/todos/todo-list-model";

const MAX_PROJECTED_GOALS = 32;
const MAX_PROJECTED_TASKS = 64;
const MAX_TASK_LINKS_PER_GOAL = 32;
const POD_GOALS_SYNC_TIMEOUT_MS = 6_000;
const SAFE_GOAL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CANONICAL_ZONE_IDS = new Set([
  "health",
  "career",
  "money",
  "learning",
  "relationships",
  "family",
  "travel",
  "home",
  "creativity",
  "mind",
]);
const CANONICAL_GOAL_MODES = new Set(["achieve", "track", "habit", "project"]);

export interface ProjectedGoalWire {
  id: string;
  title: string;
  outcome: string;
  status: "active" | "paused" | "completed" | "cancelled";
  target_date: string | null;
  task_ids: string[];
  revision: number;
  updated_at: string;
  zone_id?: string | null;
  kind?: "goal" | "zone";
  parent_goal_id?: string | null;
  mode?: "achieve" | "track" | "habit" | "project";
  stages_summary?: string[];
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

type Save = {
  payload: PodGoalsPlanWirePayload;
  finish: (saved: boolean) => void;
};

type SaveQueue = {
  ownerId: string;
  conflicted: boolean;
  current: () => boolean;
  active: boolean;
  pending?: Save;
  acknowledged?: string;
  itemRevisions?: Map<string, number>;
  revision?: string;
  v1Only?: boolean;
  completedTaskIds?: Set<string>;
  completedGoalIds?: Set<string>;
};

function collectDoneTaskIds(tasks: readonly { id?: unknown; status?: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (typeof task?.id === "string" && task.status === "done") ids.add(task.id);
  }
  return ids;
}

function collectCompletedGoalIds(goals: readonly { id?: unknown; status?: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const goal of goals) {
    if (typeof goal?.id === "string" && goal.status === "completed") ids.add(goal.id);
  }
  return ids;
}

function recordCommittedGoalProgression(
  state: SaveQueue,
  payload: PodGoalsPlanWirePayload,
  outcome: "saved" | "unchanged",
  elapsedMs: number,
): void {
  const nextDoneTasks = collectDoneTaskIds(payload.tasks);
  const nextCompletedGoals = collectCompletedGoalIds(payload.goals);
  const prevDoneTasks = state.completedTaskIds ?? new Set<string>();
  const prevCompletedGoals = state.completedGoalIds ?? new Set<string>();
  let completedTasks = 0;
  for (const id of nextDoneTasks) {
    if (!prevDoneTasks.has(id)) completedTasks++;
  }
  let progressedGoals = 0;
  for (const id of nextCompletedGoals) {
    if (!prevCompletedGoals.has(id)) progressedGoals++;
  }
  state.completedTaskIds = nextDoneTasks;
  state.completedGoalIds = nextCompletedGoals;
  recordGoalTaskProgressed({ outcome, completedTasks, progressedGoals, elapsedMs });
}

// Only one signed-in owner can dispatch in this browser context.
let queue: SaveQueue | undefined;

function ownerSession(userId: string) {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.ownerId !== userId) return null;
  const epoch = snapshotVaultSessionEpoch();
  const current = () => isFirebaseSessionOwnerCurrent(principal) && isVaultSessionEpochCurrent(epoch);
  return current() ? current : null;
}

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
  const stagesSummary = Array.isArray(goal.stages) && goal.stages.length > 0
    ? goal.stages
        .slice(0, 8)
        .map((stage) =>
          `${stage.name} (${stage.steps.length} steps)`.replace(/\s+/g, " ").trim().slice(0, 160),
        )
        .filter((entry) => entry.length > 0)
    : [];
  const rawZoneId = typeof goal.zoneId === "string" ? goal.zoneId.trim().toLowerCase() : "";
  const zoneId = CANONICAL_ZONE_IDS.has(rawZoneId)
    ? (rawZoneId as ProjectedGoalWire["zone_id"])
    : undefined;
  const kind = goal.kind === "goal" || goal.kind === "zone" ? goal.kind : undefined;
  const rawParentGoalId = typeof goal.parentGoalId === "string" ? goal.parentGoalId.trim() : "";
  const parentGoalId = SAFE_GOAL_ID_RE.test(rawParentGoalId) ? rawParentGoalId : undefined;
  const mode =
    typeof goal.mode === "string" && CANONICAL_GOAL_MODES.has(goal.mode)
      ? goal.mode
      : undefined;
  return {
    id: goal.id,
    title,
    outcome: (goal.outcome ?? "").trim().slice(0, 1000),
    status: mappedStatus,
    target_date: goal.targetDate ?? null,
    task_ids: (goal.taskIds ?? []).slice(0, MAX_TASK_LINKS_PER_GOAL),
    revision: Math.max(1, Math.trunc(goal.revision || 1)),
    updated_at: (goal.updatedAt ?? "").slice(0, 64),
    ...(zoneId ? { zone_id: zoneId } : {}),
    ...(kind ? { kind } : {}),
    ...(parentGoalId ? { parent_goal_id: parentGoalId } : {}),
    ...(mode ? { mode } : {}),
    ...(stagesSummary.length > 0 ? { stages_summary: stagesSummary } : {}),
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
  return projectPlan(domainData)?.payload ?? null;
}

function projectPlan(domainData: Record<string, unknown> | null | undefined) {
  if (!domainData || typeof domainData !== "object") return null;
  let goals: Goal[] = [];
  try {
    goals = readGoals(domainData);
  } catch {
    return null;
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

  // Keep the latest local revision even for deletions and items outside the wire limits.
  // A delayed domain load or connector retry can arrive after a newer owner edit.
  const itemRevisions = new Map<string, number>();
  for (const goal of goals) itemRevisions.set("goal:" + goal.id, goal.revision);
  for (const task of todoState.tasks) itemRevisions.set("task:" + task.id, task.revision ?? 0);
  return {
    itemRevisions,
    payload: {
      goals: projectedGoals,
      tasks: projectedTasks,
      source_updated_at: latestTimestamp,
    },
  };
}

function canonicalizeGoalWire(raw: unknown): ProjectedGoalWire | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  const id = typeof g.id === "string" ? g.id.trim() : "";
  const title = typeof g.title === "string" ? g.title.trim() : "";
  if (!id || !title) return null;
  const stages = Array.isArray(g.stages_summary)
    ? g.stages_summary
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.replace(/\s+/g, " ").trim().slice(0, 160))
    : [];
  const normalized: ProjectedGoalWire = {
    id,
    title,
    outcome: typeof g.outcome === "string" ? g.outcome.trim() : "",
    status: (typeof g.status === "string" ? g.status : "active") as ProjectedGoalWire["status"],
    target_date: typeof g.target_date === "string" && g.target_date ? g.target_date : null,
    task_ids: Array.isArray(g.task_ids)
      ? g.task_ids.filter((t): t is string => typeof t === "string")
      : [],
    revision: Math.max(1, Math.trunc(Number(g.revision) || 1)),
    updated_at: typeof g.updated_at === "string" ? g.updated_at : "",
  };
  const rawZoneId = typeof g.zone_id === "string" ? g.zone_id.trim().toLowerCase() : "";
  if (CANONICAL_ZONE_IDS.has(rawZoneId)) normalized.zone_id = rawZoneId;
  if (g.kind === "goal" || g.kind === "zone") normalized.kind = g.kind;
  const rawParentGoalId = typeof g.parent_goal_id === "string" ? g.parent_goal_id.trim() : "";
  if (rawParentGoalId) {
    normalized.parent_goal_id = rawParentGoalId;
  }
  if (
    g.mode === "achieve" ||
    g.mode === "track" ||
    g.mode === "habit" ||
    g.mode === "project"
  ) {
    normalized.mode = g.mode;
  }
  if (stages.length > 0) normalized.stages_summary = stages;
  return normalized;
}

function canonicalizeTaskWire(raw: unknown): ProjectedTaskWire | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const id = typeof t.id === "string" ? t.id : "";
  const title = typeof t.title === "string" ? t.title : "";
  if (!id || !title) return null;
  return {
    id,
    title,
    status: t.status === "done" ? "done" : "pending",
    due_at: typeof t.due_at === "string" && t.due_at ? t.due_at : null,
    revision: Math.max(1, Math.trunc(Number(t.revision) || 1)),
    updated_at: typeof t.updated_at === "string" ? t.updated_at : "",
  };
}

function canonicalPlanFingerprint(goals: readonly unknown[], tasks: readonly unknown[]): string {
  const canonicalGoals = goals
    .map(canonicalizeGoalWire)
    .filter((item): item is ProjectedGoalWire => item !== null);
  const canonicalTasks = tasks
    .map(canonicalizeTaskWire)
    .filter((item): item is ProjectedTaskWire => item !== null);
  return JSON.stringify({ goals: canonicalGoals, tasks: canonicalTasks });
}

function hasV2GoalFields(goals: readonly ProjectedGoalWire[]): boolean {
  return goals.some(
    (g) =>
      g.zone_id !== undefined ||
      g.kind !== undefined ||
      g.parent_goal_id !== undefined ||
      g.mode !== undefined ||
      g.stages_summary !== undefined,
  );
}

async function isUnknownFieldSchemaError(response: Response): Promise<boolean> {
  if (response.status !== 422) return false;
  try {
    const text = await response.clone().text();
    if (!text) return false;
    try {
      const parsed = JSON.parse(text) as {
        code?: unknown;
        detail?: { code?: unknown } | unknown;
      };
      const code =
        typeof parsed?.code === "string"
          ? parsed.code
          : parsed?.detail &&
              typeof parsed.detail === "object" &&
              !Array.isArray(parsed.detail) &&
              typeof (parsed.detail as { code?: unknown }).code === "string"
            ? (parsed.detail as { code: string }).code
            : undefined;
      if (code === "GOALS_PROJECTION_SECRET_REFUSED") return false;
      if (code === "GOALS_PROJECTION_INVALID") return true;
      if (code !== undefined) return false;
    } catch {
      // Fall through to text check for non-JSON FastAPI validation responses.
    }
    return /extra_forbidden|Extra inputs are not permitted/i.test(text);
  } catch {
    return false;
  }
}

function stripV2GoalFields(payload: PodGoalsPlanWirePayload): PodGoalsPlanWirePayload {
  return {
    ...payload,
    goals: payload.goals.map((g) => ({
      id: g.id,
      title: g.title,
      outcome: g.outcome,
      status: g.status,
      target_date: g.target_date,
      task_ids: g.task_ids,
      revision: g.revision,
      updated_at: g.updated_at,
    })),
  };
}

async function readVersion(state: SaveQueue) {
  if (!state.current()) return null;
  const response = await ApiService.ownerPodRequest("goals-plan", {
    method: "GET", cache: "no-store", signal: AbortSignal.timeout(POD_GOALS_SYNC_TIMEOUT_MS),
  }, false, undefined, undefined, state.current);
  if (!response.ok) return null;
  const body = await response.json();
  if (!state.current() || !Array.isArray(body?.goals) || !Array.isArray(body.tasks)) return null;
  if (body.planRevision !== undefined &&
      (typeof body.planRevision !== "string" || !body.planRevision)) return null;
  if (state.revision !== undefined && !body.planRevision) return null;
  return {
    revision: body.planRevision as string | undefined,
    // Revision "0" means no record. Older pods expose only the recording time.
    recordedEmpty: !body.goals.length && !body.tasks.length &&
      (body.planRevision !== undefined ? body.planRevision !== "0" : body.recordedAtMs > 0),
    fingerprint: canonicalPlanFingerprint(body.goals, body.tasks),
    completedTaskIds: collectDoneTaskIds(body.tasks),
    completedGoalIds: collectCompletedGoalIds(body.goals),
  };
}

function markConflict(state: SaveQueue) {
  // Retain the last trusted base. Only a matching readback can establish a new one.
  state.conflicted = true;
  state.acknowledged = undefined;
  state.pending?.finish(false);
  state.pending = undefined;
}

async function saveLatest(state: SaveQueue, payload: PodGoalsPlanWirePayload): Promise<boolean> {
  if (!state.current()) return false;
  let effectivePayload = state.v1Only ? stripV2GoalFields(payload) : payload;
  let fingerprint = canonicalPlanFingerprint(effectivePayload.goals, effectivePayload.tasks);
  if (!(await ownerContentIsPrivate()) || !state.current()) return false;

  // A local receipt cannot prove the plan still exists on the current pod.
  if (state.conflicted || state.acknowledged === fingerprint) {
    const observed = await readVersion(state);
    if (!observed || !state.current()) return false;
    if (observed.fingerprint !== fingerprint) {
      markConflict(state);
      return false;
    }
    state.conflicted = false;
    state.revision = observed.revision;
    state.acknowledged = fingerprint;
    state.completedTaskIds = observed.completedTaskIds;
    state.completedGoalIds = observed.completedGoalIds;
    return true;
  }

  // Read the base once per session. Older pods omit planRevision and accept only v1 fields.
  if (state.revision === undefined) {
    const base = await readVersion(state);
    if (!base || !state.current()) return false;
    // Loading PKM also triggers sync. A recorded empty plan may be an explicit
    // clear, so a cold client must see matching local state before repopulating it.
    if (base.recordedEmpty && base.fingerprint !== fingerprint) {
      markConflict(state);
      return false;
    }
    state.revision = base.revision;
    state.completedTaskIds = base.completedTaskIds;
    state.completedGoalIds = base.completedGoalIds;
    if (base.fingerprint === fingerprint) {
      state.acknowledged = fingerprint;
      return true;
    }
  }
  state.acknowledged = undefined;
  const started = performance.now();
  try {
    let response = await ApiService.ownerPodRequest("goals-plan", {
      method: "PUT",
      signal: AbortSignal.timeout(POD_GOALS_SYNC_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...effectivePayload, expected_plan_revision: state.revision }),
    }, false, undefined, undefined, state.current);
    if (!state.current()) return false;
    // Rolling-deploy guard: older pods use extra="forbid" and reject optional v2 keys with 422.
    if (
      response.status === 422 &&
      !state.v1Only &&
      hasV2GoalFields(effectivePayload.goals) &&
      (await isUnknownFieldSchemaError(response))
    ) {
      state.v1Only = true;
      effectivePayload = stripV2GoalFields(payload);
      fingerprint = canonicalPlanFingerprint(effectivePayload.goals, effectivePayload.tasks);
      response = await ApiService.ownerPodRequest("goals-plan", {
        method: "PUT",
        signal: AbortSignal.timeout(POD_GOALS_SYNC_TIMEOUT_MS),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...effectivePayload, expected_plan_revision: state.revision }),
      }, false, undefined, undefined, state.current);
      if (!state.current()) return false;
    }
    if (response.ok) {
      const receipt = await response.json();
      if (!state.current() || typeof receipt?.updated !== "boolean") return false;
      if (state.revision !== undefined && !receipt.planRevision) return false;
      if (typeof receipt.planRevision === "string") state.revision = receipt.planRevision;
      state.acknowledged = fingerprint;
      recordCommittedGoalProgression(
        state,
        effectivePayload,
        receipt.updated ? "saved" : "unchanged",
        performance.now() - started,
      );
      return true;
    }
    if (response.status === 409) {
      markConflict(state);
      recordGoalTaskProgressed({ outcome: "conflict", elapsedMs: performance.now() - started });
      return false;
    }
    if (response.status < 500) {
      recordGoalTaskProgressed({ outcome: "failed", elapsedMs: performance.now() - started });
      return false;
    }
  } catch {
    // A timeout can follow a successful commit. Verify before acknowledging it.
  }
  const observed = await readVersion(state);
  if (!observed || !state.current()) return false;
  if (observed.fingerprint !== fingerprint) {
    if (observed.revision !== state.revision) {
      markConflict(state);
      recordGoalTaskProgressed({ outcome: "conflict", elapsedMs: performance.now() - started });
    } else {
      recordGoalTaskProgressed({ outcome: "failed", elapsedMs: performance.now() - started });
    }
    return false;
  }
  state.revision = observed.revision;
  state.acknowledged = fingerprint;
  recordCommittedGoalProgression(state, effectivePayload, "saved", performance.now() - started);
  return true;
}

async function drain(state: SaveQueue, first: Save) {
  state.active = true;
  let job: Save | undefined = first;
  while (job) {
    const saved = await saveLatest(state, job.payload).catch(() => false);
    job.finish(saved && state.current());
    job = state.pending;
    state.pending = undefined;
  }
  state.active = false;
}

export async function syncGoalsPlanToPodCustody(input: {
  userId: string;
  domainData: Record<string, unknown> | null | undefined;
}): Promise<boolean> {
  const ownerId = (input.userId || "").trim();
  const current = ownerSession(ownerId);
  if (!current || typeof ApiService.ownerPodRequest !== "function") return false;
  const projected = projectPlan(input.domainData);
  if (!projected) return false;
  const { payload, itemRevisions } = projected;
  if (!queue?.current()) {
    // Credential renewal must not turn a conflicted edit into an unconditional retry.
    // Never carry pending payloads or acknowledgements across epochs.
    const previous = queue?.ownerId === ownerId ? queue : undefined;
    const next: SaveQueue = {
      ownerId,
      active: false,
      current: () => queue === next && current(),
      conflicted: previous?.conflicted ?? false,
      revision: previous?.revision,
    };
    queue = next;
  }
  const state = queue;
  for (const [id, revision] of itemRevisions) {
    if ((state.itemRevisions?.get(id) ?? 0) > revision) return false;
  }
  state.itemRevisions = itemRevisions;
  return new Promise<boolean>((finish) => {
    if (!state.active) {
      void drain(state, { payload, finish });
      return;
    }
    state.pending?.finish(false);
    state.pending = { payload, finish };
  });
}

export function syncGoalsPlanToPodCustodyBestEffort(input: {
  userId: string;
  domainData: Record<string, unknown> | null | undefined;
}): void {
  void syncGoalsPlanToPodCustody(input).catch(() => undefined);
}

export interface PodGoalsPlanReadbackResult {
  isPrivatePod: boolean;
  available: boolean;
  sessionOnlyLockdown: boolean;
  goals: Goal[];
  tasks: TodoItem[];
}

function unprojectGoal(raw: unknown, fallbackTimestamp: string): Goal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const title = typeof item.title === "string" ? item.title.trim().slice(0, 240) : "";
  if (!id || !title) return null;
  const rawStatus = typeof item.status === "string" ? item.status : "active";
  const status: Goal["status"] =
    rawStatus === "completed"
      ? "completed"
      : rawStatus === "paused" || rawStatus === "cancelled"
        ? "archived"
        : "active";
  const updatedAt =
    typeof item.updated_at === "string" && item.updated_at.trim()
      ? item.updated_at.trim().slice(0, 64)
      : fallbackTimestamp;
  const targetDate =
    typeof item.target_date === "string" && item.target_date.trim()
      ? normalizeTodoDate(item.target_date.trim().slice(0, 10))
      : null;
  const taskIds = Array.isArray(item.task_ids)
    ? item.task_ids
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .slice(0, MAX_TASK_LINKS_PER_GOAL)
    : [];
  const zoneId =
    typeof item.zone_id === "string" &&
    [
      "health",
      "career",
      "money",
      "learning",
      "relationships",
      "family",
      "travel",
      "home",
      "creativity",
      "mind",
    ].includes(item.zone_id)
      ? (item.zone_id as Goal["zoneId"])
      : undefined;
  const kind = item.kind === "goal" || item.kind === "zone" ? item.kind : undefined;
  const parentGoalId =
    typeof item.parent_goal_id === "string" && item.parent_goal_id.trim()
      ? item.parent_goal_id.trim()
      : undefined;
  const mode =
    item.mode === "achieve" ||
    item.mode === "track" ||
    item.mode === "habit" ||
    item.mode === "project"
      ? item.mode
      : undefined;
  return {
    id,
    title,
    outcome: typeof item.outcome === "string" ? item.outcome.trim().slice(0, 1000) : "",
    category: null,
    targetDate,
    status,
    taskIds,
    revision: Math.max(1, Math.trunc(Number(item.revision) || 1)),
    createdAt: updatedAt,
    updatedAt,
    completedAt: status === "completed" ? updatedAt : null,
    deletedAt: null,
    ...(zoneId ? { zoneId } : {}),
    ...(kind ? { kind } : {}),
    ...(parentGoalId ? { parentGoalId } : {}),
    ...(mode ? { mode } : {}),
  };
}

function unprojectTask(raw: unknown, fallbackTimestamp: string): TodoItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const title = typeof item.title === "string" ? item.title.trim().slice(0, 240) : "";
  if (!id || !title) return null;
  const status: TodoItem["status"] = item.status === "done" ? "done" : "pending";
  const dueRaw = typeof item.due_at === "string" ? item.due_at.trim() : "";
  const date = dueRaw ? normalizeTodoDate(dueRaw.slice(0, 10)) : null;
  const timeMatch = dueRaw ? dueRaw.match(/T(\d{2}:\d{2})/) : null;
  const time = date && timeMatch ? timeMatch[1] ?? null : null;
  const updatedAt =
    typeof item.updated_at === "string" && item.updated_at.trim()
      ? item.updated_at.trim().slice(0, 64)
      : fallbackTimestamp;
  return {
    id,
    title,
    type: "manual",
    date,
    time,
    status,
    sourceAgent: null,
    sourceId: null,
    link: null,
    notes: null,
    createdAt: updatedAt,
    updatedAt,
    completedAt: status === "done" ? updatedAt : null,
    deletedAt: null,
    revision: Math.max(1, Math.trunc(Number(item.revision) || 1)),
  };
}

export async function readGoalsPlanFromPodCustody(input: {
  userId: string;
  signal?: AbortSignal;
}): Promise<PodGoalsPlanReadbackResult> {
  const empty: PodGoalsPlanReadbackResult = {
    isPrivatePod: false,
    available: false,
    sessionOnlyLockdown: false,
    goals: [],
    tasks: [],
  };
  const cleanUser = (input.userId || "").trim();
  if (!cleanUser || typeof ApiService.ownerPodRequest !== "function") {
    return empty;
  }
  const isPrivatePod = await ownerContentIsPrivate().catch(() => false);
  if (!isPrivatePod || input.signal?.aborted) {
    return empty;
  }
  const response = await ApiService.ownerPodRequest(
    "goals-plan",
    {
      method: "GET",
      cache: "no-store",
      signal: input.signal ?? AbortSignal.timeout(POD_GOALS_SYNC_TIMEOUT_MS),
    },
    false,
  );
  if (!response.ok) {
    return { ...empty, isPrivatePod: true };
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return { ...empty, isPrivatePod: true };
  }
  const sessionOnlyLockdown = body.sessionOnlyLockdown === true;
  const recordedAtMs =
    typeof body.recordedAtMs === "number" && Number.isFinite(body.recordedAtMs)
      ? body.recordedAtMs
      : null;
  if (sessionOnlyLockdown || recordedAtMs === null) {
    return {
      isPrivatePod: true,
      available: false,
      sessionOnlyLockdown,
      goals: [],
      tasks: [],
    };
  }
  const fallbackTimestamp =
    typeof body.sourceUpdatedAt === "string" && body.sourceUpdatedAt.trim()
      ? body.sourceUpdatedAt.trim().slice(0, 64)
      : new Date(recordedAtMs).toISOString();
  const goals = Array.isArray(body.goals)
    ? body.goals
        .map((entry) => unprojectGoal(entry, fallbackTimestamp))
        .filter((entry): entry is Goal => entry !== null)
        .slice(0, MAX_PROJECTED_GOALS)
    : [];
  const tasks = Array.isArray(body.tasks)
    ? body.tasks
        .map((entry) => unprojectTask(entry, fallbackTimestamp))
        .filter((entry): entry is TodoItem => entry !== null)
        .slice(0, MAX_PROJECTED_TASKS)
    : [];
  return {
    isPrivatePod: true,
    available: true,
    sessionOnlyLockdown: false,
    goals,
    tasks,
  };
}

export function resetPodGoalsPlanSyncCacheForTests(): void {
  queue = undefined;
}
