import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { webcrypto } from "node:crypto";
import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { EmailDraftCard } from "@/components/agent/email-draft-card";
import { createSourceBoundEmailReply, mailHandoffCard } from "@/lib/chat/email-draft-review";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import * as productActivity from "@/lib/observability/product-activity-client";

const mocks = vi.hoisted(() => {
  const receiptScan = vi.fn();
  return {
    routerPush: vi.fn(),
    navigateToAgentChat: vi.fn(),
    useAuth: vi.fn(),
    useGmailConnectorStatus: vi.fn(),
    captureProductAttempt: vi.fn(),
    toast: {
      success: vi.fn(),
      error: vi.fn(),
      message: vi.fn(),
      info: vi.fn(),
      promise: vi.fn(
        (promise: Promise<unknown> | (() => Promise<unknown>)) => ({
          unwrap: () => (typeof promise === "function" ? promise() : promise),
        }),
      ),
    },
    gmailReceiptsService: {
      // Keep the compatibility name bound to the same mock while older
      // assertions in this broad page suite migrate to the live scan name.
      listReceipts: receiptScan,
      getSavedHistory: vi.fn(),
      scanReceipts: receiptScan,
      getReceiptDetail: vi.fn(),
      listNudges: vi.fn(),
      startConnect: vi.fn(),
      startNativeConnect: vi.fn(),
      completeNativeConnect: vi.fn(),
      recordConsentFailure: vi.fn(),
      syncNow: vi.fn(),
    },
    hushhAuth: {
      connectGmail: vi.fn(),
    },
    preVaultUserStateService: {
      bootstrapState: vi.fn(),
      syncOnboardingJourney: vi.fn(),
      isSetupResolved: vi.fn(),
    },
    gmailOAuthPopup: {
      attempt: {
        version: 1 as const,
        attemptId: "gmail-popup-test",
        startedAt: 1,
        ownerId: "user-123",
      },
      popup: {
        closed: false,
        close: vi.fn(),
        sessionStorage: {
          setItem: vi.fn(),
          removeItem: vi.fn(),
        },
      },
      create: vi.fn(),
      open: vi.fn(),
      navigate: vi.fn(),
      persist: vi.fn(() => true),
      clear: vi.fn(),
      consumeStoredSettlement: vi.fn(() => null),
    },
    assignWindowLocation: vi.fn(),
    capacitor: {
      isNativePlatform: vi.fn(),
    },
    pkmDomainResourceService: {
      prepareDomainWriteContext: vi.fn(),
    },
    pkmWriteCoordinator: {
      savePreparedDomain: vi.fn(),
    },
    receiptMemorySave: {
      saveReceiptCanonicalIndexToMemory: vi.fn(),
    },
    personalKnowledgeModelService: {
      validatePreparedDomainStore: vi.fn(),
    },
    receiptMemoryPkm: {
      buildShoppingReceiptMemoryPreparedDomain: vi.fn(),
      hasMatchingReceiptMemoryProvenance: vi.fn(),
    },
    useVault: vi.fn(),
    mailBrief: vi.fn(),
    prepareMailReply: vi.fn(),
    openMailMessage: vi.fn(),
  };
});

const briefPart = <T,>(data: T | null) => ({
  status: data ? ("ready" as const) : ("idle" as const),
  data,
  error: null,
  refreshing: false,
  fetchedAt: data ? 1_000 : 0,
});
const briefState = (over: { attention?: unknown[]; updates?: unknown[]; completed?: unknown[] } = {}) => ({
  brief: briefPart({
    account: "google-sub-1",
    generatedAt: "2026-11-26T09:00:00.000Z",
    coverage: { messages: 0, windowDays: 21, mayBePartial: false },
    attention: over.attention ?? [],
    updates: over.updates ?? [],
  }),
  completed: briefPart({ account: "google-sub-1", items: over.completed ?? [] }),
  refresh: vi.fn(),
});

let gmailView: ReturnType<typeof buildGmailView>;
let activityAttempts: { actionId: string; ownerId: string; started: ReturnType<typeof vi.fn>; settled: ReturnType<typeof vi.fn> }[] = [];

vi.mock("@/lib/mail/use-mail-brief", () => ({ useMailBrief: mocks.mailBrief, clearMailBriefMemory: vi.fn() }));
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  prepareMailReply: mocks.prepareMailReply,
  openMailMessage: mocks.openMailMessage,
}));
vi.mock("@/lib/services/email-delivery-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/email-delivery-service")>()),
  EmailDeliveryService: {
    draft: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    sendStatus: vi.fn(),
    saveGmailDraft: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  usePathname: () => "/one/profile/receipts",
}));

vi.mock("@/lib/navigation/agent-navigation", () => ({
  navigateToAgentChat: mocks.navigateToAgentChat,
}));

vi.mock("sonner", () => ({
  toast: mocks.toast,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: mocks.useAuth,
}));

vi.mock("@/lib/profile/gmail-connector-store", () => ({
  useGmailConnectorStatus: mocks.useGmailConnectorStatus,
}));

vi.mock("@/lib/services/private-agent-specialist-chat", () => ({
  ownerContentIsPrivate: async () => false,
}));

vi.mock("@/lib/services/gmail-receipts-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/services/gmail-receipts-service")>();
  return {
    GmailReceiptsService: mocks.gmailReceiptsService,
    GmailReceiptRequestError: actual.GmailReceiptRequestError,
    isRetryableReceiptScanPageError: actual.isRetryableReceiptScanPageError,
    isReceiptScanContinuationExpiredError: actual.isReceiptScanContinuationExpiredError,
    isReceiptConnectionLostError: actual.isReceiptConnectionLostError,
    isReceiptScanInProgressError: (error: unknown) =>
      Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: unknown }).code === "GMAIL_RECEIPT_SCAN_IN_PROGRESS",
      ),
  };
});

vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: mocks.preVaultUserStateService,
}));

vi.mock("@/lib/capacitor", () => ({
  HushhAuth: mocks.hushhAuth,
}));

vi.mock("@/components/app-ui/app-page-shell", () => ({
  AppPageShell: ({
    children,
    nativeTest,
  }: {
    children: React.ReactNode;
    nativeTest?: {
      dataState?: string;
      errorCode?: string | null;
      errorMessage?: string | null;
    };
  }) => (
    <div
      data-native-data-state={nativeTest?.dataState}
      data-native-error-code={nativeTest?.errorCode || undefined}
      data-native-error-message={nativeTest?.errorMessage || undefined}
    >
      {children}
    </div>
  ),
  AppPageHeaderRegion: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  AppPageContentRegion: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/app-ui/page-sections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/app-ui/page-sections")>(),
  PageHeader: ({
    eyebrow,
    title,
    description,
    actions,
  }: {
    eyebrow?: React.ReactNode;
    title?: React.ReactNode;
    description?: React.ReactNode;
    actions?: React.ReactNode;
  }) => (
    <div>
      <div>{eyebrow}</div>
      <div>{title}</div>
      <div>{description}</div>
      <div>{actions}</div>
    </div>
  ),
  SectionHeader: ({
    id,
    testId,
    title,
  }: {
    id?: string;
    testId?: string;
    title?: React.ReactNode;
  }) => (
    <div id={id} data-testid={testId} role="heading" aria-level={2}>
      {title}
    </div>
  ),
}));

vi.mock("@/components/app-ui/surfaces", () => ({
  SurfaceCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SurfaceCardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SurfaceInset: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SurfaceStack: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/gmail/gmail-verification-onboarding", () => ({
  GmailVerificationOnboarding: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/components/gmail/gmail-information-requests-section", () => ({
  default: () => <div>KYC requests</div>,
}));

vi.mock("@/components/ui/progress", () => ({
  Progress: ({
    value,
    className,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & { value?: number }) => (
    <div
      role="progressbar"
      data-value={value}
      className={className}
      {...props}
    />
  ),
}));

vi.mock("@/components/ui/badge", () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: () => null,
}));

vi.mock("@hushh/morphy/ui/button", () => ({
  Button: React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
    effect?: string;
    loading?: boolean;
    fullWidth?: boolean;
  }>(function TestMorphyButton(props, ref) {
    const buttonProps = { ...props };
    delete buttonProps.variant;
    delete buttonProps.size;
    delete buttonProps.effect;
    delete buttonProps.loading;
    delete buttonProps.fullWidth;
    return <button type="button" {...buttonProps} ref={ref} />;
  }),
}));

vi.mock("lucide-react", () => ({
  Loader2: () => <span />,
  Lock: () => <span />,
  Mail: () => <span />,
  MessageCircle: () => <span />,
  PenLine: () => <span />,
  RefreshCw: () => <span />,
  Search: () => <span />,
  RotateCcw: () => <span />,
  Send: () => <span />,
  ShieldCheck: () => <span />,
  ShoppingBag: () => <span />,
  Trash2: () => <span />,
}));

vi.mock("@/lib/navigation/routes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/navigation/routes")>();
  return {
    ...actual,
    isAnalyticsExemptRoute: () => false,
    ROUTES: {
      ...actual.ROUTES,
      PROFILE: "/one/profile",
      PROFILE_GMAIL: "/one/profile/gmail",
      GMAIL: "/one/gmail",
      ONE_SETUP: "/one/setup",
      PROFILE_RECEIPTS: "/one/profile/receipts",
      PROFILE_GMAIL_OAUTH_RETURN: "/one/profile/gmail/oauth/return",
    },
  };
});

vi.mock("@/lib/utils/browser-navigation", () => ({
  assignWindowLocation: mocks.assignWindowLocation,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: mocks.capacitor.isNativePlatform,
    getPlatform: vi.fn(() => "web"),
  },
  CapacitorHttp: { request: vi.fn() },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/lib/profile/gmail-oauth-popup", () => ({
  createGmailOAuthPopupAttempt: () => {
    mocks.gmailOAuthPopup.create();
    return mocks.gmailOAuthPopup.attempt;
  },
  openGmailOAuthPopup: (...args: unknown[]) => {
    mocks.gmailOAuthPopup.open(...args);
    return mocks.gmailOAuthPopup.popup;
  },
  navigateGmailOAuthPopup: (...args: unknown[]) =>
    mocks.gmailOAuthPopup.navigate(...args),
  persistGmailOAuthPopupAttempt: (...args: unknown[]) =>
    mocks.gmailOAuthPopup.persist(...args),
  getGmailOAuthPopupSessionStorage: (target?: Window | null) => {
    try {
      return target?.sessionStorage ?? null;
    } catch {
      return null;
    }
  },
  clearGmailOAuthPopupAttempt: (...args: unknown[]) =>
    mocks.gmailOAuthPopup.clear(...args),
  consumeStoredGmailOAuthPopupSettlement: (...args: unknown[]) =>
    mocks.gmailOAuthPopup.consumeStoredSettlement(...args),
  isGmailOAuthPopupSettlement: () => false,
  readGmailOAuthPopupSettlementFallback: () => null,
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: mocks.useVault,
}));

vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {
    checkVault: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: mocks.pkmDomainResourceService,
}));

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: mocks.pkmWriteCoordinator,
}));

// The save routine is async and finishes after a test ends; mocking it here
// keeps one test's late write out of another's count. Its governed writer
// (gmail_receipt_memory_save_button) is pinned in gmail-receipt-memory-save.test.ts.
vi.mock("@/lib/profile/gmail-receipt-memory-save", () => ({
  saveReceiptCanonicalIndexToMemory:
    mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory,
}));

vi.mock("@/lib/services/gmail-receipt-memory-service", () => ({
  GmailReceiptMemoryService: {
    buildArtifact: vi.fn(),
    preview: vi.fn().mockResolvedValue({
      artifact_id: "artifact-1",
      user_id: "user-123",
      source_kind: "gmail_receipts",
      artifact_version: 1,
      status: "ready",
      inference_window_days: 365,
      highlights_window_days: 90,
      source_watermark_hash: "watermark-1",
      source_watermark: {
        eligible_receipt_count: 1,
        latest_receipt_updated_at: "2026-04-01T00:00:00Z",
        latest_receipt_id: 1,
        latest_receipt_date: "2026-04-01T00:00:00Z",
        deterministic_config_version: "receipt_memory_v1",
        inference_window_days: 365,
        highlights_window_days: 90,
      },
      deterministic_schema_version: 1,
      enrichment_schema_version: null,
      enrichment_cache_key: "deterministic-only",
      deterministic_projection_hash: "projection-1",
      enrichment_hash: null,
      candidate_pkm_payload_hash: "candidate-1",
      deterministic_projection: {
        schema_version: 1,
        source: {
          kind: "gmail_receipts",
          inference_window_days: 365,
          highlights_window_days: 90,
          generated_at: "2026-04-01T00:00:00Z",
          canonicalization_version: "receipt_memory_v1",
          heuristic_version: "receipt_memory_v1",
          source_watermark: {
            eligible_receipt_count: 1,
            latest_receipt_updated_at: "2026-04-01T00:00:00Z",
            latest_receipt_id: 1,
            latest_receipt_date: "2026-04-01T00:00:00Z",
            deterministic_config_version: "receipt_memory_v1",
            inference_window_days: 365,
            highlights_window_days: 90,
          },
          source_watermark_hash: "watermark-1",
          projection_hash: "projection-1",
        },
        observed_facts: {
          merchant_affinity: [],
          purchase_patterns: [],
          recent_highlights: [],
        },
        inferred_preferences: [],
        budget_stats: {
          merchant_count: 0,
          pattern_count: 0,
          highlight_count: 0,
          signal_count: 0,
          eligible_receipt_count: 1,
        },
      },
      enrichment: null,
      candidate_pkm_payload: {
        receipts_memory: {
          schema_version: 1,
          readable_summary: {
            text: "Kai sees recent shopping activity.",
            highlights: [],
            updated_at: "2026-04-01T00:00:00Z",
            source_label: "Gmail receipts",
          },
          observed_facts: {
            merchant_affinity: [],
            purchase_patterns: [],
            recent_highlights: [],
          },
          inferred_preferences: {
            preference_signals: [],
          },
          provenance: {
            source_kind: "gmail_receipts",
            artifact_id: "artifact-1",
            deterministic_projection_hash: "projection-1",
            enrichment_hash: null,
            inference_window_days: 365,
            highlights_window_days: 90,
            receipt_count_used: 1,
            latest_receipt_updated_at: "2026-04-01T00:00:00Z",
            imported_at: "2026-04-01T00:00:00Z",
          },
        },
      },
      debug_stats: {
        eligible_receipt_count: 1,
        filtered_receipt_count: 1,
        llm_input_token_budget_estimate: 10,
        enrichment_mode: "deterministic_fallback",
      },
      created_at: "2026-04-01T00:00:00Z",
      updated_at: "2026-04-01T00:00:00Z",
      freshness: {
        status: "fresh",
        is_stale: false,
        stale_after_days: 7,
        reason: "watermark_current",
      },
      persisted_pkm_data_version: null,
      persisted_at: null,
    }),
  },
}));

vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: mocks.personalKnowledgeModelService,
}));

vi.mock("@/lib/profile/gmail-receipt-memory-pkm", () => ({
  buildShoppingReceiptMemoryPreparedDomain:
    mocks.receiptMemoryPkm.buildShoppingReceiptMemoryPreparedDomain,
  hasMatchingReceiptMemoryProvenance:
    mocks.receiptMemoryPkm.hasMatchingReceiptMemoryProvenance,
}));

import ProfileReceiptsPage from "@/components/gmail/gmail-receipts-page";
import {
  clearCachedGmailReceipts,
  getCachedGmailReceipts,
  primeCachedGmailReceipts,
} from "@/lib/profile/gmail-receipts-cache";
import {
  GmailReceiptRequestError,
  GmailReceiptsService,
} from "@/lib/services/gmail-receipts-service";
import { GmailReceiptMemoryService } from "@/lib/services/gmail-receipt-memory-service";
import { loadReceiptSnapshot, writeReceiptSnapshot, receiptStoreVersion } from "@/lib/mail/receipt-store";
import { mergeReceiptSnapshot } from "@/lib/mail/receipt-continuity";
import { assignWindowLocation } from "@/lib/utils/browser-navigation";
import { readGmailConnectReturn, rememberGmailConnectReturn } from "@/lib/profile/gmail-connect-return";

function makeReceipt(id: number, merchant: string) {
  const timestamp = `2026-04-0${id}T00:00:00Z`;
  const senderDomain =
    merchant === "Amazon"
      ? "amazon.com"
      : merchant === "Apple"
        ? "apple.com"
        : "myntra.com";
  return {
    id,
    event_id: id.toString(16).padStart(64, "0"),
    durable_source_ref: "grs1_" + id.toString(16).padStart(40, "0"),
    source_id: `gmail_live_Z21haWwt${id}.signature`,
    receipt_key: `gmail_live_Z21haWwt${id}.signature`,
    source_kind: "gmail_live" as const,
    gmail_message_id: `gmail-${id}`,
    gmail_thread_id: `thread-${id}`,
    merchant_name: merchant,
    merchant_domain: senderDomain,
    sender_domain: senderDomain,
    from_name: merchant,
    from_email: `orders@${senderDomain}`,
    subject: `${merchant} order`,
    snippet: `${merchant} receipt preview`,
    preview: `${merchant} receipt preview`,
    amount: 19.99,
    currency: "USD",
    classification_confidence: 0.98,
    classification_source: "agent" as const,
    event_type: "purchase" as const,
    receipt_date: timestamp,
    gmail_internal_date: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

function makeLiveCoverage(
  page: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    source: "gmail_live" as const,
    listed_count: 0,
    candidate_count: 0,
    matched_count: 0,
    pages_scanned: page,
    max_messages: 6,
    max_pages: 10,
    reached_limit: false,
    query_scope: "receipt_signals_all_mail_except_spam_trash" as const,
    rejection_counts: {
      missing_receipt_signal: 0,
      extractor_not_receipt: 0,
    },
    evidence_counts: {
      gmail_category: 0,
      subject_signal: 0,
      body_signal: 0,
      verified_merchant: 0,
      order_candidate: 0,
      total_candidate: 0,
    },
    ...overrides,
  };
}

function makeGmailView(overrides?: Partial<ReturnType<typeof buildGmailView>>) {
  return {
    ...buildGmailView(),
    ...overrides,
  };
}

function buildGmailView() {
  return {
    status: {
      configured: true,
      connected: true,
      status: "connected",
      scope_csv: "gmail.readonly",
      last_sync_status: "completed",
      auto_sync_enabled: true,
      revoked: false,
      latest_run: null,
      google_email: "akshat@example.com",
      receipt_sync_available: true,
      receipt_history_available: false,
      receipt_storage_mode: "legacy_read_only" as const,
    },
    syncRun: null,
    presentation: {
      state: "connected",
      badgeLabel: "Connected",
      description: "Connected as akshat@example.com.",
      latestSyncText: "Last sync completed.",
      latestSyncBadge: null,
      isConnected: true,
    },
    loadingStatus: false,
    refreshingStatus: false,
    syncingRun: false,
    statusError: null,
    refreshStatus: vi.fn().mockResolvedValue(null),
    disconnectGmail: vi.fn().mockResolvedValue(null),
    syncNow: vi.fn().mockResolvedValue({
      accepted: true,
      run: {
        run_id: "run-1",
        user_id: "user-123",
        trigger_source: "manual",
        status: "running",
        listed_count: 0,
        filtered_count: 0,
        synced_count: 0,
        extracted_count: 0,
        duplicates_dropped: 0,
        extraction_success_rate: 0,
      },
    }),
    seedStatus: vi.fn(),
  };
}

const testStoreSession = { userId: "user-123", vaultKey: "12".repeat(32), vaultOwnerToken: "vault-owner-token-123" };

async function seedSavedReceipts(items: ReturnType<typeof makeReceipt>[], account = "akshat@example.com", freshness?: string) {
  const result = { items, page: 1, per_page: 6, total: items.length, has_more: false, coverage: makeLiveCoverage(1) };
  const snapshot = await mergeReceiptSnapshot(null, items, account, result, [], true);
  if (freshness) snapshot.freshness = freshness;
  await writeReceiptSnapshot({ userId: "user-123", vaultKey: "12".repeat(32), vaultOwnerToken: "vault-owner-token-123" }, snapshot, await receiptStoreVersion("user-123", account));
}

// Entry is automatic; another stale visit catches up without a sync control.
let receiptEntries = 0;
async function startReceiptSync() {
  if (receiptEntries++ === 0) { await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalled()); return; }
  const retry = screen.queryByRole("button", { name: "Try again" });
  if (retry) fireEvent.click(retry);
  else {
    const next = Date.now() + 6 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(next);
    fireEvent(document, new Event("visibilitychange"));
  }
}

const originalIndexedDB = Object.getOwnPropertyDescriptor(window, "indexedDB");
const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");

/** Disconnect lives in Manage mailboxes: the mailbox is named on its row and again in the confirmation. */
async function openDisconnectConfirmation() {
  fireEvent.click(screen.getByRole("button", { name: "Manage mailboxes" }));
  fireEvent.click(await screen.findByRole("button", { name: /^disconnect \S+@\S+$/i }));
  return screen.findByTestId("mail-disconnect-confirm");
}

describe("ProfileReceiptsPage", () => {
  beforeEach(() => {
    receiptEntries = 0; vi.useRealTimers();
    vi.clearAllMocks();
    mocks.mailBrief.mockReturnValue(briefState());
    activityAttempts = [];
    mocks.captureProductAttempt.mockImplementation((actionId: string, ownerId: string) => {
      const attempt = { actionId, ownerId, started: vi.fn(), settled: vi.fn() };
      activityAttempts.push(attempt);
      return attempt;
    });
    vi.spyOn(productActivity, "captureProductAttempt").mockImplementation(mocks.captureProductAttempt);
    // Sync completion now requires real encrypted write/read-back, including
    // the broad UI suite's successful-sync cases.
    configure({ asyncUtilTimeout: 10000 });
    publishValidatedAuthSessionOwner("user-123");
    Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
    clearCachedGmailReceipts("user-123");
    mocks.gmailOAuthPopup.popup.closed = false;
    mocks.gmailOAuthPopup.popup.close.mockReset();
    mocks.gmailOAuthPopup.popup.sessionStorage.setItem.mockReset();
    mocks.gmailOAuthPopup.popup.sessionStorage.removeItem.mockReset();
    mocks.gmailOAuthPopup.consumeStoredSettlement.mockReturnValue(null);
    if (typeof window !== "undefined") {
      window.sessionStorage.clear();
      window.localStorage.clear();
      window.localStorage.setItem(
        "hushh.gmail.receipts.onboarding.v1:user-123",
        "complete",
      );
    }
    mocks.useAuth.mockReturnValue({
      user: {
        uid: "user-123",
        email: "akshat@example.com",
        providerData: [{ providerId: "google.com" }],
        getIdToken: vi.fn().mockResolvedValue("token-abc"),
      },
      userId: "user-123",
      loading: false,
    });
    mocks.useVault.mockReturnValue({
      vaultKey: "12".repeat(32),
      vaultOwnerToken: "vault-owner-token-123",
      isVaultUnlocked: true,
    });
    mocks.pkmDomainResourceService.prepareDomainWriteContext.mockResolvedValue({
      domainData: {},
    });
    mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory.mockResolvedValue({
      count: 1,
    });
    mocks.pkmWriteCoordinator.savePreparedDomain.mockResolvedValue({
      success: true,
      conflict: false,
      saveState: "saved",
    });
    mocks.personalKnowledgeModelService.validatePreparedDomainStore.mockResolvedValue(
      {
        success: true,
      },
    );
    mocks.receiptMemoryPkm.hasMatchingReceiptMemoryProvenance.mockReturnValue(
      false,
    );
    gmailView = buildGmailView();
    mocks.useGmailConnectorStatus.mockReturnValue(gmailView);
    mocks.capacitor.isNativePlatform.mockReturnValue(false);
    mocks.preVaultUserStateService.bootstrapState.mockResolvedValue(null);
    mocks.preVaultUserStateService.syncOnboardingJourney.mockResolvedValue(
      undefined,
    );
    mocks.preVaultUserStateService.isSetupResolved.mockImplementation(
      (state: { setupCompleted?: boolean } | null) =>
        state?.setupCompleted === true,
    );

    vi.mocked(GmailReceiptsService.listReceipts).mockReset().mockResolvedValue({
      items: [],
      page: 1,
      per_page: 20,
      total: 0,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });
    vi.mocked(GmailReceiptsService.getSavedHistory).mockReset().mockResolvedValue({
      items: [], page: 1, per_page: 100, total: 0, has_more: false,
      provenance: { source: "legacy_server_read_only", account_binding: "unknown" },
    });
    vi.mocked(GmailReceiptsService.listNudges).mockResolvedValue({
      nudges: [],
    });
    vi.mocked(GmailReceiptsService.startConnect).mockResolvedValue({
      configured: true,
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth",
      state: "state-123",
      redirect_uri: "http://localhost:3000/one/profile/gmail/oauth/return",
      expires_at: "2026-04-01T00:00:00Z",
    });
    vi.mocked(GmailReceiptsService.startNativeConnect).mockResolvedValue({
      configured: true,
      server_client_id: "native-client-id",
      purpose: "send",
    });
    vi.mocked(GmailReceiptsService.completeNativeConnect).mockResolvedValue(
      buildGmailView().status,
    );
    mocks.hushhAuth.connectGmail.mockResolvedValue({
      serverAuthCode: "native-auth-code",
    });
  });

  afterEach(() => {
    cleanup();
    publishValidatedAuthSessionOwner(null);
    if (originalIndexedDB) Object.defineProperty(window, "indexedDB", originalIndexedDB);
    else Reflect.deleteProperty(window, "indexedDB");
    if (originalCrypto) Object.defineProperty(globalThis, "crypto", originalCrypto);
    else Reflect.deleteProperty(globalThis, "crypto");
    vi.restoreAllMocks(); vi.useRealTimers();
    configure({ asyncUtilTimeout: 1000 });
  });

  it("starts supported sync without replacing the receipts landing view", async () => {
    window.localStorage.setItem(
      "hushh.gmail.receipts.onboarding.v1:user-123",
      "complete",
    );
    const rendered = render(
      <ProfileReceiptsPage initialWorkspace="receipts" />,
    );

    expect(screen.queryByRole("button", { name: /Start sync|Refresh/ })).toBeNull();

    await waitFor(() => {
      expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1);
    });

    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(screen.getByTestId("receipt-sync-toolbar")).toBeVisible();
    expect(activityAttempts).toEqual([]);
    expect(screen.queryByTestId("receipt-sync-hero")).toBeNull();
    expect(screen.getByTestId("recent-receipts")).toBeVisible();
    expect(
      await screen.findByText(/No saved receipts yet/i),
    ).toBeVisible();
    expect(screen.queryByText(/Shopping summary/i)).toBeNull();
    expect(screen.queryByText(/Latest scan/i)).toBeNull();

    rendered.unmount();
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(await screen.findByTestId("receipt-sync-toolbar")).toBeVisible();
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1);
  });

  it("does not claim progress when a supported sync request is rejected", async () => {
    const consoleError = vi.spyOn(console, "error");
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockRejectedValueOnce(
        new Error("Receipt sync is not available while storage is read-only."),
      );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText(
        "Couldn’t finish scanning your receipts.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("receipt-sync-toolbar")).toBeVisible();
    expect(screen.queryByText(/Receipts updated/i)).toBeNull();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("reports a concurrent backend scan without fake success", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockRejectedValueOnce(new Error("Receipt sync is already in progress."));

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText("Couldn’t finish scanning your receipts."),
    ).toBeVisible();
  });

  it("waits briefly for a genuine active receipt scan and retries in place", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockRejectedValueOnce(
        Object.assign(
          new Error("A receipt scan is already running for this account."),
          { code: "GMAIL_RECEIPT_SCAN_IN_PROGRESS", status: 409 },
        ),
      )
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 1,
        per_page: 6,
        total: 1,
        has_more: false,
        coverage: makeLiveCoverage(1),
      });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText("Checking Mail for receipts…"),
    ).toBeVisible();
    expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("receipt-sync-toolbar")).not.toHaveTextContent(/page \d|\d of \d/);
    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(2);
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("keeps known rows visible while one manual sync refreshes them in place", async () => {
    await seedSavedReceipts([makeReceipt(1, "Myntra")]);
    let resolveScan: ((value: unknown) => void) | null = null;
    vi.mocked(GmailReceiptsService.scanReceipts).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveScan = resolve;
      }) as never,
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);
    // A stale return updates the saved collection automatically.
    receiptEntries = 1; await startReceiptSync();
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Loading receipts")).toBeNull();
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1));

    resolveScan?.({
      items: [makeReceipt(2, "Amazon")],
      page: 1,
      per_page: 6,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });
    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    // Absence from a delta is not deletion authority.
    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);
    expect(screen.getByTestId("receipt-sync-toolbar")).toBeVisible();
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1);
  });

  it("re-reads a page once after the Gmail connection row changes mid-scan", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockResolvedValueOnce({
        items: [makeReceipt(1, "Myntra")],
        page: 1,
        per_page: 6,
        total: 1,
        has_more: true,
        next_cursor: "synthetic-page-two",
        coverage: makeLiveCoverage(1),
      })
      .mockRejectedValueOnce(
        new GmailReceiptRequestError(
          "The Gmail connection changed. Retry the receipt request.",
          409,
          "GMAIL_CONNECTION_CHANGED",
        ),
      )
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 2,
        per_page: 6,
        total: 1,
        has_more: false,
        coverage: makeLiveCoverage(2),
      });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);
    // The same page is read again in place; earlier pages are not repeated.
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(3);
    expect(GmailReceiptsService.scanReceipts).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ page: 2 }),
    );
    expect(
      screen.queryByText("Couldn’t finish scanning your receipts."),
    ).toBeNull();
  });

  it("opens a scanned receipt from its validated scan data without a Gmail read", async () => {
    const scanned = {
      ...makeReceipt(1, "Myntra"),
      source_evidence: [{ kind: "amount" as const, text: "Order total USD 19.99" }],
    };
    const unscanned = makeReceipt(2, "Amazon");
    vi.mocked(GmailReceiptsService.scanReceipts).mockResolvedValue({
      items: [scanned, unscanned],
      page: 1,
      per_page: 6,
      total: 2,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });
    vi.mocked(GmailReceiptsService.getReceiptDetail).mockResolvedValue({
      item: { ...unscanned, source_id: unscanned.durable_source_ref },
      email_excerpt: null,
      source_evidence: [],
    } as never);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();
    const rowFor = async (merchant: string) =>
      (await screen.findAllByTestId("receipt-row")).find((row) =>
        row.textContent?.includes(merchant),
      ) as HTMLElement;

    fireEvent.click(await rowFor("Myntra"));
    const detail = await screen.findByTestId("receipt-detail");
    expect(within(detail).getByText(/Order total USD 19.99/)).toBeTruthy();
    expect(GmailReceiptsService.getReceiptDetail).not.toHaveBeenCalled();

    // A row without validated scan evidence still reads its exact source.
    fireEvent.click(await rowFor("Amazon"));
    await waitFor(() =>
      expect(GmailReceiptsService.getReceiptDetail).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: unscanned.durable_source_ref }),
      ),
    );
  });

  it("opens receipts automatically and keeps Disconnect available during the scan", async () => {
    let finish!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    vi.mocked(GmailReceiptsService.scanReceipts).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(screen.queryByRole("button", { name: /Start sync|Refresh|Sync receipts|Syncing receipts|Sync unavailable/i })).toBeNull();
    expect(screen.queryByTestId("receipt-sync-hero")).toBeNull();
    expect(screen.getByTestId("receipt-sync-toolbar")).toBeVisible();
    const confirmation = await openDisconnectConfirmation();
    expect(within(confirmation).getByRole("button", { name: "Disconnect" })).toBeEnabled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Keep connected" }));
    expect(gmailView.disconnectGmail).not.toHaveBeenCalled();

    await act(async () => finish({ items: [], page: 1, per_page: 6, total: 0, has_more: false, coverage: makeLiveCoverage(1) }));
  });

  it("restores a mailbox before its delayed scan and ignores its response after another switch", async () => {
    const a = "a@example.com", b = "b@example.com", c = "c@example.com";
    await seedSavedReceipts([makeReceipt(1, "Merchant A")], a);
    await seedSavedReceipts([makeReceipt(2, "Merchant B")], b, new Date(Date.now() - 600_000).toISOString());
    await seedSavedReceipts([makeReceipt(3, "Merchant C")], c);
    let finish!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    vi.mocked(GmailReceiptsService.scanReceipts).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    gmailView.status.google_email = a;
    const page = render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(await screen.findByText("Merchant A")).toBeVisible();
    gmailView.status.google_email = b;
    page.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(screen.queryByText("Merchant A")).toBeNull();
    expect(await screen.findByText("Merchant B")).toBeVisible();
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    gmailView.status.google_email = c;
    page.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(screen.queryByText("Merchant B")).toBeNull();
    expect(await screen.findByText("Merchant C")).toBeVisible();
    await act(async () => finish({ items: [makeReceipt(4, "Late B")], page: 1, per_page: 6, total: 1, has_more: false, coverage: makeLiveCoverage(1) }));
    expect(screen.queryByText("Late B")).toBeNull();
    expect(screen.getByText("Merchant C")).toBeVisible();
  });

  it.each(["akshat@example.com", ""])("keeps saved receipts readable when receipt sync is unavailable (%s)", async email => {
    await seedSavedReceipts([makeReceipt(1, "Saved merchant")]);
    gmailView.status.receipt_sync_available = false;
    gmailView.status.google_email = email;
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(await screen.findByText("Saved merchant")).toBeVisible();
    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("online"));
    expect(GmailReceiptsService.scanReceipts).not.toHaveBeenCalled();
    expect(mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Start sync|Try again|Refresh/ })).toBeNull();
  });

  it("keeps live automatic sync available when only legacy storage writes are retired", async () => {
    await seedSavedReceipts([makeReceipt(1, "Earlier purchase")]);
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60_000);
    vi.mocked(GmailReceiptsService.scanReceipts).mockResolvedValue({ items: [makeReceipt(2, "New purchase")], page: 1, per_page: 20, total: 1, has_more: false, coverage: makeLiveCoverage(1) });
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(await screen.findByText("Earlier purchase")).toBeVisible();
    expect(await screen.findByText("New purchase")).toBeVisible();
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "View details" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Start sync/ })).toBeNull();
  });

  it("explains unavailable empty receipts with useful migration actions and Back/focus recovery", async () => {
    gmailView.status.receipt_sync_available = false;
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(await screen.findByText("New receipt updates aren’t available with this setup yet.")).toBeVisible();
    expect(await screen.findByText("No current-account receipts are saved on this device yet.")).toBeVisible();
    expect(screen.queryByText("Receipts update automatically.")).toBeNull();
    const trigger = screen.getByRole("button", { name: "View details" }); trigger.focus(); fireEvent.click(trigger);
    const details = await screen.findByRole("dialog", { name: "Receipt updates" });
    expect(within(details).getByRole("link", { name: "Manage Mail" })).toHaveAttribute("href", expect.stringContaining("gmail"));
    act(() => { expect(unwindBackLayer("/one/profile/receipts")).toBe(true); });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Receipt updates" })).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent.click(trigger); fireEvent.click(await screen.findByRole("button", { name: "Got it" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    fireEvent(document, new Event("visibilitychange")); fireEvent(window, new Event("online"));
    expect(GmailReceiptsService.scanReceipts).not.toHaveBeenCalled();
    expect(GmailReceiptsService.getSavedHistory).not.toHaveBeenCalled();
  });

  it("retries failed local restoration without enabling an unavailable provider scan", async () => {
    await seedSavedReceipts([makeReceipt(1, "Recovered purchase")]);
    gmailView.status.receipt_sync_available = false;
    vi.spyOn(MailReceiptResourceService, "hydrate").mockRejectedValueOnce(new Error("synthetic local read failure"));
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Recovered purchase")).toBeVisible();
    expect(GmailReceiptsService.scanReceipts).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("Opening saved receipts…")).toBeNull());
  });

  it("shows compact recent receipts below the returning toolbar", async () => {
    window.localStorage.removeItem(
      "hushh.gmail.receipts.onboarding.v1:user-123",
    );
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue({
      items: [
        { ...makeReceipt(1, "Myntra"), order_id: "MYNTRA-1" },
        { ...makeReceipt(2, "Myntra"), order_id: "MYNTRA-2" },
        {
          ...makeReceipt(3, "Myntra"),
          order_id: "MYNTRA-3",
          amount: null,
        },
      ],
      page: 1,
      per_page: 20,
      total: 3,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    const hero = await screen.findByTestId("receipt-sync-toolbar");
    expect(screen.queryByTestId("receipt-sync-hero")).toBeNull();
    const recent = await screen.findByTestId("recent-receipts");
    expect(
      hero.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The page header names the list; the list has no heading of its own.
    const labelId = recent.getAttribute("aria-labelledby");
    expect(labelId).toBeTruthy();
    const title = document.getElementById(labelId as string);
    expect(title).toHaveTextContent("Receipts");
    expect(title?.tagName).toBe("H2");
    expect(
      title && recent.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(await within(recent).findAllByText("Myntra")).toHaveLength(3);
    expect(within(recent).getByText("—")).toBeVisible();
    expect(recent.querySelectorAll('[data-logo-kind="fallback"]')).toHaveLength(
      3,
    );
    expect(within(recent).queryByText(/MYNTRA-/)).toBeNull();
  });

  it("removes the redundant Gmail eyebrow", () => {
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect(screen.queryByText(/one \/ mail/i)).toBeNull();
  });

  it("keeps legacy summary cards and previews off the landing and saves finished sync trends once", async () => {
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue({
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/shopping summary/i)).toBeNull();
    expect(screen.queryByText(/receipt sync is moving/i)).toBeNull();
    expect(GmailReceiptMemoryService.preview).not.toHaveBeenCalled();
    // The owner started this sync, so its finished list is saved once to private
    // memory (default on) through the save routine, and the page writes nothing itself.
    await waitFor(() => {
      expect(
        mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory,
      ).toHaveBeenCalledOnce();
    });
    const saved =
      mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory.mock.calls[0][0];
    expect(saved.userId).toBe("user-123");
    expect(saved.receipts).toHaveLength(0);
    expect(saved).toMatchObject({ ownerGeneration: 0, snapshotRevision: 1 });
    expect(mocks.pkmWriteCoordinator.savePreparedDomain).not.toHaveBeenCalled();
    // The owner is never asked to save: there is no control for it.
    expect(screen.queryByRole("button", { name: /private memory/i })).toBeNull();
  });

  it("holds sealed receipts behind vault unlock when the vault is locked", async () => {
    primeCachedGmailReceipts({
      userId: "user-123",
      accountKey: "akshat@example.com",
      response: {
        items: [makeReceipt(1, "Myntra")],
        page: 1,
        per_page: 20,
        total: 1,
        has_more: false,
      },
    });
    mocks.useVault.mockReturnValue({
      vaultKey: null,
      vaultOwnerToken: null,
      isVaultUnlocked: false,
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect(
      await screen.findByText(
        "Set up or open your private vault to view synced receipts.",
      ),
    ).toBeTruthy();
    expect(vi.mocked(GmailReceiptsService.listReceipts)).not.toHaveBeenCalled();
    expect(vi.mocked(GmailReceiptMemoryService.preview)).not.toHaveBeenCalled();
    expect(screen.queryByText("Myntra")).toBeNull();
  });

  it("continues after a matched page and keeps older receipts appended", async () => {
    vi.mocked(GmailReceiptsService.listReceipts).mockImplementation(
      async ({ page }) => {
        if (page === 1) {
          return {
            items: [makeReceipt(1, "Myntra")],
            page: 1,
            per_page: 20,
            total: 2,
            has_more: true,
            next_cursor: "synthetic-page-two",
            coverage: makeLiveCoverage(1),
          };
        }

        return {
          items: [makeReceipt(2, "Amazon")],
          page: 2,
          per_page: 20,
          total: 2,
          has_more: false,
          coverage: makeLiveCoverage(2),
        };
      },
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);
    expect(
      vi.mocked(GmailReceiptsService.listReceipts),
    ).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        idToken: "token-abc",
        vaultOwnerToken: "vault-owner-token-123",
      }),
    );

    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);

    await waitFor(() => {
      expect(
        vi.mocked(GmailReceiptsService.listReceipts),
      ).toHaveBeenCalledTimes(2);
    });
  });

  it("continues a bounded scan when the first candidate page has no receipts", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockResolvedValueOnce({
        items: [],
        page: 1,
        per_page: 6,
        total: 0,
        has_more: true,
        next_cursor: "synthetic-page-two",
        coverage: makeLiveCoverage(1),
      })
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 2,
        per_page: 6,
        total: 1,
        has_more: false,
        coverage: makeLiveCoverage(2),
      });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(GmailReceiptsService.scanReceipts).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ page: 2, cursor: "synthetic-page-two" }),
      );
    });
    expect(
      screen.queryByRole("button", { name: "Check older Mail" }),
    ).toBeNull();
  });

  it("retries the exact failed page after earlier pages matched nothing", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockResolvedValueOnce({
        items: [],
        page: 1,
        per_page: 6,
        total: 0,
        has_more: true,
        next_cursor: "synthetic-page-two",
        coverage: makeLiveCoverage(1),
      })
      .mockRejectedValueOnce(new Error("older receipt page unavailable"))
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 2,
        per_page: 6,
        total: 1,
        has_more: false,
        coverage: makeLiveCoverage(2),
      });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText("Mail couldn’t update. Saved receipts were kept."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(GmailReceiptsService.scanReceipts).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ page: 2 }),
    );
  });

  it("asks to reconnect Mail instead of offering Try again when Mail rejected the saved login", async () => {
    // UAT 2026-10-09: Google answered invalid_grant, so every later scan was
    // refused. "Try again" could never succeed and was offered forever.
    const view = makeGmailView();
    view.refreshStatus.mockResolvedValue(view.status);
    mocks.useGmailConnectorStatus.mockReturnValue(view);
    vi.mocked(GmailReceiptsService.scanReceipts).mockRejectedValue(
      new GmailReceiptRequestError(
        "Reconnect Gmail before loading receipts.",
        401,
        "GMAIL_REAUTH_REQUIRED",
      ),
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText(
        "Mail needs to be reconnected before it can sync your receipts.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Couldn’t finish scanning your receipts.")).toBeNull();
    // Read once, never retried; the real connection state is re-read.
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1);
    expect(view.refreshStatus).toHaveBeenCalledWith({ force: true });
  });

  it("recovers one rejected continuation with saved rows still visible", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockResolvedValueOnce({ items: [makeReceipt(1, "Myntra")], page: 1, per_page: 6,
        total: 1, has_more: true, next_cursor: "rejected-cursor", coverage: makeLiveCoverage(1) })
      .mockRejectedValueOnce(new GmailReceiptRequestError("Receipt continuation expired. Start a new scan.",
        409, "GMAIL_RECEIPT_CURSOR_EXPIRED", false))
      .mockResolvedValueOnce({ items: [makeReceipt(1, "Myntra")], page: 1, per_page: 6,
        total: 1, has_more: false, coverage: makeLiveCoverage(1) });
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(3));
    expect(vi.mocked(GmailReceiptsService.scanReceipts).mock.calls[2][0]).toMatchObject({ page: 1 });
    expect(vi.mocked(GmailReceiptsService.scanReceipts).mock.calls[2][0].cursor).toBeNull();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Scanning" })).toBeNull());
  });

  it("stops an empty scan at the fifty-page receipt bound", async () => {
    vi.mocked(GmailReceiptsService.scanReceipts).mockImplementation(
      async ({ page }) => ({
        items: [],
        page: page ?? 1,
        per_page: 6,
        total: 0,
        has_more: (page ?? 1) < 50,
        next_cursor: (page ?? 1) < 50 ? `synthetic-page-${(page ?? 1) + 1}` : null,
        coverage: makeLiveCoverage(page ?? 1, {
          max_pages: 50,
          reached_limit: (page ?? 1) === 50,
        }),
      }),
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect(
      await screen.findByText(
        /Some Mail remains unchecked/i,
      ),
    ).toBeVisible();
    expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(50);
    expect(GmailReceiptsService.scanReceipts).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 50 }),
    );
    expect(
      screen.queryByRole("button", { name: "Check older Mail" }),
    ).toBeNull();
  });

  it("keeps visible rows and retries the failed pagination page", async () => {
    vi.mocked(GmailReceiptsService.listReceipts)
      .mockResolvedValueOnce({
        items: [makeReceipt(1, "Myntra")],
        page: 1,
        per_page: 20,
        total: 2,
        has_more: true,
        next_cursor: "synthetic-page-two",
        coverage: makeLiveCoverage(1),
      })
      .mockRejectedValueOnce(new Error("older page unavailable"))
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 2,
        per_page: 20,
        total: 2,
        has_more: false,
        coverage: makeLiveCoverage(2),
      });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();
    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);

    expect(
      await screen.findByText("Mail couldn’t update. Saved receipts were kept."),
    ).toBeVisible();
    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);

    expect(screen.queryByText("older page unavailable")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(
      vi.mocked(GmailReceiptsService.listReceipts),
    ).toHaveBeenNthCalledWith(3, expect.objectContaining({ page: 2 }));
  });

  it("renders synced receipts on tab revisits and remounts without rescanning", async () => {
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue({
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });

    const firstRender = render(
      <ProfileReceiptsPage initialWorkspace="receipts" />,
    );
    await startReceiptSync();
    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);

    await waitFor(() => expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"));
    for (let visit = 0; visit < 2; visit += 1) {
      fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
      fireEvent.click(screen.getByRole("tab", { name: "Receipts" }));
      expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);
    }

    firstRender.unmount();
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect(screen.getAllByText("Myntra").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Loading receipts")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      vi.mocked(GmailReceiptsService.listReceipts),
    ).toHaveBeenCalledTimes(1);
  });

  it("renders a cached list without scanning, legacy previews or another memory save", async () => {
    const cachedResponse = {
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    };
    await seedSavedReceipts(cachedResponse.items);
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue(
      cachedResponse,
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);
    expect(GmailReceiptMemoryService.preview).not.toHaveBeenCalled();
    expect(mocks.receiptMemorySave.saveReceiptCanonicalIndexToMemory).not.toHaveBeenCalled();
    expect(GmailReceiptsService.listReceipts).not.toHaveBeenCalled();
  });

  it("shows a cached empty result without rescanning", async () => {
    await seedSavedReceipts([]);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    await screen.findByText(/No saved receipts yet/i);
    expect(GmailReceiptsService.listReceipts).not.toHaveBeenCalled();
  });

  it("never renders retired device or legacy rows from the cache", async () => {
    primeCachedGmailReceipts({
      userId: "user-123",
      accountKey: "akshat@example.com",
      fetchedAt: 1,
      response: {
        items: [
          {
            ...makeReceipt(1, "Myntra"),
            source_kind: "gmail_device",
          },
          {
            ...makeReceipt(2, "Amazon"),
            source_kind: "legacy_read_only",
          },
        ],
        page: 1,
        per_page: 20,
        total: 2,
        has_more: false,
      },
    });
    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    await startReceiptSync();
    expect(screen.queryByText("Myntra")).toBeNull();
    expect(screen.queryByText("Amazon")).toBeNull();
    expect(GmailReceiptsService.listReceipts).toHaveBeenCalledTimes(1);
  });

  it("does not publish an in-flight receipt response after the vault locks", async () => {
    let resolveReceipts:
      | ((value: {
          items: ReturnType<typeof makeReceipt>[];
          page: number;
          per_page: number;
          total: number;
          has_more: boolean;
        }) => void)
      | null = null;
    vi.mocked(GmailReceiptsService.listReceipts).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReceipts = resolve;
      }),
    );

    const rendered = render(
      <ProfileReceiptsPage initialWorkspace="receipts" />,
    );
    await startReceiptSync();
    await waitFor(() =>
      expect(GmailReceiptsService.listReceipts).toHaveBeenCalledTimes(1),
    );

    mocks.useVault.mockReturnValue({
      vaultKey: null,
      vaultOwnerToken: null,
      isVaultUnlocked: false,
    });
    rendered.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);
    resolveReceipts?.({
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });

    await screen.findByText(
      /Set up or open your private vault to view synced receipts/i,
    );
    await waitFor(() => expect(screen.queryByText("Myntra")).toBeNull());
  });

  it("retires the scan lease when vault authority rotates without locking", async () => {
    let finishOld!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    let finishCurrent!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    const pendingOld = new Promise<Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>>((resolve) => { finishOld = resolve; });
    const pendingCurrent = new Promise<Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>>((resolve) => { finishCurrent = resolve; });
    vi.mocked(GmailReceiptsService.scanReceipts)
      .mockImplementationOnce(() => pendingOld)
      .mockImplementationOnce(() => pendingCurrent);
    const rendered = render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(1));
    const oldSignal = vi.mocked(GmailReceiptsService.scanReceipts).mock.calls[0][0].signal;
    mocks.useVault.mockReturnValue({ vaultKey: "12".repeat(32), vaultOwnerToken: "rotated-owner-token", isVaultUnlocked: true });
    rendered.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);
    expect(oldSignal?.aborted).toBe(true);
    await startReceiptSync();
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(2));
    expect(GmailReceiptsService.scanReceipts).toHaveBeenLastCalledWith(expect.objectContaining({ vaultOwnerToken: "rotated-owner-token" }));
    await act(async () => {
      finishOld({ items: [makeReceipt(1, "Retired Shop")], page: 1, per_page: 6,
        total: 1, has_more: false, coverage: makeLiveCoverage(1) });
      await pendingOld;
    });
    expect(screen.queryByText("Retired Shop")).toBeNull();
    expect(getCachedGmailReceipts("user-123", "akshat@example.com")).toBeNull();
    expect(screen.queryByText("Receipts updated.")).toBeNull();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "true");
    await act(async () => {
      finishCurrent({ items: [makeReceipt(2, "Current Shop")], page: 1, per_page: 6,
        total: 1, has_more: false, coverage: makeLiveCoverage(1) });
      await pendingCurrent;
    });
    expect((await screen.findAllByText("Current Shop")).length).toBeGreaterThan(0);
    await waitFor(async () => expect((await loadReceiptSnapshot(testStoreSession, "akshat@example.com"))?.value.rows[0]?.merchant).toBe("Current Shop"));
  });

  it("does not publish an in-flight response under a replacement Mail account", async () => {
    let resolveOldAccount:
      | ((value: {
          items: ReturnType<typeof makeReceipt>[];
          page: number;
          per_page: number;
          total: number;
          has_more: boolean;
        }) => void)
      | null = null;
    vi.mocked(GmailReceiptsService.listReceipts)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOldAccount = resolve;
        }),
      )
      .mockResolvedValueOnce({
        items: [makeReceipt(2, "Amazon")],
        page: 1,
        per_page: 20,
        total: 1,
        has_more: false,
        coverage: makeLiveCoverage(1),
      });

    const rendered = render(
      <ProfileReceiptsPage initialWorkspace="receipts" />,
    );
    await startReceiptSync();
    await waitFor(() =>
      expect(GmailReceiptsService.listReceipts).toHaveBeenCalledTimes(1),
    );

    gmailView = makeGmailView({
      status: {
        ...buildGmailView().status,
        google_email: "replacement@example.com",
      },
    });
    mocks.useGmailConnectorStatus.mockReturnValue(gmailView);
    rendered.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);

    resolveOldAccount?.({
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });
    await waitFor(() =>
      expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"),
    );
    expect(screen.queryByText("Myntra")).toBeNull();
    // The replacement account is read only when its owner starts a sync.
    expect(GmailReceiptsService.listReceipts).toHaveBeenCalledTimes(1);
    await startReceiptSync();

    expect((await screen.findAllByText("Amazon")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Myntra")).toBeNull();
  });

  it("keeps a failed request distinct from a confirmed empty list", async () => {
    vi.mocked(GmailReceiptsService.listReceipts).mockRejectedValue(
      new Error("Receipt service unavailable"),
    );

    const { container } = render(
      <ProfileReceiptsPage initialWorkspace="receipts" />,
    );
    await startReceiptSync();

    expect(
      await screen.findByText("Couldn’t finish scanning your receipts."),
    ).toBeVisible();
    expect(
      screen.queryByText(/No receipts are available for this account/i),
    ).toBeNull();
    expect(
      container.querySelector('[data-native-data-state="error"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-native-error-code="gmail_receipts_load_failed"]',
      ),
    ).not.toBeNull();
  });

  it.each(["overview", "receipts"] as const)(
    "keeps background sync informational in %s",
    async (workspace) => {
      mocks.useGmailConnectorStatus.mockReturnValue(
        makeGmailView({
          syncRun: {
            run_id: "background-scan",
            user_id: "user-123",
            trigger_source: "manual",
            status: "running",
            listed_count: 10,
            filtered_count: 5,
            synced_count: 3,
            extracted_count: 1,
            duplicates_dropped: 0,
            extraction_success_rate: 1,
          },
          presentation: {
            ...buildGmailView().presentation,
            state: "syncing",
            badgeLabel: "Syncing",
            description: "Fetching recent purchases.",
          },
        }),
      );
      render(<ProfileReceiptsPage initialWorkspace={workspace} />);
      if (workspace === "overview") {
        expect(screen.queryByRole("status", { name: "Fetching receipts" })).not.toBeInTheDocument();
        expect(
          within(
            screen.getByRole("tabpanel", { name: "Overview" }),
          ).queryByRole("progressbar", { hidden: true }),
        ).not.toBeInTheDocument();
        expect(screen.queryByTestId("mail-receipt-sync")).not.toBeInTheDocument();
      } else {
        expect(
          screen.queryByRole("progressbar", { name: "Receipt sync progress" }),
        ).not.toBeInTheDocument();
        await waitFor(() =>
          expect(screen.getByTestId("receipt-sync-toolbar")).toHaveAttribute("aria-busy", "false"),
        );
        expect(screen.getByTestId("receipt-sync-toolbar")).toBeVisible();
      }
      expect(mocks.gmailReceiptsService.syncNow).not.toHaveBeenCalled();
    },
  );

  it("keeps the Mail overview usable after a connected sync failure", async () => {
    const connected = buildGmailView();
    mocks.useGmailConnectorStatus.mockReturnValue(makeGmailView({
      status: { ...connected.status, last_sync_status: "failed" },
      presentation: { ...connected.presentation, state: "sync_failed" },
    }));
    render(<ProfileReceiptsPage />);

    expect(screen.queryByTestId("mail-receipt-sync")).not.toBeInTheDocument();
    expect(screen.queryByText("Status", { exact: true })).not.toBeInTheDocument();
    // Failed receipt sync must not hide the brief or the mailbox shortcuts.
    expect(screen.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
    const shortcuts = within(screen.getByRole("group", { name: "Mail shortcuts" }));
    for (const name of ["Inbox", "Sent", "Drafts", "Search", "Compose"]) {
      expect(shortcuts.getByRole("button", { name, exact: true })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "Write with One" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Browse mail" })).toBeNull();
    expect(screen.getByRole("button", { name: "Manage mailboxes" })).toBeVisible();
    expect(screen.queryByRole("status", { name: "Fetching receipts" })).not.toBeInTheDocument();
    expect(mocks.gmailReceiptsService.syncNow).not.toHaveBeenCalled();
  });

  it("does not treat retired device-run metrics as live scan progress", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        syncRun: {
          run_id: "device-mail-active",
          user_id: "user-123",
          trigger_source: "device_mail",
          status: "running",
          listed_count: 10,
          filtered_count: 5,
          synced_count: 3,
          extracted_count: 1,
          duplicates_dropped: 0,
          extraction_success_rate: 1,
        },
        presentation: {
          state: "connected_backfill_running",
          badgeLabel: "Syncing",
          description: "We’re fetching your recent purchases.",
          latestSyncText: "Sync in progress.",
          latestSyncBadge: null,
          isConnected: true,
        },
        status: {
          ...buildGmailView().status,
          last_sync_status: "running",
        },
      }),
    );
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue({
      items: [makeReceipt(1, "Myntra")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Myntra")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/10 mail messages checked/i)).toBeNull();
    expect(await screen.findByTestId("receipt-sync-toolbar")).toBeVisible();
    expect(screen.queryByTestId("receipt-sync-hero")).toBeNull();
    expect(screen.getByTestId("recent-receipts")).toBeVisible();

    await waitFor(() => {
      expect(
        vi.mocked(GmailReceiptsService.listReceipts),
      ).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(GmailReceiptMemoryService.preview)).not.toHaveBeenCalled();
  });

  it("shows the loading summary while Gmail status is still loading", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue({
      ...buildGmailView(),
      status: null,
      loadingStatus: true,
      presentation: {
        state: "loading",
        badgeLabel: "Checking",
        description: "Checking your Gmail connection…",
        latestSyncText: "Loading the latest connection details.",
        latestSyncBadge: null,
        isConnected: false,
      },
    } as ReturnType<typeof buildGmailView>);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    for (const name of ["Receipts", "Follow-ups", "Overview"]) {
      const tab = screen.getByRole("tab", { name, exact: true });
      expect(tab).toBeEnabled();
      fireEvent.click(tab);
      expect(tab).toHaveAttribute("aria-selected", "true");
      const panel = within(screen.getByRole("tabpanel", { name, exact: true }));
      expect(panel.getByLabelText("Checking your Gmail status")).toHaveAttribute(
        "aria-busy", "true",
      );
      expect(panel.getByRole("heading", { name: /checking your gmail status/i })).toBeVisible();
      expect(panel.getByText(/your gmail connection details will appear here when ready/i)).toBeVisible();
      expect(panel.queryByRole("button", { name: /^connect gmail$/i })).toBeNull();
    }
  });

  it("does not scan or retain live account rows after Gmail disconnects", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: "gmail.readonly",
          last_sync_status: "completed",
          auto_sync_enabled: false,
          revoked: true,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Connect Gmail to sync receipt emails into Kai.",
          latestSyncText: "No sync has run yet.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );
    vi.mocked(GmailReceiptsService.listReceipts).mockResolvedValue({
      items: [makeReceipt(1, "Stored Shop")],
      page: 1,
      per_page: 20,
      total: 1,
      has_more: false,
      coverage: makeLiveCoverage(1),
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect(screen.queryByText("Stored Shop")).toBeNull();
    expect(
      screen.getByRole("heading", { name: /reconnect gmail/i }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /connect gmail/i })).toBeTruthy();
    expect(screen.queryByText(/mail is currently disconnected/i)).toBeNull();
    expect(screen.queryByText(/shopping summary/i)).toBeNull();
    expect(GmailReceiptsService.scanReceipts).not.toHaveBeenCalled();
    expect(vi.mocked(GmailReceiptMemoryService.preview)).not.toHaveBeenCalled();
  });

  it("shows one clear Gmail connect action when Gmail is not connected", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    expect(
      screen.getByRole("heading", { name: /gmail not connected/i }),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("tabpanel", { name: "Receipts" })).getByText(
        /syncs receipts into a private shopping summary/i,
      ),
    ).toBeTruthy();
    expect(screen.queryByText("0 receipts")).toBeNull();
    expect(
      screen.getAllByRole("button", { name: /connect gmail/i }),
    ).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
    await waitFor(() => {
      expect(mocks.gmailOAuthPopup.open).toHaveBeenCalledWith(
        mocks.gmailOAuthPopup.attempt,
      );
      expect(GmailReceiptsService.startConnect).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        loginHint: "akshat@example.com",
        includeGrantedScopes: true,
        purpose: "full",
      });
    });
    expect(mocks.gmailOAuthPopup.navigate).toHaveBeenCalledWith(
      mocks.gmailOAuthPopup.popup,
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(assignWindowLocation).not.toHaveBeenCalled();
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it("records a terminal outcome when the web OAuth popup is dismissed", async () => {
    const disconnectedView = makeGmailView({
      status: {
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: null,
        last_sync_status: null,
        auto_sync_enabled: false,
        revoked: false,
        latest_run: null,
        google_email: null,
      },
      presentation: {
        state: "disconnected",
        badgeLabel: "Not connected",
        description: "Gmail not connected.",
        latestSyncText: "Connect once to sync receipts.",
        latestSyncBadge: null,
        isConnected: false,
      },
    });
    disconnectedView.refreshStatus.mockResolvedValue(disconnectedView.status);
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedView);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
    await waitFor(() => {
      expect(mocks.gmailOAuthPopup.navigate).toHaveBeenCalled();
    });

    mocks.gmailOAuthPopup.popup.closed = true;

    await waitFor(
      () => {
        expect(
          GmailReceiptsService.recordConsentFailure,
        ).toHaveBeenCalledWith({ code: "USER_CANCELLED" }, "user-123");
      },
      { timeout: 1_500 },
    );
  });

  it("honors a failed popup settlement even when an older Mail connection remains", async () => {
    const disconnectedView = makeGmailView({
      status: {
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: null,
        last_sync_status: null,
        auto_sync_enabled: false,
        revoked: false,
        latest_run: null,
        google_email: null,
      },
      presentation: {
        state: "disconnected",
        badgeLabel: "Not connected",
        description: "Gmail not connected.",
        latestSyncText: "Connect once to sync receipts.",
        latestSyncBadge: null,
        isConnected: false,
      },
    });
    disconnectedView.refreshStatus.mockResolvedValue({
      ...disconnectedView.status,
      connected: true,
      status: "connected",
    });
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedView);
    mocks.gmailOAuthPopup.consumeStoredSettlement.mockReturnValue({
      schemaVersion: 1,
      type: "gmail_oauth_settlement",
      attemptId: "gmail-popup-test",
      outcome: "failed",
      message: "Mail permission was not granted.",
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
    await waitFor(() => expect(mocks.gmailOAuthPopup.navigate).toHaveBeenCalled());
    mocks.gmailOAuthPopup.popup.closed = true;

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Mail permission was not granted.",
      ),
    );
    expect(mocks.toast.success).not.toHaveBeenCalledWith(
      "Gmail connected. You can finish setup when ready.",
    );
  });

  it("records a web OAuth popup timeout as a terminal failure", async () => {
    const disconnectedView = makeGmailView({
      status: {
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: null,
        last_sync_status: null,
        auto_sync_enabled: false,
        revoked: false,
        latest_run: null,
        google_email: null,
      },
      presentation: {
        state: "disconnected",
        badgeLabel: "Not connected",
        description: "Gmail not connected.",
        latestSyncText: "Connect once to sync receipts.",
        latestSyncBadge: null,
        isConnected: false,
      },
    });
    disconnectedView.refreshStatus.mockResolvedValue(disconnectedView.status);
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedView);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
    await waitFor(() => {
      expect(mocks.gmailOAuthPopup.navigate).toHaveBeenCalled();
    });

    await waitFor(
      () => {
        expect(GmailReceiptsService.recordConsentFailure).toHaveBeenCalledWith(
          { code: "POPUP_TIMEOUT" },
          "user-123",
        );
      },
      { timeout: 1_500 },
    );
    expect(mocks.gmailOAuthPopup.popup.close).toHaveBeenCalled();
  });

  it("retries a transient Gmail status failure without starting OAuth", async () => {
    const gmailViewWithStatusError = makeGmailView({
      status: null,
      statusError:
        "We couldn't check your Gmail connection right now. Please try again in a moment.",
      presentation: {
        state: "error",
        badgeLabel: "Unavailable",
        description: "We couldn't check Gmail right now.",
        latestSyncText: "Connection status is temporarily unavailable.",
        latestSyncBadge: null,
        isConnected: false,
      },
    });
    mocks.useGmailConnectorStatus.mockReturnValue(gmailViewWithStatusError);

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Mail status" }),
    );

    await waitFor(() => {
      expect(gmailViewWithStatusError.refreshStatus).toHaveBeenCalledWith({
        force: true,
        reconcile: false,
      });
    });
    expect(GmailReceiptsService.startConnect).not.toHaveBeenCalled();
  });

  it("keeps a connect recovery action visible in every disconnected Gmail workspace", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );

    render(<ProfileReceiptsPage />);

    fireEvent.click(screen.getByRole("tab", { name: "Receipts" }));
    expect(
      await screen.findByRole("button", { name: /connect gmail/i }),
    ).toBeVisible();

    // Follow-ups uses the same connection recovery as the other Mail tabs.
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    expect(
      screen.getByRole("button", { name: /^connect gmail$/i }),
    ).toBeVisible();
  });

  const disconnectedKycView = () =>
    makeGmailView({
      status: {
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: null,
        last_sync_status: null,
        auto_sync_enabled: false,
        revoked: false,
        latest_run: null,
        google_email: null,
      },
      presentation: {
        state: "disconnected",
        badgeLabel: "Not connected",
        description: "Gmail not connected.",
        latestSyncText: "Connect once to sync receipts.",
        latestSyncBadge: null,
        isConnected: false,
      },
    });

  it("opens KYC as its own screen: the requests, no Mail tabs, no Mail brief", async () => {
    render(<ProfileReceiptsPage surface="kyc" />);
    expect(await screen.findByText("KYC requests")).toBeVisible();
    expect(screen.getByText("KYC")).toBeVisible();
    expect(screen.getByText("Review information requests and approve each response.")).toBeVisible();
    // Not a Mail tab: nothing of Mail's own chrome is on this screen.
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByTestId("mail-followups")).toBeNull();
    expect(screen.queryByRole("region", { name: "Mail tools" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Gmail not connected" })).toBeNull();
  });

  it("never lets a stale KYC value select a Mail tab", async () => {
    render(<ProfileReceiptsPage forceWorkspace="kyc" />);
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "KYC" })).toBeNull();
    expect(screen.queryByText("KYC requests")).toBeNull();
  });

  it("shows the shared Mail status card on the KYC screen when Mail is not connected", async () => {
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedKycView());
    render(<ProfileReceiptsPage surface="kyc" />);

    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("heading", { name: "Gmail not connected" })).toBeVisible();
    // One accessible connection action.
    expect(screen.queryByText("KYC requests")).toBeNull();
    expect(screen.getAllByRole("button", { name: /connect (g)?mail/i })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /^connect gmail$/i }));
    await waitFor(() =>
      expect(GmailReceiptsService.startConnect).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-123", purpose: "full" }),
      ),
    );
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it("offers Reconnect Mail in the shared KYC card when permission was revoked", () => {
    const view = disconnectedKycView();
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({ ...view, status: { ...view.status, revoked: true } }),
    );
    render(<ProfileReceiptsPage surface="kyc" />);
    expect(screen.getByRole("heading", { name: "Reconnect Gmail" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connect Gmail" })).toBeNull();
  });

  it("keeps the status card and its retry on the KYC screen when Gmail status fails", () => {
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({ ...disconnectedKycView(), statusError: "Mail status is unavailable." }),
    );
    render(<ProfileReceiptsPage surface="kyc" />);
    expect(screen.getByRole("heading", { name: "Couldn't check Mail" })).toBeVisible();
    expect(screen.getByRole("button", { name: /retry mail status/i })).toBeVisible();
  });

  it("hides Disconnect for a disconnected remembered account and restores it after reconnect", async () => {
    const connected = makeGmailView();
    mocks.useGmailConnectorStatus.mockReturnValue(makeGmailView({
      status: { ...connected.status, connected: false, status: "disconnected", revoked: true, google_email: "akshat@example.com" },
      presentation: { ...connected.presentation, state: "disconnected", isConnected: false },
    }));
    const { rerender } = render(<ProfileReceiptsPage />);
    expect(
      await screen.findByRole("button", { name: /connect gmail/i }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /disconnect/i }),
    ).not.toBeInTheDocument();

    mocks.useGmailConnectorStatus.mockReturnValue(connected);
    rerender(<ProfileReceiptsPage />);
    expect(await screen.findByRole("button", { name: "Manage mailboxes" })).toBeVisible();
    expect(await openDisconnectConfirmation()).toBeVisible();
  });

  it("offers no way into KYC from Follow-ups", async () => {
    render(<ProfileReceiptsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    // The tab opens the Follow-ups themselves, with no buttons around them.
    expect(await screen.findByTestId("mail-followups")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open tracked conversations" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View Overview follow-ups" })).toBeNull();
    expect(screen.queryByTestId("open-kyc")).toBeNull();
    expect(screen.queryByText("Requests for your details")).toBeNull();
    expect(screen.queryByRole("button", { name: /review requests/i })).toBeNull();
    expect(screen.queryByText("KYC requests")).toBeNull();
  });

  it("keeps the KYC screen open across a secure-session remount", async () => {
    const firstMount = render(<ProfileReceiptsPage surface="kyc" />);
    expect(await screen.findByText("KYC requests")).toBeVisible();

    // OnboardingJourneyGuard temporarily unmounts protected routes while a
    // slow foreground session validation settles.
    firstMount.unmount();
    render(<ProfileReceiptsPage surface="kyc" />);

    expect(await screen.findByText("KYC requests")).toBeVisible();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("returns to the tab Mail was left on, for the same mailbox, after a draft in Chat", async () => {
    const firstMount = render(<ProfileReceiptsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    expect(screen.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute("aria-selected", "true");

    // Back to Mail from the draft mounts the page again.
    firstMount.unmount();
    render(<ProfileReceiptsPage />);

    expect(screen.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("mail-followups")).toBeVisible();
    // The mailbox the person was in is still the one shown.
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("akshat@example.com");
  });

  it("opens a Feed-requested workspace over the saved session tab", async () => {
    const firstMount = render(<ProfileReceiptsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Follow-ups" }));
    expect(screen.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    firstMount.unmount();

    const feedMount = render(<ProfileReceiptsPage forceWorkspace="receipts" />);
    expect(screen.getByRole("tab", { name: "Receipts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    feedMount.unmount();

    render(<ProfileReceiptsPage />);
    expect(screen.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("falls back to same-window OAuth when the retained popup is unavailable", async () => {
    const retainedPopup = mocks.gmailOAuthPopup.popup;
    (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup =
      null;
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );

    try {
      render(<ProfileReceiptsPage initialWorkspace="receipts" />);

      fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));

      await waitFor(() => {
        expect(GmailReceiptsService.startConnect).toHaveBeenCalledWith({
          idToken: "token-abc",
          userId: "user-123",
          loginHint: "akshat@example.com",
          includeGrantedScopes: true,
          purpose: "full",
        });
        expect(assignWindowLocation).toHaveBeenCalledWith(
          "https://accounts.google.com/o/oauth2/v2/auth",
        );
      });
      expect(mocks.gmailOAuthPopup.navigate).not.toHaveBeenCalled();
      expect(mocks.gmailOAuthPopup.persist).toHaveBeenCalledWith(
        window,
        mocks.gmailOAuthPopup.attempt,
      );
      expect(mocks.toast.error).not.toHaveBeenCalled();
    } finally {
      (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup =
        retainedPopup;
    }
  });

  // A full-page sign-in comes back through the shared return page. Where it came from is remembered only
  // for the KYC screen; Mail and setup start with nothing remembered, whatever was left behind.
  async function startFullPageConnect(ui: React.ReactElement) {
    const retainedPopup = mocks.gmailOAuthPopup.popup;
    (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup = null;
    try {
      render(ui);
      fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
      await waitFor(() =>
        expect(assignWindowLocation).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth"),
      );
    } finally {
      (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup = retainedPopup;
    }
  }

  it("remembers that a full-page sign-in was started from the KYC screen", async () => {
    window.sessionStorage.clear();
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedKycView());

    await startFullPageConnect(<ProfileReceiptsPage surface="kyc" />);

    expect(readGmailConnectReturn("user-123")).toBe("/one/kyc");
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("remembers nothing for a full-page sign-in started from Mail, and drops a stale KYC mark", async () => {
    window.sessionStorage.clear();
    rememberGmailConnectReturn("user-123", "/one/kyc");
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedKycView());

    await startFullPageConnect(<ProfileReceiptsPage />);

    expect(readGmailConnectReturn("user-123")).toBeNull();
    expect(window.sessionStorage.getItem("hushh.gmail.connect_return.v1")).toBeNull();
  });

  it("keeps setup's own return for a full-page sign-in started from onboarding, and drops a stale KYC mark", async () => {
    window.sessionStorage.clear();
    rememberGmailConnectReturn("user-123", "/one/kyc");
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedKycView());
    mocks.preVaultUserStateService.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "capability_setup",
      onboardingActiveCapability: "gmail",
      onboardingJourneyUpdatedAt: 456,
    });

    await startFullPageConnect(<ProfileReceiptsPage journeyVariant="onboarding" />);

    expect(mocks.preVaultUserStateService.syncOnboardingJourney).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "external_connector", activeCapability: "gmail", callbackState: "pending" }),
    );
    expect(window.sessionStorage.getItem("one_onboarding_connector_intent_v1")).not.toBeNull();
    expect(readGmailConnectReturn("user-123")).toBeNull();
  });

  it("forgets the KYC mark when the sign-in could not be started", async () => {
    window.sessionStorage.clear();
    rememberGmailConnectReturn("user-123", "/one/kyc");
    mocks.useGmailConnectorStatus.mockReturnValue(disconnectedKycView());
    vi.mocked(GmailReceiptsService.startConnect).mockRejectedValueOnce(new Error("offline"));
    const retainedPopup = mocks.gmailOAuthPopup.popup;
    (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup = null;
    try {
      render(<ProfileReceiptsPage surface="kyc" />);
      fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));
      await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    } finally {
      (mocks.gmailOAuthPopup as { popup: typeof retainedPopup | null }).popup = retainedPopup;
    }

    expect(assignWindowLocation).not.toHaveBeenCalled();
    expect(readGmailConnectReturn("user-123")).toBeNull();
  });

  it("uses native Gmail OAuth without launching browser OAuth inside the native iOS shell", async () => {
    mocks.capacitor.isNativePlatform.mockReturnValue(true);
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );

    render(<ProfileReceiptsPage journeyVariant="onboarding" />);

    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));

    await waitFor(() => {
      expect(GmailReceiptsService.startNativeConnect).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        purpose: "send",
      });
      expect(mocks.hushhAuth.connectGmail).toHaveBeenCalledWith({
        serverClientId: "native-client-id",
        purpose: "send",
        preserveModify: false,
      });
      expect(GmailReceiptsService.completeNativeConnect).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        serverAuthCode: "native-auth-code",
        purpose: "send",
      });
    });
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith(
      "Gmail connected. You can read and send after reviewing each email.",
    ));
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.gmailOAuthPopup.open).not.toHaveBeenCalled();
    expect(GmailReceiptsService.startConnect).not.toHaveBeenCalled();
    expect(assignWindowLocation).not.toHaveBeenCalled();
    expect(mocks.gmailOAuthPopup.navigate).not.toHaveBeenCalled();
    expect(
      mocks.preVaultUserStateService.syncOnboardingJourney,
    ).not.toHaveBeenCalled();
  });

  it("records a dismissed native Gmail consent sheet as a terminal outcome", async () => {
    mocks.capacitor.isNativePlatform.mockReturnValue(true);
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );
    const cancellation = { code: "USER_CANCELLED" };
    mocks.hushhAuth.connectGmail.mockRejectedValueOnce(cancellation);

    render(<ProfileReceiptsPage journeyVariant="onboarding" />);
    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));

    await waitFor(() => {
      expect(
        GmailReceiptsService.recordConsentFailure,
      ).toHaveBeenCalledWith(cancellation, "user-123");
    });
    expect(GmailReceiptsService.completeNativeConnect).not.toHaveBeenCalled();
  });

  it("continues onboarding Gmail OAuth when iOS blocks popup session storage", async () => {
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        status: {
          configured: true,
          connected: false,
          status: "disconnected",
          scope_csv: null,
          last_sync_status: null,
          auto_sync_enabled: false,
          revoked: false,
          latest_run: null,
          google_email: null,
        },
        presentation: {
          state: "disconnected",
          badgeLabel: "Not connected",
          description: "Gmail not connected.",
          latestSyncText: "Connect once to sync receipts.",
          latestSyncBadge: null,
          isConnected: false,
        },
      }),
    );
    mocks.preVaultUserStateService.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "capability_setup",
      onboardingActiveCapability: "gmail",
      onboardingJourneyUpdatedAt: 456,
    });
    mocks.gmailOAuthPopup.popup.sessionStorage.setItem.mockImplementation(
      () => {
        throw new Error("iOS blocked popup sessionStorage");
      },
    );

    render(<ProfileReceiptsPage journeyVariant="onboarding" />);

    fireEvent.click(screen.getByRole("button", { name: /connect gmail/i }));

    await waitFor(() => {
      expect(
        mocks.preVaultUserStateService.syncOnboardingJourney,
      ).toHaveBeenCalledWith({
        userId: "user-123",
        phase: "external_connector",
        activeCapability: "gmail",
        callbackState: "pending",
        callbackAttemptId: expect.any(String),
        expectedJourneyUpdatedAt: 456,
      });
      expect(mocks.gmailOAuthPopup.navigate).toHaveBeenCalledWith(
        mocks.gmailOAuthPopup.popup,
        "https://accounts.google.com/o/oauth2/v2/auth",
      );
    });
    expect(mocks.gmailOAuthPopup.popup.close).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    consoleWarn.mockRestore();
  });

  it("allows Gmail setup to finish as soon as the connector is verified", () => {
    const finishSetup = vi.fn();
    const skipSetup = vi.fn();
    mocks.useGmailConnectorStatus.mockReturnValue(
      makeGmailView({
        syncRun: {
          run_id: "background-backfill",
          user_id: "user-123",
          trigger_source: "connect",
          sync_mode: "backfill",
          status: "running",
          listed_count: 0,
          filtered_count: 0,
          synced_count: 0,
          extracted_count: 0,
          duplicates_dropped: 0,
          extraction_success_rate: 0,
        },
        presentation: {
          state: "connected_backfill_running",
          badgeLabel: "Connected",
          description: "Gmail is connected and scanning in the background.",
          latestSyncText: "Scanning recent receipts.",
          latestSyncBadge: null,
          isConnected: true,
        },
      }),
    );

    render(
      <ProfileReceiptsPage
        journeyVariant="onboarding"
        onFinishSetup={finishSetup}
        onSkipSetup={skipSetup}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /finish mail setup/i }),
    );

    expect(finishSetup).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: /skip mail setup/i }),
    ).toBeNull();
    expect(screen.getByTestId("recent-receipts")).toBeVisible();
  });

  it("hands One an explicit Compose intent for the reviewed draft card, not a prompt", () => {
    useOneConversationSession.getState().clearSession();
    render(<ProfileReceiptsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Compose" }));

    expect(mocks.navigateToAgentChat).toHaveBeenCalledOnce();
    const handoff = useOneConversationSession.getState().pendingHandoff;
    expect(handoff).toMatchObject({
      reason: "user_requested",
      mailCompose: { ownerId: "user-123", intent: "compose" },
    });
    // No demonstration prompt and no transcript: nothing is drafted for them.
    expect(handoff?.emailDraftInstruction ?? null).toBeNull();
    expect(handoff?.transcript ?? null).toBeNull();
  });

  it("opens exactly the same items in Follow-ups from 'All N in Follow-ups', with the real count", async () => {
    const make = (name: string) => ({
      id: `att_${name}`, kind: "reply", title: `Reply to ${name}`, reason: "They asked you something.", context: null,
      person: name, due: null, term: null,
      action: { kind: "draft_reply", sourceId: `ms1.${name.padEnd(24, "x")}`, draft: null },
      evidence: [{ sourceId: `ms1.${name.padEnd(24, "x")}`, from: name, on: "2026-11-20", direction: "received", quote: `Question from ${name} here` }],
      obligations: [{
        id: `obl_${name}`, kind: "reply", title: `Reply to ${name}`, reason: "They asked you something.", due: null, term: null,
        status: "open", resolution: null,
        evidence: [{ sourceId: `ms1.${name.padEnd(24, "x")}`, from: name, on: "2026-11-20", direction: "received", quote: `Question from ${name} here` }],
      }],
    });
    const names = ["Asha", "Bela", "Chet", "Dev", "Esha"];
    mocks.mailBrief.mockReturnValue(briefState({ attention: names.map(make) }));
    render(<ProfileReceiptsPage />);

    const overview = within(screen.getByRole("tabpanel", { name: "Overview" }));
    expect(overview.getAllByTestId("attention-card")).toHaveLength(4);
    // The header counts everything that needs the owner, not just what fits on the Overview.
    expect(screen.getByTestId("mail-attention-count")).toHaveTextContent("5");

    fireEvent.click(overview.getByRole("button", { name: "All 5 in Follow-ups" }));
    expect(screen.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute("aria-selected", "true");
    const followups = within(screen.getByRole("tabpanel", { name: "Follow-ups" }));
    expect((await followups.findAllByTestId("attention-card")).map((card) => within(card).getByRole("heading").textContent)).toEqual(
      names.map((name) => `Reply to ${name}`),
    );
  });

  it("walks a card to its evidence, then to an editable draft on that thread, and Decline sends nothing", async () => {
    const SOURCE = `ms1.${"promise".padEnd(24, "x")}`;
    const QUOTE = "I will send the signed document by 20 Nov";
    mocks.mailBrief.mockReturnValue(
      briefState({
        attention: [
          {
            id: "att_signed",
            kind: "follow_up",
            title: "Get the signed document",
            reason: "Maya said she would send it by 20 Nov and nothing has arrived.",
            context: "IIT KGP",
            person: "Maya Rao",
            due: { date: "2026-11-20", role: "promised", label: "Promised 20 November" },
            term: null,
            action: { kind: "draft_followup", sourceId: SOURCE, draft: "Could you send the signed document when you can?" },
            evidence: [{ sourceId: SOURCE, from: "Maya Rao", on: "2026-11-18", direction: "received", quote: QUOTE }],
            obligations: [{
              id: "obl_signed", kind: "follow_up", title: "Get the signed document",
              reason: "Maya said she would send it by 20 Nov and nothing has arrived.",
              due: { date: "2026-11-20", role: "promised", label: "Promised 20 November" }, term: null,
              status: "open", resolution: null,
              evidence: [{ sourceId: SOURCE, from: "Maya Rao", on: "2026-11-18", direction: "received", quote: QUOTE }],
            }],
          },
        ],
      }),
    );
    mocks.openMailMessage.mockResolvedValue({
      account: "google-sub-1",
      message: { sourceId: SOURCE, subject: "Signed document", sender: "Maya Rao", receivedAt: "2026-11-18T10:00:00+00:00",
        unread: false, body: `Hi, ${QUOTE}. Thanks!`, bodyTruncated: false },
    });
    mocks.prepareMailReply.mockResolvedValue({
      account: "google-sub-1",
      reply: { sourceMailRef: `rs1.${"r".repeat(40)}`, to: "maya@example.com", recipientLabel: "Maya Rao",
        subject: "Re: Signed document", expiresInSeconds: 900 },
    });
    useOneConversationSession.getState().clearSession();
    render(<ProfileReceiptsPage />);

    // 1. The card says who, what and when. (Follow-ups is a retained, inert pane; the Overview is the live one.)
    const overview = within(screen.getByRole("tabpanel", { name: "Overview" }));
    expect(overview.getByText("IIT KGP · Follow-up")).toBeVisible();
    expect(overview.getByTestId("attention-meta")).toHaveTextContent("Promised 20 November");

    // 2. Why this? opens the exact message the card rests on, with the quoted words marked.
    fireEvent.click(overview.getByRole("button", { name: "Why this?" }));
    fireEvent.click(await screen.findByRole("button", { name: "View email" }));
    expect(await screen.findByTestId("brief-quote-mark")).toHaveTextContent(QUOTE);
    expect(mocks.openMailMessage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: SOURCE }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("brief-message")).toBeNull());

    // 3. Draft follow-up prepares a reply on that very message and hands it to the reviewed card.
    fireEvent.click(overview.getByRole("button", { name: "Draft follow-up" }));
    await waitFor(() => expect(mocks.navigateToAgentChat).toHaveBeenCalledOnce());
    expect(mocks.prepareMailReply).toHaveBeenCalledWith(expect.objectContaining({ sourceId: SOURCE }));
    const compose = useOneConversationSession.getState().pendingHandoff?.mailCompose;
    expect(compose).toMatchObject({ ownerId: "user-123", intent: "reply", reply: { sourceId: SOURCE, to: "maya@example.com" } });

    // 4. The real card opens on that thread with the draft, and the draft stays the person's to edit.
    const card = mailHandoffCard(compose!, "user-123")!;
    expect(card.draft).toMatchObject({ to: "maya@example.com", subject: "Re: Signed document" });
    const onDismiss = vi.fn();
    const onSent = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction={card.instruction}
        initialDraft={card.draft}
        sourceBoundReply={createSourceBoundEmailReply({ workflowId: null, sourceMailRef: card.draft!.sourceMailRef, envelope: card.draft })}
        sourceBoundEnvelope={{ to: card.draft!.to, subject: card.draft!.subject }}
        getAuth={async () => ({ firebaseIdToken: "firebase-token", vaultOwnerToken: "vault-token" })}
        onRequireVault={vi.fn()}
        onDismiss={onDismiss}
        onSent={onSent}
      />,
    );
    const editor = screen.getByTestId("one-email-draft-message");
    expect(editor).toHaveTextContent("Could you send the signed document when you can?");
    // The recipient and subject are the verified ones from that message, read-only; only the body is the person's.
    expect(screen.getByTestId("one-email-draft-source-bound-to")).toHaveValue("maya@example.com");
    expect(screen.getByTestId("one-email-draft-source-bound-subject")).toHaveValue("Re: Signed document");

    // 5. Decline closes it. Nothing was prepared for delivery, sent, saved or marked done.
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onSent).not.toHaveBeenCalled();
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    expect(EmailDeliveryService.saveGmailDraft).not.toHaveBeenCalled();
  });

  it("keeps Mail connected when disconnect confirmation is canceled", async () => {
    render(<ProfileReceiptsPage />);
    const confirmation = await openDisconnectConfirmation();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Keep connected" }));
    expect(gmailView.disconnectGmail).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mail-disconnect-confirm")).toBeNull();
    expect(activityAttempts).toEqual([]);
  });

  it.each(["failed", "timeout", "retired-owner"])("PLG keeps disconnect %s distinct from a confirmed result", async (result) => {
    let reject!: (reason: Error) => void;
    gmailView.disconnectGmail.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    const rendered = render(<ProfileReceiptsPage />);
    await openDisconnectConfirmation();
    fireEvent.click(screen.getByTestId("mail-disconnect-confirm-action"));
    await waitFor(() => expect(gmailView.disconnectGmail).toHaveBeenCalledOnce());
    expect(activityAttempts).toHaveLength(1);
    const attempt = activityAttempts[0];
    expect(attempt).toMatchObject({ actionId: "profile.gmail.disconnect", ownerId: "user-123" });
    expect(attempt.started).toHaveBeenCalledOnce();
    expect(attempt.settled).not.toHaveBeenCalled();
    if (result === "retired-owner") {
      mocks.useAuth.mockReturnValue({ user: null, userId: null, loading: false });
      publishValidatedAuthSessionOwner(null);
      rendered.rerender(<ProfileReceiptsPage />);
    }
    await act(async () => reject(Object.assign(new Error("controlled disconnect error"), { name: result === "timeout" ? "TimeoutError" : "Error" })));
    if (result === "failed") expect(attempt.settled).toHaveBeenCalledExactlyOnceWith("failed");
    else expect(attempt.settled).not.toHaveBeenCalled();
  });

  it.each(["returned", "failed", "timeout", "partial", "retired-owner"])("PLG records only an explicit receipt retry and its actual result: %s", async (result) => {
    vi.mocked(GmailReceiptsService.scanReceipts).mockRejectedValueOnce(new Error("controlled initial scan failure"));
    const rendered = render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(activityAttempts).toEqual([]);
    let finish!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    let fail!: (error: Error) => void;
    vi.mocked(GmailReceiptsService.scanReceipts).mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(2));
    expect(activityAttempts).toHaveLength(1);
    const attempt = activityAttempts[0];
    expect(attempt).toMatchObject({ actionId: "profile.gmail.sync_now", ownerId: "user-123" });
    expect(attempt.started).toHaveBeenCalledOnce();
    expect(attempt.settled).not.toHaveBeenCalled();
    if (result === "retired-owner") {
      mocks.useAuth.mockReturnValue({ user: null, userId: null, loading: false });
      publishValidatedAuthSessionOwner(null);
      rendered.rerender(<ProfileReceiptsPage initialWorkspace="receipts" />);
    }
    await act(async () => {
      if (["returned", "partial", "retired-owner"].includes(result)) finish({ items: [], page: 1, per_page: 20, total: 0, has_more: false, coverage: { ...makeLiveCoverage(1), reached_limit: result === "partial" } });
      else fail(Object.assign(new Error("controlled retry failure"), { name: result === "timeout" ? "TimeoutError" : "Error" }));
    });
    await waitFor(() => expect(MailReceiptResourceService.peek("user-123", "akshat@example.com").refreshing).toBe(false));
    if (result === "returned" || result === "failed") await waitFor(() => expect(attempt.settled).toHaveBeenCalledExactlyOnceWith(result));
    else expect(attempt.settled).not.toHaveBeenCalled();
  });

  it("keeps receipt fetching behind the receipt tab without an overview sync card", async () => {
    render(<ProfileReceiptsPage />);
    expect(screen.queryByTestId("mail-receipt-sync")).not.toBeInTheDocument();
    expect(GmailReceiptsService.listReceipts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Receipts" }));
    await startReceiptSync();
    expect(GmailReceiptsService.listReceipts).toHaveBeenCalledTimes(1);
    await screen.findByText(/No saved receipts yet/i);
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(screen.queryByTestId("mail-receipt-sync")).not.toBeInTheDocument();
  });

  it("deletes the Gmail receipt cache when disconnecting", async () => {
    let finishOlder!: (value: Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>) => void;
    const pendingOlder = new Promise<Awaited<ReturnType<typeof GmailReceiptsService.scanReceipts>>>((resolve) => { finishOlder = resolve; });
    vi.mocked(GmailReceiptsService.scanReceipts).mockImplementationOnce(async () => ({
      items: [makeReceipt(1, "Stored Shop")], page: 1, per_page: 6, total: 2, has_more: true,
      next_cursor: "page-two", coverage: makeLiveCoverage(1),
    })).mockImplementationOnce(() => pendingOlder);
    gmailView.disconnectGmail.mockImplementation(async () => {
      clearCachedGmailReceipts("user-123");
      return {
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "gmail.readonly",
      last_sync_status: "completed",
      auto_sync_enabled: false,
      revoked: true,
      latest_run: null,
      google_email: "akshat@example.com",
      };
    });

    render(<ProfileReceiptsPage initialWorkspace="receipts" />);
    await startReceiptSync();

    expect((await screen.findAllByText("Stored Shop")).length).toBeGreaterThan(
      0,
    );
    await waitFor(() => expect(GmailReceiptsService.scanReceipts).toHaveBeenCalledTimes(2));
    expect((await loadReceiptSnapshot(testStoreSession, "akshat@example.com"))?.value.rows).toHaveLength(1);
    // Disconnect is available through Manage mailboxes, which names the mailbox before anything is deleted.
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(within(await openDisconnectConfirmation()).getByText(/^Disconnect \S+@\S+\?$/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("mail-disconnect-confirm-action"));

    await waitFor(() => {
      expect(gmailView.disconnectGmail).toHaveBeenCalledTimes(1);
    });
    expect(mocks.toast.promise).toHaveBeenCalledWith(expect.any(Promise), expect.objectContaining({ loading: "Disconnecting Gmail..." }));
    // Whether saved receipts remain is read after the disconnect stopped every receipt sync.
    const [disconnected, toastOptions] = mocks.toast.promise.mock.calls.at(-1)!;
    expect(toastOptions.success(await disconnected)).toBe("Gmail disconnected. Saved receipts stay; reconnect to open the originals.");
    await waitFor(() => {
      expect(screen.queryByText("Stored Shop")).toBeNull();
    });
    await act(async () => { finishOlder({ items: [makeReceipt(2, "Late Shop")], page: 2, per_page: 6, total: 2, has_more: false, coverage: makeLiveCoverage(2) }); await pendingOlder; });
    expect(getCachedGmailReceipts("user-123", "akshat@example.com")).toBeNull();
    expect(screen.queryByText("Late Shop")).toBeNull();
    expect(activityAttempts).toHaveLength(1);
    expect(activityAttempts[0]).toMatchObject({ actionId: "profile.gmail.disconnect", ownerId: "user-123" });
    expect(activityAttempts[0].started).toHaveBeenCalledOnce();
    expect(activityAttempts[0].settled).toHaveBeenCalledExactlyOnceWith("returned");
  });
});
