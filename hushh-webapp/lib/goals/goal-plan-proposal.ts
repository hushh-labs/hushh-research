import {
  MAX_GOAL_STAGE_STEPS,
  goalInput,
  goalStepTitles,
  isGoalRecord,
  type GoalInput,
  type GoalKind,
  type GoalMode,
  type GoalStage,
  type GoalStageStep,
  type GoalZoneId,
} from "./goal-model";
import { normalizeTodoDate } from "@/lib/todos/todo-list-model";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";

type GoalPlanApproach = { label: string; tradeoff: string; steps: string[] };
type GoalPlanQuestion = { question: string; answers: string[] };

const GOAL_ZONES_SET = new Set<string>([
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
const GOAL_MODES_SET = new Set<string>(["achieve", "track", "habit", "project"]);
const GOAL_KINDS_SET = new Set<string>(["general", "buying", "place", "project"]);

export type GoalPlanProposal = GoalPlanInput & {
  /** Current typed tool response only. Never a storage receipt. */
  directDraftId?: string;
  approaches?: [GoalPlanApproach, GoalPlanApproach, ...GoalPlanApproach[]];
  clarification?: GoalPlanQuestion;
};

type GoalEdits = Partial<GoalInput> & { steps?: string[] };

export type GoalWorkspaceOffer = {
  workspace: {
    target: "goal" | "task";
    intent: "view" | "edit" | "complete";
    query: string;
    updates?: GoalEdits;
    /** The owner asked for this in their own words, so one clear match needs no question. */
    runsNow?: true;
  };
};

export type GoalChatProposal = GoalPlanProposal | GoalWorkspaceOffer;

function decodeGoalResult(result: unknown): unknown {
  if (typeof result !== "string" || result.length > 32_000) return result;
  try {
    return JSON.parse(result);
  } catch {
    return null;
  }
}

export function readGoalChatProposal(
  tool: "propose_goal_plan" | "review_saved_goal_workspace", result: unknown,
): GoalChatProposal | null {
  if (tool === "propose_goal_plan") return readGoalPlanProposal(result);
  const value = decodeGoalResult(result);
  if (!isGoalRecord(value) || value.status !== "workspace_requested" || value.type !== "goals.workspace") return null;
  const request = value.workspace;
  if (!isGoalRecord(request)) return null;
  const { target, intent, query } = request;
  if ((target !== "goal" && target !== "task") ||
    (intent !== "view" && intent !== "edit" && intent !== "complete") ||
    (target === "task" && intent === "edit") ||
    typeof query !== "string" || query.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(query)) return null;
  const updates = readGoalEdits(request.updates);
  if (request.updates !== undefined && (intent !== "edit" || !updates)) return null;
  const runsNow = request.runs_now === true && target === "task" && intent === "complete" && query.trim() !== "";
  return { workspace: {
    target, intent, query: query.trim(), ...(updates ? { updates } : {}), ...(runsNow ? { runsNow } : {}),
  } };
}

function readGoalEdits(value: unknown): GoalEdits | null {
  if (!isGoalRecord(value)) return null;
  const changes: GoalEdits = {};
  if (value.steps !== undefined) {
    try {
      changes.steps = goalStepTitles(value.steps);
      if (!changes.steps.length) return null;
    } catch { return null; }
  }
  for (const [key, max] of [["title", 240], ["outcome", 4_000], ["category", 80]] as const) {
    const edited = value[key];
    if (edited === undefined) continue;
    if (typeof edited !== "string" || edited.length > max || (key !== "category" && !edited.trim())) return null;
    if (key === "category") changes.category = edited.trim() || null;
    else changes[key] = edited.trim();
  }
  const date = value.target_date;
  if (date !== undefined) {
    if (typeof date !== "string" || (date !== "" && normalizeTodoDate(date) !== date)) return null;
    changes.targetDate = date || null;
  }
  return changes;
}

function singleLine(value: unknown, max: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

function readClarification(value: unknown): GoalPlanQuestion | null {
  if (!isGoalRecord(value) || !singleLine(value.question, 200) || !Array.isArray(value.answers) ||
    value.answers.length < 2 || value.answers.length > 5 ||
    !value.answers.every(answer => singleLine(answer, 80))) return null;
  const answers = value.answers.map(answer => answer.trim());
  if (new Set(answers.map(answer => answer.toLowerCase())).size !== answers.length) return null;
  return { question: value.question.trim(), answers };
}

function readApproach(value: unknown): GoalPlanApproach | null {
  if (!isGoalRecord(value) ||
    typeof value.label !== "string" || !value.label.trim() || value.label.length > 120 ||
    typeof value.tradeoff !== "string" || !value.tradeoff.trim() || value.tradeoff.length > 200) return null;
  const steps = goalStepTitles(value.steps);
  return steps.length ? { label: value.label.trim(), tradeoff: value.tradeoff.trim(), steps } : null;
}

function readStages(value: unknown): GoalStage[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) return null;
  const stages: GoalStage[] = [];
  let totalSteps = 0;
  for (const rawStage of value) {
    if (!isGoalRecord(rawStage) || typeof rawStage.name !== "string" || !rawStage.name.trim() || rawStage.name.length > 120) {
      return null;
    }
    const timing = typeof rawStage.timing === "string" ? rawStage.timing.trim().slice(0, 80) : undefined;
    if (!Array.isArray(rawStage.steps) || rawStage.steps.length < 1 || rawStage.steps.length > 6) {
      return null;
    }
    const steps: GoalStageStep[] = [];
    for (const rawStep of rawStage.steps) {
      if (!isGoalRecord(rawStep) || typeof rawStep.title !== "string" || !rawStep.title.trim() || rawStep.title.length > 240) {
        return null;
      }
      const owner = rawStep.owner === "one" ? "one" : rawStep.owner === "user" || rawStep.owner === undefined ? "user" : null;
      if (!owner) return null;
      const step: GoalStageStep = {
        title: rawStep.title.trim(),
        owner,
        ...(typeof rawStep.why === "string" && rawStep.why.trim() ? { why: rawStep.why.trim().slice(0, 240) } : {}),
        ...(typeof rawStep.done_criteria === "string" && rawStep.done_criteria.trim()
          ? { doneCriteria: rawStep.done_criteria.trim().slice(0, 240) }
          : {}),
        ...(typeof rawStep.cadence === "string" && rawStep.cadence.trim()
          ? { cadence: rawStep.cadence.trim().slice(0, 40) }
          : {}),
        ...(typeof rawStep.due_date === "string" && normalizeTodoDate(rawStep.due_date) === rawStep.due_date
          ? { dueDate: rawStep.due_date }
          : {}),
      };
      steps.push(step);
      totalSteps += 1;
      if (totalSteps > MAX_GOAL_STAGE_STEPS) return null;
    }
    stages.push({ name: rawStage.name.trim(), ...(timing ? { timing } : {}), steps });
  }
  return stages;
}

/** Admit editable plan fields only from a typed tool result. */
export function readGoalPlanProposal(result: unknown): GoalPlanProposal | null {
  result = decodeGoalResult(result);
  if (!isGoalRecord(result)) return null;
  const direct = result.status === "save_requested" && result.type === "goals.direct_save";
  if (direct && (typeof result.draft_id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(result.draft_id) ||
    result.clarification !== undefined || result.approaches !== undefined)) return null;
  if ((!direct && (result.status !== "proposal_ready" || result.type !== "goals.plan")) ||
    typeof result.title !== "string" || typeof result.outcome !== "string" ||
    !(result.category === null || typeof result.category === "string") ||
    !(result.target_date == null || typeof result.target_date === "string")) return null;
  try {
    const steps = goalStepTitles(result.steps);
    const clarification = readClarification(result.clarification);
    if (result.clarification !== undefined && (!clarification || result.approaches !== undefined)) return null;
    const stages = result.stages !== undefined ? readStages(result.stages) : undefined;
    if (result.stages !== undefined && !stages) return null;
    const zoneId =
      typeof result.zone_id === "string" && GOAL_ZONES_SET.has(result.zone_id.toLowerCase())
        ? (result.zone_id.toLowerCase() as GoalZoneId)
        : undefined;
    const mode =
      typeof result.mode === "string" && GOAL_MODES_SET.has(result.mode.toLowerCase())
        ? (result.mode.toLowerCase() as GoalMode)
        : undefined;
    const goalKind =
      typeof result.goal_kind === "string" && GOAL_KINDS_SET.has(result.goal_kind.toLowerCase())
        ? (result.goal_kind.toLowerCase() as GoalKind)
        : undefined;
    let approaches: GoalPlanProposal["approaches"];
    if (result.approaches !== undefined) {
      if (!Array.isArray(result.approaches) || result.approaches.length < 2 || result.approaches.length > 5) return null;
      const options = [];
      for (const value of result.approaches) {
        const option = readApproach(value);
        if (!option) return null;
        options.push(option);
      }
      const [primary, alternative, ...additional] = options;
      if (!primary || !alternative ||
        steps.length !== primary.steps.length || steps.some((step, index) => step !== primary.steps[index])) return null;
      const labels = new Set(options.map(option => option.label.toLowerCase()));
      const plans = new Set(options.map(option =>
        JSON.stringify([...new Set(option.steps.map(step => step.toLowerCase()))].sort())));
      if (labels.size !== options.length || plans.size !== options.length) return null;
      approaches = [primary, alternative, ...additional];
    }
    return {
      ...goalInput({
        title: result.title, outcome: result.outcome, category: result.category,
        targetDate: result.target_date ?? undefined,
        ...(stages ? { stages } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(mode ? { mode } : {}),
        ...(goalKind ? { goalKind } : {}),
      }),
      steps,
      taskIds: [],
      ...(direct && typeof result.draft_id === "string" ? { directDraftId: result.draft_id } : {}),
      ...(approaches ? { approaches } : {}),
      ...(clarification ? { clarification } : {}),
    };
  } catch {
    return null;
  }
}
