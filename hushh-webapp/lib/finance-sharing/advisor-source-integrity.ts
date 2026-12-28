import { getStatementSnapshots } from "@/lib/finance/brokerage/financial-sources";
import { projectedLinkedAccounts, toPortfolioData as toVaultPortfolioData } from "@/lib/finance/plaid-vault/projection";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import type { FinanceSource } from "./contract";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | null => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
const currency = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim().toUpperCase() : null;
const currencies = (value: RecordValue | null | undefined): string[] => value ? [value.currency, value.iso_currency_code, value.unofficial_currency_code].map(currency).filter((item): item is string => Boolean(item)) : [];

function hasUnsupportedExposure(holding: RecordValue): boolean {
  const side = String(holding.position_side || "").trim().toLowerCase();
  return Boolean(holding.is_short || holding.is_short_position || holding.is_liability_position ||
    (side && side !== "long"));
}

function validLinkedHolding(holding: RecordValue, account: RecordValue, security: RecordValue | null): boolean {
  const units = [...currencies(holding), ...currencies(account), ...currencies(record(account.balances)), ...currencies(security)];
  return currency(holding.iso_currency_code) === "USD" && units.every(item => item === "USD")
    && !hasUnsupportedExposure(holding)
    && typeof holding.quantity === "number" && Number.isFinite(holding.quantity) && holding.quantity > 0
    && typeof holding.institution_value === "number" && Number.isFinite(holding.institution_value) && holding.institution_value > 0;
}

function ownerReviewHoldings(financial: RecordValue, holdings: RecordValue): RecordValue {
  const accounts = projectedLinkedAccounts(financial);
  const connections = new Map(Object.entries(record(financial.connections_v1) || {}));
  const securities = record(financial.securities_v1) || {};
  const qualified = new Map<string, string>();
  const seen = new Set<string>();
  const retained: [string, RecordValue][] = [];
  const invalid = () => new Error("The linked portfolio's positions or account membership could not be verified for review.");
  for (const [key, account] of accounts) {
    const identity = JSON.stringify([account.item_id, account.account_id]);
    if (qualified.has(identity)) throw invalid();
    qualified.set(identity, key);
  }
  for (const [key, raw] of Object.entries(holdings)) {
    const holding = record(raw);
    if (!holding || ![holding.item_id, holding.account_id, holding.security_id].every(id => typeof id === "string" && id.trim())) throw invalid();
    const item = String(holding.item_id);
    const id = JSON.stringify([item, holding.account_id, holding.security_id]);
    const qualifiedKey = qualified.get(JSON.stringify([item, holding.account_id]));
    const account = qualifiedKey === undefined ? undefined : accounts.get(qualifiedKey);
    if (seen.has(id) || !account || !record(connections.get(item))) throw invalid();
    seen.add(id);
    if (!account.duplicate_of) {
      retained.push([key, holding]);
      continue;
    }
    // A re-link can have a different snapshot. Only its canonical account contributes to the projection.
    const canonical = accounts.get(account.duplicate_of);
    if (!canonical || canonical.item_id === item || !record(connections.get(canonical.item_id))
      || !validLinkedHolding(holding, record(account)!, record(securities[String(holding.security_id)]))) throw invalid();
  }
  return Object.fromEntries(retained);
}

function assertLinkedSource(financial: RecordValue, portfolio: PortfolioData, ownerReview: boolean): void {
  const rawHoldings = record(financial.holdings_v1);
  // Deduplicate verified re-linked duplicate Plaid accounts canonically for both
  // owner portfolio reviews and advisor introductions, while still validating
  // currency, exposure, and account membership across every duplicate holding.
  const holdings = rawHoldings ? ownerReviewHoldings(financial, rawHoldings) : rawHoldings;
  const accounts = record(financial.accounts_v1) || {};
  const securities = record(financial.securities_v1) || {};
  const rows = portfolio.holdings || [];
  if (!holdings || Object.keys(holdings).length !== rows.length || rows.length > 100) {
    if (ownerReview) throw new Error("Some linked positions could not be included in your portfolio review.");
    throw new Error("The linked portfolio cannot be shared completely. Check for duplicate or unavailable positions.");
  }
  const seen = new Set<string>();
  for (const position of rows) {
    const match = Object.entries(holdings).find(([, value]) => {
      const holding = record(value);
      return holding && holding.account_id === position.account_id && holding.security_id === position.security_id && holding.item_id === position.item_id;
    });
    const holding = record(match?.[1]);
    const account = Object.values(accounts).map(record).find(item => item?.account_id === holding?.account_id && item?.item_id === holding?.item_id);
    const security = record(securities[String(holding?.security_id || "")]);
    if (!match || seen.has(match[0]) || !holding || !account || !validLinkedHolding(holding, account, security)
      || holding.quantity !== position.quantity || holding.institution_value !== position.market_value
      || (ownerReview && ((position.persistent_account_id ?? null) !== (account.persistent_account_id ?? null)
        || (position.account_mask ?? null) !== (account.mask ?? null)))
      || typeof position.price !== "number" || !Number.isFinite(position.price) || position.price <= 0) {
      if (ownerReview) throw new Error("The value, currency, or account for a linked position could not be verified for your review.");
      throw new Error("The linked source has positions or currency information that cannot be verified accurately for advisor review.");
    }
    seen.add(match[0]);
  }
}

/** Check the selected saved source before its normalizer can drop or invent values. */
export function assertSavedSourceIntegrity(financial: RecordValue, source: FinanceSource, portfolio: PortfolioData, purpose: "advisor" | "owner-review"): void {
  const connections = record(financial.connections_v1);
  const linkedPortfolio = source.kind === "plaid" && connections && Object.keys(connections).length ? toVaultPortfolioData(financial) : null;
  if (linkedPortfolio?.holdings?.length) {
    assertLinkedSource(financial, portfolio, purpose === "owner-review");
    return;
  }
  let raw: RecordValue | null = null;
  let entries: unknown = null;
  let accountCurrencies: string[] = [];
  let positionCurrencies: string[][] = [];
  if (source.representation === "current-v7") {
    raw = record(financial.financial_core_v7);
    const positions = record(raw?.positions);
    const securities = record(raw?.securities) || {};
    const accounts = record(raw?.accounts) || {};
    accountCurrencies = Object.values(accounts).flatMap(value => {
      const account = record(value);
      return [...currencies(account), ...currencies(record(account?.balances))];
    });
    if (!positions) throw new Error("The selected source's positions cannot be verified for advisor review.");
    entries = Object.values(positions).map(value => {
      const position = record(value) || {};
      const security = record(securities[String(position.security_id || "")]) || {};
      const account = record(accounts[String(position.account_id || "")]) || Object.values(accounts).map(record).find(item => item?.account_id === position.account_id);
      positionCurrencies.push([...currencies(position), ...currencies(security), ...currencies(account), ...currencies(record(account?.balances))]);
      return { ...security, ...position, symbol: security.symbol || position.symbol };
    });
  } else if (source.snapshotId) {
    const snapshot = getStatementSnapshots(financial).find(item => item.id === source.snapshotId);
    const outer = record(snapshot);
    accountCurrencies = [...currencies(outer), ...currencies(record(outer?.account_info)), ...currencies(record(outer?.account_summary)), ...currencies(record(outer?.source))];
    raw = record(snapshot?.canonical_v2) || record(snapshot);
    entries = raw?.holdings;
  } else {
    if (getStatementSnapshots(financial).length) throw new Error("The selected source cannot be verified for advisor review.");
    raw = record(financial.portfolio);
    entries = raw?.holdings;
  }
  if (!raw || !Array.isArray(entries)) throw new Error("The selected source's positions cannot be verified for advisor review.");
  const normalized = portfolio.holdings || [];
  if (entries.length !== normalized.length || entries.length > 100) throw new Error("The selected source cannot be shared completely. Check its positions before advisor review.");
  const account = record(raw.account_info) || {};
  const summary = record(raw.account_summary) || {};
  const sourceCurrencies = [...currencies(raw), ...currencies(account), ...currencies(summary)];
  const rowCurrencies: string[] = [];
  for (const [index, value] of entries.entries()) {
    const row = record(value);
    const price = row?.price ?? row?.price_per_unit;
    const projected = normalized[index];
    if (!row || !projected || !String(row.symbol || "").trim() || typeof row.market_value !== "number" || !Number.isFinite(row.market_value)
      || row.market_value < 0 || hasUnsupportedExposure(row)
      || typeof row.quantity !== "number" || !Number.isFinite(row.quantity) || typeof price !== "number" || !Number.isFinite(price)
      || projected.market_value !== row.market_value || projected.quantity !== row.quantity || projected.price !== price
      || [row.cost_basis, row.unrealized_gain_loss, row.unrealized_gain_loss_pct].some(item => item != null && (typeof item !== "number" || !Number.isFinite(item)))
      || (row.cost_basis != null && projected.cost_basis !== row.cost_basis)
      || (row.unrealized_gain_loss != null && projected.unrealized_gain_loss !== row.unrealized_gain_loss)
      || (row.unrealized_gain_loss_pct != null && projected.unrealized_gain_loss_pct !== row.unrealized_gain_loss_pct)
      || projected.symbol !== String(row.symbol).trim().toUpperCase()) {
      throw new Error("The selected source has positions that cannot be verified accurately for advisor review.");
    }
    // An untagged position is read as USD; any currency the source names must still be USD.
    rowCurrencies.push(...currencies(row), ...(positionCurrencies[index] || []));
  }
  const allCurrencies = [...sourceCurrencies, ...accountCurrencies, ...rowCurrencies];
  if (allCurrencies.some(item => item !== "USD")) throw new Error("Advisor review currently supports USD portfolios only.");
}

export function assertAdvisorSourceIntegrity(financial: RecordValue, source: FinanceSource, portfolio: PortfolioData): void {
  assertSavedSourceIntegrity(financial, source, portfolio, "advisor");
}
