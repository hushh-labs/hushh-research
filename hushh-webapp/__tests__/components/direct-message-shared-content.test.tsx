// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DirectMessageSharedContent,
  directMessagePlainText,
} from "@/components/direct-messages/direct-message-shared-content";
import { DirectMessageSharedLedgerProvider } from "@/components/direct-messages/direct-message-shared-ledger-context";
import {
  formatAnswerRequestReference,
  formatInfoRequestReference,
  formatLocationShareReference,
} from "@/lib/direct-messages/shared-content-contract";
import { VaultContext, type VaultContextType } from "@/lib/vault/vault-context";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mockAuthState = vi.hoisted(() => ({
  user: null as { getIdToken: () => Promise<string> } | null,
  userId: null as string | null,
}));

vi.mock("@/components/consent/answer-request-card", () => ({
  AnswerRequestCard: ({ requestId, embedded }: { requestId: string; embedded?: boolean }) => (
    <div data-testid="mock-answer-request-card" data-embedded={String(Boolean(embedded))}>
      {requestId}
    </div>
  ),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => mockAuthState,
}));

const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";
const SECOND_UUID = "0194f1a2-7b3c-7def-8123-456789abcdef";
const THIRD_UUID = "0194f1a2-7b3c-7def-9456-456789abcdef";

function createVaultContext(overrides?: Partial<VaultContextType>): VaultContextType {
  return {
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "test-vault-token",
    tokenExpiresAt: Date.now() + 60_000,
    unlockVault: vi.fn(),
    lockVault: vi.fn(),
    getVaultOwnerToken: vi.fn(() => "test-vault-token"),
    isVaultTokenValid: vi.fn(() => true),
    ...overrides,
  };
}

describe("DirectMessageSharedContent (#10600 Phase 1a)", () => {
  beforeEach(() => {
    mockAuthState.user = null;
    mockAuthState.userId = null;
    vi.restoreAllMocks();
    OneLocationStateResource.discardAll();
  });

  afterEach(() => {
    cleanup();
    OneLocationStateResource.discardAll();
  });

  it("strips all native opaque share/request tokens from plain-text copy", () => {
    expect(directMessagePlainText(`[location-request:${SAMPLE_UUID}]`)).toBeNull();
    expect(directMessagePlainText(formatAnswerRequestReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText(formatInfoRequestReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText(formatLocationShareReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText("Ordinary human message")).toBe("Ordinary human message");
  });

  it.each([false, true])("reviews exact Location terms and fences a delayed reply after lock (%s)", async (lockBeforeReply) => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "recipient";
    const state = { ownerGrants: [], receivedGrants: [], requests: [{
      id: SAMPLE_UUID, ownerUserId: "recipient", requesterUserId: "sender", status: "pending",
      requesterDisplayName: "Alice", requestedDurationHours: 4, requestedDurationMode: "timed", requestRevision: 7,
    }] };
    const read = vi.spyOn(OneLocationService, "getState").mockResolvedValue(state as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
    let finish!: (value: Awaited<ReturnType<typeof OneLocationService.approveRequest>>) => void;
    const approval = new Promise<Awaited<ReturnType<typeof OneLocationService.approveRequest>>>(resolve => { finish = resolve; });
    const approve = vi.spyOn(OneLocationService, "approveRequest").mockReturnValue(approval);
    const tree = (unlocked: boolean) => <VaultContext.Provider value={createVaultContext({ isVaultUnlocked: unlocked, vaultOwnerToken: unlocked ? "test-vault-token" : null })}><DirectMessageSharedLedgerProvider>
      <DirectMessageSharedContent content={`[location-request:${SAMPLE_UUID}]`} senderIsViewer={false} />
    </DirectMessageSharedLedgerProvider></VaultContext.Provider>;
    const view = render(tree(true));
    const allow = await screen.findByRole("button", { name: "Allow 4 hr" });
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(allow);
    await waitFor(() => expect(approve).toHaveBeenCalledWith(expect.objectContaining({
      requestId: SAMPLE_UUID, expectedRequestRevision: 7, durationHours: 4, durationMode: "timed", approvalMode: "manual",
    })));
    if (lockBeforeReply) {
      advanceVaultSessionEpoch();
      view.rerender(tree(false));
    }
    await act(async () => finish({ grant: { id: SECOND_UUID } } as Awaited<ReturnType<typeof OneLocationService.approveRequest>>));
    expect(read).toHaveBeenCalledTimes(lockBeforeReply ? 1 : 2);
  });

  it("renders embedded AnswerRequestCard for [answer-request:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatAnswerRequestReference(SAMPLE_UUID)}
        senderIsViewer={true}
      />,
    );
    const card = screen.getByTestId("mock-answer-request-card");
    expect(card.textContent).toBe(SAMPLE_UUID);
    expect(card.getAttribute("data-embedded")).toBe("true");
  });

  it("renders live information request card for [info-request:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatInfoRequestReference(SAMPLE_UUID)}
        senderIsViewer={true}
      />,
    );
    expect(screen.getByTestId(`dm-info-request-card-${SAMPLE_UUID}`)).toBeTruthy();
    expect(screen.getByText(/Information request sent/i)).toBeTruthy();
  });

  it("renders live location share card for [location-share:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatLocationShareReference(SAMPLE_UUID)}
        senderIsViewer={false}
      />,
    );
    expect(screen.getByTestId(`dm-location-share-card-${SAMPLE_UUID}`)).toBeTruthy();
    expect(screen.getByText("Live location")).toBeTruthy();
  });

  it("coalesces N info-request cards onto one cached Consent Center read without force or focus storms", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-recipient";

    const getCenterSpy = vi
      .spyOn(ConsentCenterService, "getCenter")
      .mockImplementation(async (params) => {
        if (params.view === "incoming") {
          return {
            actor: "investor",
            summary: { pending: 1, active: 1, previous: 1 },
            incoming_requests: [
              {
                id: "e1",
                kind: "incoming_request",
                status: "pending",
                action: "request",
                bundle_id: SAMPLE_UUID,
                bundle_label: "Billing address",
                reason: "Verify billing address",
              },
            ],
            active_grants: [
              {
                id: "e2",
                kind: "active_grant",
                status: "active",
                action: "approve",
                bundle_id: SECOND_UUID,
                bundle_label: "Work email",
                reason: "Send contract copy",
              },
            ],
          };
        }
        return {
          actor: "investor",
          summary: { pending: 1, active: 1, previous: 1 },
          history: [
            {
              id: "e3",
              kind: "history",
              status: "revoked",
              action: "revoke",
              bundle_id: THIRD_UUID,
              bundle_label: "Phone number",
              reason: "Emergency contact",
            },
          ],
        };
      });

    render(
      <DirectMessageSharedLedgerProvider>
        <DirectMessageSharedContent
          content={formatInfoRequestReference(SAMPLE_UUID)}
          senderIsViewer={false}
        />
        <DirectMessageSharedContent
          content={formatInfoRequestReference(SECOND_UUID)}
          senderIsViewer={false}
        />
        <DirectMessageSharedContent
          content={formatInfoRequestReference(THIRD_UUID)}
          senderIsViewer={false}
        />
      </DirectMessageSharedLedgerProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Verify billing address")).toBeTruthy();
      expect(screen.getByText("Send contract copy")).toBeTruthy();
      expect(screen.getByText("Emergency contact")).toBeTruthy();
    });

    // 3 mounted cards share 1 incoming + 1 history read (never 3x2 = 6), and never force: true.
    expect(getCenterSpy).toHaveBeenCalledTimes(2);
    for (const call of getCenterSpy.mock.calls) {
      expect(call[0].force).not.toBe(true);
    }

    // Focus events must not trigger any per-card or provider refetch storm.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(getCenterSpy).toHaveBeenCalledTimes(2);

    // A single consent mutation event triggers one shared refresh (2 calls, not 6).
    await act(async () => {
      dispatchConsentStateChanged({ action: "approve", bundleId: SAMPLE_UUID });
    });
    await waitFor(() => {
      expect(getCenterSpy).toHaveBeenCalledTimes(4);
    });
  });

  it("coalesces N location-share cards onto one OneLocationStateResource read without focus or read-event storms", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-owner";

    const getStateSpy = vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      ownerGrants: [
        {
          id: SAMPLE_UUID,
          ownerUserId: "user-owner",
          recipientUserId: "user-peer",
          recipientKeyId: "k1",
          status: "active",
          consentScope: "location.live",
          capabilityScopes: [],
          durationMode: "timed",
          durationHours: 1,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        {
          id: SECOND_UUID,
          ownerUserId: "user-owner",
          recipientUserId: "user-peer",
          recipientKeyId: "k1",
          status: "revoked",
          consentScope: "location.live",
          capabilityScopes: [],
          durationMode: "until_stopped",
          durationHours: null,
        },
      ],
      receivedGrants: [],
      pendingIncomingRequests: [],
      pendingOutgoingRequests: [],
      circles: [],
    });

    render(
      <VaultContext.Provider value={createVaultContext()}>
        <DirectMessageSharedLedgerProvider>
          <DirectMessageSharedContent
            content={formatLocationShareReference(SAMPLE_UUID)}
            senderIsViewer={true}
          />
          <DirectMessageSharedContent
            content={formatLocationShareReference(SECOND_UUID)}
            senderIsViewer={true}
          />
          <DirectMessageSharedContent
            content={formatLocationShareReference(THIRD_UUID)}
            senderIsViewer={true}
          />
        </DirectMessageSharedLedgerProvider>
      </VaultContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Shared for 1 hour")).toBeTruthy();
      expect(screen.getAllByText("This location share has ended.")).toHaveLength(2);
    });

    // 3 mounted location cards share a single OneLocationService.getState read.
    expect(getStateSpy).toHaveBeenCalledTimes(1);

    // Focus and read-only feed events must not re-fetch location state.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      dispatchFeedStateChanged("read");
    });
    expect(getStateSpy).toHaveBeenCalledTimes(1);
  });
});
