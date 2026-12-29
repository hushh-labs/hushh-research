import { detailedPersonaSignals } from "./detailed-persona";
import { derivePortfolioRiskBucket } from "./portfolio-risk";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import type {
  DrawdownResponse,
  KaiPreferences,
  VolatilityPreference,
} from "@/lib/services/finance-profile-service";

export type LossCapacity = "essentials" | "delay_goal" | "flexible";
export type PrimaryGoal =
  | "grow_wealth"
  | "retirement"
  | "steady_income"
  | "major_purchase"
  | "preserve_capital";
export type IncomePreference = "reinvest_growth" | "balanced_income" | "regular_income";

export type PersonaPreferences = Pick<
  KaiPreferences,
  | "investment_horizon"
  | "drawdown_response"
  | "volatility_preference"
  | "loss_capacity"
  | "primary_goal"
  | "income_preference"
  | "detailed_assessment_v1"
>;

export type PortfolioBehaviorInference = {
  kind: "careful" | "balanced" | "growth";
  label: string;
  headline: string;
  summary: string;
  equityPct: number;
  cashAndFixedIncomePct: number;
  largestPositionPct: number;
  holdingsCount: number;
  suggestedDrawdown: DrawdownResponse;
  suggestedVolatility: VolatilityPreference;
};

export function normalizeLossCapacity(value: unknown): LossCapacity | null {
  return value === "essentials" ||
    value === "delay_goal" ||
    value === "flexible"
    ? value
    : null;
}

export function normalizePrimaryGoal(value: unknown): PrimaryGoal | null {
  return value === "grow_wealth" ||
    value === "retirement" ||
    value === "steady_income" ||
    value === "major_purchase" ||
    value === "preserve_capital"
    ? value
    : null;
}

export function normalizeIncomePreference(value: unknown): IncomePreference | null {
  return value === "reinvest_growth" ||
    value === "balanced_income" ||
    value === "regular_income"
    ? value
    : null;
}

const personas = {
  exploring: {
    label: "Still exploring",
    description:
      "One can explain your portfolio while you decide how much risk feels right.",
  },
  mixed: {
    label: "Mixed preferences",
    description:
      "Your answers point in different directions. One will show the trade-offs before judging fit.",
  },
  careful: {
    label: "Careful",
    description:
      "You prefer smaller swings, even if that means giving up some growth potential.",
  },
  balanced: {
    label: "Balanced",
    description:
      "You’re comfortable with some ups and downs in pursuit of growth.",
  },
  growth: {
    label: "Growth-oriented",
    description:
      "You’re comfortable with larger swings for more long-term growth potential.",
  },
} as const;

/** Evaluates drawdown, volatility, horizon, and loss capacity together so contradictory inputs resolve honestly to mixed. */
export function getInvestingPersona(preferences: PersonaPreferences) {
  if (preferences.detailed_assessment_v1) {
    const { kind } = detailedPersonaSignals(preferences.detailed_assessment_v1);
    return { kind, ...personas[kind] };
  }
  const reaction = preferences.drawdown_response;
  const comfort = preferences.volatility_preference;
  const horizon = preferences.investment_horizon;
  const lossCapacity = normalizeLossCapacity(preferences.loss_capacity);

  const reactionScore =
    reaction === "reduce" ? 0 : reaction === "stay" ? 1 : reaction === "buy_more" ? 2 : null;
  const comfortScore =
    comfort === "small" ? 0 : comfort === "moderate" ? 1 : comfort === "large" ? 2 : null;
  const horizonScore =
    horizon === "short_term" ? 0 : horizon === "medium_term" ? 1 : horizon === "long_term" ? 2 : null;
  const capacityScore =
    lossCapacity === "essentials" ? 0 : lossCapacity === "delay_goal" ? 1 : lossCapacity === "flexible" ? 2 : null;

  const willingnessScores = [reactionScore, comfortScore].filter(
    (value): value is number => value !== null,
  );
  const capacityScores = [horizonScore, capacityScore].filter(
    (value): value is number => value !== null,
  );
  const scores = [...willingnessScores, ...capacityScores];

  if (scores.length === 0) {
    return { kind: "exploring" as const, ...personas.exploring };
  }
  if (scores.length === 1 && willingnessScores.length === 0) {
    return { kind: "exploring" as const, ...personas.exploring };
  }

  // Contradictory willingness signals (e.g. reduce + large swings) resolve to mixed.
  if (
    reactionScore !== null &&
    comfortScore !== null &&
    Math.abs(reactionScore - comfortScore) === 2
  ) {
    return { kind: "mixed" as const, ...personas.mixed };
  }

  // Aggressive willingness (buy_more / large) colliding with low risk capacity
  // (short_term / essentials) resolves to mixed instead of letting one aggressive
  // answer override near-term liquidity constraints. High capacity paired with
  // conservative willingness simply resolves to Careful via the conservative bound.
  if (
    willingnessScores.length > 0 &&
    capacityScores.length > 0 &&
    Math.max(...willingnessScores) === 2 &&
    Math.min(...capacityScores) === 0
  ) {
    return { kind: "mixed" as const, ...personas.mixed };
  }

  const minScore = Math.min(...scores);
  const kind = (["careful", "balanced", "growth"] as const)[minScore]!;
  return { kind, ...personas[kind] };
}

export function portfolioPlanningSignals(preferences: PersonaPreferences) {
  const assessment = preferences.detailed_assessment_v1;
  const detailed = assessment ? detailedPersonaSignals(assessment) : null;
  return {
    horizon: detailed?.horizon ?? preferences.investment_horizon,
    lossCapacity: detailed?.lossCapacity ?? preferences.loss_capacity ?? null,
  };
}

export function personaPlanningNote(preferences: PersonaPreferences): string {
  const { horizon, lossCapacity } = portfolioPlanningSignals(preferences);
  if (lossCapacity === "essentials" || horizon === "short_term") {
    return "One will look first at the money you may need soon.";
  }
  if (lossCapacity === "delay_goal") {
    return "One will highlight risks that could delay your goal.";
  }
  if (!horizon || !lossCapacity) {
    return "One may ask when you’ll need the money or what losses you can afford.";
  }
  return "One will consider your withdrawal timing and ability to absorb losses.";
}

/**
 * Infers observed risk posture directly from a user's real imported or Plaid-connected
 * holdings so Finance understands portfolio behavior without forcing a 13-question form.
 */
export function inferPortfolioBehaviorPersona(
  model?: DashboardViewModel | null,
): PortfolioBehaviorInference | null {
  if (!model) return null;
  const totalValue = model.hero.totalValue;
  const positions = model.canonicalModel.positions.filter(
    (position) => Number.isFinite(position.marketValue) && position.marketValue > 0,
  );
  if (totalValue <= 0 || positions.length === 0) return null;

  const nonCashPositions = positions.filter((position) => !position.isCashEquivalent);
  const cashValue = Math.max(0, model.canonicalModel.totals.cashValue ?? 0);
  const equityValue = nonCashPositions
    .filter((position) => position.assetBucket === "equity")
    .reduce((sum, position) => sum + position.marketValue, 0);
  const fixedIncomeValue = nonCashPositions
    .filter((position) => position.assetBucket === "fixed_income")
    .reduce((sum, position) => sum + position.marketValue, 0);
  const largestValue = nonCashPositions.reduce(
    (max, position) => Math.max(max, position.marketValue),
    0,
  );

  const equityPct = Math.min(100, Math.max(0, (equityValue / totalValue) * 100));
  const cashAndFixedIncomePct = Math.min(
    100,
    Math.max(0, ((cashValue + fixedIncomeValue) / totalValue) * 100),
  );
  const largestPositionPct = Math.min(100, Math.max(0, (largestValue / totalValue) * 100));
  const holdingsCount = model.hero.holdingsCount || positions.length;

  const canonicalRiskBucket = derivePortfolioRiskBucket(
    positions.map((pos) => ({
      symbol: pos.displaySymbol || pos.rawSymbol,
      name: pos.name,
      market_value: pos.marketValue,
      sector: pos.sector,
      asset_type: pos.assetType,
      is_cash_equivalent: pos.isCashEquivalent,
    })),
    cashValue,
  );

  let kind: "careful" | "balanced" | "growth";
  let headline: string;
  let suggestedDrawdown: DrawdownResponse;
  let suggestedVolatility: VolatilityPreference;

  if (canonicalRiskBucket === "conservative") {
    kind = "careful";
    headline = "Your holdings lean cautious";
    suggestedDrawdown = "reduce";
    suggestedVolatility = "small";
  } else if (canonicalRiskBucket === "aggressive") {
    kind = "growth";
    headline = "Your holdings lean growth-oriented";
    suggestedDrawdown = "buy_more";
    suggestedVolatility = "large";
  } else {
    kind = "balanced";
    headline = "Your holdings look balanced";
    suggestedDrawdown = "stay";
    suggestedVolatility = "moderate";
  }

  const cashPct = Math.min(100, Math.max(0, (cashValue / totalValue) * 100));
  const fixedIncomePct = Math.min(100, Math.max(0, (fixedIncomeValue / totalValue) * 100));
  const defensiveLabel =
    fixedIncomeValue > 0 && cashValue > 0
      ? `${Math.round(cashAndFixedIncomePct)}% cash & bonds`
      : fixedIncomeValue > 0
        ? `${Math.round(fixedIncomePct)}% bonds`
        : `${Math.round(cashPct)}% cash`;
  const parts = [
    `${Math.round(equityPct)}% equities`,
    defensiveLabel,
    `${holdingsCount} ${holdingsCount === 1 ? "position" : "positions"}`,
  ];
  if (largestPositionPct >= 25) {
    parts.push(`top holding ${Math.round(largestPositionPct)}%`);
  }

  return {
    kind,
    label: personas[kind].label,
    headline,
    summary: parts.join(" · "),
    equityPct,
    cashAndFixedIncomePct,
    largestPositionPct,
    holdingsCount,
    suggestedDrawdown,
    suggestedVolatility,
  };
}

/**
 * Resolves the user's effective persona, falling back to real portfolio behavior
 * when the user has connected/imported holdings but hasn't filled out risk answers yet.
 */
export function getEffectiveInvestingPersona(
  preferences: PersonaPreferences,
  model?: DashboardViewModel | null,
) {
  const stated = getInvestingPersona(preferences);
  const inferred = inferPortfolioBehaviorPersona(model);
  if (stated.kind === "exploring" && inferred) {
    return {
      kind: inferred.kind,
      ...personas[inferred.kind],
      source: "portfolio" as const,
      inferred,
    };
  }
  return {
    ...stated,
    source: "preferences" as const,
    inferred,
  };
}
