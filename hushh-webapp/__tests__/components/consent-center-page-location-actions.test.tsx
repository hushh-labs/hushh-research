import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConsentCenterPage } from "@/components/consent/consent-center-page";
import { resetIdleSchedulerForTests } from "@/lib/perf/idle-scheduler";

// Verifies that One Location rows in the Access Manager (/consents) route their
// Allow / Decline / Revoke CTAs through the dedicated One Location hook
// (E2E-encrypted endpoints), NOT the generic developer-consent pipeline. This
// locks the parity fix so the consent manager behaves like the One Location
// page Activity tab. Regression guard for the UAT "Failed to revoke consent"
// bug on `one_location_grant:*` entries.

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  getIdToken: vi.fn().mockResolvedValue("id-token"),
  getVaultOwnerToken: vi.fn(() => "vault-token"),
  isVaultUnlocked: true,
  search: "tab=active&requestId=one_location_grant:grant-1",
  getSummary: vi.fn(),
  listEntries: vi.fn(),
  lookupPendingRequests: vi.fn(),
  // generic developer-consent handlers (must NOT fire for location rows)
  handleApprove: vi.fn(),
  handleDeny: vi.fn(),
  handleRevoke: vi.fn(),
  // One Location handlers (must fire for location rows)
  handleLocationApprove: vi.fn(),
  handleLocationDeny: vi.fn(),
  handleLocationRevoke: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => "/consents",
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "user-1", getIdToken: mocks.getIdToken },
    userId: "user-1",
    loading: false,
  }),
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
  }),
}));

vi.mock("@/lib/consent", () => ({
  useConsentActions: () => ({
    handleApprove: mocks.handleApprove,
    handleDeny: mocks.handleDeny,
    handleRevoke: mocks.handleRevoke,
    activeAction: null,
    activeActions: [],
    isRequestBusy: () => false,
    isScopeBusy: () => false,
  }),
  useOneLocationConsentActions: () => ({
    handleApprove: mocks.handleLocationApprove,
    handleDeny: mocks.handleLocationDeny,
    handleRevoke: mocks.handleLocationRevoke,
    activeAction: null,
    activeActions: [],
    isRequestBusy: () => false,
    isScopeBusy: () => false,
  }),
  // Marketplace rows route through a dedicated hook; no-op for these tests.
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

vi.mock("@/lib/services/cache-service", () => ({
  CacheService: {
    getInstance: () => ({
      invalidatePattern: vi.fn(),
      peek: vi.fn(() => null),
      subscribe: vi.fn(() => () => {}),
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
    listEntries: mocks.listEntries,
    lookupPendingRequests: mocks.lookupPendingRequests,
  },
}));

function installDesktopMediaQuery() {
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

function summaryResponse(counts: {
  pending: number;
  active: number;
  previous: number;
}) {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    counts,
  };
}

function activeLocationGrantList() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "active",
    query: "",
    page: 1,
    limit: 20,
    total: 1,
    has_more: false,
    items: [
      {
        id: "one_location_grant:grant-1",
        kind: "active_grant",
        status: "active",
        action: "CONSENT_GRANTED",
        scope: "cap.location.live.view",
        scope_description: "Live location sharing",
        counterpart_type: "investor",
        counterpart_label: "hushh Social",
        issued_at: "2026-06-24T18:03:06.000Z",
        expires_at: "2026-06-25T00:03:06.000Z",
        metadata: {
          request_source: "one_location_share_grant",
          section: "people",
          grant_id: "grant-1",
        },
      },
    ],
  };
}

function receivedLocationGrantList() {
  const response = activeLocationGrantList();
  return {
    ...response,
    items: response.items.map((entry) => ({
      ...entry,
      counterpart_label: "Aarav's location",
      metadata: {
        ...entry.metadata,
        section: "shared",
      },
    })),
  };
}

function pendingLocationRequestList() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "pending",
    query: "",
    page: 1,
    limit: 20,
    total: 1,
    has_more: false,
    items: [
      {
        id: "one_location_request:req-1",
        kind: "incoming_request",
        status: "pending",
        action: "REQUESTED",
        scope: "cap.location.live.view",
        scope_description: "Live location access request",
        counterpart_type: "investor",
        counterpart_label: "hushh Social",
        request_id: "req-1",
        issued_at: "2026-06-24T18:03:06.000Z",
        metadata: {
          request_source: "one_location_access_request",
          section: "approvals",
          request_id: "req-1",
        },
      },
    ],
  };
}

function pendingCircleMemberInviteList() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "pending",
    query: "",
    page: 1,
    limit: 20,
    total: 1,
    has_more: false,
    items: [
      {
        id: "one_location_circle_member_invite:invite-1",
        kind: "invite",
        status: "pending",
        action: "CIRCLE_MEMBER_INVITED",
        scope: null,
        scope_description: "Invitation to join Hushh Family",
        counterpart_type: "investor",
        counterpart_label: "Bob",
        request_id: "invite-1",
        request_url:
          "/one/location?tab=people&circleInviteId=invite-1",
        issued_at: "2026-06-24T18:03:06.000Z",
        expires_at: "2026-06-27T18:03:06.000Z",
        metadata: {
          request_source: "one_location_circle_member_invite",
          workflow_kind: "circle_membership",
          section: "people",
          invite_id: "invite-1",
          circle_id: "circle-1",
          circle_name: "Hushh Family",
          requester_label: "Bob",
        },
      },
    ],
  };
}

function activeDeveloperGrantList() {
  return {
    user_id: "user-1",
    actor: "investor",
    mode: "consents",
    surface: "active",
    query: "",
    page: 1,
    limit: 20,
    total: 1,
    has_more: false,
    items: [
      {
        id: "grant-dev-1",
        kind: "active_grant",
        status: "active",
        action: "CONSENT_GRANTED",
        scope: "attr.shopping.receipts.*",
        scope_description: "Shopping receipts",
        counterpart_type: "developer",
        counterpart_label: "Macy's CRM",
        issued_at: "2026-06-24T18:03:06.000Z",
        metadata: { request_source: "developer_api_v1" },
      },
    ],
  };
}

describe("ConsentCenterPage One Location action routing", () => {
  beforeEach(() => {
    publishValidatedAuthSessionOwner("user-1");
    vi.clearAllMocks();
    mocks.getVaultOwnerToken.mockImplementation(() => "vault-token");
    mocks.isVaultUnlocked = true;
    mocks.handleLocationApprove.mockResolvedValue(undefined);
    mocks.handleLocationDeny.mockResolvedValue(undefined);
    mocks.handleLocationRevoke.mockResolvedValue(undefined);
    mocks.handleRevoke.mockResolvedValue(undefined);
    installDesktopMediaQuery();
  });

  async function confirmAfterUndoWindow(confirmation: HTMLElement) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(within(confirmation).getByRole("button", { name: "Stop sharing" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
      expect(mocks.handleRevoke).not.toHaveBeenCalled();
      expect(mocks.handleLocationRevoke).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    } finally {
      vi.useRealTimers();
    }
  }

  it("revokes an active location grant through the One Location hook, not the generic flow", async () => {
    mocks.search = "tab=active&requestId=one_location_grant:grant-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 0, active: 1, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(activeLocationGrantList());

    render(<ConsentCenterPage />);

    const revokeButton = (await screen.findByRole(
      "button",
      {
        name: "Stop sharing",
      },
      { timeout: 5_000 },
    )) as HTMLButtonElement;
    fireEvent.click(revokeButton);

    expect(mocks.handleLocationRevoke).not.toHaveBeenCalled();
    expect(mocks.handleRevoke).not.toHaveBeenCalled();
    const confirmation = await screen.findByRole("alertdialog", {
      name: "Stop sharing with hushh Social?",
    });
    await confirmAfterUndoWindow(confirmation);

    await waitFor(() => {
      expect(mocks.handleLocationRevoke).toHaveBeenCalledTimes(1);
    });
    expect(mocks.handleLocationRevoke).toHaveBeenCalledWith(
      expect.objectContaining({ id: "one_location_grant:grant-1" }),
      { quiet: true },
    );
    expect(mocks.handleRevoke).not.toHaveBeenCalled();
  });

  it("allows a pending location request through the One Location hook", async () => {
    mocks.search = "tab=pending&requestId=one_location_request:req-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 1, active: 0, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(pendingLocationRequestList());

    render(<ConsentCenterPage />);

    const duration = await screen.findByRole("combobox", {
      name: "Access duration",
    });
    expect(duration.textContent).toContain("1 hour");
    const allowButton = (await screen.findByRole("button", {
      name: "Allow",
    })) as HTMLButtonElement;
    fireEvent.click(allowButton);
    await waitFor(() => {
      expect(mocks.handleLocationApprove).toHaveBeenCalledTimes(1);
    });
    expect(mocks.handleLocationApprove).toHaveBeenCalledWith(
      expect.objectContaining({ id: "one_location_request:req-1" }),
      1,
    );
    expect(mocks.handleApprove).not.toHaveBeenCalled();
  });

  it("offers only the canonical Location duration policy", async () => {
    mocks.search = "tab=pending&requestId=one_location_request:req-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 1, active: 0, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(pendingLocationRequestList());

    render(<ConsentCenterPage />);

    fireEvent.click(
      await screen.findByRole("combobox", { name: "Access duration" }),
    );
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "30 min",
      "1 hour",
      "4 hours",
      "24 hours",
    ]);
    expect(screen.queryByRole("option", { name: "7 days" })).toBeNull();
  });

  it("denies a pending location request through the One Location hook", async () => {
    mocks.search = "tab=pending&requestId=one_location_request:req-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 1, active: 0, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(pendingLocationRequestList());

    render(<ConsentCenterPage />);

    const denyButton = (await screen.findByRole("button", {
      name: "Decline",
    })) as HTMLButtonElement;
    fireEvent.click(denyButton);
    expect(mocks.handleLocationDeny).not.toHaveBeenCalled();
    expect(mocks.handleDeny).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Decline" }));
    await waitFor(() => {
      expect(mocks.handleLocationDeny).toHaveBeenCalledTimes(1);
    });
    expect(mocks.handleLocationDeny).toHaveBeenCalledWith(
      expect.objectContaining({ id: "one_location_request:req-1" }),
    );
    expect(mocks.handleDeny).not.toHaveBeenCalled();
  });

  it("shows a Circle invitation in Requests without generic location approval controls", async () => {
    mocks.search =
      "tab=pending&requestId=one_location_circle_member_invite:invite-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 1, active: 0, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(pendingCircleMemberInviteList());

    render(<ConsentCenterPage />);

    expect(
      await screen.findAllByText("Bob invited you to join Hushh Family.", {
        exact: false,
      }),
    ).not.toHaveLength(0);
    expect(
      screen.getByRole("link", { name: "Open invitation" }),
    ).toHaveAttribute(
      "href",
      "/one/location?circleInviteId=invite-1&section=people",
    );
    expect(
      screen.queryByRole("button", { name: "Allow" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Decline" }),
    ).not.toBeInTheDocument();
    expect(mocks.handleLocationApprove).not.toHaveBeenCalled();
  });


  it("keeps non-location active grants on the generic consent revoke flow", async () => {
    mocks.search = "tab=active&requestId=grant-dev-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 0, active: 1, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(activeDeveloperGrantList());

    render(<ConsentCenterPage />);

    const revokeButton = (await screen.findByRole("button", {
      name: "Stop sharing",
    })) as HTMLButtonElement;
    fireEvent.click(revokeButton);

    expect(mocks.handleRevoke).not.toHaveBeenCalled();
    expect(mocks.handleLocationRevoke).not.toHaveBeenCalled();
    const confirmation = await screen.findByRole("alertdialog", {
      name: "Stop sharing with Macy's CRM?",
    });
    await confirmAfterUndoWindow(confirmation);

    await waitFor(() => {
      expect(mocks.handleRevoke).toHaveBeenCalledWith(
        "attr.shopping.receipts.*",
        undefined,
        { quiet: true, counterpartId: null },
      );
    });
    expect(mocks.handleLocationRevoke).not.toHaveBeenCalled();
  });

  it("does not offer revoke for a received Location grant", async () => {
    mocks.search = "tab=active&requestId=one_location_grant:grant-1";
    mocks.getSummary.mockResolvedValue(
      summaryResponse({ pending: 0, active: 1, previous: 0 }),
    );
    mocks.listEntries.mockResolvedValue(receivedLocationGrantList());

    render(<ConsentCenterPage />);

    expect(
      await screen.findByRole("dialog", { name: "Aarav's location" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Stop sharing" }),
    ).toBeNull();
    expect(screen.queryByText("Manage access")).toBeNull();
  });
});

// Run 4 (O1): the Requests tab did not live-update; a new request appeared
// after more than 120s. There is no push on the web.
describe("ConsentCenterPage Requests live refresh", () => {
  beforeEach(() => {
    publishValidatedAuthSessionOwner("user-1");
    vi.clearAllMocks();
    mocks.getVaultOwnerToken.mockImplementation(() => "vault-token");
    mocks.isVaultUnlocked = true;
    installDesktopMediaQuery();
    vi.useFakeTimers();
    // The shared idle clock runs on multiples of the interval, after a frame.
    vi.setSystemTime(new Date(1789930800000));
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      setTimeout(() => cb(0), 0);
      return 1;
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" as DocumentVisibilityState });
    mocks.getSummary.mockResolvedValue(summaryResponse({ pending: 1, active: 0, previous: 0 }));
    mocks.listEntries.mockImplementation(async ({ surface }: { surface: string }) =>
      surface === "pending" ? pendingLocationRequestList() : { ...activeLocationGrantList(), items: [], total: 0 });
  });
  afterEach(() => {
    resetIdleSchedulerForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const pendingReads = () => mocks.listEntries.mock.calls
    .filter(([input]) => (input as { surface: string }).surface === "pending").length;

  it("re-reads Requests about every 10s while it is on screen, quietly", async () => {
    mocks.search = "tab=pending";
    render(<ConsentCenterPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const afterMount = pendingReads();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(pendingReads() - afterMount).toBe(3);
    expect(document.querySelector(".animate-spin")).toBeNull();
  });

  it("control: another tab does not re-read Requests", async () => {
    mocks.search = "tab=active";
    render(<ConsentCenterPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_500); });
    expect(pendingReads()).toBe(0);
  });
});
