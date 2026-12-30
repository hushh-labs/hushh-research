import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { topPortfolioWeights } from "@/components/finance/views/portfolio-analysis-facts";
import { readSavedFinance } from "@/lib/finance-sharing/saved-source";
import {
  getEffectiveInvestingPersona,
  getInvestingPersona,
  portfolioPlanningSignals,
} from "@/lib/finance/investing-persona";
import { getCachedPublicStockQuotesSnapshot } from "@/lib/finance/public-quote-cache";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { financeDigest, type FinanceSource } from "./contract";

export async function readPortfolioReviewInput(
  context: FinanceShareContext,
  source: FinanceSource,
) {
  const { model: baseModel, portfolio, profile, sourceFence } = await readSavedFinance(
    context,
    source,
    true,
    { requireActiveSource: true, ownerPortfolioReview: true },
  );
  // Keep portfolio review input on the exact same live-repriced valuation basis
  // rendered below it in PortfolioAgentReview so prose and cards never conflict.
  const cachedQuotes = getCachedPublicStockQuotesSnapshot();
  const repriced =
    Object.keys(cachedQuotes).length > 0 && Array.isArray(portfolio?.holdings) && portfolio.holdings.length > 0
      ? repricePortfolioWithLiveQuotes(portfolio, cachedQuotes)
      : null;
  const effectivePortfolio = repriced?.hasLivePricing ? repriced.portfolio : portfolio;
  const model = repriced?.hasLivePricing
    ? mapPortfolioToDashboardViewModel(effectivePortfolio)
    : baseModel;
  const valuationBasis: "live" | "mixed" | "statement" = repriced?.hasLivePricing
    ? repriced.isFullyLive
      ? "live"
      : "mixed"
    : "statement";
  const preferences = profile.preferences;
  const { horizon, lossCapacity } = portfolioPlanningSignals(preferences);
  const statedPersona = getInvestingPersona(preferences);
  const effectivePersona = getEffectiveInvestingPersona(preferences, model);
  const personaSource: "stated" | "inferred_from_holdings" =
    statedPersona.kind !== "exploring" ? "stated" : "inferred_from_holdings";
  const top = topPortfolioWeights(model);
  const total = model.hero.totalValue;
  const allocation = model.allocation
    .flatMap(({ name, value }) =>
      total > 0 && value > 0 && value <= total
        ? [{ name: name.slice(0, 60), percent: (value / total) * 100 }]
        : [],
    )
    .slice(0, 8);
  const allocationCoverage = allocation.reduce(
    (sum, row) => sum + row.percent,
    0,
  );
  const payload = {
    position_count: model.hero.holdingsCount,
    top_positions: top.map((row) => ({ ...row, name: row.name.slice(0, 60) })),
    allocation,
    history_available: model.quality.historyReady,
    persona: effectivePersona.kind,
    persona_source: personaSource,
    horizon,
    loss_capacity: lossCapacity,
    valuation_basis: valuationBasis,
    as_of: effectivePortfolio?.account_info?.statement_period_end ?? null,
    assessable:
      top.length > 0 &&
      allocationCoverage >= 99 &&
      allocationCoverage <= 101 &&
      model.canonicalModel.positions.every(
        (row) => Number.isFinite(row.marketValue) && row.marketValue >= 0,
      ) &&
      horizon !== null &&
      lossCapacity !== null,
  };
  const digest = await financeDigest(
    JSON.stringify([
      "portfolio-review-v3",
      sourceFence,
      { allow_model_processing: true, ...payload },
      total,
      model.canonicalModel.positions.map((row) => [row.id, row.marketValue]),
      model.history,
    ]),
  );
  return { payload, digest, sourceFence, model, preferences };
}
