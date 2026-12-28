import { normalizeTodoDate, type TodoItem } from "@/lib/todos/todo-list-model";

/** Durable owner goals. Saving a plan conveys no execution authority. */
export type GoalStatus = "active" | "completed" | "archived" | "deleted";
export const MAX_GOAL_STEPS = 8;
export const MAX_GOAL_STAGES = 5;
export const MAX_GOAL_STAGE_STEPS = 8;

export type GoalZoneId =
  | "health"
  | "career"
  | "money"
  | "learning"
  | "relationships"
  | "family"
  | "travel"
  | "home"
  | "creativity"
  | "mind";

export type GoalMode = "achieve" | "track" | "habit" | "project";
export type GoalKind = "general" | "buying" | "place" | "project";
export type GoalStepOwner = "user" | "one";

export type GoalStageStep = {
  title: string;
  owner: GoalStepOwner;
  why?: string;
  doneCriteria?: string;
  dueDate?: string;
  cadence?: string;
  taskId?: string;
};

export type GoalStage = {
  name: string;
  timing?: string;
  steps: GoalStageStep[];
};

export type GoalEntryKind = "progress" | "note" | "checkin" | "boundary" | "receipt";

export type GoalEntry = {
  id: string;
  at: string;
  kind: GoalEntryKind;
  value?: number;
  unit?: string;
  note: string;
};

export type GoalCheckinConfig = {
  enabled: boolean;
  channel: "feed" | "feed_push";
  cadence: "daily" | "weekly" | "biweekly" | "monthly";
  dayOfWeek?: number;
  hourLocal?: number;
  unansweredCount?: number;
};

export type Goal = {
  id: string;
  title: string;
  outcome: string;
  category: string | null;
  targetDate?: string | null;
  status: GoalStatus;
  /** Ordered references to saved tasks; task state remains owned by Tasks. */
  taskIds: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deletedAt: string | null;
  /** Optional schemaVersion 1 backward-compatible extensions. */
  kind?: "goal" | "zone";
  zoneId?: GoalZoneId | null;
  parentGoalId?: string | null;
  mode?: GoalMode;
  goalKind?: GoalKind;
  currentState?: string | null;
  measureName?: string | null;
  measureUnit?: string | null;
  baselineValue?: number | null;
  baselineAt?: string | null;
  baselineSource?: "user" | "memory" | "connector" | null;
  targetValue?: number | null;
  stages?: GoalStage[];
  entries?: GoalEntry[];
  checkin?: GoalCheckinConfig | null;
};

export type GoalInput = Pick<Goal, "title" | "outcome"> & {
  category?: string | null;
  targetDate?: string | null;
  kind?: "goal" | "zone";
  zoneId?: GoalZoneId | null;
  parentGoalId?: string | null;
  mode?: GoalMode;
  goalKind?: GoalKind;
  currentState?: string | null;
  measureName?: string | null;
  measureUnit?: string | null;
  baselineValue?: number | null;
  baselineAt?: string | null;
  baselineSource?: "user" | "memory" | "connector" | null;
  targetValue?: number | null;
  stages?: GoalStage[];
  checkin?: GoalCheckinConfig | null;
};

export class GoalContractError extends Error {
  constructor(
    public readonly code:
      | "invalid_goal"
      | "unsupported_goals"
      | "goal_conflict"
      | "task_unavailable"
      | "confirmation_required",
  ) {
    super(code);
    this.name = "GoalContractError";
  }
}

export function isGoalRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new GoalContractError("invalid_goal");
  }
  return value;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 &&
    /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}

function requireGoalTargetDate(value: unknown): string | null {
  if (value === null) return null;
  const date = normalizeTodoDate(value);
  if (!date || date !== value) throw new GoalContractError("invalid_goal");
  return date;
}

const GOAL_ZONE_ID_SET = new Set<string>([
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
const GOAL_MODE_SET = new Set<string>(["achieve", "track", "habit", "project"]);
const GOAL_KIND_SET = new Set<string>(["general", "buying", "place", "project"]);
const CHECKIN_CHANNEL_SET = new Set<string>(["feed", "feed_push"]);
const CHECKIN_CADENCE_SET = new Set<string>(["daily", "weekly", "biweekly", "monthly"]);
const GOAL_ENTITY_KIND_SET = new Set<string>(["goal", "zone"]);
const GOAL_BASELINE_SOURCE_SET = new Set<string>(["user", "memory", "connector"]);
const GOAL_ENTRY_KIND_SET = new Set<string>(["progress", "note", "checkin", "boundary", "receipt"]);
const SAFE_GOAL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function validateGoalZoneId(value: unknown): GoalZoneId | null {
  if (value === null) return null;
  if (typeof value !== "string" || !GOAL_ZONE_ID_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as GoalZoneId;
}

function validateGoalMode(value: unknown): GoalMode {
  if (typeof value !== "string" || !GOAL_MODE_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as GoalMode;
}

function validateGoalKind(value: unknown): GoalKind {
  if (typeof value !== "string" || !GOAL_KIND_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as GoalKind;
}

function validateGoalStages(value: unknown): GoalStage[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_GOAL_STAGES) {
    throw new GoalContractError("invalid_goal");
  }
  let totalSteps = 0;
  return value.map((rawStage) => {
    if (!isGoalRecord(rawStage)) throw new GoalContractError("invalid_goal");
    const name = requiredText(rawStage.name, 120).trim();
    const timing = rawStage.timing === undefined ? undefined : String(rawStage.timing).trim();
    if (timing !== undefined && timing.length > 80) throw new GoalContractError("invalid_goal");
    if (!Array.isArray(rawStage.steps) || rawStage.steps.length < 1 || rawStage.steps.length > 6) {
      throw new GoalContractError("invalid_goal");
    }
    const steps: GoalStageStep[] = rawStage.steps.map((rawStep) => {
      if (!isGoalRecord(rawStep)) throw new GoalContractError("invalid_goal");
      const title = requiredText(rawStep.title, 240).trim();
      const owner = rawStep.owner;
      if (owner !== "user" && owner !== "one") throw new GoalContractError("invalid_goal");
      totalSteps += 1;
      if (totalSteps > MAX_GOAL_STAGE_STEPS) throw new GoalContractError("invalid_goal");
      const step: GoalStageStep = { title, owner };
      for (const [key, max] of [
        ["why", 240],
        ["doneCriteria", 240],
        ["cadence", 40],
        ["taskId", 240],
      ] as const) {
        const raw = rawStep[key];
        if (raw === undefined) continue;
        if (typeof raw !== "string" || raw.length > max) {
          throw new GoalContractError("invalid_goal");
        }
        const trimmed = raw.trim();
        if (trimmed) step[key] = trimmed;
      }
      if (rawStep.dueDate !== undefined) {
        if (typeof rawStep.dueDate !== "string") {
          throw new GoalContractError("invalid_goal");
        }
        const dueDate = normalizeTodoDate(rawStep.dueDate);
        if (!dueDate || dueDate !== rawStep.dueDate) {
          throw new GoalContractError("invalid_goal");
        }
        step.dueDate = dueDate;
      }
      return step;
    });
    return {
      name,
      ...(timing ? { timing } : {}),
      steps,
    };
  });
}

export function validateGoalEntryKind(value: unknown): GoalEntryKind {
  if (typeof value !== "string" || !GOAL_ENTRY_KIND_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as GoalEntryKind;
}

export function validateGoalCheckin(value: unknown): GoalCheckinConfig | null {
  if (value === null) return null;
  if (!isGoalRecord(value) || typeof value.enabled !== "boolean") {
    throw new GoalContractError("invalid_goal");
  }
  if (typeof value.channel !== "string" || !CHECKIN_CHANNEL_SET.has(value.channel)) {
    throw new GoalContractError("invalid_goal");
  }
  if (typeof value.cadence !== "string" || !CHECKIN_CADENCE_SET.has(value.cadence)) {
    throw new GoalContractError("invalid_goal");
  }
  if (
    value.dayOfWeek !== undefined &&
    (!Number.isInteger(value.dayOfWeek) || Number(value.dayOfWeek) < 0 || Number(value.dayOfWeek) > 6)
  ) {
    throw new GoalContractError("invalid_goal");
  }
  if (
    value.hourLocal !== undefined &&
    (!Number.isInteger(value.hourLocal) || Number(value.hourLocal) < 0 || Number(value.hourLocal) > 23)
  ) {
    throw new GoalContractError("invalid_goal");
  }
  if (
    value.unansweredCount !== undefined &&
    (!Number.isInteger(value.unansweredCount) || Number(value.unansweredCount) < 0)
  ) {
    throw new GoalContractError("invalid_goal");
  }
  return value as GoalCheckinConfig;
}

function validateOptionalEntityKind(value: unknown): "goal" | "zone" {
  if (typeof value !== "string" || !GOAL_ENTITY_KIND_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as "goal" | "zone";
}

function validateOptionalParentGoalId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new GoalContractError("invalid_goal");
  const trimmed = value.trim();
  if (!trimmed || !SAFE_GOAL_ID_RE.test(trimmed)) {
    throw new GoalContractError("invalid_goal");
  }
  return trimmed;
}

function validateOptionalTrimmedText(value: unknown, maximum: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > maximum) {
    throw new GoalContractError("invalid_goal");
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function validateOptionalFiniteNumber(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value;
}

function validateOptionalBaselineSource(
  value: unknown,
): "user" | "memory" | "connector" | null {
  if (value === null) return null;
  if (typeof value !== "string" || !GOAL_BASELINE_SOURCE_SET.has(value)) {
    throw new GoalContractError("invalid_goal");
  }
  return value as "user" | "memory" | "connector";
}

export function localTodayIso(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function goalInput(input: GoalInput): Pick<
  Goal,
  | "title"
  | "outcome"
  | "category"
  | "targetDate"
  | "kind"
  | "zoneId"
  | "parentGoalId"
  | "mode"
  | "goalKind"
  | "currentState"
  | "measureName"
  | "measureUnit"
  | "baselineValue"
  | "baselineAt"
  | "baselineSource"
  | "targetValue"
  | "stages"
  | "checkin"
> {
  return {
    title: requiredText(input.title, 240).trim(),
    outcome: requiredText(input.outcome, 4_000).trim(),
    category: input.category == null ? null : requiredText(input.category, 80).trim(),
    ...(input.targetDate === undefined ? {} : { targetDate: requireGoalTargetDate(input.targetDate) }),
    ...(input.kind !== undefined ? { kind: validateOptionalEntityKind(input.kind) } : {}),
    ...(input.zoneId !== undefined ? { zoneId: validateGoalZoneId(input.zoneId) } : {}),
    ...(input.parentGoalId !== undefined
      ? { parentGoalId: validateOptionalParentGoalId(input.parentGoalId) }
      : {}),
    ...(input.mode !== undefined ? { mode: validateGoalMode(input.mode) } : {}),
    ...(input.goalKind !== undefined ? { goalKind: validateGoalKind(input.goalKind) } : {}),
    ...(input.currentState !== undefined
      ? { currentState: validateOptionalTrimmedText(input.currentState, 500) }
      : {}),
    ...(input.measureName !== undefined
      ? { measureName: validateOptionalTrimmedText(input.measureName, 120) }
      : {}),
    ...(input.measureUnit !== undefined
      ? { measureUnit: validateOptionalTrimmedText(input.measureUnit, 32) }
      : {}),
    ...(input.baselineValue !== undefined
      ? { baselineValue: validateOptionalFiniteNumber(input.baselineValue) }
      : {}),
    ...(input.baselineAt !== undefined
      ? { baselineAt: validateOptionalTrimmedText(input.baselineAt, 64) }
      : {}),
    ...(input.baselineSource !== undefined
      ? { baselineSource: validateOptionalBaselineSource(input.baselineSource) }
      : {}),
    ...(input.targetValue !== undefined
      ? { targetValue: validateOptionalFiniteNumber(input.targetValue) }
      : {}),
    ...(input.stages !== undefined ? { stages: validateGoalStages(input.stages) } : {}),
    ...(input.checkin !== undefined ? { checkin: validateGoalCheckin(input.checkin) } : {}),
  };
}

export function goalStepTitles(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_GOAL_STEPS) throw new GoalContractError("invalid_goal");
  return [...new Set(value.map(step => requiredText(step, 240).trim()))];
}

export type DerivedGoalTruth = {
  doneCount: number;
  totalCount: number;
  missingCount: number;
  progressLabel: string;
  nextStep: TodoItem | null;
  overdueSteps: TodoItem[];
  isOverdue: boolean;
  latestProgressValue: number | null;
  latestProgressUnit: string | null;
};

/** Honest, deterministic goal progress calculation. Never marks future or overdue work fine. */
export function deriveGoalTruth(
  goal: Goal,
  tasksById: ReadonlyMap<string, TodoItem>,
  todayIso?: string,
): DerivedGoalTruth {
  const today = todayIso ?? localTodayIso();
  const linked: TodoItem[] = [];
  let missingCount = 0;
  for (const id of goal.taskIds) {
    const task = tasksById.get(id);
    if (!task || task.status === "deleted") {
      missingCount += 1;
    } else {
      linked.push(task);
    }
  }
  const doneCount = linked.filter((task) => task.status === "done").length;
  const totalCount = goal.taskIds.length;
  const pending = linked.filter((task) => task.status !== "done");
  const nextStep = goal.status === "active" ? (pending[0] ?? null) : null;
  const overdueSteps =
    goal.status === "active"
      ? pending.filter((task) => typeof task.date === "string" && task.date.length >= 10 && task.date.slice(0, 10) < today)
      : [];
  const isTargetPast =
    goal.status === "active" &&
    typeof goal.targetDate === "string" &&
    goal.targetDate.length >= 10 &&
    goal.targetDate.slice(0, 10) < today;

  let progressLabel: string;
  if (goal.status === "completed") {
    progressLabel = "Completed";
  } else if (totalCount === 0) {
    progressLabel = "No steps yet. Add your first step.";
  } else if (missingCount > 0) {
    progressLabel = `${doneCount} of ${totalCount} steps done (some steps unavailable)`;
  } else {
    progressLabel = `${doneCount} of ${totalCount} steps done`;
  }

  const latestProgress = [...(goal.entries ?? [])]
    .reverse()
    .find((entry) => entry.kind === "progress" && typeof entry.value === "number");

  return {
    doneCount,
    totalCount,
    missingCount,
    progressLabel,
    nextStep,
    overdueSteps,
    isOverdue: isTargetPast || overdueSteps.length > 0,
    latestProgressValue: latestProgress?.value ?? null,
    latestProgressUnit: latestProgress?.unit ?? goal.measureUnit ?? null,
  };
}

/** Reject unreadable versions/records instead of dropping them on the next save. */
export function readGoals(domain: Record<string, unknown> | null | undefined): Goal[] {
  const privateData = domain?._private;
  if (privateData === undefined) return [];
  if (!isGoalRecord(privateData)) throw new GoalContractError("unsupported_goals");
  const envelope = privateData.goals;
  if (envelope === undefined) return [];
  if (!isGoalRecord(envelope) || envelope.schemaVersion !== 1 || !Array.isArray(envelope.items)) {
    throw new GoalContractError("unsupported_goals");
  }
  const ids = new Set<string>();
  return envelope.items.map((item: unknown) => {
    if (!isGoalRecord(item)) throw new GoalContractError("invalid_goal");
    const id = requiredText(item.id, 240);
    requiredText(item.title, 240);
    requiredText(item.outcome, 4_000);
    if (item.category !== null) requiredText(item.category, 80);
    if (item.targetDate !== undefined) requireGoalTargetDate(item.targetDate);
    if (ids.has(id) || !Number.isSafeInteger(item.revision) || Number(item.revision) < 1 ||
      typeof item.status !== "string" || !["active", "completed", "archived", "deleted"].includes(item.status) ||
      !timestamp(item.createdAt) || !timestamp(item.updatedAt) ||
      !(item.completedAt === null || timestamp(item.completedAt)) ||
      !(item.deletedAt === null || timestamp(item.deletedAt)) ||
      (item.status === "completed") !== (item.completedAt !== null) ||
      (item.status === "deleted") !== (item.deletedAt !== null) ||
      !Array.isArray(item.taskIds)) {
      throw new GoalContractError("invalid_goal");
    }
    ids.add(id);
    const taskIds = item.taskIds.map((taskId: unknown) => requiredText(taskId, 240));
    if (new Set(taskIds).size !== taskIds.length) throw new GoalContractError("invalid_goal");
    // Retain extension fields from compatible writers; never rewrite task rows.
    return { ...item, taskIds } as Goal;
  });
}

/** Whether two goals carry the same name, ignoring case, spacing and width. */
export function sameGoalTitle(left: string, right: string): boolean {
  const normal = (title: string) => title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase();
  return normal(left) === normal(right);
}
