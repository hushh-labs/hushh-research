import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), {
    dismiss: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
    promise: vi.fn(),
  });
  return {
    toast,
    vaultKey: "vault-key" as string | null,
    approvePendingConsent: vi.fn(),
    denyPendingConsent: vi.fn(),
    revokeConsent: vi.fn(),
    onConsentMutated: vi.fn(),
    requestInternalAppNavigation: vi.fn(),
  };
});

vi.mock("sonner", () => ({ toast: mocks.toast }));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    vaultKey: mocks.vaultKey,
    getVaultOwnerToken: () => "vault-owner-token",
  }),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    approvePendingConsent: mocks.approvePendingConsent,
    denyPendingConsent: mocks.denyPendingConsent,
    revokeConsent: mocks.revokeConsent,
  },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onConsentMutated: mocks.onConsentMutated },
}));

vi.mock("@/lib/consent/export-builder", () => ({
  ConsentExportNoDataError: class ConsentExportNoDataError extends Error {},
  buildConsentExportForScope: vi.fn(async () => ({ payload: { food: "ramen" } })),
}));

vi.mock("@/lib/consent/financial-plaid-export-refresh", () => ({
  PlaidExportRefreshError: class PlaidExportRefreshError extends Error {},
  ensureFreshPlaidProjectionForScope: vi.fn(async () => undefined),
}));

vi.mock("@/lib/vault/export-encrypt", () => ({
  generateExportKey: vi.fn(async () => "export-key"),
  encryptForExport: vi.fn(async () => ({
    ciphertext: "ciphertext",
    iv: "iv",
    tag: "tag",
  })),
  wrapExportKeyForConnector: vi.fn(),
}));

vi.mock("@/lib/utils/browser-navigation", () => ({
  requestInternalAppNavigation: mocks.requestInternalAppNavigation,
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdToken: vi.fn(async () => "id-token") },
}));

import { SpecialistPendingConsentRequestCard } from "@/components/agent/specialist-directive-card";
import { declinedChatRequestMessage } from "@/components/agent/workspace/agent-message-transforms";
import { ConsentPendingRequestRow } from "@/components/consent/consent-pending-row";
import { IncomingConsentChatBanner } from "@/components/consent/incoming-consent-chat-banner";
import {
  buildConnectionViewToastOptions,
  buildConsentActiveAccessHref,
  buildConsentRequestSheetHref,
  CONSENT_DECISION_FEEDBACK_MS,
  CONSENT_DECISION_LABELS,
  CONSENT_DECLINE_UNDO_MS,
  formatConnectionAllowFeedback,
  formatConnectionDeclineFeedback,
  formatConsentAllowFeedback,
  formatConsentDeclineUndoMessage,
  formatPendingConsentsAllowFeedback,
} from "@/lib/consent/consent-decision-contract";
import { groupPendingConsentRequests } from "@/lib/consent/owner-consent-request";
import { useConsentActions } from "@/lib/consent/use-consent-actions";
import { ownerConsentRequestActionable } from "@/lib/feed/feed-owner-consent-actionable";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";

function pendingEntry(
  overrides: Partial<ConsentCenterEntry> = {},
): ConsentCenterEntry {
  return {
    id: "req-dinner-1",
    request_id: "req-dinner-1",
    kind: "incoming_request",
    status: "pending",
    action: "REQUESTED",
    allowed_next_action: "review_request",
    scope: "attr.food.preferences.*",
    scope_description: "Preferences",
    counterpart_type: "person",
    counterpart_id: "user-kushal",
    counterpart_label: "Kushal Trivedi",
    reason: "Picking a place for dinner",
    issued_at: "1790000000000",
    metadata: {
      bundle_id: "bundle-dinner",
      expiry_hours: 168,
      requester_actor_type: "person",
    },
    ...overrides,
  };
}

describe("unified information-request decision contract (#11071)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.vaultKey = "vault-key";
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("exposes one verb set, one 5-second Undo window, and one canonical sheet URL across surfaces", () => {
    const entry = pendingEntry();
    const [request] = groupPendingConsentRequests([entry]);
    expect(request).toBeDefined();

    // 1. Feed "Needs you" row
    const feedRow = ownerConsentRequestActionable(request!, {
      allow: vi.fn(async () => true),
      deny: vi.fn(async () => true),
      openDetails: vi.fn(),
      onDecided: vi.fn(),
      sortAt: 1,
    });
    expect(feedRow.actions.map((action) => action.label)).toEqual([
      CONSENT_DECISION_LABELS.details,
      CONSENT_DECISION_LABELS.decline,
      CONSENT_DECISION_LABELS.allow,
    ]);
    expect(feedRow.phoneActions?.map((action) => action.label)).toEqual([
      CONSENT_DECISION_LABELS.review,
    ]);
    // Feed Decline is one-tap (5-second Undo), not armed second-tap confirmation.
    expect(feedRow.actions.find((action) => action.key === "deny")?.confirm).toBeFalsy();
    expect(request!.detailsHref).toBe(
      buildConsentRequestSheetHref({
        requestId: "req-dinner-1",
        bundleId: "bundle-dinner",
        from: "/one/feed",
      }),
    );

    // 2. Consent Center pending row
    const onRowAllow = vi.fn();
    const onRowDecline = vi.fn();
    const { unmount: unmountRow } = render(
      <ConsentPendingRequestRow
        entry={entry}
        summary="Food preferences"
        selected={false}
        onOpen={vi.fn()}
        decision={{ onAllow: onRowAllow, onDecline: onRowDecline }}
      />,
    );
    const rowShell = screen.getByTestId("consent-entry-row");
    const rowButtons = within(rowShell).getAllByRole("button");
    const rowLabels = rowButtons.map((button) => button.getAttribute("aria-label"));
    expect(rowLabels).toContain(CONSENT_DECISION_LABELS.decline);
    expect(rowLabels).toContain(CONSENT_DECISION_LABELS.allow);
    fireEvent.click(within(rowShell).getByRole("button", { name: CONSENT_DECISION_LABELS.decline }));
    expect(onRowDecline).toHaveBeenCalledTimes(1);
    unmountRow();

    // 3. Chat pending consent card
    const onChatDeny = vi.fn();
    const onChatAllow = vi.fn();
    const { unmount: unmountCard } = render(
      <SpecialistPendingConsentRequestCard
        item={{
          id: "req-dinner-1",
          requesterLabel: "Kushal Trivedi",
          scope: "attr.food.preferences.*",
          scopeDescription: "Preferences",
          expiryHours: 168,
          reason: "Picking a place for dinner",
          status: "pending",
          metadata: { requester_actor_type: "person" },
        }}
        onApprove={onChatAllow}
        onDeny={onChatDeny}
        onDetails={vi.fn()}
      />,
    );
    const chatDeny = screen.getByTestId("specialist-pending-consent-deny");
    const chatAllow = screen.getByTestId("specialist-pending-consent-approve");
    const chatDetails = screen.getByTestId("specialist-pending-consent-details");
    expect(chatDeny).toHaveTextContent(CONSENT_DECISION_LABELS.decline);
    expect(chatAllow).toHaveTextContent(CONSENT_DECISION_LABELS.allow);
    expect(chatDetails).toHaveTextContent(CONSENT_DECISION_LABELS.details);
    // One tap invokes onDeny directly so the shared 5-second Undo handles recovery.
    fireEvent.click(chatDeny);
    expect(onChatDeny).toHaveBeenCalledTimes(1);
    expect(chatDeny.getAttribute("data-armed")).toBeNull();
    unmountCard();

    // 4. In-app incoming consent banner
    const onBannerReview = vi.fn();
    render(
      <IncomingConsentChatBanner
        item={{
          requestId: "req-dinner-1",
          bundleId: "bundle-dinner",
          requesterLabel: "Kushal Trivedi",
          scopeLabel: "Food preferences",
        }}
        onReview={onBannerReview}
        onDismiss={vi.fn()}
      />,
    );
    const bannerReview = screen.getByTestId("incoming-consent-review-in-chat");
    expect(bannerReview).toHaveTextContent(CONSENT_DECISION_LABELS.review);
    fireEvent.click(bannerReview);
    expect(onBannerReview).toHaveBeenCalledTimes(1);
  });

  it("produces identical Allow, Decline Undo, and Connection feedback messages and View links", async () => {
    expect(CONSENT_DECLINE_UNDO_MS).toBe(5000);
    expect(CONSENT_DECISION_FEEDBACK_MS).toBe(6000);

    // Decline undo wording matches across Consent Center, Feed, and Chat.
    expect(formatConsentDeclineUndoMessage("Kushal Trivedi", true)).toBe(
      "Declined Kushal's request.",
    );
    expect(declinedChatRequestMessage("Kushal Trivedi")).toBe(
      "Declined Kushal's request.",
    );
    expect(formatConsentDeclineUndoMessage("Advisor Atlas", false)).toBe(
      "Declined Advisor Atlas's request.",
    );
    expect(formatConsentDeclineUndoMessage("   ", true)).toBe(
      "Declined the request.",
    );

    // Allow feedback wording matches across single-item sheet, bundle sheet, row, Feed, and Chat.
    const expectedAllow = formatConsentAllowFeedback("Kushal", ["Food preferences"]);
    expect(expectedAllow).toBe("Kushal can now see your Food preferences.");
    expect(
      formatPendingConsentsAllowFeedback([
        {
          developer: "Kushal Trivedi",
          scope: "attr.food.preferences.*",
          scopeDescription: "Preferences",
          metadata: { requester_actor_type: "person" },
        },
      ]),
    ).toBe(expectedAllow);

    // Approving through handleApproveBundle without an explicit successMessage (Chat card path)
    // automatically emits the unified message and View link to the active grant.
    mocks.approvePendingConsent.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "owner-1" }));
    await act(async () => {
      await result.current.handleApproveBundle(
        [
          {
            id: "req-dinner-1",
            developer: "Kushal Trivedi",
            scope: "attr.food.preferences.*",
            scopeDescription: "Preferences",
            requestedAt: 1790000000000,
            metadata: { requester_actor_type: "person" },
          },
        ],
        { bundleId: "bundle-dinner" },
      );
    });

    expect(mocks.toast.success).toHaveBeenCalledWith(
      expectedAllow,
      expect.objectContaining({
        id: "bundle-dinner",
        duration: CONSENT_DECISION_FEEDBACK_MS,
        action: expect.objectContaining({ label: CONSENT_DECISION_LABELS.view }),
      }),
    );
    const toastOptions = mocks.toast.success.mock.calls.at(-1)?.[1] as {
      action: { onClick: () => void };
    };
    toastOptions.action.onClick();
    expect(mocks.requestInternalAppNavigation).toHaveBeenCalledWith({
      href: buildConsentActiveAccessHref("req-dinner-1"),
      scroll: false,
    });

    // Connection decisions confirm what happened and link to Connect.
    expect(formatConnectionAllowFeedback("Rohan")).toBe("You're connected with Rohan.");
    expect(formatConnectionDeclineFeedback("Rohan")).toBe(
      "Declined Rohan's connection request.",
    );
    const connectionToast = buildConnectionViewToastOptions();
    expect(connectionToast.duration).toBe(CONSENT_DECISION_FEEDBACK_MS);
    expect(connectionToast.action.label).toBe(CONSENT_DECISION_LABELS.view);
    connectionToast.action.onClick();
    expect(mocks.requestInternalAppNavigation).toHaveBeenCalledWith({
      href: "/one/connect",
      scroll: false,
    });
  });
});
