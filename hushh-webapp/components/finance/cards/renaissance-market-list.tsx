"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { NativeFinanceLayer, useNativeFinancePaneActive } from "@/components/finance/native-finance-workspace";
import type { NativeWorkspaceSurfaceSection, NativeWorkspaceSurfaceRow } from "@/lib/capacitor/native-workspace-surface";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { historyRowIntent, useVisibleHistoryPreview } from "@/lib/finance/stock-history-resource";
import {
  savedDecisionForSymbol,
  type SavedStockDecisions,
} from "@/lib/finance/use-saved-stock-decisions";
import { StockDetailContent, type StockHistoryLoader } from "@/components/finance/cards/stock-detail-content";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { StockListToolbar } from "@/components/finance/cards/stock-list-toolbar";
import { useIsMobile } from "@/hooks/use-mobile";
import { SymbolAvatar, symbolAvatarFallback } from "@/components/finance/shared/symbol-avatar";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SettingsGroup } from "@/components/profile/settings-ui";
import { buildKaiMarketRoute } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { marketSettingsGroupClassName } from "@/components/finance/shared/market-surface-theme";
import type {
  KaiHomeNewsItem,
  KaiHomePickSource,
  KaiHomeRenaissanceItem,
  KaiMarketCompanyFacts,
} from "@/lib/services/api-service";
import { cn } from "@/lib/utils";
import {
  formatNativeCompactNumber,
  formatNativeCurrency,
  inferListingCurrency,
} from "@/lib/finance/market-value-format";
import { formatMarketQuoteTime } from "@/lib/finance/market-quote-time";
import { getFinancialCompatibilityView } from "@/lib/finance/brokerage/financial-sources";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { isMarketSessionOpen, useLiveMarketQuotes } from "@/lib/finance/use-live-market-quotes";
import {
  loadPublicStockQuotesBatch,
  type PublicStockQuote,
  type StockQuoteLoader,
} from "@/lib/services/public-stock-quote";
import {
  getCachedPublicStockQuotesSnapshot,
  isFresherPublicStockQuote,
  isFresherThanRowQuote,
  subscribePublicStockQuotes,
} from "@/lib/finance/public-quote-cache";
import { getTickerUniverseSnapshot, preloadTickerUniverse } from "@/lib/finance/ticker-universe-cache";
import { canonicalizeSectorLabel, resolveEquitySector } from "@/lib/finance/sector-classification";

const ALL_FILTER = "all";
const PICKS_BATCH_SIZE = 24;
const DIRECT_US_SYMBOL_RE = /^[A-Z]{1,5}(?:[.-][AB])?$/;
const KNOWN_INDIA_TICKERS = new Set([
  "RELIANCE",
  "TCS",
  "INFY",
  "HDFCBANK",
  "ICICIBANK",
  "SBIN",
  "BHARTIARTL",
  "ITC",
  "LT",
  "KOTAKBANK",
  "WIPRO",
  "TATAMOTORS",
  "TATASTEEL",
  "BAJFINANCE",
  "MARUTI",
  "HINDUNILVR",
  "AXISBANK",
  "SUNPHARMA",
  "ADANIENT",
  "NIFTY",
  "NIFTY50",
  "SENSEX",
]);

function looksLikeIndiaTickerQuery(raw: string): boolean {
  const upper = raw.trim().toUpperCase();
  if (!upper) return false;
  if (upper.endsWith(".NS") || upper.endsWith(".BO")) return true;
  const root = upper.replace(/\.(NS|BO)$/i, "");
  return KNOWN_INDIA_TICKERS.has(root);
}

const POPULAR_SEARCHABLE_SECURITIES: ReadonlyArray<{
  symbol: string;
  company_name: string;
  sector: string;
}> = [
  { symbol: "TSLA", company_name: "Tesla, Inc.", sector: "Consumer Discretionary" },
  { symbol: "SPY", company_name: "SPDR S&P 500 ETF Trust", sector: "Broad Market ETF" },
  { symbol: "VOO", company_name: "Vanguard S&P 500 ETF", sector: "Broad Market ETF" },
  { symbol: "VTI", company_name: "Vanguard Total Stock Market ETF", sector: "Broad Market ETF" },
  { symbol: "QQQ", company_name: "Invesco QQQ Trust (NASDAQ-100 ETF)", sector: "Broad Market ETF" },
  { symbol: "IVV", company_name: "iShares Core S&P 500 ETF", sector: "Broad Market ETF" },
  { symbol: "SCHD", company_name: "Schwab U.S. Dividend Equity ETF", sector: "Dividend Equity ETF" },
  { symbol: "DIA", company_name: "SPDR Dow Jones Industrial Average ETF", sector: "Broad Market ETF" },
  { symbol: "IWM", company_name: "iShares Russell 2000 ETF", sector: "Broad Market ETF" },
  { symbol: "BND", company_name: "Vanguard Total Bond Market ETF", sector: "Fixed Income ETF" },
  { symbol: "META", company_name: "Meta Platforms, Inc.", sector: "Communication Services" },
  { symbol: "KO", company_name: "The Coca-Cola Company", sector: "Consumer Staples" },
  { symbol: "CCL", company_name: "Carnival Corporation & plc", sector: "Consumer Discretionary" },
  { symbol: "PLTR", company_name: "Palantir Technologies Inc.", sector: "Technology" },
  { symbol: "AMD", company_name: "Advanced Micro Devices, Inc.", sector: "Technology" },
  { symbol: "NFLX", company_name: "Netflix, Inc.", sector: "Communication Services" },
  { symbol: "DIS", company_name: "The Walt Disney Company", sector: "Communication Services" },
  { symbol: "UBER", company_name: "Uber Technologies, Inc.", sector: "Technology" },
  { symbol: "JNJ", company_name: "Johnson & Johnson", sector: "Health Care" },
  { symbol: "XOM", company_name: "Exxon Mobil Corporation", sector: "Energy" },
  { symbol: "JPM", company_name: "JPMorgan Chase & Co.", sector: "Financials" },
  { symbol: "V", company_name: "Visa Inc.", sector: "Financials" },
  { symbol: "MA", company_name: "Mastercard Incorporated", sector: "Financials" },
  { symbol: "COST", company_name: "Costco Wholesale Corporation", sector: "Consumer Staples" },
];

function rowSearchText(row: KaiHomeRenaissanceItem): string {
  const symbolAliases = [row.symbol, row.quote_symbol]
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => [value, value.replace(/\./g, "-"), value.replace(/-/g, ".")]);
  return [
    ...symbolAliases,
    row.company_name,
    row.sector,
    row.tier,
    row.investment_thesis,
    row.recommendation_bias,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function mergeMarketCompanyFacts(
  current: Record<string, KaiMarketCompanyFacts>,
  incoming: Record<string, KaiMarketCompanyFacts>,
  rows: KaiHomeRenaissanceItem[],
): Record<string, KaiMarketCompanyFacts> {
  const merged = { ...current };
  for (const [symbol, facts] of Object.entries(incoming)) {
    const previous = current[symbol] || rows.find((row) => (row.quote_symbol || row.symbol) === symbol)?.company_facts;
    merged[symbol] = facts.unavailable && previous && !previous.unavailable
      ? { ...previous, stale: true }
      : facts;
  }
  return merged;
}

export function RiaPicksList({
  rows = [],
  sources = [],
  activeSourceId = "default",
  onSourceChange,
  controlMode = "inline",
  loadCompanyFacts,
  onAnalyze,
  onSelectedSymbolChange,
  loadHistory,
  loadQuote,
  toolbarActions,
  news = [],
  nativeStatus = [],
  onHistory,
  historyOpen = false,
  loadCompanyNews,
  userId,
  isVaultUnlocked = false,
  savedDecisions,
}: {
  userId?: string | null;
  isVaultUnlocked?: boolean;
  savedDecisions?: SavedStockDecisions;
  nativeStatus?: NativeWorkspaceSurfaceRow[];
  onHistory?: () => void;
  historyOpen?: boolean;
  rows?: KaiHomeRenaissanceItem[];
  sources?: KaiHomePickSource[];
  activeSourceId?: string;
  onSourceChange?: (sourceId: string) => void;
  controlMode?: "inline" | "adaptive-surface";
  loadCompanyFacts?: (symbols: string[], signal?: AbortSignal) => Promise<Record<string, KaiMarketCompanyFacts>>;
  onAnalyze?: (symbol: string) => void;
  onSelectedSymbolChange?: (symbol: string | null) => void;
  loadHistory?: StockHistoryLoader;
  loadQuote?: StockQuoteLoader;
  toolbarActions?: ReactNode;
  news?: KaiHomeNewsItem[];
  loadCompanyNews?: (symbol: string, signal: AbortSignal) => Promise<KaiHomeNewsItem[]>;
}) {
  const nativeActive = useNativeFinancePaneActive("analysis");
  const isMobile = useIsMobile();
  void controlMode;
  const [selectedSeed, setSelectedRow] = useState<KaiHomeRenaissanceItem | null>(
    null,
  );
  const baseSelectedRow = selectedSeed ? rows.find(row =>
    (row.quote_symbol || row.symbol) === (selectedSeed.quote_symbol || selectedSeed.symbol)) || selectedSeed : null;
  const [query, setQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<"curated" | "az" | "gainers" | "cap">("curated");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 220);
    return () => window.clearTimeout(timer);
  }, [query]);
  const [tierFilter, setTierFilter] = useState<string>(ALL_FILTER);
  const [sectorFilter, setSectorFilter] = useState<string>(ALL_FILTER);
  const [visibleCount, setVisibleCount] = useState(PICKS_BATCH_SIZE);
  const endOfList = useRef<HTMLDivElement>(null);
  const [factsBySymbol, setFactsBySymbol] = useState<Record<string, KaiMarketCompanyFacts>>({});
  const [searchedQuotesBySymbol, setSearchedQuotesBySymbol] = useState<Record<string, PublicStockQuote>>({});
  const [settledSearchedSymbols, setSettledSearchedSymbols] = useState<Record<string, true>>({});
  const [detailQuotesBySymbol, setDetailQuotesBySymbol] = useState<Record<string, PublicStockQuote>>({});
  const [sharedQuotesBySymbol, setSharedQuotesBySymbol] = useState<Record<string, PublicStockQuote>>(() =>
    getCachedPublicStockQuotesSnapshot(),
  );

  useEffect(() => {
    return subscribePublicStockQuotes(() => {
      setSharedQuotesBySymbol(getCachedPublicStockQuotesSnapshot());
    });
  }, []);

  const handleDetailLiveQuote = useCallback((quote: PublicStockQuote) => {
    const key = String(quote.symbol || "").trim().toUpperCase();
    if (!key) return;
    setDetailQuotesBySymbol((current) => {
      if (!isFresherPublicStockQuote(current[key], quote)) return current;
      return { ...current, [key]: { ...quote, symbol: key } };
    });
  }, []);

  useEffect(() => {
    onSelectedSymbolChange?.(baseSelectedRow?.symbol ?? null);
    return () => onSelectedSymbolChange?.(null);
  }, [baseSelectedRow?.symbol, onSelectedSymbolChange]);

  const availableSources = useMemo<KaiHomePickSource[]>(
    () =>
      sources.length > 0
        ? sources
        : [
            {
              id: "default",
              label: "Default list",
              kind: "default",
              state: "ready",
              is_default: true,
            },
          ],
    [sources],
  );

  const activeSource = useMemo(
    () =>
      availableSources.find((source) => source.id === activeSourceId) ??
      availableSources[0] ??
      null,
    [activeSourceId, availableSources],
  );

  const rowSector = useCallback(
    (row: KaiHomeRenaissanceItem): string =>
      resolveEquitySector({
        symbol: row.quote_symbol || row.symbol,
        name: row.company_name,
        holdingSector: row.sector,
      }) ||
      canonicalizeSectorLabel(row.sector) ||
      String(row.sector || "").trim(),
    [],
  );

  const sectors = useMemo(
    () =>
      [
        ...new Set(
          rows.map((row) => rowSector(row)).filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b)),
    [rowSector, rows],
  );

  const [tickerUniverse, setTickerUniverse] = useState(() => getTickerUniverseSnapshot() ?? []);
  useEffect(() => {
    let active = true;
    void preloadTickerUniverse().then(() => {
      if (active) setTickerUniverse(getTickerUniverseSnapshot() ?? []);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const [portfolioRevision, setPortfolioRevision] = useState(0);

  useEffect(() => {
    if (!userId) return;
    return subscribeToPkmDomainChanges((change) => {
      if (change.userId === userId && change.domain === "financial") {
        setPortfolioRevision((rev) => rev + 1);
      }
    });
  }, [userId]);

  const portfolioSearchRows = useMemo(() => {
    void portfolioRevision;
    if (!userId) return [] as Array<{ symbol: string; company_name: string; sector: string }>;
    const cache = CacheService.getInstance();
    const resourceEntry = cache.get<{ activePortfolio?: Record<string, unknown> | null }>(
      CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId),
    );
    const domainEntry = cache.get<Record<string, unknown>>(
      CACHE_KEYS.DOMAIN_DATA(userId, "financial"),
    );
    const domainActive = domainEntry
      ? (getFinancialCompatibilityView(domainEntry).activePortfolio as Record<string, unknown> | null)
      : null;
    const fallbackCached = cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId));
    const portfolioObj =
      resourceEntry?.activePortfolio ??
      domainActive ??
      (fallbackCached &&
      typeof fallbackCached === "object" &&
      fallbackCached.portfolio &&
      typeof fallbackCached.portfolio === "object"
        ? (fallbackCached.portfolio as Record<string, unknown>)
        : fallbackCached);
    const rawHoldings = portfolioObj && Array.isArray(portfolioObj.holdings) ? portfolioObj.holdings : [];
    const seen = new Set<string>();
    const out: Array<{ symbol: string; company_name: string; sector: string }> = [];
    for (const item of rawHoldings) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.is_cash_equivalent === true) continue;
      const sym = String(rec.symbol || "").trim().toUpperCase();
      if (!sym || sym === "CASH" || seen.has(sym)) continue;
      seen.add(sym);
      const name = String(rec.name || sym).trim();
      const sector =
        resolveEquitySector({
          symbol: sym,
          name,
          holdingSector: typeof rec.sector === "string" ? rec.sector : null,
          assetType: typeof rec.asset_type === "string" ? rec.asset_type : null,
        }) || "In your portfolio";
      out.push({ symbol: sym, company_name: name, sector });
    }
    return out;
  }, [portfolioRevision, userId]);

  const filteredRows = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const upperQuery = query.trim().toUpperCase();
    const canonicalRoot = (sym: string) => sym.trim().toUpperCase().replace(/\.[A-Z]+$/, "");

    const seenSymbols = new Set<string>();
    const seenNameKeys = new Set<string>();
    const baseMatches: KaiHomeRenaissanceItem[] = [];
    for (const row of rows) {
      const matchesTier =
        tierFilter === ALL_FILTER ||
        String(row.tier || "")
          .trim()
          .toUpperCase() === tierFilter;
      const matchesSector =
        sectorFilter === ALL_FILTER ||
        rowSector(row) === sectorFilter;
      const matchesQuery =
        !normalizedQuery || rowSearchText(row).includes(normalizedQuery);
      if (!matchesTier || !matchesSector || !matchesQuery) continue;
      const sym = String(row.quote_symbol || row.symbol || "").trim().toUpperCase();
      const root = canonicalRoot(sym);
      const nameKey = `${root}:${String(row.company_name || "").trim().toLowerCase()}`;
      if (sym && (seenSymbols.has(sym) || seenSymbols.has(root) || seenNameKeys.has(nameKey))) continue;
      if (sym) {
        seenSymbols.add(sym);
        seenSymbols.add(root);
        seenNameKeys.add(nameKey);
      }
      baseMatches.push(row);
    }

    if (!normalizedQuery) {
      if (sortOrder === "curated") return baseMatches;
      return [...baseMatches].sort((left, right) => {
        if (sortOrder === "az") {
          return String(left.symbol || "").localeCompare(String(right.symbol || ""));
        }
        if (sortOrder === "gainers") {
          const leftChg = typeof left.change_pct === "number" && Number.isFinite(left.change_pct) ? left.change_pct : -Infinity;
          const rightChg = typeof right.change_pct === "number" && Number.isFinite(right.change_pct) ? right.change_pct : -Infinity;
          return rightChg - leftChg;
        }
        const leftCap = left.company_facts?.market_cap ?? left.market_cap ?? -Infinity;
        const rightCap = right.company_facts?.market_cap ?? right.market_cap ?? -Infinity;
        return rightCap - leftCap;
      });
    }

    // Include ALL user portfolio holdings, popular stocks/ETFs (TSLA, SPY, VOO, CCL, etc.),
    // full ticker universe (equities, ETFs, mutual funds, REITs, ADRs), and direct ticker lookup,
    // strictly honoring the active sector filter and deduplicating canonical tickers.
    const extras: KaiHomeRenaissanceItem[] = [];
    const pushExtra = (symbol: string, companyName: string, sector?: string | null) => {
      const cleanSym = symbol.trim().toUpperCase();
      const root = canonicalRoot(cleanSym);
      const cleanName = (companyName || cleanSym).trim();
      const nameKey = `${root}:${cleanName.toLowerCase()}`;
      if (!cleanSym || seenSymbols.has(cleanSym) || seenSymbols.has(root) || seenNameKeys.has(nameKey)) return;
      const resolvedSector =
        resolveEquitySector({
          symbol: cleanSym,
          name: cleanName,
          holdingSector: sector,
        }) ||
        canonicalizeSectorLabel(sector) ||
        "US Market";
      if (sectorFilter !== ALL_FILTER && resolvedSector !== sectorFilter) {
        return;
      }
      seenSymbols.add(cleanSym);
      seenSymbols.add(root);
      seenNameKeys.add(nameKey);
      extras.push({
        symbol: cleanSym,
        quote_symbol: cleanSym,
        company_name: cleanName,
        sector: resolvedSector,
        tier: "",
      } as KaiHomeRenaissanceItem);
    };

    for (const entry of portfolioSearchRows) {
      const hay = `${entry.symbol} ${entry.company_name} ${entry.sector}`.toLowerCase();
      if (hay.includes(normalizedQuery)) {
        pushExtra(entry.symbol, entry.company_name, entry.sector);
      }
    }

    for (const entry of POPULAR_SEARCHABLE_SECURITIES) {
      const hay = `${entry.symbol} ${entry.company_name} ${entry.sector}`.toLowerCase();
      if (hay.includes(normalizedQuery)) {
        pushExtra(entry.symbol, entry.company_name, entry.sector);
      }
    }

    for (const item of tickerUniverse) {
      if (extras.length >= 25) break;
      if (item.tradable === false) continue;
      const ticker = String(item.ticker || "").trim().toUpperCase();
      const title = String(item.title || "").trim();
      const titleLower = title.toLowerCase();
      if (
        !ticker ||
        ((titleLower === "new holding" || titleLower === "unnamed security" || titleLower === "test holding") &&
          !item.cik &&
          !item.exchange)
      ) {
        continue;
      }
      const hay = `${ticker} ${title} ${item.sector || ""}`.toLowerCase();
      if (hay.includes(normalizedQuery)) {
        pushExtra(ticker, title || ticker, item.sector);
      }
    }

    if (
      baseMatches.length === 0 &&
      extras.length === 0 &&
      sectorFilter === ALL_FILTER &&
      DIRECT_US_SYMBOL_RE.test(upperQuery)
    ) {
      pushExtra(upperQuery, `${upperQuery} (Listed security)`, resolveEquitySector({ symbol: upperQuery }));
    }

    // Strict relevance ranking: exact ticker match -> ticker prefix -> name prefix/word -> name substring -> thesis/sector noise.
    const relevanceRank = (item: KaiHomeRenaissanceItem): number => {
      const sym = String(item.symbol || "").trim().toUpperCase();
      const qSym = String(item.quote_symbol || "").trim().toUpperCase();
      const name = String(item.company_name || "").trim().toLowerCase();
      if (sym === upperQuery || qSym === upperQuery) return 0;
      if (sym.startsWith(upperQuery) || qSym.startsWith(upperQuery)) return 1;
      if (name.startsWith(normalizedQuery) || name.includes(` ${normalizedQuery}`)) return 2;
      if (name.includes(normalizedQuery)) return 3;
      return 4;
    };

    return [...baseMatches, ...extras].sort((left, right) => {
      const rankDiff = relevanceRank(left) - relevanceRank(right);
      if (rankDiff !== 0) return rankDiff;
      const leftSym = String(left.symbol || "").trim().toUpperCase();
      const rightSym = String(right.symbol || "").trim().toUpperCase();
      if (leftSym.length !== rightSym.length) return leftSym.length - rightSym.length;
      return leftSym.localeCompare(rightSym);
    });
  }, [portfolioSearchRows, query, rowSector, rows, sectorFilter, sortOrder, tickerUniverse, tierFilter]);

  useEffect(() => {
    setVisibleCount(PICKS_BATCH_SIZE);
  }, [activeSourceId, query, sectorFilter, tierFilter]);

  const hasMoreRows = visibleCount < filteredRows.length;
  const canObserve = typeof IntersectionObserver !== "undefined";
  useEffect(() => {
    const end = endOfList.current;
    if (!hasMoreRows || !end || !canObserve) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((count) => count + PICKS_BATCH_SIZE);
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [canObserve, hasMoreRows, visibleCount]);

  const currentPageRows = useMemo(
    () => filteredRows.slice(0, visibleCount),
    [filteredRows, visibleCount],
  );
  const visibleSymbols = useMemo(
    () => currentPageRows.map((row) => row.quote_symbol || row.symbol).filter(Boolean),
    [currentPageRows],
  );
  // Gate network symbol subscriptions on settled query state so typing "T -> TS -> TSL -> TSLA"
  // filters locally in 0ms without firing intermediate company-facts or quote bursts.
  const isTypingDebouncePending = query.trim() !== debouncedQuery;
  const networkSymbols = useMemo(
    () => (isTypingDebouncePending ? [] : visibleSymbols),
    [isTypingDebouncePending, visibleSymbols],
  );
  const visibleSymbolsKey = networkSymbols.join(",");
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const missingSearchedSymbols = useMemo(() => {
    if (!debouncedQuery || isTypingDebouncePending || baseSelectedRow) return [];
    const out: string[] = [];
    for (const row of currentPageRows) {
      const sym = String(row.quote_symbol || row.symbol || "").trim().toUpperCase();
      if (!sym) continue;
      if (typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0) continue;
      if (
        searchedQuotesBySymbol[sym] ||
        detailQuotesBySymbol[sym] ||
        sharedQuotesBySymbol[sym] ||
        settledSearchedSymbols[sym]
      ) {
        continue;
      }
      out.push(sym);
    }
    return out;
  }, [
    baseSelectedRow,
    currentPageRows,
    debouncedQuery,
    detailQuotesBySymbol,
    isTypingDebouncePending,
    searchedQuotesBySymbol,
    settledSearchedSymbols,
    sharedQuotesBySymbol,
  ]);
  const sessionLive = Boolean(loadQuote?.live) && isMarketSessionOpen("US");
  const reconciledClosedSymbolsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!loadQuote?.live || sessionLive || baseSelectedRow || !visibleSymbolsKey) return;
    const unreconciled = visibleSymbolsKey
      .split(",")
      .map((sym) => sym.trim().toUpperCase())
      .filter((sym) => Boolean(sym) && !reconciledClosedSymbolsRef.current.has(sym))
      .slice(0, PICKS_BATCH_SIZE);
    if (unreconciled.length === 0) return;
    const controller = new AbortController();
    let completed = false;
    void loadPublicStockQuotesBatch(unreconciled, controller.signal, false)
      .then((batch) => {
        if (controller.signal.aborted) return;
        if (Object.keys(batch).length > 0) {
          completed = true;
          for (const sym of unreconciled) {
            reconciledClosedSymbolsRef.current.add(sym);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      if (!completed) {
        controller.abort();
      }
    };
  }, [baseSelectedRow, loadQuote, sessionLive, visibleSymbolsKey]);
  const missingSearchedSymbolsKey = missingSearchedSymbols.join(",");
  useEffect(() => {
    if (!missingSearchedSymbolsKey) return;
    const controller = new AbortController();
    const allBatchSymbols = missingSearchedSymbolsKey.split(",").filter(Boolean);
    void (async () => {
      for (let offset = 0; offset < allBatchSymbols.length; offset += 24) {
        if (controller.signal.aborted) return;
        const chunk = allBatchSymbols.slice(offset, offset + 24);
        let batch: Record<string, PublicStockQuote> = {};
        let succeeded = false;
        try {
          batch = await loadPublicStockQuotesBatch(chunk, controller.signal, sessionLive);
          succeeded = true;
        } catch {
          if (sessionLive && !controller.signal.aborted) {
            try {
              batch = await loadPublicStockQuotesBatch(chunk, controller.signal, false);
              succeeded = true;
            } catch {
              batch = {};
            }
          }
        }
        if (controller.signal.aborted) return;
        if (Object.keys(batch).length > 0) {
          setSearchedQuotesBySymbol((current) => {
            const next = { ...current };
            for (const [sym, quote] of Object.entries(batch)) {
              if (isFresherPublicStockQuote(next[sym], quote)) {
                next[sym] = quote;
              }
            }
            return next;
          });
        }
        if (succeeded) {
          setSettledSearchedSymbols((current) => {
            const next = { ...current };
            for (const sym of chunk) next[sym] = true;
            return next;
          });
        }
      }
    })();
    return () => controller.abort();
  }, [missingSearchedSymbolsKey, sessionLive]);

  const { quotes: liveQuotes, flashBySymbol } = useLiveMarketQuotes({
    symbols: networkSymbols,
    enabled: sessionLive && !baseSelectedRow && networkSymbols.length > 0,
    intervalMs: 15_000,
    trackClock: false,
  });
  const liveRowsBySymbol = useMemo(() => {
    const hasOverlay =
      Object.keys(liveQuotes).length > 0 ||
      Object.keys(searchedQuotesBySymbol).length > 0 ||
      Object.keys(detailQuotesBySymbol).length > 0 ||
      Object.keys(sharedQuotesBySymbol).length > 0;
    if (!hasOverlay) return null;
    const map: Record<string, KaiHomeRenaissanceItem> = {};
    const candidatesRows = baseSelectedRow
      ? [...rows, ...currentPageRows, baseSelectedRow]
      : [...rows, ...currentPageRows];
    for (const row of candidatesRows) {
      const key = String(row.quote_symbol || row.symbol || "").trim().toUpperCase();
      if (!key || key in map) continue;
      let chosen: PublicStockQuote | null = null;
      for (const candidate of [
        searchedQuotesBySymbol[key],
        sharedQuotesBySymbol[key],
        liveQuotes[key],
        detailQuotesBySymbol[key],
      ]) {
        if (candidate && isFresherPublicStockQuote(chosen, candidate)) {
          chosen = candidate;
        }
      }
      const rowHasPrice = typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0;
      const shouldApply =
        chosen &&
        (!rowHasPrice ||
          isFresherThanRowQuote({
            rowPrice: row.price,
            rowQuotedAt: "quoted_at" in row ? row.quoted_at : null,
            candidate: chosen,
            sessionLive,
          }));
      if (chosen && shouldApply && Number.isFinite(chosen.price) && chosen.price > 0) {
        map[key] = {
          ...row,
          price: chosen.price,
          change_pct:
            typeof chosen.changePct === "number" && Number.isFinite(chosen.changePct)
              ? chosen.changePct
              : row.change_pct,
          as_of: chosen.quotedAt || row.as_of,
          quoted_at: chosen.quotedAt || row.quoted_at,
          degraded: Boolean(chosen.stale && chosen.delayed),
        };
      }
    }
    return map;
  }, [
    baseSelectedRow,
    currentPageRows,
    detailQuotesBySymbol,
    liveQuotes,
    rows,
    searchedQuotesBySymbol,
    sessionLive,
    sharedQuotesBySymbol,
  ]);
  const selectedRow = useMemo(() => {
    if (!baseSelectedRow) return null;
    const key = String(baseSelectedRow.quote_symbol || baseSelectedRow.symbol || "")
      .trim()
      .toUpperCase();
    return (key && liveRowsBySymbol?.[key]) || baseSelectedRow;
  }, [baseSelectedRow, liveRowsBySymbol]);
  useEffect(() => {
    if (!loadCompanyFacts || !visibleSymbolsKey) return;
    const controller = new AbortController();
    const symbols = visibleSymbolsKey.split(",");
    void loadCompanyFacts(symbols, controller.signal).then((facts) => {
      if (!controller.signal.aborted) {
        setFactsBySymbol((current) => mergeMarketCompanyFacts(current, facts, rowsRef.current));
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        setFactsBySymbol((current) =>
          mergeMarketCompanyFacts(
            current,
            Object.fromEntries(symbols.map((symbol) => [symbol, { symbol, unavailable: true }])),
            rowsRef.current,
          ),
        );
      }
    });
    return () => controller.abort();
  }, [loadCompanyFacts, visibleSymbolsKey]);
  const selectedFacts = selectedRow ? factsBySymbol[selectedRow.quote_symbol || selectedRow.symbol] || selectedRow.company_facts : undefined;

  const visibleHistory = useVisibleHistoryPreview(loadHistory);
  const content = (
    <div className={cn(styles.detail, "space-y-4")}>
      <StockListToolbar query={query} setQuery={setQuery} tier={tierFilter} setTier={setTierFilter}
        sector={sectorFilter} setSector={setSectorFilter} sectors={sectors}
        sources={availableSources} activeSource={activeSource?.id || "default"} onSourceChange={onSourceChange} actions={toolbarActions} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 className="ui-text-section-label">US Stocks</h2>
          <span
            data-testid="stocks-list-count"
            className="text-xs tabular-nums text-muted-foreground"
          >
            {filteredRows.length.toLocaleString()} {filteredRows.length === 1 ? "stock" : "stocks"}
          </span>
        </div>
        {!query.trim() ? (
          <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Sort:</span>
            <Select
              value={sortOrder}
              onValueChange={(value) =>
                setSortOrder(value as "curated" | "az" | "gainers" | "cap")
              }
            >
              <SelectTrigger
                aria-label="Sort companies"
                data-testid="stocks-sort-select"
                className="h-9 min-h-9 w-[144px] text-xs font-medium text-foreground"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent data-one-type-scale="16-14-12">
                <SelectItem value="curated">Curated order</SelectItem>
                <SelectItem value="az">A–Z</SelectItem>
                <SelectItem value="gainers">Top movers</SelectItem>
                <SelectItem value="cap">Market cap</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">Sorted by relevance</span>
        )}
      </div>
      {looksLikeIndiaTickerQuery(query) ? (
        <div
          data-testid="stocks-india-market-hint"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/70 bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
        >
          <span>
            <strong className="font-semibold text-foreground">{query.trim().toUpperCase()}</strong> trades on NSE/BSE (India). Stocks search currently covers US-listed equities and ETFs.
          </span>
          <button
            type="button"
            onClick={() =>
              requestInternalAppNavigation({
                href: `${buildKaiMarketRoute("market")}&market=IN`,
                scroll: false,
              })
            }
            className="shrink-0 font-semibold text-primary underline-offset-4 hover:underline"
          >
            Open India Market
          </button>
        </div>
      ) : null}
      <SettingsGroup className={marketSettingsGroupClassName}>
        {filteredRows.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 text-sm text-muted-foreground">
            <span>
              {rows.length
                ? sectorFilter !== ALL_FILTER && query.trim()
                  ? `No stocks match "${query.trim()}" in ${sectorFilter}.`
                  : "No stocks match the current filters."
                : `No stocks are available in ${activeSource?.label || "this list"}.`}
            </span>
            {sectorFilter !== ALL_FILTER && query.trim() ? (
              <button
                type="button"
                onClick={() => setSectorFilter(ALL_FILTER)}
                className="text-xs font-semibold text-primary underline-offset-4 hover:underline"
              >
                Search in all sectors
              </button>
            ) : null}
          </div>
        ) : (
          <div
            className={cn(styles.stockRows, "touch-pan-y")}
            data-no-route-swipe
          >
            {currentPageRows.map((baseRow, index) => {
              const symKey = String(baseRow.quote_symbol || baseRow.symbol || "").trim().toUpperCase();
              const row = (symKey && liveRowsBySymbol?.[symKey]) || baseRow;
              const flash = symKey ? flashBySymbol[symKey] : undefined;
              const changePct =
                typeof row.change_pct === "number" &&
                Number.isFinite(row.change_pct)
                  ? row.change_pct
                  : null;
              const rowCurrency = inferListingCurrency(
                row.quote_symbol || row.symbol,
                (row as { currency?: string | null }).currency ?? factsBySymbol[row.quote_symbol || row.symbol]?.currency,
              );
              const cap = factsBySymbol[row.quote_symbol || row.symbol]?.market_cap ?? row.company_facts?.market_cap ?? row.market_cap;
              const capLabel = typeof cap === "number" && cap > 0 ? `${formatNativeCompactNumber(cap, rowCurrency)} cap` : null;

              const rowHasPrice =
                typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0;
              const isSearchQuotePending =
                !rowHasPrice &&
                Boolean(query.trim()) &&
                (isTypingDebouncePending || !settledSearchedSymbols[symKey]);
              const selected = selectedRow?.symbol === row.symbol && selectedRow?.tier === row.tier;
              return (
                <button
                  key={`${row.symbol}-${row.tier || "tierless"}`}
                  type="button"
                  ref={index === 0 ? visibleHistory : undefined}
                  data-history-symbol={row.quote_symbol || row.symbol}
                  {...historyRowIntent(loadHistory, row.quote_symbol || row.symbol)}
                  data-testid="market-pick-row"
                  data-finance-selected={selected || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={selected}
                  data-no-route-swipe
                  onClick={() => setSelectedRow(row)}
                  className={cn(
                    styles.interactiveRow,
                    "group relative isolate flex w-full flex-wrap items-center gap-3 border-t border-border/60 px-4 py-4 text-left first:border-t-0",
                  )}
                >
                  <div className="shrink-0">
                    <SymbolAvatar
                      symbol={String(row.quote_symbol || row.symbol || "—")}
                      name={row.company_name}
                      size="md"
                      loading={index < 15 ? "eager" : "lazy"}
                    />
                  </div>
                  <div className="min-w-0 flex-[1_1_7rem] break-words">
                    <p data-stock-name className="text-sm font-semibold text-foreground">{row.symbol}</p>
                    <p data-stock-meta className="mt-1 text-xs leading-[18px] text-muted-foreground">{row.company_name || row.symbol}</p>
                    <p data-stock-meta className="mt-1 flex flex-wrap gap-x-2 text-xs leading-[18px] text-muted-foreground">
                      {rowSector(row) ? <span>{rowSector(row)}</span> : null}
                      {capLabel ? <span>{capLabel}</span> : null}
                      {row.degraded ? (
                        <span>
                          Delayed
                          {row.quoted_at || row.as_of
                            ? ` · ${formatMarketQuoteTime(row.quoted_at || row.as_of)}`
                            : ""}
                        </span>
                      ) : null}
                    </p>
                  </div>
                  <div
                    className={cn(
                      "ml-auto shrink-0 whitespace-nowrap text-right tabular-nums",
                      isMobile ? "min-w-[5.25rem]" : "",
                    )}
                  >
                    <p
                      className={cn(
                        "inline-block rounded px-1 -mx-1 text-sm font-semibold tabular-nums text-foreground transition-colors duration-500",
                        flash === "up" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                        flash === "down" && "bg-rose-500/15 text-rose-700 dark:text-rose-300",
                      )}
                    >
                      {isSearchQuotePending
                        ? "Loading price"
                        : formatNativeCurrency(row.price, rowCurrency)}
                    </p>
                    <p
                      className={cn(
                        "text-xs font-medium",
                        changePct === null && "text-muted-foreground",
                        changePct !== null &&
                          changePct >= 0 &&
                          "text-emerald-600 dark:text-emerald-400",
                        changePct !== null &&
                          changePct < 0 &&
                          "text-rose-600 dark:text-rose-400",
                      )}
                    >
                      {isSearchQuotePending
                        ? null
                        : changePct === null
                          ? "Change unavailable"
                          : `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`}
                    </p>
                  </div>
                  <MaterialRipple
                    variant="none"
                    effect="fade"
                    disableHover
                    className="z-10"
                  />
                </button>
              );
            })}
          </div>
        )}

        {hasMoreRows ? (
          <div ref={endOfList} className="border-t border-border px-4 py-1 text-center">
            {canObserve ? null : (
              <button
                type="button"
                className="ui-text-row-description min-h-11 px-4 text-muted-foreground"
                onClick={() => setVisibleCount((count) => count + PICKS_BATCH_SIZE)}
              >
                Show more
              </button>
            )}
          </div>
        ) : null}
      </SettingsGroup>

      <KaiControlSurface
        open={Boolean(selectedRow)}
        onOpenChange={(open) => {
          if (!open) setSelectedRow(null);
        }}
        leading={
          selectedRow ? (
            <SymbolAvatar
              symbol={String(
                selectedRow.quote_symbol || selectedRow.symbol || "—",
              )}
              name={selectedRow.company_name}
              size="lg"
              loading="eager"
            />
          ) : null
        }
        title={
          selectedRow?.company_name || selectedRow?.symbol || "Stock detail"
        }
        description={
          selectedRow
            ? [
                selectedRow.symbol,
                rowSector(selectedRow),
                availableSources.length > 1 && activeSource?.label && !activeSource.is_default
                  ? activeSource.label
                  : null,
              ]
                .filter(Boolean)
                .join(" • ")
            : undefined
        }
        surfaceClassName={styles.detail}
        desktopMaxWidthClassName="sm:!max-w-[720px]"
        headerTextOverflow="wrap"
        footer={selectedRow && onAnalyze ? <div className="flex w-full justify-center"><Button size="flow" data-voice-control-id="analysis_stock_details_preview" onClick={() => {
          const symbol = selectedRow.symbol;
          setSelectedRow(null);
          onAnalyze(symbol);
        }}>Analyze {selectedRow.symbol}</Button></div> : undefined}
      >
        {selectedRow ? (
          <StockDetailContent
            key={selectedRow.symbol}
            row={selectedRow}
            facts={selectedFacts}
            loadHistory={loadHistory}
            loadQuote={loadQuote}
            news={news}
            loadCompanyNews={loadCompanyNews}
            onLiveQuote={handleDetailLiveQuote}
            userId={userId}
            isVaultUnlocked={isVaultUnlocked}
            savedDecision={
              savedDecisions
                ? savedDecisionForSymbol(savedDecisions, selectedRow.quote_symbol || selectedRow.symbol) ??
                  savedDecisionForSymbol(savedDecisions, selectedRow.symbol)
                : null
            }
          />
        ) : null}
      </KaiControlSurface>
    </div>
  );

  if (!nativeActive) return content;
  const filters: NativeWorkspaceSurfaceRow[] = [];
  if (availableSources.length > 1) filters.push({ key: "list-source", label: "List source", enabled: Boolean(onSourceChange), choices: availableSources.map(source => ({ key: source.id, label: `${source.label}${source.state === "ready" ? "" : ` · ${source.state}`}`, selected: source.id === activeSource?.id, run: () => onSourceChange?.(source.id) })) });
  if (sectors.length) filters.push({ key: "sector", label: "Sector", choices: ["all", ...sectors].map(value => ({ key: value, label: value === "all" ? "All sectors" : value, selected: sectorFilter === value, run: () => setSectorFilter(value) })) });
  const companies: NativeWorkspaceSurfaceRow[] = currentPageRows.map((baseRow, index) => {
    const symKey = String(baseRow.quote_symbol || baseRow.symbol || "").trim().toUpperCase();
    const row = (symKey && liveRowsBySymbol?.[symKey]) || baseRow;
    const rowCurrency = inferListingCurrency(
      row.quote_symbol || row.symbol,
      (row as { currency?: string | null }).currency ?? factsBySymbol[row.quote_symbol || row.symbol]?.currency,
    );
    const cap = factsBySymbol[row.quote_symbol || row.symbol]?.market_cap ?? row.company_facts?.market_cap ?? row.market_cap;
    const change = typeof row.change_pct === "number" && Number.isFinite(row.change_pct) ? row.change_pct : undefined;
    return { key: `company:${row.quote_symbol || row.symbol}:${index}`, label: row.symbol, finance: { kind: "security", symbol: row.quote_symbol || row.symbol, artwork: symbolAvatarFallback(row.quote_symbol || row.symbol),
      price: formatNativeCurrency(row.price, rowCurrency), ...(change === undefined ? {} : { change }), metadata: [row.company_name || row.symbol, rowSector(row), typeof cap === "number" && cap > 0 ? `${formatNativeCompactNumber(cap, rowCurrency)} cap` : null, row.degraded ? "Delayed" : null].filter(Boolean).join(" · "),
      ...(change === undefined ? { note: "Change unavailable" } : {}) }, web: true, run: () => setSelectedRow(row) };
  });
  if (!companies.length) companies.push({ key: "no-stocks", label: rows.length ? "No stocks match the current filters." : `No stocks are available in ${activeSource?.label || "this list"}.` });
  const visibleStart = filteredRows.length === 0 ? 0 : 1;
  const visibleEnd = currentPageRows.length;
  const sections: NativeWorkspaceSurfaceSection[] = [
    { key: "stock-controls", rows: [...nativeStatus, ...(onHistory ? [{ key: "history", label: "History", web: true, run: onHistory }] : [])] },
    { key: "stock-filters", layout: "toolbar", rows: filters },
    { key: "companies", title: `${visibleStart}–${visibleEnd} of ${filteredRows.length} companies`, rows: companies },
    ...(hasMoreRows ? [{ key: "pages", rows: [{ key: "show-more", label: "Show more", run: () => setVisibleCount((count) => count + PICKS_BATCH_SIZE) }] }] : []),
  ];
  return <NativeFinanceLayer pane="analysis" active contentPresentation="native" title="Stocks" sections={sections} viewKey={`${activeSourceId}:${visibleCount}:${tierFilter}:${sectorFilter}`} search={{ query, label: "Search stocks", change: setQuery }} webChild={Boolean(selectedRow) || historyOpen} fallback={content} />;
}

export const RenaissanceMarketList = RiaPicksList;
