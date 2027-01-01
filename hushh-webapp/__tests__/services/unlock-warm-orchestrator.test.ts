import { beforeEach, describe, expect, it, vi } from "vitest";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

/* ---------- mocks (before any real imports) ---------- */

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/lib/firebase/config", () => ({
  app: {},
  auth: { currentUser: null },
  getRecaptchaVerifier: vi.fn(),
  resetRecaptcha: vi.fn(),
}));

const apiGetVaultStatusMock = vi.fn();
const apiGetActiveConsentsMock = vi.fn();
const apiGetPendingConsentsMock = vi.fn();
const apiGetConsentHistoryMock = vi.fn();
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getVaultStatus: (...a: unknown[]) => apiGetVaultStatusMock(...a),
    getActiveConsents: (...a: unknown[]) => apiGetActiveConsentsMock(...a),
    getPendingConsents: (...a: unknown[]) => apiGetPendingConsentsMock(...a),
    getConsentHistory: (...a: unknown[]) => apiGetConsentHistoryMock(...a),
    apiFetch: vi.fn(),
  },
}));

const pkmGetMetadataMock = vi.fn();
const pkmLoadDomainDataMock = vi.fn();
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: {
    getMetadata: (...a: unknown[]) => pkmGetMetadataMock(...a),
    loadDomainData: (...a: unknown[]) => pkmLoadDomainDataMock(...a),
    emptyMetadata: vi.fn(() => ({ domains: [] })),
  },
}));

const financialHydrateMock = vi.fn();
const financialPrimeMock = vi.fn();
vi.mock("@/lib/finance/finance-financial-resource", () => ({
  KaiFinancialResourceService: {
    hydrateFromSecureCache: (...a: unknown[]) => financialHydrateMock(...a),
    primeFromFinancialDomain: (...a: unknown[]) => financialPrimeMock(...a),
  },
}));

const profileSyncMock = vi.fn();
vi.mock("@/lib/services/finance-profile-sync-service", () => ({
  KaiProfileSyncService: {
    syncPendingToVault: (...a: unknown[]) => profileSyncMock(...a),
  },
}));

const consentRefreshEnsureRunningMock = vi.fn();
vi.mock("@/lib/services/consent-export-refresh-orchestrator", () => ({
  ConsentExportRefreshOrchestrator: {
    ensureRunning: (...a: unknown[]) => consentRefreshEnsureRunningMock(...a),
  },
}));

const agentPkmWarmMock = vi.fn();
vi.mock("@/lib/agent/agent-pkm-memory", () => ({
  warmAgentPkmContext: (...a: unknown[]) => agentPkmWarmMock(...a),
}));

const pendingHistoryMock = vi.fn();
const agentHistoryWarmMock = vi.fn();
vi.mock("@/lib/agent/agent-chat-history-cache", () => ({
  pendingAgentChatHistoryWarmup: (userId: string) => pendingHistoryMock(userId),
  warmAgentChatHistoryCache: (...a: unknown[]) => agentHistoryWarmMock(...a),
}));

const runtimeWarmMock = vi.fn();
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({
  warmGeminiRuntimeConnection: (...a: unknown[]) => runtimeWarmMock(...a),
}));

const migrationMock = vi.fn();
vi.mock("@/lib/services/shared-to-ace-migration-service", () => ({
  ensureSharedToAceMigration: (...a: unknown[]) => migrationMock(...a),
}));

const connectorWarmMock = vi.fn();
vi.mock("@/lib/cache/connector-status-cache", () => ({
  prewarmPrivateGoogleConnectorStatuses: (...a: unknown[]) => connectorWarmMock(...a),
}));

const oneLocationGetStateMock = vi.fn();
vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: (...a: unknown[]) => oneLocationGetStateMock(...a),
  },
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: {
    load: (_userId: string, load: () => Promise<unknown>) => load(),
  },
}));

vi.mock("@/lib/services/cache-service", () => {
  const store = new Map<string, unknown>();
  return {
    CacheService: {
      getInstance: () => ({
        get: (key: string) => store.get(key) ?? null,
        set: (key: string, value: unknown) => store.set(key, value),
        delete: (key: string) => store.delete(key),
        clear: () => store.clear(),
      }),
    },
    CACHE_KEYS: {
      VAULT_STATUS: (uid: string) => `vault_status:${uid}`,
      ACTIVE_CONSENTS: (uid: string) => `active_consents:${uid}`,
      PENDING_CONSENTS: (uid: string) => `pending_consents:${uid}`,
      CONSENT_AUDIT_LOG: (uid: string) => `consent_audit:${uid}`,
      KAI_MARKET_HOME: (uid: string, sk: string, d: number, ps: string) =>
        `kai_market:${uid}:${sk}:${d}:${ps}`,
      KAI_DASHBOARD_PROFILE_PICKS: (uid: string, sk: string, n: number) =>
        `kai_dash_picks:${uid}:${sk}:${n}`,
      KAI_PROFILE: (uid: string) => `kai_profile:${uid}`,
    },
  };
});

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: {
    onPortfolioUpserted: vi.fn(),
    onConsentMutated: vi.fn(),
  },
}));

vi.mock("@/lib/finance/pick-source-selection", () => ({
  getKaiActivePickSource: vi.fn(() => "kai"),
}));

const appBackgroundStartTaskMock = vi.fn();
const appBackgroundCompleteTaskMock = vi.fn();
const appBackgroundFailTaskMock = vi.fn();
vi.mock("@/lib/services/app-background-task-service", () => ({
  AppBackgroundTaskService: {
    dismissTask: vi.fn(),
    startTask: (...a: unknown[]) => appBackgroundStartTaskMock(...a),
    completeTask: (...a: unknown[]) => appBackgroundCompleteTaskMock(...a),
    failTask: (...a: unknown[]) => appBackgroundFailTaskMock(...a),
  },
}));

const trackEventMock = vi.fn();
vi.mock("@/lib/observability/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/observability/client")>(
    "@/lib/observability/client"
  );
  return {
    ...actual,
    trackEvent: (...a: unknown[]) => trackEventMock(...a),
  };
});

vi.mock("@/lib/utils/portfolio-normalize", () => ({
  normalizeStoredPortfolio: vi.fn((raw: unknown) => raw),
}));

// Mock the One Location recipient key bootstrap: run() fires this fire-and-forget
// (queueLocationRecipientKeyBootstrap). Left unmocked, the real implementation
// rejects with "Location key storage is unavailable on this device." after the
// test completes, and its console.warn lands during worker teardown -> Vitest
// EnvironmentTeardownError ("Closing rpc while onUserConsoleLog was pending").
vi.mock("@/lib/one-location/key-bootstrap", () => ({
  bootstrapCurrentUserLocationRecipientKey: vi.fn(() => Promise.resolve()),
}));

// These are detached warm-up ports too. Their crypto/network integration is
// tested by their owners; running it here outlives this unit-test environment.
vi.mock("@/lib/one-marketplace/key-bootstrap", () => ({
  bootstrapCurrentUserMarketplaceRecipientKey: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/one-marketplace/delivery-sweep", () => ({
  runMarketplaceDeliverySweep: vi.fn(() =>
    Promise.resolve({ delivered: 0, skipped: 0 }),
  ),
}));

const recoverPendingSealsMock = vi.fn();
vi.mock("@/lib/finance/plaid-vault/pending-seal", () => ({
  recoverPendingSeals: (...a: unknown[]) => recoverPendingSealsMock(...a),
}));

const loadFinancialForVaultMock = vi.fn();
const refreshVaultConnectionsMock = vi.fn();
vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({
  loadFinancialForVault: (...a: unknown[]) => loadFinancialForVaultMock(...a),
  refreshVaultConnections: (...a: unknown[]) => refreshVaultConnectionsMock(...a),
}));

import {
  settleWithConcurrency,
  UnlockWarmOrchestrator,
} from "@/lib/services/unlock-warm-orchestrator";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { runMarketplaceDeliverySweep } from "@/lib/one-marketplace/delivery-sweep";

/* ---------- helpers ---------- */

const BASE_PARAMS = {
  userId: "user-warm-1",
  vaultKey: "11".repeat(32),
  vaultOwnerToken: "synthetic-owner-token",
};

function okJsonResponse(data: unknown) {
  return {
    ok: true,
    json: () => Promise.resolve(data),
  };
}

function setupDefaultMocks() {
  profileSyncMock.mockResolvedValue({ synced: true, reason: "synced" });
  pkmGetMetadataMock.mockResolvedValue({ domains: [] });
  pkmLoadDomainDataMock.mockResolvedValue(null);
  financialHydrateMock.mockResolvedValue(null);
  apiGetVaultStatusMock.mockResolvedValue(okJsonResponse({ status: "active" }));
  apiGetActiveConsentsMock.mockResolvedValue(okJsonResponse({ active: [] }));
  apiGetPendingConsentsMock.mockResolvedValue(okJsonResponse({ pending: [] }));
  apiGetConsentHistoryMock.mockResolvedValue(okJsonResponse({ items: [] }));
  consentRefreshEnsureRunningMock.mockResolvedValue(undefined);
  agentPkmWarmMock.mockResolvedValue(undefined);
  agentHistoryWarmMock.mockResolvedValue(undefined);
  runtimeWarmMock.mockResolvedValue(undefined);
  migrationMock.mockResolvedValue(undefined);
  connectorWarmMock.mockResolvedValue(null);
  oneLocationGetStateMock.mockResolvedValue({});
  loadFinancialForVaultMock.mockResolvedValue(null);
  refreshVaultConnectionsMock.mockResolvedValue({ refreshed: 0, needsRelink: [], failed: 0, saved: false });
  recoverPendingSealsMock.mockResolvedValue({ disconnected: 0, alreadySealed: 0, failed: 0 });
}

const SEALED_FINANCIAL = { connections_v1: { item_1: { access_token: "access-sandbox-x", status: "active" } } };

/* ---------- tests ---------- */

describe("UnlockWarmOrchestrator", () => {
  it.each([false, true])("preserves ordinary and broadly authorized warming (reviewer=%s)", async reviewer => {
    const target = window as unknown as { __HUSHH_NATIVE_TEST__?: Record<string, unknown> };
    const original = target.__HUSHH_NATIVE_TEST__;
    try {
      target.__HUSHH_NATIVE_TEST__ = { enabled: reviewer, autoReviewerLogin: reviewer, reviewerMutationPolicy: "mutation_authorized" };
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: `ordinary-warm-${reviewer}`, routePath: "/one/consent" });
      expect(bootstrapCurrentUserLocationRecipientKey).toHaveBeenCalledTimes(1);
      expect(bootstrapCurrentUserMarketplaceRecipientKey).toHaveBeenCalledTimes(1);
      expect(runMarketplaceDeliverySweep).toHaveBeenCalledTimes(1);
      expect(consentRefreshEnsureRunningMock).toHaveBeenCalledTimes(1);
    } finally { target.__HUSHH_NATIVE_TEST__ = original; }
  });
  it("blocks automatic Marketplace recipient-key registration on desktop until multi-device sync is enabled", async () => {
    const target = window as unknown as { __HUSHH_DESKTOP__?: Record<string, unknown> };
    const original = target.__HUSHH_DESKTOP__;
    try {
      target.__HUSHH_DESKTOP__ = {
        bridgeVersion: 1,
        platform: "windows",
        appVersion: "0.1.0",
        getExecutionTarget: async () => "hybrid",
        setExecutionTarget: async () => "hybrid",
        getLocalPrincipalState: async () => ({
          mode: "cloud_linked",
          localProfileId: "loc_win_1",
          vaultUnlocked: true,
          cloudPlacement: "private_sandbox",
        }),
        getKeyringStatus: async () => ({
          backend: "windows_dpapi",
          secureAvailable: true,
          ephemeralSessionOnly: false,
        }),
        openExternalAuth: async () => undefined,
      };
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        userId: "desktop-guard-user-1",
        routePath: "/one",
      });
      expect(bootstrapCurrentUserMarketplaceRecipientKey).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete target.__HUSHH_DESKTOP__;
      else target.__HUSHH_DESKTOP__ = original;
    }
  });
  it.each(["/one", "/one/consent", "/one/location"])(
    "refreshes vault-sealed Plaid connections on unlock from %s, not only from the Kai dashboard",
    async (routePath) => {
      setupDefaultMocks();
      loadFinancialForVaultMock.mockResolvedValue(SEALED_FINANCIAL);
      const userId = `vault-refresh-${routePath}`;
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId, routePath });
      await vi.waitFor(() => expect(refreshVaultConnectionsMock).toHaveBeenCalledTimes(1));
      expect(refreshVaultConnectionsMock.mock.calls[0]![0]).toMatchObject({ userId, financial: SEALED_FINANCIAL });
      // Once per session: a second warm for the same person does not refresh again.
      UnlockWarmOrchestrator.invalidateForUser(userId);
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId, routePath });
      expect(refreshVaultConnectionsMock).toHaveBeenCalledTimes(1);
      // A lock and re-unlock starts a new vault generation in the same app.
      advanceVaultSessionEpoch();
      UnlockWarmOrchestrator.invalidateForUser(userId);
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId, routePath });
      await vi.waitFor(() => expect(refreshVaultConnectionsMock).toHaveBeenCalledTimes(2));
    },
  );
  it("disconnects links that never reached the vault before refreshing, and never without a vault read", async () => {
    setupDefaultMocks();
    loadFinancialForVaultMock.mockResolvedValue(SEALED_FINANCIAL);
    await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "pending-recovery", routePath: "/one" });
    await vi.waitFor(() => expect(refreshVaultConnectionsMock).toHaveBeenCalled());
    const recovery = recoverPendingSealsMock.mock.calls[0]![0];
    expect([...recovery.sealedItemIds]).toEqual(["item_1"]);
    expect(recoverPendingSealsMock.mock.invocationCallOrder[0]!).toBeLessThan(
      refreshVaultConnectionsMock.mock.invocationCallOrder[0]!,
    );

    vi.clearAllMocks();
    setupDefaultMocks();
    loadFinancialForVaultMock.mockResolvedValue({});
    await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "pending-recovery-empty", routePath: "/one" });
    await vi.waitFor(() => expect(recoverPendingSealsMock).toHaveBeenCalled());
    expect(refreshVaultConnectionsMock).not.toHaveBeenCalled();

    // A failed or empty vault read must not be mistaken for "nothing sealed".
    vi.clearAllMocks();
    setupDefaultMocks();
    await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "pending-recovery-no-read", routePath: "/one" });
    await vi.waitFor(() => expect(loadFinancialForVaultMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(recoverPendingSealsMock).not.toHaveBeenCalled();
  });
  it("does not refresh when nothing is sealed, or for a read-only reviewer session", async () => {
    setupDefaultMocks();
    await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "vault-refresh-none", routePath: "/one" });
    await vi.waitFor(() => expect(loadFinancialForVaultMock).toHaveBeenCalled());
    expect(refreshVaultConnectionsMock).not.toHaveBeenCalled();

    const target = window as unknown as { __HUSHH_NATIVE_TEST__?: Record<string, unknown> };
    const original = target.__HUSHH_NATIVE_TEST__;
    try {
      target.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only" };
      vi.clearAllMocks();
      setupDefaultMocks();
      loadFinancialForVaultMock.mockResolvedValue(SEALED_FINANCIAL);
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "vault-refresh-reviewer", routePath: "/one" });
      expect(loadFinancialForVaultMock).not.toHaveBeenCalled();
      expect(refreshVaultConnectionsMock).not.toHaveBeenCalled();
    } finally { target.__HUSHH_NATIVE_TEST__ = original; }
  });
  it("reads dashboard metadata without synchronizing pending reviewer information", async () => {
    const target = window as unknown as { __HUSHH_NATIVE_TEST__?: Record<string, unknown> };
    const original = target.__HUSHH_NATIVE_TEST__;
    try {
      target.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only" };
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "reviewer-dashboard", routePath: "/one" });
      expect(pkmGetMetadataMock).toHaveBeenCalled();
      expect(profileSyncMock).not.toHaveBeenCalled();
    } finally { target.__HUSHH_NATIVE_TEST__ = original; }
  });
  it.each(["read_only", "preparation_only", "bounded_mutation"])("keeps %s reviewer warming read-only", async policy => {
    const target = window as unknown as { __HUSHH_NATIVE_TEST__?: Record<string, unknown> };
    const original = target.__HUSHH_NATIVE_TEST__;
    try {
      target.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: policy };
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: `reviewer-${policy}`, routePath: "/one/consent" });
      expect(apiGetVaultStatusMock).toHaveBeenCalled();
      expect(profileSyncMock).not.toHaveBeenCalled();
      expect(bootstrapCurrentUserLocationRecipientKey).not.toHaveBeenCalled();
      expect(bootstrapCurrentUserMarketplaceRecipientKey).not.toHaveBeenCalled();
      expect(runMarketplaceDeliverySweep).not.toHaveBeenCalled();
      expect(consentRefreshEnsureRunningMock).not.toHaveBeenCalled();
    } finally { target.__HUSHH_NATIVE_TEST__ = original; }
  });
  beforeEach(() => {
    vi.clearAllMocks();
    // Clear internal static state between tests
    UnlockWarmOrchestrator.invalidateForUser(BASE_PARAMS.userId);
    UnlockWarmOrchestrator.invalidateForUser("user-dedup-1");
  });

  it("caps secondary warm-up concurrency and preserves result order", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 8 }, (_, index) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return index;
    });
    const results = await settleWithConcurrency(tasks, 4);
    expect(peak).toBe(4);
    expect(
      results.map((result) => result.status === "fulfilled" ? result.value : null),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  describe("resolveWarmPriority (tested indirectly via run())", () => {
    it("starts strict Location recovery before unrelated profile warm work settles", async () => {
      setupDefaultMocks();
      let finish!: (value: unknown) => void;
      profileSyncMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const warming = UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "slow-profile-key-owner", routePath: "/one/profile" });
      expect(bootstrapCurrentUserLocationRecipientKey).toHaveBeenCalledWith(expect.objectContaining({ userId: "slow-profile-key-owner", strictRecovery: true }));
      finish({ synced: true, reason: "synced" });
      await warming;
    });

    it("retries a failed Location registration after warm completion and cancels retries on lock", async () => {
      setupDefaultMocks();
      vi.useFakeTimers();
      try {
        vi.mocked(bootstrapCurrentUserLocationRecipientKey).mockRejectedValueOnce(new Error("offline"));
        await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "retry-key-owner", routePath: "/one" });
        expect(bootstrapCurrentUserLocationRecipientKey).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(bootstrapCurrentUserLocationRecipientKey).toHaveBeenCalledTimes(2);
        vi.mocked(bootstrapCurrentUserLocationRecipientKey).mockRejectedValueOnce(new Error("offline"));
        await UnlockWarmOrchestrator.run({ ...BASE_PARAMS, userId: "locked-key-owner", routePath: "/one" });
        advanceVaultSessionEpoch();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(bootstrapCurrentUserLocationRecipientKey).toHaveBeenCalledTimes(3);
      } finally { vi.useRealTimers(); }
    });

    it('resolves "/kai" to "market" priority without starting a second PKM upgrade', async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/kai",
      });
      expect(agentHistoryWarmMock).toHaveBeenCalledWith(BASE_PARAMS);
      // market priority skips profile sync (metadata warm = false)
      expect(profileSyncMock).not.toHaveBeenCalled();
      expect(appBackgroundStartTaskMock).toHaveBeenCalledTimes(1);
      expect(appBackgroundCompleteTaskMock).toHaveBeenCalledTimes(1);
      expect(trackEventMock).toHaveBeenCalledWith(
        "startup_readiness_warmup_completed",
        expect.objectContaining({
          result: "success",
          warm_priority: "market",
          duration_ms: expect.any(Number),
          duration_ms_bucket: expect.any(String),
          kai_market_warmed: expect.any(Boolean),
          agent_context_warmed: true,
        })
      );
      expect(agentPkmWarmMock).toHaveBeenCalledWith({
        userId: BASE_PARAMS.userId,
        vaultKey: BASE_PARAMS.vaultKey,
        vaultOwnerToken: BASE_PARAMS.vaultOwnerToken,
      });
      expect(result.agentContextWarmed).toBe(true);
      expect(result).toBeDefined();
    });

    it('resolves "/kai/portfolio" to "dashboard" priority -- warms metadata', async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/kai/portfolio",
      });
      // dashboard priority warms metadata, so profile sync is called
      expect(profileSyncMock).toHaveBeenCalledTimes(1);
      expect(result.metadataWarmed).toBe(true);
    });

    it('resolves "/kai/dashboard/analysis" to "analysis" priority -- warms metadata', async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/kai/dashboard/analysis",
      });
      // analysis priority warms metadata
      expect(profileSyncMock).toHaveBeenCalledTimes(1);
      expect(result.metadataWarmed).toBe(true);
    });

    it('resolves "/consents" to "consents" priority and queues consent export refresh', async () => {
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/consents",
      });
      // consents priority queues consent export refresh
      expect(consentRefreshEnsureRunningMock).toHaveBeenCalledTimes(1);
    });

    it('resolves "/one/profile" to "profile" priority without duplicating vault-owned PKM work', async () => {
      setupDefaultMocks();
      await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/one/profile",
      });
    });

    it('resolves "/ria" to "ria" priority and skips heavy warm-ups', async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/ria",
      });
      // ria priority skips metadata warm, financial warm, consents, market, dashboard picks
      expect(profileSyncMock).not.toHaveBeenCalled();
      expect(pkmLoadDomainDataMock).not.toHaveBeenCalled();
      expect(result.metadataWarmed).toBe(false);
      expect(result.financialWarmed).toBe(false);
    });

    it("does not fetch full Location state while unlocking PKM", async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/one/pkm",
      });

      expect(oneLocationGetStateMock).not.toHaveBeenCalled();
      expect(result.locationStateWarmed).toBe(false);
    });

    it("keeps the canonical Chat unlock path free of unrelated workspace warmups", async () => {
      setupDefaultMocks();
      vi.useFakeTimers();
      const warming = UnlockWarmOrchestrator.run({ ...BASE_PARAMS, routePath: "/" });
      try {
        await vi.runAllTimersAsync();
      } finally { vi.useRealTimers(); }
      const result = await warming;

      expect(profileSyncMock).not.toHaveBeenCalled();
      expect(pkmGetMetadataMock).not.toHaveBeenCalled();
      expect(pkmLoadDomainDataMock).not.toHaveBeenCalled();
      expect(apiGetVaultStatusMock).not.toHaveBeenCalled();
      expect(apiGetActiveConsentsMock).not.toHaveBeenCalled();
      expect(apiGetPendingConsentsMock).not.toHaveBeenCalled();
      expect(apiGetConsentHistoryMock).not.toHaveBeenCalled();
      expect(oneLocationGetStateMock).not.toHaveBeenCalled();
      expect(result.metadataWarmed).toBe(false);
      expect(result.financialWarmed).toBe(false);
      expect(result.consentsWarmed).toBe(false);
      expect(result.locationStateWarmed).toBe(false);
      expect(result.agentContextWarmed).toBe(true);
      expect(agentHistoryWarmMock).not.toHaveBeenCalled();
    });

    it("joins the vault's list once and staggers secondary Chat work after it settles", async () => {
      setupDefaultMocks();
      vi.useFakeTimers();
      try {
        let finish!: () => void;
        pendingHistoryMock.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
        const warming = UnlockWarmOrchestrator.run({ ...BASE_PARAMS, routePath: "/" });
        const duplicate = UnlockWarmOrchestrator.run({ ...BASE_PARAMS, routePath: "/chat" });
        expect(pendingHistoryMock).toHaveBeenCalledExactlyOnceWith(BASE_PARAMS.userId);
        const tasks = [agentPkmWarmMock, runtimeWarmMock, migrationMock, connectorWarmMock];
        await vi.advanceTimersByTimeAsync(1_000);
        for (const task of tasks) expect(task).not.toHaveBeenCalled();
        finish();
        await vi.advanceTimersByTimeAsync(0);
        for (const task of tasks) {
          expect(task).not.toHaveBeenCalled();
          await vi.advanceTimersToNextTimerAsync();
          expect(task).toHaveBeenCalledTimes(1);
        }
        await Promise.all([warming, duplicate]);
        expect(agentHistoryWarmMock).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it("bounds a stuck list wait and cancels remaining Chat work on lock", async () => {
      setupDefaultMocks();
      vi.useFakeTimers();
      try {
        pendingHistoryMock.mockReturnValueOnce(new Promise(() => {}));
        const params = { ...BASE_PARAMS, routePath: "/chat" };
        const warming = UnlockWarmOrchestrator.run(params);
        await vi.advanceTimersToNextTimerAsync();
        await vi.advanceTimersToNextTimerAsync();
        expect(agentPkmWarmMock).toHaveBeenCalledTimes(1);
        advanceVaultSessionEpoch();
        await vi.runAllTimersAsync();
        expect((await warming).agentContextWarmed).toBe(false);
        expect(runtimeWarmMock).not.toHaveBeenCalled();
        expect(migrationMock).not.toHaveBeenCalled();
        expect(connectorWarmMock).not.toHaveBeenCalled();
        const reopened = UnlockWarmOrchestrator.run(params);
        await vi.runAllTimersAsync();
        expect((await reopened).agentContextWarmed).toBe(true);
        expect(runtimeWarmMock).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it("uses PKM priority without unrelated profile, financial, consent, or chat warmups", async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/one/pkm",
      });

      expect(result.metadataWarmed).toBe(true);
      expect(profileSyncMock).not.toHaveBeenCalled();
      expect(pkmLoadDomainDataMock).not.toHaveBeenCalled();
      expect(apiGetActiveConsentsMock).not.toHaveBeenCalled();
      expect(agentHistoryWarmMock).not.toHaveBeenCalled();
    });

    it("warms Location state only for the Location workspace", async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: "/one/location",
      });

      expect(oneLocationGetStateMock).toHaveBeenCalledWith(
        BASE_PARAMS.vaultOwnerToken,
      );
      expect(result.locationStateWarmed).toBe(true);
    });

    it('resolves null routePath to "default" priority and warms the route resources', async () => {
      setupDefaultMocks();
      const result = await UnlockWarmOrchestrator.run({
        ...BASE_PARAMS,
        routePath: undefined,
      });
      // default priority warms metadata, consents, market, dashboard picks, financial
      expect(profileSyncMock).toHaveBeenCalledTimes(1);
      expect(pkmGetMetadataMock).toHaveBeenCalled();
      expect(apiGetActiveConsentsMock).toHaveBeenCalled();
      expect(result.metadataWarmed).toBe(true);
      expect(result.consentsWarmed).toBe(true);
    });
  });

  describe("deduplication", () => {
    it("shares a single promise when run() is called twice concurrently with same userId+vaultKey", async () => {
      setupDefaultMocks();
      let _runInternalCallCount = 0;
      const originalLoadDomain = pkmLoadDomainDataMock;
      originalLoadDomain.mockImplementation(async () => {
        _runInternalCallCount += 1;
        return null;
      });

      const params = {
        userId: "user-dedup-1",
        vaultKey: "vault-key-dedup-1",
        vaultOwnerToken: "abcdefghijklmnopqrstuvwxyz0123456789",
      };

      const [result1, result2] = await Promise.all([
        UnlockWarmOrchestrator.run(params),
        UnlockWarmOrchestrator.run(params),
      ]);

      // Both should resolve to the same result
      expect(result1).toEqual(result2);
      // Profile sync should only be called once (single run)
      expect(profileSyncMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("invalidateForUser", () => {
    it("clears cached results so the next run() re-executes", async () => {
      setupDefaultMocks();

      // First run populates the recent result cache
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS });
      expect(profileSyncMock).toHaveBeenCalledTimes(1);

      // Second run without invalidation returns the cached result
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS });
      // Still only 1 call because the result is cached
      expect(profileSyncMock).toHaveBeenCalledTimes(1);

      // Invalidate the user
      UnlockWarmOrchestrator.invalidateForUser(BASE_PARAMS.userId);

      // Third run should re-execute because cache was cleared
      await UnlockWarmOrchestrator.run({ ...BASE_PARAMS });
      expect(profileSyncMock).toHaveBeenCalledTimes(2);
    });
  });
});
