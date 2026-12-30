import {
  deriveGoalTruth,
  type Goal,
  type GoalKind,
  type GoalZoneId,
} from "@/lib/goals/goal-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

export type GoalVisualType = "buy" | "save" | "health" | "work" | "learn" | "custom";

export const SUPPORTED_CURRENCIES = ["INR", "USD", "EUR", "GBP", "NOK"] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export interface GoalVisualTypeMeta {
  id: GoalVisualType;
  label: string;
  isCurrency: boolean;
  defaultUnit: string;
  zoneId: GoalZoneId | null;
  goalKind: GoalKind;
  badgeClass: string;
  textClass: string;
  barClass: string;
  tileActiveClass: string;
  panelClass: string;
}

export const GOAL_VISUAL_TYPE_META: Record<GoalVisualType, GoalVisualTypeMeta> = {
  buy: {
    id: "buy",
    label: "Buy",
    isCurrency: true,
    defaultUnit: "INR",
    zoneId: "money",
    goalKind: "buying",
    badgeClass: "bg-amber-500/15 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300",
    textClass: "text-amber-700 dark:text-amber-300",
    barClass: "bg-amber-500 dark:bg-amber-400",
    tileActiveClass:
      "border-amber-500/70 bg-amber-500/10 text-amber-800 dark:border-amber-400/70 dark:bg-amber-400/15 dark:text-amber-200",
    panelClass:
      "border-amber-500/25 bg-amber-50/70 dark:border-amber-400/25 dark:bg-amber-500/10",
  },
  save: {
    id: "save",
    label: "Save",
    isCurrency: true,
    defaultUnit: "INR",
    zoneId: "money",
    goalKind: "general",
    badgeClass: "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-400/20 dark:text-emerald-300",
    textClass: "text-emerald-700 dark:text-emerald-300",
    barClass: "bg-emerald-600 dark:bg-emerald-400",
    tileActiveClass:
      "border-emerald-500/70 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/70 dark:bg-emerald-400/15 dark:text-emerald-200",
    panelClass:
      "border-emerald-500/25 bg-emerald-50/70 dark:border-emerald-400/25 dark:bg-emerald-500/10",
  },
  health: {
    id: "health",
    label: "Health",
    isCurrency: false,
    defaultUnit: "workouts",
    zoneId: "health",
    goalKind: "general",
    badgeClass: "bg-rose-500/15 text-rose-700 dark:bg-rose-400/20 dark:text-rose-300",
    textClass: "text-rose-700 dark:text-rose-300",
    barClass: "bg-rose-500 dark:bg-rose-400",
    tileActiveClass:
      "border-rose-500/70 bg-rose-500/10 text-rose-800 dark:border-rose-400/70 dark:bg-rose-400/15 dark:text-rose-200",
    panelClass:
      "border-rose-500/25 bg-rose-50/70 dark:border-rose-400/25 dark:bg-rose-500/10",
  },
  work: {
    id: "work",
    label: "Work",
    isCurrency: false,
    defaultUnit: "milestones",
    zoneId: "career",
    goalKind: "project",
    badgeClass: "bg-blue-500/15 text-blue-700 dark:bg-blue-400/20 dark:text-blue-300",
    textClass: "text-blue-700 dark:text-blue-300",
    barClass: "bg-blue-600 dark:bg-blue-400",
    tileActiveClass:
      "border-blue-500/70 bg-blue-500/10 text-blue-800 dark:border-blue-400/70 dark:bg-blue-400/15 dark:text-blue-200",
    panelClass:
      "border-blue-500/25 bg-blue-50/70 dark:border-blue-400/25 dark:bg-blue-500/10",
  },
  learn: {
    id: "learn",
    label: "Learn",
    isCurrency: false,
    defaultUnit: "lessons",
    zoneId: "learning",
    goalKind: "general",
    badgeClass: "bg-violet-500/15 text-violet-700 dark:bg-violet-400/20 dark:text-violet-300",
    textClass: "text-violet-700 dark:text-violet-300",
    barClass: "bg-violet-600 dark:bg-violet-400",
    tileActiveClass:
      "border-violet-500/70 bg-violet-500/10 text-violet-800 dark:border-violet-400/70 dark:bg-violet-400/15 dark:text-violet-200",
    panelClass:
      "border-violet-500/25 bg-violet-50/70 dark:border-violet-400/25 dark:bg-violet-500/10",
  },
  custom: {
    id: "custom",
    label: "Custom",
    isCurrency: false,
    defaultUnit: "",
    zoneId: null,
    goalKind: "general",
    badgeClass: "bg-blue-700/12 text-blue-800 dark:bg-blue-400/20 dark:text-blue-200",
    textClass: "text-blue-800 dark:text-blue-300",
    barClass: "bg-blue-700 dark:bg-blue-400",
    tileActiveClass:
      "border-blue-700/70 bg-blue-500/10 text-foreground dark:border-blue-400/70 dark:bg-blue-400/15 dark:text-foreground",
    panelClass:
      "border-blue-700/20 bg-blue-50/60 dark:border-blue-400/25 dark:bg-blue-500/10",
  },
};

export const GOAL_VISUAL_TYPES: ReadonlyArray<GoalVisualTypeMeta> = [
  GOAL_VISUAL_TYPE_META.buy,
  GOAL_VISUAL_TYPE_META.save,
  GOAL_VISUAL_TYPE_META.health,
  GOAL_VISUAL_TYPE_META.work,
  GOAL_VISUAL_TYPE_META.learn,
  GOAL_VISUAL_TYPE_META.custom,
];

export function resolveGoalVisualType(
  goal: Pick<Goal, "category" | "goalKind" | "zoneId">,
): GoalVisualType {
  const cat = (goal.category ?? "").trim().toLowerCase();
  if (cat === "buy" || cat === "buying" || cat === "purchase") return "buy";
  if (cat === "save" || cat === "saving" || cat === "savings" || cat === "finance" || cat === "money") {
    return "save";
  }
  if (cat === "health" || cat === "fitness" || cat === "wellness") return "health";
  if (cat === "work" || cat === "career" || cat === "project") return "work";
  if (cat === "learn" || cat === "learning" || cat === "education" || cat === "reading") return "learn";
  if (cat === "custom") return "custom";

  if (goal.goalKind === "buying") return "buy";
  if (goal.goalKind === "project") return "work";

  if (goal.zoneId === "money") return "save";
  if (goal.zoneId === "health" || goal.zoneId === "mind") return "health";
  if (goal.zoneId === "career") return "work";
  if (goal.zoneId === "learning") return "learn";

  return "custom";
}

export function isSupportedCurrency(value: string | null | undefined): value is SupportedCurrency {
  if (!value) return false;
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(value.trim().toUpperCase());
}

const CURRENCY_SYMBOL: Record<SupportedCurrency, string> = {
  INR: "₹",
  USD: "$",
  EUR: "€",
  GBP: "£",
  NOK: "kr ",
};

export function formatGoalCurrency(value: number, currency: SupportedCurrency): string {
  const locale = currency === "INR" ? "en-IN" : "en-US";
  const hasDecimals = Math.abs(value % 1) > 0.001;
  const formatted = new Intl.NumberFormat(locale, {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(value);
  return `${CURRENCY_SYMBOL[currency]}${formatted}`;
}

export function formatGoalValue(value: number, unit?: string | null): string {
  const trimmed = (unit ?? "").trim();
  if (isSupportedCurrency(trimmed)) {
    return formatGoalCurrency(value, trimmed.toUpperCase() as SupportedCurrency);
  }
  const hasDecimals = Math.abs(value % 1) > 0.001;
  const formatted = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(value);
  return trimmed ? `${formatted} ${trimmed}` : formatted;
}

const SHORT_DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const DAY_MONTH_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

function parseGoalDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T12:00:00Z`)
    : new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatShortGoalDate(value: string): string {
  const parsed = parseGoalDate(value);
  return parsed ? SHORT_DATE_FORMAT.format(parsed) : value.trim();
}

export function formatGoalDayMonth(value: string): string {
  const parsed = parseGoalDate(value);
  return parsed ? DAY_MONTH_FORMAT.format(parsed) : value.trim();
}

export function formatTargetDate(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "Target";
  return `Target ${formatShortGoalDate(trimmed)}`;
}

export interface GoalMetrics {
  isNumeric: boolean;
  isCurrency: boolean;
  currency: SupportedCurrency | null;
  unit: string;
  current: number;
  target: number;
  remaining: number;
  pct: number;
  ratio: number;
  doneCount: number;
  totalCount: number;
  metricLabel: string;
  remainingLabel: string | null;
  paceLabel: string | null;
  nextStep: TodoItem | null;
}

export function resolveGoalMetrics(
  goal: Goal,
  tasksById: ReadonlyMap<string, TodoItem>,
  now: Date = new Date(),
): GoalMetrics {
  const truth = deriveGoalTruth(goal, tasksById);
  const rawTarget = typeof goal.targetValue === "number" && Number.isFinite(goal.targetValue) && goal.targetValue > 0
    ? goal.targetValue
    : null;
  const goalUnit = (goal.measureUnit ?? "").trim();
  const entryUnit = (truth.latestProgressUnit ?? "").trim();
  const entryUnitMatchesGoal =
    !goalUnit || !entryUnit || goalUnit.toLowerCase() === entryUnit.toLowerCase();
  const unit = goalUnit || entryUnit;

  if (rawTarget !== null) {
    const currency = isSupportedCurrency(unit)
      ? (unit.toUpperCase() as SupportedCurrency)
      : null;
    const isCurrency = currency !== null;
    const latestCompatibleValue = entryUnitMatchesGoal ? truth.latestProgressValue : null;
    const current = Math.max(0, latestCompatibleValue ?? goal.baselineValue ?? 0);
    const remaining = Math.max(0, rawTarget - current);
    const ratio = goal.status === "completed" ? 1 : Math.max(0, Math.min(1, current / rawTarget));
    const pct = Math.round(ratio * 100);
    const targetLabel = currency
      ? formatGoalCurrency(rawTarget, currency)
      : unit
        ? formatGoalValue(rawTarget, unit)
        : formatGoalValue(rawTarget);
    const metricLabel =
      goal.status === "completed"
        ? `Goal completed · Target ${targetLabel}`
        : currency
          ? `${formatGoalCurrency(current, currency)} of ${targetLabel}`
          : unit
            ? `${formatGoalValue(current)} of ${targetLabel}`
            : `${formatGoalValue(current)} of ${targetLabel}`;
    const remainingLabel = currency
      ? formatGoalCurrency(remaining, currency)
      : formatGoalValue(remaining, unit);

    let paceLabel: string | null = null;
    if (goal.status === "active" && remaining > 0 && goal.targetDate) {
      const target = parseGoalDate(goal.targetDate);
      if (target) {
        const diffDays = (target.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
        if (diffDays > 0) {
          const months = Math.max(1, Math.round(diffDays / 30.4375));
          const perMonth = Math.ceil(remaining / months);
          paceLabel = currency
            ? `${formatGoalCurrency(perMonth, currency)} / month remaining`
            : `${formatGoalValue(perMonth, unit)} / month remaining`;
        }
      }
    }

    return {
      isNumeric: true,
      isCurrency,
      currency,
      unit: currency ?? unit,
      current,
      target: rawTarget,
      remaining,
      pct,
      ratio,
      doneCount: truth.doneCount,
      totalCount: truth.totalCount,
      metricLabel,
      remainingLabel,
      paceLabel,
      nextStep: truth.nextStep,
    };
  }

  const ratio =
    goal.status === "completed"
      ? 1
      : truth.totalCount > 0
        ? Math.max(0, Math.min(1, truth.doneCount / truth.totalCount))
        : 0;
  const pct = Math.round(ratio * 100);

  return {
    isNumeric: false,
    isCurrency: false,
    currency: null,
    unit,
    current: truth.doneCount,
    target: truth.totalCount,
    remaining: Math.max(0, truth.totalCount - truth.doneCount),
    pct,
    ratio,
    doneCount: truth.doneCount,
    totalCount: truth.totalCount,
    metricLabel: truth.progressLabel,
    remainingLabel: null,
    paceLabel: null,
    nextStep: truth.nextStep,
  };
}

export function addDaysIso(days: number, from: Date = new Date()): string {
  const next = new Date(Date.UTC(from.getFullYear(), from.getMonth(), from.getDate() + days));
  return next.toISOString().slice(0, 10);
}

export const GOAL_DATE_PRESETS: ReadonlyArray<{ id: string; label: string; days: number }> = [
  { id: "30d", label: "30 days", days: 30 },
  { id: "90d", label: "90 days", days: 90 },
  { id: "1y", label: "1 year", days: 365 },
];

export interface GoalStarterTemplate {
  id: string;
  title: string;
  visualType: GoalVisualType;
  targetValue: number;
  measureUnit: string;
  days: number;
  steps: string[];
}

export const GOAL_STARTER_TEMPLATES: ReadonlyArray<GoalStarterTemplate> = [
  {
    id: "buy-car",
    title: "Buy a car",
    visualType: "buy",
    targetValue: 500000,
    measureUnit: "INR",
    days: 365,
    steps: ["Compare models and budget", "Set monthly saving amount", "Book a test drive"],
  },
  {
    id: "emergency-fund",
    title: "Emergency fund",
    visualType: "save",
    targetValue: 100000,
    measureUnit: "INR",
    days: 90,
    steps: ["Confirm target amount", "Set monthly saving amount", "Review contributions"],
  },
  {
    id: "learn-spanish",
    title: "Learn Spanish",
    visualType: "learn",
    targetValue: 24,
    measureUnit: "lessons",
    days: 90,
    steps: ["Complete 8 beginner lessons", "Complete 8 practice lessons", "Complete the final 8 lessons"],
  },
];
