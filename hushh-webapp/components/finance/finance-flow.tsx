// components/kai/finance-flow.tsx

/**
 * Kai Flow - State-driven UI component flow for investment analysis
 *
 * Flow:
 * 1. Check PKM for financial data
 * 2. If no data -> Show portfolio import
 * 3. After import -> Show streaming progress -> Review screen -> Dashboard
 * 4. Dashboard shows KPIs, prime assets, and search bar for analysis
 * 5. Analysis view shows real-time debate streaming
 *
 * No chat interface - pure UI component flow.
 */

"use client";
import { NativeFinanceLayer, useNativeFinancePaneActive } from "./native-finance-workspace";
import { usePathname, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { KaiWorkspaceHeader } from "@/components/finance/finance-workspace-header";
import { normalizePortfolioData, normalizeTickerSymbol, parseMaybeNumber } from "@/lib/finance/import/normalize-statement";
import { MAX_STATEMENT_FILE_SIZE_MESSAGE, readStatementImportResult, statementFileError, statementImportForm } from "@/lib/finance/import/statement-upload";
import { useCache } from "@/lib/cache/cache-context";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { PortfolioImportView } from "./views/portfolio-import-view";
import { PortfolioDashboardEmpty } from "./views/portfolio-dashboard-empty";
import { ImportProgressView, ImportStage } from "./views/import-progress-view";
import type { PortfolioData as ReviewPortfolioData } from "./views/portfolio-review-view";
import type { PortfolioData } from "./types/portfolio";
import {
  DashboardMasterView,
  type PortfolioDashboardSection,
} from "./views/dashboard-master-view";
import { AnalysisView } from "./views/analysis-view";
import { useVault } from "@/lib/vault/vault-context";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { ApiService } from "@/lib/services/api-service";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import type { KaiStreamEnvelope } from "@/lib/streaming/finance-stream-types";
import { applyExtractionProgress, type ImportExtractionProgress } from "@/lib/finance/import/extraction-progress";
import { consumeCanonicalKaiStream } from "@/lib/streaming/finance-stream-client";
import { KaiProfileSyncService } from "@/lib/services/finance-profile-sync-service";
import { AppBackgroundTaskService } from "@/lib/services/app-background-task-service";
import { setOnboardingFlowActiveCookie } from "@/lib/services/onboarding-route-cookie";
import {
  buildKaiAnalysisPreviewRoute,
  buildKaiImportRoute,
  buildOneSetupRoute,
  KAI_MARKET_PATH,
  resolveOneSetupReturnTo,
  ROUTES,
} from "@/lib/navigation/routes";
import {
  PreVaultUserStateService,
  type PreVaultUserState,
} from "@/lib/services/pre-vault-user-state-service";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { useScrollReset } from "@/lib/navigation/use-scroll-reset";
import { KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS } from "@/lib/services/finance-import-stream-config";
import type { LiveHoldingPreview } from "@/lib/finance/import/live-holdings-preview";
import {
  normalizeLiveHoldingPreviewRows,
  replaceLiveHoldingPreviewRows,
} from "@/lib/finance/import/live-holdings-preview";
import { fetchDemoPortfolioTemplateAsset } from "@/lib/services/demo-mode-template-service";
import {
  hasPortfolioHoldings,
  type PlaidPortfolioStatusResponse,
  type PortfolioSource,
} from "@/lib/finance/brokerage/portfolio-sources";
import { loadPlaidLink } from "@/lib/finance/brokerage/plaid-link-loader";
import {
  createVaultLink,
  rememberVaultOAuthReturn,
  sealVaultPlaidConnection,
} from "@/lib/finance/plaid-vault/vault-sync";
import { clearPlaidOAuthResumeSession } from "@/lib/finance/brokerage/plaid-oauth-session";
import {
  KAI_AUXILIARY_STEP_TIMEOUT_MS,
  runKaiStepWithTimeout,
} from "@/lib/finance/brokerage/finance-operation-timeout";
import { useKaiFinancialResource } from "@/lib/finance/finance-financial-resource";
import { useAuth } from "@/hooks/use-auth";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import {
  getSessionItem,
  removeSessionItem,
  setSessionItem,
} from "@/lib/utils/session-storage";
import {
  toInvestorLoading,
  toInvestorStreamText,
} from "@/lib/copy/investor-language";
import { ensureKaiVaultOwnerToken } from "@/lib/services/finance-token-guard";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
  type VoiceSurfacePublisherRole,
} from "@/lib/finance/actions/voice-surface-metadata";
import { projectSavedPortfolio } from "@/components/finance/views/portfolio-save-projection";
import { trackEvent } from "@/lib/observability/client";
import { preferPassphraseUnlockForAutomation } from "@/lib/testing/native-test";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { FinanceSetupDraftService } from "@/lib/services/finance-setup-draft-service";
import { FinanceImportReviewDraftService } from "@/lib/services/finance-import-review-draft-service";
import { firebaseUidForOwner } from "@/lib/auth/session-owner";
import {
  isVaultUnlockGenerationCurrent,
  snapshotVaultUnlockGeneration,
} from "@/lib/vault/session-epoch";

// =============================================================================
// TYPES
// =============================================================================

// The review step (holdings table, entry editor, vault services) is only needed once a
// statement has been read, so it loads on demand instead of with the first import screen.
const loadReviewView = () => import("./views/portfolio-review-view");
const PortfolioReviewView = dynamic(
  () => loadReviewView().then((module) => module.PortfolioReviewView),
  {
    ssr: false,
    loading: () => <ImportProgressView stage="validating" />,
  },
);

// Only transport failures are safe to reattach. Protocol, authorization and
// terminal import errors must still be surfaced to the user.
function isRecoverableImportConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /network connection was lost|connection was interrupted|connection issue|failed to fetch|network error|stream error|stream ended without terminal event/i.test(message);
}

export type FlowState =
  | "checking"
  | "import_required"
  | "importing" // Streaming progress view
  | "reviewing" // Review parsed data before saving
  | "dashboard" // Main view with KPIs and prime assets
  | "analysis"; // Stock analysis results

interface KaiFlowProps {
  userId: string;
  vaultOwnerToken: string;
  mode: "dashboard" | "import";
  onStateChange?: (state: FlowState) => void;
  onHoldingsLoaded?: (holdings: string[]) => void;
  /** Setup adapter receives a verified source result and owns terminal finish. */
  onSetupSourceSettled?: (
    source: "plaid" | "statement" | "later",
    callbackAttemptId?: string,
  ) => Promise<boolean> | boolean;
  /** Records a typed connector recovery only for the matching setup attempt. */
  onSetupConnectorAttemptSettled?: (
    outcome: "cancelled" | "failed",
    callbackAttemptId: string,
  ) => Promise<void> | void;
  /** Static setup retains the route publisher; feature state is additive chrome. */
  voicePublisherRole?: VoiceSurfacePublisherRole;
  dashboardSection?: PortfolioDashboardSection;
  /** Root setup stages a reviewed portfolio for its one vault boundary. */
  deferSensitiveActionsUntilSetupFinalized?: boolean;
  setupSourcePicker?: boolean;
  onSetupPersonaBack?: () => void;
}

interface AnalysisResult {
  symbol: string;
  decision: "BUY" | "HOLD" | "REDUCE";
  confidence: number;
  summary: string;
  fundamentalInsights?: string;
  sentimentInsights?: string;
  valuationInsights?: string;
}

interface AnalysisLaunchOptions {
  portfolioSource?: PortfolioSource;
  portfolioContext?: Record<string, unknown> | null;
}

interface FlowData {
  hasFinancialData: boolean;
  holdingsCount?: number;
  holdings?: string[];
  portfolioData?: PortfolioData;
  analysisResult?: AnalysisResult;
  parsedPortfolio?: ReviewPortfolioData; // Parsed but not yet saved
}

interface QualityReport {
  schema_version?: number;
  raw_count?: number;
  validated_count?: number;
  aggregated_count?: number;
  holdings_count?: number;
  investable_positions_count?: number;
  cash_positions_count?: number;
  allocation_coverage_pct?: number;
  symbol_trust_coverage_pct?: number;
  parser_quality_score?: number;
  diagnostics?: Record<string, unknown>;
  dropped_reasons?: Record<string, number>;
  quality_gate?: Record<string, unknown>;
}

function isActiveFinanceSetupJourney(
  journey: PreVaultUserState | null | undefined,
): journey is PreVaultUserState {
  return Boolean(
    journey &&
    !PreVaultUserStateService.isSetupResolved(journey) &&
    journey.onboardingActiveCapability === "finance",
  );
}

// Streaming state
interface StreamingState {
  stage: ImportStage;
  stageTrail: string[];
  rawStreamLines: string[];
  streamedText: string;
  totalChars: number;
  chunkCount: number;
  progressPct?: number;
  statusMessage?: string;
  thoughts: string[]; // Array of thought summaries from Gemini thinking mode
  thoughtCount: number;
  qualityReport?: QualityReport;
  liveHoldings: LiveHoldingPreview[];
  holdingsExtracted: number;
  holdingsTotal?: number;
  errorMessage?: string;
}

type ImportBackgroundStatus = "running" | "completed" | "failed" | "canceled";

interface PersistedImportBackgroundSnapshot {
  version: 1;
  userId: string;
  taskId: string | null;
  runId: string | null;
  latestCursor: number;
  status: ImportBackgroundStatus;
  startedAt: string;
  updatedAt: string;
  errorMessage: string | null;
  fileName?: string;
  fileSize?: number;
  streaming: StreamingState;
  parsedPortfolio?: ReviewPortfolioData;
}

const KAI_IMPORT_BACKGROUND_KEY = "kai_portfolio_import_background_v1";

function createInitialStreamingState(): StreamingState {
  return {
    stage: "idle",
    stageTrail: [],
    rawStreamLines: [],
    streamedText: "",
    totalChars: 0,
    chunkCount: 0,
    progressPct: undefined,
    statusMessage: "Ready to import",
    thoughts: [],
    thoughtCount: 0,
    qualityReport: undefined,
    liveHoldings: [],
    holdingsExtracted: 0,
    holdingsTotal: undefined,
    errorMessage: undefined,
  };
}

function loadImportBackgroundSnapshot(
  userId: string,
): PersistedImportBackgroundSnapshot | null {
  const raw = getSessionItem(KAI_IMPORT_BACKGROUND_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(
      raw,
    ) as Partial<PersistedImportBackgroundSnapshot>;
    if (parsed.version !== 1) return null;
    if (!parsed.userId || parsed.userId !== userId) return null;
    if (!parsed.streaming || typeof parsed.streaming !== "object") return null;
    return {
      version: 1,
      userId,
      taskId:
        typeof parsed.taskId === "string" && parsed.taskId.trim().length > 0
          ? parsed.taskId.trim()
          : null,
      runId:
        typeof parsed.runId === "string" && parsed.runId.trim().length > 0
          ? parsed.runId.trim()
          : null,
      latestCursor:
        typeof parsed.latestCursor === "number" &&
        Number.isFinite(parsed.latestCursor)
          ? Math.max(0, Math.floor(parsed.latestCursor))
          : 0,
      status:
        parsed.status === "completed" ||
        parsed.status === "failed" ||
        parsed.status === "canceled"
          ? parsed.status
          : "running",
      startedAt:
        typeof parsed.startedAt === "string" &&
        parsed.startedAt.trim().length > 0
          ? parsed.startedAt
          : new Date().toISOString(),
      updatedAt:
        typeof parsed.updatedAt === "string" &&
        parsed.updatedAt.trim().length > 0
          ? parsed.updatedAt
          : new Date().toISOString(),
      errorMessage:
        typeof parsed.errorMessage === "string" &&
        parsed.errorMessage.trim().length > 0
          ? parsed.errorMessage
          : null,
      fileName:
        typeof parsed.fileName === "string" && parsed.fileName.trim().length > 0
          ? parsed.fileName.trim()
          : undefined,
      fileSize:
        typeof parsed.fileSize === "number" && Number.isFinite(parsed.fileSize) && parsed.fileSize > 0
          ? parsed.fileSize
          : undefined,
      streaming: {
        ...createInitialStreamingState(),
        ...(parsed.streaming as StreamingState),
      },
      parsedPortfolio:
        parsed.parsedPortfolio && typeof parsed.parsedPortfolio === "object"
          ? (parsed.parsedPortfolio as ReviewPortfolioData)
          : undefined,
    };
  } catch {
    return null;
  }
}

function saveImportBackgroundSnapshot(
  snapshot: PersistedImportBackgroundSnapshot,
): void {
  // Recovery needs the run/cursor and status, never provisional source facts.
  const persisted = snapshot.status === "completed" ? snapshot : {
    ...snapshot,
    streaming: { ...snapshot.streaming, liveHoldings: [], rawStreamLines: [],
      streamedText: "", thoughts: [], qualityReport: undefined },
    parsedPortfolio: undefined,
  };
  setSessionItem(KAI_IMPORT_BACKGROUND_KEY, JSON.stringify(persisted));
}

function clearImportBackgroundSnapshot(userId: string): void {
  void userId;
  removeSessionItem(KAI_IMPORT_BACKGROUND_KEY);
}

function clearImportArtifacts(userId: string): Promise<void> {
  clearImportBackgroundSnapshot(userId);
  return FinanceImportReviewDraftService.clear(userId);
}

// =============================================================================
// NORMALIZATION HELPERS
// =============================================================================

/**
 * Normalize V2 backend portfolio data to match frontend ReviewPortfolioData interface.
 */
const MAX_RAW_STREAM_LINES = 350;
const STREAM_STALL_WARNING_MS = 45_000;
const STREAM_STALL_ABORT_MS = 150_000;
const STREAM_STALL_CHECK_INTERVAL_MS = 5_000;

function normalizeRawStreamLine(input: string): string {
  const stripped = String(input || "")
    .replace(/```(?:json)?/gi, " ")
    .replace(/```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  if (/^[\]\[\{\},:]+$/.test(stripped)) return "";
  const tagged = stripped.match(/^\[([^\]]+)\]\s*(.*)$/);
  const payloadText = tagged ? (tagged[2] || "").trim() : stripped;
  const looksStructuredPayload =
    (!tagged && /^\s*[\[{]/.test(stripped)) ||
    /"[^"]+"\s*:/.test(payloadText) ||
    /(?:portfolio_data_v2|raw_extract_v2|analytics_v2|quality_report_v2|holdings_preview|progress_pct|chunk_count|total_chars|run_id|cursor|seq)\b/i.test(
      payloadText,
    );
  if (tagged) {
    const tag = (tagged[1] || "").trim().toUpperCase();
    const cleaned = (tagged[2] || "").trim();
    const message = looksStructuredPayload ? "" : toInvestorStreamText(cleaned);
    return message ? `[${tag}] ${message}` : "";
  }
  if (looksStructuredPayload) {
    return "";
  }
  return toInvestorStreamText(stripped);
}

function rawStreamLineKey(line: string): string {
  const normalized = normalizeRawStreamLine(line);
  const match = normalized.match(/^\[([^\]]+)\]\s*(.*)$/);
  if (!match) return normalized.toLowerCase();
  const tag = (match[1] || "").trim().toUpperCase();
  const message = (match[2] || "").trim().toLowerCase();
  return `[${tag}] ${message}`;
}

function appendRawStreamLines(
  current: string[],
  incoming: string[] | undefined,
): string[] {
  if (!incoming || incoming.length === 0) return current;
  let next = current;
  for (const raw of incoming) {
    const line = normalizeRawStreamLine(raw);
    if (!line) continue;
    const lineKey = rawStreamLineKey(line);
    if (next.length > 0) {
      const prevLine = next[next.length - 1];
      if (prevLine && rawStreamLineKey(prevLine) === lineKey) {
        continue;
      }
    }
    next = [...next, line];
    if (next.length > MAX_RAW_STREAM_LINES) {
      next = next.slice(next.length - MAX_RAW_STREAM_LINES);
    }
  }
  return next;
}

function sanitizeInvestorCopy(value: unknown, fallback = ""): string {
  const next = toInvestorStreamText(value);
  if (next) return next;
  return fallback;
}

function dedupeLiveHoldingPreviewRows(
  rows: LiveHoldingPreview[],
): LiveHoldingPreview[] {
  return normalizeLiveHoldingPreviewRows(rows);
}

function mergeLiveHoldingPreviewRows(
  current: LiveHoldingPreview[],
  incoming: LiveHoldingPreview[],
): LiveHoldingPreview[] {
  // Backend preview events are cumulative snapshots, not deltas.
  return replaceLiveHoldingPreviewRows(current, incoming);
}

function readHoldingsPreview(value: unknown): LiveHoldingPreview[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const preview: LiveHoldingPreview[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const item = row as Record<string, unknown>;
    const symbol = normalizeTickerSymbol(item.symbol, {
      name: typeof item.name === "string" ? item.name : undefined,
      assetType:
        typeof item.asset_type === "string" ? item.asset_type : undefined,
    });
    const name =
      typeof item.name === "string" && item.name.trim().length > 0
        ? item.name.trim()
        : undefined;
    const marketValue = parseMaybeNumber(item.market_value);
    const quantity = parseMaybeNumber(item.quantity);
    const assetType =
      typeof item.asset_type === "string" && item.asset_type.trim().length > 0
        ? item.asset_type.trim()
        : undefined;
    const positionSideRaw =
      typeof item.position_side === "string"
        ? item.position_side.trim().toLowerCase()
        : "";
    const positionSide =
      positionSideRaw === "long" ||
      positionSideRaw === "short" ||
      positionSideRaw === "liability"
        ? (positionSideRaw as "long" | "short" | "liability")
        : undefined;
    if (!symbol) continue;
    if (
      marketValue === undefined &&
      quantity === undefined &&
      !name &&
      !assetType
    )
      continue;
    preview.push({
      symbol,
      name,
      market_value: marketValue,
      quantity,
      asset_type: assetType,
      position_side: positionSide,
      is_short_position: item.is_short_position === true,
      is_liability_position: item.is_liability_position === true,
    });
  }
  return dedupeLiveHoldingPreviewRows(preview);
}

/**
 * Normalize holdings array to ensure unrealized_gain_loss_pct is computed.
 * This helper can be used in multiple places (checkFinancialData, handleSaveComplete).
 */
function normalizeHoldingsWithPct<
  T extends {
    unrealized_gain_loss_pct?: number;
    unrealized_gain_loss?: number;
    cost_basis?: number;
    market_value?: number;
  },
>(holdings: T[] | undefined): T[] | undefined {
  if (!holdings) return holdings;

  return holdings.map((h) => {
    // If percentage is already present and valid, keep it
    if (h.unrealized_gain_loss_pct !== undefined) {
      return h;
    }

    // Derive percentage from unrealized_gain_loss if available
    const unrealized = h.unrealized_gain_loss;
    if (unrealized !== undefined) {
      let basis: number | undefined;
      const costBasis = h.cost_basis;
      const marketValue = h.market_value || 0;

      if (costBasis !== undefined) {
        basis = costBasis;
      } else if (marketValue !== 0) {
        basis = marketValue - unrealized;
      }

      if (basis !== undefined && Math.abs(basis) > 1e-6) {
        return {
          ...h,
          unrealized_gain_loss_pct: (unrealized / basis) * 100,
        };
      }
    }

    return h;
  });
}

function isReviewPortfolioData(value: unknown): value is ReviewPortfolioData {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return Array.isArray(record.holdings);
}

async function fetchDemoModePortfolioTemplate(
  _vaultOwnerToken?: string,
): Promise<ReviewPortfolioData> {
  const payload = await fetchDemoPortfolioTemplateAsset();
  if (!isReviewPortfolioData(payload)) {
    throw new Error("Demo template is invalid.");
  }

  const normalized = normalizePortfolioData(payload as Record<string, unknown>);
  if (!Array.isArray(normalized.holdings) || normalized.holdings.length === 0) {
    throw new Error("Demo template has no holdings.");
  }

  return normalized;
}

// =============================================================================
// MAIN COMPONENT
// =============================================================================

export function KaiFlow({
  userId,
  vaultOwnerToken,
  mode,
  onStateChange,
  onHoldingsLoaded,
  onSetupSourceSettled,
  onSetupConnectorAttemptSettled,
  voicePublisherRole = "route",
  dashboardSection = "overview",
  deferSensitiveActionsUntilSetupFinalized = false,
  setupSourcePicker = false,
  onSetupPersonaBack,
}: KaiFlowProps) {
  const nativePortfolioActive = useNativeFinancePaneActive("portfolio");
  const router = useRouter();
  const { user, userId: activeAuthUserId } = useAuth();
  const {
    vaultKey,
    isVaultUnlocked,
    vaultOwnerToken: contextVaultOwnerToken,
    tokenExpiresAt,
    unlockVault,
  } = useVault();
  const vaultSessionUnlocked = Boolean(vaultKey) && isVaultUnlocked !== false;
  const ownerMatchesActiveAuth = activeAuthUserId
    ? activeAuthUserId === userId
    : !user?.uid || user.uid === firebaseUidForOwner(userId);
  const activeVaultSessionRef = useRef({
    userId,
    vaultKey: vaultSessionUnlocked ? vaultKey : null,
    unlocked: vaultSessionUnlocked,
    ownerMatchesActiveAuth,
  });
  activeVaultSessionRef.current = {
    userId,
    vaultKey: vaultSessionUnlocked ? vaultKey : null,
    unlocked: vaultSessionUnlocked,
    ownerMatchesActiveAuth,
  };
  const reviewDraftRestoreSeqRef = useRef(0);
  const initialVaultOwnerToken =
    vaultOwnerToken.trim().length > 0 ? vaultOwnerToken : null;
  const effectiveVaultOwnerToken =
    contextVaultOwnerToken || initialVaultOwnerToken || undefined;
  const { getPortfolioData, setPortfolioData, invalidateDomain } = useCache();
  const {
    data: financialResource,
    loading: financialResourceLoading,
    error: financialResourceError,
    refresh: refreshFinancialResource,
  } = useKaiFinancialResource({
    userId,
    vaultOwnerToken: effectiveVaultOwnerToken,
    vaultKey,
    enabled: Boolean(userId),
    backgroundRefresh: true,
    skipEmptyFinancialProbe: mode === "import",
  });
  const searchParams = useSearchParams();
  const [initialDashboardSeed] = useState<FlowData | null>(() => {
    if (mode !== "dashboard" || !userId) return null;
    const cachedPortfolio = getPortfolioData(userId) ?? null;
    const seededPortfolio =
      financialResource?.activePortfolio ??
      financialResource?.statementPortfolio ??
      financialResource?.plaidPortfolio ??
      cachedPortfolio;
    if (
      (seededPortfolio && hasPortfolioHoldings(seededPortfolio)) ||
      financialResource?.hasFinancialData
    ) {
      return {
        hasFinancialData: true,
        holdingsCount:
          seededPortfolio?.holdings?.length || financialResource?.holdingsCount || 0,
        portfolioData: seededPortfolio ?? undefined,
        holdings:
          seededPortfolio?.holdings?.map((holding) => holding.symbol) ||
          financialResource?.holdings ||
          [],
      };
    }
    return null;
  });
  const [internalState, setInternalState] = useState<FlowState>(() =>
    initialDashboardSeed ? "dashboard" : "checking",
  );
  const pendingDropStageRef = useRef<string | null>(null);
  const requestedStage = searchParams?.get("stage");
  const urlStage = requestedStage === "import_complete" ? "reviewing" : requestedStage as FlowState | null | undefined;
  const effectiveUrlStage =
    urlStage && pendingDropStageRef.current === urlStage ? null : urlStage;
  const state = effectiveUrlStage || internalState;

  // Provisional facts stay in component memory, outside persisted stream snapshots.
  const [extractionProgress, setExtractionProgress] = useState<ImportExtractionProgress | null>(null);
  const extractionEpochRef = useRef(0);
  const activeUploadAttemptRef = useRef<number | null>(null);
  const resetExtractionProgress = useCallback(() => {
    extractionEpochRef.current += 1;
    setExtractionProgress(null);
    return extractionEpochRef.current;
  }, []);

  const pathname = usePathname();
  const setState = useCallback(
    (newState: FlowState) => {
      setInternalState(newState);
      const params = new URLSearchParams(searchParams?.toString());
      if (
        newState === "import_required" ||
        newState === "reviewing" ||
        newState === "importing"
      ) {
        pendingDropStageRef.current = null;
        const previousStage = params.get("stage");
        if (previousStage === newState) return;
        params.set("stage", newState);
        const href = pathname + "?" + params.toString();
        if (
          (newState === "reviewing" && (previousStage === "importing" || previousStage === "import_complete")) ||
          (newState === "import_required" && (previousStage === "reviewing" || previousStage === "importing" || previousStage === "import_complete"))
        ) {
          router.replace(href, { scroll: true });
        } else {
          router.push(href, { scroll: true });
        }
        return;
      }
      // The URL stage wins over internal state, so a terminal transition must
      // drop it AND suppress the still-settling query value until router.replace
      // updates searchParams; otherwise the sync effect below reverts to "reviewing".
      if (params.has("stage")) {
        const droppedStage = params.get("stage");
        pendingDropStageRef.current =
          droppedStage === "import_complete" ? "reviewing" : droppedStage;
        params.delete("stage");
        const query = params.toString();
        router.replace(query ? pathname + "?" + query : pathname, {
          scroll: false,
        });
      }
    },
    [pathname, router, searchParams],
  );

  // Start fetching the review step while the statement is being read, so it is ready by
  // the time the review opens.
  useEffect(() => {
    if (state === "importing") void loadReviewView();
  }, [state]);

  // Old links can still reopen a saved extraction through the review stage.
  useEffect(() => {
    if (requestedStage === "import_complete" && pendingDropStageRef.current !== "reviewing") {
      setState("reviewing");
    }
  }, [requestedStage, setState]);

  useEffect(() => {
    if (!urlStage || urlStage !== pendingDropStageRef.current) {
      pendingDropStageRef.current = null;
    }
    if (effectiveUrlStage && effectiveUrlStage !== internalState) {
      setInternalState(effectiveUrlStage);
    }
  }, [effectiveUrlStage, internalState, urlStage]);
  const [flowData, setFlowData] = useState<FlowData>(() =>
    initialDashboardSeed ?? {
      hasFinancialData: false,
    },
  );
  const [, setError] = useState<string | null>(null);
  const isDashboardMode = mode === "dashboard";
  const setupReturnTo =
    mode === "import" && deferSensitiveActionsUntilSetupFinalized
      ? resolveOneSetupReturnTo(searchParams?.get("return_to"))
      : null;
  const hasSetupContinuation = Boolean(setupReturnTo);
  const setupRecoveryRoute = buildOneSetupRoute({ returnTo: setupReturnTo });
  const canStageFinanceSource = useCallback(() => {
    if (!deferSensitiveActionsUntilSetupFinalized || mode !== "import") return false;
    const journey = PreVaultUserStateService.getCachedBootstrapState?.(userId);
    return isActiveFinanceSetupJourney(journey) && journey.hasVault === false;
  }, [deferSensitiveActionsUntilSetupFinalized, mode, userId]);
  const stateRef = useRef<FlowState>(state);
  const [vaultDialogOpen, setVaultDialogOpen] = useState(false);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const [resumeImportAfterVault, setResumeImportAfterVault] = useState(false);
  const [pendingPlaidConnection, setPendingPlaidConnection] = useState(false);
  const [plaidConnectionError, setPlaidConnectionError] = useState<string | null>(null);
  const [plaidNotice, setPlaidNotice] = useState<string | null>(null);
  const [plaidStage, setPlaidStage] = useState<"idle" | "preparing" | "open" | "saving">("idle");
  const plaidConnectInFlight = useRef(false);
  const plaidCancelRequestedRef = useRef(false);
  const plaidActiveHandlerRef = useRef<{ destroy?: () => void } | null>(null);
  const reviewDraftRestoreInFlightRef = useRef(false);
  const [reviewDraftRestoring, setReviewDraftRestoring] = useState(false);
  const [pendingPlaidEnvironment, setPendingPlaidEnvironment] = useState<string | null>(null);
  const [resumePlaidAfterVault, setResumePlaidAfterVault] = useState(false);
  const [pendingSchemaPreload, setPendingSchemaPreload] = useState(false);
  const [resumePreloadAfterVault, setResumePreloadAfterVault] = useState(false);
  const [isPreloadingSchema, setIsPreloadingSchema] = useState(false);
  const [isConnectingPlaid, setIsConnectingPlaid] = useState(false);
  const [isPreparingStatement, setIsPreparingStatement] = useState(false);
  const statementPreparationInFlight = useRef(false);
  const [isSkippingSource, setIsSkippingSource] = useState(false);
  const skipSourceInFlight = useRef(false);
  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();
  const [plaidStatus, setPlaidStatus] =
    useState<PlaidPortfolioStatusResponse | null>(null);

  const finishFinanceSetupIfActive = useCallback(
    async (
      source: "plaid" | "statement" | "later" = "later",
      callbackAttemptId?: string,
    ): Promise<boolean> => {
      if (mode !== "import") return false;
      if (onSetupSourceSettled) {
        const settled = Boolean(
          await onSetupSourceSettled(source, callbackAttemptId),
        );
        if (!settled) {
          // A source deferred by the master Finish setup transaction resumes
          // after the root journey is already resolved. In that case the
          // adapter correctly refuses to mutate the old capability attempt;
          // fall through to the normal post-setup destination instead of
          // trapping the user in an already-finished setup route.
          const journey = await PreVaultUserStateService.bootstrapState(userId, {
            force: true,
          }).catch(() => null);
          if (PreVaultUserStateService.isSetupResolved(journey)) {
            return false;
          }
          // Do not fall through to Kai when the setup adapter cannot verify the
          // active journey. Keeping the chooser visible lets the person retry
          // rather than hiding the required terminal Finish step.
          toast.error(
            "Finance setup could not be confirmed. Please try again.",
          );
        }
        return true;
      }
      const journey = await PreVaultUserStateService.bootstrapState(userId, {
        force: true,
      }).catch(() => null);
      if (!isActiveFinanceSetupJourney(journey)) {
        return false;
      }
      setOnboardingFlowActiveCookie(false);
      router.replace(ROUTES.ONE_SETUP_FINANCE_IMPORT);
      return true;
    },
    [mode, onSetupSourceSettled, router, userId],
  );

  // Streaming state for real-time progress
  const [streaming, setStreaming] = useState<StreamingState>(
    createInitialStreamingState,
  );
  const abortControllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    setExtractionProgress(null);
    return () => {
      extractionEpochRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      activeUploadAttemptRef.current = null;
      resumeImportStreamInFlightRef.current = false;
      importStartInFlightRef.current = false;
    };
  }, [userId, vaultKey]);
  const lastImportFileRef = useRef<File | null>(null);
  const [resumedImportFileMeta, setResumedImportFileMeta] = useState<{
    fileName?: string;
    fileSize?: number;
  }>({});
  const saveCompletedNavRef = useRef(false);
  const importResumeAppliedRef = useRef(false);
  const importSnapshotUpdatedAtRef = useRef<string | null>(null);
  const activeImportTaskIdRef = useRef<string | null>(null);
  const activeImportRunIdRef = useRef<string | null>(null);
  const activeImportCursorRef = useRef<number>(0);
  const resumeImportStreamInFlightRef = useRef(false);
  const importStartInFlightRef = useRef(false);
  const userRequestedImportCancelRef = useRef(false);
  const [importResumeGeneration, setImportResumeGeneration] = useState(0);
  const importReconnectAttemptsRef = useRef(0);
  const importReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleImportReconnect = useCallback(() => {
    if (importReconnectTimerRef.current || document.visibilityState === "hidden" || !isNetworkOnline()) return;
    if (importReconnectAttemptsRef.current >= 3) return;
    importReconnectAttemptsRef.current += 1;
    importReconnectTimerRef.current = setTimeout(() => {
      importReconnectTimerRef.current = null;
      setImportResumeGeneration((generation) => generation + 1);
    }, 1000 * importReconnectAttemptsRef.current);
  }, []);

  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === "hidden" || !isNetworkOnline()) return;
      if (loadImportBackgroundSnapshot(userId)?.status !== "running") return;
      importReconnectAttemptsRef.current = 0;
      scheduleImportReconnect();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      if (importReconnectTimerRef.current) clearTimeout(importReconnectTimerRef.current);
      importReconnectTimerRef.current = null;
    };
  }, [scheduleImportReconnect, userId]);
  const setBusyOperation = useKaiSession((s) => s.setBusyOperation);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const portfolioImportSurfaceActive =
    state === "import_required" ||
    state === "importing" ||
    state === "reviewing";

  useEffect(() => {
    setBusyOperation("portfolio_import_surface", portfolioImportSurfaceActive);
    return () => {
      setBusyOperation("portfolio_import_surface", false);
    };
  }, [portfolioImportSurfaceActive, setBusyOperation]);

  const scrollStep = state === "importing" || state === "reviewing" ? "statement-review" : state;
  useScrollReset(`${mode}:${scrollStep}`, { enabled: true, behavior: "auto" });

  const plaidPortfolioData =
    plaidStatus?.aggregate?.portfolio_data &&
    hasPortfolioHoldings(plaidStatus.aggregate.portfolio_data)
      ? plaidStatus.aggregate.portfolio_data
      : null;
  const plaidConfigured = plaidStatus?.configured ?? true;
  const kaiFlowVoiceSurfaceMetadata = useMemo(() => {
    const screenIdByState: Record<FlowState, string> = {
      checking: "kai_portfolio_bootstrap",
      import_required: "kai_portfolio_import",
      importing: "kai_portfolio_import_progress",
      reviewing: "kai_portfolio_review",
      dashboard: "kai_portfolio_dashboard",
      analysis: "kai_portfolio_analysis",
    };
    const parsedHoldingsCount = flowData.parsedPortfolio?.holdings?.length || 0;
    const savedHoldingsCount = flowData.portfolioData?.holdings?.length || 0;
    const plaidHoldingsCount = plaidPortfolioData?.holdings?.length || 0;

    const sections =
      state === "import_required"
        ? [
            {
              id: "portfolio_import",
              title: "Portfolio import",
              purpose:
                "Starts a statement import or a Plaid brokerage connection.",
            },
          ]
        : state === "importing"
          ? [
              {
                id: "import_progress",
                title: "Import progress",
                purpose:
                  "Shows the current step while the statement is being read.",
              },
            ]
          : state === "reviewing"
              ? [
                  {
                    id: "portfolio_review",
                    title: "Review imported portfolio",
                    purpose:
                      "Lets you inspect parsed holdings before saving them into Finance.",
                  },
                ]
              : [
                  {
                    id: "portfolio_dashboard",
                    title: "Portfolio dashboard",
                    purpose:
                      "Shows the saved or connected portfolio workspace.",
                  },
                ];

    // Portfolio controls are intentionally descriptive until each receives a
    // generated action contract and mounted local handler. Publishing their
    // old ad-hoc ids would make a visible control look voice-executable even
    // though the action gateway cannot authorize it.
    const actions: Array<{
      id: string;
      label: string;
      purpose: string;
      voiceAliases: string[];
    }> = [];

    const visibleModules =
      state === "import_required"
        ? ["Portfolio import"]
        : state === "importing"
          ? ["Import progress"]
          : state === "reviewing"
              ? ["Review imported portfolio"]
              : state === "dashboard"
                ? ["Portfolio dashboard"]
                : ["Analysis result"];

    return {
      screenId: screenIdByState[state],
      title: "Portfolio",
      purpose:
        "This route manages portfolio import, review, and the transition into the portfolio workspace.",
      sections,
      actions,
      controls: actions.map((action) => ({
        id: action.id.replaceAll(".", "_"),
        label: action.label,
        purpose: action.purpose,
        actionId: action.id,
        role: "button",
        voiceAliases: action.voiceAliases,
      })),
      concepts: [
        {
          id: "portfolio",
          label: "Portfolio",
          explanation:
            "Portfolio is the workspace for import, review, holdings context, and optimization readiness.",
          aliases: ["portfolio", "holdings", "portfolio import"],
        },
      ],
      activeSection:
        state === "import_required"
          ? "Portfolio import"
          : state === "importing"
            ? "Import progress"
            : state === "reviewing"
                ? "Review imported portfolio"
                : state === "dashboard"
                  ? "Portfolio dashboard"
                  : "Analysis result",
      visibleModules,
      focusedWidget:
        state === "importing"
          ? "Import progress"
          : state === "reviewing"
            ? "Review imported portfolio"
            : "Portfolio import",
      availableActions: actions.map((action) => action.label),
      activeControlId: activeVoiceControlId,
      lastInteractedControlId: lastVoiceControlId,
      busyOperations: [
        ...(financialResourceLoading ? ["portfolio_bootstrap"] : []),
        ...(isConnectingPlaid ? ["plaid_link"] : []),
        ...(isPreloadingSchema ? ["sample_schema_preload"] : []),
        ...(resumeImportAfterVault ? ["vault_resume_import"] : []),
        ...(state === "importing" ? ["portfolio_import"] : []),
      ],
      screenMetadata: {
        flow_state: state,
        has_financial_data: flowData.hasFinancialData,
        saved_holdings_count: savedHoldingsCount,
        parsed_holdings_count: parsedHoldingsCount,
        plaid_holdings_count: plaidHoldingsCount,
        plaid_connected_institution_count:
          plaidStatus?.aggregate?.item_count || 0,
        plaid_configured: plaidConfigured,
        import_stage: streaming.stage,
        import_progress_pct: streaming.progressPct,
        import_status_message: streaming.statusMessage,
        holdings_extracted: streaming.holdingsExtracted,
        holdings_total: streaming.holdingsTotal,
        import_error_message: streaming.errorMessage,
      },
    };
  }, [
    activeVoiceControlId,
    financialResourceLoading,
    flowData.hasFinancialData,
    flowData.parsedPortfolio?.holdings?.length,
    flowData.portfolioData?.holdings?.length,
    isConnectingPlaid,
    isPreloadingSchema,
    lastVoiceControlId,
    plaidConfigured,
    plaidPortfolioData?.holdings?.length,
    plaidStatus?.aggregate?.item_count,
    resumeImportAfterVault,
    state,
    streaming.errorMessage,
    streaming.holdingsExtracted,
    streaming.holdingsTotal,
    streaming.progressPct,
    streaming.stage,
    streaming.statusMessage,
  ]);
  usePublishVoiceSurfaceMetadata(kaiFlowVoiceSurfaceMetadata, {
    role: voicePublisherRole,
  });

  // Warm the review chunk early when the import flow mounts so sample/statement
  // transitions don't stall on a secondary "Ready to review 100%" placeholder screen.
  useEffect(() => {
    if (state === "import_required" || state === "importing" || state === "reviewing") {
      void loadReviewView().catch(() => undefined);
    }
  }, [state]);

  const hasParsedPortfolioRef = useRef(Boolean(flowData.parsedPortfolio));
  hasParsedPortfolioRef.current = Boolean(flowData.parsedPortfolio);

  const importRecoveryActive =
    mode === "import" ||
    requestedStage === "importing" ||
    requestedStage === "reviewing" ||
    requestedStage === "import_complete" ||
    state === "importing" ||
    state === "reviewing";

  useEffect(() => {
    if (!importRecoveryActive) return undefined;
    let disposed = false;
    const snapshot = loadImportBackgroundSnapshot(userId);
    if (!snapshot) {
      importResumeAppliedRef.current = false;
      importSnapshotUpdatedAtRef.current = null;
      activeImportTaskIdRef.current = null;
      activeImportRunIdRef.current = null;
      activeImportCursorRef.current = 0;

      // Restore an encrypted in-progress review (sample or completed statement)
      // after a page reload / vault re-unlock, strictly bound to the active
      // owner and unlocked vault session.
      const wantsReviewRestore =
        requestedStage === "reviewing" ||
        requestedStage === "import_complete" ||
        stateRef.current === "reviewing";
      if (
        wantsReviewRestore &&
        !saveCompletedNavRef.current &&
        !hasParsedPortfolioRef.current &&
        userId &&
        vaultSessionUnlocked &&
        ownerMatchesActiveAuth
      ) {
        const restoreSeq = ++reviewDraftRestoreSeqRef.current;
        const restoreOwnerId = userId;
        const restoreVaultKey = vaultKey;
        const restoreUnlockGeneration = snapshotVaultUnlockGeneration();
        reviewDraftRestoreInFlightRef.current = true;
        setReviewDraftRestoring(true);
        void FinanceImportReviewDraftService.load(restoreOwnerId)
          .then((draft) => {
            const currentSession = activeVaultSessionRef.current;
            if (
              disposed ||
              reviewDraftRestoreSeqRef.current !== restoreSeq ||
              saveCompletedNavRef.current ||
              !draft?.portfolio ||
              !isVaultUnlockGenerationCurrent(restoreUnlockGeneration) ||
              !currentSession.unlocked ||
              !currentSession.ownerMatchesActiveAuth ||
              currentSession.userId !== restoreOwnerId ||
              currentSession.vaultKey !== restoreVaultKey
            ) {
              return;
            }
            if (draft.fileName || draft.fileSize) {
              setResumedImportFileMeta({
                fileName: draft.fileName,
                fileSize: draft.fileSize,
              });
            }
            setFlowData((prev) => ({
              ...prev,
              parsedPortfolio: prev.parsedPortfolio ?? draft.portfolio,
            }));
            setError(null);
            if (stateRef.current !== "reviewing") {
              setState("reviewing");
            }
          })
          .finally(() => {
            if (reviewDraftRestoreSeqRef.current === restoreSeq) {
              reviewDraftRestoreInFlightRef.current = false;
              if (!disposed) setReviewDraftRestoring(false);
            }
          });
      }
      return () => {
        disposed = true;
        reviewDraftRestoreSeqRef.current += 1;
        if (reviewDraftRestoreInFlightRef.current) {
          reviewDraftRestoreInFlightRef.current = false;
          setReviewDraftRestoring(false);
        }
      };
    }

    if (snapshot.fileName || snapshot.fileSize) {
      setResumedImportFileMeta({
        fileName: snapshot.fileName,
        fileSize: snapshot.fileSize,
      });
    }
    importResumeAppliedRef.current =
      snapshot.status === "running" || snapshot.status === "completed";
    importSnapshotUpdatedAtRef.current = snapshot.updatedAt;
    activeImportTaskIdRef.current = snapshot.taskId;
    activeImportRunIdRef.current = snapshot.runId;
    activeImportCursorRef.current = snapshot.latestCursor;
    setStreaming(snapshot.streaming);

    // setState changes identity with every ?stage= navigation, so this
    // restore re-runs whenever the person opens (or reopens) a review --
    // including one that has nothing to do with this stale snapshot, e.g.
    // "Load sample brokerage" after an earlier real import attempt was
    // abandoned mid-stream or failed without being dismissed. Supplying the
    // snapshot's own data is idempotent; forcing the stage away from a
    // review the person is already looking at is not, on every branch here,
    // not just "completed".
    if (snapshot.status === "running") {
      setError(null);
      if (stateRef.current !== "reviewing") {
        setState("importing");
      }
      return undefined;
    }

    if (snapshot.status === "completed" && snapshot.parsedPortfolio) {
      if (requestedStage === "import_required") return undefined;
      setFlowData((prev) => ({
        ...prev,
        parsedPortfolio: stateRef.current === "reviewing" && prev.parsedPortfolio
          ? prev.parsedPortfolio
          : snapshot.parsedPortfolio,
      }));
      setError(null);
      if (stateRef.current !== "reviewing") {
        setState("reviewing");
      }
      return undefined;
    }

    if (snapshot.status === "failed" && snapshot.errorMessage) {
      setError(snapshot.errorMessage);
      if (stateRef.current !== "reviewing" && requestedStage !== "importing") {
        toast.error(snapshot.errorMessage);
        setState("import_required");
      }
    }
    return undefined;
  }, [
    importRecoveryActive,
    ownerMatchesActiveAuth,
    requestedStage,
    setState,
    userId,
    vaultKey,
    vaultSessionUnlocked,
  ]);

  useEffect(() => {
    if (!importRecoveryActive) return;
    const interval = window.setInterval(() => {
      const snapshot = loadImportBackgroundSnapshot(userId);
      if (!snapshot) return;
      if (snapshot.updatedAt === importSnapshotUpdatedAtRef.current) return;

      importSnapshotUpdatedAtRef.current = snapshot.updatedAt;
      activeImportTaskIdRef.current = snapshot.taskId;
      activeImportRunIdRef.current = snapshot.runId;
      activeImportCursorRef.current = snapshot.latestCursor;
      setStreaming(snapshot.streaming);

      if (snapshot.status === "completed" && snapshot.parsedPortfolio) {
        setFlowData((prev) => ({
          ...prev,
          parsedPortfolio: stateRef.current === "reviewing" && prev.parsedPortfolio
            ? prev.parsedPortfolio
            : snapshot.parsedPortfolio,
        }));
        setError(null);
        if (stateRef.current !== "reviewing") {
          setState("reviewing");
        }
        return;
      }

      if (snapshot.status === "failed") {
        const message =
          snapshot.errorMessage || "Import failed. Please try again.";
        setError(message);
        if (stateRef.current !== "reviewing" && stateRef.current !== "importing") {
          toast.error(message);
          setState("import_required");
        }
        return;
      }

      if (snapshot.status === "running" && stateRef.current !== "reviewing") {
        setState("importing");
      }
    }, 700);

    return () => window.clearInterval(interval);
  }, [importRecoveryActive, setState, userId]);

  useEffect(() => {
    if (!importRecoveryActive) return;
    if (!effectiveVaultOwnerToken) return;
    if (resumeImportStreamInFlightRef.current || importStartInFlightRef.current || statementPreparationInFlight.current) return;

    const initialSnapshot = loadImportBackgroundSnapshot(userId);
    if (!initialSnapshot) return;
    if (initialSnapshot.status !== "running") return;

    const extractionEpoch = resetExtractionProgress();
    resumeImportStreamInFlightRef.current = true;
    setBusyOperation("portfolio_import_stream", true);
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const ownsResume = () => extractionEpochRef.current === extractionEpoch && abortControllerRef.current === controller;
    // Comment heartbeats keep the connection open but cannot extend recovery
    // indefinitely when the run has stopped producing canonical events.
    const deadline = window.setTimeout(
      () => controller.abort(),
      KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS,
    );
    let terminalReceived = false;

    const validStages = new Set<ImportStage>([
      "idle",
      "uploading",
      "indexing",
      "scanning",
      "thinking",
      "extracting",
      "normalizing",
      "validating",
      "complete",
      "error",
    ]);
    const readNumber = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const readString = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim().length > 0 ? value : undefined;
    let snapshot = initialSnapshot;
    let streamShadow: StreamingState = snapshot.streaming;
    const persistSnapshot = (
      status: ImportBackgroundStatus,
      options?: {
        errorMessage?: string | null;
        parsedPortfolio?: ReviewPortfolioData;
      },
    ) => {
      saveImportBackgroundSnapshot({
        version: 1,
        userId,
        taskId: activeImportTaskIdRef.current,
        runId: activeImportRunIdRef.current,
        latestCursor: activeImportCursorRef.current,
        status,
        startedAt: snapshot.startedAt,
        updatedAt: new Date().toISOString(),
        errorMessage: options?.errorMessage ?? null,
        fileName: snapshot.fileName,
        fileSize: snapshot.fileSize,
        streaming: streamShadow,
        parsedPortfolio: options?.parsedPortfolio,
      });
    };
    const applyStreaming = (
      mutate: (prev: StreamingState) => StreamingState,
    ) => {
      streamShadow = mutate(streamShadow);
      setStreaming(streamShadow);
      persistSnapshot("running");
      if (activeImportTaskIdRef.current) {
        AppBackgroundTaskService.updateTask(activeImportTaskIdRef.current, {
          description:
            streamShadow.statusMessage || `Import ${streamShadow.stage}`,
          routeHref: ROUTES.KAI_IMPORT,
        });
      }
    };

    void (async () => {
      try {
        if (!snapshot.runId) {
          const activeRunResponse =
            await ApiService.getActivePortfolioImportRun({
              userId,
              vaultOwnerToken: effectiveVaultOwnerToken,
              signal: controller.signal,
            });
          if (!ownsResume()) return;
          controller.signal.throwIfAborted();
          if (activeRunResponse.ok) {
            const activePayload = (await activeRunResponse.json()) as {
              run?: { run_id?: unknown; latest_cursor?: unknown };
            };
            if (!ownsResume()) return;
            controller.signal.throwIfAborted();
            const activeRunId =
              typeof activePayload?.run?.run_id === "string"
                ? activePayload.run.run_id.trim()
                : "";
            const activeCursor =
              typeof activePayload?.run?.latest_cursor === "number" &&
              Number.isFinite(activePayload.run.latest_cursor)
                ? Math.max(0, Math.floor(activePayload.run.latest_cursor))
                : snapshot.latestCursor;
            if (activeRunId) {
              snapshot = {
                ...snapshot,
                runId: activeRunId,
                latestCursor: activeCursor,
              };
              activeImportRunIdRef.current = activeRunId;
              activeImportCursorRef.current = activeCursor;
              persistSnapshot("running");
            } else if (importReconnectAttemptsRef.current < 3) {
              // The upload may still be registering on another instance.
              // Look up the existing job again without continuing the upload.
              scheduleImportReconnect();
              return;
            }
          }
        }

        if (!snapshot.runId) {
          throw new Error("Portfolio import has no active run");
        }

        const response = await ApiService.streamPortfolioImportRun({
          runId: snapshot.runId,
          userId,
          vaultOwnerToken: effectiveVaultOwnerToken,
          cursor: snapshot.latestCursor,
          signal: controller.signal,
        });
        window.clearTimeout(deadline);
        if (!ownsResume()) return;
          controller.signal.throwIfAborted();
        if (!response.ok) {
          if (response.status === 404 || response.status === 410) {
            void clearImportArtifacts(userId);
            importResumeAppliedRef.current = false;
            importSnapshotUpdatedAtRef.current = null;
            activeImportTaskIdRef.current = null;
            activeImportRunIdRef.current = null;
            activeImportCursorRef.current = 0;
            setStreaming(createInitialStreamingState());
            setState("import_required");
            return;
          }
          throw new Error(
            `Failed to resume import stream: HTTP ${response.status}`,
          );
        }

        await consumeCanonicalKaiStream(
          response,
          (envelope: KaiStreamEnvelope) => {
            if (extractionEpochRef.current !== extractionEpoch || controller.signal.aborted) return;
            setExtractionProgress(previous => applyExtractionProgress(previous, envelope, userId));
            if (envelope.terminal) setExtractionProgress(null);
            terminalReceived ||= envelope.terminal;
            const payload = envelope.payload as Record<string, unknown>;
            const runIdFromPayload =
              typeof payload.run_id === "string" &&
              payload.run_id.trim().length > 0
                ? payload.run_id.trim()
                : null;
            if (runIdFromPayload) {
              activeImportRunIdRef.current = runIdFromPayload;
            }
            if (
              typeof envelope.seq === "number" &&
              Number.isFinite(envelope.seq)
            ) {
              activeImportCursorRef.current = Math.max(
                activeImportCursorRef.current,
                Math.floor(envelope.seq),
              );
            }

            switch (envelope.event) {
              case "stage": {
                const stageValue =
                  typeof payload.stage === "string" ? payload.stage : undefined;
                const normalizedStageValue =
                  stageValue === "analyzing"
                    ? "scanning"
                    : stageValue === "parsing"
                      ? "normalizing"
                      : stageValue;
                const stage =
                  normalizedStageValue &&
                  validStages.has(normalizedStageValue as ImportStage)
                    ? (normalizedStageValue as ImportStage)
                    : undefined;
                const statusMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                applyStreaming((prev) => ({
                  ...prev,
                  stage: stage ?? prev.stage,
                  statusMessage: statusMessage || prev.statusMessage,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                }));
                break;
              }
              case "progress": {
                if (payload.extraction_reset === true) {
                  applyStreaming(prev => ({ ...prev, liveHoldings: [], holdingsExtracted: 0, holdingsTotal: undefined }));
                }
                const statusMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                const preview =
                  readHoldingsPreview(payload.holdings_preview) ?? [];
                applyStreaming((prev) => ({
                  ...prev,
                  statusMessage: statusMessage || prev.statusMessage,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  holdingsExtracted:
                    readNumber(payload.holdings_extracted) ??
                    prev.holdingsExtracted,
                  holdingsTotal:
                    readNumber(payload.holdings_total) ?? prev.holdingsTotal,
                  liveHoldings: mergeLiveHoldingPreviewRows(
                    prev.liveHoldings,
                    preview,
                  ),
                }));
                break;
              }
              case "chunk": {
                const text =
                  typeof payload.text === "string" ? payload.text : "";
                const preview =
                  readHoldingsPreview(payload.holdings_preview) ?? [];
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "extracting",
                  rawStreamLines: appendRawStreamLines(
                    prev.rawStreamLines,
                    text ? [text] : undefined,
                  ),
                  totalChars:
                    readNumber(payload.total_chars) ?? prev.totalChars,
                  chunkCount:
                    readNumber(payload.chunk_count) ?? prev.chunkCount,
                  liveHoldings: mergeLiveHoldingPreviewRows(
                    prev.liveHoldings,
                    preview,
                  ),
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                }));
                break;
              }
              case "thinking": {
                const statusMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                const thought = sanitizeInvestorCopy(
                  readString(payload.thought),
                  "",
                );
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "extracting",
                  thoughtCount:
                    readNumber(payload.count) ??
                    prev.thoughtCount + (thought ? 1 : 0),
                  thoughts: thought
                    ? [...prev.thoughts, thought].slice(-40)
                    : prev.thoughts,
                  statusMessage: statusMessage || prev.statusMessage,
                  rawStreamLines: appendRawStreamLines(
                    prev.rawStreamLines,
                    thought ? [`[THINKING] ${thought}`] : undefined,
                  ),
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                }));
                break;
              }
              case "warning": {
                const message = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                if (!message) break;
                applyStreaming((prev) => ({
                  ...prev,
                  statusMessage: message,
                  stageTrail: [
                    ...prev.stageTrail,
                    `[WARNING] ${message}`,
                  ].slice(-120),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[WARNING] ${message}`,
                  ]),
                }));
                break;
              }
              case "complete": {
                const rawPortfolioData = payload.portfolio_data_v2 as
                  Record<string, unknown> | undefined;
                if (
                  !rawPortfolioData ||
                  typeof rawPortfolioData !== "object" ||
                  Array.isArray(rawPortfolioData)
                ) {
                  break;
                }
                const parsedPortfolio = normalizePortfolioData({
                  ...(rawPortfolioData as Record<string, unknown>),
                  raw_extract_v2:
                    payload.raw_extract_v2 &&
                    typeof payload.raw_extract_v2 === "object" &&
                    !Array.isArray(payload.raw_extract_v2)
                      ? (payload.raw_extract_v2 as Record<string, unknown>)
                      : undefined,
                  analytics_v2:
                    payload.analytics_v2 &&
                    typeof payload.analytics_v2 === "object" &&
                    !Array.isArray(payload.analytics_v2)
                      ? (payload.analytics_v2 as Record<string, unknown>)
                      : undefined,
                  quality_report_v2:
                    payload.quality_report_v2 &&
                    typeof payload.quality_report_v2 === "object" &&
                    !Array.isArray(payload.quality_report_v2)
                      ? (payload.quality_report_v2 as Record<string, unknown>)
                      : undefined,
                });
                setFlowData((prev) => ({
                  ...prev,
                  parsedPortfolio,
                }));
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "complete",
                  statusMessage: "Portfolio is ready for review.",
                  progressPct: 100,
                }));
                persistSnapshot("completed", {
                  parsedPortfolio,
                });
                if (activeImportTaskIdRef.current) {
                  AppBackgroundTaskService.completeTask(
                    activeImportTaskIdRef.current,
                    "Import complete. Review and save when ready.",
                  );
                }
                setError(null);
                setState("reviewing");
                break;
              }
              case "aborted":
              case "error": {
                const message =
                  envelope.event === "aborted"
                    ? "Import was interrupted before completion. Please retry."
                    : sanitizeInvestorCopy(
                        readString(payload.message),
                        "Import could not be completed.",
                      );
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "error",
                  errorMessage: message,
                  statusMessage: message,
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[ERROR] ${message}`,
                  ]),
                }));
                persistSnapshot("failed", {
                  errorMessage: message,
                });
                if (activeImportTaskIdRef.current) {
                  AppBackgroundTaskService.failTask(
                    activeImportTaskIdRef.current,
                    message,
                    "Portfolio import failed. Please retry.",
                  );
                }
                setError(message);
                setState("importing");
                break;
              }
              default:
                break;
            }
          },
          {
            signal: controller.signal,
            idleTimeoutMs: KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS,
            pauseIdleTimeoutWhenHidden: true,
            requireTerminal: true,
          },
        );
      } catch (error) {
        if (
          !ownsResume() ||
          userRequestedImportCancelRef.current ||
          abortControllerRef.current !== controller ||
          terminalReceived ||
          stateRef.current === "reviewing"
        ) return;
        if (isRecoverableImportConnectionError(error) && importReconnectAttemptsRef.current < 3) {
          scheduleImportReconnect();
          return;
        }
        setExtractionProgress(null);
        const message = "Couldn’t resume reading your statement. Try importing it again.";
        streamShadow = { ...streamShadow, stage: "error", errorMessage: message, statusMessage: message };
        setStreaming(streamShadow);
        setError(message);
        persistSnapshot("failed", { errorMessage: message });
        if (activeImportTaskIdRef.current) {
          AppBackgroundTaskService.failTask(activeImportTaskIdRef.current, message, message);
        }
      } finally {
        window.clearTimeout(deadline);
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          resumeImportStreamInFlightRef.current = false;
          setBusyOperation("portfolio_import_stream", false);
        }
      }
    })();
  }, [effectiveVaultOwnerToken, importRecoveryActive, importResumeGeneration, resetExtractionProgress, scheduleImportReconnect, setBusyOperation, setState, userId]);

  const runDeferredPostSaveSync = useCallback(() => {
    if (!effectiveVaultOwnerToken || !vaultKey) return;
    void KaiProfileSyncService.getPendingSyncState(userId)
      .then((pendingState) => {
        if (!pendingState.hasPending) return;

        const taskId = AppBackgroundTaskService.startTask({
          userId,
          kind: "portfolio_postsave_sync",
          title: "Profile sync",
          description:
            "Finishing onboarding/profile updates in the background.",
          routeHref: ROUTES.KAI_DASHBOARD,
        });

        return KaiProfileSyncService.syncPendingToVault({
          userId,
          vaultKey,
          vaultOwnerToken: effectiveVaultOwnerToken,
          pendingState,
        })
          .then((result) => {
            if (!result?.synced) {
              if (
                result?.reason === "no_pending_state" ||
                result?.reason === "already_synced" ||
                result?.reason === "portfolio_save_inflight"
              ) {
                AppBackgroundTaskService.dismissTask(taskId);
                return;
              }
              AppBackgroundTaskService.completeTask(
                taskId,
                "No additional profile sync needed.",
              );
              return;
            }
            AppBackgroundTaskService.completeTask(
              taskId,
              "Portfolio sync completed.",
            );
          })
          .catch((syncError) => {
            console.warn(
              "[KaiFlow] Deferred onboarding sync failed after save:",
              syncError,
            );
            AppBackgroundTaskService.failTask(
              taskId,
              syncError instanceof Error ? syncError.message : "Sync failed",
              "Portfolio sync failed. You can continue using dashboard.",
            );
          });
      })
      .catch((pendingError) => {
        console.warn(
          "[KaiFlow] Failed to preflight profile sync state:",
          pendingError,
        );
      });
  }, [effectiveVaultOwnerToken, userId, vaultKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isDashboardMode) return;

    const handlePortfolioSaved = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail;
      if (!detail || detail.userId !== userId) return;

      const cachedPortfolioData = getPortfolioData(userId) ?? undefined;
      const hasCachedPortfolioData = Boolean(
        cachedPortfolioData &&
        Array.isArray(cachedPortfolioData.holdings) &&
        cachedPortfolioData.holdings.length > 0,
      );
      if (!hasCachedPortfolioData || !cachedPortfolioData) return;

      const normalizedCachedHoldings = normalizeHoldingsWithPct(
        cachedPortfolioData.holdings,
      );
      const normalizedCachedPortfolio: PortfolioData = {
        ...cachedPortfolioData,
        holdings: normalizedCachedHoldings,
      };
      setPortfolioData(userId, normalizedCachedPortfolio);
      void clearImportArtifacts(userId);
      setFlowData({
        hasFinancialData: true,
        holdingsCount: normalizedCachedPortfolio.holdings?.length || 0,
        portfolioData: normalizedCachedPortfolio,
        holdings:
          normalizedCachedPortfolio.holdings?.map((h) => h.symbol) || [],
      });
      setState("dashboard");
      runDeferredPostSaveSync();
    };

    const handlePortfolioSaveFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string; error?: string }>)
        .detail;
      if (!detail || detail.userId !== userId) return;
      toast.error("Background portfolio save failed.");
    };

    window.addEventListener("kai:portfolio-saved", handlePortfolioSaved);
    window.addEventListener(
      "kai:portfolio-save-failed",
      handlePortfolioSaveFailed,
    );
    return () => {
      window.removeEventListener("kai:portfolio-saved", handlePortfolioSaved);
      window.removeEventListener(
        "kai:portfolio-save-failed",
        handlePortfolioSaveFailed,
      );
    };
  }, [
    getPortfolioData,
    isDashboardMode,
    runDeferredPostSaveSync,
    setPortfolioData,
    setState,
    userId,
  ]);

  const loadPlaidStatusSnapshot =
    useCallback(async (): Promise<PlaidPortfolioStatusResponse | null> => {
      if (!effectiveVaultOwnerToken) {
        setPlaidStatus(null);
        return null;
      }
      try {
        const resource = await refreshFinancialResource({ force: true });
        const status = resource?.plaidStatus ?? null;
        setPlaidStatus(status);
        return status;
      } catch (plaidError) {
        console.warn("[KaiFlow] Failed to load Plaid status:", plaidError);
        setPlaidStatus(null);
        return null;
      }
    }, [effectiveVaultOwnerToken, refreshFinancialResource]);

  useEffect(() => {
    setPlaidStatus(financialResource?.plaidStatus ?? null);
  }, [financialResource?.plaidStatus]);

  // Check PKM for financial data on mount
  useEffect(() => {
    if (mode === "import" && importResumeAppliedRef.current) {
      return;
    }
    if (mode === "import" && stateRef.current !== "checking") {
      return;
    }
    if (
      vaultDialogOpen ||
      stateRef.current === "importing" ||
      stateRef.current === "reviewing"
    ) {
      return;
    }

    const cachedPortfolioData = getPortfolioData(userId) ?? undefined;
    const normalizedCachedPortfolio =
      cachedPortfolioData && Array.isArray(cachedPortfolioData.holdings)
        ? ({
            ...cachedPortfolioData,
            holdings: normalizeHoldingsWithPct(cachedPortfolioData.holdings),
          } as PortfolioData)
        : null;
    const statementPortfolio =
      financialResource?.statementPortfolio ??
      (normalizedCachedPortfolio &&
      hasPortfolioHoldings(normalizedCachedPortfolio)
        ? normalizedCachedPortfolio
        : null);
    const plaidPortfolio =
      financialResource?.plaidPortfolio ?? plaidPortfolioData ?? null;
    const primaryPortfolio =
      financialResource?.activePortfolio ??
      statementPortfolio ??
      plaidPortfolio;
    const fallbackPortfolio =
      primaryPortfolio ??
      statementPortfolio ??
      plaidPortfolio ??
      normalizedCachedPortfolio;

    const optimisticPortfolio =
      primaryPortfolio && hasPortfolioHoldings(primaryPortfolio)
        ? primaryPortfolio
        : statementPortfolio && hasPortfolioHoldings(statementPortfolio)
          ? statementPortfolio
          : plaidPortfolio && hasPortfolioHoldings(plaidPortfolio)
            ? plaidPortfolio
            : null;

    if (financialResourceLoading) {
      if (optimisticPortfolio) {
        setFlowData({
          hasFinancialData: true,
          holdingsCount: optimisticPortfolio.holdings?.length || 0,
          portfolioData: fallbackPortfolio ?? undefined,
          holdings:
            optimisticPortfolio.holdings?.map((holding) => holding.symbol) ||
            [],
        });
        if (isDashboardMode) {
          setOnboardingFlowActiveCookie(false);
        }
        setState(isDashboardMode ? "dashboard" : "import_required");
        return;
      }
      setState("checking");
      return;
    }

    if (normalizedCachedPortfolio) {
      setPortfolioData(userId, normalizedCachedPortfolio);
    }
    if (statementPortfolio) {
      setPortfolioData(userId, statementPortfolio);
    }

    if (primaryPortfolio && hasPortfolioHoldings(primaryPortfolio)) {
      setFlowData({
        hasFinancialData: true,
        holdingsCount: primaryPortfolio.holdings?.length || 0,
        portfolioData: fallbackPortfolio ?? undefined,
        holdings:
          primaryPortfolio.holdings?.map((holding) => holding.symbol) || [],
      });
      if (isDashboardMode) {
        setOnboardingFlowActiveCookie(false);
      }
      setState(isDashboardMode ? "dashboard" : "import_required");
      return;
    }

    if (financialResource?.hasFinancialData && plaidPortfolio) {
      setFlowData({
        hasFinancialData: true,
        holdingsCount: plaidPortfolio.holdings?.length || 0,
        portfolioData: fallbackPortfolio ?? undefined,
        holdings:
          plaidPortfolio.holdings?.map((holding) => holding.symbol) || [],
      });
      if (isDashboardMode) {
        setOnboardingFlowActiveCookie(false);
      }
      setState(isDashboardMode ? "dashboard" : "import_required");
      return;
    }

    if (financialResourceError) {
      console.warn(
        "[KaiFlow] Shared financial resource failed:",
        financialResourceError,
      );
    }

    invalidateDomain(userId, "financial");
    setFlowData({ hasFinancialData: false });
    if (isDashboardMode) {
      setState("dashboard");
      return;
    }
    setState("import_required");
  }, [
    financialResource,
    financialResourceError,
    financialResourceLoading,
    getPortfolioData,
    invalidateDomain,
    isDashboardMode,
    mode,
    plaidPortfolioData,
    setPortfolioData,
    setState,
    userId,
    vaultDialogOpen,
  ]);

  // Notify parent of state changes
  useEffect(() => {
    if (onStateChange) {
      onStateChange(state);
    }
  }, [state, onStateChange]);

  // Notify parent of holdings loaded
  useEffect(() => {
    if (onHoldingsLoaded && flowData.holdings) {
      onHoldingsLoaded(flowData.holdings);
    }
  }, [flowData.holdings, onHoldingsLoaded]);

  // Handle file upload with SSE streaming
  const handleFileUpload = useCallback(
    async (file: File) => {
      if (statementPreparationInFlight.current || skipSourceInFlight.current) return;
      const fileError = statementFileError(file);
      if (fileError) {
        setError(fileError);
        toast.error(fileError);
        return;
      }

      if (!vaultKey || !effectiveVaultOwnerToken) {
        if (canStageFinanceSource()) {
          PreVaultSensitiveDraftService.stageFinanceIntent(userId, {
            kind: "statement",
            file,
          });
          setError(null);
          toast.info(
            "Your statement will import after you finish setting up your private vault.",
          );
          router.push(setupRecoveryRoute);
          return;
        }
        setPendingImportFile(file);
        setResumeImportAfterVault(false);
        setVaultDialogOpen(true);
        setError(null);
        toast.info("Set up or open your private vault to import a portfolio.");
        return;
      }

      const extractionEpoch = resetExtractionProgress();
      const resolveImportVaultOwnerToken = async (
        currentToken: string | null,
        forceRefresh = false,
      ): Promise<string> => {
        const token = await ensureKaiVaultOwnerToken({
          userId,
          currentToken,
          currentExpiresAt: tokenExpiresAt,
          forceRefresh,
          onIssued: (issuedToken, expiresAt) => {
            if (vaultKey && extractionEpochRef.current === extractionEpoch) {
              unlockVault(vaultKey, issuedToken, expiresAt);
            }
          },
        });
        return token;
      };

      let tokenForImport = effectiveVaultOwnerToken;
      statementPreparationInFlight.current = true;
      setIsPreparingStatement(true);
      try {
        tokenForImport = await resolveImportVaultOwnerToken(tokenForImport, false);
        if (extractionEpochRef.current !== extractionEpoch) return;
      } catch (tokenError) {
        if (extractionEpochRef.current !== extractionEpoch) return;
        console.warn(
          "[KaiFlow] Failed to refresh VAULT_OWNER token before import:",
          tokenError,
        );
        const message = "Your session needs refresh. Please sign in again.";
        setError(message);
        toast.error(message);
        return;
      } finally {
        statementPreparationInFlight.current = false;
        setIsPreparingStatement(false);
      }
      lastImportFileRef.current = file;
      setResumedImportFileMeta({ fileName: file.name, fileSize: file.size });
      saveCompletedNavRef.current = false;
      // Hard reset visual import state to "uploading" immediately so the UI
      // never stalls on a blank "idle" skeleton during active-run pre-checks.
      setError(null);
      const initialUploadingState: StreamingState = {
        ...createInitialStreamingState(),
        stage: "uploading",
        stageTrail: ["[UPLOADING] Preparing statement upload"],
        rawStreamLines: ["[UPLOADING] Preparing statement upload"],
        statusMessage: "Uploading your statement",
      };
      setStreaming(initialUploadingState);
      setState("importing");
      let lastStreamEventAt = Date.now();
      let streamStallWarningShown = false;
      let streamStallAbortTriggered = false;
      let stallMonitorId: number | null = null;
      let resetStallOnForeground: (() => void) | null = null;
      let importTaskId: string | null = null;
      const startedAt = new Date().toISOString();
      let streamShadow: StreamingState = initialUploadingState;
      const persistBackgroundSnapshot = (
        status: ImportBackgroundStatus,
        options?: {
          errorMessage?: string | null;
          parsedPortfolio?: ReviewPortfolioData;
        },
      ) => {
        const snapshot: PersistedImportBackgroundSnapshot = {
          version: 1,
          userId,
          taskId: importTaskId,
          runId: activeImportRunIdRef.current,
          latestCursor: activeImportCursorRef.current,
          status,
          startedAt,
          updatedAt: new Date().toISOString(),
          errorMessage: options?.errorMessage ?? null,
          fileName: file.name,
          fileSize: file.size,
          streaming: streamShadow,
          parsedPortfolio: options?.parsedPortfolio,
        };
        saveImportBackgroundSnapshot(snapshot);
        importSnapshotUpdatedAtRef.current = snapshot.updatedAt;
      };
      const applyStreaming = (
        mutate: (prev: StreamingState) => StreamingState,
      ): void => {
        streamShadow = mutate(streamShadow);
        setStreaming(streamShadow);
        persistBackgroundSnapshot("running");
        if (importTaskId) {
          AppBackgroundTaskService.updateTask(importTaskId, {
            description:
              streamShadow.statusMessage || `Import ${streamShadow.stage}`,
            routeHref: ROUTES.KAI_IMPORT,
          });
        }
      };

      const runningImportExists = AppBackgroundTaskService.hasRunningTask(
        userId,
        "portfolio_import_stream",
      );
      if (runningImportExists) {
        const snapshot = loadImportBackgroundSnapshot(userId);
        if (!snapshot) {
          const staleTasks = AppBackgroundTaskService.getState().tasks.filter(
            (task) =>
              task.userId === userId &&
              task.kind === "portfolio_import_stream" &&
              task.status === "running" &&
              !task.dismissedAt,
          );
          for (const task of staleTasks) {
            AppBackgroundTaskService.dismissTask(task.taskId);
          }
        }
        if (snapshot && snapshot.status === "running") {
          importResumeAppliedRef.current = true;
          importSnapshotUpdatedAtRef.current = snapshot.updatedAt;
          activeImportTaskIdRef.current = snapshot.taskId;
          activeImportRunIdRef.current = snapshot.runId;
          activeImportCursorRef.current = snapshot.latestCursor;
          setStreaming(snapshot.streaming);
          setError(null);
          setState("importing");
          toast.message("Portfolio import is already running.");
          return;
        }
        if (snapshot && snapshot.status === "completed") {
          if (snapshot.taskId) {
            AppBackgroundTaskService.dismissTask(snapshot.taskId);
          }
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
          setStreaming(createInitialStreamingState());
          setFlowData((prev) => ({
            ...prev,
            parsedPortfolio: undefined,
          }));
        }
        if (snapshot && snapshot.status !== "completed") {
          if (snapshot.taskId) {
            AppBackgroundTaskService.dismissTask(snapshot.taskId);
          }
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
        }
      } else {
        const snapshot = loadImportBackgroundSnapshot(userId);
        const snapshotUpdatedTs = snapshot ? Date.parse(snapshot.updatedAt) : Number.NaN;
        const snapshotIsFreshRunning =
          snapshot?.status === "running" &&
          Number.isFinite(snapshotUpdatedTs) &&
          Date.now() - snapshotUpdatedTs < 25_000;
        if (snapshotIsFreshRunning && snapshot) {
          importResumeAppliedRef.current = true;
          importSnapshotUpdatedAtRef.current = snapshot.updatedAt;
          activeImportTaskIdRef.current = snapshot.taskId;
          activeImportRunIdRef.current = snapshot.runId;
          activeImportCursorRef.current = snapshot.latestCursor;
          setStreaming(snapshot.streaming);
          setError(null);
          setState("importing");
          toast.message("Portfolio import is already running.");
          return;
        }
        if (snapshot?.status === "running" && !snapshotIsFreshRunning) {
          if (snapshot.taskId) {
            AppBackgroundTaskService.dismissTask(snapshot.taskId);
          }
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
        }
        if (snapshot?.status === "completed") {
          if (snapshot.taskId) {
            AppBackgroundTaskService.dismissTask(snapshot.taskId);
          }
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
          setStreaming(createInitialStreamingState());
          setFlowData((prev) => ({
            ...prev,
            parsedPortfolio: undefined,
          }));
        }
        if (snapshot?.status === "failed") {
          if (snapshot.taskId) {
            AppBackgroundTaskService.dismissTask(snapshot.taskId);
          }
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
          setStreaming(createInitialStreamingState());
        }
      }
      const staleFinishedImportTasks =
        AppBackgroundTaskService.getState().tasks.filter(
          (task) =>
            task.userId === userId &&
            task.kind === "portfolio_import_stream" &&
            (task.status === "failed" || task.status === "canceled") &&
            !task.dismissedAt,
        );
      for (const task of staleFinishedImportTasks) {
        AppBackgroundTaskService.dismissTask(task.taskId);
      }
      if (
        runningImportExists &&
        AppBackgroundTaskService.hasRunningTask(
          userId,
          "portfolio_import_stream",
        )
      ) {
        toast.message("Another portfolio import is already running.");
        return;
      }

      if (importStartInFlightRef.current) {
        toast.message("Portfolio import is already starting.");
        return;
      }
      activeUploadAttemptRef.current = extractionEpoch;
      importStartInFlightRef.current = true;
      importReconnectAttemptsRef.current = 0;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const isCurrentAttempt = () => extractionEpochRef.current === extractionEpoch && !controller.signal.aborted;
      userRequestedImportCancelRef.current = false;
      let importTerminalTelemetryRecorded = false;
      const trackImportTerminalTelemetry = (result: "success" | "error") => {
        if (importTerminalTelemetryRecorded) return;
        importTerminalTelemetryRecorded = true;
        trackEvent("import_parse_completed", {
          result,
        });
        if (result === "success") {
          trackEvent("import_quality_gate_passed", {
            result: "success",
          });
        } else {
          trackEvent("import_quality_gate_failed", {
            result: "error",
          });
        }
      };

      try {
        // Fresh import intent: proactively cancel any lingering active backend run,
        // bounded to 3.5s so a slow network check never blocks upload start.
        try {
          const precheckController = new AbortController();
          const onParentAbort = () => precheckController.abort();
          controller.signal.addEventListener("abort", onParentAbort, { once: true });
          const precheckTimeoutId = window.setTimeout(() => precheckController.abort(), 3_500);
          try {
            const activeRunResponse =
              await ApiService.getActivePortfolioImportRun({
                userId,
                vaultOwnerToken: tokenForImport,
                signal: precheckController.signal,
              });
            if (!isCurrentAttempt()) return;
            if (activeRunResponse.ok) {
              const activePayload = (await activeRunResponse
                .json()
                .catch(() => null)) as {
                run?: { run_id?: unknown; status?: unknown };
              } | null;
              if (!isCurrentAttempt()) return;
              const activeRunId =
                typeof activePayload?.run?.run_id === "string"
                  ? activePayload.run.run_id.trim()
                  : "";
              const activeRunStatus =
                typeof activePayload?.run?.status === "string"
                  ? activePayload.run.status.trim().toLowerCase()
                  : "";
              if (activeRunId && activeRunStatus === "running") {
                await Promise.race([
                  ApiService.cancelPortfolioImportRun({
                    runId: activeRunId,
                    userId,
                    vaultOwnerToken: tokenForImport,
                  }),
                  new Promise<void>((resolve) => window.setTimeout(resolve, 2_500)),
                ]);
              }
            }
          } finally {
            window.clearTimeout(precheckTimeoutId);
            controller.signal.removeEventListener("abort", onParentAbort);
          }
        } catch (activeRunError) {
          if (!isCurrentAttempt()) return;
          console.warn(
            "[KaiFlow] Active run pre-cancel check failed:",
            activeRunError,
          );
        }

        if (extractionEpochRef.current !== extractionEpoch) return;
        setState("importing");
        setError(null);
        setBusyOperation("portfolio_import_stream", true);
        activeImportRunIdRef.current = null;
        activeImportCursorRef.current = 0;

        importTaskId = AppBackgroundTaskService.startTask({
          userId,
          kind: "portfolio_import_stream",
          title: "Portfolio import",
          description: "Parsing your statement in the background.",
          routeHref: ROUTES.KAI_IMPORT,
        });
        activeImportTaskIdRef.current = importTaskId;
        importResumeAppliedRef.current = true;

        streamShadow = {
          stage: "uploading",
          stageTrail: ["[UPLOADING] Processing uploaded file"],
          rawStreamLines: ["[UPLOADING] Processing uploaded file"],
          streamedText: "",
          totalChars: 0,
          chunkCount: 0,
          progressPct: undefined,
          statusMessage: "Processing uploaded file",
          thoughts: [],
          thoughtCount: 0,
          qualityReport: undefined,
          liveHoldings: [],
          holdingsExtracted: 0,
          holdingsTotal: undefined,
          errorMessage: undefined,
        };
        setStreaming(streamShadow);
        persistBackgroundSnapshot("running");

        // Create abort controller for cancellation
        // Build form data
        const formData = statementImportForm(file, userId);

        const runImportRequest = async (
          importToken: string,
        ): Promise<Response> => {
          if (!isCurrentAttempt()) throw new DOMException("Import canceled", "AbortError");
          // Fresh uploads must keep start + stream on one backend request.
          // UAT Cloud Run can route `/run/start` and `/run/{id}/stream` to
          // different instances, while the import run manager is still in-memory.
          // The direct stream endpoint starts the run and streams from that same instance.
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
          persistBackgroundSnapshot("running");
          return ApiService.importPortfolioStream({
            formData,
            vaultOwnerToken: importToken,
            signal: controller.signal,
          });
        };

        let response: Response;
        try {
          response = await runImportRequest(tokenForImport);
          if (!isCurrentAttempt()) return;
          if (response.status === 401) {
            tokenForImport = await resolveImportVaultOwnerToken(tokenForImport, true);
            response = await runImportRequest(tokenForImport);
          }
        } catch (fetchError) {
          if (fetchError instanceof Error && fetchError.name === "AbortError") {
            throw fetchError;
          }
          if (
            fetchError instanceof Error &&
            /session needs refresh|sign in again/i.test(fetchError.message)
          ) {
            throw fetchError;
          }
          throw new Error(
            "Connection issue. Please check your network and try again.",
          );
        }

        if (!response.ok) {
          const errorText = await response.text().catch(() => "Unknown error");
          if (response.status === 401) {
            throw new Error(
              "Your session needs refresh. Please sign in again.",
            );
          } else if (response.status === 422) {
            let parsed: Record<string, unknown> | null = null;
            try {
              parsed = JSON.parse(errorText) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
            const detail =
              parsed &&
              typeof parsed.detail === "object" &&
              parsed.detail !== null
                ? (parsed.detail as Record<string, unknown>)
                : null;
            const message =
              (detail &&
                typeof detail.message === "string" &&
                detail.message) ||
              "This document does not appear to be a brokerage statement.";
            throw new Error(message);
          } else if (response.status === 413) {
            throw new Error(MAX_STATEMENT_FILE_SIZE_MESSAGE);
          } else if (response.status >= 500) {
            throw new Error(
              "Service is temporarily unavailable. Please try again shortly.",
            );
          }
          throw new Error(`Upload failed: ${response.status} - ${errorText}`);
        }

        let fullStreamedText = "";
        let fullModelTokenText = "";
        let chunkLineBuffer = "";
        let parsedPortfolio: ReviewPortfolioData | null = null;
        let terminalStreamFailureMessage: string | null = null;
        const validStages = new Set<ImportStage>([
          "idle",
          "uploading",
          "indexing",
          "scanning",
          "thinking",
          "extracting",
          "normalizing",
          "validating",
          "complete",
          "error",
        ]);
        const readNumber = (value: unknown): number | undefined =>
          typeof value === "number" && Number.isFinite(value)
            ? value
            : undefined;
        const readString = (value: unknown): string | undefined =>
          typeof value === "string" && value.trim().length > 0
            ? value
            : undefined;
        const formatQualityGateDetails = (
          value: unknown,
        ): string | undefined => {
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            return undefined;
          }
          const gate = value as Record<string, unknown>;
          const severity = String(gate.severity || "").toLowerCase();
          const reasonsRaw = Array.isArray(gate.reasons)
            ? gate.reasons.map((item) =>
                String(item || "")
                  .trim()
                  .toLowerCase(),
              )
            : [];

          if (severity === "warn" || reasonsRaw.length > 0) {
            const hasReconciliationGap = reasonsRaw.includes(
              "value_reconciliation_gap",
            );
            const hasPlaceholder = reasonsRaw.includes(
              "placeholder_symbols_detected",
            );
            const hasHeaderRows = reasonsRaw.includes(
              "account_header_rows_detected",
            );

            if (hasReconciliationGap || hasPlaceholder || hasHeaderRows) {
              return "Some statement fields were partial. Please review holdings before saving.";
            }
            return "Imported with partial coverage. Please review before saving.";
          }

          if (severity === "fail") {
            return "We could not safely confirm this statement. Please retry with a clearer export.";
          }

          return undefined;
        };
        const readHoldingsPreview = (
          value: unknown,
        ): LiveHoldingPreview[] | undefined => {
          if (!Array.isArray(value)) return undefined;
          const preview: LiveHoldingPreview[] = [];
          for (const row of value) {
            if (!row || typeof row !== "object" || Array.isArray(row)) continue;
            const item = row as Record<string, unknown>;
            const symbol = normalizeTickerSymbol(item.symbol, {
              name: typeof item.name === "string" ? item.name : undefined,
              assetType:
                typeof item.asset_type === "string"
                  ? item.asset_type
                  : undefined,
            });
            const name =
              typeof item.name === "string" && item.name.trim().length > 0
                ? item.name.trim()
                : undefined;
            const marketValue = readNumber(item.market_value);
            const quantity = readNumber(item.quantity);
            const assetType =
              typeof item.asset_type === "string" &&
              item.asset_type.trim().length > 0
                ? item.asset_type.trim()
                : undefined;
            const positionSideRaw =
              typeof item.position_side === "string"
                ? item.position_side.trim().toLowerCase()
                : "";
            const positionSide =
              positionSideRaw === "long" ||
              positionSideRaw === "short" ||
              positionSideRaw === "liability"
                ? (positionSideRaw as "long" | "short" | "liability")
                : undefined;
            // Confirmed preview rows must have a stable symbol and at least one meaningful field.
            if (!symbol) continue;
            if (
              marketValue === undefined &&
              quantity === undefined &&
              !name &&
              !assetType
            )
              continue;
            preview.push({
              symbol,
              name,
              market_value: marketValue,
              quantity,
              asset_type: assetType,
              position_side: positionSide,
              is_short_position: item.is_short_position === true,
              is_liability_position: item.is_liability_position === true,
            });
          }
          return dedupeLiveHoldingPreviewRows(preview);
        };
        const normalizeTrailLine = (next: string): string => {
          const line = next.trim().replace(/\s+/g, " ");
          const match = line.match(/^\[([^\]]+)\]\s*(.*)$/);
          if (!match) return line;
          const rawTag = match[1] ?? "";
          const rawMessage = match[2] ?? "";
          const tag = rawTag.trim().toUpperCase();
          const message = rawMessage.trim();
          return message ? `[${tag}] ${message}` : `[${tag}]`;
        };
        const trailLineKey = (line: string): string => {
          const match = line.match(/^\[([^\]]+)\]\s*(.*)$/);
          if (!match) return line.trim().toLowerCase();
          const rawTag = match[1] ?? "";
          const rawMessage = match[2] ?? "";
          return `[${rawTag.trim().toUpperCase()}] ${rawMessage.trim().toLowerCase()}`;
        };
        const appendTrailLine = (trail: string[], next?: string): string[] => {
          if (!next) return trail;
          const line = normalizeTrailLine(next);
          if (!line) return trail;
          const key = trailLineKey(line);
          if (trail.some((existingLine) => trailLineKey(existingLine) === key))
            return trail;
          return [...trail, line];
        };
        const splitChunkTextIntoLines = (
          text: string,
          options?: { flush?: boolean },
        ): string[] => {
          const flush = Boolean(options?.flush);
          if (text) {
            chunkLineBuffer += text;
          }
          if (!chunkLineBuffer) return [];

          const cleaned = chunkLineBuffer
            .replace(/```(?:json)?/gi, " ")
            .replace(/```/g, " ");
          const lines: string[] = [];
          let working = cleaned;

          const safePush = (candidate: string) => {
            const normalized = normalizeRawStreamLine(candidate);
            if (!normalized) return;
            lines.push(normalized);
          };

          const splitLongLine = (line: string): string[] => {
            const result: string[] = [];
            let remaining = line.trim();
            while (remaining.length > 240) {
              const window = remaining.slice(0, 240);
              const breakAt =
                Math.max(
                  window.lastIndexOf(","),
                  window.lastIndexOf("}"),
                  window.lastIndexOf("]"),
                  window.lastIndexOf("{"),
                  window.lastIndexOf(" "),
                ) || 240;
              const idx = breakAt > 80 ? breakAt : 240;
              result.push(remaining.slice(0, idx + 1).trim());
              remaining = remaining.slice(idx + 1).trim();
            }
            if (remaining) result.push(remaining);
            return result;
          };

          // Prefer newline framing for JSON streams; avoid splitting on periods (e.g. "U.S.")
          while (true) {
            const newlineIndex = working.search(/[\n\r]/);
            if (newlineIndex < 0) break;
            const segment = working.slice(0, newlineIndex);
            splitLongLine(segment).forEach(safePush);
            working = working.slice(newlineIndex + 1);
          }

          if (flush) {
            splitLongLine(working).forEach(safePush);
            chunkLineBuffer = "";
            return lines.filter(Boolean);
          }

          // If no newline for a while, emit bounded chunks to keep stream lively.
          while (working.length > 300) {
            const candidate = working.slice(0, 300);
            const lastDelimiter = Math.max(
              candidate.lastIndexOf(","),
              candidate.lastIndexOf("}"),
              candidate.lastIndexOf("]"),
              candidate.lastIndexOf(" "),
            );
            const idx = lastDelimiter > 100 ? lastDelimiter : 300;
            splitLongLine(working.slice(0, idx + 1)).forEach(safePush);
            working = working.slice(idx + 1);
          }

          chunkLineBuffer = working;
          return lines.filter(Boolean);
        };

        resetStallOnForeground = () => {
          if (document.visibilityState === "visible") lastStreamEventAt = Date.now();
        };
        document.addEventListener("visibilitychange", resetStallOnForeground);
        stallMonitorId = window.setInterval(() => {
          if (
            typeof document !== "undefined" &&
            document.visibilityState !== "visible"
          ) {
            // Browsers throttle hidden tabs; avoid false stream-stall aborts while hidden.
            lastStreamEventAt = Date.now();
            return;
          }
          const idleMs = Date.now() - lastStreamEventAt;
          if (!streamStallWarningShown && idleMs >= STREAM_STALL_WARNING_MS) {
            streamStallWarningShown = true;
            const stalledSec = Math.floor(idleMs / 1000);
            setStreaming((prev) => ({
              ...prev,
              stageTrail: appendTrailLine(
                prev.stageTrail,
                `[WATCHDOG] No stream updates for ${stalledSec}s. Still waiting`,
              ),
              rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                `[WATCHDOG] No stream updates for ${stalledSec}s. Still waiting`,
              ]),
              statusMessage: `Still processing (${stalledSec}s since last update)`,
            }));
          }
          if (!streamStallAbortTriggered && idleMs >= STREAM_STALL_ABORT_MS) {
            streamStallAbortTriggered = true;
            const stalledSec = Math.floor(idleMs / 1000);
            setStreaming((prev) => ({
              ...prev,
              stageTrail: appendTrailLine(
                prev.stageTrail,
                `[ERROR] Import stream stalled for ${stalledSec}s. Aborting stream.`,
              ),
              rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                `[ERROR] Import stream stalled for ${stalledSec}s. Aborting stream.`,
              ]),
              statusMessage: "Import stream stalled. Retrying is recommended.",
            }));
            controller.abort();
          }
        }, STREAM_STALL_CHECK_INTERVAL_MS);

        await consumeCanonicalKaiStream(
          response,
          (envelope: KaiStreamEnvelope) => {
            if (extractionEpochRef.current !== extractionEpoch || controller.signal.aborted) return;
            setExtractionProgress(previous => applyExtractionProgress(previous, envelope, userId));
            if (envelope.terminal) setExtractionProgress(null);
            lastStreamEventAt = Date.now();
            if (streamStallWarningShown) {
              streamStallWarningShown = false;
            }
            const payload = envelope.payload as Record<string, unknown>;
            const runIdFromPayload =
              typeof payload.run_id === "string" &&
              payload.run_id.trim().length > 0
                ? payload.run_id.trim()
                : null;
            if (runIdFromPayload) {
              activeImportRunIdRef.current = runIdFromPayload;
            }
            if (
              typeof envelope.seq === "number" &&
              Number.isFinite(envelope.seq)
            ) {
              activeImportCursorRef.current = Math.max(
                activeImportCursorRef.current,
                Math.floor(envelope.seq),
              );
            }

            switch (envelope.event) {
              case "stage": {
                const stageValue =
                  typeof payload.stage === "string" ? payload.stage : undefined;
                const normalizedStageValue =
                  stageValue === "analyzing"
                    ? "scanning"
                    : stageValue === "parsing"
                      ? "normalizing"
                      : stageValue;
                const stage =
                  normalizedStageValue &&
                  validStages.has(normalizedStageValue as ImportStage)
                    ? (normalizedStageValue as ImportStage)
                    : undefined;
                if (!stage) return;
                const rawStageMessage = readString(payload.message) ?? stage;
                const stageMessage = sanitizeInvestorCopy(
                  rawStageMessage,
                  stage,
                );

                applyStreaming((prev) => ({
                  ...prev,
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    `[${stage.toUpperCase()}] ${stageMessage}`,
                  ),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[STAGE/${stage.toUpperCase()}] ${stageMessage}`,
                  ]),
                  stage,
                  totalChars:
                    readNumber(payload.total_chars) ?? prev.totalChars,
                  chunkCount:
                    readNumber(payload.chunk_count) ?? prev.chunkCount,
                  thoughtCount:
                    readNumber(payload.thought_count) ?? prev.thoughtCount,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  statusMessage: stageMessage || prev.statusMessage,
                }));
                break;
              }
              case "thinking": {
                const statusMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                const thought = sanitizeInvestorCopy(
                  readString(payload.thought),
                  "",
                );
                applyStreaming((prev) => {
                  return {
                    ...prev,
                    stage: "extracting",
                    thoughts: thought
                      ? [...prev.thoughts, thought].slice(-40)
                      : prev.thoughts,
                    thoughtCount:
                      readNumber(payload.count) ??
                      prev.thoughtCount + (thought ? 1 : 0),
                    progressPct:
                      readNumber(payload.progress_pct) ?? prev.progressPct,
                    statusMessage: statusMessage || prev.statusMessage,
                    rawStreamLines: appendRawStreamLines(
                      prev.rawStreamLines,
                      thought ? [`[THINKING] ${thought}`] : undefined,
                    ),
                    streamedText: fullModelTokenText || prev.streamedText,
                  };
                });
                break;
              }
              case "chunk": {
                const text =
                  typeof payload.text === "string" ? payload.text : "";
                const chunkStatusMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                const preview =
                  readHoldingsPreview(payload.holdings_preview) ?? [];
                if (text) {
                  fullStreamedText += text;
                  fullModelTokenText += text;
                }
                const chunkLines = splitChunkTextIntoLines(text);
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "extracting",
                  rawStreamLines: appendRawStreamLines(
                    prev.rawStreamLines,
                    chunkLines,
                  ),
                  streamedText: fullModelTokenText || fullStreamedText,
                  totalChars:
                    readNumber(payload.total_chars) ?? fullStreamedText.length,
                  chunkCount:
                    readNumber(payload.chunk_count) ?? prev.chunkCount,
                  liveHoldings: mergeLiveHoldingPreviewRows(
                    prev.liveHoldings,
                    preview,
                  ),
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  statusMessage: chunkStatusMessage || prev.statusMessage,
                }));
                break;
              }
              case "progress": {
                if (payload.extraction_reset === true) {
                  applyStreaming(prev => ({ ...prev, liveHoldings: [], holdingsExtracted: 0, holdingsTotal: undefined }));
                }
                const phase = readString(payload.phase);
                const message = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                const preview =
                  readHoldingsPreview(payload.holdings_preview) ?? [];
                applyStreaming((prev) => ({
                  ...prev,
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    message
                      ? `[${(phase || prev.stage).toUpperCase()}] ${message}`
                      : undefined,
                  ),
                  rawStreamLines: appendRawStreamLines(
                    prev.rawStreamLines,
                    message
                      ? [
                          `[PROGRESS/${(phase || String(prev.stage)).toUpperCase()}] ${message}`,
                        ]
                      : undefined,
                  ),
                  stage:
                    phase === "normalizing" ||
                    phase === "validating" ||
                    phase === "parsing"
                      ? phase === "parsing"
                        ? "normalizing"
                        : (phase as ImportStage)
                      : prev.stage,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  statusMessage: message ?? prev.statusMessage,
                  holdingsExtracted:
                    readNumber(payload.holdings_extracted) ??
                    prev.holdingsExtracted,
                  holdingsTotal:
                    readNumber(payload.holdings_total) ?? prev.holdingsTotal,
                  liveHoldings: mergeLiveHoldingPreviewRows(
                    prev.liveHoldings,
                    preview,
                  ),
                }));
                break;
              }
              case "warning": {
                const message = sanitizeInvestorCopy(
                  readString(payload.message),
                  "",
                );
                if (!message) break;
                applyStreaming((prev) => ({
                  ...prev,
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    `[WARNING] ${message}`,
                  ),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[WARNING] ${message}`,
                  ]),
                  statusMessage: message,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                }));
                break;
              }
              case "complete": {
                parsedPortfolio = readStatementImportResult(payload);

                const qualityReportRaw = payload.quality_report_v2;
                const qualityReport =
                  qualityReportRaw &&
                  typeof qualityReportRaw === "object" &&
                  !Array.isArray(qualityReportRaw)
                    ? ({
                        ...(qualityReportRaw as QualityReport),
                      } as QualityReport)
                    : undefined;
                const trailingChunkLines = splitChunkTextIntoLines("", {
                  flush: true,
                }).map((line) => line);
                const completionMessage = sanitizeInvestorCopy(
                  readString(payload.message),
                  "Import complete!",
                );

                applyStreaming((prev) => ({
                  ...prev,
                  stage: "complete",
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    `[COMPLETE] ${completionMessage}`,
                  ),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    ...trailingChunkLines,
                    `[COMPLETE] ${completionMessage}`,
                  ]),
                  thoughtCount:
                    readNumber(payload.thought_count) ?? prev.thoughtCount,
                  qualityReport,
                  holdingsExtracted:
                    parsedPortfolio?.holdings?.length ?? prev.holdingsExtracted,
                  holdingsTotal:
                    parsedPortfolio?.holdings?.length ?? prev.holdingsTotal,
                  liveHoldings:
                    (parsedPortfolio?.holdings ?? []).map((holding) => ({
                      symbol: holding.symbol,
                      name: holding.name,
                      market_value: holding.market_value,
                      quantity: holding.quantity,
                      position_side:
                        holding.position_side === "long" ||
                        holding.position_side === "short" ||
                        holding.position_side === "liability"
                          ? holding.position_side
                          : undefined,
                      is_short_position: holding.is_short_position === true,
                      is_liability_position:
                        holding.is_liability_position === true,
                    })) || prev.liveHoldings,
                  progressPct: readNumber(payload.progress_pct) ?? 100,
                  statusMessage: completionMessage,
                  streamedText: fullModelTokenText || prev.streamedText,
                }));
                break;
              }
              case "aborted": {
                const baseMessage =
                  "Import was interrupted before completion. Please retry.";
                const details = formatQualityGateDetails(payload.quality_gate);
                const message = details ? `${baseMessage} (${details})` : baseMessage;
                terminalStreamFailureMessage = message;
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "error",
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    `[ERROR] ${message}`,
                  ),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[ERROR] ${message}`,
                  ]),
                  errorMessage: message,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  statusMessage: message,
                }));
                break;
              }
              case "error": {
                const baseMessage = sanitizeInvestorCopy(
                  typeof payload.message === "string"
                    ? payload.message
                    : "Import could not be completed for this statement.",
                  "Import could not be completed for this statement.",
                );
                const details = formatQualityGateDetails(payload.quality_gate);
                const message = details ? `${baseMessage} (${details})` : baseMessage;
                terminalStreamFailureMessage = message;
                applyStreaming((prev) => ({
                  ...prev,
                  stage: "error",
                  stageTrail: appendTrailLine(
                    prev.stageTrail,
                    `[ERROR] ${message}`,
                  ),
                  rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                    `[ERROR] ${message}`,
                  ]),
                  errorMessage: message,
                  progressPct:
                    readNumber(payload.progress_pct) ?? prev.progressPct,
                  statusMessage: message,
                }));
                break;
              }
              default:
                break;
            }
          },
          {
            signal: controller.signal,
            idleTimeoutMs: KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS,
            pauseIdleTimeoutWhenHidden: true,
            requireTerminal: true,
          },
        );

        if (terminalStreamFailureMessage) {
          trackImportTerminalTelemetry("error");
          persistBackgroundSnapshot("failed", {
            errorMessage: terminalStreamFailureMessage,
          });
          if (importTaskId) {
            AppBackgroundTaskService.failTask(
              importTaskId,
              terminalStreamFailureMessage,
              "Portfolio import failed. Please retry.",
            );
          }
          setError(terminalStreamFailureMessage);
          setState("importing");
          return;
        }

        // Check if we got portfolio data
        if (!parsedPortfolio) {
          throw new Error("No portfolio information was detected in this file.");
        }
        const parsedPortfolioData: ReviewPortfolioData = parsedPortfolio;
        // Let the completed meter settle before replacing the loading controls.
        // Cancellation still owns the flow during this short transition.
        const completionSignal = controller.signal;
        await new Promise<void>((resolve, reject) => {
          if (completionSignal.aborted) {
            reject(new DOMException("Import canceled", "AbortError"));
            return;
          }
          const onAbort = () => {
            window.clearTimeout(timer);
            reject(new DOMException("Import canceled", "AbortError"));
          };
          const timer = window.setTimeout(() => {
            completionSignal.removeEventListener("abort", onAbort);
            resolve();
          }, 400);
          completionSignal.addEventListener("abort", onAbort, { once: true });
        });
        if (!isCurrentAttempt()) return;
        trackImportTerminalTelemetry("success");

        // Store parsed portfolio and transition to review state
        setFlowData((prev) => ({
          ...prev,
          parsedPortfolio: parsedPortfolioData,
        }));
        persistBackgroundSnapshot("completed", {
          parsedPortfolio: parsedPortfolioData,
        });
        if (importTaskId) {
          AppBackgroundTaskService.completeTask(
            importTaskId,
            "Import complete. Review and save when ready.",
          );
        }

        setState("reviewing");
        if (parsedPortfolioData.parse_fallback) {
          toast.warning(
            "Portfolio loaded with partial coverage. Please review before saving.",
          );
        }
      } catch (err) {
        if (extractionEpochRef.current !== extractionEpoch) return;
        setExtractionProgress(null);
        if (err instanceof Error && err.name === "AbortError") {
          const userInitiatedCancel = userRequestedImportCancelRef.current;
          userRequestedImportCancelRef.current = false;
          if (streamStallAbortTriggered) {
            const stalledMessage =
              "Import stalled with no backend updates. Please retry this statement.";
            trackImportTerminalTelemetry("error");
            setError(stalledMessage);
            setStreaming((prev) => ({
              ...prev,
              stage: "error",
              stageTrail: prev.stageTrail.includes(`[ERROR] ${stalledMessage}`)
                ? prev.stageTrail
                : [...prev.stageTrail, `[ERROR] ${stalledMessage}`],
              rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                `[ERROR] ${stalledMessage}`,
              ]),
              errorMessage: stalledMessage,
              statusMessage: stalledMessage,
            }));
            setState("importing");
            return;
          }
          if (!userInitiatedCancel) {
            const interruptedMessage =
              "Import was interrupted before completion. Please retry.";
            trackImportTerminalTelemetry("error");
            setError(interruptedMessage);
            setStreaming((prev) => ({
              ...prev,
              stage: "error",
              stageTrail: prev.stageTrail.includes(
                `[ERROR] ${interruptedMessage}`,
              )
                ? prev.stageTrail
                : [...prev.stageTrail, `[ERROR] ${interruptedMessage}`],
              rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
                `[ERROR] ${interruptedMessage}`,
              ]),
              errorMessage: interruptedMessage,
              statusMessage: interruptedMessage,
            }));
            persistBackgroundSnapshot("failed", {
              errorMessage: interruptedMessage,
            });
            if (importTaskId) {
              AppBackgroundTaskService.failTask(
                importTaskId,
                interruptedMessage,
                "Portfolio import was interrupted. Please retry.",
              );
            }
            setState("importing");
            return;
          }

          persistBackgroundSnapshot("canceled");
          void clearImportArtifacts(userId);
          importResumeAppliedRef.current = false;
          importSnapshotUpdatedAtRef.current = null;
          if (importTaskId) {
            AppBackgroundTaskService.dismissTask(importTaskId);
          }
          activeImportTaskIdRef.current = null;
          activeImportRunIdRef.current = null;
          activeImportCursorRef.current = 0;
          setStreaming(createInitialStreamingState());
          setState("import_required");
          return;
        }

        console.error("[KaiFlow] Import error:", err);
        const isTransientNetworkLoss = isRecoverableImportConnectionError(err);
        if (isTransientNetworkLoss) {
          persistBackgroundSnapshot("running");
          scheduleImportReconnect();
          return;
        }
        const safeError = err instanceof Error
          ? sanitizeInvestorCopy(err.message, err.message)
          : "We could not import your portfolio. Please try again.";
        trackImportTerminalTelemetry("error");
        setError(safeError);
        applyStreaming((prev) => ({
          ...prev,
          stage: "error",
          stageTrail: (() => {
            const nextLine = `[ERROR] ${safeError}`;
            return prev.stageTrail.includes(nextLine)
              ? prev.stageTrail
              : [...prev.stageTrail, nextLine];
          })(),
          rawStreamLines: appendRawStreamLines(prev.rawStreamLines, [
            `[ERROR] ${safeError}`,
          ]),
          errorMessage: safeError,
          statusMessage: safeError || "Import failed",
        }));
        persistBackgroundSnapshot("failed", {
          errorMessage: safeError,
        });
        if (importTaskId) {
          AppBackgroundTaskService.failTask(
            importTaskId,
            safeError,
            "Portfolio import failed. Please retry.",
          );
        }
        setState("importing");
      } finally {
        if (stallMonitorId !== null) window.clearInterval(stallMonitorId);
        if (resetStallOnForeground) document.removeEventListener("visibilitychange", resetStallOnForeground);
        if (activeUploadAttemptRef.current === extractionEpoch && abortControllerRef.current === controller) {
          activeUploadAttemptRef.current = null;
          importStartInFlightRef.current = false;
          abortControllerRef.current = null;
          setBusyOperation("portfolio_import_stream", false);
        }
      }
    },
    [
      userId,
      vaultKey,
      effectiveVaultOwnerToken,
      canStageFinanceSource,
      resetExtractionProgress,
      setupRecoveryRoute,
      router,
      tokenExpiresAt,
      unlockVault,
      scheduleImportReconnect,
      setBusyOperation,
      setState,
    ],
  );

  useEffect(() => {
    if (!resumeImportAfterVault || !pendingImportFile) return;
    if (!vaultKey || !effectiveVaultOwnerToken) return;
    const queuedFile = pendingImportFile;
    setResumeImportAfterVault(false);
    setPendingImportFile(null);
    void handleFileUpload(queuedFile);
  }, [
    resumeImportAfterVault,
    pendingImportFile,
    vaultKey,
    effectiveVaultOwnerToken,
    handleFileUpload,
  ]);

  useEffect(() => {
    if (vaultDialogOpen || resumeImportAfterVault || resumePreloadAfterVault)
      return;
    if (!pendingImportFile) return;
    if (vaultKey && effectiveVaultOwnerToken) return;
    setPendingImportFile(null);
  }, [
    vaultDialogOpen,
    resumeImportAfterVault,
    resumePreloadAfterVault,
    pendingImportFile,
    vaultKey,
    effectiveVaultOwnerToken,
  ]);

  useEffect(() => {
    if (vaultDialogOpen || resumeImportAfterVault || resumePreloadAfterVault)
      return;
    if (!pendingSchemaPreload) return;
    if (vaultKey && effectiveVaultOwnerToken) return;
    setPendingSchemaPreload(false);
  }, [
    vaultDialogOpen,
    resumeImportAfterVault,
    resumePreloadAfterVault,
    pendingSchemaPreload,
    vaultKey,
    effectiveVaultOwnerToken,
  ]);

  useEffect(() => {
    if (vaultDialogOpen || resumePlaidAfterVault) return;
    if (!pendingPlaidConnection) return;
    if (vaultKey && effectiveVaultOwnerToken) return;
    setPendingPlaidConnection(false);
    setPendingPlaidEnvironment(null);
  }, [
    vaultDialogOpen,
    resumePlaidAfterVault,
    pendingPlaidConnection,
    vaultKey,
    effectiveVaultOwnerToken,
  ]);

  // Seal active review portfolio in encrypted device storage so refresh/re-unlock
  // restores the review screen instead of dropping back to empty Add portfolio.
  useEffect(() => {
    if (
      state !== "reviewing" ||
      !flowData.parsedPortfolio ||
      !userId ||
      !vaultSessionUnlocked ||
      !ownerMatchesActiveAuth ||
      saveCompletedNavRef.current
    ) {
      return;
    }
    void FinanceImportReviewDraftService.save({
      userId,
      portfolio: flowData.parsedPortfolio,
      fileName: lastImportFileRef.current?.name ?? resumedImportFileMeta.fileName,
      fileSize: lastImportFileRef.current?.size ?? resumedImportFileMeta.fileSize,
    });
  }, [
    flowData.parsedPortfolio,
    ownerMatchesActiveAuth,
    resumedImportFileMeta.fileName,
    resumedImportFileMeta.fileSize,
    state,
    userId,
    vaultSessionUnlocked,
  ]);

  // Drop a finished (or abandoned) extraction: the stored snapshot, its
  // background task, and the parsed result. Without this the snapshot restore
  // reopens the same review on the next render or visit.
  const discardImportResult = useCallback(() => {
    const snapshot = loadImportBackgroundSnapshot(userId);
    if (snapshot?.taskId) {
      AppBackgroundTaskService.dismissTask(snapshot.taskId);
    }
    void clearImportArtifacts(userId);
    importResumeAppliedRef.current = false;
    importSnapshotUpdatedAtRef.current = null;
    activeImportTaskIdRef.current = null;
    activeImportRunIdRef.current = null;
    activeImportCursorRef.current = 0;
    lastImportFileRef.current = null;
    setResumedImportFileMeta({});
    setStreaming(createInitialStreamingState());
    setError(null);
    setFlowData((prev) => ({
      ...prev,
      parsedPortfolio: undefined,
    }));
  }, [userId]);

  // Handle cancel import
  const handleCancelImport = useCallback(() => {
    resetExtractionProgress();
    userRequestedImportCancelRef.current = true;
    const runId = activeImportRunIdRef.current;
    if (runId && effectiveVaultOwnerToken) {
      void ApiService.cancelPortfolioImportRun({
        runId,
        userId,
        vaultOwnerToken: effectiveVaultOwnerToken,
      }).catch((cancelError) => {
        console.warn(
          "[KaiFlow] Failed to cancel import run on backend:",
          cancelError,
        );
      });
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const taskId = activeImportTaskIdRef.current;
    if (taskId) {
      AppBackgroundTaskService.dismissTask(taskId);
    }
    activeImportTaskIdRef.current = null;
    activeImportRunIdRef.current = null;
    activeImportCursorRef.current = 0;
    importResumeAppliedRef.current = false;
    importSnapshotUpdatedAtRef.current = null;
    void clearImportArtifacts(userId);
    setBusyOperation("portfolio_import_stream", false);
    setState(flowData.portfolioData ? "dashboard" : "import_required");
    setStreaming(createInitialStreamingState());
    if (mode === "import" && flowData.portfolioData && !hasSetupContinuation) {
      router.push(ROUTES.KAI_DASHBOARD);
      return;
    }
  }, [
    effectiveVaultOwnerToken,
    flowData.portfolioData,
    resetExtractionProgress,
    hasSetupContinuation,
    mode,
    router,
    setBusyOperation,
    setState,
    userId,
  ]);

  // Handle retry import after stream error/stall.
  const handleRetryImport = useCallback(() => {
    extractionEpochRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    importStartInFlightRef.current = false;
    resumeImportStreamInFlightRef.current = false;
    importResumeAppliedRef.current = false;
    importSnapshotUpdatedAtRef.current = null;
    if (activeImportTaskIdRef.current) {
      AppBackgroundTaskService.dismissTask(activeImportTaskIdRef.current);
      activeImportTaskIdRef.current = null;
    }
    activeImportRunIdRef.current = null;
    activeImportCursorRef.current = 0;
    void clearImportArtifacts(userId);
    setError(null);
    const retryFile = lastImportFileRef.current;
    setStreaming(createInitialStreamingState());
    if (retryFile) {
      void handleFileUpload(retryFile);
      return;
    }
    setState("import_required");
  }, [handleFileUpload, setState, userId]);

  // Handle save complete from review screen
  const handleSaveComplete = useCallback(
    async (savedData: ReviewPortfolioData) => {
      // Convert to dashboard format and update flow data
      // Map the review types to dashboard types
      // Normalize holdings to ensure unrealized_gain_loss_pct is computed
      const normalizedHoldings = normalizeHoldingsWithPct(savedData.holdings);

      const portfolioData = projectSavedPortfolio(savedData, normalizedHoldings);

      const holdingSymbols = normalizedHoldings?.map((h) => h.symbol) || [];

      // Update cache context so other pages (Manage, etc.) can access the data
      setPortfolioData(userId, portfolioData);
      CacheSyncService.onPortfolioUpserted(userId, portfolioData);

      saveCompletedNavRef.current = true;
      // Transition out of "reviewing" synchronously before clearing parsedPortfolio
      // so the fallback <ImportProgressView stage="validating" /> (95% progressbar)
      // never flashes into the DOM or accessibility tree after Save.
      setState("dashboard");
      setStreaming(createInitialStreamingState());
      const clearArtifactsPromise = clearImportArtifacts(userId);
      setFlowData({
        hasFinancialData: true,
        holdingsCount: savedData.holdings?.length || 0,
        holdings: holdingSymbols,
        portfolioData,
        parsedPortfolio: undefined, // Clear parsed data
      });
      setResumedImportFileMeta({});
      importResumeAppliedRef.current = false;
      importSnapshotUpdatedAtRef.current = null;
      activeImportRunIdRef.current = null;
      activeImportCursorRef.current = 0;
      if (activeImportTaskIdRef.current) {
        AppBackgroundTaskService.dismissTask(activeImportTaskIdRef.current);
        activeImportTaskIdRef.current = null;
      }
      await clearArtifactsPromise;
      trackEvent("import_save_completed", {
        result: "success",
      });

      if (mode === "import") {
        if (await finishFinanceSetupIfActive("statement")) {
          return;
        }
        setOnboardingFlowActiveCookie(false);
        router.replace(ROUTES.KAI_DASHBOARD);
        return;
      }
    },
    [
      finishFinanceSetupIfActive,
      mode,
      router,
      setPortfolioData,
      setState,
      userId,
    ],
  );

  // Handle skip import - preserve existing data if available
  const handleSkipImport = useCallback(async () => {
    if (mode === "import") {
      if (statementPreparationInFlight.current || skipSourceInFlight.current) return;
      skipSourceInFlight.current = true;
      setIsSkippingSource(true);
      PreVaultSensitiveDraftService.clearFinanceIntent(userId);
      void clearImportArtifacts(userId);
      try {
        if (await finishFinanceSetupIfActive("later")) return;
        setOnboardingFlowActiveCookie(false);
        router.push(ROUTES.KAI_HOME);
      } catch {
        toast.error("Could not continue Finance setup. Try again.");
      } finally {
        skipSourceInFlight.current = false;
        setIsSkippingSource(false);
      }
      return;
    }

    void clearImportArtifacts(userId);
    setState("dashboard");
    // Only reset flowData if there's no existing portfolio data
    // This preserves data when user clicks "Upload New Statement" then skips
    if (!flowData.portfolioData) {
      setFlowData({ hasFinancialData: false });
    }
  }, [
    finishFinanceSetupIfActive,
    flowData.portfolioData,
    mode,
    router,
    setState,
    userId,
  ]);

  const handleConnectPlaid = useCallback(
    async (environment?: string | null) => {
      if (plaidConnectInFlight.current || statementPreparationInFlight.current || skipSourceInFlight.current) return;
      setPlaidConnectionError(null);
      let onboardingAttemptId: string | undefined;
      if (!vaultKey || !effectiveVaultOwnerToken) {
        if (canStageFinanceSource()) {
          PreVaultSensitiveDraftService.stageFinanceIntent(userId, {
            kind: "plaid",
            environment: environment ?? null,
          });
          toast.info(
            "Plaid will open after you finish setting up your private vault.",
          );
          router.push(setupRecoveryRoute);
          return;
        }
        setPendingPlaidConnection(true);
        setPendingPlaidEnvironment(environment ?? null);
        setResumePlaidAfterVault(false);
        setVaultDialogOpen(true);
        toast.info("Set up your private vault to connect your portfolio.");
        return;
      }
      plaidConnectInFlight.current = true;
      plaidCancelRequestedRef.current = false;
      setPlaidNotice(null);
      setPlaidConnectionError(null);
      setPlaidStage("preparing");
      setIsConnectingPlaid(true);
      let stage: "preparing" | "opening" | "saving" = "preparing";
      try {
        let shouldSettleSetupSource = false;
        // The connection is sealed in the person's vault: Hussh's server only
        // relays Plaid calls and stores nothing (founder decision 2026-09-23).
        const vaultLink = await runKaiStepWithTimeout("Preparing bank connection", createVaultLink({
          vaultOwnerToken: effectiveVaultOwnerToken,
        }));
        if (plaidCancelRequestedRef.current) {
          setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
          return;
        }
        if (!vaultLink.linkToken) throw new Error("Plaid Link token missing.");
        if (onSetupSourceSettled) {
          const journey = await runKaiStepWithTimeout(
            "Preparing Plaid setup",
            PreVaultUserStateService.bootstrapState(userId, {
              force: true,
            }),
          );
          if (plaidCancelRequestedRef.current) {
            setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
            return;
          }
          if (isActiveFinanceSetupJourney(journey)) {
            shouldSettleSetupSource = true;
            onboardingAttemptId =
              typeof crypto !== "undefined" &&
              typeof crypto.randomUUID === "function"
                ? crypto.randomUUID()
                : `plaid_${Date.now().toString(36)}`;
            await runKaiStepWithTimeout(
              "Recording Plaid setup attempt",
              PreVaultUserStateService.syncOnboardingJourney({
                userId,
                phase: "external_connector",
                activeCapability: "finance",
                callbackState: "pending",
                callbackAttemptId: onboardingAttemptId,
                expectedJourneyUpdatedAt: journey.onboardingJourneyUpdatedAt,
              }),
            );
          } else if (!PreVaultUserStateService.isSetupResolved(journey)) {
            throw new Error(
              "Finance setup is no longer active. Return to setup and try again.",
            );
          } else {
            // Resolved-root re-entry is explicit user intent from the Finance
            // workspace. Do not mutate setup journey state, but do allow Plaid.
          }
        }
        if (plaidCancelRequestedRef.current) {
          setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
          return;
        }
        stage = "opening";
        const Plaid = await loadPlaidLink();
        if (plaidCancelRequestedRef.current) {
          setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
          return;
        }
        // Web OAuth banks leave the page; the return page finishes from here.
        rememberVaultOAuthReturn({ userId, link: vaultLink, onboardingAttemptId });
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let saving = false;
          let openTimeout: ReturnType<typeof setTimeout> | undefined;
          const clearOpenTimeout = () => clearTimeout(openTimeout);
          const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearOpenTimeout();
            plaidActiveHandlerRef.current = null;
            callback();
          };

          const handler = Plaid.create({
            token: vaultLink.linkToken,
            onEvent: (eventName: string) => {
              if (eventName === "OPEN") {
                clearOpenTimeout();
                // Hide background "Preparing Plaid..." text once Plaid's modal is open.
                setPlaidStage("open");
              }
            },
            onSuccess: (publicToken: string) => {
              if (settled || saving) return;
              saving = true;
              clearOpenTimeout();
              stage = "saving";
              setPlaidStage("saving");
              void sealVaultPlaidConnection({
                userId,
                vaultKey,
                vaultOwnerToken: effectiveVaultOwnerToken,
                publicToken,
                surface: vaultLink.platform,
              })
                .then(({ status }) => {
                  clearPlaidOAuthResumeSession();
                  void clearImportArtifacts(userId);
                  setPlaidStatus(status);
                  const plaidPortfolio =
                    status?.aggregate?.portfolio_data || null;
                  setFlowData((current) => ({
                    ...current,
                    hasFinancialData:
                      current.hasFinancialData ||
                      hasPortfolioHoldings(plaidPortfolio),
                    holdingsCount:
                      current.portfolioData?.holdings?.length ||
                      0 ||
                      (Array.isArray(plaidPortfolio?.holdings)
                        ? plaidPortfolio.holdings.length
                        : 0),
                    holdings:
                      current.portfolioData?.holdings?.map(
                        (holding) => holding.symbol,
                      ) ||
                      plaidPortfolio?.holdings?.map(
                        (holding) => holding.symbol,
                      ) ||
                      [],
                  }));
                  toast.success("Brokerage connected with Plaid.");
                  if (!vaultKey || !effectiveVaultOwnerToken) {
                    setPendingPlaidConnection(true);
                    setPendingPlaidEnvironment(environment ?? null);
                    setResumePlaidAfterVault(false);
                    setVaultDialogOpen(true);
                    toast.info(
                      "Set up or open your private vault to save Plaid details.",
                    );
                  } else if (mode === "import") {
                    if (
                      onSetupSourceSettled &&
                      !shouldSettleSetupSource &&
                      !hasSetupContinuation &&
                      !setupSourcePicker
                    ) {
                      setOnboardingFlowActiveCookie(false);
                      router.push(ROUTES.KAI_DASHBOARD);
                    } else {
                      void finishFinanceSetupIfActive(
                        "plaid",
                        onboardingAttemptId,
                      ).then((handled) => {
                        if (handled) return;
                        setOnboardingFlowActiveCookie(false);
                        router.push(ROUTES.KAI_DASHBOARD);
                      }).catch(() => {
                        toast.error("Your bank is connected. Finance setup could not finish.");
                      });
                    }
                  } else {
                    setState("dashboard");
                  }
                  finish(resolve);
                })
                .catch((exchangeError) => {
                  finish(() =>
                    reject(
                      exchangeError instanceof Error
                        ? exchangeError
                        : new Error("Plaid connection failed."),
                    ),
                  );
                })
                .finally(() => {
                  handler.destroy?.();
                });
            },
            onExit: (exitError: Record<string, unknown> | null) => {
              if (saving) return;
              // Re-enable all choices immediately on exit before background cleanup settles.
              plaidConnectInFlight.current = false;
              setIsConnectingPlaid(false);
              setPlaidStage("idle");
              finish(() => {
                handler.destroy?.();
                clearPlaidOAuthResumeSession();
                if (exitError) {
                  reject(new Error("Plaid Link closed with an error."));
                  return;
                }
                setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
                if (onboardingAttemptId) {
                  const settledAttemptId = onboardingAttemptId;
                  void runKaiStepWithTimeout(
                    "Settling Plaid setup attempt",
                    Promise.resolve().then(() =>
                      onSetupConnectorAttemptSettled?.("cancelled", settledAttemptId),
                    ),
                    KAI_AUXILIARY_STEP_TIMEOUT_MS,
                  ).catch((settleError) => {
                    console.warn("[KaiFlow] Could not settle Plaid setup attempt:", settleError);
                  });
                }
                resolve();
              });
            },
          });

          plaidActiveHandlerRef.current = handler;
          if (vaultLink.platform === "web") {
            openTimeout = setTimeout(() => finish(() => {
              handler.destroy?.();
              reject(new Error("Plaid Link did not open."));
            }), KAI_AUXILIARY_STEP_TIMEOUT_MS);
          }
          try {
            handler.open();
          } catch (error) {
            finish(() => {
              handler.destroy?.();
              reject(error);
            });
          }
        });
      } catch {
        clearPlaidOAuthResumeSession();
        if (onboardingAttemptId) {
          const failedAttemptId = onboardingAttemptId;
          void runKaiStepWithTimeout(
            "Settling Plaid setup attempt",
            Promise.resolve().then(() =>
              onSetupConnectorAttemptSettled?.("failed", failedAttemptId),
            ),
            KAI_AUXILIARY_STEP_TIMEOUT_MS,
          ).catch((settleError) => {
            console.warn("[KaiFlow] Could not settle Plaid setup attempt:", settleError);
          });
        }
        const message = stage === "preparing"
          ? "Could not prepare the bank connection. Try again."
          : stage === "opening"
            ? "Plaid Link could not open or closed with an error. Try again."
            : "Could not save the bank connection. Try again.";
        if (setupSourcePicker) setPlaidConnectionError(message);
        else toast.error(message);
      } finally {
        plaidConnectInFlight.current = false;
        setIsConnectingPlaid(false);
        setPlaidStage("idle");
        void loadPlaidStatusSnapshot().catch((statusError) => {
          console.warn("[KaiFlow] Could not refresh Plaid status after connection:", statusError);
        });
      }
    },
    [
      effectiveVaultOwnerToken,
      canStageFinanceSource,
      hasSetupContinuation,
      setupRecoveryRoute,
      finishFinanceSetupIfActive,
      loadPlaidStatusSnapshot,
      mode,
      onSetupSourceSettled,
      onSetupConnectorAttemptSettled,
      router,
      setState,
      setupSourcePicker,
      userId,
      vaultKey,
    ],
  );

  const handleCancelPlaid = useCallback(() => {
    plaidCancelRequestedRef.current = true;
    plaidActiveHandlerRef.current?.destroy?.();
    plaidActiveHandlerRef.current = null;
    plaidConnectInFlight.current = false;
    setIsConnectingPlaid(false);
    setPlaidStage("idle");
    setPlaidConnectionError(null);
    setPlaidNotice("Plaid connection cancelled. You can try again or upload a statement.");
  }, []);

  useEffect(() => {
    if (!resumePlaidAfterVault) return;
    if (!vaultKey || !effectiveVaultOwnerToken) return;
    setResumePlaidAfterVault(false);
    setPendingPlaidConnection(false);
    const environment = pendingPlaidEnvironment;
    setPendingPlaidEnvironment(null);
    // Vault setup happened before Plaid opened, so restart the exact authored
    // provider action now that its prerequisites are satisfied. Merely loading
    // status here left first-time users stranded before Link ever appeared.
    void handleConnectPlaid(environment);
  }, [
    resumePlaidAfterVault,
    vaultKey,
    effectiveVaultOwnerToken,
    pendingPlaidEnvironment,
    handleConnectPlaid,
  ]);

  // Handle re-import (upload new statement)
  const handleReimport = useCallback(() => {
    discardImportResult();
    if (mode === "dashboard") {
      const from = pathname === KAI_MARKET_PATH ? ROUTES.KAI_PORTFOLIO : pathname;
      router.push(buildKaiImportRoute(from));
      return;
    }
    setState("import_required");
  }, [discardImportResult, mode, pathname, router, setState]);

  // While reviewing parsed holdings inside the import/setup flow, pressing Back
  // returns to the portfolio source / setup picker first instead of leaving the flow.
  useBackLayer(
    pathname,
    mode === "import" && state === "reviewing" ? 2 : 0,
    () => {
      handleReimport();
      return true;
    },
  );

  const handlePreloadSchema = useCallback(async () => {
    if (isPreloadingSchema || statementPreparationInFlight.current || skipSourceInFlight.current) return;

    // Loading sample data is a deliberate switch away from any earlier real
    // import attempt. Discard its background snapshot up front so a stale
    // "running"/"failed" one left over from that attempt can't be restored
    // over the sample review a moment later (the restore effects guard
    // against clobbering an open review, but a snapshot with nothing to
    // clobber yet -- because this hasn't set state to "reviewing" yet --
    // would otherwise still win the race).
    discardImportResult();
    saveCompletedNavRef.current = false;
    PreVaultSensitiveDraftService.clearFinanceIntent(userId);
    setIsPreloadingSchema(true);
    setError(null);

    try {
      const template = await fetchDemoModePortfolioTemplate(
        effectiveVaultOwnerToken,
      );

      setFlowData((previous) => ({
        ...previous,
        parsedPortfolio: template,
      }));
      setState("reviewing");
      setError(null);
      toast.success(
        vaultKey
          ? "Sample brokerage information loaded. Review and save to Vault."
          : "Sample brokerage information loaded. Review it and continue setup when ready.",
      );
    } catch (preloadError) {
      console.error("[KaiFlow] Failed to preload schema data:", preloadError);
      toast.error("Could not load sample information. Please try again.");
    } finally {
      setPendingSchemaPreload(false);
      setIsPreloadingSchema(false);
    }
  }, [
    discardImportResult,
    effectiveVaultOwnerToken,
    isPreloadingSchema,
    setState,
    userId,
    vaultKey,
  ]);

  useEffect(() => {
    if (!resumePreloadAfterVault) return;
    if (!vaultKey || !effectiveVaultOwnerToken) return;
    setResumePreloadAfterVault(false);
    void handlePreloadSchema();
  }, [
    resumePreloadAfterVault,
    vaultKey,
    effectiveVaultOwnerToken,
    handlePreloadSchema,
  ]);

  // A setup selection can survive only this JavaScript process. After the
  // master Finish setup transaction has unlocked the vault, consume it once
  // and start the existing authorized import/Link path. Before this point no
  // stream, Plaid token, OAuth resume record, or background snapshot exists.
  useEffect(() => {
    if (
      !deferSensitiveActionsUntilSetupFinalized ||
      mode !== "import" ||
      !vaultKey ||
      !effectiveVaultOwnerToken
    ) {
      return;
    }
    const intent = PreVaultSensitiveDraftService.consumeFinanceIntent(userId);
    if (!intent) return;

    if (intent.kind === "statement") {
      void handleFileUpload(intent.file);
      return;
    }
    if (intent.kind === "plaid") {
      void handleConnectPlaid(intent.environment);
      return;
    }
    void handlePreloadSchema();
  }, [
    deferSensitiveActionsUntilSetupFinalized,
    effectiveVaultOwnerToken,
    handleConnectPlaid,
    handleFileUpload,
    handlePreloadSchema,
    mode,
    userId,
    vaultKey,
  ]);

  // Route new analysis starts through the comparison preview first.
  const handleAnalyzeStock = useCallback(
    (symbol: string, _options?: AnalysisLaunchOptions) => {
      if (!symbol || !effectiveVaultOwnerToken) {
        toast.error("Set up or open your private vault first.");
        return;
      }
      useKaiSession.getState().setAnalysisParams(null);
      router.push(
        buildKaiAnalysisPreviewRoute({
          ticker: symbol.toUpperCase(),
        }),
      );
    },
    [effectiveVaultOwnerToken, router],
  );

  // Handle back to dashboard from analysis
  const handleBackToDashboard = useCallback(() => {
    setState("dashboard");
  }, [setState]);

  // =============================================================================
  // RENDER
  // =============================================================================

  // A stale ?stage=reviewing (back button, reload) with nothing to review
  // would otherwise render the "Preparing your review" loader forever.
  useEffect(() => {
    if (
      saveCompletedNavRef.current ||
      state !== "reviewing" ||
      flowData.parsedPortfolio ||
      isPreloadingSchema ||
      reviewDraftRestoring ||
      reviewDraftRestoreInFlightRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (saveCompletedNavRef.current || reviewDraftRestoreInFlightRef.current) return;
      setState(mode === "import" ? "import_required" : "dashboard");
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [flowData.parsedPortfolio, isPreloadingSchema, mode, reviewDraftRestoring, setState, state]);

  if (state === "checking") {
    return (
      <NativeFinanceLayer pane="portfolio" active={nativePortfolioActive} title="Portfolio" sections={[{ key: "portfolio-loading", rows: [{ key: "loading", label: toInvestorLoading("ACCOUNT_STATE"), pending: true }] }]} fallback={<div className="w-full">
        <KaiWorkspaceHeader
          workspace="portfolio"
          title="Portfolio"
          description="Your holdings, sources, and investing context in one place."
        />
        <AppPageContentRegion className="flex min-h-[400px] items-center justify-center">
          <HushhLoader
            variant="inline"
            label={toInvestorLoading("ACCOUNT_STATE")}
          />
        </AppPageContentRegion>
      </div>} />
    );
  }

  return (
    <div className="flex w-full flex-col">
      {/* State-based rendering */}
      {state === "import_required" && (
        <PortfolioImportView
          presentation={setupSourcePicker ? "onboarding" : "list"}
          onSetupBack={onSetupPersonaBack}
          onFileSelect={handleFileUpload}
          onSkip={handleSkipImport}
          onPreloadSchema={() => void handlePreloadSchema()}
          onConnectPlaid={(environment) => void handleConnectPlaid(environment)}
          onCancelPlaid={handleCancelPlaid}
          plaidStage={plaidStage}
          plaidNotice={plaidNotice}
          isUploading={isPreparingStatement}
          isSkippingSource={isSkippingSource}
          isPreloadingSchema={isPreloadingSchema}
          isConnectingPlaid={isConnectingPlaid}
          plaidConnectionError={plaidConnectionError}
          plaidConfigured={plaidConfigured}
          plaidLocalDualEnvironmentEnabled={
            plaidStatus?.local_dual_environment_enabled ?? false
          }
          showSkip={mode !== "import"}
        />
      )}

      {state === "importing" && (
        <ImportProgressView
          stage={streaming.stage}
          errorMessage={streaming.errorMessage}
          fileName={lastImportFileRef.current?.name ?? resumedImportFileMeta.fileName}
          fileSize={lastImportFileRef.current?.size ?? resumedImportFileMeta.fileSize}
          liveHoldings={streaming.liveHoldings}
          holdingsTotal={streaming.holdingsTotal}
          extractionProgress={extractionProgress?.ownerId === userId ? extractionProgress : null}
          onRetry={handleRetryImport}
          onChooseFile={(nextFile) => {
            void handleFileUpload(nextFile);
          }}
          onCancel={handleCancelImport}
        />
      )}

      {state === "reviewing" && flowData.parsedPortfolio && (
        <PortfolioReviewView
          portfolioData={flowData.parsedPortfolio}
          importFileName={lastImportFileRef.current?.name ?? resumedImportFileMeta.fileName}
          importFileSize={lastImportFileRef.current?.size ?? resumedImportFileMeta.fileSize}
          preserveScroll={streaming.stage === "complete"}
          userId={userId}
          vaultKey={vaultKey ?? undefined}
          vaultOwnerToken={effectiveVaultOwnerToken}
          onSaveComplete={handleSaveComplete}
          onStageForFinish={
            !vaultKey && canStageFinanceSource()
              ? async (portfolio) => {
                  await FinanceSetupDraftService.stage({
                    userId,
                    portfolio: portfolio as unknown as Record<string, unknown>,
                  });
                }
              : undefined
          }
          onStageComplete={
            deferSensitiveActionsUntilSetupFinalized && mode === "import"
              ? async () => {
                  saveCompletedNavRef.current = true;
                  await clearImportArtifacts(userId);
                  if (await finishFinanceSetupIfActive("statement")) return;
                  router.push(setupRecoveryRoute);
                }
              : undefined
          }
          onReimport={handleReimport}
          onBack={() => setState("import_required")}
        />
      )}

      {state === "reviewing" && !flowData.parsedPortfolio && (
        <ImportProgressView stage="validating" onCancel={() => setState("import_required")} />
      )}

      {isDashboardMode &&
        state === "dashboard" &&
        (Boolean(flowData.hasFinancialData) || Boolean(plaidPortfolioData) || dashboardSection === "analysis") && (
          <DashboardMasterView
            userId={userId}
            vaultOwnerToken={effectiveVaultOwnerToken ?? ""}
            portfolioData={
              (financialResource?.activeSource === "plaid"
                ? null
                : financialResource?.statementPortfolio ??
                  (flowData.portfolioData &&
                  flowData.portfolioData !== plaidPortfolioData &&
                  flowData.portfolioData !== financialResource?.plaidPortfolio
                    ? flowData.portfolioData
                    : null)) as PortfolioData | null
            }
            onReupload={handleReimport}
            section={dashboardSection}
          />
        )}

      {isDashboardMode &&
        state === "dashboard" &&
        dashboardSection !== "analysis" &&
        !flowData.hasFinancialData &&
        !plaidPortfolioData && (
          <NativeFinanceLayer pane="portfolio" active={nativePortfolioActive} contentPresentation="rich" title="Portfolio" sections={[{ key: "portfolio-empty", rows: [
            { key: "empty", label: "Start your portfolio", detail: "Choose a statement or a read-only bank connection in the import workspace." },
            { key: "import", label: "Import portfolio", run: handleReimport },
          ] }]} fallback={<PortfolioDashboardEmpty
            showSharing={dashboardSection === "overview"}
            onFileSelect={handleFileUpload}
            onPreloadSchema={() => void handlePreloadSchema()}
            onConnectPlaid={(environment) =>
              void handleConnectPlaid(environment)
            }
            onCancelPlaid={handleCancelPlaid}
            plaidStage={plaidStage}
            plaidNotice={plaidNotice}
            plaidConnectionError={plaidConnectionError}
            isUploading={isPreparingStatement}
            isPreloadingSchema={isPreloadingSchema}
            isConnectingPlaid={isConnectingPlaid}
            plaidConfigured={plaidConfigured}
            plaidLocalDualEnvironmentEnabled={
              plaidStatus?.local_dual_environment_enabled ?? false
            }
          />} />
        )}

      {isDashboardMode && state === "analysis" && flowData.analysisResult && (
        <AnalysisView
          result={flowData.analysisResult}
          onBack={handleBackToDashboard}
          onAnalyzeAnother={(symbol: string) => handleAnalyzeStock(symbol)}
        />
      )}

      {isDashboardMode && state === "analysis" && !flowData.analysisResult && (
        <div className="flex flex-col items-center justify-center min-h-[400px] gap-4">
          <HushhLoader variant="inline" label={toInvestorLoading("ANALYSIS")} />
          <p className="text-sm text-muted-foreground">
            Building your recommendation
          </p>
        </div>
      )}

      {user && (
        <VaultUnlockDialog
          user={user}
          open={vaultDialogOpen}
          onOpenChange={(open) => {
            setVaultDialogOpen(open);
            if (open) return;
            setPendingImportFile(null);
            setPendingPlaidConnection(false);
            setPendingPlaidEnvironment(null);
            setPendingSchemaPreload(false);
          }}
          title={
            pendingPlaidConnection
              ? "Set up your private vault for Plaid"
              : "Set up your private vault for Finance"
          }
          description={
            pendingPlaidConnection
              ? "Open your private vault so One can save the Plaid portfolio details you approved."
              : "Set up or open your private vault before importing your statement."
          }
          enableGeneratedDefault={!preferPassphraseUnlockForAutomation()}
          onSuccess={() => {
            setVaultDialogOpen(false);
            if (pendingPlaidConnection) {
              setResumePlaidAfterVault(true);
              return;
            }
            if (pendingImportFile) {
              setResumeImportAfterVault(true);
              return;
            }
            if (pendingSchemaPreload) {
              setResumePreloadAfterVault(true);
            }
          }}
        />
      )}
    </div>
  );
}
