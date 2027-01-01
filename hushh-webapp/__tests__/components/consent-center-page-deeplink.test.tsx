import { Profiler } from "react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ConsentCenterPage } from "@/components/consent/consent-center-page";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

const mocks = vi.hoisted(() => ({
  openProfilePane: vi.fn(),
  loadExchange: vi.fn(),
  scheduleIdleSteps: vi.fn((_steps: Array<() => void>) => vi.fn()),
  push: vi.fn(),
  replace: vi.fn(),
  pathname: "/consents",
  nativeEnabled: false,
  nativeOptions: null as null | { active: boolean; content: { sections: Array<{ rows: Array<{ id: string; label: string }> }> }; actions: Map<string, () => Promise<unknown>> },
  retireNative: vi.fn().mockResolvedValue(true),
  getIdToken: vi.fn().mockResolvedValue("id-token"),
  getVaultOwnerToken: vi.fn(() => "vault-token"),
  isVaultUnlocked: true,
  vaultKey: null as string | null,
  toastShow: vi.fn(),
  toastDismiss: vi.fn(),
  search:
    "tab=pending&requestId=req_deep&from=%2Fone%2Fconnected-systems%2Fsalesforce-fsc-customer0",
  getSummary: vi.fn(),
  getCenter: vi.fn(),
  listEntries: vi.fn(),
  listConnectionsPage: vi.fn(),
  clearHistory: vi.fn(),
  lookupPendingRequests: vi.fn(),
  handleApprove: vi.fn(),
  handleDeny: vi.fn(),
  handleRevoke: vi.fn(),
  handleLocationApprove: vi.fn(),
  handleLocationDeny: vi.fn(),
  handleLocationRevoke: vi.fn(),
  connectionAccept: vi.fn(),
  connectionReject: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  handleApproveBundle: vi.fn(),
  handleDenyBundle: vi.fn(),
  handleDecideBundle: vi.fn(),
  consentActionOptions: null as null | {
    onActionComplete?: (detail: {
      action: "approve" | "deny" | "revoke";
      requestId?: string;
      scope?: string;
      source: "consent_actions";
    }) => void;
  },
  sharePreviewState: { status: "idle" } as Record<string, unknown>,
  busyRequestIds: new Set<string>(),
  snapshots: new Map<string, object>(),
  cacheSubscribers: new Set<
    (event: { type: string; key?: string; keys?: string[] }) => void
  >(),

  busyScopes: new Set<string>(),
  activeAction: null as null | {
    key: string;
    kind: "approve" | "deny" | "revoke";
    requestId?: string;
    scope?: string;
  },
}));

vi.mock("@/lib/perf/idle-scheduler", async (original) => ({
  ...await original<typeof import("@/lib/perf/idle-scheduler")>(),
  scheduleIdleSteps: mocks.scheduleIdleSteps,
}));

// Each cold-entry case needs a fresh module closure regardless of test order.
async function coldAccessPage(scenario: string) {
  // Isolate just the page. Resetting the whole graph re-registers Capacitor plugins.
  const page = await vi.importActual<typeof import("@/components/consent/consent-center-page")>(
    `@/components/consent/consent-center-page.tsx?review=${scenario}`,
  );
  return page.ConsentCenterPage;
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("@/lib/capacitor/use-native-workspace", () => ({
  useNativeWorkspacePresentation: () => ({ owner: {}, status: { held: false }, retireForWeb: mocks.retireNative }),
  useNativeWorkspace: (options: typeof mocks.nativeOptions) => {
    mocks.nativeOptions = options;
    return mocks.nativeEnabled && options?.active ? "native" : "web";
  },
}));
vi.mock("@/lib/capacitor/native-presentation-policy", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/capacitor/native-presentation-policy")>(),
  customNativePresentationEnabled: () => mocks.nativeEnabled,
}));
vi.mock("@/lib/capacitor/session-privacy", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/capacitor/session-privacy")>(),
  nativePrivacyCanInteract: () => true,
  nativePrivacyObservation: () => ({ state: { appIsActive: true, shielded: false, generation: 1 } }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "user-1", getIdToken: mocks.getIdToken },
    userId: "user-1",
    loading: false,
  }),
}));

vi.mock("@/components/consent/document-share-review", () => ({
  DocumentShareReview: ({ requestId }: { requestId: string }) => <div data-testid="private-document-review">{requestId}</div>,
}));

vi.mock("@/components/consent/scope-commerce-request-panel", () => ({
  ScopeCommerceRequestPanel: ({ requestId }: { requestId: string }) => <div data-testid="focused-sharing-agreement">{requestId}</div>,
}));

// This suite checks Consent Center deep-link routing. The typed review router
// has its own tests; keep this fixture independent of Drive status transport.
vi.mock("@/components/consent/calendar-meeting-review-card", () => ({
  DocumentRequestReviewRouter: ({ requestId }: { requestId: string }) => <div data-testid="private-document-review">{requestId}</div>,
}));

vi.mock("@/lib/navigation/profile-pane", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/navigation/profile-pane")>()),
  openProfilePane: mocks.openProfilePane,
}));

vi.mock("@/components/consent/exchange-envelope-open-panel", () => ({
  get ExchangeEnvelopeOpenPanel() {
    mocks.loadExchange();
    return function ExchangeEnvelopePanel({ envelopeId }: { envelopeId: string }) {
      return <div data-testid="exchange-envelope-panel">{envelopeId}</div>;
    };
  },
}));

vi.mock("@/components/consent/answer-request-card", () => ({
  AnswerRequestCard: ({ requestId }: { requestId: string }) => (
    <div data-testid="answer-request-card">{requestId}</div>
  ),
}));

vi.mock("@/components/consent/drive-query-request-card", () => ({
  DriveQueryRequestCard: ({ requestId, direction }: { requestId: string; direction?: string }) => (
    <div data-testid="drive-query-card" data-direction={direction ?? ""}>{requestId}</div>
  ),
}));

// CapabilityExploreCard reads useAuth from the firebase context directly, not
// via the @/hooks/use-auth re-export, so it needs its own stub here.
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: { uid: "user-1", getIdToken: mocks.getIdToken },
    userId: "user-1",
    loading: false,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    getVaultOwnerToken: mocks.getVaultOwnerToken,
    isVaultUnlocked: mocks.isVaultUnlocked,
    vaultKey: mocks.vaultKey,
  }),
}));

// The unlock step is the whole vault ceremony; these tests only need to see
// that it opened, and to close it.
vi.mock("@/components/consent/owner-consent-unlock-prompt", () => ({
  OwnerConsentUnlockPrompt: ({
    prompt,
  }: {
    prompt: { open: boolean; title: string; cancel: () => void };
  }) =>
    prompt.open ? (
      <div role="alertdialog" aria-label={prompt.title}>
        <button type="button" onClick={prompt.cancel}>
          Not now
        </button>
      </div>
    ) : null,
}));

vi.mock("@/lib/one-marketplace/delivery-sweep", () => ({
  runMarketplaceDeliverySweep: vi.fn().mockResolvedValue({ delivered: 0 }),
}));

vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: {
    accept: mocks.connectionAccept,
    reject: mocks.connectionReject,
    listConnectionsPage: mocks.listConnectionsPage,
  },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toastShow, {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    dismiss: mocks.toastDismiss,
  }),
}));

// The on-device preview decrypts the owner's memory; these tests only need
// to control what it reports.
vi.mock("@/lib/consent/consent-share-preview", () => ({
  useConsentSharePreview: () => mocks.sharePreviewState,
}));

vi.mock("@/lib/consent", () => ({
  useConsentActions: (options: typeof mocks.consentActionOptions) => {
    mocks.consentActionOptions = options;
    return {
    handleApprove: mocks.handleApprove,
    handleApproveBundle: mocks.handleApproveBundle,
    handleDecideBundle: mocks.handleDecideBundle,
    handleDeny: mocks.handleDeny,
    handleDenyBundle: mocks.handleDenyBundle,
    handleRevoke: mocks.handleRevoke,
    activeAction: mocks.activeAction,
    activeActions: mocks.activeAction ? [mocks.activeAction] : [],
    isRequestBusy: (requestId?: string | null) =>
      mocks.busyRequestIds.has(String(requestId || "")),
    isScopeBusy: (scope?: string | null) =>
      mocks.busyScopes.has(String(scope || "")),
    };
  },
  // One Location rows route through a dedicated hook; non-location consents
  // never touch it, so a no-op mock is enough for these deep-link tests.
  useOneLocationConsentActions: () => ({
    handleApprove: mocks.handleLocationApprove,
    handleDeny: mocks.handleLocationDeny,
    handleRevoke: mocks.handleLocationRevoke,
    activeAction: null,
    activeActions: [],
    isRequestBusy: () => false,
    isScopeBusy: () => false,
  }),
  // Marketplace rows also route through a dedicated hook; no-op for these tests.
  useMarketplaceConsentActions: () => ({
    handleApprove: vi.fn(),
    handleDeny: vi.fn(),
    handleRevoke: vi.fn(),
    activeAction: null,
    activeActions: [],
    isRequestBusy: () => false,
    isScopeBusy: () => false,
  }),
}));

vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
  useVoiceSurfaceControlTracking: () => ({
    activeControlId: null,
    lastInteractedControlId: null,
  }),
}));

vi.mock("@/lib/cache/request-audit-log", () => ({
  logRequestAudit: vi.fn(),
}));

// These cases exercise route entry and consent events. The independently
// tested pending-request poll uses an aligned wall clock and can fire just
// after mount, making a bookkeeping event look like it triggered a fetch.
// Keep that timer out of these call-count assertions; leave event handling real.
vi.mock("@/lib/feed/use-feed-live-refresh", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/feed/use-feed-live-refresh")>(),
  useFeedPendingConsentRefresh: vi.fn(),
}));

vi.mock("@/lib/services/cache-service", () => ({
  CacheService: {
    getInstance: () => ({
      invalidatePattern: vi.fn(),
      peek: (key: string) => mocks.snapshots.get(key) ?? null,
      subscribe: vi.fn(
        (
          subscriber: (event: {
            type: string;
            key?: string;
            keys?: string[];
          }) => void,
        ) => {
          mocks.cacheSubscribers.add(subscriber);
          return () => mocks.cacheSubscribers.delete(subscriber);
        },
      ),
    }),
  },
  CACHE_KEYS: {
    PKM_METADATA: (userId: string) => `pkm_metadata_${userId}`,
    CONSENT_CENTER_LIST: (...parts: unknown[]) => `list:${parts.join(":")}`,
    CONSENT_CENTER_SUMMARY: (...parts: unknown[]) =>
      `summary:${parts.join(":")}`,
    CONSENT_CENTER: (...parts: unknown[]) => `center:${parts.join(":")}`,
  },
  // Imported transitively (personal-knowledge-model-service reads CACHE_TTL at
  // module init); the mock must export it or the whole import graph fails.
  CACHE_TTL: { SHORT: 30_000, MEDIUM: 300_000, LONG: 3_600_000 },
}));

vi.mock("@/lib/services/consent-center-service", () => ({
  CONSENT_CENTER_PAGE_SIZE: 20,
  ConsentCenterService: {
    getSummary: mocks.getSummary,
    getCenter: mocks.getCenter,
    listEntries: mocks.listEntries,
    clearHistory: mocks.clearHistory,
    lookupPendingRequests: mocks.lookupPendingRequests,
    // Only ever called by HandshakeTimeline, which must NOT render for
    // active_grant entries (see the "does not render a Consent timeline"
    // regression test below). Left unmocked-but-present so an accidental
    // regression that renders it fails loudly instead of throwing on an
    // undefined method.
    getHandshakeHistory: vi.fn().mockResolvedValue({ timeline: [] }),
  },
}));

function publishListCopy(surface: string, data: object, stale: boolean) {
  const key = `list:user-1:one:consents:${surface}::1:20`;
  mocks.snapshots.set(key, {
    data, timestamp: Date.now(), ttl: stale ? -1 : 300_000,
    isStale: stale, isFresh: !stale,
  });
  for (const subscriber of mocks.cacheSubscribers) subscriber({ type: "set", key });
}

function installDesktopMediaQuery() {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1024,
  });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function installMobileMediaQuery() {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 390,
  });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function summaryResponse() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    counts: { pending: 1, active: 0, previous: 0 },
  };
}

function emptyListResponse() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "pending",
    query: "",
    page: 1,
    limit: 20,
    total: 0,
    has_more: false,
    items: [],
  };
}

function pendingListResponse(entry: Record<string, unknown>) {
  return {
    ...emptyListResponse(),
    total: 1,
    items: [entry],
  };
}

/** Kushal's dinner request, as the pending list sends it today. */
function foodRequestEntry() {
  const now = Date.now();
  const decisionDeadline = new Date(now);
  decisionDeadline.setDate(decisionDeadline.getDate() + 7);

  return {
    id: "req_food",
    request_id: "req_food",
    kind: "incoming_request",
    status: "pending",
    action: "REQUESTED",
    allowed_next_action: "review_request",
    scope: "attr.food.preferences.*",
    scope_description: "Preferences",
    counterpart_type: "person",
    counterpart_id: "user-kushal",
    counterpart_label: "Kushal Trivedi",
    counterpart_email: "kushal@example.com",
    reason: "Picking a place for our dinner together",
    // Numeric epoch string, exactly as the pending list serialises it.
    issued_at: String(now - 60_000),
    // Keep the deadline outside the current day: `formatDecideBy` deliberately
    // says "Today" for a same-day deadline.
    approval_timeout_at: decisionDeadline.getTime(),
    metadata: { expiry_hours: 168 },
  };
}

function expectInHiddenSwipePanel(text: string) {
  const panel = screen.getByText(text).closest('[role="tabpanel"]');
  expect(panel?.getAttribute("aria-hidden")).toBe("true");
}

function groupedHistoryListResponse() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "previous",
    query: "",
    page: 1,
    limit: 20,
    total: 1,
    has_more: false,
    items: [
      {
        id: "identifier:macy",
        kind: "history",
        status: "approved",
        action: "CONSENT_GRANTED",
        counterpart_type: "developer",
        counterpart_label: "Macy's CRM",
        issued_at: "2026-06-18T17:30:00.000Z",
        trail_count: 2,
        event_count: 3,
        consent_trails: [
          {
            id: "trail_profile",
            scope: "attr.shopping.profile.*",
            scope_description: "Shopping profile",
            status: "approved",
            action: "CONSENT_GRANTED",
            issued_at: "2026-06-18T17:30:00.000Z",
            latest_request_id: "req_profile",
            event_count: 2,
            events: [
              {
                id: "event_grant",
                request_id: "req_profile",
                status: "approved",
                action: "CONSENT_GRANTED",
                scope_description: "Shopping profile",
                issued_at: "2026-06-18T17:30:00.000Z",
              },
              {
                id: "event_request",
                request_id: "req_profile",
                status: "pending",
                action: "REQUESTED",
                scope_description: "Shopping profile",
                issued_at: "2026-06-18T17:00:00.000Z",
              },
            ],
          },
          {
            id: "trail_receipts",
            scope: "attr.shopping.receipts.*",
            scope_description: "Receipts",
            status: "revoked",
            action: "REVOKED",
            issued_at: "2026-06-17T12:00:00.000Z",
            latest_request_id: "req_receipts",
            event_count: 1,
            events: [
              {
                id: "event_revoke",
                request_id: "req_receipts",
                status: "revoked",
                action: "REVOKED",
                scope_description: "Receipts",
                issued_at: "2026-06-17T12:00:00.000Z",
              },
            ],
          },
        ],
      },
    ],
  };
}

function ownerReceiptsListResponse() {
  const receipts = [
    ["device_removed", "A device's access was removed", "private_agent.device"],
    ["reply_stopped", "A reply was stopped, but a step may already have finished", "private_agent.reply"],
    ["memory_deleted", "Memory was deleted", "private_agent.memory"],
    ["memory_deleted", "Memory was deleted", "private_agent.memory"],
  ].map(([status, scope_description, scope], index) => ({
    id: `trail_${index}`,
    status,
    scope,
    action: status!.toUpperCase(),
    scope_description,
    issued_at: `2026-06-1${8 - index}T17:30:00.000Z`,
    events: [],
  }));
  return {
    ...groupedHistoryListResponse(),
    items: [{
      ...receipts[0],
      id: "identifier:receipts",
      kind: "history",
      counterpart_type: "developer",
      counterpart_id: "personal_agent",
      counterpart_label: "Agent One",
      metadata: { audit_kind: "owner_receipt" },
      consent_trails: receipts,
    }],
  };
}

describe("ConsentCenterPage requestId deep links", () => {
  it.each(["https://foreign.example/sharing", "x".repeat(129)])("ignores malformed paid agreement links and keeps consent review available (%s)", async value => {
    mocks.pathname = "/one/consent";
    mocks.search = `tab=pending&commerceRequestId=${encodeURIComponent(value)}`;
    render(<ConsentCenterPage />);
    await screen.findByRole("textbox");
    expect(screen.queryByTestId("focused-sharing-agreement")).toBeNull();
    expect(mocks.handleApproveBundle).not.toHaveBeenCalled();
  });

  it("routes commerceRequestId links directly into the unified Consent sheet without a separate screen", async () => {
    mocks.pathname = "/one/consent";
    mocks.search = "tab=requests&commerceRequestId=one_person_paid";
    render(<ConsentCenterPage />);
    expect(await screen.findByRole("dialog", { name: "Request details" })).toBeInTheDocument();
    expect(screen.queryByTestId("focused-sharing-agreement")).toBeNull();
  });

  beforeEach(() => {
    publishValidatedAuthSessionOwner("user-1");
    vi.clearAllMocks();
    mocks.pathname = "/consents";
    mocks.nativeEnabled = false;
    mocks.nativeOptions = null;
    mocks.retireNative.mockReset().mockResolvedValue(true);
    mocks.search =
      "tab=pending&requestId=req_deep&from=%2Fone%2Fconnected-systems%2Fsalesforce-fsc-customer0";
    mocks.getVaultOwnerToken.mockImplementation(() => "vault-token");
    mocks.isVaultUnlocked = true;
    mocks.vaultKey = null;
    mocks.getSummary.mockResolvedValue(summaryResponse());
    mocks.getCenter.mockResolvedValue({ connection_requests: [] });
    mocks.listConnectionsPage.mockResolvedValue({
      items: [], page: 1, hasMore: false, totalCount: 0, audience: "all",
    });
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    mocks.handleApprove.mockResolvedValue(undefined);
    mocks.handleDeny.mockResolvedValue(undefined);
    mocks.handleRevoke.mockResolvedValue(undefined);
    mocks.sharePreviewState = { status: "idle" };
    mocks.handleApproveBundle.mockResolvedValue(undefined);
    mocks.handleDenyBundle.mockResolvedValue(undefined);
    mocks.handleDecideBundle.mockResolvedValue(undefined);
    mocks.connectionAccept.mockResolvedValue(undefined);
    mocks.connectionReject.mockResolvedValue(undefined);
    mocks.busyRequestIds = new Set();
    mocks.busyScopes = new Set();
    mocks.snapshots.clear();
    mocks.cacheSubscribers.clear();
    mocks.activeAction = null;
    mocks.lookupPendingRequests.mockResolvedValue({
      items: [
        {
          request_id: "req_deep",
          requester_label: "Macy's CRM",
          scope: "attr.shopping.receipts_memory.*",
          scope_description: "Shopping receipts",
          reason: "Review requested from connected systems.",
          poll_timeout_at: Date.now() + 60_000,
        },
      ],
      missing_request_ids: [],
    });
    installDesktopMediaQuery();
  });

  it("keeps inline requests in the complete React presentation", async () => {
    mocks.pathname = "/one/consent/";
    mocks.nativeEnabled = true;
    mocks.search = "tab=pending";
    mocks.listEntries.mockResolvedValue(pendingListResponse(foodRequestEntry()));
    render(<ConsentCenterPage />);
    expect(await screen.findByText("Kushal Trivedi")).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Decline" })).toBeVisible();
    expect(mocks.nativeOptions?.active).toBe(false);
  });

  it("keeps native retired through delayed detail navigation and returns after the detail closes", async () => {
    mocks.pathname = "/one/consent/";
    mocks.nativeEnabled = true;
    mocks.search = "tab=history";
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    let finishRetirement!: (value: boolean) => void;
    mocks.retireNative.mockImplementation(() => new Promise<boolean>(resolve => { finishRetirement = resolve; }));
    const view = render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.nativeOptions?.content.sections[0]?.rows.some(row => row.label === "Macy's CRM")).toBe(true));
    const options = mocks.nativeOptions!;
    const row = options.content.sections[0]!.rows.find(item => item.label === "Macy's CRM")!;
    let handoff!: Promise<unknown>;
    act(() => { handoff = options.actions.get(row.id)!(); });
    expect(mocks.replace).not.toHaveBeenCalled();
    await act(async () => { finishRetirement(true); await handoff; });
    expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining("requestId="), { scroll: false });
    expect(mocks.nativeOptions?.active).toBe(false);
    view.rerender(<ConsentCenterPage />); // URL has not committed yet.
    expect(mocks.nativeOptions?.active).toBe(false);
    mocks.search = "tab=history&requestId=identifier%3Amacy";
    view.rerender(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.nativeOptions?.active).toBe(false));
    mocks.search = "tab=history";
    view.rerender(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.nativeOptions?.active).toBe(true));
  });

  it("drops a delayed detail handoff after vault lock", async () => {
    mocks.pathname = "/one/consent/";
    mocks.nativeEnabled = true;
    mocks.search = "tab=history";
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    let finishRetirement!: (value: boolean) => void;
    mocks.retireNative.mockImplementation(() => new Promise<boolean>(resolve => { finishRetirement = resolve; }));
    const view = render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.nativeOptions?.content.sections[0]?.rows.some(row => row.label === "Macy's CRM")).toBe(true));
    const options = mocks.nativeOptions!;
    const row = options.content.sections[0]!.rows.find(item => item.label === "Macy's CRM")!;
    let handoff!: Promise<unknown>;
    act(() => { handoff = options.actions.get(row.id)!(); });
    mocks.isVaultUnlocked = false;
    view.rerender(<ConsentCenterPage />);
    await act(async () => { finishRetirement(true); await handoff; });
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(mocks.nativeOptions?.active).toBe(false);
  });

  it("normalizes legacy tab=connections deep links safely onto the Shared tab without rendering a redundant Connections tab", async () => {
    mocks.search = "tab=connections";
    mocks.listEntries.mockResolvedValue(emptyListResponse());

    render(<ConsentCenterPage />);

    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalled());
    const tabList = screen.getByRole("tablist", {
      name: "Access navigation",
    });
    expect(within(tabList).getByRole("tab", { name: "Shared" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(tabList).queryByRole("tab", { name: "Connections" })).toBeNull();
    expect(mocks.listConnectionsPage).not.toHaveBeenCalled();
  });

  it("normalizes legacy tab=relationships deep links safely onto the Shared tab", async () => {
    mocks.search = "tab=relationships";
    mocks.listEntries.mockResolvedValue(emptyListResponse());

    render(<ConsentCenterPage />);

    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalled());
    const tabList = screen.getByRole("tablist", {
      name: "Access navigation",
    });
    expect(within(tabList).getByRole("tab", { name: "Shared" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(mocks.getCenter).not.toHaveBeenCalled();
  });

  it("opens a twelve-item person bundle's sheet straight from its row, with no Review expansion", async () => {
    mocks.search = "tab=pending&bundleId=bundle-professional";
    const pendingItems = Array.from({ length: 12 }, (_, index) => ({
      request_id: `request-${index + 1}`,
      label: `Professional detail ${index + 1}`,
      status: index === 0 ? "granted" : index === 1 ? "denied" : "pending",
      entry:
        index < 2
          ? null
          : {
              id: `request-${index + 1}`,
              request_id: `request-${index + 1}`,
              kind: "incoming_request",
              status: "pending",
              action: "REQUESTED",
              allowed_next_action: "review_request",
              scope: `attr.professional.detail_${index + 1}`,
              scope_description: `Professional detail ${index + 1}`,
              counterpart_type: "person",
              counterpart_label: "A member",
              metadata: { bundle_id: "bundle-professional", expiry_hours: 24 },
            },
    }));
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "bundle:bundle-professional",
        bundle_id: "bundle-professional",
        bundle_complete: true,
        bundle_items: pendingItems,
        kind: "incoming_request",
        status: "pending",
        action: "REQUESTED",
        counterpart_type: "person",
        counterpart_label: "A member",
        scope_description: "12 information items",
        metadata: { bundle_id: "bundle-professional" },
      }),
    );

    const { rerender } = render(<ConsentCenterPage />);

    expect(await screen.findByTestId("consent-bundle-row")).toBeTruthy();
    // One row names the request; nothing is listed or expanded under it.
    const row = screen.getByRole("button", {
      name: "A member, Professional detail 3 and 9 more, review",
    });
    expect(screen.queryAllByTestId("consent-entry-row")).toHaveLength(0);
    expect(screen.queryAllByTestId("consent-bundle-item")).toHaveLength(0);
    expect(screen.queryByText("Review")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "A member" })).toBeNull();

    // Negative control: the old row expanded in place on this tap (a nested
    // list with a "Review" per item) and navigated nowhere.
    fireEvent.click(row);
    expect(screen.queryAllByTestId("consent-bundle-item")).toHaveLength(0);
    expect(screen.queryByText("Review")).toBeNull();
    expect(mocks.replace).toHaveBeenCalledWith(
      expect.stringContaining("requestId=request-3"),
      { scroll: false },
    );
    mocks.search =
      "tab=pending&bundleId=bundle-professional&requestId=request-3";
    rerender(<ConsentCenterPage />);
    expect(
      await screen.findByRole("dialog", { name: "A member" }),
    ).toBeTruthy();
    // The sheet decides the whole request: every item still waiting, named
    // and counted, not only the one that was tapped, each one choosable.
    expect(screen.getByText("Access · 10 items")).toBeTruthy();
    const choice = screen.getByTestId("consent-bundle-choice");
    expect(within(choice).getAllByRole("checkbox")).toHaveLength(10);
    expect(within(choice).getByRole("checkbox", { name: "Professional detail 12" })).toBeChecked();
    expect(within(choice).queryByRole("checkbox", { name: "Professional detail 1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
  });

  // Localhost run 4 (R5): no owner surface could approve part of a request.
  it.each([false, true])("allows only chosen items; model permission requires review of that subset (%s)", async (approveModel) => {
    const member = (id: string, label: string, scope: string) => ({
      id, request_id: id, kind: "incoming_request", status: "pending", action: "REQUESTED",
      allowed_next_action: "review_request", scope, scope_description: label,
      counterpart_type: "person", counterpart_label: "Kushal Trivedi",
      metadata: {
        bundle_id: "bundle-mixed", expiry_hours: 168,
        upfront_price_reviewed: true, commercial_required: id === "request-events",
        request_price_coins: id === "request-events" ? 24 : 0, bundle_price_coins: 24,
        commerce_status: id === "request-events" ? "awaiting_owner" : "free",
      },
    });
    mocks.search = "tab=pending&bundleId=bundle-mixed&requestId=request-food";
    mocks.listEntries.mockResolvedValue(pendingListResponse({
      id: "bundle:bundle-mixed", bundle_id: "bundle-mixed", bundle_complete: true,
      bundle_items: [
        { request_id: "request-food", label: "Food preferences", status: "pending", entry: member("request-food", "Food preferences", "attr.food.preferences.*") },
        { request_id: "request-events", label: "Events", status: "pending", entry: member("request-events", "Events", "attr.financial.events.*") },
      ],
      kind: "incoming_request", status: "pending", action: "REQUESTED", counterpart_type: "person",
      counterpart_label: "Kushal Trivedi", metadata: { bundle_id: "bundle-mixed" },
    }));
    render(<ConsentCenterPage />);
    const dialog = await screen.findByRole("dialog", { name: "Kushal Trivedi" });
    expect(within(screen.getByTestId("consent-bundle-choice")).getAllByRole("checkbox")).toHaveLength(2);
    expect(within(dialog).getByText("Request total")).toBeTruthy();
    expect(within(dialog).getByText("24 Hussh coins ($0.24)")).toBeTruthy();
    expect(within(dialog).queryByRole("link", { name: "View sharing" })).toBeNull();
    const modelPermission = within(dialog).getByRole("checkbox", { name: /selected model/i });
    fireEvent.click(modelPermission);
    expect(modelPermission).toBeChecked();

    fireEvent.click(screen.getByRole("checkbox", { name: "Financial events" }));
    expect(modelPermission).not.toBeChecked();
    if (approveModel) fireEvent.click(modelPermission);
    expect(screen.getByText("Access · 1 of 2 items")).toBeTruthy();
    expect(screen.getByTestId("consent-bundle-choice-summary"))
      .toHaveTextContent("Only Food preferences will be shared. Financial events won't be.");
    fireEvent.click(screen.getByRole("button", { name: "Allow 1 of 2" }));

    await waitFor(() => expect(mocks.handleDecideBundle).toHaveBeenCalledTimes(1));
    const [allow, decline, options] = mocks.handleDecideBundle.mock.calls[0]!;
    expect(allow.map((consent: { id: string }) => consent.id)).toEqual(["request-food"]);
    expect(decline).toEqual(["request-events"]);
    expect(options).toMatchObject({ bundleId: "bundle-mixed", modelProcessingAllowed: approveModel });
    // Negative control: a partial choice never becomes a whole Allow or a whole decline.
    expect(mocks.handleApproveBundle).not.toHaveBeenCalled();
    expect(mocks.handleDenyBundle).not.toHaveBeenCalled();
  });

  it("ignores a late review import after switching to another request", async () => {
    const ConsentCenterPage = await coldAccessPage("switch");
    mocks.search = "tab=pending";
    const view = render(<ConsentCenterPage />);
    await screen.findByRole("textbox");
    expect(mocks.loadExchange).not.toHaveBeenCalled();

    mocks.search = "tab=pending&requestId=ie_0123456789abcdef0123";
    view.rerender(<ConsentCenterPage />);
    expect(screen.getByText("Loading request details")).toBeVisible();
    expect(screen.getByLabelText("Close detail panel")).toBeVisible();

    const id = "22222222-2222-4222-8222-222222222222";
    mocks.search = `tab=pending&requestId=answer_request%3A${id}`;
    view.rerender(<ConsentCenterPage />);
    expect(await screen.findByTestId("answer-request-card")).toHaveTextContent(id);
    await waitFor(() => expect(mocks.loadExchange).toHaveBeenCalled());
    expect(screen.queryByTestId("exchange-envelope-panel")).toBeNull();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
  });

  it("can dismiss a direct exchange before the review module arrives", async () => {
    const ConsentCenterPage = await coldAccessPage("dismiss");
    mocks.search = "tab=pending&requestId=ie_0123456789abcdef0123";
    render(<ConsentCenterPage />);
    expect(screen.getByText("Loading request details")).toBeVisible();
    fireEvent.click(screen.getByLabelText("Close detail panel"));
    await waitFor(() => expect(mocks.loadExchange).toHaveBeenCalled());
    expect(screen.queryByTestId("exchange-envelope-panel")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
  });

  it("retries a failed review import in place without making a consent decision", async () => {
    const ConsentCenterPage = await coldAccessPage("retry");
    mocks.loadExchange.mockImplementationOnce(() => { throw new Error("chunk unavailable"); });
    mocks.search = "tab=pending&requestId=ie_0123456789abcdef0123";
    render(<ConsentCenterPage />);
    const dialog = screen.getByRole("dialog", { name: "Shared information" });
    expect(within(dialog).getByText("Loading request details")).toBeVisible();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByTestId("exchange-envelope-panel")).toHaveTextContent("ie_0123456789abcdef0123");
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
  });

  it("reopens a resolved review for a new request without a loading commit", async () => {
    const ConsentCenterPage = await coldAccessPage("reopen");
    mocks.search = "tab=pending&requestId=ie_0123456789abcdef0123";
    const view = render(<ConsentCenterPage />);
    await screen.findByTestId("exchange-envelope-panel");
    view.unmount();

    const loading: boolean[] = [];
    mocks.search = "tab=pending&requestId=ie_abcdef0123456789abcd";
    render(
      <Profiler id="reopen" onRender={() => {
        loading.push(!!screen.queryByText("Loading request details"));
      }}>
        <ConsentCenterPage />
      </Profiler>,
    );
    expect(screen.getByTestId("exchange-envelope-panel")).toHaveTextContent("ie_abcdef0123456789abcd");
    expect(loading).toContain(false);
    expect(loading).not.toContain(true);
    expect(mocks.loadExchange).toHaveBeenCalledTimes(1);
  });

  it("warms one review per idle turn after the list arrives and cancels the next on unmount", async () => {
    const ConsentCenterPage = await coldAccessPage("idle");
    mocks.search = "tab=pending";
    const view = render(<ConsentCenterPage />);
    expect(mocks.scheduleIdleSteps).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.scheduleIdleSteps).toHaveBeenCalledTimes(1));
    const [steps] = mocks.scheduleIdleSteps.mock.calls[0]!;
    expect(steps).toHaveLength(1);
    steps[0]!();
    expect(mocks.scheduleIdleSteps).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mocks.scheduleIdleSteps).toHaveBeenCalledTimes(2));
    const cancel = mocks.scheduleIdleSteps.mock.results[1]!.value;
    view.unmount();
    expect(cancel).toHaveBeenCalled();
    expect(mocks.loadExchange).not.toHaveBeenCalled();
  });

  it("defers import during motion and cancels the outstanding turn when hidden", async () => {
    const ConsentCenterPage = await coldAccessPage("motion");
    mocks.search = "tab=pending";
    render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.scheduleIdleSteps).toHaveBeenCalledTimes(1));
    const end = beginMotion();
    try {
      // A late list refresh cancels the first turn, so ask the newest one.
      await waitFor(() => {
        const turns = mocks.scheduleIdleSteps.mock.calls.length;
        mocks.scheduleIdleSteps.mock.lastCall![0][0]!();
        expect(mocks.scheduleIdleSteps).toHaveBeenCalledTimes(turns + 1);
      });
      const cancel = mocks.scheduleIdleSteps.mock.results.at(-1)!.value;
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      try {
        fireEvent(document, new Event("visibilitychange"));
        expect(cancel).toHaveBeenCalled();
      } finally {
        hidden.mockRestore();
      }
    } finally {
      end();
    }
  });

  it("routes a cold document link only to its private review, never generic consent or voice decisions", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    mocks.search = `tab=pending&requestId=document_share_request%3A${id}&notificationAction=approve`;
    render(<ConsentCenterPage />);
    expect(await screen.findByTestId("private-document-review")).toHaveTextContent(id);
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    const metadata = vi.mocked(usePublishVoiceSurfaceMetadata).mock.lastCall?.[0];
    expect(JSON.stringify(metadata)).not.toContain("consent_approve");
  });

  it("does not send malformed document links through generic pending lookup", async () => {
    mocks.search = "tab=pending&requestId=document_share_request%3Ainvalid";
    render(<ConsentCenterPage />);
    expect(await screen.findByText("Invalid document request")).toBeVisible();
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(screen.queryByTestId("private-document-review")).toBeNull();
  });

  it("routes a cold Drive question link only to its own card, never generic consent or voice decisions", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    mocks.search = `tab=pending&requestId=drive_query_request%3A${id}&notificationAction=approve`;
    render(<ConsentCenterPage />);
    expect(await screen.findByTestId("drive-query-card")).toHaveTextContent(id);
    expect(screen.getByRole("dialog", { name: "Drive question" })).toBeVisible();
    expect(screen.queryByTestId("private-document-review")).toBeNull();
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByText(/Allow was selected in the notification/)).toBeNull();
    const metadata = vi.mocked(usePublishVoiceSurfaceMetadata).mock.lastCall?.[0];
    expect(JSON.stringify(metadata)).not.toContain("consent_approve");
  });

  it("does not send malformed Drive question links through generic pending lookup", async () => {
    mocks.search = "tab=pending&requestId=drive_query_request%3Ainvalid";
    render(<ConsentCenterPage />);
    expect(await screen.findByText("Invalid Drive question")).toBeVisible();
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(screen.queryByTestId("drive-query-card")).toBeNull();
  });

  it("opens an incoming Drive question row in its own card with no generic Allow or Decline", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const entry = {
      id: `drive_query_request:${id}`,
      request_id: id,
      kind: "incoming_request",
      status: "pending",
      action: "DRIVE_QUERY_REVIEW",
      scope: null,
      scope_description: "Google Drive question",
      counterpart_type: "investor",
      counterpart_id: null,
      counterpart_label: "Drive question",
      issued_at: 1_790_000_000_000,
      metadata: {
        request_source: "drive_live_query_request",
        request_id: id,
        direction: "incoming",
        state: "pending",
        revision: 1,
        recorded_outcome_only: true,
      },
    };
    mocks.search = "tab=pending";
    mocks.listEntries.mockResolvedValue(pendingListResponse(entry));
    const { rerender } = render(<ConsentCenterPage />);
    fireEvent.click(await screen.findByText("Google Drive question"));
    expect(mocks.replace).toHaveBeenCalledWith(
      expect.stringContaining(`requestId=drive_query_request%3A${id}`),
      { scroll: false },
    );
    mocks.search = `tab=pending&requestId=drive_query_request%3A${id}`;
    rerender(<ConsentCenterPage />);
    const card = await screen.findByTestId("drive-query-card");
    expect(card).toHaveTextContent(id);
    expect(card).toHaveAttribute("data-direction", "incoming");
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
    const metadata = vi.mocked(usePublishVoiceSurfaceMetadata).mock.lastCall?.[0];
    expect(JSON.stringify(metadata)).not.toContain("consent_approve");
    expect(JSON.stringify(metadata)).not.toContain("consent_deny");
  });

  // Request scope is a separate journey from the Drive document workflow: a
  // question about this person's memory, priced and approved by them. The
  // recipient reported being shown the Drive "Document request / Google Drive"
  // review instead, so both roles are proven here from the row they tap.
  it.each([
    ["owner", "incoming_request", "awaiting_owner", true],
    ["requester", "outgoing_request", "approved", true],
    ["owner", "incoming_request", "awaiting_owner", false],
  ] as const)(
    "opens a %s's Request scope row in its own card and keeps the lane in the URL",
    async (role, kind, status, hasPrefix) => {
      const id = "22222222-2222-4222-8222-222222222222";
      const entry = {
        id: hasPrefix ? `answer_request:${id}` : id,
        // The bare uuid the generic consent path also uses. Selecting the row
        // by this instead of `id` dropped the lane, and the request fell
        // through to the generic approve/deny path, which grants the scopes
        // without showing the question, its scopes or the price.
        request_id: id,
        kind,
        status,
        action: "ANSWER_REQUEST_REVIEW",
        scope: null,
        scope_description: "Request scope",
        counterpart_type: "person",
        counterpart_id: role === "owner" ? "requester-uid" : "owner-uid",
        counterpart_label: role === "owner" ? "Asked by Smrithi" : "Asked of Smrithi",
        issued_at: 1_790_000_000_000,
        metadata: {
          request_source: "answer_request",
          role,
          direction: role === "owner" ? "incoming" : "outgoing",
          request_status: status,
          payment_status: null,
        },
      };
      mocks.search = "tab=pending";
      mocks.listEntries.mockResolvedValue(pendingListResponse(entry));
      const { rerender } = render(<ConsentCenterPage />);
      fireEvent.click(await screen.findByText(entry.counterpart_label));
      expect(mocks.replace).toHaveBeenCalledWith(
        expect.stringContaining(`requestId=answer_request%3A${id}`),
        { scroll: false },
      );
      mocks.search = `tab=pending&requestId=answer_request%3A${id}`;
      rerender(<ConsentCenterPage />);
      expect(await screen.findByTestId("answer-request-card")).toHaveTextContent(id);
      // The reported screen, named exactly: this request is never the Drive
      // document workflow and never borrows its words.
      expect(screen.queryByTestId("private-document-review")).toBeNull();
      expect(screen.queryByTestId("drive-query-card")).toBeNull();
      expect(screen.queryByText("Document request")).toBeNull();
      expect(screen.queryByText("Google Drive")).toBeNull();
      expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
      expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
      expect(mocks.handleApprove).not.toHaveBeenCalled();
      expect(mocks.handleDeny).not.toHaveBeenCalled();
    },
  );

  it("routes a cold Request scope link to its own card, never the document review", async () => {
    const ConsentCenterPage = await coldAccessPage("direct");
    const id = "22222222-2222-4222-8222-222222222222";
    mocks.search = `tab=pending&requestId=answer_request%3A${id}&notificationAction=approve`;
    // A direct open owns the sheet immediately, even with both list reads pending.
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mocks.getSummary.mockReturnValueOnce(pending.then(() => summaryResponse()));
    mocks.listEntries.mockReturnValueOnce(pending.then(() => emptyListResponse()));
    const frames: boolean[] = [];
    render(
      <Profiler id="access" onRender={() => {
        if (!screen.queryByRole("dialog")) frames.push(!!screen.queryByTestId("consent-manager-list"));
      }}>
        <ConsentCenterPage />
      </Profiler>,
    );
    expect(frames).toContain(false);
    expect(frames).not.toContain(true);
    const dialog = screen.getByRole("dialog", { name: "Request scope" });
    expect(within(dialog).getByText("Loading request details")).toBeVisible();
    expect(await within(dialog).findByTestId("answer-request-card")).toHaveTextContent(id);
    expect(dialog).toBeVisible();
    await act(async () => { release(); await pending; });
    expect(screen.queryByTestId("private-document-review")).toBeNull();
    expect(screen.queryByText("Document request")).toBeNull();
    expect(screen.queryByText("Google Drive")).toBeNull();
    // The generic lookup does not know this source and answered "missing",
    // which hid a live request behind a resolving state.
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    // Allow/Decline is not this request's decision: the owner approves the
    // scopes and sets a price inside the card.
    expect(screen.queryByText(/Allow was selected in the notification/)).toBeNull();
    const metadata = vi.mocked(usePublishVoiceSurfaceMetadata).mock.lastCall?.[0];
    expect(JSON.stringify(metadata)).not.toContain("consent_approve");
  });

  it("rediscovers sent requests in their own projection and preserves that view when closing detail", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    mocks.search = `tab=pending&requestView=sent&requestId=document_share_request%3A${id}`;
    render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalledWith(expect.objectContaining({ surface: "pending", requestView: "sent" })));
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    expect(await screen.findByRole("radio", { name: "Sent" })).toBeChecked();
    expect(screen.queryByText(/Sent documents/)).toBeNull();
    expect(screen.getByTestId("consent-request-direction")).toHaveAttribute(
      "data-request-direction",
      "sent",
    );
    expect(mocks.replace.mock.lastCall?.[0]).toContain("requestView=sent");
    expect(mocks.replace.mock.lastCall?.[0]).not.toContain("requestId=");
    fireEvent.click(screen.getByRole("radio", { name: "Received" }));
    expect(mocks.replace.mock.lastCall?.[0]).not.toContain("requestView=sent");
  });

  it("moves to Sent on the press, keeps the search and drops the page and open request", async () => {
    mocks.search = "tab=requests&q=food&page=2&requestId=req_food";
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    render(<ConsentCenterPage />);

    const sent = await screen.findByRole("radio", { name: "Sent", hidden: true });
    fireEvent.click(sent);

    // The route is mocked and never changes here, so this is the press itself.
    expect(sent).toBeChecked();
    const next = new URL(String(mocks.replace.mock.lastCall?.[0]), "https://one.test");
    expect(Object.fromEntries(next.searchParams)).toEqual({
      tab: "requests",
      q: "food",
      requestView: "sent",
    });
  });

  it("does not replace the route when Received is already selected", async () => {
    mocks.search = "tab=pending";
    mocks.listEntries.mockResolvedValue(emptyListResponse());

    render(<ConsentCenterPage />);

    const received = await screen.findByRole("radio", { name: "Received" });
    expect(received).toBeChecked();
    fireEvent.click(received);

    // A same-URL replace re-renders the mounted pager and its list resource,
    // which is the source of the visible title/button jitter reported on this
    // tab. The active direction is already the desired state, so navigation
    // must remain untouched.
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("keeps Northstar's material decision terms once without duplicate controls", async () => {
    mocks.search = "tab=requests&requestId=northstar-scope-upgrade";
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "northstar-scope-upgrade",
        request_id: "northstar-scope-upgrade",
        kind: "incoming_request",
        status: "pending",
        allowed_next_action: "review_request",
        action: "REQUESTED",
        scope: "attr.financial.portfolio.*",
        scope_description: "Portfolio positions and allocation",
        counterpart_type: "developer",
        counterpart_id: "northstar-planning",
        counterpart_label: "Northstar Planning",
        counterpart_email: "access@northstar.example",
        issued_at: "2026-07-24T09:00:00.000Z",
        expires_at: "2026-07-26T09:00:00.000Z",
        approval_timeout_at: "2026-07-26T09:00:00.000Z",
        reason:
          "Prepare a consolidated allocation review before your next meeting.",
        is_scope_upgrade: true,
        additional_access_summary:
          "Adds portfolio positions to the financial profile access already approved.",
        metadata: {
          expiry_hours: 48,
          refresh_policy: "continuous_until_expiry",
        },
      }),
    );

    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole(
        "dialog",
        { name: "Northstar Planning" },
        { timeout: 5_000 },
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(screen.queryByText("For")).toBeNull();
    expect(screen.queryByText("Future updates")).toBeNull();
    expect(
      screen.queryByText("Includes approved updates until access ends."),
    ).toBeNull();
    expect(
      screen.queryByText(
        "Requested for 2 days. You can choose a shorter window.",
      ),
    ).toBeNull();

    fireEvent.click(screen.getByRole("combobox", { name: "Access duration" }));
    expect(
      // One duration wording everywhere: the requester's form says "1 day".
      await screen.findByRole("option", { name: "1 day" }),
    ).toBeTruthy();
    expect(screen.getByRole("option", { name: "2 days" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "7 days" })).toBeNull();
  });

  it("keeps the prepaid access duration fixed while the owner decides", async () => {
    mocks.search="tab=requests&requestId=held-request";
    mocks.listEntries.mockResolvedValue(pendingListResponse({
      id:"held-request",request_id:"held-request",kind:"incoming_request",status:"pending",action:"REQUESTED",
      scope:"attr.professional.role",scope_description:"Role",counterpart_type:"person",counterpart_id:"one",
      counterpart_label:"Test requester",issued_at:"2026-07-24T09:00:00.000Z",
      metadata:{expiry_hours:168,upfront_price_reviewed:true,commercial_required:true,request_price_coins:24,bundle_price_coins:24,commerce_status:"awaiting_owner"},
    }));
    render(<ConsentCenterPage />);
    await screen.findByRole("button",{name:"Allow"});
    expect(screen.getByText("Request value")).toBeTruthy();
    expect(screen.getByText("24 Hussh coins ($0.24)")).toBeTruthy();
    expect(screen.queryByRole("combobox",{name:"Access duration"})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Allow"}));
    await waitFor(()=>expect(mocks.handleApprove).toHaveBeenCalledWith(expect.objectContaining({id:"held-request",durationHours:168}),expect.objectContaining({modelProcessingAllowed:false,successMessage:"Test can now see your Professional role."})));
  });

  it("renders a fixed 24-hour request without a one-option selector and preserves its approval duration", async () => {
    mocks.search = "tab=requests&requestId=fixed-24";
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "fixed-24",
        request_id: "fixed-24",
        kind: "incoming_request",
        status: "pending",
        action: "REQUESTED",
        scope: "attr.financial.documents.*",
        scope_description: "Verification documents",
        counterpart_type: "developer",
        counterpart_id: "one",
        counterpart_label: "One",
        issued_at: "2026-07-24T09:00:00.000Z",
        request_url: "/one/kyc?workflowId=fixed-24",
        metadata: {
          request_source: "one_email_kyc_v1",
          workflow_id: "fixed-24",
          gmail_thread_id: "thread-fixed-24",
          expiry_hours: 24,
        },
      }),
    );

    render(<ConsentCenterPage />);

    expect(await screen.findByText("For")).toBeTruthy();
    expect(screen.getAllByText("1 day")).toHaveLength(1);
    expect(
      screen.queryByText(
        "Shares a one-time copy; later changes are not included.",
      ),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Access duration" }),
    ).toBeNull();
    expect(screen.getAllByRole("link", { name: "Open Mail" })).toHaveLength(1);
    expect(screen.queryByText("Original request")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => {
      expect(mocks.handleApprove).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "fixed-24",
          durationHours: 24,
        }),
        expect.objectContaining({
          modelProcessingAllowed: false,
          successMessage: "One can now see your Financial documents.",
        }),
      );
    });
  });

  it("does not invent duration or update controls for a request without those terms", async () => {
    mocks.search = "tab=requests&requestId=agent-task";
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "agent-task",
        request_id: "agent-task",
        kind: "incoming_request",
        status: "pending",
        action: "REQUESTED",
        scope: "cap.one.invoke",
        scope_description: "Invoke the private agent for this task",
        counterpart_type: "developer",
        counterpart_id: "travel-agent",
        counterpart_label: "Travel Agent",
        issued_at: "2026-07-24T09:00:00.000Z",
        metadata: { request_source: "legacy_agent_task" },
      }),
    );

    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("dialog", { name: "Travel Agent" }),
    ).toBeTruthy();
    expect(screen.queryByText("For")).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Access duration" }),
    ).toBeNull();
    expect(screen.queryByText(/one-time copy/i)).toBeNull();
    expect(screen.queryByText(/future updates/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => {
      expect(mocks.handleApprove).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "agent-task",
          durationHours: undefined,
        }),
        expect.objectContaining({
          modelProcessingAllowed: false,
          successMessage: expect.stringContaining("Travel Agent can now see your"),
        }),
      );
    });
  });

  it("shows no decision CTAs while a request is awaiting the other party", async () => {
    mocks.search = "tab=requests&requestId=awaiting-party";
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "awaiting-party",
        request_id: "awaiting-party",
        kind: "incoming_request",
        status: "request_pending",
        allowed_next_action: "await_decision",
        action: "REQUESTED",
        scope: "attr.financial.profile.*",
        scope_description: "Financial profile",
        counterpart_type: "ria",
        counterpart_id: "ria-awaiting",
        counterpart_label: "Awaiting Advisor",
        issued_at: "2026-07-24T09:00:00.000Z",
      }),
    );

    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("dialog", { name: "Awaiting Advisor" }),
    ).toBeTruthy();
    expect(screen.queryByText("Your decision")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("resolves a selected pending request that is not present in the current list page", async () => {
    render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.lookupPendingRequests).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-token",
        userId: "user-1",
        requestIds: ["req_deep"],
      });
    });

    expect(
      await screen.findByRole("dialog", { name: "Macy's CRM" }),
    ).toBeTruthy();
    // Named from the item key, the same rule the Active row uses, so the
    // request and the access it becomes carry one name.
    expect(screen.getByText("Shopping receipts memory")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(screen.getByText("Contact")).toBeTruthy();
    expect(screen.queryByText("Request details")).toBeNull();
    expect(screen.getByLabelText("Close detail panel")).toBeTruthy();
    expect(screen.queryByText("Technical details")).toBeNull();
  });

  it("offers a close control on the mobile decision sheet", async () => {
    installMobileMediaQuery();
    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("dialog", { name: "Macy's CRM" }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="sheet-content"]'),
      ).toBeTruthy();
      expect(
        document.querySelector('[data-slot="sheet-drag-handle"]'),
      ).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mocks.handleApprove).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
  });

  it("uses connection actions without showing an ignored access duration", async () => {
    mocks.search = "tab=pending&requestId=connection-1";
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      total: 1,
      items: [
        {
          id: "connection-1",
          request_id: "connection-1",
          kind: "connection_request",
          status: "pending",
          action: "connection_request",
          scope: "cap.connections.trusted",
          scope_description: "Trusted connection",
          counterpart_type: "investor",
          counterpart_id: "user-rohan",
          counterpart_label: "Rohan",
          issued_at: "2026-07-24T09:00:00.000Z",
          reason: "Rohan wants to connect with you.",
          metadata: { request_source: "connection_request" },
        },
      ],
    });

    render(<ConsentCenterPage />);

    await screen.findByText("Relationship");
    expect(screen.queryByText("Connection request")).toBeNull();
    expect(screen.getByText("Relationship")).toBeTruthy();
    expect(screen.getAllByText("Trusted connection").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(screen.queryByText("Access duration")).toBeNull();
    expect(screen.queryByText("For")).toBeNull();
    expect(screen.queryByText("Ends")).toBeNull();
  });

  it.each([
    {
      action: "Allow",
      errorMessage: "Could not allow the connection request. Try again.",
      mutate: mocks.connectionAccept,
    },
    {
      action: "Decline",
      errorMessage: "Could not decline the connection request. Try again.",
      mutate: mocks.connectionReject,
    },
    {
      action: "Allow",
      successMessage: "You're connected with Rohan.",
      mutate: mocks.connectionAccept,
    },
    {
      action: "Decline",
      successMessage: "Declined Rohan's connection request.",
      mutate: mocks.connectionReject,
    },
  ])(
    "reports a $action connection decision (error: $errorMessage)",
    async ({ action, errorMessage, successMessage, mutate }) => {
      // Cache fan-out has its own tests; this file mocks only the consent keys.
      vi.spyOn(CacheSyncService, "onConnectionGraphMutated").mockReturnValue();
      vi.spyOn(CacheSyncService, "onConnectionCapabilityMutated").mockReturnValue();
      mocks.search = "tab=pending&requestId=connection-1";
      mocks.listEntries.mockResolvedValue({
        ...emptyListResponse(),
        total: 1,
        items: [
          {
            id: "connection-1",
            request_id: "connection-1",
            kind: "connection_request",
            status: "pending",
            action: "connection_request",
            scope: "cap.connections.trusted",
            scope_description: "Trusted connection",
            counterpart_type: "investor",
            counterpart_id: "user-rohan",
            counterpart_label: "Rohan",
            issued_at: "2026-07-24T09:00:00.000Z",
            reason: "Rohan wants to connect with you.",
            metadata: { request_source: "connection_request" },
          },
        ],
      });
      if (errorMessage) {
        mutate.mockRejectedValueOnce(new Error("network unavailable"));
      }
      installMobileMediaQuery();

      render(<ConsentCenterPage />);

      const decisionButton = await screen.findByRole("button", {
        name: action,
      });
      fireEvent.click(decisionButton);
      if (action === "Decline") {
        // Decline is irreversible: the first tap only arms it.
        expect(mutate).not.toHaveBeenCalled();
        expect(decisionButton).toHaveTextContent("Sure?");
        fireEvent.click(
          screen.getByRole("button", { name: "Confirm Decline" }),
        );
      }

      if (errorMessage) {
        await waitFor(() =>
          expect(mocks.toastError).toHaveBeenCalledWith(errorMessage),
        );
      } else if (action === "Allow") {
        await waitFor(() =>
          expect(mocks.toastSuccess).toHaveBeenCalledWith(
            successMessage,
            expect.objectContaining({
              duration: 6000,
              action: expect.objectContaining({
                label: "View",
                onClick: expect.any(Function),
              }),
            }),
          ),
        );
      } else {
        await waitFor(() =>
          expect(mocks.toastSuccess).toHaveBeenCalledWith(successMessage),
        );
      }
      expect(mutate).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "connection-1" }),
      );
    },
  );

  it("shows marketplace requested duration as read-only request context", async () => {
    mocks.search = "tab=pending&requestId=marketplace-1";
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      total: 1,
      items: [
        {
          id: "marketplace_request:marketplace-1",
          request_id: "marketplace-1",
          kind: "incoming_request",
          status: "pending",
          action: "REQUESTED",
          scope: "attr.travel.preferences.*",
          scope_description: "Travel preference summary",
          counterpart_type: "investor",
          counterpart_id: "atlas",
          counterpart_label: "Atlas Travel",
          issued_at: "2026-07-24T09:00:00.000Z",
          approval_timeout_at: "2026-07-27T09:00:00.000Z",
          metadata: {
            request_source: "marketplace_access_request",
            duration_days: 3,
          },
        },
      ],
    });

    render(<ConsentCenterPage />);

    expect(await screen.findByText("For")).toBeTruthy();
    expect(screen.getAllByText("3 days").length).toBeGreaterThan(0);
    expect(screen.getByText("Decide by")).toBeTruthy();
    expect(screen.queryByText("Access duration")).toBeNull();
  });

  it("retains newer search text when its previous URL update arrives", async () => {
    mocks.search = "tab=pending";
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    const { rerender } = render(<ConsentCenterPage />);
    const search = screen.getByRole("textbox", { name: "Search requests" });
    fireEvent.change(search, { target: { value: "rent" } });
    await waitFor(() => {
      expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining("q=rent"), { scroll: false });
      expect(mocks.listEntries).toHaveBeenCalledWith(expect.objectContaining({ q: "rent" }));
    });
    fireEvent.change(search, { target: { value: "rent receipt" } });
    mocks.search = "tab=pending&q=rent";
    rerender(<ConsentCenterPage />);
    expect(search).toHaveValue("rent receipt");
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(
      expect.stringContaining("q=rent+receipt"), { scroll: false },
    ));
  });

  it("shows the owner's receipts on one History row that opens to all of them", async () => {
    mocks.search = "tab=history&requestId=identifier:receipts";
    mocks.listEntries.mockResolvedValue(ownerReceiptsListResponse());
    render(<ConsentCenterPage />);

    // The row: the newest receipt and how many more, and no count of events.
    expect(await screen.findByText("A device's access was removed and 3 more")).toBeInTheDocument();
    expect(screen.queryByText(/events across/)).toBeNull();
    const sheet = within(await screen.findByRole("dialog"));
    for (const text of [
      "Agent One",
      "What was deleted, stopped or removed",
      "A device's access was removed",
      "A reply was stopped, but a step may already have finished",
      "Memory was deleted",
      "Removed",
      "Stopped",
      "Deleted",
    ]) expect((await sheet.findAllByText(text))[0]).toBeVisible();
    // A record: nothing to answer, no routine check-in controls, nothing pops up.
    expect(sheet.queryByText(/check-in|Access 1|Access history/)).toBeNull();
    for (const name of ["Allow", "Decline", "Stop sharing"])
      expect(screen.queryByRole("button", { name, hidden: true })).toBeNull();
    expect(mocks.toastShow).not.toHaveBeenCalled();
  });

  it("closing the detail panel preserves the active tab instead of reverting to pending", async () => {
    // Regression test: closeDetailPanel used to be memoized with an empty
    // dependency array, permanently capturing the setParam/searchParams
    // snapshot from the FIRST render (mounted on tab=pending). Once the user
    // navigated to a different tab (a later render with fresh searchParams),
    // the frozen closeDetailPanel kept calling the stale, pending-tab-bound
    // setParam, silently reverting tab=history back to tab=pending on close.
    // Reproduce by mounting on pending, then re-rendering as the URL would
    // after a real tab switch (Next.js gives fresh searchParams on
    // navigation), then closing the panel.
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    mocks.search = "tab=pending";

    const { rerender } = render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalled());

    // Simulate the URL after switching to History and opening an entry -
    // exactly what a real router.replace + Next.js re-render would produce.
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    mocks.search = "tab=history&requestId=identifier:macy";
    rerender(<ConsentCenterPage />);

    await screen.findByText("Access history");

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });

    await waitFor(() => {
      expect(mocks.replace).toHaveBeenCalled();
    });
    const [calledPath] =
      mocks.replace.mock.calls[mocks.replace.mock.calls.length - 1];
    expect(calledPath).toContain("tab=history");
    expect(calledPath).not.toContain("requestId");
  });

  it("disables pending decision buttons while the selected request is in flight", async () => {
    mocks.busyRequestIds = new Set(["req_deep"]);
    mocks.activeAction = {
      key: "approve:req_deep",
      kind: "approve",
      requestId: "req_deep",
    };

    render(<ConsentCenterPage />);

    const allowButton = (await screen.findByRole("button", {
      name: "Allowing",
    })) as HTMLButtonElement;
    expect(allowButton.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Decline" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("shows an unlock state instead of an empty panel when scoped lookup cannot run", async () => {
    mocks.isVaultUnlocked = false;
    mocks.getVaultOwnerToken.mockImplementation(() => null);

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Unlock vault to review")).toBeTruthy();
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
  });

  it("leaves the Access title to the shared shell and renders the registered tab rail", async () => {
    mocks.search = "tab=pending&q=macy";
    mocks.listEntries.mockResolvedValue(emptyListResponse());

    render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalled());

    expect(screen.queryByRole("heading", { name: "Access", level: 1 })).toBeNull();
    const tabList = screen.getByRole("tablist", {
      name: "Access navigation",
    });
    expect(within(tabList).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Requests",
      "Shared",
      "History",
    ]);
  });

  it("keeps the visible request list usable when the secondary summary read fails", async () => {
    // Summary counts are a secondary projection. A transient summary timeout
    // must not turn a healthy Requests surface into a blocking service error.
    mocks.search = "tab=pending";
    mocks.getSummary.mockRejectedValueOnce(new Error("Internal server error"));
    mocks.listEntries.mockResolvedValue(
      pendingListResponse({
        id: "drive-request-1",
        request_id: "drive-request-1",
        kind: "incoming_request",
        status: "pending",
        action: "DOCUMENT_SHARE_REVIEW",
        counterpart_type: "investor",
        counterpart_label: "Abdul Rashid",
        scope_description: "Google Drive files",
      }),
    );

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Abdul Rashid")).toBeVisible();
    expect(screen.queryByText("Consent service is unavailable")).toBeNull();
    expect(
      screen.queryByText(/did not return the latest access state/i),
    ).toBeNull();
  });

  it("does not auto-select the first row or open the detail panel after switching tabs", async () => {
    // Regression: selectedEntryFromList fell back to items[0] whenever no
    // requestId/bundleId was in the URL. With no selection open, every tab's
    // FIRST row rendered with the "selected" accent border/surface on mount,
    // and switching tabs (which loads a different items array) made a
    // different, never-clicked row appear highlighted every time - the
    // reported "acting funny" going from History to Active.
    mocks.search = "tab=history";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 1, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());

    const { rerender } = render(<ConsentCenterPage />);
    expect(await screen.findByText("Macy's CRM")).toBeTruthy();

    // No consent detail panel should be open on a bare tab visit (no
    // requestId/bundleId in the URL). The unrelated CapabilityExploreCard
    // onboarding dialog ("Here's your access center") also uses role
    // "dialog", so this scopes to a panel actually describing an entry.
    expect(screen.queryByRole("dialog", { name: "Macy's CRM" })).toBeNull();

    // Simulate the URL after switching to Active Access - exactly what a
    // real router.replace + Next.js re-render would produce (the mocked
    // router.replace is a no-op recorder, not a real navigation, so the URL
    // must be advanced explicitly, matching the "closing the detail panel"
    // test's pattern above).
    mocks.search = "tab=active";
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          id: "grant_active_1",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          counterpart_type: "developer",
          counterpart_label: "Kushal Trivedi",
          counterpart_email: "kushaltrivedi1711@gmail.com",
          scope: "attr.financial.*",
          issued_at: "2026-07-09T19:26:29.000Z",
          expires_at: "2026-07-10T19:26:29.000Z",
        },
      ],
    });
    rerender(<ConsentCenterPage />);

    expect(await screen.findByText("kushaltrivedi1711@gmail.com")).toBeTruthy();

    // Switching tabs must not open the consent detail panel by itself.
    expect(screen.queryByRole("dialog", { name: "Kushal Trivedi" })).toBeNull();
  });

  it("never reuses rows from the previous Consent Center tab while the next tab loads", async () => {
    let resolveActive:
      ((value: ReturnType<typeof emptyListResponse>) => void) | undefined;
    let resolveHistory:
      ((value: ReturnType<typeof emptyListResponse>) => void) | undefined;
    const activeResponse = {
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          id: "active-entry",
          kind: "active_grant",
          status: "active",
          counterpart_type: "investor",
          counterpart_label: "Active location workflow",
          scope: "location.share",
        },
      ],
    };
    const historyResponse = {
      ...emptyListResponse(),
      surface: "previous",
      total: 1,
      items: [
        {
          id: "history-entry",
          kind: "history",
          status: "revoked",
          counterpart_type: "developer",
          counterpart_label: "Revoked location workflow",
          scope: "location.share",
        },
      ],
    };

    mocks.search = "tab=requests";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 1, active: 1, previous: 1 },
    });
    mocks.listEntries.mockImplementation(
      ({ surface }: { surface: "pending" | "active" | "previous" }) => {
        if (surface === "active") {
          return new Promise((resolve) => {
            resolveActive = resolve;
          });
        }
        if (surface === "previous") {
          return new Promise((resolve) => {
            resolveHistory = resolve;
          });
        }
        return Promise.resolve({
          ...emptyListResponse(),
          total: 1,
          items: [
            {
              id: "pending-entry",
              request_id: "pending-entry",
              kind: "incoming_request",
              status: "pending",
              counterpart_type: "investor",
              counterpart_label: "Pending location workflow",
              scope: "location.share",
            },
          ],
        });
      },
    );

    const { rerender } = render(<ConsentCenterPage />);
    expect(await screen.findByText("Pending location workflow")).toBeTruthy();

    mocks.search = "tab=active";
    rerender(<ConsentCenterPage />);
    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "active" }),
      );
    });
    expectInHiddenSwipePanel("Pending location workflow");

    await act(async () => {
      resolveActive?.(activeResponse);
    });
    expect(await screen.findByText("Active location workflow")).toBeTruthy();
    expectInHiddenSwipePanel("Pending location workflow");

    mocks.search = "tab=history";
    rerender(<ConsentCenterPage />);
    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "previous" }),
      );
    });
    expectInHiddenSwipePanel("Active location workflow");

    await act(async () => {
      resolveHistory?.(historyResponse);
    });
    expect(await screen.findByText("Revoked location workflow")).toBeTruthy();
    expectInHiddenSwipePanel("Pending location workflow");
    expectInHiddenSwipePanel("Active location workflow");
  });

  it("does not falsely highlight a row that lacks its own request_id when nothing is selected", async () => {
    // Regression: the row-selected check was
    //   selectedEntry?.id === entry.id || selectedEntry?.request_id === entry.request_id
    // With nothing selected, selectedEntry is null, so both sides of the
    // second comparison are `undefined`, and `undefined === undefined` is
    // true. Any entry that has no request_id of its own (e.g. a
    // one_location_grant active-access row) then rendered as visually
    // "selected" (accent border/surface) even though nothing was clicked -
    // exactly the randomly-jumping-highlight symptom reported when
    // switching tabs, since different tabs surface different entries
    // without a request_id.
    mocks.search = "tab=active";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 1, previous: 0 },
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          id: "one_location_grant:5fa0cbdf-1303-40a9-b467-d98f432395a4",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          counterpart_type: "investor",
          counterpart_label: "Gautam Ahuja",
          counterpart_secondary_label: "Hussh connection",
          scope: "location.share",
          issued_at: "2026-07-09T11:19:48.000Z",
          expires_at: "2026-07-10T11:19:48.000Z",
          // No request_id - matches the real one_location_grant shape.
        },
      ],
    });

    render(<ConsentCenterPage />);

    const row = await screen.findByRole("button", { name: /^Gautam Ahuja/ });
    expect(row.className).not.toContain("border-accent-border");
  });

  it("opens on the list, with no overview card above it", async () => {
    mocks.search = "tab=requests";
    mocks.getSummary.mockResolvedValue({
      user_id: "user_123",
      actor: "investor",
      counts: { pending: 2, active: 1, previous: 0 },
    });
    mocks.listEntries.mockResolvedValue(emptyListResponse());

    render(<ConsentCenterPage />);

    expect(await screen.findByText("No requests need your review.")).toBeInTheDocument();
    await waitFor(() => expect(mocks.getSummary).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector('[data-testid^="consent-overview"]')).toBeNull();
    expect(screen.queryByText("Who can see your information")).toBeNull();
    expect(screen.queryByText("Needs your decision")).toBeNull();
    // The one thing that lived only in that card has one quiet place.
    expect(screen.getAllByRole("button", { name: "Memory sharing" })).toHaveLength(1);
  });

  it("never calls a list that failed to load empty", async () => {
    mocks.search = "tab=requests";
    mocks.getSummary.mockRejectedValue(new Error("service failure"));
    mocks.listEntries.mockRejectedValue(new Error("service failure"));

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Access is unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No requests need your review.")).toBeNull();
  });

  it("pushes Memory sharing directly without opening Profile", async () => {
    mocks.pathname = "/one/consent";
    mocks.search = "tab=requests";
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    window.history.replaceState(null, "", "/one/consent?tab=requests");

    render(<ConsentCenterPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Memory sharing" }));

    expect(mocks.push).toHaveBeenCalledWith("/one/pkm?tab=sharing");
    expect(mocks.openProfilePane).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/");
  });

  // QA 18 Dec C16: a resolved request read "<status> request" ("Access ended
  // request"); it reads as its outcome in the same words as History.
  it("titles a resolved history entry by its outcome, in the History words", async () => {
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    mocks.search = "tab=history&requestId=identifier:macy";

    render(<ConsentCenterPage />);

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Access history");
    expect(within(dialog).getAllByText("Allowed").length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/Approved/)).toBeNull();
    expect(within(dialog).queryByText(/ request$/)).toBeNull();
  });

  // QA 18 Dec C16: an open information exchange kept the empty-selection
  // prompt ("Choose a consent entry from the list...") after it loaded.
  it("names an open information exchange instead of the empty-selection prompt", async () => {
    mocks.listEntries.mockResolvedValue(emptyListResponse());
    mocks.search = "tab=requests&requestId=ie_0123456789abcdef0123";

    render(<ConsentCenterPage />);

    const dialog = await screen.findByRole("dialog", { name: "Shared information" });
    expect(within(dialog).getByText("Information exchange")).toBeInTheDocument();
    expect(screen.queryByText(/Choose a (consent entry|request) from the list/)).toBeNull();
  });

  it("does not render a duplicate Consent timeline / history trail for an active_grant entry", async () => {
    // Bug: Active Access shows a single live grant, but its detail panel
    // also rendered the full HandshakeTimeline ("Consent timeline") with
    // every historical grant/request/revoke event for that counterpart -
    // an unrelated, duplicate history trail attached to a currently active
    // item. That trail belongs on the History tab only.
    mocks.search = "tab=active&requestId=req_active_1";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 1, previous: 0 },
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          id: "grant_active_1",
          request_id: "req_active_1",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          counterpart_type: "developer",
          counterpart_id: "developer:app_kushaltrivedi",
          counterpart_label: "Kushal Trivedi",
          counterpart_email: "kushaltrivedi1711@gmail.com",
          scope: "attr.financial.*",
          issued_at: "2026-07-09T19:26:29.000Z",
          expires_at: "2026-07-10T19:26:29.000Z",
        },
      ],
    });

    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("dialog", { name: "Kushal Trivedi" }),
    ).toBeTruthy();
    expect(screen.getAllByText("Active access").length).toBeGreaterThan(0);
    // The revoke action appears once, with no heading or blurb restating it.
    expect(
      screen.getAllByRole("button", { name: "Stop sharing" }),
    ).toHaveLength(1);
    expect(screen.queryByText("Manage access")).toBeNull();
    expect(screen.queryByText("Your decision")).toBeNull();
    expect(screen.queryByText("Technical details")).toBeNull();
    expect(screen.queryByText("Consent timeline")).toBeNull();
    expect(
      screen.queryByText(
        "Full history of consent changes with this connection.",
      ),
    ).toBeNull();
  });

  it("keeps stale actor=ria links on the One lane unless the URL is the advisor outgoing route", async () => {
    mocks.search = "tab=pending&actor=ria";

    render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: undefined,
          surface: "pending",
        }),
      );
    });
    expect(mocks.replace).toHaveBeenCalledWith("/consents?tab=pending", {
      scroll: false,
    });
  });

  it("keeps explicit RIA outgoing compatibility links on the advisor lane", async () => {
    mocks.search = "tab=pending&actor=ria&view=outgoing";

    render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: "ria",
          surface: "pending",
        }),
      );
    });
  });

  it("force refreshes consent data after approve or deny events", async () => {
    render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalled();
    });

    act(() => {
      window.dispatchEvent(
        new CustomEvent("consent-action-complete", {
          detail: { action: "approve", requestId: "req_deep" },
        }),
      );
    });

    await waitFor(() => {
      expect(mocks.getSummary).toHaveBeenCalledWith(
        expect.objectContaining({ force: true }),
      );
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ force: true }),
      );
    });
  });

  it("keeps a late restored list still and read-only until its own fresh response arrives", async () => {
    mocks.search = "tab=requests";
    mocks.vaultKey = "vault-key";
    const saved = pendingListResponse(foodRequestEntry());
    let finish!: (value: typeof saved) => void;
    const response = new Promise<typeof saved>((resolve) => { finish = resolve; });
    mocks.listEntries.mockReturnValue(response);
    render(<ConsentCenterPage />);
    await waitFor(() => expect(mocks.listEntries).toHaveBeenCalled());
    act(() => publishListCopy("pending", saved, true));

    const row = await screen.findByTestId("consent-entry-row");
    const refresh = screen.getByRole("button", { name: "Refresh Access" });
    expect(refresh).toBeDisabled();
    expect(refresh.querySelector(".animate-spin")).toBeNull();
    expect(screen.queryByText("Loading")).toBeNull();
    for (const name of ["Allow", "Decline"]) {
      const button = within(row).getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(mocks.handleApproveBundle).not.toHaveBeenCalled();
    expect(mocks.toastShow).not.toHaveBeenCalled();

    await act(async () => {
      const fresh = pendingListResponse(foodRequestEntry());
      publishListCopy("pending", fresh, false);
      finish(fresh);
      await response;
    });
    expect(within(row).getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(within(row).getByRole("button", { name: "Decline" })).toBeEnabled();
  });

  it("keeps restored deep links read-only after a failed refresh", async () => {
    mocks.search = "tab=requests&requestId=req_food";
    publishListCopy("pending", pendingListResponse(foodRequestEntry()), true);
    mocks.listEntries.mockRejectedValue(new Error("Offline"));
    render(<ConsentCenterPage />);
    expect(await screen.findByText("Showing your saved list")).toBeTruthy();
    expect(await screen.findByText("Saved details")).toBeTruthy();
    for (const button of screen.queryAllByRole("button", { name: /^(Allow|Decline)$/ })) {
      expect(button).toBeDisabled();
    }
    expect(mocks.lookupPendingRequests).not.toHaveBeenCalled();
  });

  it("keeps warm request rows mounted when a live refresh prepends another request", async () => {
    mocks.search = "tab=requests";
    const entry = (id: string, label: string) => ({
      id,
      request_id: id,
      kind: "incoming_request",
      status: "pending",
      action: "REQUESTED",
      counterpart_type: "developer",
      counterpart_label: label,
    });
    const oldEntries = [
      entry("req_one", "First requester"),
      entry("req_two", "Second requester"),
    ];
    let resolveRefresh:
      | ((value: ReturnType<typeof emptyListResponse>) => void)
      | undefined;
    const refresh = new Promise<ReturnType<typeof emptyListResponse>>(
      (resolve) => {
        resolveRefresh = resolve;
      },
    );
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 2, active: 0, previous: 0 },
    });
    mocks.listEntries.mockImplementation(({ force }: { force?: boolean }) =>
      force
        ? refresh
        : Promise.resolve({
            ...emptyListResponse(),
            total: 2,
            items: oldEntries,
          }),
    );

    render(<ConsentCenterPage />);
    const firstRow = (await screen.findByText("First requester")).closest(
      '[data-testid="consent-entry-row"]',
    );
    const secondRow = screen.getByText("Second requester").closest(
      '[data-testid="consent-entry-row"]',
    );
    expect(firstRow).not.toBeNull();
    expect(secondRow).not.toBeNull();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("consent-action-complete", {
          detail: { action: "approve", requestId: "unrelated-request" },
        }),
      );
    });
    await waitFor(() =>
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "pending", force: true }),
      ),
    );
    expect(firstRow?.isConnected).toBe(true);
    expect(secondRow?.isConnected).toBe(true);
    expect(screen.queryByText("Loading")).toBeNull();
    expect(screen.queryByText("No requests need your review.")).toBeNull();

    await act(async () => {
      resolveRefresh?.({
        ...emptyListResponse(),
        total: 3,
        items: [entry("req_new", "New requester"), ...oldEntries],
      });
      await refresh;
    });
    expect(await screen.findByText("New requester")).toBeTruthy();
    expect(
      screen.getByText("First requester").closest('[data-testid="consent-entry-row"]'),
    ).toBe(firstRow);
    expect(
      screen.getByText("Second requester").closest('[data-testid="consent-entry-row"]'),
    ).toBe(secondRow);
  });

  it("does not force-refresh (and flicker) the list on a non-mutation consent-state-changed event", async () => {
    // Regression: selecting any Requests/Active row calls
    // acknowledgePendingConsent() (notification-provider.tsx), which POSTs
    // /api/consent/pending/opened. The backend inserts a NOTIFICATION_OPENED
    // audit event for still-pending rows, which echoes back to the same
    // client as an "fcm_opened" consent-state-changed event carrying no
    // `action`. The list-refresh listener used to force-refresh on ANY
    // consent-state-changed event regardless of payload, so merely opening a
    // request's detail panel made the whole list visibly flash "Refreshing
    // consent state...". History rows are already resolved and never
    // trigger that backend echo, which is why only Requests/Active flickered.
    // Non-action bookkeeping events (fcm_opened, queued_pending,
    // cached_pending, hydrated_pending, etc.) must NOT force a refresh.
    // Counts must match the (empty) list so the unrelated list/count
    // mismatch auto-retry effect does not also fire a background refresh
    // and pollute this assertion.
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 0 },
    });
    render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalled();
    });

    const listCallsBefore = mocks.listEntries.mock.calls.length;
    const summaryCallsBefore = mocks.getSummary.mock.calls.length;

    act(() => {
      window.dispatchEvent(
        new CustomEvent("consent-state-changed", {
          detail: { source: "fcm_opened", requestId: "req_deep" },
        }),
      );
    });

    // Give any (incorrect) async refresh a chance to fire before asserting
    // it did not.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.listEntries.mock.calls.length).toBe(listCallsBefore);
    expect(mocks.getSummary.mock.calls.length).toBe(summaryCallsBefore);
  });

  it("refreshes an invalidated visited tab only when the user returns to it", async () => {
    mocks.search = "tab=requests";
    const { rerender } = render(<ConsentCenterPage />);

    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "pending" }),
      );
    });

    mocks.search = "tab=active";
    rerender(<ConsentCenterPage />);
    await waitFor(() => {
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "active" }),
      );
    });

    const pendingCallsBeforeInvalidation = mocks.listEntries.mock.calls.filter(
      ([options]) => options.surface === "pending",
    ).length;
    act(() => {
      for (const subscriber of mocks.cacheSubscribers) {
        subscriber({
          type: "invalidate",
          keys: ["list:user-1:one:consents:pending::1:20"],
        });
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      mocks.listEntries.mock.calls.filter(
        ([options]) => options.surface === "pending",
      ),
    ).toHaveLength(pendingCallsBeforeInvalidation);

    mocks.search = "tab=requests";
    rerender(<ConsentCenterPage />);

    await waitFor(() => {
      expect(
        mocks.listEntries.mock.calls.filter(
          ([options]) => options.surface === "pending",
        ),
      ).toHaveLength(pendingCallsBeforeInvalidation + 1);
    });
  });

  it("keeps grouped history lifecycles out of the history list row", async () => {
    mocks.search = "tab=history";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Macy's CRM")).toBeTruthy();
    expect(screen.queryByText("Consent audit timeline")).toBeNull();
    expect(screen.queryByText("Access history")).toBeNull();
    expect(screen.queryByText("Access 1")).toBeNull();
    expect(screen.queryByText("Shopping profile")).toBeNull();
  });

  it("files History under Today, This week and Earlier, with a time on every row", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 12) });
    try {
      mocks.search = "tab=history";
      const row = (name: string, issued_at: string | null, status: string) => ({
        id: name,
        request_id: `req_${name}`,
        kind: "history",
        status,
        action: "CONSENT_GRANTED",
        counterpart_type: "person",
        counterpart_id: name,
        counterpart_label: name,
        counterpart_email: `${name.toLowerCase()}@example.com`,
        scope: "attr.food.preferences.*",
        scope_description: "Food preferences",
        issued_at,
      });
      mocks.listEntries.mockResolvedValue({
        ...emptyListResponse(),
        surface: "previous",
        total: 4,
        items: [
          row("Asha", new Date(2026, 11, 24, 9).toISOString(), "approved"),
          row("Ben", new Date(2026, 11, 21, 9).toISOString(), "denied"),
          row("Chloe", new Date(2026, 11, 20, 9).toISOString(), "revoked"),
          row("Dev", null, "expired"),
        ],
      });

      render(<ConsentCenterPage />);

      const today = await screen.findByTestId("consent-history-today");
      expect(today).toHaveTextContent("Asha");
      expect(within(today).getByTestId("consent-row-moment")).toHaveTextContent(/^Today, 9:00/);
      expect(within(today).getByTestId("consent-status-pill")).toHaveTextContent("Allowed");
      // The contact is the first fact in the sheet, not a second line here.
      expect(today).not.toHaveTextContent("asha@example.com");
      expect(screen.getByTestId("consent-history-week")).toHaveTextContent("Ben");
      const earlier = screen.getByTestId("consent-history-earlier");
      expect(earlier).toHaveTextContent("Chloe");
      expect(earlier).toHaveTextContent("Dev");

      fireEvent.click(within(earlier).getAllByRole("button")[0]!);
      expect(mocks.replace.mock.lastCall?.[0]).toContain("requestId=req_Chloe");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names what a past entry was about on its row", async () => {
    mocks.search = "tab=history";
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    render(<ConsentCenterPage />);
    const row = await screen.findByTestId("consent-entry-row");
    expect(row).toHaveTextContent(/Shopping/);
    expect(row).not.toHaveTextContent(/events? across/);
  });

  it("shows a live grant its own steps and none from an earlier grant", async () => {
    mocks.search = "tab=active&requestId=req_live";
    const step = (id: string, request_id: string, action: string, status: string) => ({
      id, request_id, action, status, issued_at: Date.now() - 60_000,
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          ...foodRequestEntry(),
          id: "req_live",
          request_id: "req_live",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          expires_at: Date.now() + 86_400_000,
          consent_chain: [
            step("a", "req_live", "CONSENT_GRANTED", "approved"),
            step("b", "req_live", "REQUESTED", "pending"),
            step("c", "req_old", "CONSENT_DENIED", "denied"),
          ],
        },
      ],
    });
    render(<ConsentCenterPage />);
    const sheet = await screen.findByRole("dialog");
    expect(await within(sheet).findByText("Timeline")).toBeInTheDocument();
    expect(sheet).toHaveTextContent(/Requested/);
    expect(sheet).not.toHaveTextContent(/Declined/);
  });

  it("shows the exact request ID in the sheet", async () => {
    mocks.search = "tab=requests&requestId=req_food";
    mocks.listEntries.mockResolvedValue(pendingListResponse(foodRequestEntry()));
    render(<ConsentCenterPage />);
    const sheet = await screen.findByRole("dialog");
    expect(await within(sheet).findByText("Request ID")).toBeInTheDocument();
    expect(within(sheet).getByText("req_food")).toBeInTheDocument();
  });

  it("shows grouped history lifecycles inside the selected detail panel", async () => {
    mocks.search = "tab=history&requestId=identifier:macy";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Access history")).toBeTruthy();
    expect(screen.queryByText("History details")).toBeNull();
    expect(screen.queryByText("Your decision")).toBeNull();
    expect(screen.queryByText("Technical details")).toBeNull();
    expect(screen.getByText("Access 1")).toBeTruthy();
    expect(screen.getByText("Access 2")).toBeTruthy();
    expect(screen.getAllByText("Shopping profile").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Receipts").length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: "Stop sharing" }),
    ).toBeTruthy();
  });

  it("offers no way to clear check-ins from the private agent's History entry", async () => {
    mocks.search = "tab=history&requestId=identifier:macy";
    const history = groupedHistoryListResponse();
    Object.assign(history.items[0]!, { counterpart_id: "personal_agent" });
    mocks.listEntries.mockResolvedValue(history);

    render(<ConsentCenterPage />);
    expect(await screen.findByRole("button", { name: "Stop sharing" })).toBeTruthy();
    expect(screen.queryByText(/check-ins/i)).toBeNull();
  });

  it("clears history only after confirming, and a failure hides nothing", async () => {
    mocks.search = "tab=history";
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    mocks.clearHistory
      .mockRejectedValueOnce(new Error("internal service failure"))
      .mockResolvedValueOnce(undefined);

    render(<ConsentCenterPage />);
    const openConfirmation = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Clear history" }));
      return screen.findByRole("alertdialog", { name: "Clear history?" });
    };
    const first = await openConfirmation();
    expect(first).toHaveTextContent("Hussh keeps the records for safety.");
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    expect(mocks.clearHistory).not.toHaveBeenCalled();

    const dialog = await openConfirmation();
    const confirm = () => within(dialog).getByRole("button", { name: "Clear history" });
    fireEvent.click(confirm());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Couldn't clear history. Try again.",
    );
    expect(screen.getByText("Macy's CRM")).toBeInTheDocument();

    mocks.listEntries.mockResolvedValue({
      ...groupedHistoryListResponse(), items: [], total: 0,
    });
    fireEvent.click(confirm());
    expect(await screen.findByText("No history to show.")).toBeInTheDocument();
    expect(dialog).not.toBeInTheDocument();
    expect(mocks.clearHistory).toHaveBeenLastCalledWith({ idToken: "id-token", userId: "user-1" });
    expect(screen.queryByText("Macy's CRM")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear history" })).toBeNull();
    expect(screen.getByRole("tab", { name: "History" })).toHaveFocus();
    expect(mocks.handleRevoke).not.toHaveBeenCalled();
  });

  it("opens the same confirmation from the native History list", async () => {
    mocks.pathname = "/one/consent/";
    mocks.nativeEnabled = true;
    mocks.search = "tab=history";
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
    render(<ConsentCenterPage />);
    const row = () => mocks.nativeOptions?.content.sections[0]?.rows.find((item) => item.label === "Clear history");
    await waitFor(() => expect(row()).toBeTruthy());
    act(() => { void mocks.nativeOptions!.actions.get(row()!.id)!(); });
    expect(await screen.findByRole("alertdialog", { name: "Clear history?" })).toBeInTheDocument();
    expect(mocks.nativeOptions?.active).toBe(false);
  });

  it.each(["tab=history&actor=ria&view=outgoing", "tab=history&q=macy"])(
    "does not offer to clear history for %s",
    async (search) => {
      mocks.search = search;
      mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());
      render(<ConsentCenterPage />);
      expect(await screen.findByText("Macy's CRM")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Clear history" })).toBeNull();
    },
  );

  function renderDinnerAccess(native = false) {
    mocks.search = "tab=active";
    mocks.nativeEnabled = native;
    if (native) mocks.pathname = "/one/consent/";
    const grant = (id: string, scope: string, label: string) => ({
      id, request_id: `req_${id}`, kind: "active_grant", status: "active", action: "CONSENT_GRANTED",
      counterpart_type: "person", counterpart_id: "user-kushal", counterpart_label: "Kushal Trivedi",
      counterpart_email: "kushal@example.com", scope, scope_description: label,
      issued_at: "2026-09-28T23:20:00.000Z", expires_at: "2027-10-05T23:20:00.000Z",
      bundle_id: "bundle-dinner", bundle_labels: ["Food preferences", "Dietary constraints"],
      bundle_label: "Food preferences and Dietary constraints",
      metadata: { bundle_id: "bundle-dinner", request_source: "one_person_profile" },
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(), surface: "active", total: native ? 22 : 2, has_more: native,
      items: [grant("g1", "attr.food.preferences.*", "Food preferences"), grant("g2", "attr.health.dietary.*", "Dietary constraints")],
    });
    render(<ConsentCenterPage />);
  }

  // Regression (localhost run 2026-09-28): one allowed request showed as one
  // Active row per field ("Food preferences kind", "Health dietary ...").
  it.each([false, true])("shows one Active request with individually reachable fields (native=%s)", async (native) => {
    renderDinnerAccess(native);
    if (native) {
      const rows = () => mocks.nativeOptions!.content.sections[0]!.rows;
      await waitFor(() => expect(rows().some(row => row.label === "Kushal Trivedi")).toBe(true));
      const next = rows().find(row => row.label === "Next page")!;
      await act(async () => { await mocks.nativeOptions!.actions.get(next.id)!(); });
      expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining("page=2"), { scroll: false });
      mocks.replace.mockClear();
      const group = rows().find(row => row.label === "Kushal Trivedi")!;
      expect(rows().filter(row => row.label === group.label)).toHaveLength(1);
      await act(async () => { await mocks.nativeOptions!.actions.get(group.id)!(); });
      expect(rows().filter(row => ["Food preferences", "Dietary constraints"].includes(row.label))).toHaveLength(2);
      await act(async () => { await mocks.nativeOptions!.actions.get(group.id)!(); });
      expect(rows().some(row => row.label === "Food preferences")).toBe(false);
      await act(async () => { await mocks.nativeOptions!.actions.get(group.id)!(); });
      const field = rows().find(row => row.label === "Dietary constraints")!;
      await act(async () => { await mocks.nativeOptions!.actions.get(field.id)!(); });
      expect(mocks.retireNative).toHaveBeenCalledTimes(1);
      expect(mocks.replace).toHaveBeenCalledWith(expect.stringContaining("requestId=req_g2"), { scroll: false });
      expect(mocks.handleRevoke).not.toHaveBeenCalled();
      return;
    }
    const rows = await screen.findAllByTestId("consent-active-request-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Food preferences and Dietary constraints");
    expect(screen.queryAllByTestId("consent-entry-row")).toHaveLength(0);
    fireEvent.click(within(rows[0]!).getByRole("button", { name: /Show Food preferences and Dietary constraints/ }));
    const items = within(rows[0]!).getAllByTestId("consent-active-request-item");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Food preferences"), expect.stringContaining("Dietary constraints"),
    ]);
  });

  it.each(["undo", "send"] as const)("offers one Undo for both grants in a group (%s)", async (decision) => {
    renderDinnerAccess();
    const stop = await screen.findByTestId("consent-active-row-stop");
    expect(stop).toHaveTextContent("Stop sharing");
    await confirmStop(stop, decision);

    if (decision === "undo") {
      const row = screen.getByTestId("consent-active-request-row");
      fireEvent.click(within(row).getByRole("button", { name: /Show Food preferences/ }));
      expect(within(row).getAllByTestId("consent-active-request-item")).toHaveLength(2);
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      return;
    }
    expect(mocks.handleRevoke).toHaveBeenCalledTimes(2);
    for (const [scope, id] of [["attr.food.preferences.*", "req_g1"], ["attr.health.dietary.*", "req_g2"]]) {
      expect(mocks.handleRevoke).toHaveBeenCalledWith(scope, id, {
        quiet: true, counterpartId: "user-kushal",
      });
    }
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
  });

  it("stops only the selected item in an expanded group", async () => {
    renderDinnerAccess();
    fireEvent.click(await screen.findByRole("button", { name: /Show Food preferences/ }));
    const stop = screen.getByTitle("Stop sharing Dietary constraints");
    expect(stop).toHaveTextContent("Stop sharing");
    await confirmStop(stop);
    expect(mocks.handleRevoke).toHaveBeenCalledTimes(1);
    expect(mocks.handleRevoke).toHaveBeenCalledWith("attr.health.dietary.*", "req_g2", {
      quiet: true, counterpartId: "user-kushal",
    });
  });

  it("names what they'll see at once, then fills in the counts", async () => {
    mocks.search = "tab=requests&requestId=req_food";
    mocks.sharePreviewState = { status: "loading", labels: ["Food preferences"] };
    mocks.listEntries.mockResolvedValue(pendingListResponse(foodRequestEntry()));
    const { rerender } = render(<ConsentCenterPage />);
    const preview = await screen.findByTestId("consent-share-preview");
    expect(preview).toHaveTextContent("Food preferences");
    expect(preview).not.toHaveTextContent(/Checking/);
    mocks.sharePreviewState = { status: "ready", preview: { total: 2, groups: [
      { label: "Food preferences", count: 2, names: ["Favorite restaurants"] }] } };
    rerender(<ConsentCenterPage />);
    expect(screen.getByTestId("consent-share-preview")).toHaveTextContent("Food preferences · 2 items");
    expect(screen.getByTestId("consent-share-preview")).toHaveTextContent("Favorite restaurants");
  });

  it("confirms Stop sharing through an alert dialog before revoking", async () => {
    mocks.search = "tab=active&requestId=req_active_1";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 1, previous: 0 },
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: 1,
      items: [
        {
          id: "grant_active_1",
          request_id: "req_active_1",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          counterpart_type: "developer",
          counterpart_id: "developer:app_kushaltrivedi",
          counterpart_label: "Kushal Trivedi",
          scope: "attr.financial.*",
          issued_at: "2026-07-09T19:26:29.000Z",
          expires_at: "2026-07-10T19:26:29.000Z",
        },
      ],
    });

    render(<ConsentCenterPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop sharing" }),
    );

    expect(mocks.handleRevoke).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Stop sharing with Kushal Trivedi?");

    const confirmButtons = screen
      .getAllByRole("button", { name: "Stop sharing" })
      .filter((button) => dialog.contains(button));
    expect(confirmButtons).toHaveLength(1);
    expect(confirmButtons[0]!.getAttribute("data-slot")).toBe(
      "alert-dialog-action",
    );

    await exerciseStopWindow(confirmButtons[0]!);

    await waitFor(() =>
      expect(mocks.handleRevoke).toHaveBeenCalledWith(
        "attr.financial.*",
        "req_active_1",
        { quiet: true, counterpartId: "developer:app_kushaltrivedi" },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // The sheet closes into a plain confirmation, never the "Request not
    // visible" dead end the old path left once the row left Active.
    expect(mocks.replace).toHaveBeenCalledWith(
      expect.not.stringContaining("requestId="),
      { scroll: false },
    );
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Kushal Trivedi can no longer see your Financial data.",
      ),
    );
    expect(screen.queryByText("Request not visible")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Kushal Trivedi" })).toBeNull();
  });

  // Regression (localhost run 3, 2026-09-28): after Stop sharing the Active
  // tab still listed the access, because each re-read returned the pre-stop
  // list. The server list below keeps returning it throughout.
  async function renderActiveFoodAccess(...names: string[]) {
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: names.length, previous: 0 },
    });
    mocks.listEntries.mockResolvedValue({
      ...emptyListResponse(),
      surface: "active",
      total: names.length,
      items: names.map((name) => ({
        id: `grant_${name}`,
        request_id: `req_${name}`,
        kind: "active_grant",
        status: "active",
        action: "CONSENT_GRANTED",
        counterpart_type: "person",
        counterpart_id: `user-${name}`,
        counterpart_label: `${name} Person`,
        scope: "attr.food.preferences.*",
        scope_description: "Food preferences",
        issued_at: "2026-09-28T23:20:00.000Z",
        expires_at: "2027-10-05T23:20:00.000Z",
      })),
    });
    render(<ConsentCenterPage />);
    const list = screen.getByTestId("consent-manager-list");
    await waitFor(() => expect(list).toHaveTextContent(`${names.at(-1)} Person`));
    return list;
  }

  async function exerciseStopWindow(confirm: HTMLElement, decision: "undo" | "send" = "send") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(confirm);
      expect(mocks.toastShow).toHaveBeenCalledTimes(1);
      const options = mocks.toastShow.mock.calls[0]![1];
      expect(options).toMatchObject({ duration: 5000, action: { label: "Undo" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
      expect(mocks.handleRevoke).not.toHaveBeenCalled();
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      if (decision === "undo") {
        expect(screen.queryByTestId("consent-active-request-row")).toBeNull();
        act(() => options.action.onClick());
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      if (decision === "undo") expect(mocks.handleRevoke).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }

  async function confirmStop(stopButton: HTMLElement, decision: "undo" | "send" = "send") {
    fireEvent.click(stopButton);
    const dialog = await screen.findByRole("alertdialog");
    expect(mocks.handleRevoke).not.toHaveBeenCalled();
    await exerciseStopWindow(within(dialog).getByRole("button", { name: "Stop sharing" }), decision);
  }

  async function stopSharingFoodAccess(stop: Promise<void>) {
    mocks.search = "tab=active&requestId=req_Requester";
    mocks.handleRevoke.mockReturnValue(stop);
    const list = await renderActiveFoodAccess("Requester");
    await confirmStop(await screen.findByRole("button", { name: "Stop sharing" }));
    return list;
  }

  it("retires open stop confirmations and inline revokes when Active becomes stale", async () => {
    mocks.search = "tab=active";
    await renderActiveFoodAccess("Alice");
    fireEvent.click(screen.getByTitle("Stop sharing with Alice Person"));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: "Stop sharing" });
    const list = await mocks.listEntries.mock.results[0]!.value;
    act(() => publishListCopy("active", list, true));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByTitle("Stop sharing with Alice Person")).toBeNull();
    expect(screen.getByTestId("consent-manager-list")).toHaveTextContent("Alice Person");
    fireEvent.click(confirm);
    expect(mocks.toastShow).not.toHaveBeenCalled();
    expect(mocks.handleRevoke).not.toHaveBeenCalled();
  });

  it("keeps the other person in Active when one of two holders is stopped", async () => {
    mocks.search = "tab=active";
    mocks.handleRevoke.mockResolvedValue(undefined);
    const list = await renderActiveFoodAccess("Alice", "Bob");
    await confirmStop(screen.getByTitle("Stop sharing with Alice Person"));

    await waitFor(() => expect(list).not.toHaveTextContent("Alice Person"));
    expect(list).toHaveTextContent("Bob Person");
    expect(mocks.handleRevoke.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["attr.food.preferences.*", "req_Alice"],
    ]);
  });

  it("keeps other people listed when the stopped access has no request id", async () => {
    mocks.search = "tab=active";
    const list = await renderActiveFoodAccess("Alice", "Bob");
    const detail = { action: "revoke", scope: "attr.food.preferences.*" } as const;

    act(() => {
      mocks.consentActionOptions?.onActionComplete?.(detail);
      window.dispatchEvent(new CustomEvent("consent-state-changed", { detail }));
    });

    // Which grant ended is unknown, so the server's next answer decides.
    await waitFor(() => expect(list).toHaveTextContent("Bob Person"));
  });

  it.each([
    ["the exact access named by a history entry", ["req_profile"]],
    // Newest first, so the last Stop belongs to the older access.
    ["the tapped one of two accesses to the same information", ["req_profile", "req_older"]],
  ])("stops %s", async (_name, requestIds) => {
    mocks.search = "tab=history&requestId=identifier:macy";
    mocks.handleRevoke.mockResolvedValue(undefined);
    const history = groupedHistoryListResponse();
    Object.assign(history.items[0]!, { counterpart_id: "developer:macy" });
    const [first, ...rest] = history.items[0]!.consent_trails;
    history.items[0]!.consent_trails = [
      ...requestIds.map((id, index) => ({
        ...first!,
        id: `trail_${id}`,
        issued_at: `2026-06-${18 - index}T17:30:00.000Z`,
        latest_request_id: id,
        events: first!.events.map((event) => ({ ...event, request_id: id })),
      })),
      ...rest,
    ];
    mocks.listEntries.mockResolvedValue(history);
    render(<ConsentCenterPage />);

    const stops = await screen.findAllByRole("button", { name: "Stop sharing" });
    expect(stops).toHaveLength(requestIds.length);
    await confirmStop(stops.at(-1)!);

    expect(mocks.handleRevoke).toHaveBeenCalledTimes(1);
    expect(mocks.handleRevoke).toHaveBeenCalledWith(
      "attr.shopping.profile.*",
      requestIds.at(-1),
      { quiet: true, counterpartId: "developer:macy" },
    );
  });

  it("takes the access out of Active on the confirming tap, before the server agrees", async () => {
    let finishStop: () => void = () => undefined;
    const list = await stopSharingFoodAccess(
      new Promise<void>((resolve) => {
        finishStop = resolve;
      }),
    );

    // The stop is still in flight and the server list still carries it.
    await waitFor(() => expect(list).not.toHaveTextContent("Requester Person"));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    await act(async () => finishStop());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    // A re-read that still returns the pre-stop list does not bring it back.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("consent-state-changed", { detail: { reconcile: true } }),
      );
    });
    await waitFor(() => expect(mocks.listEntries.mock.calls.length).toBeGreaterThan(1));
    expect(list).not.toHaveTextContent("Requester Person");
  });

  it("puts the access back in Active when stopping fails", async () => {
    let failStop: (error: Error) => void = () => undefined;
    const list = await stopSharingFoodAccess(
      new Promise<void>((_resolve, reject) => {
        failStop = reject;
      }),
    );
    await waitFor(() => expect(list).not.toHaveTextContent("Requester Person"));

    // Negative control: the removal was a promise to the owner, not a server
    // answer. When the stop fails the access is still live, and says so.
    await act(async () => failStop(new Error("Could not stop sharing. Try again.")));
    await waitFor(() => expect(list).toHaveTextContent("Requester Person"));
    expect(mocks.toastError).toHaveBeenCalledWith("Could not stop sharing. Try again.");
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("names a request plainly: when it was asked, when to decide, what and how long", async ({ onTestFinished }) => {
    // Keep the deadline distinct from today in every runner timezone/calendar date.
    // Only Date is mocked; async rendering and event timers remain real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 1, 12));
    onTestFinished(() => vi.useRealTimers());
    mocks.search = "tab=requests&requestId=req_food";
    mocks.sharePreviewState = {
      status: "ready",
      preview: {
        total: 5,
        groups: [
          { label: "Favorite cuisines", count: 2 },
          { label: "Favorite restaurants", count: 3 },
        ],
      },
    };
    mocks.listEntries.mockResolvedValue(
      pendingListResponse(foodRequestEntry()),
    );

    render(<ConsentCenterPage />);

    const dialog = await screen.findByRole("dialog", { name: "Kushal Trivedi" });
    const valueFor = (label: string) =>
      screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
    // The wire sends issued_at as a numeric string; it used to read
    // "Unavailable".
    expect(valueFor("Requested")).toMatch(/^Today, /);
    expect(valueFor("Decide by")).toMatch(/^[A-Z][a-z]{2} \d{1,2}(, \d{4})?$/);
    // The request carries the same name its access will.
    expect(valueFor("Access")).toBe("Food preferences");
    // One duration wording: the requester's card says "7 days", so the
    // owner's picker says "7 days" too, never "1 week".
    expect(
      screen.getByRole("combobox", { name: "Access duration" }),
    ).toHaveTextContent("7 days");
    expect(dialog).not.toHaveTextContent("Unavailable");
    expect(dialog).not.toHaveTextContent("Decision due");
    // What an Allow would hand over, counted on this device.
    const preview = screen.getByTestId("consent-share-preview");
    expect(preview).toHaveTextContent("5 items");
    expect(preview).toHaveTextContent("Favorite restaurants · 3");
  });

  it("shows the new access in Active the moment an Allow is confirmed", async () => {
    mocks.search = "tab=requests&requestId=req_food";
    mocks.listEntries.mockImplementation(
      async (options: { surface: string }) =>
        options.surface === "pending"
          ? pendingListResponse(foodRequestEntry())
          : { ...emptyListResponse(), surface: options.surface },
    );

    const { rerender } = render(<ConsentCenterPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    expect(mocks.handleApprove).toHaveBeenCalledWith(
      expect.objectContaining({ id: "req_food", durationHours: 168 }),
      expect.objectContaining({
        modelProcessingAllowed: false,
        successMessage: "Kushal can now see your Food preferences.",
      }),
    );

    // The shared hook reports the confirmed approval.
    act(() => {
      mocks.consentActionOptions?.onActionComplete?.({
        action: "approve",
        requestId: "req_food",
        source: "consent_actions",
      });
    });

    // Active's server page is still the pre-approval one (empty).
    mocks.search = "tab=active";
    rerender(<ConsentCenterPage />);

    await waitFor(() =>
      expect(mocks.listEntries).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "active" }),
      ),
    );
    // The Active pane shows the new access, named the same way the request
    // was, with the action that ends it.
    const activePane = document.getElementById("top-shell-consent-panel-active")!;
    await within(activePane).findByTestId("consent-active-row-stop");
    expect(activePane).toHaveTextContent("Kushal Trivedi");
    expect(activePane).toHaveTextContent("Food preferences");
    expect(screen.queryByText("No one currently has active access.")).toBeNull();
  });

  it("advertises no consents.* voice actions the gateway cannot run", async () => {
    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("button", { name: "Decline" }),
    ).toBeTruthy();

    const published = vi.mocked(usePublishVoiceSurfaceMetadata).mock.calls;
    expect(published.length).toBeGreaterThan(0);
    const latest = published[published.length - 1]![0] as {
      actions: unknown[];
      availableActions: string[];
      controls: Array<{ id: string; actionId?: string | null }>;
    };
    expect(latest.actions).toEqual([]);
    expect(latest.availableActions).toEqual([]);
    // The decision controls remain visible as state...
    expect(latest.controls.map((control) => control.id)).toEqual(
      expect.arrayContaining([
        "consent_search",
        "consent_detail_panel",
        "consent_approve",
        "consent_deny",
      ]),
    );
    // ...but none of them names an action id nothing could resolve.
    expect(latest.controls.every((control) => !control.actionId)).toBe(true);
    expect(JSON.stringify(latest)).not.toContain("consents.");
  });

  it("describes grouped history in the owner's words", async () => {
    mocks.search = "tab=history&requestId=identifier:macy";
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    const grouped = groupedHistoryListResponse();
    const [entry] = grouped.items;
    mocks.listEntries.mockResolvedValue({
      ...grouped,
      items: [
        {
          ...entry,
          trail_count: 3,
          event_count: 3,
          consent_trails: [
            ...entry!.consent_trails,
            {
              id: "trail_unlabelled",
              status: "approved",
              action: "CONSENT_GRANTED",
              issued_at: "2026-06-16T12:00:00.000Z",
              event_count: 0,
              events: [],
            },
          ],
        },
      ],
    });

    render(<ConsentCenterPage />);

    expect(await screen.findByText("Access history")).toBeTruthy();
    // The row names the information; the sheet lists the events themselves.
    expect(screen.getByTestId("consent-entry-row")).toHaveTextContent(/Shopping profile/);
    expect(screen.queryByText(/events? across/)).toBeNull();
    expect(screen.getByText("Shared information")).toBeTruthy();
    expect(screen.queryByText("Consent scope")).toBeNull();
    expect(screen.queryByText(/consent events? across/)).toBeNull();
    expect(screen.queryByText(/lifecycle/)).toBeNull();
  });

  it("disables the matching lifecycle revoke button while revoke is in flight", async () => {
    mocks.search = "tab=history&requestId=identifier:macy";
    mocks.busyScopes = new Set(["attr.shopping.profile.*"]);
    mocks.activeAction = {
      key: "revoke:attr.shopping.profile.*",
      kind: "revoke",
      scope: "attr.shopping.profile.*",
    };
    mocks.getSummary.mockResolvedValue({
      ...summaryResponse(),
      counts: { pending: 0, active: 0, previous: 1 },
    });
    mocks.listEntries.mockResolvedValue(groupedHistoryListResponse());

    render(<ConsentCenterPage />);

    const revokeButton = (await screen.findByRole("button", {
      name: "Stopping",
    })) as HTMLButtonElement;
    expect(revokeButton.disabled).toBe(true);
  });

  // Founder decision 2026-09-28 (CONTRACT-2 C8): a waiting request carries
  // ✗ and ✓ on its row, and the row itself opens the sheet.
  describe("Requests row decisions", () => {
    const ROW_NAME = "Kushal Trivedi, Food preferences, review";
    const waiting = Array.from({ length: 10 }, (_, index) => `request-${index + 3}`);

    function renderFoodRequestRow() {
      mocks.search = "tab=pending";
      mocks.listEntries.mockImplementation(
        async (options: { surface: string }) =>
          options.surface === "pending"
            ? pendingListResponse(foodRequestEntry())
            : { ...emptyListResponse(), surface: options.surface },
      );
      return render(<ConsentCenterPage />);
    }

    function twelveItemBundle() {
      return {
        id: "bundle:bundle-professional",
        bundle_id: "bundle-professional",
        bundle_complete: true,
        bundle_items: Array.from({ length: 12 }, (_, index) => ({
          request_id: `request-${index + 1}`,
          label: `Professional detail ${index + 1}`,
          status: index < 2 ? "granted" : "pending",
          entry:
            index < 2
              ? null
              : {
                  id: `request-${index + 1}`,
                  request_id: `request-${index + 1}`,
                  kind: "incoming_request",
                  status: "pending",
                  action: "REQUESTED",
                  allowed_next_action: "review_request",
                  scope: `attr.professional.detail_${index + 1}`,
                  scope_description: `Professional detail ${index + 1}`,
                  counterpart_type: "person",
                  counterpart_label: "A member",
                  metadata: { bundle_id: "bundle-professional", expiry_hours: 24 },
                },
        })),
        kind: "incoming_request",
        status: "pending",
        action: "REQUESTED",
        counterpart_type: "person",
        counterpart_label: "A member",
        metadata: { bundle_id: "bundle-professional" },
      };
    }

    function lastUndoAction() {
      const options = mocks.toastShow.mock.calls.at(-1)?.[1] as {
        duration: number;
        action: { label: string; onClick: () => void };
      };
      return options.action;
    }

    it("makes the row one button that opens the sheet, with the decisions beside it", async () => {
      renderFoodRequestRow();
      const row = await screen.findByRole("button", { name: ROW_NAME });
      // A native button: Enter and Space open the sheet like a tap does.
      expect(row.tagName).toBe("BUTTON");
      const shell = screen.getByTestId("consent-entry-row");
      const allow = within(shell).getByRole("button", { name: "Allow" });
      const decline = within(shell).getByRole("button", { name: "Decline" });
      // Never nested in the row's button, so they cannot open the sheet.
      expect(row.contains(allow) || row.contains(decline)).toBe(false);

      fireEvent.click(row);
      expect(mocks.replace).toHaveBeenCalledWith(
        expect.stringContaining("requestId=req_food"),
        { scroll: false },
      );
    });

    it("allows from ✓ for the requested duration, moves the row to Active, and never opens the sheet", async () => {
      mocks.vaultKey = "vault-key";
      const { rerender } = renderFoodRequestRow();
      const shell = await screen.findByTestId("consent-entry-row");
      fireEvent.click(within(shell).getByRole("button", { name: "Allow" }));

      await waitFor(() =>
        expect(mocks.handleApproveBundle).toHaveBeenCalledTimes(1),
      );
      const [consents] = mocks.handleApproveBundle.mock.calls[0] as [
        Array<{ id: string; durationHours?: number }>,
      ];
      expect(consents.map((consent) => [consent.id, consent.durationHours])).toEqual([
        ["req_food", 168],
      ]);
      expect(
        mocks.replace.mock.calls.some(([href]) => String(href).includes("requestId=")),
      ).toBe(false);
      // Out of Requests at once, before the server confirms.
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: ROW_NAME })).toBeNull(),
      );

      act(() => {
        mocks.consentActionOptions?.onActionComplete?.({
          action: "approve",
          requestId: "req_food",
          source: "consent_actions",
        });
      });
      mocks.search = "tab=active";
      rerender(<ConsentCenterPage />);
      const activePane = document.getElementById("top-shell-consent-panel-active")!;
      await within(activePane).findByTestId("consent-active-row-stop");
      expect(activePane).toHaveTextContent("Kushal Trivedi");
    });

    it("opens the unlock before ✓ allows on a locked vault, and sends nothing meanwhile", async () => {
      const { rerender } = renderFoodRequestRow();
      const shell = await screen.findByTestId("consent-entry-row");
      fireEvent.click(within(shell).getByRole("button", { name: "Allow" }));

      expect(
        await screen.findByRole("alertdialog", { name: "Unlock to allow" }),
      ).toBeTruthy();
      expect(mocks.handleApproveBundle).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: ROW_NAME })).toBeTruthy();

      mocks.vaultKey = "vault-key";
      rerender(<ConsentCenterPage />);
      await waitFor(() =>
        expect(mocks.handleApproveBundle).toHaveBeenCalledTimes(1),
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("declines from ✗ behind a five-second Undo, and Undo sends nothing", async () => {
      mocks.vaultKey = "vault-key";
      renderFoodRequestRow();
      const shell = await screen.findByTestId("consent-entry-row");
      fireEvent.click(within(shell).getByRole("button", { name: "Decline" }));

      await waitFor(() =>
        expect(screen.queryByRole("button", { name: ROW_NAME })).toBeNull(),
      );
      expect(mocks.toastShow).toHaveBeenCalledWith(
        "Declined Kushal's request.",
        expect.objectContaining({ duration: 5000 }),
      );
      expect(mocks.handleDenyBundle).not.toHaveBeenCalled();
      expect(mocks.handleDeny).not.toHaveBeenCalled();

      act(() => lastUndoAction().onClick());
      expect(await screen.findByRole("button", { name: ROW_NAME })).toBeTruthy();
      expect(mocks.handleDenyBundle).not.toHaveBeenCalled();
    });

    it("still declines when the page is left inside the Undo window", async () => {
      mocks.vaultKey = "vault-key";
      const { unmount } = renderFoodRequestRow();
      const shell = await screen.findByTestId("consent-entry-row");
      fireEvent.click(within(shell).getByRole("button", { name: "Decline" }));
      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalledTimes(1));
      expect(mocks.handleDenyBundle).not.toHaveBeenCalled();

      unmount();
      expect(mocks.handleDenyBundle).toHaveBeenCalledWith(
        ["req_food"],
        expect.objectContaining({ quiet: true }),
      );
    });

    it("decides every waiting item of a grouped request from its row", async () => {
      mocks.vaultKey = "vault-key";
      mocks.search = "tab=pending";
      mocks.listEntries.mockResolvedValue(pendingListResponse(twelveItemBundle()));
      const { unmount } = render(<ConsentCenterPage />);
      const shell = await screen.findByTestId("consent-bundle-row");

      fireEvent.click(within(shell).getByRole("button", { name: "Allow" }));
      await waitFor(() =>
        expect(mocks.handleApproveBundle).toHaveBeenCalledTimes(1),
      );
      const [consents] = mocks.handleApproveBundle.mock.calls[0] as [
        Array<{ id: string; durationHours?: number }>,
      ];
      expect(consents.map((consent) => consent.id)).toEqual(waiting);
      expect(consents.every((consent) => consent.durationHours === 24)).toBe(true);

      // A fresh visit: ✗ declines every waiting item, with the same Undo.
      unmount();
      mocks.handleApproveBundle.mockClear();
      const second = render(<ConsentCenterPage />);
      const again = await screen.findByTestId("consent-bundle-row");
      fireEvent.click(within(again).getByRole("button", { name: "Decline" }));
      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalled());
      second.unmount();
      expect(mocks.handleDenyBundle).toHaveBeenCalledWith(
        waiting,
        expect.objectContaining({ quiet: true }),
      );
    });

    async function declineFromSheet(query: string, list: object) {
      mocks.vaultKey = "vault-key";
      mocks.search = `tab=pending&${query}`;
      mocks.listEntries.mockResolvedValue(list);
      const view = render(<ConsentCenterPage />);
      const sheet = await screen.findByRole("dialog");
      fireEvent.click(
        await within(sheet).findByRole("button", { name: "Decline" }),
      );
      await waitFor(() => expect(mocks.toastShow).toHaveBeenCalled());
      expect(screen.queryByTestId(/^consent-(entry|bundle)-row$/)).toBeNull();
      expect(mocks.handleDeny).not.toHaveBeenCalled();
      expect(mocks.handleDenyBundle).not.toHaveBeenCalled();
      return view;
    }

    it.each([
      // Opened by link alone: the listed page does not carry it.
      ["one request", "requestId=req_deep", emptyListResponse(), ["req_deep"]],
      [
        "every waiting item of a grouped request",
        "bundleId=bundle-professional&requestId=request-3",
        pendingListResponse(twelveItemBundle()),
        waiting,
      ],
    ])("declines %s from the sheet with the row's five-second Undo", async (_name, query, list, declined) => {
      const { unmount } = await declineFromSheet(query, list);
      expect(mocks.toastShow).toHaveBeenCalledWith(
        expect.stringMatching(/^Declined .+'s request\.$/),
        expect.objectContaining({
          duration: 5000,
          action: expect.objectContaining({ label: "Undo" }),
        }),
      );

      // Leaving inside the window still sends the decline.
      unmount();
      expect(mocks.handleDenyBundle).toHaveBeenCalledWith(
        declined,
        expect.objectContaining({ quiet: true }),
      );
    });

    it("sends nothing when a sheet decline is undone", async () => {
      const { unmount } = await declineFromSheet(
        "requestId=req_food",
        pendingListResponse(foodRequestEntry()),
      );
      act(() => lastUndoAction().onClick());
      expect(await screen.findByTestId("consent-entry-row")).toBeTruthy();

      unmount();
      expect(mocks.handleDenyBundle).not.toHaveBeenCalled();
      expect(mocks.handleDeny).not.toHaveBeenCalled();
    });

    it("keeps the request sheet open when declining on a locked vault until unlock succeeds", async () => {
      mocks.vaultKey = null;
      mocks.search = "tab=pending&requestId=req_food";
      mocks.listEntries.mockResolvedValue(pendingListResponse(foodRequestEntry()));
      const { rerender } = render(<ConsentCenterPage />);

      const sheet = await screen.findByRole("dialog");
      fireEvent.click(await within(sheet).findByRole("button", { name: "Decline" }));

      expect(
        await screen.findByRole("alertdialog", { name: "Unlock to decline" }),
      ).toBeTruthy();
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(mocks.toastShow).not.toHaveBeenCalled();

      mocks.vaultKey = "vault-key";
      rerender(<ConsentCenterPage />);

      await waitFor(() =>
        expect(mocks.toastShow).toHaveBeenCalledWith(
          "Declined Kushal's request.",
          expect.objectContaining({
            duration: 5000,
            action: expect.objectContaining({ label: "Undo" }),
          }),
        ),
      );
      expect(screen.queryByTestId("consent-entry-row")).toBeNull();
    });

    it("shows Start Date, End Date, and an inline Stop button on Active consent list rows", async () => {
      mocks.search = "tab=active";
      mocks.getSummary.mockResolvedValue({
        ...summaryResponse(),
        counts: { pending: 0, active: 1, previous: 0 },
      });
      mocks.listEntries.mockResolvedValue({
        ...emptyListResponse(),
        surface: "active",
        total: 1,
        items: [
          {
            id: "grant_inline_stop_1",
            request_id: "req_inline_stop_1",
            kind: "active_grant",
            status: "active",
            action: "CONSENT_GRANTED",
            counterpart_type: "developer",
            counterpart_id: "developer:app_inline",
            counterpart_label: "Advisor Atlas",
            counterpart_email: "atlas@example.com",
            scope: "attr.financial.*",
            issued_at: "2026-07-09T19:26:29.000Z",
            expires_at: "2026-07-16T19:26:29.000Z",
          },
        ],
      });

      render(<ConsentCenterPage />);

      const dates = await screen.findByTestId("consent-active-row-dates");
      expect(dates.textContent).toContain("Started");
      expect(dates.textContent).toContain("Ends");

      const stopBtn = await screen.findByTestId("consent-active-row-stop");
      expect(stopBtn.textContent).toBe("Stop sharing");
      fireEvent.click(stopBtn);

      // Must confirm before revoking (prevents accidental one-tap revocation)
      expect(mocks.handleRevoke).not.toHaveBeenCalled();
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("Stop sharing with");
      expect(dialog.textContent).not.toContain("unused calendar time is refunded");

      fireEvent.click(within(dialog).getByRole("button", { name: "Keep sharing" }));
      expect(mocks.handleRevoke).not.toHaveBeenCalled();

      expect(mocks.toastShow).not.toHaveBeenCalled();
      await confirmStop(stopBtn);

      await waitFor(() => {
        expect(mocks.handleRevoke).toHaveBeenCalledWith(
          "attr.financial.*",
          "req_inline_stop_1",
          expect.objectContaining({ quiet: true }),
        );
      });
    });

    it("preserves buffered keystrokes in search when stale route query echoes arrive mid-typing", async () => {
      mocks.search = "tab=active";
      const { rerender } = render(<ConsentCenterPage />);

      const input = (await screen.findByPlaceholderText(
        /Search active access/i,
      )) as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "A" } });
      fireEvent.change(input, { target: { value: "Ankitzq" } });

      // Simulate a delayed Next router echo of an earlier partial query while still typing
      mocks.search = "tab=active&q=A";
      rerender(<ConsentCenterPage />);

      fireEvent.change(input, { target: { value: "Ankitzqh" } });
      expect(input.value).toBe("Ankitzqh");
    });

    it("renders Active Access modal with plain-English scope copy, clean Timeline, hidden $0 value, and Request ID inside collapsed Details", async () => {
      const requestId = "one_person_4eaa1234567890abcdef";
      const scope = "attr.financial.portfolio.account_summary.investment_gain_loss";
      mocks.search = `tab=active&requestId=${requestId}`;
      mocks.listEntries.mockResolvedValue({
        ...emptyListResponse(),
        surface: "active",
        total: 1,
        items: [
          {
            ...foodRequestEntry(),
            id: requestId,
            request_id: requestId,
            kind: "active_grant",
            status: "active",
            action: "CONSENT_GRANTED",
            scope,
            scope_description: "Account summary investment gain loss",
            counterpart_label: "Manish Kumar",
            counterpart_email: "manish@hussh.si",
            issued_at: Date.now() - 3_600_000,
            expires_at: Date.now() + 86_400_000,
            metadata: {
              request_source: "one_person_profile",
              upfront_price_reviewed: true,
              request_price_coins: 0,
            },
            consent_chain: [
              {
                id: "evt_allow",
                request_id: requestId,
                action: "CONSENT_GRANTED",
                status: "approved",
                scope,
                issued_at: Date.now() - 3_500_000,
              },
              {
                id: "evt_req",
                request_id: requestId,
                action: "REQUESTED",
                status: "pending",
                scope,
                issued_at: Date.now() - 3_600_000,
              },
            ],
          },
        ],
      });

      render(<ConsentCenterPage />);

      const sheet = await screen.findByRole("dialog");
      expect(
        await within(sheet).findByText("Portfolio investment gain or loss"),
      ).toBeInTheDocument();
      expect(
        within(sheet).getByTestId("consent-access-plain-explanation"),
      ).toHaveTextContent(
        "Your overall investment gain or loss from your portfolio account summary.",
      );

      // Raw humanized slug and repeated Title Case slug in Timeline are gone.
      expect(sheet).not.toHaveTextContent(/Account summary investment gain loss/i);
      expect(sheet).not.toHaveTextContent(
        /Financial Portfolio Account Summary Investment Gain Loss/i,
      );
      expect(within(sheet).getByText("Timeline")).toBeInTheDocument();
      expect(within(sheet).getByText("Allowed")).toBeInTheDocument();
      expect(within(sheet).getByText("Requested")).toBeInTheDocument();

      // $0 / 0 Hussh coins noise is hidden completely.
      expect(sheet).not.toHaveTextContent(/0 Hussh coins/i);
      expect(within(sheet).queryByText("Request value")).toBeNull();

      // Raw Request ID lives inside collapsed Details disclosure, not the main summary <dl>.
      const disclosure = within(sheet).getByTestId(
        "consent-entry-details-disclosure",
      ) as HTMLDetailsElement;
      expect(disclosure.open).toBe(false);
      expect(within(disclosure).getByText("Details")).toBeInTheDocument();
      expect(within(disclosure).getByText("Request ID")).toBeInTheDocument();
      expect(within(disclosure).getByText(requestId)).toBeInTheDocument();
    });
  });
});
