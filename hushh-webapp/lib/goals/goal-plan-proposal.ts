import { goalInput, goalStepTitles, isGoalRecord } from "./goal-model";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";

type GoalPlanApproach = { label: string; tradeoff: string; steps: string[] };
type GoalPlanQuestion = { question: string; answers: string[] };

export type GoalPlanProposal = GoalPlanInput & {
  approaches?: [GoalPlanApproach, GoalPlanApproach];
  clarification?: GoalPlanQuestion;
};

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

/** Admit editable plan fields only from a typed tool result. */
export function readGoalPlanProposal(result: unknown): GoalPlanProposal | null {
  if (typeof result === "string" && result.length <= 32_000) {
    try {
      result = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (!isGoalRecord(result) || result.status !== "proposal_ready" || result.type !== "goals.plan" ||
    typeof result.title !== "string" || typeof result.outcome !== "string" ||
    !(result.category === null || typeof result.category === "string") ||
    !(result.target_date == null || typeof result.target_date === "string")) return null;
  try {
    const steps = goalStepTitles(result.steps);
    const clarification = readClarification(result.clarification);
    if (result.clarification !== undefined && (!clarification || result.approaches !== undefined)) return null;
    let approaches: GoalPlanProposal["approaches"];
    if (result.approaches !== undefined) {
      if (!Array.isArray(result.approaches) || result.approaches.length !== 2) return null;
      const primary = readApproach(result.approaches[0]);
      const alternative = readApproach(result.approaches[1]);
      if (!primary || !alternative || primary.label.toLowerCase() === alternative.label.toLowerCase() ||
        steps.length !== primary.steps.length || steps.some((step, index) => step !== primary.steps[index])) return null;
      const initialTasks = new Set(primary.steps.map(step => step.toLowerCase()));
      const alternativeTasks = new Set(alternative.steps.map(step => step.toLowerCase()));
      if (initialTasks.size === alternativeTasks.size && [...alternativeTasks].every(step => initialTasks.has(step))) return null;
      approaches = [primary, alternative];
    }
    return {
      ...goalInput({
        title: result.title, outcome: result.outcome, category: result.category,
        targetDate: result.target_date ?? undefined,
      }),
      steps,
      taskIds: [],
      ...(approaches ? { approaches } : {}),
      ...(clarification ? { clarification } : {}),
    };
  } catch {
    return null;
  }
}
