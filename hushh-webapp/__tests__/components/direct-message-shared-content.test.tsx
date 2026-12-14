// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DirectMessageSharedContent,
  directMessagePlainText,
} from "@/components/direct-messages/direct-message-shared-content";
import {
  DirectMessageSharedLedgerProvider,
  useDirectMessageSharedLedger,
} from "@/components/direct-messages/direct-message-shared-ledger-context";
import {
  formatAnswerRequestReference,
  formatInfoRequestReference,
  formatLocationShareReference,
} from "@/lib/direct-messages/shared-content-contract";
import { VaultContext, type VaultContextType } from "@/lib/vault/vault-context";
import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { PersonProfileService } from "@/lib/services/person-profile-service";
import { CacheService } from "@/lib/services/cache-service";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";
import { MESSAGE_SEARCH_HIGHLIGHT_LIMIT, messageSearchHasMatch } from "@/lib/direct-messages/message-search";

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
    publishValidatedAuthSessionOwner(null);
    vi.restoreAllMocks();
    OneLocationStateResource.discardAll();
    CacheService.getInstance().clear();
  });

  afterEach(() => {
    cleanup();
    publishValidatedAuthSessionOwner(null);
    vi.useRealTimers();
    OneLocationStateResource.discardAll();
    CacheService.getInstance().clear();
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

  it.each(["Budget", "a+b?", "[match]", "(.*)", "<img src=x onerror=alert(1)>", "İ", "😀"])(
    "highlights literal human text safely without altering its original characters: %s", (query) => {
      const text = `Before ${query} / ${query.toUpperCase()} after`;
      const { container } = render(<DirectMessageSharedContent content={text} senderIsViewer={false} searchQuery={query} />);
      expect(container.textContent).toBe(text);
      expect(Array.from(container.querySelectorAll("mark"), mark => mark.textContent)).toEqual([query, query.toUpperCase()]);
      expect(container.querySelector("img")).toBeNull();
    },
  );

  it("never applies text search highlighting inside an opaque share card", () => {
    const { container } = render(<DirectMessageSharedContent content={formatAnswerRequestReference(SAMPLE_UUID)} senderIsViewer={false} searchQuery={SAMPLE_UUID} />);
    expect(screen.getByTestId("mock-answer-request-card")).toHaveTextContent(SAMPLE_UUID);
    expect(container.querySelector("mark")).toBeNull();
  });

  it("bounds marks for a maximum-length repetitive message without losing text or message-level matches", () => {
    const text = "a".repeat(DIRECT_MESSAGE_MAX_LENGTH);
    const { container, rerender } = render(<DirectMessageSharedContent content={text} senderIsViewer={false} searchQuery="a" />);
    expect(container.querySelectorAll("mark")).toHaveLength(MESSAGE_SEARCH_HIGHLIGHT_LIMIT);
    expect(container.textContent).toBe(text);
    expect(messageSearchHasMatch(text, "a")).toBe(true);
    rerender(<DirectMessageSharedContent content={text} senderIsViewer={false} searchQuery={text} />);
    expect(container.querySelectorAll("mark")).toHaveLength(1);
    const oversizedQuery = `${text}a`;
    rerender(<DirectMessageSharedContent content={text} senderIsViewer={false} searchQuery={oversizedQuery} />);
    expect(container.querySelector("mark")).toBeNull();
    expect(container.textContent).toBe(text);
    expect(messageSearchHasMatch(text, oversizedQuery)).toBe(false);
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

  it.each(["requester", "owner"])("shows the canonical information cancellation time for the %s", async role => {
    const requestedAt = "2026-12-13T09:00:00Z";
    const cancelledAt = "2026-12-14T12:34:00Z";
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-recipient";
    publishValidatedAuthSessionOwner("user-recipient");
    vi.spyOn(PersonProfileService, "getInformationRequest").mockResolvedValue({
      bundleId: SAMPLE_UUID, personRef: "peer", purpose: "Verify work email", durationSeconds: 3600,
      cancelled: true, items: [{ requestId: "r1", scopeRef: "work-email", label: "Work email", sensitivity: null, status: "cancelled" }],
      progress: { requested_at: requestedAt, outcome: "cancelled", decided_at: cancelledAt, fields: [] },
    });
    vi.spyOn(ConsentCenterService, "getCenter").mockImplementation(async params => ({
      actor: "investor", summary: { pending: 0, active: 0, previous: 1 },
      incoming_requests: [], active_grants: [], history: params.view === "history" ? [{
        id: "cancelled", kind: "history", status: "cancelled", action: "CANCELLED",
        bundle_id: SAMPLE_UUID, bundle_label: "Work email", issued_at: Date.parse(cancelledAt),
      }] : [],
    } as Awaited<ReturnType<typeof ConsentCenterService.getCenter>>));
    render(<VaultContext.Provider value={createVaultContext()}>
      <DirectMessageSharedContent content={formatInfoRequestReference(SAMPLE_UUID)} senderIsViewer={role === "requester"} />
    </VaultContext.Provider>);
    await waitFor(() => expect(screen.getByTestId(`dm-info-request-card-${SAMPLE_UUID}`).querySelector("time")).not.toBeNull());
    const time = screen.getByTestId(`dm-info-request-card-${SAMPLE_UUID}`).querySelector("time");
    expect(time?.dateTime).toBe("2026-12-14T12:34:00.000Z");
    expect(time?.dateTime).not.toBe(requestedAt);
  });

  it("never substitutes the original request time for a missing cancellation event", async () => {
    mockAuthState.userId = "user-recipient";
    publishValidatedAuthSessionOwner("user-recipient");
    vi.spyOn(PersonProfileService, "getInformationRequest").mockResolvedValue({
      bundleId: SAMPLE_UUID, personRef: "peer", purpose: "Verify work email", durationSeconds: 3600,
      cancelled: true, items: [{ requestId: "r1", scopeRef: "work-email", label: "Work email", sensitivity: null, status: "cancelled" }],
      progress: { requested_at: "2026-12-13T09:00:00Z", outcome: "cancelled", decided_at: "invalid", fields: [] },
    });
    render(<VaultContext.Provider value={createVaultContext()}>
      <DirectMessageSharedContent content={formatInfoRequestReference(SAMPLE_UUID)} senderIsViewer />
    </VaultContext.Provider>);
    await screen.findByText("Cancelled", { exact: true });
    expect(screen.getByTestId(`dm-info-request-card-${SAMPLE_UUID}`).querySelector("time")).toBeNull();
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

  it("shows the server end time and ends a timed location card without another network read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    mockAuthState.userId = "user-owner";
    const expiresAt = "2026-12-14T12:00:02Z";
    const getState = vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      ownerGrants: [{
        id: SAMPLE_UUID, ownerUserId: "user-owner", recipientUserId: "user-peer",
        recipientKeyId: "key", status: "active", consentScope: "location.live",
        capabilityScopes: [], durationMode: "timed", durationHours: 1, expiresAt,
      }],
      receivedGrants: [],
    } as Awaited<ReturnType<typeof OneLocationService.getState>>);
    await act(async () => {
      render(
        <VaultContext.Provider value={createVaultContext()}>
          <DirectMessageSharedLedgerProvider>
            <DirectMessageSharedContent content={formatLocationShareReference(SAMPLE_UUID)} senderIsViewer />
          </DirectMessageSharedLedgerProvider>
        </VaultContext.Provider>,
      );
    });
    const card = screen.getByTestId(`dm-location-share-card-${SAMPLE_UUID}`);
    expect(card.textContent).toContain("Active");
    expect(card.textContent).toContain("Ends ");
    expect(card.querySelector("time")?.dateTime).toBe(expiresAt);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(card.textContent).toContain("Ended");
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it("ends a timed card when its first response arrives after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    mockAuthState.userId = "user-owner";
    const expiresAt = "2026-12-14T12:00:02Z";
    let finish!: (value: Awaited<ReturnType<typeof OneLocationService.getState>>) => void;
    vi.spyOn(OneLocationService, "getState").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => {
      render(<VaultContext.Provider value={createVaultContext()}>
        <DirectMessageSharedContent content={formatLocationShareReference(SAMPLE_UUID)} senderIsViewer />
      </VaultContext.Provider>);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    await act(async () => finish({ ownerGrants: [{
      id: SAMPLE_UUID, ownerUserId: "user-owner", recipientUserId: "user-peer", recipientKeyId: "key",
      status: "active", consentScope: "location.live", capabilityScopes: [], durationMode: "timed",
      durationHours: 1, expiresAt,
    }], receivedGrants: [] } as Awaited<ReturnType<typeof OneLocationService.getState>>));
    expect(screen.queryByText("Active", { exact: true })).toBeNull();
    expect(screen.getByText("Ended", { selector: "span" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
  });

  it("keeps an open-ended location share explicit without manufacturing an end time", async () => {
    mockAuthState.userId = "user-owner";
    vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      ownerGrants: [{
        id: SAMPLE_UUID, ownerUserId: "user-owner", recipientUserId: "user-peer",
        recipientKeyId: "key", status: "active", consentScope: "location.live",
        capabilityScopes: [], durationMode: "until_stopped", durationHours: null,
      }],
      receivedGrants: [],
    } as Awaited<ReturnType<typeof OneLocationService.getState>>);
    render(
      <VaultContext.Provider value={createVaultContext()}>
        <DirectMessageSharedContent content={formatLocationShareReference(SAMPLE_UUID)} senderIsViewer />
      </VaultContext.Provider>,
    );
    await screen.findByText("Shared until stopped");
    expect(screen.getByTestId(`dm-location-share-card-${SAMPLE_UUID}`).querySelector("time")).toBeNull();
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

  it("loads once per owner and never exposes a delayed location response after switching accounts", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "owner-a";
    type LocationState = Awaited<ReturnType<typeof OneLocationService.getState>>;
    const state = (id: string) => ({
      ownerGrants: [{ id }], receivedGrants: [], pendingIncomingRequests: [], pendingOutgoingRequests: [], circles: [],
    } as unknown as LocationState);
    let resolveOld!: (value: LocationState) => void;
    const getState = vi.spyOn(OneLocationService, "getState")
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(state("new-owner-grant"));

    function LocationProbe() {
      const ledger = useDirectMessageSharedLedger();
      const ensureLoaded = ledger?.location.ensureLoaded;
      useEffect(() => { void ensureLoaded?.(); }, [ensureLoaded]);
      return <div data-testid="location-owner-grant">{ledger?.location.state?.ownerGrants[0]?.id ?? "loading"}</div>;
    }
    const tree = (token: string) => <VaultContext.Provider value={createVaultContext({ vaultOwnerToken: token })}>
      <DirectMessageSharedLedgerProvider><LocationProbe /></DirectMessageSharedLedgerProvider>
    </VaultContext.Provider>;
    const view = render(tree("token-a"));
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));

    mockAuthState.userId = "owner-b";
    view.rerender(tree("token-b"));
    await waitFor(() => expect(screen.getByTestId("location-owner-grant").textContent).toBe("new-owner-grant"));
    expect(getState).toHaveBeenCalledTimes(2);
    await act(async () => resolveOld(state("old-owner-grant")));
    expect(screen.getByTestId("location-owner-grant").textContent).toBe("new-owner-grant");
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it("drops stale consent responses and forwards force: true on consent mutations", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-recipient";

    type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
    const defer = <T,>(): Deferred<T> => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const staleIncoming = defer<Awaited<ReturnType<typeof ConsentCenterService.getCenter>>>();
    const staleHistory = defer<Awaited<ReturnType<typeof ConsentCenterService.getCenter>>>();
    const staleOwnerBundle = defer<Awaited<ReturnType<typeof PersonProfileService.getInformationRequest>>>();

    const getCenterSpy = vi
      .spyOn(ConsentCenterService, "getCenter")
      .mockImplementation(async (params) => {
        if (!params.force) {
          return params.view === "incoming" ? staleIncoming.promise : staleHistory.promise;
        }
        if (params.view === "incoming") {
          return { actor: "investor", summary: { pending: 0, active: 0, previous: 1 }, incoming_requests: [], active_grants: [] };
        }
        return {
          actor: "investor",
          summary: { pending: 0, active: 0, previous: 1 },
          history: [
            {
              id: "revoked-entry",
              kind: "history",
              status: "revoked",
              action: "revoke",
              bundle_id: SAMPLE_UUID,
              bundle_label: "Billing address",
              reason: "Verify billing address",
            },
          ],
        };
      });

    const getOwnerBundleSpy = vi
      .spyOn(PersonProfileService, "getInformationRequest")
      .mockImplementationOnce(() => staleOwnerBundle.promise)
      .mockResolvedValueOnce({
        bundleId: SECOND_UUID,
        requesterUserId: "user-recipient",
        ownerUserId: "user-peer",
        purpose: "Employment check",
        cancelled: true,
        items: [{ requestId: "r2", label: "Work email", status: "cancelled" }],
      } as Awaited<ReturnType<typeof PersonProfileService.getInformationRequest>>);

    render(
      <VaultContext.Provider value={createVaultContext()}>
        <DirectMessageSharedLedgerProvider>
          <DirectMessageSharedContent
            content={formatInfoRequestReference(SAMPLE_UUID)}
            senderIsViewer={false}
          />
          <DirectMessageSharedContent
            content={formatInfoRequestReference(SECOND_UUID)}
            senderIsViewer={true}
          />
        </DirectMessageSharedLedgerProvider>
      </VaultContext.Provider>,
    );

    await waitFor(() => {
      expect(getCenterSpy).toHaveBeenCalledTimes(2);
      expect(getOwnerBundleSpy).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      dispatchConsentStateChanged({ action: "revoke", bundleId: SAMPLE_UUID });
    });

    await waitFor(() => {
      expect(screen.getByText("Revoked")).toBeTruthy();
      expect(screen.getByText("Cancelled")).toBeTruthy();
    });
    expect(getCenterSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ force: true }));
    expect(getCenterSpy).toHaveBeenNthCalledWith(4, expect.objectContaining({ force: true }));

    // Late resolution of pre-mutation requests must not resurrect Pending state.
    await act(async () => {
      staleIncoming.resolve({
        actor: "investor",
        summary: { pending: 1, active: 0, previous: 0 },
        incoming_requests: [
          {
            id: "stale-entry",
            kind: "incoming_request",
            status: "pending",
            action: "request",
            bundle_id: SAMPLE_UUID,
            bundle_label: "Billing address",
            reason: "Verify billing address",
          },
        ],
        active_grants: [],
      });
      staleHistory.resolve({
        actor: "investor",
        summary: { pending: 1, active: 0, previous: 0 },
        history: [],
      });
      staleOwnerBundle.resolve({
        bundleId: SECOND_UUID,
        requesterUserId: "user-recipient",
        ownerUserId: "user-peer",
        purpose: "Employment check",
        cancelled: false,
        items: [{ requestId: "r2", label: "Work email", status: "pending" }],
      } as Awaited<ReturnType<typeof PersonProfileService.getInformationRequest>>);
    });

    expect(screen.getByText("Revoked")).toBeTruthy();
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.queryByText("Pending")).not.toBeInTheDocument();
  });

  it("fences stale location loads and does not flash Ended when applyOwnerGrant runs before state hydrates", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-owner";

    let resolveInitial!: (value: Awaited<ReturnType<typeof OneLocationService.getState>>) => void;
    const getStateSpy = vi
      .spyOn(OneLocationService, "getState")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInitial = resolve;
          }),
      )
      .mockResolvedValue({
        ownerGrants: [
          {
            id: SAMPLE_UUID,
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

    function GrantApplier() {
      const ledger = useDirectMessageSharedLedger();
      return (
        <button
          type="button"
          onClick={() =>
            ledger?.location.applyOwnerGrant({
              id: SECOND_UUID,
              ownerUserId: "user-owner",
              recipientUserId: "user-peer",
              recipientKeyId: "k1",
              status: "active",
              consentScope: "location.live",
              capabilityScopes: [],
              durationMode: "until_stopped",
              durationHours: null,
            })
          }
        >
          Apply grant
        </button>
      );
    }

    render(
      <VaultContext.Provider value={createVaultContext()}>
        <DirectMessageSharedLedgerProvider>
          <GrantApplier />
          <DirectMessageSharedContent
            content={formatLocationShareReference(SAMPLE_UUID)}
            senderIsViewer={true}
          />
        </DirectMessageSharedLedgerProvider>
      </VaultContext.Provider>,
    );

    await waitFor(() => expect(getStateSpy).toHaveBeenCalledTimes(1));

    // Applying a grant while locationState is still null must stay Checking, never flash Ended.
    fireEvent.click(screen.getByRole("button", { name: "Apply grant" }));
    expect(screen.getByText("Checking live location share…")).toBeTruthy();
    expect(screen.queryByText("Ended")).not.toBeInTheDocument();

    // Wait for forced reload triggered by null-base applyOwnerGrant and resolve stale initial load last.
    await waitFor(() => expect(screen.getByText("Ended")).toBeTruthy());
    await act(async () => {
      resolveInitial({
        ownerGrants: [
          {
            id: SAMPLE_UUID,
            ownerUserId: "user-owner",
            recipientUserId: "user-peer",
            recipientKeyId: "k1",
            status: "active",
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
    });

    expect(screen.getByText("Ended")).toBeTruthy();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
  });

  it("rehydrates newly arrived info-request cards after consentLoaded is already true without refetch loops", async () => {
    mockAuthState.user = { getIdToken: vi.fn(async () => "firebase-id-token") };
    mockAuthState.userId = "user-recipient";

    const getCenterSpy = vi
      .spyOn(ConsentCenterService, "getCenter")
      .mockImplementation(async (params) => {
        if (!params.force) {
          return params.view === "incoming"
            ? {
                actor: "investor",
                summary: { pending: 1, active: 0, previous: 0 },
                incoming_requests: [
                  {
                    id: "initial-1",
                    kind: "incoming_request",
                    status: "pending",
                    action: "request",
                    bundle_id: SAMPLE_UUID,
                    bundle_label: "Billing address",
                    reason: "Initial card reason",
                  },
                ],
                active_grants: [],
              }
            : { actor: "investor", summary: { pending: 1, active: 0, previous: 0 }, history: [] };
        }
        return params.view === "incoming"
          ? {
              actor: "investor",
              summary: { pending: 2, active: 0, previous: 0 },
              incoming_requests: [
                {
                  id: "initial-1",
                  kind: "incoming_request",
                  status: "pending",
                  action: "request",
                  bundle_id: SAMPLE_UUID,
                  bundle_label: "Billing address",
                  reason: "Initial card reason",
                },
                {
                  id: "arrived-2",
                  kind: "incoming_request",
                  status: "pending",
                  action: "request",
                  bundle_id: SECOND_UUID,
                  bundle_label: "Work email",
                  reason: "Late arriving request",
                },
              ],
              active_grants: [],
            }
          : { actor: "investor", summary: { pending: 2, active: 0, previous: 0 }, history: [] };
      });

    const view = render(
      <DirectMessageSharedLedgerProvider>
        <DirectMessageSharedContent
          content={formatInfoRequestReference(SAMPLE_UUID)}
          senderIsViewer={false}
        />
      </DirectMessageSharedLedgerProvider>,
    );

    await screen.findByText("Initial card reason");
    expect(getCenterSpy).toHaveBeenCalledTimes(2);

    view.rerender(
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

    await screen.findByText("Late arriving request");
    // Missing bundle fetch executes with force: true once; concurrent missing cards coalesce without looping.
    await act(async () => {});
    expect(getCenterSpy).toHaveBeenCalledTimes(4);
    expect(getCenterSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ force: true }));
    expect(getCenterSpy).toHaveBeenNthCalledWith(4, expect.objectContaining({ force: true }));
  });
});
