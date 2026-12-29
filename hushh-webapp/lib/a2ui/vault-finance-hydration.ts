// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useAuth } from "@/hooks/use-auth";
import {
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { overviewFacts } from "@/components/finance/views/portfolio-display-facts";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import { getStatementSnapshots } from "@/lib/finance/brokerage/financial-sources";
import { KaiFinancialResourceService, type KaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import { KaiMarketHomeResourceService } from "@/lib/finance/finance-market-home-resource";
import { toMoverGroups } from "@/lib/finance/market-mover-rows";
import { normalizeMarketSymbol } from "@/lib/finance/market-symbol";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { activePortfolioChatView, rememberPortfolioCard } from "@/lib/finance/portfolio-chat-context";
import {
  repricePortfolioWithLiveQuotes,
  usePortfolioLiveQuotesStatus,
} from "@/lib/finance/use-portfolio-live-quotes";
import {
  savedDecisionForSymbol,
  useSavedStockDecisions,
} from "@/lib/finance/use-saved-stock-decisions";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";
import type { A2uiComponent, A2uiJsonObject, A2uiSurface } from "./surface-store";

export const HYDRATED_FINANCE_SURFACE_KINDS = new Set([
  "finance_portfolio",
  "plaid_cashflow",
  "market_movers",
  "stock_preview",
  "portfolio_picker",
  "finance_share",
  "portfolio_optimizer",
  "stock_decision",
]);

export function isHydratedFinanceSurface(surface: A2uiSurface): boolean {
  return (
    typeof surface.dataModel.surfaceKind === "string" &&
    HYDRATED_FINANCE_SURFACE_KINDS.has(surface.dataModel.surfaceKind)
  );
}

function useOptionalAuthUserId(): string | null {
  try {
    const auth = useAuth();
    return auth?.userId ?? auth?.user?.uid ?? null;
  } catch {
    return null;
  }
}

function useOptionalVaultState(): {
  isVaultUnlocked: boolean;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
} | null {
  try {
    return useVault();
  } catch {
    return null;
  }
}

function formatMoney(value: number | null | undefined, currency: string | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Unavailable";
  if (currency) return formatSavedPortfolioMoney(value, currency);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatPct(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "--";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

export function buildPortfolioDataModel(data: KaiFinancialResource | null, unlocked: boolean): A2uiJsonObject {
  if (!unlocked) {
    return {
      asOfLabel: "Unlock your vault to hydrate portfolio figures locally",
      totalValue: "Vault locked",
      totalDelta: "Zero-knowledge encrypted",
      investedValue: "--",
      costBasisValue: "--",
      cashValue: "--",
      positionCount: "--",
      holdingsRows: [["--", "Unlock your vault to view holdings", "--", "--", "--"]],
      allocationItems: [{ name: "Encrypted vault", value: 100, displayValue: "Locked" }],
      performancePoints: [
        { label: "Prior", value: 100 },
        { label: "Current", value: 100 },
      ],
      sourceLabel: "Locked personal vault",
      coverageLabel: "Decrypts only in browser memory",
      savedCountLabel: "Unlock vault to inspect sources",
    };
  }
  const savedCount = (data?.statementSnapshots?.length ?? 0) + (data?.activeSource === "plaid" ? 1 : 0);
  if (!data) {
    return {
      asOfLabel: "No portfolio imported yet",
      totalValue: "$0.00",
      totalDelta: "Import a statement or link Plaid",
      investedValue: "$0.00",
      costBasisValue: "$0.00",
      cashValue: "$0.00",
      positionCount: "0",
      holdingsRows: [["--", "No holdings found yet", "--", "--", "--"]],
      allocationItems: [{ name: "Unallocated", value: 100, displayValue: "0%" }],
      performancePoints: [
        { label: "Start", value: 0 },
        { label: "Now", value: 0 },
      ],
      sourceLabel: "None connected",
      coverageLabel: "Import PDF/CSV or link Plaid",
      savedCountLabel: "0 saved sources",
    };
  }
  const view = activePortfolioChatView(data);
  const sourceName =
    data.activeSource === "plaid"
      ? "Linked Plaid accounts"
      : data.statementSnapshots.find((s) => s.id === data.activeStatementSnapshotId)?.fileName ??
        "Imported statement";
  if (!view) {
    return {
      asOfLabel: sourceName,
      totalValue: "$0.00",
      totalDelta: "No active holdings",
      investedValue: "$0.00",
      costBasisValue: "$0.00",
      cashValue: "$0.00",
      positionCount: "0",
      holdingsRows: [["--", "No positions in active snapshot", "--", "--", "--"]],
      allocationItems: [{ name: "Cash", value: 100, displayValue: "100%" }],
      performancePoints: [
        { label: "Start", value: 0 },
        { label: "Now", value: 0 },
      ],
      sourceLabel: sourceName,
      coverageLabel: "Client-decrypted in 0ms",
      savedCountLabel: `${savedCount} saved source${savedCount === 1 ? "" : "s"}`,
    };
  }

  const explicitCurrencies = new Set(
    view.positions
      .map(({ facts }) => facts.currency)
      .filter((code): code is string => typeof code === "string" && code.length > 0),
  );
  const isMixedCurrency = explicitCurrencies.size > 1;
  const singleExplicitCurrency =
    explicitCurrencies.size === 1 ? Array.from(explicitCurrencies)[0] : null;
  const currency = view.currency ?? (isMixedCurrency ? null : (singleExplicitCurrency ?? "USD"));
  const fallbackModel =
    !isMixedCurrency && view.performance?.value == null && data.activePortfolio
      ? mapPortfolioToDashboardViewModel(data.activePortfolio)
      : null;
  const fallbackFacts =
    fallbackModel && data.activePortfolio ? overviewFacts(fallbackModel, data.activePortfolio) : null;

  const totalVal =
    view.performance?.value ??
    (fallbackModel && Number.isFinite(fallbackModel.hero.totalValue) && fallbackModel.hero.totalValue > 0
      ? fallbackModel.hero.totalValue
      : null);
  const investedVal = view.invested ?? fallbackFacts?.invested ?? null;
  const cashVal = view.cash ?? fallbackFacts?.cash ?? null;
  const gainPct = view.performance?.unrealized_percent ?? view.gain?.pct ?? fallbackFacts?.changePct ?? null;
  const gainAbs = view.performance?.unrealized_gain ?? view.gain?.gain ?? fallbackFacts?.change ?? null;
  let explicitCostBasisSum = 0;
  let explicitCostBasisCount = 0;
  let nonCashCount = 0;
  if (!isMixedCurrency && Array.isArray(data.activePortfolio?.holdings)) {
    for (const holding of data.activePortfolio.holdings) {
      if (!holding || holding.is_cash_equivalent === true) continue;
      if (String(holding.symbol || "").trim().toUpperCase() === "CASH") continue;
      nonCashCount += 1;
      const basis = Number(holding.cost_basis);
      if (Number.isFinite(basis) && basis > 0) {
        explicitCostBasisSum += basis;
        explicitCostBasisCount += 1;
      }
    }
  }
  const costBasisVal: number | null = isMixedCurrency
    ? null
    : nonCashCount > 0 && explicitCostBasisCount === nonCashCount && explicitCostBasisSum > 0
      ? Math.round(explicitCostBasisSum * 100) / 100
      : typeof fallbackFacts?.costBasis === "number" && Number.isFinite(fallbackFacts.costBasis) && fallbackFacts.costBasis > 0
        ? Math.round(fallbackFacts.costBasis * 100) / 100
        : typeof investedVal === "number" && typeof gainAbs === "number" && Number.isFinite(investedVal - gainAbs) && investedVal - gainAbs > 0
          ? Math.round((investedVal - gainAbs) * 100) / 100
          : explicitCostBasisSum > 0
            ? Math.round(explicitCostBasisSum * 100) / 100
            : null;
  const deltaParts: string[] = [];
  if (typeof gainAbs === "number" && Number.isFinite(gainAbs)) {
    deltaParts.push(`${gainAbs >= 0 ? "+" : ""}${formatMoney(gainAbs, currency)}`);
  }
  if (typeof gainPct === "number" && Number.isFinite(gainPct)) {
    deltaParts.push(`(${formatPct(gainPct)})`);
  }

  const denom = typeof totalVal === "number" && totalVal > 0 ? totalVal : null;
  const holdingsRows = view.positions.slice(0, 60).map(({ position, facts }) => {
    const sym = normalizeMarketSymbol(position.symbol) || "--";
    const qty =
      typeof position.quantity === "number" && Number.isFinite(position.quantity)
        ? position.quantity.toLocaleString("en-US", { maximumFractionDigits: 4 })
        : "--";
    const mv = facts.market_value;
    const weight =
      denom && typeof mv === "number" && Number.isFinite(mv)
        ? `${((mv / denom) * 100).toFixed(1)}%`
        : "--";
    return [
      sym.slice(0, 16),
      (facts.name || sym).slice(0, 80),
      qty,
      formatMoney(mv, facts.currency ?? currency),
      weight,
    ];
  });

  const rawAlloc =
    view.allocation && view.allocation.length > 0
      ? view.allocation
      : !isMixedCurrency && fallbackModel && fallbackModel.allocation.length > 0
        ? fallbackModel.allocation.filter((row) => Number.isFinite(row.value) && row.value > 0)
        : [];
  const allocationItems =
    rawAlloc.length > 0
      ? rawAlloc.slice(0, 8).map((row) => ({
          name: row.name.slice(0, 48),
          value: Math.max(0.1, Number(row.value) || 0.1),
          displayValue: formatMoney(row.value, currency),
        }))
      : [{ name: "Portfolio", value: 100, displayValue: formatMoney(totalVal, currency) }];

  const rawHistory = view.history ?? [];
  const performancePoints =
    rawHistory.length >= 2
      ? rawHistory.slice(-60).map((pt) => ({
          label: String(pt.date ?? "").slice(0, 24) || "Point",
          value: Number(pt.value) || 0,
        }))
      : costBasisVal !== null &&
          typeof investedVal === "number" &&
          Number.isFinite(investedVal) &&
          investedVal > 0
        ? [
            { label: "Cost basis", value: costBasisVal },
            { label: "Invested value", value: Math.round(investedVal * 100) / 100 },
          ]
        : [
            { label: "Cost basis", value: Number(costBasisVal ?? investedVal ?? totalVal ?? 0) || 0 },
            { label: "Current", value: Number(investedVal ?? totalVal ?? 0) || 0 },
          ];

  const asOfFormatted = view.as_of
    ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(
        new Date(view.as_of),
      )
    : "Latest snapshot";
  const hasLivePricing = Boolean(
    data.activePortfolio?.holdings?.some((holding) => holding.price_basis === "live"),
  );

  return {
    asOfLabel: hasLivePricing
      ? `Live market prices · ${sourceName}`
      : `${sourceName} · ${asOfFormatted}`,
    totalValue: formatMoney(totalVal, currency),
    totalDelta: deltaParts.join(" ") || `${view.positions.length} holdings`,
    investedValue: formatMoney(investedVal, currency),
    costBasisValue: costBasisVal !== null ? formatMoney(costBasisVal, currency) : "--",
    cashValue: formatMoney(cashVal, currency),
    positionCount: String(view.positions.length),
    holdingsRows:
      holdingsRows.length > 0
        ? holdingsRows
        : [["--", "No itemized holdings in active source", "--", "--", "--"]],
    allocationItems,
    performancePoints,
    sourceLabel: sourceName,
    coverageLabel: `${currency} · Hydrated locally from your vault`,
    savedCountLabel: `${savedCount} saved source${savedCount === 1 ? "" : "s"}`,
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function buildPlaidDataModel(data: KaiFinancialResource | null, unlocked: boolean): A2uiJsonObject {
  if (!unlocked) {
    return {
      statusSubtitle: "Unlock your vault to hydrate Plaid bank and cash-flow figures",
      availableCash: "Vault locked",
      inflows30d: "--",
      outflows30d: "--",
      accountCount: "--",
      accountsRows: [["Plaid", "Unlock vault to view linked accounts", "--", "--"]],
    };
  }

  const domain = readRecord(data?.financialDomain);
  const bankAccounts = readRecord(domain?.accounts);
  const cashflow = readRecord(domain?.cashflow);
  const derivedV1 = readRecord(domain?.derived_v1);
  const rawBankItems = Array.isArray(bankAccounts?.items) ? bankAccounts.items : [];
  const depositoryItems = rawBankItems
    .map((entry) => readRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);

  if (depositoryItems.length > 0 || cashflow || bankAccounts) {
    const monthlyFact = readRecord(derivedV1?.monthly_cash_flow);
    const monthlySeries = Array.isArray(monthlyFact?.value) ? monthlyFact.value : [];
    const latestMonth = readRecord(monthlySeries[monthlySeries.length - 1]);
    const derivedLiquid = readRecord(derivedV1?.liquid_cash);

    const firstCurrency =
      typeof depositoryItems[0]?.currency === "string" && depositoryItems[0].currency.trim()
        ? depositoryItems[0].currency.trim().toUpperCase()
        : "USD";
    const liquidCash =
      readFiniteNumber(cashflow?.liquid_cash) ??
      readFiniteNumber(bankAccounts?.cash_in_bank) ??
      readFiniteNumber(derivedLiquid?.value) ??
      readFiniteNumber(bankAccounts?.total_depository_balance);
    const monthlyInflow =
      readFiniteNumber(cashflow?.current_monthly_income) ??
      readFiniteNumber(latestMonth?.income);
    const monthlyOutflow =
      readFiniteNumber(cashflow?.current_monthly_spend) ??
      readFiniteNumber(latestMonth?.spend);
    const depositoryCount =
      readFiniteNumber(bankAccounts?.account_count) ?? depositoryItems.length;
    const institutionCount = readFiniteNumber(bankAccounts?.institution_count);
    const rows =
      depositoryItems.length > 0
        ? depositoryItems.slice(0, 20).map((item) => {
            const inst =
              typeof item.institution_name === "string" && item.institution_name.trim()
                ? item.institution_name.trim()
                : "Linked Institution";
            const acctName =
              typeof item.account_name === "string" && item.account_name.trim()
                ? item.account_name.trim()
                : "Bank account";
            const acctType =
              typeof item.account_type === "string" && item.account_type.trim()
                ? item.account_type.trim()
                : "Depository";
            const rowCurrency =
              typeof item.currency === "string" && item.currency.trim()
                ? item.currency.trim().toUpperCase()
                : firstCurrency;
            const bal =
              readFiniteNumber(item.current_balance) ?? readFiniteNumber(item.available_balance);
            return [inst.slice(0, 48), acctName.slice(0, 80), acctType.slice(0, 32), formatMoney(bal, rowCurrency)];
          })
        : [["Plaid Link", "Linked bank accounts", "Depository", formatMoney(liquidCash, firstCurrency)]];

    const subtitle =
      institutionCount && institutionCount > 0
        ? `Synced privately from ${institutionCount} linked ${institutionCount === 1 ? "institution" : "institutions"}`
        : "Synced privately into your encrypted financial mirror";

    return {
      statusSubtitle: subtitle,
      availableCash: formatMoney(liquidCash, firstCurrency),
      inflows30d: monthlyInflow !== null ? formatMoney(monthlyInflow, firstCurrency) : "--",
      outflows30d: monthlyOutflow !== null ? formatMoney(monthlyOutflow, firstCurrency) : "--",
      accountCount: String(Math.max(0, Math.round(depositoryCount))),
      accountsRows: rows,
    };
  }

  const view = data ? activePortfolioChatView(data) : null;
  const currency = view?.currency ?? "USD";
  const cashVal = view?.cash ?? null;
  const cashPositions =
    view?.positions.filter(({ position }) => position.is_cash_equivalent) ?? [];
  const rows =
    cashPositions.length > 0
      ? cashPositions.slice(0, 20).map(({ position, facts }) => [
          data?.activeSource === "plaid" ? "Linked Institution" : "Statement Cash",
          (facts.name || position.symbol || "Cash account").slice(0, 80),
          "Cash / Sweep",
          formatMoney(facts.market_value, facts.currency ?? currency),
        ])
      : [
          [
            data?.activeSource === "plaid" ? "Plaid Link" : "Vault Financial Mirror",
            data ? "Active financial snapshot" : "No bank linked yet",
            data?.activeSource === "plaid" ? "Synced" : "Statement",
            formatMoney(cashVal ?? view?.performance?.value ?? null, currency),
          ],
        ];
  return {
    statusSubtitle:
      data?.activeSource === "plaid"
        ? "Synced privately into your encrypted financial mirror"
        : "Showing cash posture from your active encrypted vault snapshot",
    availableCash: formatMoney(cashVal, currency),
    inflows30d: "--",
    outflows30d: "--",
    accountCount: String(Math.max(cashPositions.length, data?.activeSource === "plaid" ? 1 : 0)),
    accountsRows: rows,
  };
}

function buildMarketDataModel(baseline: KaiHomeInsightsV2 | null): A2uiJsonObject | null {
  if (!baseline?.movers) return null;
  const groups = toMoverGroups(baseline);
  const toRows = (list: typeof groups.gain) =>
    list.slice(0, 12).map((item) => [
      String(item.symbol || "--").slice(0, 16),
      String(item.companyName || item.symbol || "Equity").slice(0, 80),
      typeof item.price === "number" ? formatMoney(item.price, "USD") : "--",
      formatPct(item.changePct),
    ]);
  const gainRows = toRows(groups.gain);
  const loseRows = toRows(groups.lose);
  const combined = [...groups.gain.slice(0, 5), ...groups.lose.slice(0, 5)];
  const moverRows = toRows(combined);
  const topGain = groups.gain[0];
  const topLose = groups.lose[0];
  const topActive = groups.active[0] ?? combined[0];
  return {
    sessionLabel: baseline.movers.degraded ? "U.S. equities · Saved session snapshot" : "U.S. equities · Live snapshot",
    topGainer: topGain ? String(topGain.symbol) : "--",
    topGainerDelta: topGain ? formatPct(topGain.changePct) : "--",
    topLoser: topLose ? String(topLose.symbol) : "--",
    topLoserDelta: topLose ? formatPct(topLose.changePct) : "--",
    mostActive: topActive ? String(topActive.symbol) : "--",
    mostActiveDelta: topActive ? formatPct(topActive.changePct) : "--",
    moversRows: moverRows.length ? moverRows : [["--", "Market data unavailable", "--", "--"]],
    gainersRows: gainRows.length ? gainRows : [["--", "No gainers reported", "--", "--"]],
    losersRows: loseRows.length ? loseRows : [["--", "No losers reported", "--", "--"]],
  };
}

/**
 * Hydrates @path dataModel slices (/portfolio/*, /plaid/*, /market/*, /stock/*) in 0ms
 * from the unlocked client Vault & warm market cache without mutating active-bridge state
 * or requiring VaultProvider in isolated unit tests.
 */
const OPTIMIZER_CASH_SYMBOLS = new Set([
  "CASH",
  "USD",
  "SPAXX",
  "VMFXX",
  "SWVXX",
  "FDRXX",
  "MMF",
  "FCASH",
  "CORE",
  "SWGXX",
  "SPRXX",
]);

function buildVaultOptimizerHealthRadar(
  data: KaiFinancialResource,
  riskProfile: string,
): Array<{ dimension: string; score: number; detail: string }> | null {
  const portfolio = data.activePortfolio;
  if (!portfolio) return null;
  const holdings = (portfolio.holdings ?? []).filter(
    (h) => !("pending_delete" in h && (h as { pending_delete?: boolean }).pending_delete === true),
  );
  if (holdings.length === 0) return null;

  let holdingsSum = 0;
  let cashValue = Number(portfolio.cash_balance ?? portfolio.account_summary?.cash_balance ?? 0) || 0;
  let hasCashRow = false;
  let hasBonds = false;
  let hasIntl = false;
  let losersCount = 0;
  let losingWeightVal = 0;
  const equityWeights: number[] = [];

  for (const h of holdings) {
    const sym = String(h.symbol ?? "").trim().toUpperCase();
    const mv = Math.max(0, Number(h.market_value ?? 0) || 0);
    holdingsSum += mv;
    const isCash =
      Boolean((h as { is_cash_equivalent?: boolean }).is_cash_equivalent) ||
      OPTIMIZER_CASH_SYMBOLS.has(sym) ||
      String(h.asset_type ?? "").toLowerCase().includes("cash");
    if (isCash) {
      hasCashRow = true;
      continue;
    }
    equityWeights.push(mv);
    const hint = `${h.asset_type ?? ""} ${h.sector ?? ""} ${h.name ?? ""}`.toLowerCase();
    if (hint.includes("bond") || hint.includes("fixed income") || hint.includes("treasury")) {
      hasBonds = true;
    }
    if (hint.includes("international") || hint.includes("emerging") || hint.includes("global")) {
      hasIntl = true;
    }
    const gl = typeof h.unrealized_gain_loss === "number" ? h.unrealized_gain_loss : null;
    const glPct = typeof h.unrealized_gain_loss_pct === "number" ? h.unrealized_gain_loss_pct : null;
    if ((gl !== null && gl < 0) || (glPct !== null && glPct < 0)) {
      losersCount += 1;
      losingWeightVal += mv;
    }
  }
  if (hasCashRow && cashValue <= 0) {
    cashValue = holdings.reduce((acc, h) => {
      const sym = String(h.symbol ?? "").trim().toUpperCase();
      const isCash =
        Boolean((h as { is_cash_equivalent?: boolean }).is_cash_equivalent) ||
        OPTIMIZER_CASH_SYMBOLS.has(sym);
      return acc + (isCash ? Math.max(0, Number(h.market_value ?? 0) || 0) : 0);
    }, 0);
  }
  const totalValue = Math.max(
    Number(portfolio.total_value ?? 0) || 0,
    holdingsSum + (hasCashRow ? 0 : Math.max(0, cashValue)),
  );
  if (totalValue <= 0) return null;

  const sortedPcts = equityWeights
    .map((mv) => (mv / totalValue) * 100)
    .sort((a, b) => b - a);
  const topWeight = sortedPcts[0] ?? 0;
  const top3Weight = sortedPcts.slice(0, 3).reduce((a, b) => a + b, 0);
  const top5Weight = sortedPcts.slice(0, 5).reduce((a, b) => a + b, 0);
  const cashPct = (Math.max(0, cashValue) / totalValue) * 100;
  const positionCount = holdings.length;

  let baseDiv = Math.min(92, Math.max(20, positionCount * 6.5));
  if (!hasBonds && !hasIntl) baseDiv -= 12;
  else if (!hasBonds || !hasIntl) baseDiv -= 6;
  const diversificationScore = Math.min(100, Math.max(20, Math.round(baseDiv)));

  const singlePen = Math.max(0, topWeight - 12) * 2.0;
  const top5Pen = Math.max(0, top5Weight - 45) * 0.9;
  const concentrationScore = Math.min(100, Math.max(15, Math.round(100 - singlePen - top5Pen)));

  const cashTarget = riskProfile === "conservative" ? 10.0 : 5.0;
  const cashScore =
    cashPct < cashTarget
      ? Math.min(100, Math.max(35, Math.round(100 - (cashTarget - cashPct) * 28.0)))
      : Math.min(100, Math.max(35, Math.round(100 - (cashPct - cashTarget) * 2.5)));

  const losingWeightPct = (losingWeightVal / totalValue) * 100;
  const downsideScore = Math.min(
    100,
    Math.max(25, Math.round(100 - losersCount * 7.5 - Math.max(0, losingWeightPct - 15) * 0.6)),
  );

  const assetNote =
    hasBonds && hasIntl
      ? `${positionCount} holdings · bonds & intl present`
      : !hasBonds && !hasIntl
        ? `${positionCount} holdings · no bonds or intl`
        : `${positionCount} holdings · ${!hasBonds ? "no bonds" : "no international"}`;

  return [
    { dimension: "Diversification", score: diversificationScore, detail: assetNote },
    {
      dimension: "Concentration",
      score: concentrationScore,
      detail: `Top ${topWeight.toFixed(1)}% · Top 3 ${top3Weight.toFixed(1)}%`,
    },
    { dimension: "Cash buffer", score: cashScore, detail: `${cashPct.toFixed(1)}% cash` },
    {
      dimension: "Downside protection",
      score: downsideScore,
      detail: `${losersCount} position(s) below what you paid`,
    },
  ];
}

function parseFormattedSpotNumber(label: string | null): number | null {
  if (!label) return null;
  const cleaned = label.replace(/[^0-9.-]/g, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function useA2uiVaultFinanceHydration(
  surface: A2uiSurface,
  portfolioConversationId?: string,
  surfaceId?: string,
): A2uiSurface {
  const surfaceKind =
    typeof surface.dataModel.surfaceKind === "string" ? surface.dataModel.surfaceKind : null;
  const resolvedSurfaceKey = useMemo(() => {
    const explicit =
      typeof surfaceId === "string" && surfaceId.trim() && surfaceId !== "surface"
        ? surfaceId.trim()
        : null;
    if (explicit) {
      return portfolioConversationId ? `${portfolioConversationId}:${explicit}` : explicit;
    }
    const dmSurfaceId =
      typeof surface.dataModel.surfaceId === "string" && surface.dataModel.surfaceId.trim()
        ? surface.dataModel.surfaceId.trim()
        : null;
    if (dmSurfaceId) {
      return portfolioConversationId ? `${portfolioConversationId}:${dmSurfaceId}` : dmSurfaceId;
    }
    return null;
  }, [portfolioConversationId, surface.dataModel.surfaceId, surfaceId]);
  const needsHydration = Boolean(surfaceKind && HYDRATED_FINANCE_SURFACE_KINDS.has(surfaceKind));
  const needsVault =
    surfaceKind === "finance_portfolio" ||
    surfaceKind === "portfolio_optimizer" ||
    surfaceKind === "plaid_cashflow" ||
    surfaceKind === "stock_preview" ||
    surfaceKind === "portfolio_picker" ||
    surfaceKind === "finance_share";
  const needsMarket = surfaceKind === "market_movers" || surfaceKind === "stock_preview";

  const vault = useOptionalVaultState();
  const contextUserId = useOptionalAuthUserId();
  const sessionOwnerUserId = useSyncExternalStore(
    subscribeAuthSessionGeneration,
    () => snapshotValidatedAuthSessionOwner()?.userId ?? null,
    () => null,
  );
  const userId = contextUserId ?? sessionOwnerUserId;
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const [pkmRevision, setPkmRevision] = useState(0);
  const [financialData, setFinancialData] = useState<KaiFinancialResource | null | undefined>(
    undefined,
  );
  const [frozenPortfolioSlice, setFrozenPortfolioSlice] = useState<A2uiJsonObject | null>(null);
  const [frozenLookupDone, setFrozenLookupDone] = useState<boolean>(
    surfaceKind !== "finance_portfolio" || !resolvedSurfaceKey,
  );
  const frozenSavedRef = useRef(false);
  const [financialLoadError, setFinancialLoadError] = useState(false);
  const [snapshotSuperseded, setSnapshotSuperseded] = useState(false);
  const pinnedSnapshotIdRef = useRef<string | null | undefined>(
    typeof surface.dataModel.portfolio === "object" &&
      surface.dataModel.portfolio !== null &&
      typeof (surface.dataModel.portfolio as Record<string, unknown>).snapshotId === "string"
      ? String((surface.dataModel.portfolio as Record<string, unknown>).snapshotId)
      : undefined,
  );
  const [marketData, setMarketData] = useState<KaiHomeInsightsV2 | null>(null);

  const isVaultFlagUnlocked = Boolean(vault?.isVaultUnlocked);
  const isUnlocked = Boolean(
    userId && isVaultFlagUnlocked && vault?.vaultKey && vault?.vaultOwnerToken,
  );
  const vaultKey = vault?.vaultKey ?? null;
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const savedStockDecisions = useSavedStockDecisions(
    surfaceKind === "stock_preview" ? userId : null,
    surfaceKind === "stock_preview" && isUnlocked ? vaultKey : null,
  );

  // Restore any vault-encrypted frozen snapshot for historical finance_portfolio cards so
  // historical chat cards never mutate when the owner later edits holdings or switches sources.
  useEffect(() => {
    if (
      surfaceKind !== "finance_portfolio" ||
      !resolvedSurfaceKey ||
      !isUnlocked ||
      !userId ||
      !vaultKey
    ) {
      setFrozenPortfolioSlice(null);
      setFrozenLookupDone(surfaceKind !== "finance_portfolio" || !resolvedSurfaceKey);
      return;
    }
    const resourceKey = `finance-chat-frozen-card-v1:${resolvedSurfaceKey}`;
    let active = true;
    const isCurrent = () => active && isVaultSessionEpochCurrent(epoch);
    setFrozenLookupDone(false);
    void SecureDurableResourceService.read<A2uiJsonObject>(
      userId,
      resourceKey,
      vaultKey,
      isCurrent,
    )
      .then((entry) => {
        if (!isCurrent()) return;
        if (entry?.value && typeof entry.value === "object") {
          frozenSavedRef.current = true;
          setFrozenPortfolioSlice(entry.value);
        }
        setFrozenLookupDone(true);
      })
      .catch(() => {
        if (isCurrent()) setFrozenLookupDone(true);
      });
    return () => {
      active = false;
    };
  }, [epoch, isUnlocked, resolvedSurfaceKey, surfaceKind, userId, vaultKey]);

  useEffect(() => {
    if (!needsVault || !userId) return;
    // Historical portfolio cards freeze once hydrated and must not mutate on later PKM edits.
    if (surfaceKind === "finance_portfolio" && (frozenPortfolioSlice || frozenSavedRef.current)) {
      return;
    }
    return subscribeToPkmDomainChanges((change) => {
      if (change.userId === userId && change.domain === "financial") {
        setPkmRevision((rev) => rev + 1);
      }
    });
  }, [frozenPortfolioSlice, needsVault, surfaceKind, userId]);

  useEffect(() => {
    if (
      !needsVault ||
      !isUnlocked ||
      !userId ||
      !vaultKey ||
      !vaultOwnerToken ||
      (surfaceKind === "finance_portfolio" && (!frozenLookupDone || frozenPortfolioSlice !== null))
    ) {
      if (!isUnlocked || !needsVault) {
        setFinancialData(undefined);
        setFinancialLoadError(false);
      }
      return;
    }
    let active = true;
    const isCurrent = () => active && isVaultSessionEpochCurrent(epoch);
    setFinancialLoadError(false);

    const warmMemory = KaiFinancialResourceService.peek(userId)?.data ?? null;
    if (warmMemory) {
      setFinancialData(warmMemory);
    }

    const loadResilientVaultSnapshot = async (): Promise<void> => {
      const attemptRead = async (): Promise<{
        stale: boolean;
        resource: KaiFinancialResource | null;
      }> => {
        const res = await KaiFinancialResourceService.readForAnswer(
          { userId, vaultKey, vaultOwnerToken },
          isCurrent,
        );
        if (!res || !res.isCurrent()) {
          return { stale: true, resource: null };
        }
        return { stale: false, resource: res.resource };
      };

      const applySnapshotPinned = (resource: KaiFinancialResource | null) => {
        if (!resource) {
          setFinancialData(null);
          setSnapshotSuperseded(Boolean(pinnedSnapshotIdRef.current));
          return;
        }
        const activeId =
          resource.activeSource === "statement"
            ? resource.activeStatementSnapshotId ?? null
            : "plaid";
        if (pinnedSnapshotIdRef.current === undefined) {
          pinnedSnapshotIdRef.current = activeId;
          setSnapshotSuperseded(false);
          setFinancialData(resource);
          return;
        }
        if (pinnedSnapshotIdRef.current && activeId !== pinnedSnapshotIdRef.current) {
          const rawMatch = getStatementSnapshots(resource.financialDomain).find(
            (snap) => String(snap.id ?? "").trim() === pinnedSnapshotIdRef.current,
          );
          const rawPortfolio = (rawMatch?.canonical_v2 ?? rawMatch?.portfolio) as
            | PortfolioData
            | undefined;
          if (rawPortfolio && Array.isArray(rawPortfolio.holdings)) {
            setSnapshotSuperseded(false);
            setFinancialData({
              ...resource,
              activeSource: "statement",
              activeStatementSnapshotId: String(rawMatch?.id ?? pinnedSnapshotIdRef.current),
              activePortfolio: rawPortfolio,
            });
            return;
          }
          setSnapshotSuperseded(true);
          setFinancialData(resource);
          return;
        }
        setSnapshotSuperseded(false);
        setFinancialData(resource);
      };

      try {
        const result = await attemptRead();
        if (!isCurrent() || result.stale) return;
        applySnapshotPinned(result.resource);
        setFinancialLoadError(false);
        if (portfolioConversationId && result.resource?.activePortfolio) {
          void rememberPortfolioCard(portfolioConversationId, result.resource).catch(() => undefined);
        }
        return;
      } catch {
        // Retry once on transient network/rollout 5xx before falling back to encrypted device cache.
      }

      if (!isCurrent()) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!isCurrent()) return;

      try {
        const retried = await attemptRead();
        if (!isCurrent() || retried.stale) return;
        applySnapshotPinned(retried.resource);
        setFinancialLoadError(false);
        if (portfolioConversationId && retried.resource?.activePortfolio) {
          void rememberPortfolioCard(portfolioConversationId, retried.resource).catch(() => undefined);
        }
        return;
      } catch {
        // Fall back to AES-GCM encrypted device cache (only decrypts in memory with active vaultKey)
        // instead of falsely displaying "No portfolio imported yet / $0.00" on a transient server error.
      }

      const fallbackCached =
        KaiFinancialResourceService.peek(userId)?.data ??
        (await KaiFinancialResourceService.hydrateFromSecureCache({
          userId,
          vaultKey,
        }).catch(() => null));
      if (!isCurrent()) return;
      if (fallbackCached) {
        applySnapshotPinned(fallbackCached);
        setFinancialLoadError(false);
        if (portfolioConversationId && fallbackCached.activePortfolio) {
          void rememberPortfolioCard(portfolioConversationId, fallbackCached).catch(() => undefined);
        }
      } else {
        setFinancialLoadError(true);
      }
    };

    void loadResilientVaultSnapshot();
    return () => {
      active = false;
    };
  }, [epoch, frozenLookupDone, frozenPortfolioSlice, isUnlocked, needsVault, pkmRevision, portfolioConversationId, surfaceKind, userId, vaultKey, vaultOwnerToken]);

  useEffect(() => {
    if (!needsMarket || !userId) return;
    let active = true;
    void KaiMarketHomeResourceService.getBaselineStaleFirst({
      userId,
      daysBack: 7,
      forceRefresh: false,
      backgroundRefresh: true,
    })
      .then((res) => {
        if (active && res) setMarketData(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [needsMarket, userId]);

  const { quotes: portfolioLiveQuotes, isSettling: isLiveQuotesSettling } =
    usePortfolioLiveQuotesStatus(
      financialData?.activePortfolio?.holdings,
      needsVault && isUnlocked && Boolean(financialData?.activePortfolio?.holdings?.length),
    );
  const effectiveFinancialData = useMemo<KaiFinancialResource | null | undefined>(() => {
    if (!financialData || !financialData.activePortfolio) return financialData;
    const repriced = repricePortfolioWithLiveQuotes(
      financialData.activePortfolio,
      portfolioLiveQuotes,
    );
    if (!repriced.hasLivePricing) return financialData;
    return {
      ...financialData,
      activePortfolio: repriced.portfolio,
    };
  }, [financialData, portfolioLiveQuotes]);
  const hasLivePricing = Boolean(
    effectiveFinancialData?.activePortfolio?.holdings?.some(
      (holding) => holding.price_basis === "live",
    ),
  );
  const waitingForLiveVaultQuotes = Boolean(
    needsVault && isUnlocked && effectiveFinancialData?.activePortfolio && isLiveQuotesSettling && !hasLivePricing,
  );

  // Freeze a freshly hydrated finance_portfolio card into encrypted device storage so
  // subsequent edits, source switches, or reloads keep the historical card immutable.
  useEffect(() => {
    if (
      surfaceKind !== "finance_portfolio" ||
      !resolvedSurfaceKey ||
      !isUnlocked ||
      !userId ||
      !vaultKey ||
      !frozenLookupDone ||
      frozenPortfolioSlice !== null ||
      frozenSavedRef.current ||
      waitingForLiveVaultQuotes ||
      !effectiveFinancialData?.activePortfolio
    ) {
      return;
    }
    const built = buildPortfolioDataModel(effectiveFinancialData, true);
    const activeSnapId =
      effectiveFinancialData.activeSource === "statement"
        ? effectiveFinancialData.activeStatementSnapshotId ?? null
        : effectiveFinancialData.activeSource === "plaid"
          ? "plaid"
          : null;
    const frozenPayload: A2uiJsonObject = {
      ...built,
      ...(activeSnapId ? { snapshotId: activeSnapId } : {}),
    };
    frozenSavedRef.current = true;
    setFrozenPortfolioSlice(frozenPayload);
    const resourceKey = `finance-chat-frozen-card-v1:${resolvedSurfaceKey}`;
    const isCurrent = () => isVaultSessionEpochCurrent(epoch);
    void SecureDurableResourceService.version(userId, resourceKey)
      .then((expected) =>
        SecureDurableResourceService.write({
          userId,
          resourceKey,
          vaultKey,
          value: frozenPayload,
          expected,
          isCurrent,
        }),
      )
      .catch(() => undefined);
  }, [
    effectiveFinancialData,
    epoch,
    frozenLookupDone,
    frozenPortfolioSlice,
    isUnlocked,
    resolvedSurfaceKey,
    surfaceKind,
    userId,
    vaultKey,
    waitingForLiveVaultQuotes,
  ]);

  return useMemo(() => {
    if (!needsHydration) return surface;
    const nextDataModel: A2uiJsonObject = { ...surface.dataModel };
    let mutated = false;

    if (surfaceKind === "finance_portfolio" && isUnlocked && frozenPortfolioSlice) {
      nextDataModel.portfolio = frozenPortfolioSlice;
      mutated = true;
    } else if (needsVault && isUnlocked && financialLoadError && !effectiveFinancialData) {
      nextDataModel.portfolio = {
        ...(typeof nextDataModel.portfolio === "object" && nextDataModel.portfolio !== null
          ? (nextDataModel.portfolio as A2uiJsonObject)
          : {}),
        asOfLabel: "Vault snapshot temporarily unavailable",
        totalValue: "Unavailable",
        totalDelta: "Temporary connection error; refresh to retry",
        investedValue: "--",
        costBasisValue: "--",
        cashValue: "--",
        positionCount: "--",
        holdingsRows: [["--", "Temporarily unable to load encrypted portfolio", "--", "--", "--"]],
        sourceLabel: "Encrypted personal vault",
        coverageLabel: "Your saved portfolio is intact; retry shortly",
      };
      mutated = true;
    } else if (needsVault && isUnlocked && snapshotSuperseded) {
      nextDataModel.portfolio = {
        ...(typeof nextDataModel.portfolio === "object" && nextDataModel.portfolio !== null
          ? (nextDataModel.portfolio as A2uiJsonObject)
          : {}),
        asOfLabel: "Earlier portfolio snapshot (no longer in vault)",
        totalValue: "Snapshot replaced",
        totalDelta: "Ask One for your current portfolio to see updated holdings",
        investedValue: "--",
        costBasisValue: "--",
        cashValue: "--",
        positionCount: "--",
        holdingsRows: [["--", "This historical card's snapshot was replaced or removed", "--", "--", "--"]],
        sourceLabel: "Historical snapshot",
        coverageLabel: "Original snapshot is no longer in vault",
      };
      mutated = true;
    } else if (
      needsVault &&
      !waitingForLiveVaultQuotes &&
      (effectiveFinancialData !== undefined || (!isUnlocked && !isVaultFlagUnlocked))
    ) {
      const builtPortfolio = buildPortfolioDataModel(effectiveFinancialData ?? null, isUnlocked);
      const activeSnapId =
        effectiveFinancialData?.activeSource === "statement"
          ? effectiveFinancialData.activeStatementSnapshotId ?? null
          : effectiveFinancialData?.activeSource === "plaid"
            ? "plaid"
            : null;
      nextDataModel.portfolio = {
        ...builtPortfolio,
        ...(activeSnapId ? { snapshotId: activeSnapId } : {}),
      };
      if (surfaceKind === "plaid_cashflow") {
        nextDataModel.plaid = buildPlaidDataModel(effectiveFinancialData ?? null, isUnlocked);
      }
      mutated = true;
    } else if (
      needsVault &&
      isVaultFlagUnlocked &&
      (effectiveFinancialData === undefined || waitingForLiveVaultQuotes)
    ) {
      nextDataModel.portfolio = {
        ...(typeof nextDataModel.portfolio === "object" && nextDataModel.portfolio !== null
          ? (nextDataModel.portfolio as A2uiJsonObject)
          : {}),
        asOfLabel: "Loading active vault portfolio...",
        sourceLabel: "Reading active vault record...",
      };
      mutated = true;
    }

    if (needsMarket && marketData) {
      const marketSlice = buildMarketDataModel(marketData);
      if (marketSlice) {
        nextDataModel.market = marketSlice;
        mutated = true;
      }
    }

    if (
      surfaceKind === "portfolio_optimizer" &&
      isUnlocked &&
      effectiveFinancialData &&
      (!Array.isArray(nextDataModel.healthRadar) || nextDataModel.healthRadar.length === 0)
    ) {
      const profile =
        typeof nextDataModel.riskProfile === "string" ? nextDataModel.riskProfile : "balanced";
      const hydratedRadar = buildVaultOptimizerHealthRadar(effectiveFinancialData, profile);
      if (hydratedRadar && hydratedRadar.length > 0) {
        nextDataModel.healthRadar = hydratedRadar;
        mutated = true;
      }
    }

    if (surfaceKind === "stock_preview") {
      const ticker =
        typeof surface.dataModel.ticker === "string"
          ? normalizeMarketSymbol(surface.dataModel.ticker)
          : "";
      const view = effectiveFinancialData ? activePortfolioChatView(effectiveFinancialData) : null;
      const holding = ticker
        ? view?.positions.find(
            ({ position }) => normalizeMarketSymbol(position.symbol) === ticker,
          )
        : undefined;
      const groups = marketData ? toMoverGroups(marketData) : null;
      const quote = ticker
        ? [...(groups?.gain ?? []), ...(groups?.lose ?? [])].find(
            (m) => normalizeMarketSymbol(m.symbol) === ticker,
          )
        : undefined;
      if (holding || quote || !isUnlocked || effectiveFinancialData !== undefined) {
        const prevStock =
          typeof nextDataModel.stock === "object" && nextDataModel.stock !== null
            ? (nextDataModel.stock as A2uiJsonObject)
            : {};
        const seededPrice =
          typeof prevStock.price === "string" &&
          prevStock.price.trim().length > 0 &&
          prevStock.price !== "Loading..." &&
          prevStock.price !== "Delayed quote"
            ? prevStock.price
            : null;
        const seededChange =
          typeof prevStock.change === "string" &&
          prevStock.change.trim().length > 0 &&
          prevStock.change !== "--" &&
          prevStock.change !== "Ready for analysis"
            ? prevStock.change
            : null;
        // Prefer the backend turn's exact seeded quote over stale market-home movers cache
        // so card spot price and holding value match the turn's prose to the exact penny.
        const resolvedPriceLabel =
          seededPrice ??
          (quote && typeof quote.price === "number"
            ? formatMoney(quote.price, "USD")
            : "Delayed quote");
        const resolvedChangeLabel =
          seededChange ?? (quote ? formatPct(quote.changePct) : "Ready for analysis");

        let positionSummary = "Not held in active portfolio";
        let positionDelta = "";
        if (!isUnlocked) {
          positionSummary = "Vault locked";
        } else if (holding) {
          const holdingCurrency = holding.facts.currency ?? view?.currency ?? "USD";
          const surfaceCurrency =
            typeof surface.dataModel.currency === "string"
              ? surface.dataModel.currency.trim().toUpperCase()
              : "USD";
          const seededSpot = parseFormattedSpotNumber(seededPrice);
          const qty = typeof holding.facts.quantity === "number" ? holding.facts.quantity : null;
          const costBasis =
            typeof holding.facts.cost_basis === "number" && holding.facts.cost_basis > 0
              ? holding.facts.cost_basis
              : null;
          const canDeriveFromSpot =
            seededSpot !== null &&
            qty !== null &&
            qty > 0 &&
            holdingCurrency.toUpperCase() === surfaceCurrency;
          const effectiveMarketValue = canDeriveFromSpot
            ? Math.round(seededSpot * qty * 100) / 100
            : holding.facts.market_value;
          const effectiveGain =
            canDeriveFromSpot && costBasis !== null && effectiveMarketValue !== null
              ? Math.round((effectiveMarketValue - costBasis) * 100) / 100
              : typeof holding.facts.unrealized_gain === "number"
                ? holding.facts.unrealized_gain
                : null;
          const effectiveGainPct =
            effectiveGain !== null && costBasis !== null && costBasis > 0
              ? (effectiveGain / costBasis) * 100
              : typeof holding.facts.unrealized_gain_pct === "number"
                ? holding.facts.unrealized_gain_pct
                : null;

          positionSummary = formatMoney(effectiveMarketValue, holdingCurrency);
          if (effectiveGain !== null && effectiveGainPct !== null) {
            const sign = effectiveGain >= 0 ? "+" : "-";
            positionDelta = `${sign}${formatMoney(Math.abs(effectiveGain), holdingCurrency)} (${formatPct(effectiveGainPct)})`;
          } else if (effectiveGainPct !== null) {
            positionDelta = formatPct(effectiveGainPct);
          }
        }

        const savedTickerDecision = ticker
          ? savedDecisionForSymbol(savedStockDecisions, ticker)
          : null;
        const savedStanceWord = (() => {
          const raw = String(savedTickerDecision?.decision || "").trim().toLowerCase();
          if (raw === "buy" || raw === "strong_buy") return "Buy";
          if (raw === "sell" || raw === "reduce" || raw === "avoid") return "Sell";
          if (raw === "hold" || raw === "watch") return "Hold";
          return null;
        })();

        nextDataModel.stock = {
          ...prevStock,
          price: resolvedPriceLabel,
          change: resolvedChangeLabel,
          positionSummary,
          positionDelta,
          ...(savedStanceWord ? { verdict: savedStanceWord } : {}),
        };
        mutated = true;

        // Enrich bare-ticker subtitles (e.g. "SBSI · Buy") from the owner's vault
        // holding name, align stance with the owner's completed Full AI Analysis,
        // and ensure legacy stock_preview cards also bind positionDelta.
        const holdingDisplayName =
          holding &&
          typeof holding.facts.name === "string" &&
          holding.facts.name.trim().length > 0 &&
          holding.facts.name.trim().toUpperCase() !== ticker &&
          holding.facts.name.trim().toLowerCase() !== "holding"
            ? holding.facts.name.trim()
            : null;
        if (holdingDisplayName || positionDelta || savedStanceWord) {
          let nextComponents: Map<string, A2uiComponent> | null = null;
          for (const [compId, comp] of surface.components.entries()) {
            if (
              (holdingDisplayName || savedStanceWord) &&
              comp.component === "SurfaceCard" &&
              typeof comp.subtitle === "string"
            ) {
              let updatedSub = comp.subtitle.trim();
              if (holdingDisplayName) {
                if (updatedSub.toUpperCase() === ticker) {
                  updatedSub = holdingDisplayName;
                } else if (updatedSub.toUpperCase().startsWith(`${ticker} ·`)) {
                  updatedSub = `${holdingDisplayName}${updatedSub.slice(ticker.length)}`;
                }
              }
              if (savedStanceWord) {
                if (/·\s*(?:Buy|Hold|Sell|Watch|Reduce)\b/i.test(updatedSub)) {
                  updatedSub = updatedSub.replace(
                    /·\s*(?:Buy|Hold|Sell|Watch|Reduce)\b/i,
                    `· ${savedStanceWord}`,
                  );
                } else if (updatedSub) {
                  updatedSub = `${updatedSub} · ${savedStanceWord}`;
                }
              }
              if (updatedSub && updatedSub !== comp.subtitle) {
                if (!nextComponents) nextComponents = new Map(surface.components);
                nextComponents.set(compId, { ...comp, subtitle: updatedSub });
              }
            } else if (positionDelta && comp.component === "MetricStrip") {
              let stripChanged = false;
              const updatedItems = comp.items.map((item) => {
                if (item.label === "Your holding" && item.delta === undefined) {
                  stripChanged = true;
                  return { ...item, delta: { "@path": "/stock/positionDelta" } };
                }
                return item;
              });
              if (stripChanged) {
                if (!nextComponents) nextComponents = new Map(surface.components);
                nextComponents.set(compId, { ...comp, items: updatedItems });
              }
            }
          }
          if (nextComponents) {
            return { ...surface, components: nextComponents, dataModel: nextDataModel };
          }
        }
      }
    }

    return mutated ? { ...surface, dataModel: nextDataModel } : surface;
  }, [effectiveFinancialData, financialLoadError, frozenPortfolioSlice, isUnlocked, isVaultFlagUnlocked, marketData, needsHydration, needsMarket, needsVault, savedStockDecisions, snapshotSuperseded, surface, surfaceKind, waitingForLiveVaultQuotes]);
}
