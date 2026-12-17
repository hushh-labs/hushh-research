// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAuth } from "@/hooks/use-auth";
import {
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import { KaiFinancialResourceService, type KaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import { KaiMarketHomeResourceService } from "@/lib/finance/finance-market-home-resource";
import { toMoverGroups } from "@/lib/finance/market-mover-rows";
import { normalizeMarketSymbol } from "@/lib/finance/market-symbol";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
import { activePortfolioChatView, rememberPortfolioCard } from "@/lib/finance/portfolio-chat-context";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import type { KaiHomeInsightsV2 } from "@/lib/services/api-service";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";
import type { A2uiJsonObject, A2uiSurface } from "./surface-store";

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

function buildPortfolioDataModel(data: KaiFinancialResource | null, unlocked: boolean): A2uiJsonObject {
  if (!unlocked) {
    return {
      asOfLabel: "Unlock your vault to hydrate portfolio figures locally",
      totalValue: "Vault locked",
      totalDelta: "Zero-knowledge encrypted",
      investedValue: "--",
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

  const currency = view.currency ?? "USD";
  const totalVal = view.performance?.value ?? null;
  const investedVal = view.invested ?? null;
  const cashVal = view.cash ?? null;
  const gainPct = view.performance?.unrealized_percent ?? view.gain?.pct ?? null;
  const gainAbs = view.performance?.unrealized_gain ?? view.gain?.gain ?? null;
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

  const rawAlloc = view.allocation ?? [];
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
      : [
          { label: "Cost basis", value: Number(investedVal ?? totalVal ?? 0) || 0 },
          { label: "Current", value: Number(totalVal ?? 0) || 0 },
        ];

  const asOfFormatted = view.as_of
    ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(
        new Date(view.as_of),
      )
    : "Latest snapshot";

  return {
    asOfLabel: `${sourceName} · ${asOfFormatted}`,
    totalValue: formatMoney(totalVal, currency),
    totalDelta: deltaParts.join(" ") || `${view.positions.length} holdings`,
    investedValue: formatMoney(investedVal, currency),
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

function buildPlaidDataModel(data: KaiFinancialResource | null, unlocked: boolean): A2uiJsonObject {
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
          "Cash / Depository",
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
    inflows30d: "In Vault Mirror",
    outflows30d: "In Vault Mirror",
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
export function useA2uiVaultFinanceHydration(
  surface: A2uiSurface,
  portfolioConversationId?: string,
): A2uiSurface {
  const surfaceKind =
    typeof surface.dataModel.surfaceKind === "string" ? surface.dataModel.surfaceKind : null;
  const needsHydration = Boolean(surfaceKind && HYDRATED_FINANCE_SURFACE_KINDS.has(surfaceKind));
  const needsVault =
    surfaceKind === "finance_portfolio" ||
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
  const [marketData, setMarketData] = useState<KaiHomeInsightsV2 | null>(null);

  const isVaultFlagUnlocked = Boolean(vault?.isVaultUnlocked);
  const isUnlocked = Boolean(
    userId && isVaultFlagUnlocked && vault?.vaultKey && vault?.vaultOwnerToken,
  );
  const vaultKey = vault?.vaultKey ?? null;
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;

  useEffect(() => {
    if (!needsVault || !userId) return;
    return subscribeToPkmDomainChanges((change) => {
      if (change.userId === userId && change.domain === "financial") {
        setPkmRevision((rev) => rev + 1);
      }
    });
  }, [needsVault, userId]);

  useEffect(() => {
    if (!needsVault || !isUnlocked || !userId || !vaultKey || !vaultOwnerToken) {
      setFinancialData(undefined);
      return;
    }
    let active = true;
    const isCurrent = () => active && isVaultSessionEpochCurrent(epoch);
    void KaiFinancialResourceService.readForAnswer(
      { userId, vaultKey, vaultOwnerToken },
      isCurrent,
    )
      .then((res) => {
        if (!isCurrent()) return;
        const nextResource = res?.isCurrent() ? res.resource : null;
        setFinancialData(nextResource);
        if (portfolioConversationId && nextResource?.activePortfolio) {
          void rememberPortfolioCard(portfolioConversationId, nextResource).catch(() => undefined);
        }
      })
      .catch(() => {
        if (isCurrent()) setFinancialData(null);
      });
    return () => {
      active = false;
    };
  }, [epoch, isUnlocked, needsVault, pkmRevision, portfolioConversationId, userId, vaultKey, vaultOwnerToken]);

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

  return useMemo(() => {
    if (!needsHydration) return surface;
    const nextDataModel: A2uiJsonObject = { ...surface.dataModel };
    let mutated = false;

    if (needsVault && (financialData !== undefined || (!isUnlocked && !isVaultFlagUnlocked))) {
      nextDataModel.portfolio = buildPortfolioDataModel(financialData ?? null, isUnlocked);
      if (surfaceKind === "plaid_cashflow") {
        nextDataModel.plaid = buildPlaidDataModel(financialData ?? null, isUnlocked);
      }
      mutated = true;
    } else if (needsVault && isVaultFlagUnlocked && financialData === undefined) {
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

    if (surfaceKind === "stock_preview") {
      const ticker =
        typeof surface.dataModel.ticker === "string"
          ? normalizeMarketSymbol(surface.dataModel.ticker)
          : "";
      const view = financialData ? activePortfolioChatView(financialData) : null;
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
      if (holding || quote || !isUnlocked || financialData !== undefined) {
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
        nextDataModel.stock = {
          ...prevStock,
          price:
            quote && typeof quote.price === "number"
              ? formatMoney(quote.price, "USD")
              : (seededPrice ?? "Delayed quote"),
          change: quote ? formatPct(quote.changePct) : (seededChange ?? "Ready for analysis"),
          positionSummary: !isUnlocked
            ? "Vault locked"
            : holding
              ? formatMoney(holding.facts.market_value, holding.facts.currency ?? view?.currency ?? "USD")
              : "Not held in active portfolio",
        };
        mutated = true;
      }
    }

    return mutated ? { ...surface, dataModel: nextDataModel } : surface;
  }, [financialData, isUnlocked, isVaultFlagUnlocked, marketData, needsHydration, needsMarket, needsVault, surface, surfaceKind]);
}
