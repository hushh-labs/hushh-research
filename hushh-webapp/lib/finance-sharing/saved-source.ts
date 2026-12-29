import { selectProfileFromFinancialDomain } from "@/lib/services/finance-profile-service";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { getStatementSnapshots } from "@/lib/finance/brokerage/financial-sources";
import { resolveFinancePortfolio } from "@/lib/finance/brokerage/resolve-portfolio-source";
import { loadFinancialForVault } from "@/lib/finance/plaid-vault/vault-sync";
import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import { getCachedPublicStockQuotesSnapshot } from "@/lib/finance/public-quote-cache";
import { repricePortfolioWithLiveQuotes } from "@/lib/finance/use-portfolio-live-quotes";
import type { PublicStockQuote } from "@/lib/services/public-stock-quote";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { financeDigest, type FinanceSource } from "./contract";
import { assertSavedSourceIntegrity } from "./advisor-source-integrity";
import { requireFinanceSession, type FinanceShareContext } from "@/lib/services/finance-sharing-service";

export { resolveFinancePortfolio };

function usesCurrentV7Representation(
  financial: Record<string, unknown>,
  source: FinanceSource,
): boolean {
  return (
    !source.representation &&
    String(financial.pkm_contract_version || "").startsWith("7.") &&
    Boolean(
      financial.financial_core_v7 &&
        typeof financial.financial_core_v7 === "object" &&
        !Array.isArray(financial.financial_core_v7),
    )
  );
}

function tryPeekOwnerFinancial(
  userId: string,
  source: FinanceSource,
  requireActiveSource: boolean,
): Record<string, unknown> | null {
  const peeked =
    PkmDomainResourceService.peek({ userId, domain: "financial" })?.data?.data ??
    KaiFinancialResourceService.peek(userId)?.data?.financialDomain ??
    null;
  if (!peeked || typeof peeked !== "object" || Object.keys(peeked).length === 0) return null;
  if (requireActiveSource) {
    const active = KaiFinancialResourceService.activeSavedSource(userId, peeked);
    if (!active || active.kind !== source.kind || active.snapshotId !== source.snapshotId) {
      return null;
    }
  }
  const resolvedSource: FinanceSource = usesCurrentV7Representation(peeked, source)
    ? { ...source, representation: "current-v7" }
    : source;
  return resolveFinancePortfolio(peeked, resolvedSource) ? peeked : null;
}

export async function readSavedFinance(
  context: FinanceShareContext, source: FinanceSource, allowCashOnly = false,
  options?: {
    requireActiveSource: boolean;
    ownerPortfolioReview?: boolean;
    liveQuotes?: Record<string, PublicStockQuote> | null;
  },
) {
  requireFinanceSession(context);
  const financial =
    (options?.ownerPortfolioReview
      ? tryPeekOwnerFinancial(context.userId, source, Boolean(options.requireActiveSource))
      : null) ?? (await loadFinancialForVault(context));
  requireFinanceSession(context);
  if (!financial) throw new Error("This portfolio source is no longer available.");
  if (options?.requireActiveSource) {
    const active = KaiFinancialResourceService.activeSavedSource(context.userId, financial);
    if (!active || active.kind !== source.kind || active.snapshotId !== source.snapshotId) {
      throw new Error("Your active portfolio changed. Reopen the sharing card to review it again.");
    }
  }
  const resolvedSource: FinanceSource = usesCurrentV7Representation(financial, source)
    ? { ...source, representation: "current-v7" } : source;
  const portfolio = resolveFinancePortfolio(financial, resolvedSource);
  if (!portfolio) throw new Error("Open the approved portfolio source to refresh this share.");
  if (allowCashOnly) assertSavedSourceIntegrity(financial, resolvedSource, portfolio, options?.ownerPortfolioReview ? "owner-review" : "advisor");
  const cash = portfolio.account_summary?.cash_balance ?? portfolio.cash_balance;
  const cashOnly = !portfolio.holdings?.length && allowCashOnly && typeof cash === "number" && Number.isFinite(cash) && cash >= 0;
  if (!portfolio.holdings?.length && !cashOnly) throw new Error("This source has no shareable positions or reported cash balance.");
  const declaredTotal = portfolio.total_value ?? portfolio.account_summary?.ending_value;
  if (cashOnly && declaredTotal !== undefined && declaredTotal !== null && declaredTotal !== cash) {
    throw new Error("This source's total does not match its reported cash balance, so it cannot be shared in full.");
  }
  const modelPortfolio = cashOnly && declaredTotal == null ? { ...portfolio, total_value: cash } : portfolio;
  const core = financial.financial_core_v7 as Record<string, unknown> | undefined;
  const accountCurrencies = source.kind === "plaid" ? [financial.accounts_v1, core?.accounts].flatMap(root =>
    root && typeof root === "object" ? Object.values(root).flatMap(raw => {
      const account = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const balances = account.balances && typeof account.balances === "object" ? account.balances as Record<string, unknown> : {};
      return [account.iso_currency_code, account.currency, balances.iso_currency_code].filter((v): v is string => typeof v === "string" && Boolean(v));
    }) : []) : [];
  if (accountCurrencies.some(currency => currency !== "USD") || (portfolio.holdings || []).some(h => (h.iso_currency_code || h.currency || "USD") !== "USD")) {
    throw new Error("This sharing view currently supports USD portfolios. No currency conversion has been applied.");
  }
  if (source.kind === "plaid" && (portfolio.holdings || []).some(h => !h.persistent_account_id && !h.account_id)) throw new Error("Account membership could not be verified for this linked portfolio.");
  const accounts = [...new Set((portfolio.holdings || []).map(h => h.persistent_account_id || h.account_id || h.account_mask || "legacy"))].sort();
  const connections = source.kind === "plaid" ? Object.keys((financial.connections_v1 as object) || {}).sort() : [];
  // Identity roster only: changing balances remains eligible; adding/removing an account does not.
  const artifacts = resolvedSource.representation === "current-v7" ? getStatementSnapshots(financial).map(s => [s.id, s.artifact_ref]) : [];
  const sourceFence = await financeDigest(JSON.stringify([resolvedSource, accounts, connections, Object.keys((core?.accounts as object) || {}).sort(), artifacts, portfolio.account_info?.account_number ?? null]));
  requireFinanceSession(context);
  const liveQuoteSnapshot =
    options?.liveQuotes === null
      ? null
      : (options?.liveQuotes ?? getCachedPublicStockQuotesSnapshot());
  const displayPortfolio =
    liveQuoteSnapshot && Object.keys(liveQuoteSnapshot).length > 0
      ? (() => {
          const repriced = repricePortfolioWithLiveQuotes(modelPortfolio, liveQuoteSnapshot);
          return repriced.hasLivePricing ? repriced.portfolio : modelPortfolio;
        })()
      : modelPortfolio;
  return { profile: selectProfileFromFinancialDomain(financial), model: mapPortfolioToDashboardViewModel(displayPortfolio), portfolio: modelPortfolio, sourceFence, source: resolvedSource };
}
