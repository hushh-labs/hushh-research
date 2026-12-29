import type { PortfolioData } from "@/components/finance/types/portfolio";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { overviewFacts } from "@/components/finance/views/portfolio-display-facts";
import { resolveFinancePortfolio } from "@/lib/finance/brokerage/resolve-portfolio-source";
import { groupHoldingPositions } from "@/lib/finance/holding-positions";
import { KaiFinancialResourceService, type KaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import { sinceBought } from "@/lib/finance/portfolio-performance";
import { resolveEquitySector } from "@/lib/finance/sector-classification";
import { extractHoldingMetrics, summarizePortfolioSnapshot } from "@/lib/finance/portfolio-snapshot-summary";
import { getCachedPublicStockQuotesSnapshot } from "@/lib/finance/public-quote-cache";
import {
  isLiveQuotableHolding,
  repricePortfolioWithLiveQuotes,
} from "@/lib/finance/use-portfolio-live-quotes";
import { isMarketSessionOpen } from "@/lib/finance/use-live-market-quotes";
import { loadPublicStockQuotesBatch } from "@/lib/services/public-stock-quote";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export const PORTFOLIO_CONTEXT_TOOL = "read_portfolio_context";
export const PORTFOLIO_CONTEXT_CONTRACT = 1;

export type PortfolioContextRequest = {
  section: "holdings" | "allocation" | "performance";
  source: "active" | "last_card";
  ticker?: string;
  detail?: "expanded";
};

const TICKER = /^[A-Z0-9][A-Z0-9.-]{0,15}$/;
const MAX_CARD_REFERENCES = 16;
const REFERENCE_TTL_MS = 30 * 60 * 1000;
const MAX_LEGACY_POSITIONS = 40;
const MAX_EXPANDED_POSITIONS = 64;

export function parsePortfolioContextRequest(value: unknown): PortfolioContextRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { section, source, ticker, detail, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || (source !== "active" && source !== "last_card")) return null;
  if (section !== "holdings" && section !== "allocation" && section !== "performance") return null;
  if ("ticker" in value && (section !== "holdings" || typeof ticker !== "string" || !TICKER.test(ticker))) return null;
  if ("detail" in value && detail !== "expanded") return null;
  return {
    section, source, ...(typeof ticker === "string" ? { ticker } : {}),
    ...(detail === "expanded" ? { detail } : {}),
  };
}

type PortfolioSource = {
  kind: "statement" | "plaid";
  snapshotId: string | null;
};

type CardReference = PortfolioSource & {
  epoch: number;
  observedAt: number;
  fingerprint: string;
};

// Only a source reference and digest stay in the active browser runtime.
const cardReferences = new Map<string, CardReference>();
const referenceKey = (owner: string, thread: string) => JSON.stringify([owner, thread]);

function activeSource(resource: KaiFinancialResource): PortfolioSource {
  return {
    kind: resource.activeSource,
    snapshotId: resource.activeSource === "statement" ? resource.activeStatementSnapshotId : null,
  };
}

function observationDate(resource: KaiFinancialResource, source: PortfolioSource, portfolio: PortfolioData) {
  const value = source.kind === "plaid"
    ? resource.plaidStatus?.aggregate?.last_synced_at
    : resource.statementSnapshots.find(snapshot => snapshot.id === source.snapshotId)?.statementPeriodEnd
      ?? portfolio.account_info?.statement_period_end;
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) || !Number.isFinite(Date.parse(value))) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(value).toISOString();
}

const knownNumber = (value: number | undefined | null) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const currencyCode = (value: unknown) => {
  const code = typeof value === "string" ? value.trim().toUpperCase() : null;
  return code && /^[A-Z]{3}$/.test(code) ? code : null;
};

import { classifyHoldingAssetLabel } from "@/lib/finance/asset-classification";

function resolvePositionAssetBucket(
  position: { is_cash_equivalent?: boolean; asset_type?: string; asset_class?: string; sector?: string; symbol?: string; name?: string },
): "Cash" | "Equities" | "Fixed Income" | "Real Assets" | "Receivables" | "Other" {
  return classifyHoldingAssetLabel(position);
}

function portfolioChatView(resource: KaiFinancialResource, source: PortfolioSource, portfolio: PortfolioData) {
  const asOf = observationDate(resource, source, portfolio);
  const statementSnapshot = source.kind === "statement"
    ? resource.statementSnapshots.find(snapshot => snapshot.id === source.snapshotId)
    : undefined;
  const unifiedSummary = summarizePortfolioSnapshot(portfolio, {
    asOfOverride: asOf,
    fileName: statementSnapshot?.fileName ?? null,
    label: statementSnapshot?.label ?? null,
  });
  const statementCurrency = source.kind === "statement" ? currencyCode(portfolio.account_info?.currency) : null;
  const positions = groupHoldingPositions(portfolio.holdings || [])
    .filter(position => !position.pending_delete)
    .map(position => {
      const symbol = position.symbol?.trim().toUpperCase() ?? "";
      const idType = position.identifier_type as string | undefined;
      const isPrivateCusipOrCash =
        idType === "cusip" ||
        idType === "isin" ||
        idType === "private";
      const ticker = !isPrivateCusipOrCash && TICKER.test(symbol) ? symbol : null;
      const name = (position.name || ticker || "Holding").replace(/[\x00-\x1F\x7F]/g, " ").trim().slice(0, 100);
      const entries = position.entries.filter(entry => !("pending_delete" in entry && entry.pending_delete === true));
      const currencies = new Set(entries.map(entry =>
        currencyCode(entry.currency || entry.iso_currency_code) ?? statementCurrency));
      const valueUnavailable = entries.some(entry =>
        entry.market_value_unavailable || knownNumber(entry.market_value) === null);
      const metrics = extractHoldingMetrics(position as unknown as Record<string, unknown>);
      const assetBucket = resolvePositionAssetBucket(position);
      const assetType = typeof position.asset_type === "string" && position.asset_type.trim()
        ? position.asset_type.trim().slice(0, 100)
        : typeof position.asset_class === "string" && position.asset_class.trim()
          ? position.asset_class.trim().slice(0, 100)
          : undefined;
      const resolvedSector =
        assetBucket === "Equities"
          ? resolveEquitySector({
              symbol: ticker || symbol,
              name,
              holdingSector: typeof position.sector === "string" ? position.sector : null,
              assetType: assetType ?? null,
            })
          : null;
      const sector =
        resolvedSector ||
        (typeof position.sector === "string" && position.sector.trim()
          ? position.sector.trim().slice(0, 100)
          : undefined);
      const priceBasis = position.price_basis === "live" || position.price_basis === "statement"
        ? position.price_basis
        : undefined;
      const stmtPrice = knownNumber(position.statement_price);
      const stmtGain = knownNumber(position.statement_unrealized_gain_loss);
      const stmtGainPct = knownNumber(position.statement_unrealized_gain_loss_pct);
      const dailyChangePct = knownNumber(position.live_change_pct);
      const priceAsOf =
        typeof position.price_as_of === "string" && position.price_as_of.trim()
          ? position.price_as_of.trim()
          : undefined;
      return { position, facts: {
        ticker, name: name || "Holding",
        currency: currencies.size === 1 ? currencies.values().next().value ?? null : null,
        market_value: valueUnavailable || currencies.size > 1 ? null : knownNumber(position.market_value),
        ...(metrics.quantity !== null ? { quantity: metrics.quantity } : {}),
        ...(metrics.unit_price !== null ? { unit_price: metrics.unit_price } : {}),
        ...(metrics.cost_basis !== null ? { cost_basis: metrics.cost_basis } : {}),
        ...(metrics.unrealized_gain !== null ? { unrealized_gain: metrics.unrealized_gain } : {}),
        ...(metrics.unrealized_gain_pct !== null ? { unrealized_gain_pct: metrics.unrealized_gain_pct } : {}),
        asset_bucket: assetBucket,
        ...(assetType ? { asset_type: assetType } : {}),
        ...(sector ? { sector } : {}),
        ...(priceBasis ? { price_basis: priceBasis } : {}),
        ...(dailyChangePct !== null ? { change_percent_today: dailyChangePct } : {}),
        ...(priceAsOf ? { price_as_of: priceAsOf } : {}),
        ...(stmtPrice !== null ? { statement_price: stmtPrice } : {}),
        ...(stmtGain !== null ? { statement_unrealized_gain: stmtGain } : {}),
        ...(stmtGainPct !== null ? { statement_unrealized_gain_pct: stmtGainPct } : {}),
      } };
    })
    .sort(({ facts: a }, { facts: b }) =>
      Number(a.currency === null) - Number(b.currency === null) ||
      (a.currency ?? "").localeCompare(b.currency ?? "") ||
      (a.currency && b.currency && a.market_value !== b.market_value
        ? (b.market_value ?? -Infinity) - (a.market_value ?? -Infinity)
        : 0));
  const currencies = new Set(positions.map(({ facts }) => facts.currency));
  const currency = currencies.size === 1 ? currencies.values().next().value ?? null : null;
  const model = mapPortfolioToDashboardViewModel(portfolio);
  const gain = sinceBought(model.canonicalModel.positions);
  const unifiedTotalValue =
    knownNumber(model.hero.totalValue) && model.hero.totalValue > 0
      ? model.hero.totalValue
      : unifiedSummary.total_value;
  const observedValue = positions.some(({ facts }) => facts.market_value !== null) ||
    knownNumber(portfolio.account_summary?.ending_value) !== null || unifiedTotalValue > 0;
  // Match the chart's saved allocation rows, including an authored allocation
  // mix supplied with the statement, and its portfolio-value denominator.
  const allocation = currency && (!statementCurrency || statementCurrency === currency) &&
      model.quality.allocationReady &&
      model.allocation.length <= 6 && unifiedTotalValue > 0
    ? model.allocation.filter(row => Number.isFinite(row.value) && row.value > 0)
      .map(row => ({ ...row, percent: row.value / unifiedTotalValue * 100 }))
    : null;
  const { invested, cash } = overviewFacts(model, portfolio);
  return {
    as_of: asOf,
    date_kind: asOf ? (source.kind === "plaid" ? "last_synced" : "statement_end") : "unknown",
    stale_days: unifiedSummary.stale_days,
    is_stale: unifiedSummary.is_stale,
    is_synthetic_test: unifiedSummary.is_synthetic_test,
    currency,
    singleCurrency: currency !== null,
    positions,
    allocation,
    gain: currency ? gain : null,
    invested: currency ? invested : null,
    cash: currency ? (cash ?? (unifiedSummary.cash_value > 0 ? unifiedSummary.cash_value : null)) : null,
    receivables: currency && unifiedSummary.receivables_value > 0 ? unifiedSummary.receivables_value : null,
    history: model.history,
    performance: {
      value: currency && observedValue ? knownNumber(unifiedTotalValue) : null,
      holdings_market_value: currency ? knownNumber(unifiedSummary.holdings_market_value) : null,
      cash_value: currency ? knownNumber(unifiedSummary.cash_value) : null,
      receivables_value: currency ? knownNumber(unifiedSummary.receivables_value) : null,
      unrealized_gain: currency ? knownNumber(gain?.gain) : null,
      unrealized_percent: currency ? knownNumber(gain?.pct) : null,
      covered: currency ? gain?.covered ?? 0 : 0,
      eligible: currency ? gain?.eligible ?? 0 : 0,
      history_available: currency !== null && model.quality.historyReady && model.history.length >= 2,
    },
  };
}

export function activePortfolioChatView(resource: KaiFinancialResource) {
  return resource.activePortfolio
    ? portfolioChatView(resource, activeSource(resource), resource.activePortfolio)
    : null;
}

const STALE_DAYS_THRESHOLD = 30;

export interface InPodPortfolioMirrorSummary {
  observation_date: string | null;
  is_stale_gt_30d: boolean;
  currency: string | null;
  source: "statement" | "plaid";
  portfolio_snapshot: {
    as_of: string | null;
    source: "statement" | "plaid";
    currency: string | null;
    total_value: number | null;
    cash_value: number | null;
    receivables_value: number | null;
    stale_days: number | null;
    is_stale: boolean;
    holdings: {
      positions: Array<Record<string, unknown>>;
      total_count: number;
      matched_count: number;
      investment_rows: number;
      unique_tickers: number | null;
    };
    allocation: Array<{ bucket: string; percent: number; value?: number }> | null;
    performance: Record<string, unknown>;
  } | null;
  nws_report?: Record<string, unknown> | null;
}

/**
 * Build a strictly read-only, single-currency-guarded in-pod mirror projection
 * (observation_date, is_stale_gt_30d, currency, top holdings, verbatim nws_report).
 * Never merges USD and INR and never includes Plaid tokens or raw account numbers.
 */
export function buildInPodPortfolioMirrorSummary(
  resource: KaiFinancialResource,
  nwsReport?: Record<string, unknown> | null,
): InPodPortfolioMirrorSummary {
  const source = activeSource(resource);
  const view = resource.activePortfolio
    ? portfolioChatView(resource, source, resource.activePortfolio)
    : null;
  const observationDate = view?.as_of ?? null;
  const isStaleGt30d = Boolean(
    view && (view.is_stale || (typeof view.stale_days === "number" && view.stale_days > STALE_DAYS_THRESHOLD)),
  );
  return {
    observation_date: observationDate,
    is_stale_gt_30d: isStaleGt30d,
    currency: view?.currency ?? null,
    source: source.kind,
    portfolio_snapshot: view
      ? {
          as_of: observationDate,
          source: source.kind,
          currency: view.currency,
          total_value: view.performance.value,
          cash_value: view.cash,
          receivables_value: view.receivables,
          stale_days: view.stale_days,
          is_stale: isStaleGt30d,
          holdings: {
            positions: view.positions.slice(0, MAX_EXPANDED_POSITIONS).map(({ facts }) => facts),
            total_count: view.positions.length,
            matched_count: view.positions.length,
            investment_rows: Math.max(
              view.positions.length,
              (resource.activePortfolio?.holdings ?? []).filter(
                row => !("pending_delete" in row && row.pending_delete === true),
              ).length,
            ),
            unique_tickers: view.positions.every(({ facts }) => facts.ticker !== null)
              ? new Set(view.positions.map(({ facts }) => facts.ticker)).size
              : null,
          },
          allocation:
            view.allocation?.map(({ name, percent, value }) => ({
              bucket: name,
              percent,
              value,
            })) ?? null,
          performance: view.performance,
        }
      : null,
    ...(nwsReport ? { nws_report: nwsReport } : {}),
  };
}

function portfolioFacts(resource: KaiFinancialResource, source: PortfolioSource, portfolio: PortfolioData) {
  const { as_of, date_kind, stale_days, is_stale, is_synthetic_test, currency, positions, allocation, performance, cash, receivables } =
    portfolioChatView(resource, source, portfolio);
  return {
    as_of, date_kind, stale_days, is_stale, is_synthetic_test, currency,
    positions: positions.map(({ facts }) => facts),
    allocation: allocation?.map(({ name, percent, value }) => ({ bucket: name, percent, value })) ?? null,
    performance,
    cash,
    receivables,
  };
}

async function fingerprint(facts: ReturnType<typeof portfolioFacts>) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(facts)));
  return new Uint8Array(hash).join(".");
}

export async function rememberPortfolioCard(
  thread: string,
  resource: KaiFinancialResource,
) {
  if (!resource.activePortfolio) return;
  const key = referenceKey(resource.userId, thread);
  const epoch = snapshotVaultSessionEpoch();
  const observedAt = Date.now();
  const source = activeSource(resource);
  const digest = await fingerprint(portfolioFacts(resource, source, resource.activePortfolio));
  if (!isVaultSessionEpochCurrent(epoch) || (cardReferences.get(key)?.observedAt ?? 0) > observedAt) return;
  cardReferences.delete(key);
  cardReferences.set(key, { ...source, epoch, observedAt, fingerprint: digest });
  if (cardReferences.size > MAX_CARD_REFERENCES) {
    const oldest = cardReferences.keys().next().value;
    if (oldest) cardReferences.delete(oldest);
  }
}

type UnavailableReason = "source_unavailable" | "card_unavailable" | "section_unavailable" | "portfolio_changed";
const unavailable = (reason: UnavailableReason) => ({ status: "unavailable", reason });

export async function readPortfolioContext(
  session: { userId: string; vaultKey: string; vaultOwnerToken: string; threadId: string },
  request: PortfolioContextRequest,
  isCurrent: () => boolean,
  { allocationValues = false }: { allocationValues?: boolean } = {},
) {
  const reference = request.source === "last_card"
    ? cardReferences.get(referenceKey(session.userId, session.threadId)) : undefined;
  if (request.source === "last_card" && (!reference || !isVaultSessionEpochCurrent(reference.epoch) ||
      Date.now() - reference.observedAt >= REFERENCE_TTL_MS)) return unavailable("card_unavailable");

  const read = await KaiFinancialResourceService.readForAnswer(session, isCurrent);
  if (!read) return unavailable("portfolio_changed");
  const { resource } = read;
  const currentSource = activeSource(resource);
  const source = reference ?? currentSource;
  const useActive = source.kind === currentSource.kind && source.snapshotId === currentSource.snapshotId;
  const portfolio = useActive ? resource.activePortfolio :
    resource.financialDomain && resolveFinancePortfolio(resource.financialDomain, source);
  if (!portfolio) return unavailable(reference ? "card_unavailable" : "source_unavailable");

  const baseFacts = portfolioFacts(resource, source, portfolio);
  if (reference && (await fingerprint(baseFacts)) !== reference.fingerprint) {
    return unavailable("card_unavailable");
  }
  if (!read.isCurrent()) return unavailable("portfolio_changed");

  // Reprice holdings with live quotes across holdings, allocation, and performance so Chat
  // prose and inline cards share the exact same live totals and buckets (N1, N8, R22).
  let effectivePortfolio = portfolio;
  if (Array.isArray(portfolio.holdings) && portfolio.holdings.length > 0) {
    const QUOTE_FRESH_TTL_MS = 60_000;
    const nowMs = Date.now();
    const cachedQuotes = getCachedPublicStockQuotesSnapshot();
    const isQuoteFreshEnough = (sym: string): boolean => {
      const q = cachedQuotes[sym];
      if (!q || !Number.isFinite(q.price) || q.price <= 0) return false;
      if (q.stale) return false;
      const quotedTs = q.quotedAt ? Date.parse(q.quotedAt) : NaN;
      return Number.isFinite(quotedTs) && nowMs - quotedTs <= QUOTE_FRESH_TTL_MS;
    };
    const sortedMissing = Array.from(
      portfolio.holdings
        .filter((row) => isLiveQuotableHolding(row))
        .reduce((acc, row) => {
          const sym = String(row.symbol || "").trim().toUpperCase();
          if (!sym || isQuoteFreshEnough(sym)) return acc;
          const mv = knownNumber(row.market_value) ?? 0;
          const prev = acc.get(sym) ?? -1;
          if (mv > prev) acc.set(sym, mv);
          return acc;
        }, new Map<string, number>())
        .entries(),
    )
      .sort((a, b) => b[1] - a[1])
      .map(([sym]) => sym)
      .slice(0, 100);
    let mergedQuotes = { ...cachedQuotes };
    for (let offset = 0; offset < sortedMissing.length; offset += 50) {
      const chunk = sortedMissing.slice(offset, offset + 50);
      try {
        const fetched = await loadPublicStockQuotesBatch(
          chunk,
          undefined,
          isMarketSessionOpen("US"),
        );
        mergedQuotes = { ...mergedQuotes, ...fetched };
      } catch {
        // Non-blocking: fall back to cached or statement prices.
      }
    }
    if (Object.keys(mergedQuotes).length > 0) {
      const repriced = repricePortfolioWithLiveQuotes(portfolio, mergedQuotes);
      if (repriced.hasLivePricing) {
        effectivePortfolio = repriced.portfolio;
      }
    }
  }
  if (!read.isCurrent()) return unavailable("portfolio_changed");

  const { positions, allocation, performance, cash, receivables, ...metadata } =
    effectivePortfolio === portfolio ? baseFacts : portfolioFacts(resource, source, effectivePortfolio);

  const result = { status: "ok", source: source.kind, selection: request.source, ...metadata };
  if (request.section === "allocation") {
    if (!allocation?.length || performance.value === null) return unavailable("section_unavailable");
    return allocationValues
      ? { ...result, allocation, allocation_total: performance.value }
      : { ...result, allocation: allocation.map(({ bucket, percent }) => ({ bucket, percent })) };
  }
  if (request.section === "performance") {
    return performance.value !== null || performance.unrealized_gain !== null || performance.history_available
      ? { ...result, performance } : unavailable("section_unavailable");
  }
  const matched = request.ticker ? positions.filter(position => position.ticker === request.ticker) : positions;
  return {
    ...result,
    ...(request.detail === "expanded"
      ? {
          ...(performance.value !== null ? { total_value: performance.value } : {}),
          ...(cash !== null ? { cash_value: cash } : {}),
          ...(receivables !== null ? { receivables_value: receivables } : {}),
        }
      : {}),
    holdings: {
      // Private agents on an older image refuse a whole answer that has an unknown field.
      positions: matched
        .slice(0, request.detail === "expanded" ? MAX_EXPANDED_POSITIONS : MAX_LEGACY_POSITIONS)
        .map(({ change_percent_today: _change, price_as_of: _pricedAt, ...position }) => position),
      total_count: positions.length,
      matched_count: matched.length,
      ...(request.detail === "expanded" ? {
        investment_rows: (portfolio.holdings ?? []).filter(
          row => !("pending_delete" in row && row.pending_delete === true),
        ).length,
        unique_tickers: positions.every(row => row.ticker !== null)
          ? new Set(positions.map(row => row.ticker)).size
          : null,
      } : {}),
    },
  };
}
