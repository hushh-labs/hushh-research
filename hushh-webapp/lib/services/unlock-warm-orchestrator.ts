"use client";

import { ApiService } from "@/lib/services/api-service";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { getKaiActivePickSource } from "@/lib/finance/pick-source-selection";
import { KaiProfileSyncService } from "@/lib/services/finance-profile-sync-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { ConsentExportRefreshOrchestrator } from "@/lib/services/consent-export-refresh-orchestrator";
import {
  ConsentCenterService,
  CONSENT_CENTER_PAGE_SIZE,
} from "@/lib/services/consent-center-service";
import { AppBackgroundTaskService } from "@/lib/services/app-background-task-service";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import {
  isDesktopMarketplaceMultiDeviceEnabled,
  isDesktopRuntime,
} from "@/lib/desktop/runtime";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { runMarketplaceDeliverySweep } from "@/lib/one-marketplace/delivery-sweep";
import { warmAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import {
  pendingAgentChatHistoryWarmup,
  warmAgentChatHistoryCache,
} from "@/lib/agent/agent-chat-history-cache";
import { prewarmPrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { ensureSharedToAceMigration } from "@/lib/services/shared-to-ace-migration-service";
import { warmGeminiRuntimeConnection } from "@/lib/connections/gemini-runtime-configuration";
import { prewarmKaiPlacement } from "@/lib/finance/finance-placement";

import { normalizeStoredPortfolio } from "@/lib/utils/portfolio-normalize";
import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import {
  loadFinancialForVault,
  refreshVaultConnections,
} from "@/lib/finance/plaid-vault/vault-sync";
import { recoverPendingSeals } from "@/lib/finance/plaid-vault/pending-seal";
import {
  isVaultSessionEpochCurrent,
  isVaultUnlockGenerationCurrent,
  snapshotVaultSessionEpoch,
  snapshotVaultUnlockGeneration,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { toDurationBucket, trackEvent } from "@/lib/observability/client";
import { KAI_MARKET_PATH, ROUTES } from "@/lib/navigation/routes";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";

export type UnlockWarmResult = {
  onboardingSynced: boolean;
  metadataWarmed: boolean;
  financialWarmed: boolean;
  kaiMarketWarmed: boolean;
  dashboardPicksWarmed: boolean;
  consentsWarmed: boolean;
  vaultStatusWarmed: boolean;
  locationStateWarmed: boolean;
  agentContextWarmed: boolean;
};

type WarmPriority =
  | "chat"
  | "market"
  | "dashboard"
  | "analysis"
  | "consents"
  | "location"
  | "pkm"
  | "profile"
  | "ria"
  | "default";

const WARM_CACHE_TTL_MS = 10 * 60 * 1000;
const RECENT_WARM_RESULT_TTL_MS = 10 * 60 * 1000;
const TICKER_CANDIDATE_RE = /^[A-Z][A-Z0-9.-]{0,5}$/;
const EXCLUDED_SYMBOLS = new Set([
  "CASH",
  "MMF",
  "SWEEP",
  "QACDS",
  "BUY",
  "SELL",
  "REINVEST",
  "DIVIDEND",
  "INTEREST",
  "TRANSFER",
  "WITHDRAWAL",
  "DEPOSIT",
]);
const UNLOCK_WARM_TASK_KIND = "unlock_warm";
const PASSIVE_TASK_VISIBLE_AFTER_MS = 750;
const PASSIVE_TASK_AUTO_CLEAR_AFTER_MS = 10_000;

function toSymbolsKey(symbols: string[]): string {
  if (!Array.isArray(symbols) || symbols.length === 0) return "default";
  return [...symbols].sort((a, b) => a.localeCompare(b)).join("-");
}

function resolveWarmPriority(routePath?: string | null): WarmPriority {
  const path = String(routePath || "")
    .trim()
    .toLowerCase();
  if (path === ROUTES.HOME || path === "/chat") return "chat";
  if (!path) return "default";
  if (
    path.startsWith("/one/finance/analysis") ||
    path.startsWith("/one/kai/dashboard/analysis") ||
    path.startsWith("/kai/dashboard/analysis") ||
    path.startsWith(ROUTES.KAI_ANALYSIS) ||
    path.startsWith("/kai/analysis") ||
    ((path.startsWith(`${KAI_MARKET_PATH}?`) ||
      path.startsWith(`${ROUTES.LEGACY_ONE_KAI_HOME}?`) ||
      path.startsWith(`${ROUTES.LEGACY_KAI_HOME}?`)) &&
      /[?&]tab=(analysis|stocks)(?:&|$)/.test(path))
  ) {
    return "analysis";
  }
  if (
    path.startsWith(ROUTES.KAI_PORTFOLIO) ||
    path.startsWith(ROUTES.LEGACY_KAI_PORTFOLIO) ||
    path.startsWith("/one/finance/portfolio") ||
    path.startsWith("/one/kai/portfolio") ||
    path.startsWith("/one/kai/dashboard") ||
    path.startsWith("/kai/dashboard") ||
    ((path.startsWith(`${KAI_MARKET_PATH}?`) ||
      path.startsWith(`${ROUTES.LEGACY_ONE_KAI_HOME}?`) ||
      path.startsWith(`${ROUTES.LEGACY_KAI_HOME}?`)) &&
      /[?&]tab=(portfolio|optimize)(?:&|$)/.test(path))
  ) {
    return "dashboard";
  }
  if (
    path === KAI_MARKET_PATH ||
    path.startsWith(`${KAI_MARKET_PATH}?`) ||
    path === ROUTES.LEGACY_ONE_KAI_HOME ||
    path.startsWith(`${ROUTES.LEGACY_ONE_KAI_HOME}?`) ||
    path === ROUTES.LEGACY_KAI_HOME ||
    path.startsWith(`${ROUTES.LEGACY_KAI_HOME}?`)
  ) {
    return "market";
  }
  if (
    path.startsWith(ROUTES.CONSENTS) ||
    path.startsWith(ROUTES.LEGACY_CONSENTS)
  ) {
    return "consents";
  }
  if (path.startsWith(ROUTES.ONE_LOCATION)) return "location";
  if (path.startsWith(ROUTES.PKM)) return "pkm";
  if (path.startsWith("/one/profile")) return "profile";
  if (path.startsWith("/ria")) return "ria";
  return "default";
}

function deriveTrackedSymbols(portfolio: Record<string, unknown>): string[] {
  const nestedPortfolio =
    portfolio.portfolio &&
    typeof portfolio.portfolio === "object" &&
    !Array.isArray(portfolio.portfolio)
      ? (portfolio.portfolio as Record<string, unknown>)
      : null;
  const holdings = ((Array.isArray(portfolio.holdings) && portfolio.holdings) ||
    (Array.isArray(nestedPortfolio?.holdings) && nestedPortfolio.holdings) ||
    []) as Array<Record<string, unknown>>;

  return holdings
    .filter((holding) => {
      const assetType = String(holding.asset_type || "")
        .trim()
        .toLowerCase();
      const name = String(holding.name || "")
        .trim()
        .toLowerCase();
      if (assetType.includes("cash") || assetType.includes("sweep"))
        return false;
      if (name.includes("cash") || name.includes("sweep")) return false;
      return true;
    })
    .map((holding) =>
      String(holding.symbol || "")
        .trim()
        .toUpperCase(),
    )
    .filter(
      (symbol, index, arr) =>
        Boolean(symbol) &&
        !EXCLUDED_SYMBOLS.has(symbol) &&
        !symbol.startsWith("HOLDING_") &&
        TICKER_CANDIDATE_RE.test(symbol) &&
        arr.indexOf(symbol) === index,
    )
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 8);
}

function nowMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

export async function settleWithConcurrency<
  const T extends readonly (() => Promise<unknown>)[],
>(
  tasks: T,
  concurrency = 4,
): Promise<{
  [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
}> {
  const results = new Array<PromiseSettledResult<unknown>>(tasks.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      const task = tasks[index];
      if (!task) return;
      try {
        results[index] = { status: "fulfilled", value: await task() };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), tasks.length) },
      worker,
    ),
  );
  return results as {
    [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
  };
}

// VaultProvider already reserved the chat list. Give it a bounded head start,
// then space out launches even on browsers that suspend animation frames.
const CHAT_HISTORY_HEAD_START_MS = 2_000;
const CHAT_WARM_STEP_MS = 200;

function waitForChatWarmStep(delayMs: number, pending?: Promise<unknown>) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      release();
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    const release = subscribeVaultSessionEpoch(finish);
    pending?.then(finish, finish);
  });
}

async function warmAgentResources(
  owner: { userId: string; vaultKey: string; vaultOwnerToken: string },
  priority: WarmPriority,
  epoch: number,
): Promise<boolean> {
  const chat = priority === "chat";
  if (chat) {
    const history = pendingAgentChatHistoryWarmup(owner.userId);
    if (history) await waitForChatWarmStep(CHAT_HISTORY_HEAD_START_MS, history);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
    await waitForChatWarmStep(CHAT_WARM_STEP_MS);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
  }

  const context = warmAgentPkmContext(owner)
    .then(() => true)
    .catch((error) => {
      console.warn("[UnlockWarmOrchestrator] Agent context warm-up failed:", error);
      return false;
    });
  if (chat) {
    await waitForChatWarmStep(CHAT_WARM_STEP_MS);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
  }
  const runtime = priority === "pkm"
    ? undefined
    : warmGeminiRuntimeConnection(owner).catch((error) => {
        console.warn("[UnlockWarmOrchestrator] Runtime configuration warm-up failed:", error);
      });
  if (chat) {
    await waitForChatWarmStep(CHAT_WARM_STEP_MS);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
  }
  const migration = ensureSharedToAceMigration(owner).catch(() => undefined);
  if (chat) {
    await waitForChatWarmStep(CHAT_WARM_STEP_MS);
    if (!isVaultSessionEpochCurrent(epoch)) return false;
  }
  if (priority !== "pkm") {
    void prewarmPrivateGoogleConnectorStatuses(owner.userId, epoch);
    // Finance asks where the agent runs before it opens. Have that read under way.
    prewarmKaiPlacement();
  }
  // A successful chat import already invalidates the workspace's history.
  if (priority !== "pkm" && !chat) {
    await migration.then(() => warmAgentChatHistoryCache(owner)).catch((error) => {
      console.warn("[UnlockWarmOrchestrator] Agent history warm-up failed:", error);
    });
  } else if (chat) {
    await migration;
  }
  await runtime;
  return context;
}

export class UnlockWarmOrchestrator {
  private static inFlightBySignature = new Map<
    string,
    Promise<UnlockWarmResult>
  >();
  private static inFlightByUser = new Map<string, Promise<UnlockWarmResult>>();
  private static recentResultBySignature = new Map<
    string,
    { completedAt: number; result: UnlockWarmResult }
  >();

  private static locationKeyBootstrappedByUser = new Map<string, number>();

  // Eagerly provision the One Location recipient key right after vault unlock so
  // EVERY signed-in user (new or returning) can receive and request location
  // without ever opening the One Location page first. Recover the account's
  // vault-encrypted key before registering; transient reads must never rotate
  // an existing key. This grants no GPS permission or location-sharing consent.
  static queueLocationRecipientKeyBootstrap(params: {
    userId: string;
    vaultOwnerToken: string;
    vaultKey: string;
  }): void {
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    const epoch = snapshotVaultSessionEpoch();
    if (this.locationKeyBootstrappedByUser.get(params.userId) === epoch) return;
    this.locationKeyBootstrappedByUser.set(params.userId, epoch);
    const retryDelays = [1_000, 3_000, 10_000];
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const release = subscribeVaultSessionEpoch(() => {
      if (isVaultSessionEpochCurrent(epoch)) return;
      clearTimeout(retryTimer);
      if (this.locationKeyBootstrappedByUser.get(params.userId) === epoch) this.locationKeyBootstrappedByUser.delete(params.userId);
      release();
    });
    const attempt = (index: number) => {
      if (!isVaultSessionEpochCurrent(epoch)) return;
      void bootstrapCurrentUserLocationRecipientKey({ ...params, strictRecovery: true }).then(() => release()).catch((error) => {
        if (this.locationKeyBootstrappedByUser.get(params.userId) !== epoch) return;
        if (isVaultSessionEpochCurrent(epoch) && index < retryDelays.length) {
          retryTimer = setTimeout(() => attempt(index + 1), retryDelays[index]);
          return;
        }
        this.locationKeyBootstrappedByUser.delete(params.userId);
        release();
        console.warn("[UnlockWarmOrchestrator] One Location recipient key bootstrap failed:", error);
      });
    };
    attempt(0);
  }

  private static marketplaceKeyBootstrappedByUser = new Set<string>();

  // Eagerly provision the Information Marketplace recipient key right after vault
  // unlock so EVERY signed-in user can receive a delivered data slice without
  // opening the marketplace page first. Same ECDH P-256 on-device keypair pattern
  // as One Location above; only the public half is registered. Idempotent:
  // ensureMarketplaceRecipientKey reuses the device key and the backend upserts
  // on (user_id, key_id), so it is safe to attempt once per session.
  private static queueMarketplaceRecipientKeyBootstrap(params: {
    userId: string;
    vaultOwnerToken: string;
  }): void {
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    if (isDesktopRuntime() && !isDesktopMarketplaceMultiDeviceEnabled()) return;
    if (this.marketplaceKeyBootstrappedByUser.has(params.userId)) return;
    this.marketplaceKeyBootstrappedByUser.add(params.userId);
    void bootstrapCurrentUserMarketplaceRecipientKey({
      userId: params.userId,
      vaultOwnerToken: params.vaultOwnerToken,
    }).catch((error) => {
      // Never block unlock warming; allow a later retry this session.
      this.marketplaceKeyBootstrappedByUser.delete(params.userId);
      console.warn(
        "[UnlockWarmOrchestrator] Marketplace recipient key bootstrap failed:",
        error,
      );
    });
  }

  private static marketplaceDeliverySweptByUser = new Set<string>();

  // Fulfil agent-driven approvals. Agent One (A2A) and the marketplace chat agent
  // can approve a request but cannot seal the encrypted slice (no browser). On
  // unlock the seller's device sweeps its approved-but-undelivered requests,
  // seals each on-device against the buyer's recipient key, and delivers
  // ciphertext. Best-effort and idempotent; runs once per session.
  private static queueMarketplaceDeliverySweep(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
  }): void {
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    if (this.marketplaceDeliverySweptByUser.has(params.userId)) return;
    this.marketplaceDeliverySweptByUser.add(params.userId);
    void runMarketplaceDeliverySweep({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
    }).catch((error) => {
      // Never block unlock warming; allow a later retry this session.
      this.marketplaceDeliverySweptByUser.delete(params.userId);
      console.warn(
        "[UnlockWarmOrchestrator] Marketplace delivery sweep failed:",
        error,
      );
    });
  }

  private static vaultPlaidRefreshedByUser = new Map<string, number>();

  // Refresh on unlock for Plaid connections sealed in the owner's vault. The
  // server holds no token and cannot refresh them, so the device does, once per
  // session and on every route. It used to ride on the Kai finance loader, so a
  // session that never opened the Kai dashboard never refreshed (seen on
  // Android 2026-09-23: six connections still showing the iPhone's 3:52 sync at
  // 7:57). refreshVaultConnections skips connections refreshed in the last 15
  // minutes and saves under the connected-source receipt, never as a review.
  private static queueVaultPlaidRefresh(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
  }): void {
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    const vaultEpoch = snapshotVaultSessionEpoch();
    if (this.vaultPlaidRefreshedByUser.get(params.userId) === vaultEpoch)
      return;
    this.vaultPlaidRefreshedByUser.set(params.userId, vaultEpoch);
    void loadFinancialForVault(params)
      .then(async (financial) => {
        // Fail closed: without a vault read we cannot tell a sealed link from
        // an orphan, so pending links wait for the next unlock.
        if (!financial || !isVaultSessionEpochCurrent(vaultEpoch)) return null;
        const sealed = (financial.connections_v1 ?? {}) as Record<
          string,
          unknown
        >;
        // Links that never reached the vault (app closed mid-link) are
        // disconnected at Plaid before anything else reads the connections.
        await recoverPendingSeals({
          ...params,
          sealedItemIds: new Set(Object.keys(sealed)),
        }).catch(() => undefined);
        return isVaultSessionEpochCurrent(vaultEpoch) &&
          Object.keys(sealed).length > 0
          ? refreshVaultConnections({ ...params, financial })
          : null;
      })
      .catch((error) => {
        // Never block unlock warming; allow a later retry this session.
        if (this.vaultPlaidRefreshedByUser.get(params.userId) === vaultEpoch) {
          this.vaultPlaidRefreshedByUser.delete(params.userId);
        }
        console.warn(
          "[UnlockWarmOrchestrator] Vault Plaid refresh failed:",
          error,
        );
      });
  }

  private static queueConsentExportRefresh(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
  }): void {
    if (shouldSkipReviewerBackgroundWritesForAutomation()) return;
    void ConsentExportRefreshOrchestrator.ensureRunning({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      initiatedBy: "unlock_warm",
    }).catch((error) => {
      console.warn(
        "[UnlockWarmOrchestrator] Consent export refresh orchestration failed:",
        error,
      );
    });
  }

  static invalidateForUser(userId: string): void {
    for (const key of this.recentResultBySignature.keys()) {
      if (key.startsWith(`${userId}:`)) {
        this.recentResultBySignature.delete(key);
      }
    }
  }

  static async awaitInFlightForUser(
    userId: string,
    timeoutMs = 2_000,
  ): Promise<UnlockWarmResult | null> {
    const existing = this.inFlightByUser.get(userId);
    if (!existing) return null;

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        existing,
        new Promise<null>((resolve) => {
          timeoutId = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  static async run(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    routePath?: string;
    firebaseIdToken?: string;
  }): Promise<UnlockWarmResult> {
    // Readiness must start before unrelated warm tasks and cached warm returns.
    this.queueLocationRecipientKeyBootstrap(params);
    const warmPriority = resolveWarmPriority(params.routePath);
    const tokenSignature = params.vaultOwnerToken.slice(0, 24);
    const vaultEpoch = snapshotVaultSessionEpoch();
    const signature = `${params.userId}:${tokenSignature}:${warmPriority}` +
      (warmPriority === "chat" ? `:${vaultEpoch}` : "");
    const now = Date.now();

    const recent = this.recentResultBySignature.get(signature);
    if (recent && now - recent.completedAt <= RECENT_WARM_RESULT_TTL_MS) {
      return recent.result;
    }

    const existing = this.inFlightBySignature.get(signature);
    if (existing) {
      return existing;
    }

    const promise = this.runInternal(params, vaultEpoch)
      .then((result) => {
        if (warmPriority === "chat" && !isVaultSessionEpochCurrent(vaultEpoch)) return result;
        this.recentResultBySignature.set(signature, {
          completedAt: Date.now(),
          result,
        });
        return result;
      })
      .finally(() => {
        this.inFlightBySignature.delete(signature);
        const currentByUser = this.inFlightByUser.get(params.userId);
        if (currentByUser === promise) {
          this.inFlightByUser.delete(params.userId);
        }
      });

    this.inFlightBySignature.set(signature, promise);
    this.inFlightByUser.set(params.userId, promise);
    return promise;
  }

  private static async runInternal(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    routePath?: string;
    firebaseIdToken?: string;
  }, vaultEpoch: number): Promise<UnlockWarmResult> {
    const unlock = snapshotVaultUnlockGeneration();
    const startedAtMs = nowMs();
    const cache = CacheService.getInstance();
    const warmPriority = resolveWarmPriority(params.routePath);
    const activePickSource = getKaiActivePickSource(params.userId);
    const shouldHydrateFinancialCacheOnly = warmPriority === "market";
    const shouldWarmFinancial =
      warmPriority === "dashboard" ||
      warmPriority === "analysis" ||
      warmPriority === "default";
    const shouldWarmMarket =
      warmPriority === "market" || warmPriority === "default";
    const shouldWarmDashboardPicks =
      warmPriority === "dashboard" || warmPriority === "default";
    const shouldWarmMetadata =
      warmPriority === "pkm" ||
      warmPriority === "profile" ||
      warmPriority === "dashboard" ||
      warmPriority === "analysis" ||
      warmPriority === "default";
    const shouldWarmConsents =
      warmPriority === "consents" || warmPriority === "default";
    // The Consent Center's canonical summary/pending page cache belongs to the
    // consent route. Root is the Chat workspace, so warming this database-heavy
    // surface during Chat unlock only competes with the first agent turn.
    const shouldWarmConsentCenter =
      warmPriority === "consents" && Boolean(params.firebaseIdToken);
    const shouldWarmLocationState = warmPriority === "location";
    const shouldWarmVaultStatus =
      warmPriority === "consents" ||
      warmPriority === "profile" ||
      warmPriority === "default";
    const statusItems = [
      "Getting One ready for a new chat",
      shouldWarmFinancial || shouldHydrateFinancialCacheOnly
        ? "Getting your portfolio information ready"
        : null,
      shouldWarmMetadata ? "Refreshing your profile details" : null,
      shouldWarmConsents ? "Refreshing your consent list" : null,
      shouldWarmMarket ? "Updating market snapshots" : null,
      warmPriority === "default"
        ? "Refreshing advisor workspace summaries"
        : null,
    ].filter((item): item is string => typeof item === "string");
    const taskId = `${UNLOCK_WARM_TASK_KIND}_${params.userId}_${warmPriority}` +
      (warmPriority === "chat" ? `_${vaultEpoch}` : "");
    AppBackgroundTaskService.startTask({
      taskId,
      userId: params.userId,
      kind: UNLOCK_WARM_TASK_KIND,
      title: "Getting your workspace ready",
      description: "Refreshing saved views in the background.",
      visibility: "passive",
      groupLabel: "Background activity",
      visibleAfterMs: PASSIVE_TASK_VISIBLE_AFTER_MS,
      autoClearAfterMs: PASSIVE_TASK_AUTO_CLEAR_AFTER_MS,
      metadata: {
        routePath: params.routePath || null,
        warmPriority,
        statusItems,
      },
    });
    try {
      const result: UnlockWarmResult = {
        onboardingSynced: false,
        metadataWarmed: false,
        financialWarmed: false,
        kaiMarketWarmed: false,
        dashboardPicksWarmed: false,
        consentsWarmed: false,
        vaultStatusWarmed: false,
        locationStateWarmed: false,
        agentContextWarmed: false,
      };
      const agentWarmup = warmAgentResources(
        {
          userId: params.userId,
          vaultKey: params.vaultKey,
          vaultOwnerToken: params.vaultOwnerToken,
        },
        warmPriority,
        vaultEpoch,
      );
      let symbols: string[] = [];
      let prewarmedFinancialDomain: Record<string, unknown> | null = null;
      let financialHydrated = false;

      const skipBackgroundWrites =
        shouldSkipReviewerBackgroundWritesForAutomation();
      const shouldSyncProfile =
        warmPriority === "profile" ||
        warmPriority === "dashboard" ||
        warmPriority === "analysis" ||
        warmPriority === "default";
      const syncPromise =
        shouldSyncProfile && shouldWarmMetadata && !skipBackgroundWrites
          ? KaiProfileSyncService.syncPendingToVault({
              userId: params.userId,
              vaultKey: params.vaultKey,
              vaultOwnerToken: params.vaultOwnerToken,
            })
          : Promise.resolve({
              synced: false,
              reason: skipBackgroundWrites
                ? "skipped_for_reviewer_policy"
                : "skipped_for_route",
            } as const);

      if (shouldWarmFinancial || shouldHydrateFinancialCacheOnly) {
        const hydratedFinancial =
          await KaiFinancialResourceService.hydrateFromSecureCache({
            userId: params.userId,
            vaultKey: params.vaultKey,
          }).catch(() => null);
        if (hydratedFinancial) {
          result.financialWarmed = hydratedFinancial.hasFinancialData;
          symbols = Array.isArray(hydratedFinancial.holdings)
            ? hydratedFinancial.holdings.slice(0, 8)
            : [];
          financialHydrated = hydratedFinancial.hasFinancialData;
        }
      }

      if (shouldWarmFinancial) {
        try {
          prewarmedFinancialDomain =
            await PersonalKnowledgeModelService.loadDomainData({
              userId: params.userId,
              domain: "financial",
              vaultKey: params.vaultKey,
              vaultOwnerToken: params.vaultOwnerToken,
            });
          const hydrated = this.hydrateFinancialCaches({
            cache,
            userId: params.userId,
            financialDomain: prewarmedFinancialDomain,
          });
          financialHydrated = hydrated.financialWarmed;
          result.financialWarmed = hydrated.financialWarmed;
          symbols = hydrated.symbols;
        } catch (error) {
          console.warn(
            "[UnlockWarmOrchestrator] Priority financial warm-up failed:",
            error,
          );
        }
      }

      try {
        const syncResult = await syncPromise;
        result.onboardingSynced = syncResult.synced;
      } catch (error) {
        console.warn(
          "[UnlockWarmOrchestrator] Pending onboarding sync failed:",
          error,
        );
      }

      const [
        metadataResult,
        vaultStatusResult,
        consentsResult,
        pendingResult,
        auditResult,
        financialDomainResult,
        locationStateResult,
      ] = await settleWithConcurrency(
        [
          () =>
            shouldWarmMetadata
              ? PersonalKnowledgeModelService.getMetadata(
                  params.userId,
                  false,
                  params.vaultOwnerToken,
                )
              : Promise.resolve(null),
          () =>
            shouldWarmVaultStatus
              ? ApiService.getVaultStatus(params.userId, params.vaultOwnerToken)
              : Promise.resolve(null),
          () =>
            shouldWarmConsents
              ? ApiService.getActiveConsents(
                  params.userId,
                  params.vaultOwnerToken,
                )
              : Promise.resolve(null),
          () =>
            shouldWarmConsents
              ? ApiService.getPendingConsents(
                  params.userId,
                  params.vaultOwnerToken,
                  { loadSurface: "warm" },
                )
              : Promise.resolve(null),
          () =>
            shouldWarmConsents
              ? ApiService.getConsentHistory(
                  params.userId,
                  params.vaultOwnerToken,
                  1,
                  50,
                )
              : Promise.resolve(null),
          () =>
            shouldWarmFinancial
              ? prewarmedFinancialDomain
                ? Promise.resolve(prewarmedFinancialDomain)
                : PersonalKnowledgeModelService.loadDomainData({
                    userId: params.userId,
                    domain: "financial",
                    vaultKey: params.vaultKey,
                    vaultOwnerToken: params.vaultOwnerToken,
                  })
              : Promise.resolve(null),
          // Location state is memory-only but expensive: its server response
          // assembles several consent-sensitive projections.  Warm it only for
          // the Location workspace; unrelated unlock routes (notably PKM) must
          // not contend for the shared database connection budget.
          () =>
            shouldWarmLocationState
              ? OneLocationStateResource.load(params.userId, () =>
                  OneLocationService.getState(params.vaultOwnerToken),
                )
              : Promise.resolve(null),
        ] as const,
        4,
      );

      result.metadataWarmed =
        shouldWarmMetadata && metadataResult.status === "fulfilled";

      if (
        shouldWarmLocationState &&
        locationStateResult.status === "fulfilled"
      ) {
        result.locationStateWarmed = true;
      }

      if (
        shouldWarmVaultStatus &&
        vaultStatusResult.status === "fulfilled" &&
        vaultStatusResult.value &&
        "ok" in vaultStatusResult.value &&
        vaultStatusResult.value.ok
      ) {
        const statusData = await vaultStatusResult.value.json();
        cache.set(
          CACHE_KEYS.VAULT_STATUS(params.userId),
          statusData,
          WARM_CACHE_TTL_MS,
        );
        result.vaultStatusWarmed = true;
      }

      if (
        shouldWarmConsents &&
        consentsResult.status === "fulfilled" &&
        consentsResult.value &&
        "ok" in consentsResult.value &&
        consentsResult.value.ok
      ) {
        const consentsData = await consentsResult.value.json();
        cache.set(
          CACHE_KEYS.ACTIVE_CONSENTS(params.userId),
          consentsData.active || [],
          WARM_CACHE_TTL_MS,
        );
        result.consentsWarmed = true;
      }

      if (
        shouldWarmConsents &&
        pendingResult.status === "fulfilled" &&
        pendingResult.value &&
        "ok" in pendingResult.value &&
        pendingResult.value.ok
      ) {
        const pendingData = (await pendingResult.value.json()).pending || [];
        cache.set(
          CACHE_KEYS.PENDING_CONSENTS(params.userId),
          pendingData,
          WARM_CACHE_TTL_MS,
        );
        result.consentsWarmed = true;
      }

      if (
        shouldWarmConsents &&
        auditResult.status === "fulfilled" &&
        auditResult.value &&
        "ok" in auditResult.value &&
        auditResult.value.ok
      ) {
        const data = await auditResult.value.json();
        const auditData = Array.isArray(data)
          ? data
          : (data?.items ?? data?.history ?? []);
        // A lock or sign-out during the read must not be followed by its answer.
        if (isVaultUnlockGenerationCurrent(unlock)) {
          cache.set(
            CACHE_KEYS.CONSENT_AUDIT_LOG(params.userId),
            auditData,
            WARM_CACHE_TTL_MS,
          );
          result.consentsWarmed = true;
        }
      }

      // Warm the exact cache keys the /consents page reads (consent center
      // summary + list). The legacy ACTIVE/PENDING/AUDIT writes above feed other
      // surfaces but do NOT match the consent center page keys, so without this
      // step /consents always lands cold after unlock. ConsentCenterService
      // handles its own cache.set into CONSENT_CENTER_SUMMARY / CONSENT_CENTER_LIST,
      // so calling it here populates the page-read keys directly. Do not warm
      // the full pending list when the summary has no pending work: that list
      // is a 31-query surface and competing with vault/profile bootstrap made
      // unlock needlessly contend for the small development/Cloud Run pool.
      // Requires a Firebase ID token (the consent center proxy is
      // Firebase-authenticated), and is limited to the consent route so the
      // canonical Chat entry remains responsive after unlock.
      if (shouldWarmConsentCenter && params.firebaseIdToken) {
        const idToken = params.firebaseIdToken;
        const summaryResult = await ConsentCenterService.getSummary({
          idToken,
          userId: params.userId,
          mode: "consents",
        }).then(
          (value) => ({ status: "fulfilled" as const, value }),
          () => ({ status: "rejected" as const }),
        );
        if (
          summaryResult.status === "fulfilled" &&
          Number(summaryResult.value.counts?.pending || 0) > 0
        ) {
          await Promise.allSettled([
            ConsentCenterService.listEntries({
              idToken,
              userId: params.userId,
              mode: "consents",
              surface: "pending",
              q: "",
              page: 1,
              limit: CONSENT_CENTER_PAGE_SIZE,
            }),
          ]);
        }
        result.consentsWarmed = true;
      }

      if (
        shouldWarmFinancial &&
        !financialHydrated &&
        financialDomainResult.status === "fulfilled" &&
        financialDomainResult.value
      ) {
        const hydrated = this.hydrateFinancialCaches({
          cache,
          userId: params.userId,
          financialDomain: financialDomainResult.value,
        });
        result.financialWarmed = hydrated.financialWarmed;
        symbols = hydrated.symbols;
      }

      if (shouldWarmDashboardPicks && symbols.length > 0) {
        const picksSymbolsKey = toSymbolsKey(symbols);
        const picksCacheKey = CACHE_KEYS.KAI_DASHBOARD_PROFILE_PICKS(
          params.userId,
          picksSymbolsKey,
          3,
        );
        result.dashboardPicksWarmed = Boolean(cache.get(picksCacheKey));
      } else if (shouldWarmDashboardPicks) {
        result.dashboardPicksWarmed = true;
      }

      if (shouldWarmMarket) {
        const symbolsKey = toSymbolsKey(symbols);
        const preferredCacheKey = CACHE_KEYS.KAI_MARKET_HOME(
          params.userId,
          symbolsKey,
          7,
          activePickSource,
        );
        const defaultCacheKey = CACHE_KEYS.KAI_MARKET_HOME(
          params.userId,
          "default",
          7,
          activePickSource,
        );
        result.kaiMarketWarmed = Boolean(
          cache.get(preferredCacheKey) || cache.get(defaultCacheKey),
        );
      }

      // VaultProvider owns the one idle PKM upgrade kickoff for a newly opened
      // vault. Warm orchestration can be invoked again by route/cache refreshes,
      // so it must not independently start the same long-running upgrade or
      // repeat its completion notice.
      // Provision the One Location recipient key for every user on every unlock,
      // regardless of which route they unlocked on, so receiving/requesting
      // location never requires visiting the One Location page first.
      // Same rationale for the marketplace: every user auto-publishes a recipient
      // key on unlock so a seller can deliver a slice to them at approve time.
      this.queueMarketplaceRecipientKeyBootstrap({
        userId: params.userId,
        vaultOwnerToken: params.vaultOwnerToken,
      });
      // Deliver any slices an agent approved without a browser to seal.
      this.queueMarketplaceDeliverySweep({
        userId: params.userId,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
      });
      // Written answers are fulfilled only by the owner's explicit action.
      this.queueVaultPlaidRefresh({
        userId: params.userId,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
      });
      if (warmPriority === "consents") {
        this.queueConsentExportRefresh(params);
      }

      result.agentContextWarmed = await agentWarmup;
      if (warmPriority === "chat" && !isVaultSessionEpochCurrent(vaultEpoch)) {
        AppBackgroundTaskService.dismissTask(taskId);
        return result;
      }

      const durationMs = Math.max(0, Math.round(nowMs() - startedAtMs));
      trackEvent("startup_readiness_warmup_completed", {
        result: "success",
        warm_priority: warmPriority,
        duration_ms: durationMs,
        duration_ms_bucket: toDurationBucket(durationMs),
        onboarding_synced: result.onboardingSynced,
        metadata_warmed: result.metadataWarmed,
        financial_warmed: result.financialWarmed,
        kai_market_warmed: result.kaiMarketWarmed,
        dashboard_picks_warmed: result.dashboardPicksWarmed,
        consents_warmed: result.consentsWarmed,
        vault_status_warmed: result.vaultStatusWarmed,
        agent_context_warmed: result.agentContextWarmed,
      });
      AppBackgroundTaskService.completeTask(
        taskId,
        "Background activity is up to date.",
        {
          routePath: params.routePath || null,
          warmPriority,
          statusItems,
          result,
        },
      );
      return result;
    } catch (error) {
      const durationMs = Math.max(0, Math.round(nowMs() - startedAtMs));
      trackEvent("startup_readiness_warmup_completed", {
        result: "error",
        warm_priority: warmPriority,
        duration_ms: durationMs,
        duration_ms_bucket: toDurationBucket(durationMs),
        onboarding_synced: false,
        metadata_warmed: false,
        financial_warmed: false,
        kai_market_warmed: false,
        dashboard_picks_warmed: false,
        consents_warmed: false,
        vault_status_warmed: false,
        agent_context_warmed: false,
      });
      AppBackgroundTaskService.failTask(
        taskId,
        "We could not finish getting your workspace ready.",
        "Background activity needs attention.",
        {
          routePath: params.routePath || null,
          warmPriority,
          statusItems,
        },
      );
      throw error;
    }
  }

  private static hydrateFinancialCaches(params: {
    cache: CacheService;
    userId: string;
    financialDomain: Record<string, unknown> | null;
  }): { financialWarmed: boolean; symbols: string[] } {
    const financialRaw = params.financialDomain;
    if (
      !financialRaw ||
      typeof financialRaw !== "object" ||
      Array.isArray(financialRaw)
    ) {
      return { financialWarmed: false, symbols: [] };
    }

    const financial = financialRaw as Record<string, unknown>;
    const normalized = normalizeStoredPortfolio(financial, { preserveEntries: true });
    CacheSyncService.onPortfolioUpserted(params.userId, normalized, {
      invalidateMetadata: false,
    });
    KaiFinancialResourceService.primeFromFinancialDomain({
      userId: params.userId,
      financialDomain: financial,
      cacheTier: "memory",
      source: "network",
    });

    const profileCandidate = financial.profile;
    if (
      profileCandidate &&
      typeof profileCandidate === "object" &&
      !Array.isArray(profileCandidate)
    ) {
      params.cache.set(
        CACHE_KEYS.KAI_PROFILE(params.userId),
        profileCandidate,
        WARM_CACHE_TTL_MS,
      );
    }

    return {
      financialWarmed: true,
      symbols: deriveTrackedSymbols(normalized as Record<string, unknown>),
    };
  }
}
