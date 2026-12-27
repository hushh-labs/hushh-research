"use client";

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { Loader2, AlertCircle, RefreshCw, X, WifiOff, ShieldAlert, Clock, CheckCircle2 } from "@/components/icons";
import { Icon } from "@hushh/morphy/ui";
import { setKaiVaultOwnerToken } from "@/lib/services/finance-service";
import { type AnalysisHistoryEntry } from "@/lib/services/finance-history-service";
import { type DecisionResult } from "./views/decision-card";
import { RoundTabsCard } from "./views/round-tabs-card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDown } from "@/components/icons";
import { toast } from "sonner";
import {
  Card as MorphyCard,
  CardContent as MorphyCardContent,
} from "@hushh/morphy/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import type { KaiHomeInsightsV2 } from "@/lib/services/api-service";
import { CacheService } from "@/lib/services/cache-service";
import type { KaiStreamEnvelope } from "@/lib/streaming/finance-stream-types";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import { cn } from "@/lib/utils";
import { ROUTES } from "@/lib/navigation/routes";
import { toInvestorMessage, toInvestorStreamText } from "@/lib/copy/investor-language";
import { formatDebateAnalysisForDisplay } from "@/lib/finance/format-debate-analysis";
import type { PortfolioSource } from "@/lib/finance/brokerage/portfolio-sources";
import {
  DebateRunManagerService,
  type DebateRunTask,
} from "@/lib/services/debate-run-manager";
import { showDebateAlreadyRunningToast } from "@/lib/finance/debate-run-notifications";
import {
  fetchLatestMarketSnapshot,
  getLatestMarketSnapshotFromCache,
} from "@/lib/finance/market-snapshot";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { trackEvent } from "@/lib/observability/client";
import {
  getInitialRoundCollapseState,
  getRoundCollapseStateForDecision,
  getRoundCollapseStateForRound,
} from "./debate-stream-state";

import {
  formatNativeCurrency,
  inferListingCurrency,
} from "@/lib/finance/market-value-format";
import { prepareStockDebate } from "@/lib/finance/prepare-stock-debate";
// ============================================================================
// Types
// ============================================================================

export interface AgentState {
  stage: "idle" | "active" | "complete" | "error";
  text: string;
  thoughts: string[];
  statusMessage?: string;
  error?: string;
  // Rich data from agent_complete
  recommendation?: string;
  confidence?: number;
  metrics?: Record<string, unknown>;
  sources?: string[];
  // Fundamental-specific
  keyMetrics?: Record<string, unknown>;
  quantMetrics?: Record<string, unknown>;
  businessMoat?: string;
  financialResilience?: string;
  growthEfficiency?: string;
  bullCase?: string;
  bearCase?: string;
  // Sentiment-specific
  sentimentScore?: number;
  keyCatalysts?: string[];
  // Valuation-specific
  valuationMetrics?: Record<string, unknown>;
  peerComparison?: Record<string, unknown>;
  priceTargets?: Record<string, unknown>;
}

export interface Insight {
  type: "claim" | "evidence" | "impact" | "bull_case_personalized" | "bear_case_personalized" | "renaissance_verdict";
  id?: string;
  agent: string;
  content: string;
  // Specific fields
  classification?: string; // fact/projection/risk/opportunity
  confidence?: number;
  source?: string;
  magnitude?: string;
  score?: number;
  target_claim_id?: string;
  timestamp: string;
}

const INITIAL_AGENT_STATE: AgentState = {
  stage: "idle",
  text: "",
  thoughts: [],
};

const INITIAL_ROUND_STATE: Record<string, AgentState> = {
  fundamental: { ...INITIAL_AGENT_STATE },
  sentiment: { ...INITIAL_AGENT_STATE },
  valuation: { ...INITIAL_AGENT_STATE },
};
const AGENTS = ["fundamental", "sentiment", "valuation"] as const;

// ============================================================================
// Error Classification
// ============================================================================

type ErrorType = "rate_limit" | "auth_expired" | "server_error" | "connection_lost" | "unknown";

function classifyError(status: number | null, message: string): ErrorType {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth_expired";
  if (status && status >= 500) return "server_error";
  if (message.includes("fetch") || message.includes("network") || message.includes("abort")) return "connection_lost";
  return "unknown";
}

function sanitizeStatusMessage(message: unknown): string {
  const next = toInvestorStreamText(message);
  if (!next) return "";
  if (/initializ/i.test(next)) return "";
  return next;
}

function isCapacityLimitMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("429") ||
    normalized.includes("too many requests") ||
    normalized.includes("resource exhausted") ||
    normalized.includes("capacity")
  );
}

function extractRetrySeconds(message: string, fallbackSeconds = 2): number {
  const match = message.match(/(?:retry(?:ing)?\s+in)\s+(\d+(?:\.\d+)?)s?/i);
  if (!match) return fallbackSeconds;
  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackSeconds;
  return Math.max(1, Math.round(parsed));
}

function toInvestorStreamErrorMessage(raw: unknown): string {
  const sanitized = toInvestorStreamText(raw);
  if (!sanitized) return "Analysis was interrupted. Please try again.";
  if (isCapacityLimitMessage(sanitized)) {
    return "Analysis service is busy right now. We are retrying automatically.";
  }
  return sanitized;
}

function getErrorDisplay(errorType: ErrorType, retryIn?: number): { icon: React.ReactNode; title: string; message: string } {
  switch (errorType) {
    case "rate_limit":
      return {
        icon: <Icon icon={Clock} size={32} className="text-amber-500" />,
        title: "Analysis Queue Is Busy",
        message: retryIn ? `We will retry in ${retryIn}s...` : "Please try again in a moment.",
      };
    case "auth_expired":
      return {
        icon: <Icon icon={ShieldAlert} size={32} className="text-red-500" />,
        title: "Session Needs Refresh",
        message: "Please sign in again to continue.",
      };
    case "server_error":
      return {
        icon: <Icon icon={AlertCircle} size={32} className="text-red-500" />,
        title: "Service Unavailable",
        message: retryIn ? `We will retry in ${retryIn}s...` : "Please try again shortly.",
      };
    case "connection_lost":
      return {
        icon: <Icon icon={WifiOff} size={32} className="text-orange-500" />,
        title: "Connection Lost",
        message: toInvestorMessage("NETWORK_RECOVERY"),
      };
    default:
      return {
        icon: <Icon icon={AlertCircle} size={32} className="text-red-500" />,
        title: "Analysis Interrupted",
        message: "Please try again.",
      };
  }
}

// ============================================================================
// Constants
// ============================================================================


function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value
    .map((item) => String(item || "").trim())
    .filter((item) => item.length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ============================================================================
// Component
// ============================================================================

interface DebateStreamViewProps {
  ticker: string;
  userId: string;
  riskProfile?: string;
  vaultOwnerToken: string;
  vaultKey?: string;
  runId?: string;
  portfolioContextOverride?: Record<string, unknown> | null;
  portfolioSource?: PortfolioSource;
  pickSource?: string;
  onClose: () => void;
  onDecisionReady?: (entry: AnalysisHistoryEntry, meta: { runId: string | null }) => void;
  onDecisionPersisted?: (entry: AnalysisHistoryEntry, meta: { runId: string }) => void;
  showHeader?: boolean;
  detailsExpanded?: boolean;
  onDetailsExpandedChange?: (open: boolean) => void;
  onStreamStateChange?: (state: "running" | "error" | "completed") => void;
}

type HeaderMarketQuote = {
  last_price: number | null;
  change_pct: number | null;
  observed_at: string | null;
  source: string;
};

type StreamPayload = Record<string, unknown>;

function toMarketNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[$,\s]/g, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toEpoch(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickPreferredHeaderQuote(
  current: HeaderMarketQuote | null,
  candidate: HeaderMarketQuote | null
): HeaderMarketQuote | null {
  if (!candidate || candidate.last_price === null || candidate.last_price <= 0) {
    return current;
  }
  if (!current || current.last_price === null || current.last_price <= 0) {
    return candidate;
  }
  const currentEpoch = toEpoch(current.observed_at);
  const candidateEpoch = toEpoch(candidate.observed_at);
  if (candidateEpoch > currentEpoch) return candidate;
  if (candidateEpoch === currentEpoch) {
    if (current.change_pct === null && candidate.change_pct !== null) return candidate;
    if (candidate.last_price !== current.last_price) return candidate;
  }
  return current;
}

function collectHeaderQuoteCandidate(params: {
  ticker: string;
  source: string;
  symbol: unknown;
  price: unknown;
  changePct: unknown;
  observedAt?: unknown;
  payloadGeneratedAt?: string | null;
}): HeaderMarketQuote | null {
  const symbol = String(params.symbol || "")
    .trim()
    .toUpperCase();
  if (!symbol || symbol !== params.ticker) return null;

  const price = toMarketNumber(params.price);
  if (price === null || price <= 0) return null;
  const changePct = toMarketNumber(params.changePct);
  const observedAtRaw = String(params.observedAt || "").trim();

  return {
    last_price: price,
    change_pct: changePct,
    observed_at: observedAtRaw || params.payloadGeneratedAt || null,
    source: params.source,
  };
}

function extractHeaderQuoteFromKaiHome(
  payload: KaiHomeInsightsV2 | null | undefined,
  ticker: string
): HeaderMarketQuote | null {
  if (!payload || typeof payload !== "object") return null;
  const normalizedTicker = String(ticker || "")
    .trim()
    .toUpperCase();
  if (!normalizedTicker) return null;

  const generatedAt = typeof payload.generated_at === "string" ? payload.generated_at : null;
  let best: HeaderMarketQuote | null = null;

  const watchlist = Array.isArray(payload.watchlist) ? payload.watchlist : [];
  for (const row of watchlist) {
    const candidate = collectHeaderQuoteCandidate({
      ticker: normalizedTicker,
      source: "market_home.watchlist",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      payloadGeneratedAt: generatedAt,
    });
    best = pickPreferredHeaderQuote(best, candidate);
  }

  const spotlights = Array.isArray(payload.spotlights) ? payload.spotlights : [];
  for (const row of spotlights) {
    const candidate = collectHeaderQuoteCandidate({
      ticker: normalizedTicker,
      source: "market_home.spotlights",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      payloadGeneratedAt: generatedAt,
    });
    best = pickPreferredHeaderQuote(best, candidate);
  }

  const movers = [
    ...(Array.isArray(payload.movers?.active) ? payload.movers.active : []),
    ...(Array.isArray(payload.movers?.gainers) ? payload.movers.gainers : []),
    ...(Array.isArray(payload.movers?.losers) ? payload.movers.losers : []),
  ];
  for (const row of movers) {
    const candidate = collectHeaderQuoteCandidate({
      ticker: normalizedTicker,
      source: "market_home.movers",
      symbol: row?.symbol,
      price: row?.price,
      changePct: row?.change_pct,
      observedAt: row?.as_of,
      payloadGeneratedAt: generatedAt,
    });
    best = pickPreferredHeaderQuote(best, candidate);
  }

  return best;
}

function getCachedHeaderQuote(userId: string, ticker: string): HeaderMarketQuote | null {
  const sharedCached = getLatestMarketSnapshotFromCache(userId, ticker);
  let best: HeaderMarketQuote | null =
    sharedCached && sharedCached.last_price !== null && sharedCached.last_price > 0
      ? {
          last_price: sharedCached.last_price,
          change_pct: sharedCached.change_pct,
          observed_at: sharedCached.observed_at,
          source: sharedCached.source,
        }
      : null;
  const cache = CacheService.getInstance();
  const prefix = `kai_market_home_${userId}_`;
  for (const key of cache.getStats().keys) {
    if (!key.startsWith(prefix)) continue;
    const payload = cache.get<KaiHomeInsightsV2>(key);
    if (!payload) continue;
    const candidate = extractHeaderQuoteFromKaiHome(payload, ticker);
    best = pickPreferredHeaderQuote(best, candidate);
  }
  return best;
}

export function DebateStreamView({
  ticker,
  userId,
  riskProfile: riskProfileProp,
  vaultOwnerToken,
  vaultKey,
  runId,
  portfolioContextOverride,
  portfolioSource,
  pickSource,
  onClose,
  onDecisionReady,
  onDecisionPersisted,
  showHeader = true,
  detailsExpanded,
  onDetailsExpandedChange,
  onStreamStateChange,
}: DebateStreamViewProps) {
  const setBusyOperation = useKaiSession((s) => s.setBusyOperation);
  const normalizedTicker = useMemo(
    () => String(ticker || "").trim().toUpperCase(),
    [ticker]
  );
  // State
  const [loading, setLoading] = useState(true);
  const [localDetailsExpanded, setLocalDetailsExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorType, setErrorType] = useState<ErrorType>("unknown");
  const [kaiThinking, setKaiThinking] = useState<string>("");
  const [retryCountdown, setRetryCountdown] = useState<number | null>(null);

  // Rounds
  const [activeRound, setActiveRound] = useState<1 | 2>(1);
  const activeRoundRef = useRef<1 | 2>(1);
  const [round1States, setRound1States] = useState<Record<string, AgentState>>(
    JSON.parse(JSON.stringify(INITIAL_ROUND_STATE))
  );
  const [round2States, setRound2States] = useState<Record<string, AgentState>>(
    JSON.parse(JSON.stringify(INITIAL_ROUND_STATE))
  );

  // Live Insights State
  const [_insights, setInsights] = useState<Insight[]>([]);
  const insightsRef = useRef<Insight[]>([]); // Ref for stream safety

  // Refs for robust state tracking inside async stream
  const round1StatesRef = useRef<Record<string, AgentState>>(JSON.parse(JSON.stringify(INITIAL_ROUND_STATE)));
  const round2StatesRef = useRef<Record<string, AgentState>>(JSON.parse(JSON.stringify(INITIAL_ROUND_STATE)));

  // UI Control
  const [activeAgent, setActiveAgent] = useState("fundamental");
  const [collapsedRounds, setCollapsedRounds] = useState<Record<number, boolean>>(
    getInitialRoundCollapseState()
  );

  const [decision, setDecision] = useState<DecisionResult | null>(null);
  const [headerMarketQuote, setHeaderMarketQuote] = useState<HeaderMarketQuote | null>(() =>
    userId && normalizedTicker ? getCachedHeaderQuote(userId, normalizedTicker) : null,
  );
  const [headerQuoteLoading, setHeaderQuoteLoading] = useState(
    () => Boolean(showHeader && userId && normalizedTicker) && !(userId && normalizedTicker ? getCachedHeaderQuote(userId, normalizedTicker) : null),
  );
  const cachedSyncHeaderQuote =
    showHeader && userId && normalizedTicker ? getCachedHeaderQuote(userId, normalizedTicker) : null;
  const effectiveHeaderMarketQuote = pickPreferredHeaderQuote(cachedSyncHeaderQuote, headerMarketQuote);
  const headerPrice = effectiveHeaderMarketQuote?.last_price ?? null;
  const headerChangePct = effectiveHeaderMarketQuote?.change_pct ?? null;

  // ---- Overall progress computation ----
  const overallProgress = useMemo(() => {
    if (decision) return 100;
    const r1Done = AGENTS.filter((a) => round1States[a]?.stage === "complete").length;
    const r1Active = AGENTS.filter((a) => round1States[a]?.stage === "active").length;
    const r2Done = AGENTS.filter((a) => round2States[a]?.stage === "complete").length;
    const r2Active = AGENTS.filter((a) => round2States[a]?.stage === "active").length;

    let progress = 12;
    progress += r1Done * 20 + r1Active * 8;
    if (r1Done === AGENTS.length) {
      progress = Math.max(progress, 74);
    }
    if (r2Active > 0 || r2Done > 0) {
      progress = Math.max(progress, 74 + r2Done * 6 + r2Active * 3);
    }
    if (activeRound > 1 && r2Done === AGENTS.length) {
      progress = Math.max(progress, 92);
    } else if (kaiThinking && /synthesiz|final|consensus|fast-track/i.test(kaiThinking)) {
      progress = Math.max(progress, 86);
    }
    return Math.min(progress, 96);
  }, [round1States, round2States, decision, activeRound, kaiThinking]);

  const preliminaryVerdict = useMemo(() => {
    if (decision) return null;
    const r1Done = AGENTS.every((a) => round1States[a]?.stage === "complete");
    if (!r1Done) return null;
    const normalizeVote = (raw?: string): "BUY" | "HOLD" | "REDUCE" | null => {
      const v = String(raw || "").trim().toLowerCase();
      if (["buy", "bullish", "undervalued", "outperform", "strong_buy"].includes(v)) return "BUY";
      if (["sell", "reduce", "bearish", "overvalued", "underperform"].includes(v)) return "REDUCE";
      if (["hold", "neutral", "fair", "fairly_valued"].includes(v)) return "HOLD";
      return null;
    };
    const votes = AGENTS.map((a) => normalizeVote(round1States[a]?.recommendation)).filter(
      (v): v is "BUY" | "HOLD" | "REDUCE" => v !== null,
    );
    if (!votes.length) return null;
    const counts = { BUY: 0, HOLD: 0, REDUCE: 0 };
    for (const v of votes) counts[v] += 1;
    let label: "BUY" | "HOLD" | "REDUCE" = "HOLD";
    if (counts.HOLD > votes.length / 2) label = "HOLD";
    else if (counts.BUY > counts.REDUCE && counts.BUY >= counts.HOLD) label = "BUY";
    else if (counts.REDUCE > counts.BUY && counts.REDUCE >= counts.HOLD) label = "REDUCE";
    const firstSummary = [
      round1States.fundamental?.text,
      round1States.valuation?.text,
      round1States.sentiment?.text,
    ]
      .map((t) => String(t || "").replace(/\s+/g, " ").trim())
      .find((t) => t.length > 20);
    const snippet = firstSummary
      ? firstSummary.split(/(?<=[.!?])\s+/)[0]?.slice(0, 180) || firstSummary.slice(0, 180)
      : "Combining business health, market trend, and fair value checks.";
    return { label, snippet };
  }, [decision, round1States]);

  const progressLabel = useMemo(() => {
    if (decision) return "Analysis complete";
    if (kaiThinking && /synthesiz|final|consensus|fast-track/i.test(kaiThinking)) {
      return "Writing your plain-English recommendation…";
    }
    const r1Done = AGENTS.every((a) => round1States[a]?.stage === "complete");
    if (r1Done && activeRound === 1) {
      return "Specialists finished, preparing your plain-English verdict...";
    }
    const r2Done = AGENTS.every((a) => round2States[a]?.stage === "complete");
    if (r2Done && activeRound >= 2) {
      return "Finalizing your recommendation…";
    }
    const r1ActiveCount = AGENTS.filter((a) => round1States[a]?.stage === "active").length;
    if (activeRound === 1 && r1ActiveCount > 0) {
      return "Round 1 · Checking company health, market trend, and fair value in parallel...";
    }
    return activeRound === 1
      ? "Round 1 · Starting parallel specialist checks..."
      : "Round 2 · Refining specialist findings...";
  }, [round1States, round2States, activeRound, decision, kaiThinking]);

  const [currentRunId, setCurrentRunId] = useState<string | null>(runId ?? null);
  const [managerTask, setManagerTask] = useState<DebateRunTask | null>(null);
  const analysisInProgress = managerTask ? managerTask.status === "running" : loading;
  const [reloadNonce, setReloadNonce] = useState(0);
  const processedSeqRef = useRef(0);
  const decisionNotifiedRef = useRef(false);
  const finalizingNotifiedRef = useRef(false);
  const finalizingToastIdRef = useRef<string | number | null>(null);
  const persistedNotifiedRef = useRef(false);

  const dismissFinalizingToast = useCallback(() => {
    if (finalizingToastIdRef.current !== null) {
      toast.dismiss(finalizingToastIdRef.current);
      finalizingToastIdRef.current = null;
    }
  }, []);

  useEffect(() => () => dismissFinalizingToast(), [dismissFinalizingToast]);
  const tokenPaintFrameRef = useRef<number | null>(null);
  const pendingTokenPaintRef = useRef<{ round1: boolean; round2: boolean }>({
    round1: false,
    round2: false,
  });
  const rawTokenBufferRef = useRef<{
    1: Record<string, string>;
    2: Record<string, string>;
  }>({ 1: {}, 2: {} });
  const dirtyAgentsRef = useRef<{ 1: Set<string>; 2: Set<string> }>({
    1: new Set(),
    2: new Set(),
  });

  const flushTokenPaint = useCallback(() => {
    tokenPaintFrameRef.current = null;
    const pending = pendingTokenPaintRef.current;
    pendingTokenPaintRef.current = { round1: false, round2: false };
    if (pending.round1) {
      for (const ag of dirtyAgentsRef.current[1]) {
        const raw = rawTokenBufferRef.current[1][ag];
        if (typeof raw === "string" && round1StatesRef.current[ag]) {
          round1StatesRef.current[ag] = {
            ...round1StatesRef.current[ag],
            text: toInvestorStreamText(raw),
          };
        }
      }
      dirtyAgentsRef.current[1].clear();
      setRound1States({ ...round1StatesRef.current });
    }
    if (pending.round2) {
      for (const ag of dirtyAgentsRef.current[2]) {
        const raw = rawTokenBufferRef.current[2][ag];
        if (typeof raw === "string" && round2StatesRef.current[ag]) {
          round2StatesRef.current[ag] = {
            ...round2StatesRef.current[ag],
            text: toInvestorStreamText(raw),
          };
        }
      }
      dirtyAgentsRef.current[2].clear();
      setRound2States({ ...round2StatesRef.current });
    }
  }, []);

  const queueTokenPaint = useCallback(
    (round: 1 | 2) => {
      pendingTokenPaintRef.current[round === 1 ? "round1" : "round2"] = true;
      if (tokenPaintFrameRef.current !== null) return;
      tokenPaintFrameRef.current = window.requestAnimationFrame(flushTokenPaint);
    },
    [flushTokenPaint]
  );

  const cancelTokenPaint = useCallback(() => {
    if (tokenPaintFrameRef.current !== null) {
      window.cancelAnimationFrame(tokenPaintFrameRef.current);
      tokenPaintFrameRef.current = null;
    }
    pendingTokenPaintRef.current = { round1: false, round2: false };
  }, []);

  // Helper to update specific agent state in current round
  const updateAgentState = useCallback((round: 1 | 2, agent: string, update: Partial<AgentState>) => {
    // Update Ref (Source of Truth for Stream)
    const ref = round === 1 ? round1StatesRef : round2StatesRef;
    if (ref.current[agent]) {
       ref.current[agent] = { ...ref.current[agent], ...update };
    }

    // Update React State
    const setter = round === 1 ? setRound1States : setRound2States;
    setter((prev) => {
      const currentState = prev[agent];
      if (!currentState) return prev;
      return {
        ...prev,
        [agent]: { ...currentState, ...update },
      };
    });
  }, []);

  // Handle close - explicit cancel only.
  const handleClose = useCallback(async () => {
    if (currentRunId && managerTask?.status === "running") {
      try {
        await DebateRunManagerService.cancelRun({
          runId: currentRunId,
          userId,
          vaultOwnerToken,
        });
      } catch (cancelError) {
        console.warn("[DebateStreamView] Failed to cancel run:", cancelError);
      }
    }
    setBusyOperation("stock_analysis_stream", false);
    onClose();
  }, [currentRunId, managerTask?.status, onClose, setBusyOperation, userId, vaultOwnerToken]);

  useEffect(() => {
    if (retryCountdown === null || retryCountdown <= 0) return;
    const timeoutId = setTimeout(() => {
      setRetryCountdown((prev) => {
        if (prev === null) return null;
        return prev > 1 ? prev - 1 : null;
      });
    }, 1000);
    return () => clearTimeout(timeoutId);
  }, [retryCountdown]);

  useEffect(() => {
    if (!showHeader || !userId || !normalizedTicker) {
      setHeaderMarketQuote(null);
      setHeaderQuoteLoading(false);
      return;
    }
    let cancelled = false;
    const cached = getCachedHeaderQuote(userId, normalizedTicker);
    setHeaderQuoteLoading(!cached);
    if (!cancelled) {
      setHeaderMarketQuote(cached);
    }

    void (async () => {
      try {
        const liveQuote = await fetchLatestMarketSnapshot({
          userId,
          vaultOwnerToken: vaultOwnerToken || "",
          ticker: normalizedTicker,
          daysBack: 7,
        });
        if (!cancelled) {
          setHeaderMarketQuote((prev) => {
            const nextQuote = pickPreferredHeaderQuote(prev, liveQuote);
            return nextQuote;
          });
        }
      } catch {
        // Non-blocking: keep best known cached quote in header.
      } finally {
        if (!cancelled) {
          setHeaderQuoteLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [normalizedTicker, showHeader, userId, vaultOwnerToken]);

  // Reset state for retry
  const resetState = useCallback(() => {
    setLoading(true);
    setError(null);
    setErrorType("unknown");
    setKaiThinking("");
    activeRoundRef.current = 1;
    setActiveRound(1);
    setRound1States(JSON.parse(JSON.stringify(INITIAL_ROUND_STATE)));
    setRound2States(JSON.parse(JSON.stringify(INITIAL_ROUND_STATE)));
    setActiveAgent("fundamental");
    setCollapsedRounds(getInitialRoundCollapseState());
    setDecision(null);
    setInsights([]);
    setRetryCountdown(null);
    cancelTokenPaint();
    decisionNotifiedRef.current = false;
    finalizingNotifiedRef.current = false;
    dismissFinalizingToast();
    persistedNotifiedRef.current = false;
    processedSeqRef.current = 0;
    // Reset refs
    rawTokenBufferRef.current = { 1: {}, 2: {} };
    dirtyAgentsRef.current = { 1: new Set(), 2: new Set() };
    round1StatesRef.current = JSON.parse(JSON.stringify(INITIAL_ROUND_STATE));
    round2StatesRef.current = JSON.parse(JSON.stringify(INITIAL_ROUND_STATE));
  }, [cancelTokenPaint, dismissFinalizingToast]);

  const resolveRoundForEnvelope = useCallback((data: StreamPayload): 1 | 2 => {
    if (data.round === 2 || data.round === "2") return 2;
    if (data.round === 1 || data.round === "1") return 1;
    const phase = typeof data.phase === "string" ? data.phase.toLowerCase() : "";
    if (phase === "debate" || phase === "round2" || phase === "decision") return 2;
    if (phase === "analysis" || phase === "round1") return 1;
    return activeRoundRef.current;
  }, []);

  const applyEnvelope = useCallback(
    (envelope: KaiStreamEnvelope) => {
      const resolvedEventType = envelope.event;
      const data = envelope.payload as StreamPayload;
      if (resolvedEventType !== "agent_token") {
        flushTokenPaint();
      }
      setLoading(false);
      setRetryCountdown(null);

      switch (resolvedEventType) {
        case "start": {
          const message =
            (typeof data.message === "string" && data.message) ||
            (typeof data.text === "string" ? data.text : "");
          const statusMessage = sanitizeStatusMessage(message);
          if (statusMessage) {
            setKaiThinking(statusMessage);
          }
          break;
        }
        case "warning": {
          const message =
            (typeof data.message === "string" && data.message) ||
            (typeof data.code === "string" ? data.code : "Streaming warning");
          const statusMessage = sanitizeStatusMessage(message);
          if (statusMessage && isCapacityLimitMessage(statusMessage)) {
            const retrySeconds =
              typeof data.retry_in_seconds === "number"
                ? Math.max(1, Math.round(data.retry_in_seconds))
                : extractRetrySeconds(statusMessage, 2);
            setRetryCountdown(retrySeconds);
            setKaiThinking(
              `Analysis service is busy. Retrying this step in ${retrySeconds}s…`
            );
            break;
          }
          if (statusMessage) {
            setKaiThinking(statusMessage);
          }
          break;
        }
        case "kai_thinking": {
          setKaiThinking(
            sanitizeStatusMessage(
              (typeof data.message === "string" && data.message) ||
                (typeof data.text === "string" ? data.text : "")
            )
          );
          const r = resolveRoundForEnvelope(data);
          if (r === 2 && activeRoundRef.current !== 2) {
            activeRoundRef.current = 2;
            setActiveRound(2);
            setCollapsedRounds(getRoundCollapseStateForRound(2));
          }
          break;
        }
        case "debate_round":
        case "round_start": {
          const r = resolveRoundForEnvelope(data);
          if (r === 2 && activeRoundRef.current !== 2) {
            activeRoundRef.current = 2;
            setActiveRound(2);
            setCollapsedRounds(getRoundCollapseStateForRound(2));
          }
          break;
        }
        case "agent_start": {
          const r = resolveRoundForEnvelope(data);
          if (r === 2 && activeRoundRef.current !== 2) {
            activeRoundRef.current = 2;
            setActiveRound(2);
          }
          updateAgentState(r, (data.agent || "").toString(), {
            stage: "active",
            statusMessage: sanitizeStatusMessage(data.message),
          });
          break;
        }
        case "agent_token": {
          const ag = (data.agent || data.agent_name || "").toString().toLowerCase();
          const rawChunk = (data.text || data.token || "").toString();
          if (!ag || !rawChunk) break;
          const r = resolveRoundForEnvelope(data);
          if (r === 2 && activeRoundRef.current !== 2) {
            activeRoundRef.current = 2;
            setActiveRound(2);
          }

          const ref = r === 1 ? round1StatesRef : round2StatesRef;
          const runRef = ref.current;
          if (runRef?.[ag]) {
            const prevRaw = rawTokenBufferRef.current[r][ag] ?? runRef[ag].text ?? "";
            rawTokenBufferRef.current[r][ag] = prevRaw + rawChunk;
            dirtyAgentsRef.current[r].add(ag);
            if (runRef[ag].stage === "idle") {
              runRef[ag] = { ...runRef[ag], stage: "active" };
            }
          }

          queueTokenPaint(r);
          break;
        }
        case "agent_complete": {
          const r = resolveRoundForEnvelope(data);
          const completedAgent = (data.agent || "").toString().toLowerCase();
          delete rawTokenBufferRef.current[r][completedAgent];
          dirtyAgentsRef.current[r].delete(completedAgent);
          updateAgentState(r, (data.agent || "").toString(), {
            stage: "complete",
            statusMessage: "Analysis complete",
            // The final summary arrives as one complete XML-compatible
            // statement. Keep its debate sections before applying the
            // investor-language cleanup so new saved runs replay with the
            // same headings as legacy transcripts.
            text: toInvestorStreamText(
              formatDebateAnalysisForDisplay(
                typeof data.summary === "string" ? data.summary : "",
              ),
            ),
            thoughts: [],
            recommendation: optionalString(data.recommendation),
            confidence: optionalNumber(data.confidence),
            sources: optionalStringArray(data.sources),
            keyMetrics: optionalRecord(data.key_metrics),
            quantMetrics: optionalRecord(data.quant_metrics),
            businessMoat: optionalString(data.business_moat),
            financialResilience: optionalString(data.financial_resilience),
            growthEfficiency: optionalString(data.growth_efficiency),
            bullCase: optionalString(data.bull_case),
            bearCase: optionalString(data.bear_case),
            sentimentScore: optionalNumber(data.sentiment_score),
            keyCatalysts: optionalStringArray(data.key_catalysts),
            valuationMetrics: optionalRecord(data.valuation_metrics),
            peerComparison: optionalRecord(data.peer_comparison),
            priceTargets: optionalRecord(data.price_targets),
          });
          if (
            r === 2 &&
            !decisionNotifiedRef.current &&
            AGENTS.every((agent) => round2StatesRef.current[agent]?.stage === "complete")
          ) {
            setKaiThinking("Preparing your final recommendation...");
            if (!finalizingNotifiedRef.current) {
              finalizingNotifiedRef.current = true;
              finalizingToastIdRef.current = toast.message(
                "Final recommendation in progress. Final consensus is being prepared."
              );
            }
          }
          break;
        }
        case "agent_error": {
          const r = resolveRoundForEnvelope(data);
          const errMsg = optionalString(data.error) || "Agent analysis failed";
          updateAgentState(r, (data.agent || "").toString(), {
            stage: "error",
            error: errMsg,
          });
          break;
        }
        case "insight_extracted": {
          const insightType = (data.type || "claim") as Insight["type"];
          const newInsight: Insight = {
            type: insightType,
            agent: (data.agent || "kai").toString(),
            content: (data.content || "").toString(),
            id: data.id ? data.id.toString() : undefined,
            classification: data.classification ? data.classification.toString() : undefined,
            confidence: typeof data.confidence === "number" ? data.confidence : undefined,
            source: data.source ? data.source.toString() : undefined,
            magnitude: data.magnitude ? data.magnitude.toString() : undefined,
            score: typeof data.score === "number" ? data.score : undefined,
            target_claim_id: data.target_claim_id ? data.target_claim_id.toString() : undefined,
            timestamp: new Date().toISOString(),
          };

          setInsights((prev) => [...prev, newInsight]);
          insightsRef.current.push(newInsight);
          break;
        }
        case "decision": {
          finalizingNotifiedRef.current = false;
          dismissFinalizingToast();
          const degradedAgents = Array.isArray(data.degraded_agents)
            ? data.degraded_agents
                .map((item) => String(item || "").trim().toLowerCase())
                .filter((item) => item.length > 0)
            : [];
          const backendShort =
            typeof data.short_recommendation === "string"
              ? data.short_recommendation.trim()
              : "";
          const rawCardShort =
            typeof (data.raw_card as Record<string, unknown> | undefined)?.short_recommendation ===
            "string"
              ? String((data.raw_card as Record<string, unknown>).short_recommendation).trim()
              : "";
          const fallbackShort =
            typeof data.final_statement === "string" && data.final_statement.trim().length > 0
              ? data.final_statement.trim().slice(0, 280)
              : "Final recommendation synthesized from the completed debate.";

          const incomingRawCard: Record<string, unknown> =
            data.raw_card && typeof data.raw_card === "object"
              ? ((data.raw_card as DecisionResult["raw_card"]) ?? {})
              : {};
          const fallbackPickSource =
            typeof data.pick_source === "string" && data.pick_source.trim().length > 0
              ? data.pick_source.trim()
              : undefined;
          const fallbackPickSourceLabel =
            typeof data.pick_source_label === "string" && data.pick_source_label.trim().length > 0
              ? data.pick_source_label.trim()
              : undefined;
          const fallbackPickSourceKind =
            typeof data.pick_source_kind === "string" && data.pick_source_kind.trim().length > 0
              ? data.pick_source_kind.trim()
              : undefined;
          const normalizedDecision: DecisionResult = {
            ticker: String(data.ticker || ticker).toUpperCase(),
            decision: String(data.decision || "hold"),
            confidence: Number(data.confidence || 0),
            consensus_reached: Boolean(data.consensus_reached),
            final_statement: String(data.final_statement || ""),
            short_recommendation: backendShort || rawCardShort || fallbackShort,
            analysis_degraded:
              Boolean(data.analysis_degraded) ||
              Boolean((data.raw_card as Record<string, unknown> | undefined)?.analysis_degraded),
            degraded_agents: degradedAgents,
            stream_id:
              typeof data.stream_id === "string"
                ? data.stream_id
                : typeof (data.raw_card as Record<string, unknown> | undefined)?.stream_diagnostics === "object"
                  ? String(
                      ((data.raw_card as Record<string, unknown>).stream_diagnostics as Record<string, unknown>)
                        .stream_id || ""
                    )
                  : undefined,
            llm_calls_count:
              typeof data.llm_calls_count === "number" ? data.llm_calls_count : undefined,
            provider_calls_count:
              typeof data.provider_calls_count === "number" ? data.provider_calls_count : undefined,
            retry_counts:
              data.retry_counts && typeof data.retry_counts === "object"
                ? (data.retry_counts as Record<string, number>)
                : undefined,
            analysis_mode:
              typeof data.analysis_mode === "string" ? data.analysis_mode : undefined,
            agent_votes:
              data.agent_votes && typeof data.agent_votes === "object"
                ? (data.agent_votes as Record<string, string>)
                : undefined,
            dissenting_opinions: Array.isArray(data.dissenting_opinions)
              ? data.dissenting_opinions.map((value: unknown) => String(value))
              : undefined,
            fundamental_summary:
              typeof data.fundamental_summary === "string"
                ? data.fundamental_summary
                : undefined,
            sentiment_summary:
              typeof data.sentiment_summary === "string" ? data.sentiment_summary : undefined,
            valuation_summary:
              typeof data.valuation_summary === "string" ? data.valuation_summary : undefined,
            raw_card: {
              ...incomingRawCard,
              analysis_degraded: Boolean(data.analysis_degraded || incomingRawCard.analysis_degraded),
              degraded_agents: degradedAgents,
              pick_source: incomingRawCard.pick_source || fallbackPickSource,
              pick_source_label:
                incomingRawCard.pick_source_label || fallbackPickSourceLabel,
              pick_source_kind:
                incomingRawCard.pick_source_kind || fallbackPickSourceKind,
            } as DecisionResult["raw_card"],
          };
          setDecision(normalizedDecision);
          setKaiThinking("Analysis Complete.");
          setCollapsedRounds(getRoundCollapseStateForDecision());
          setBusyOperation("stock_analysis_stream", false);
          if (!decisionNotifiedRef.current) {
            decisionNotifiedRef.current = true;
            trackEvent("analysis_stream_terminal_decision", {
              result: "success",
            });
            const completedRunId =
              (typeof data.run_id === "string" && data.run_id.trim()) ||
              currentRunId ||
              runId ||
              null;
            const historyEntry: AnalysisHistoryEntry = {
              ticker: ticker.toUpperCase(),
              timestamp: new Date().toISOString(),
              decision: normalizedDecision.decision || "hold",
              confidence: normalizedDecision.confidence || 0,
              consensus_reached: normalizedDecision.consensus_reached ?? false,
              agent_votes: normalizedDecision.agent_votes || {},
              final_statement: normalizedDecision.final_statement || "",
              raw_card: normalizedDecision.raw_card || {},
              debate_transcript: {
                round1: round1StatesRef.current,
                round2: round2StatesRef.current,
              },
            };
            onDecisionReady?.(historyEntry, { runId: completedRunId });
          }
          break;
        }
        case "error": {
          finalizingNotifiedRef.current = false;
          dismissFinalizingToast();
          const rawError = data.message || "Analysis failed";
          const errMsg = toInvestorStreamErrorMessage(rawError);
          const errType = isCapacityLimitMessage(String(rawError || ""))
            ? "rate_limit"
            : classifyError(null, String(rawError || ""));
          setBusyOperation("stock_analysis_stream", false);
          setError(errMsg);
          setErrorType(errType);
          break;
        }
        case "aborted": {
          finalizingNotifiedRef.current = false;
          dismissFinalizingToast();
          const rawError = data.message || "Analysis stream stopped";
          const errMsg = toInvestorStreamErrorMessage(rawError);
          setBusyOperation("stock_analysis_stream", false);
          setError(errMsg);
          setErrorType("connection_lost");
          break;
        }
        default:
          break;
      }
    },
    [
      currentRunId,
      dismissFinalizingToast,
      flushTokenPaint,
      onDecisionReady,
      resolveRoundForEnvelope,
      runId,
      setBusyOperation,
      ticker,
      queueTokenPaint,
      updateAgentState,
    ]
  );

  useEffect(() => {
    let cancelled = false;
    let unsubscribeRun: (() => void) | undefined;
    let unsubscribeState: (() => void) | undefined;

    async function bootstrapRun(): Promise<void> {
      setLoading(true);
      setError(null);
      resetState();

      if (vaultOwnerToken) {
        setKaiVaultOwnerToken(vaultOwnerToken);
      }

      const { context, effectiveRiskProfile } = await prepareStockDebate({
        userId,
        vaultKey,
        vaultOwnerToken,
        riskProfile: riskProfileProp,
        portfolioContextOverride,
        portfolioSource,
      });
      if (cancelled) return;

      try {
        let resolvedTask: DebateRunTask | null = null;
        const forceFreshRun = reloadNonce > 0;
        if (runId && !forceFreshRun) {
          const existingTask = DebateRunManagerService.getTask(runId);
          if (existingTask && existingTask.userId === userId) {
            resolvedTask = existingTask;
            if (existingTask.status === "running") {
              await DebateRunManagerService.resumeActiveRun({
                userId,
                vaultOwnerToken,
                vaultKey,
              });
              const refreshedTask = DebateRunManagerService.getTask(runId);
              if (refreshedTask && refreshedTask.userId === userId) {
                resolvedTask = refreshedTask;
              }
            }
          } else {
            const resumed = await DebateRunManagerService.resumeActiveRun({
              userId,
              vaultOwnerToken,
              vaultKey,
            });
            if (resumed && resumed.runId === runId) {
              resolvedTask = resumed;
            } else {
              const fallbackTask = DebateRunManagerService.getTask(runId);
              resolvedTask =
                fallbackTask && fallbackTask.userId === userId ? fallbackTask : null;
            }
          }
        } else {
          const ensureResult = await DebateRunManagerService.ensureRun({
            userId,
            ticker,
            riskProfile: effectiveRiskProfile,
            userContext: context,
            pickSource,
            vaultOwnerToken,
            vaultKey,
          });
          resolvedTask = ensureResult.task;
          if (ensureResult.kind === "blocked") {
            showDebateAlreadyRunningToast(toast, {
              level: "error",
              description: "Opening the active run.",
              action: {
                label: "Open active",
                onClick: () => {
                  requestInternalAppNavigation({
                    href: ROUTES.KAI_ANALYSIS,
                    scroll: false,
                  });
                },
              },
            });
          }
        }

        if (cancelled) return;

        if (!resolvedTask) {
          setError("No active debate run found.");
          setErrorType("unknown");
          setLoading(false);
          return;
        }

        setCurrentRunId(resolvedTask.runId);
        setManagerTask(resolvedTask);

        unsubscribeState = DebateRunManagerService.subscribe((state) => {
          const nextTask = state.tasks.find((item) => item.runId === resolvedTask!.runId) || null;
          setManagerTask(nextTask);
        });

        const unsubscribeHistory = DebateRunManagerService.subscribeHistory((entry, task) => {
          if (task.runId !== resolvedTask!.runId) return;
          if (task.persistenceState !== "saved") return;
          if (persistedNotifiedRef.current) return;
          persistedNotifiedRef.current = true;
          onDecisionPersisted?.(entry, { runId: resolvedTask!.runId });
        });

        unsubscribeRun = DebateRunManagerService.subscribeRunEvents(
          resolvedTask.runId,
          (envelope) => {
            if (envelope.seq <= processedSeqRef.current) return;
            processedSeqRef.current = envelope.seq;
            applyEnvelope(envelope);
          },
          { replay: true }
        );
        const originalUnsubscribeRun = unsubscribeRun;
        unsubscribeRun = () => {
          originalUnsubscribeRun();
          unsubscribeHistory();
        };
      } catch (streamError) {
        if (cancelled) return;
        setError((streamError as Error).message || "Unable to start analysis right now.");
        setErrorType("unknown");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void bootstrapRun();

    return () => {
      cancelled = true;
      cancelTokenPaint();
      if (unsubscribeRun) unsubscribeRun();
      if (unsubscribeState) unsubscribeState();
      setBusyOperation("stock_analysis_stream", false);
    };
  }, [
    applyEnvelope,
    cancelTokenPaint,
    onDecisionPersisted,
    portfolioContextOverride,
    portfolioSource,
    pickSource,
    reloadNonce,
    resetState,
    riskProfileProp,
    runId,
    setBusyOperation,
    ticker,
    userId,
    vaultKey,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    setBusyOperation("stock_analysis_stream", managerTask?.status === "running");
    return () => {
      setBusyOperation("stock_analysis_stream", false);
    };
  }, [managerTask?.status, setBusyOperation]);

  useEffect(() => {
    if (!onStreamStateChange) return;
    if (error || managerTask?.status === "failed" || managerTask?.status === "canceled") {
      onStreamStateChange("error");
      return;
    }
    if (managerTask?.status === "completed") {
      onStreamStateChange("completed");
      return;
    }
    onStreamStateChange("running");
  }, [error, managerTask?.status, onStreamStateChange]);

  // -------------- RENDER ----------------

  // Error state with classified display
  if (error) {
    const display = getErrorDisplay(errorType, retryCountdown ?? undefined);
    return (
      <div className="h-full flex flex-col items-center justify-center p-6 space-y-4">
        <div className="w-full">
          <MorphyCard showRipple={false}>
            <MorphyCardContent className="p-8 flex flex-col items-center space-y-4">
            <div className="p-4 rounded-full bg-muted/30">{display.icon}</div>
            <h3 className="ui-text-section-label text-center">{display.title}</h3>
            <p className="text-sm text-muted-foreground text-center">{error}</p>
            {retryCountdown !== null && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Icon icon={Loader2} size="sm" className="animate-spin" />
                <span>Trying again in {retryCountdown}s...</span>
              </div>
            )}
            <div className="flex gap-2 pt-2">
              <MorphyButton
                variant="none"
                effect="fade"
                size="sm"
                showRipple={false}
                onClick={onClose}
              >
                Close
              </MorphyButton>
              {errorType !== "auth_expired" && (
                <MorphyButton
                  size="sm"
                  onClick={() => {
                    resetState();
                    setCurrentRunId(null);
                    setManagerTask(null);
                    setReloadNonce((prev) => prev + 1);
                  }}
                >
                  <Icon icon={RefreshCw} size="sm" className="mr-2" /> Try again
                </MorphyButton>
              )}
              {errorType === "auth_expired" && (
                <MorphyButton size="sm" onClick={onClose}>
                  <Icon icon={ShieldAlert} size="sm" className="mr-2" /> Re-authenticate
                </MorphyButton>
              )}
            </div>
            </MorphyCardContent>
          </MorphyCard>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col bg-transparent">
      {showHeader ? (
        <div className="relative z-10 mb-4 overflow-hidden rounded-2xl border border-border/50 bg-background/65 px-4 py-3 shadow-sm backdrop-blur-md">
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
            <div />
            <h1 className="justify-self-center ui-text-section-label">
              {normalizedTicker}
            </h1>
            <div className="justify-self-end flex items-center gap-2">
              <span className="text-sm font-medium tabular-nums text-muted-foreground">
                {headerPrice === null && (headerQuoteLoading || analysisInProgress)
                  ? "Loading live price..."
                  : formatNativeCurrency(headerPrice, inferListingCurrency(normalizedTicker))}
              </span>
              {headerChangePct !== null ? (
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-xs font-medium tabular-nums",
                    headerChangePct >= 0
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                  )}
                >
                  {headerChangePct >= 0 ? "+" : ""}
                  {headerChangePct.toFixed(2)}%
                </span>
              ) : !(headerPrice === null && (headerQuoteLoading || analysisInProgress)) ? (
                <span className="text-xs text-muted-foreground">Today N/A</span>
              ) : null}
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between gap-3">
            <div>
              {decision ? (
                <Badge className="text-one-action bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 font-semibold">
                  <Icon icon={CheckCircle2} size={12} className="mr-1" /> {decision.analysis_degraded ? "Limited analysis" : "Complete"}
                </Badge>
              ) : loading && kaiThinking ? (
                <Badge
                  variant="outline"
                  className="max-w-[180px] xs:max-w-[260px] truncate text-one-action bg-primary/10 text-primary border-primary/30 font-medium"
                >
                  <Icon icon={Loader2} size={12} className="mr-1 animate-spin" /> {kaiThinking}
                </Badge>
              ) : retryCountdown !== null ? (
                <Badge variant="outline" className="text-one-caption bg-amber-500/10 text-amber-600 border-amber-500/30">
                  Try again in {retryCountdown}s
                </Badge>
              ) : null}
            </div>
            <MorphyButton
              variant="none"
              effect="fade"
              size="sm"
              showRipple={false}
              onClick={() => {
                void handleClose();
              }}
            >
              <Icon icon={X} size="xs" />
              Cancel
            </MorphyButton>
          </div>
          {!decision && loading ? (
            <div className="mt-3">
              <div className="mb-1.5 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  {[1, 2].map((round) => (
                    <span
                      key={round}
                      className={cn(
                        "inline-flex items-center rounded-full px-2 py-0.5 text-one-action font-medium transition-colors",
                        activeRound > round
                          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : activeRound === round
                          ? "bg-primary/15 text-primary"
                          : "bg-muted text-muted-foreground"
                      )}
                    >
                      {activeRound > round ? (
                        <Icon icon={CheckCircle2} size={10} className="mr-0.5" />
                      ) : null}
                      R{round}
                    </span>
                  ))}
                </div>
                <span className="text-one-caption tabular-nums text-muted-foreground">
                  {Math.round(overallProgress)}%
                </span>
              </div>
              <Progress value={overallProgress} className="h-1.5 rounded-full" />
              <p className="mt-1 text-center text-one-caption text-muted-foreground">{progressLabel}</p>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="min-w-0 space-y-3">
        {preliminaryVerdict && !decision ? (
          <div
            data-testid="preliminary-verdict-card"
            className="rounded-2xl border border-border/70 bg-card/90 p-3.5 shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Early plain-English verdict
              </span>
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-bold tracking-wide",
                  preliminaryVerdict.label === "BUY"
                    ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : preliminaryVerdict.label === "REDUCE"
                      ? "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-300"
                      : "border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300",
                )}
              >
                {preliminaryVerdict.label}
              </span>
            </div>
            <p className="mt-1.5 text-sm leading-relaxed text-foreground">
              {preliminaryVerdict.snippet}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Finalizing full action plan and analyst price targets…
            </p>
          </div>
        ) : null}
        <div role="status" className="space-y-2 px-1 text-xs text-muted-foreground">
          <p>{decision ? decision.analysis_degraded ? "Limited analysis. Some research is unavailable." : "Analysis complete." : analysisInProgress ? progressLabel : "Analysis stopped."}</p>
          {!decision && analysisInProgress ? <Progress value={overallProgress} className="h-1" aria-label="Stock analysis progress" /> : null}
          {AGENTS.some(agent => round1States[agent]?.stage === "error" || round2States[agent]?.stage === "error") ? <p role="alert">Some findings are unavailable. Open the full analysis to review the reported errors.</p> : null}
        </div>
        <Collapsible open={detailsExpanded ?? localDetailsExpanded} onOpenChange={open => { setLocalDetailsExpanded(open); onDetailsExpandedChange?.(open); }}>
          <CollapsibleTrigger asChild><button type="button" data-voice-control-id="analysis_tab_debate" className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-card px-4 text-left text-sm font-medium">
            {decision ? "Full research breakdown" : "Live research breakdown"}<ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          </button></CollapsibleTrigger>
          <CollapsibleContent>
        <div className="mx-auto w-full space-y-4 px-4 py-3">

          {!decision ? (
            <RoundTabsCard
              roundNumber={1}
              title="Initial Research"
              description="Independent review of business, market, and price."
              isCollapsed={collapsedRounds[1] || false}
              onToggleCollapse={() => setCollapsedRounds((prev) => ({ ...prev, 1: !prev[1] }))}
              activeAgent={activeRound === 1 ? activeAgent : undefined}
              agentStates={round1States}
              onTabChange={setActiveAgent}
            />
          ) : null}

          {!decision &&
          (activeRound >= 2 || AGENTS.some((agent) => round2States[agent]?.stage !== "idle")) ? (
            <RoundTabsCard
              roundNumber={2}
              title="Cross-Check & Trade-Offs"
              description="Weighing key risks and counterarguments."
              isCollapsed={collapsedRounds[2] || false}
              onToggleCollapse={() => setCollapsedRounds((prev) => ({ ...prev, 2: !prev[2] }))}
              activeAgent={activeRound === 2 ? activeAgent : undefined}
              agentStates={round2States}
              onTabChange={setActiveAgent}
            />
          ) : null}

          {decision ? (
            <>
              <RoundTabsCard
                roundNumber={1}
                title="Initial Research"
                description="Independent review of business, market, and price."
                isCollapsed={collapsedRounds[1] ?? true}
                onToggleCollapse={() => setCollapsedRounds((prev) => ({ ...prev, 1: !prev[1] }))}
                activeAgent={undefined}
                agentStates={round1States}
                onTabChange={setActiveAgent}
              />
              <RoundTabsCard
                roundNumber={2}
                title="Cross-Check & Trade-Offs"
                description="Weighing key risks and counterarguments."
                isCollapsed={collapsedRounds[2] ?? true}
                onToggleCollapse={() => setCollapsedRounds((prev) => ({ ...prev, 2: !prev[2] }))}
                activeAgent={undefined}
                agentStates={round2States}
                onTabChange={setActiveAgent}
              />
            </>
          ) : null}
        </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </div>
  );
}
