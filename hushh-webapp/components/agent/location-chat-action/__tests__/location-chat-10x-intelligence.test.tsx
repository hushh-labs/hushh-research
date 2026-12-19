import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocationChatActionPanel } from "@/components/agent/location-chat-action-panel";
import { LocationChatConversationText } from "@/components/agent/location-chat-action/location-chat-conversation-text";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import { LocationChatE2eActions } from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import {
  discardLocationChatDirectory,
  loadLocationChatDirectory,
  peekLocationChatDirectory,
} from "@/lib/agent/location-chat-cache";
import {
  parseQuickAudienceReply,
  parseShareAudienceModeReply,
  sanitizeHistoricalLocationText,
  type LocationConversationReply,
} from "@/lib/agent/main-chat-location-conversation";
import {
  prepareMainLocationPlan,
  resolveMainLocationChoices,
  restoreMainLocationPlans,
} from "@/lib/agent/main-chat-location";
import { getLocationAccountSettings, updateLocationAccountSettings } from "@/lib/location/account-settings";
import { OneLocationService } from "@/lib/one-location/service";
import { forgetOneLocationControlPreference } from "@/lib/one-location/location-control-state";

vi.mock("@/lib/agent/main-chat-location", () => ({
  inspectMainLocationPlan: vi.fn(),
  restoreMainLocationPlans: vi.fn(async () => []),
  resolveMainLocationChoices: vi.fn(async () => []),
  prepareMainLocationPlan: vi.fn(),
  executeMainLocationPlan: vi.fn(),
  expandMainLocationTarget: vi.fn(async (_t, _o, target) => [target]),
}));

vi.mock("@/lib/location/account-settings", () => ({
  getLocationAccountSettings: vi.fn(),
  updateLocationAccountSettings: vi.fn(),
  pauseLocationUpdates: vi.fn(),
  resumeLocationUpdates: vi.fn(),
  locationSettingsErrorCode: () => "",
  LocationAccountSettingsResource: {
    write: vi.fn(),
    peek: vi.fn(() => ({ status: "idle", settings: null, error: null })),
  },
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: vi.fn(),
    listCircles: vi.fn(),
    listRecipientsPage: vi.fn(),
    getNearbyPresence: vi.fn(),
    checkoutNearby: vi.fn(),
    nearbyPlaces: vi.fn(),
    getPermissionState: vi.fn(async () => ({ state: "granted", precise: true })),
    captureCurrentPosition: vi.fn(),
    revokeAllOwnerGrants: vi.fn(),
    reverseGeocode: vi.fn(async () => ({ name: null, formattedAddress: null })),
  },
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: {
    invalidate: vi.fn(),
    load: vi.fn(async (_owner, loader) => loader()),
  },
}));

vi.mock("@/lib/one-location/one-location-state-events", () => ({
  subscribeToOneLocationStateChanges: vi.fn(() => () => {}),
}));

vi.mock("@/lib/one-location/nearby-check-in-availability", () => ({
  isOneLocationNearbyCheckInAvailable: () => true,
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onOneLocationStateMutated: vi.fn() },
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

describe("Location Chat 10x Intelligence, Checkout & Dual-Mode Regression Suite", () => {
  const ownerId = "owner-10x";

  beforeEach(() => {
    vi.clearAllMocks();
    discardLocationChatDirectory(ownerId);
    forgetOneLocationControlPreference(ownerId);
    vi.mocked(getLocationAccountSettings).mockResolvedValue({
      user_id: ownerId,
      sharing_state: "on",
      precision: "precise",
      sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
      is_paused: false,
    } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    vi.mocked(OneLocationService.listCircles).mockResolvedValue([
      { id: "c-nm", name: "NM", kind: "family", role: "owner", memberCount: 1, memberLimit: null },
      { id: "c-t1", name: "Trusted", kind: "other", role: "owner", memberCount: 2, memberLimit: null },
      { id: "c-t2", name: "Trusted", kind: "other", role: "member", memberCount: 3, memberLimit: null },
      { id: "c-h1", name: "hussh", kind: "friends", role: "owner", memberCount: 2, memberLimit: null },
      { id: "c-h2", name: "hushh", kind: "family", role: "owner", memberCount: 3, memberLimit: null },
    ]);
    vi.mocked(OneLocationService.listRecipientsPage).mockResolvedValue({
      items: [
        { userId: "u-neelesh", displayName: "Neelesh Meena", canReceiveLocation: true } as never,
        { userId: "u-ankit", displayName: "Ankit Kumar Singh", canReceiveLocation: true } as never,
      ],
      page: 1,
      hasMore: false,
    });
    vi.mocked(OneLocationService.getState).mockResolvedValue({
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
      publicInvites: [],
      recipients: [],
    } as never);
  });

  it("parses natural dual-mode audience & quick recipient replies and strips phantom reload CTAs", () => {
    expect(parseShareAudienceModeReply("from my connections")).toBe("connections");
    expect(parseShareAudienceModeReply("with my circle")).toBe("circles");
    expect(parseShareAudienceModeReply("temporary public link")).toBe("public");
    expect(parseQuickAudienceReply("Neelesh for 15 minutes")).toEqual({
      query: "Neelesh",
      explicitCircle: false,
      durationHours: 0.25,
      durationMode: "timed",
    });
    expect(parseQuickAudienceReply("NM circle for 1 hour")).toEqual({
      query: "NM",
      explicitCircle: true,
      durationHours: 1,
      durationMode: "timed",
    });
    expect(
      sanitizeHistoricalLocationText(
        "Share your live location with Neelesh Meena for 15 min? Tap Share live location to confirm, or Cancel.",
      ),
    ).toBe("Share your live location with Neelesh Meena for 15 min?");
  });

  it("supports BOTH clicking and typing 'from my connections' / 'with my circle' with duplicate circle disambiguation and portals into sendHost", async () => {
    const transcript = vi.fn();
    let replyHandler: LocationConversationReply | null = null;
    const sendHost = document.createElement("div");
    document.body.appendChild(sendHost);
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce({
      planId: "plan-15m",
      action: "share_live",
      status: "pending",
      personUserId: "u-neelesh",
      personDisplayLabel: "Neelesh Meena",
      durationHours: 0.25,
      durationMode: "timed",
    });

    const { unmount } = render(
      <LocationChatActionPanel
        proposal={{ id: "share-dual-1", action: "share_live", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        sendHost={sendHost}
        onUnlock={() => {}}
        onConversationText={transcript}
        onConversationReply={(_id, fn) => {
          replyHandler = fn;
        }}
      />,
    );

    // Clicking path options render inside sendHost immediately alongside text, and fresh proposal skips restoreMainLocationPlans.
    const connectionsBtn = await screen.findByRole("button", { name: /From my connections/i });
    expect(connectionsBtn).toBeVisible();
    expect(sendHost.contains(connectionsBtn)).toBe(true);
    expect(screen.getByRole("button", { name: /With my circle/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /Public link/i })).toBeVisible();
    expect(restoreMainLocationPlans).not.toHaveBeenCalled();

    // Typing "with my circle" switches locally in 0ms and disambiguates duplicate Trusted + hussh/hushh circles inside sendHost.
    act(() => {
      expect(replyHandler?.("with my circle")).toBe(true);
    });
    const circleDetail = await screen.findByText("Owner · 2 members");
    expect(circleDetail).toBeVisible();
    expect(sendHost.contains(circleDetail)).toBe(true);
    expect(screen.getByText("Member · 3 members")).toBeVisible();
    expect(screen.getByText("Friends · Owner · 2 members")).toBeVisible();
    expect(screen.getByText("Family · Owner · 3 members")).toBeVisible();

    // Typing "from my connections" switches locally to clickable connections list inside sendHost.
    act(() => {
      expect(replyHandler?.("from my connections")).toBe(true);
    });
    const neeleshBtn = await screen.findByRole("button", { name: /Neelesh Meena/i });
    expect(sendHost.contains(neeleshBtn)).toBe(true);
    fireEvent.click(neeleshBtn);

    // Duration step renders clickable duration pills inside sendHost AND prepares share on click.
    const pill15m = await screen.findByRole("button", { name: "15 min" });
    expect(sendHost.contains(pill15m)).toBe(true);
    fireEvent.click(pill15m);
    await waitFor(() =>
      expect(prepareMainLocationPlan).toHaveBeenCalledWith(
        "tok-1",
        expect.objectContaining({ action: "share_live", durationHours: 0.25, durationMode: "timed" }),
        expect.objectContaining({ personUserId: "u-neelesh" }),
      ),
    );
    unmount();
    sendHost.remove();
  });

  it("checkout_nearby checks live presence: confirms checkout when checked in, informs cleanly when not, and shows Try again on error", async () => {
    const transcript = vi.fn();
    let replyHandler: LocationConversationReply | null = null;
    const sendHost = document.createElement("div");
    document.body.appendChild(sendHost);
    vi.mocked(OneLocationService.getNearbyPresence).mockResolvedValueOnce({
      presence: {
        id: "np-1",
        status: "active",
        placeLabel: "Sukhdham enclave Rd",
        checkedInAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 50 * 60_000).toISOString(),
      } as never,
      attendees: [],
    });
    vi.mocked(OneLocationService.checkoutNearby).mockResolvedValueOnce({} as never);

    const { unmount } = render(
      <LocationChatActionPanel
        proposal={{ id: "checkout-active", action: "checkout_nearby", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        sendHost={sendHost}
        onUnlock={() => {}}
        onConversationText={transcript}
        onConversationReply={(_id, fn) => {
          replyHandler = fn;
        }}
      />,
    );

    const checkoutBtn = await screen.findByRole("button", { name: "Check out now" });
    expect(checkoutBtn).toBeVisible();
    expect(sendHost.contains(checkoutBtn)).toBe(true);
    expect(transcript).toHaveBeenCalledWith(
      "checkout-active",
      expect.stringMatching(/checked in at Sukhdham enclave Rd/i),
    );
    expect(replyHandler).toBeTypeOf("function");

    // Typed "yes" confirms checkout cleanly without rendering a duplicate card.
    await act(async () => {
      expect(replyHandler?.("yes")).toBe(true);
    });
    await waitFor(() =>
      expect(OneLocationService.checkoutNearby).toHaveBeenCalledWith({ vaultOwnerToken: "tok-1" }),
    );
    await waitFor(() =>
      expect(transcript).toHaveBeenCalledWith(
        "checkout-active",
        expect.stringMatching(/Checked out of Sukhdham enclave Rd/i),
      ),
    );
    unmount();

    // Case 2: NOT checked in anywhere -> honest status + optional Check in nearby button inside sendHost.
    vi.mocked(OneLocationService.getNearbyPresence).mockResolvedValueOnce({
      presence: null,
      attendees: [],
    });
    const noneRender = render(
      <LocationChatActionPanel
        proposal={{ id: "checkout-none", action: "checkout_nearby", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        sendHost={sendHost}
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );
    const checkInNowBtn = await screen.findByRole("button", { name: "Check in nearby" });
    expect(checkInNowBtn).toBeVisible();
    expect(sendHost.contains(checkInNowBtn)).toBe(true);
    expect(transcript).toHaveBeenCalledWith(
      "checkout-none",
      "You’re not checked in anywhere right now.",
    );
    noneRender.unmount();

    // Case 3: Network error -> offers Try again and NEVER lies "Not checked in".
    vi.mocked(OneLocationService.getNearbyPresence).mockRejectedValueOnce(
      new Error("Service temporarily unavailable"),
    );
    const errRender = render(
      <LocationChatActionPanel
        proposal={{ id: "checkout-err", action: "checkout_nearby", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        sendHost={sendHost}
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );
    expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Check in nearby" })).toBeNull();
    errRender.unmount();
    sendHost.remove();
  });

  it("stopAll pre-checks live shares, never flashes the red destructive card while loading, and avoids duplicate cards in conversational mode", async () => {
    let resolveState!: (value: unknown) => void;
    vi.mocked(OneLocationService.getState).mockImplementationOnce(
      () => new Promise((resolve) => { resolveState = resolve; }) as never,
    );
    const transcript = vi.fn();
    const { container, unmount } = render(
      <LocationChatE2eActions
        proposal={{ id: "stop-none-conv", action: "stop", stopAll: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onConversationText={transcript}
      />,
    );

    // While getState() is in flight, NEVER flash the red destructive "Stop all shares" review card!
    expect(screen.queryByRole("button", { name: "Stop all shares" })).toBeNull();
    expect(screen.queryByTestId("location-chat-action-card")).toBeNull();

    await act(async () => {
      resolveState({
        ownerGrants: [],
        receivedGrants: [],
        requests: [],
        publicInvites: [],
        recipients: [],
      });
    });

    // In conversational mode, publishes text cleanly once via onConversationText with ZERO duplicate card below.
    await waitFor(() =>
      expect(transcript).toHaveBeenCalledWith(
        "You’re not actively sharing your location or any public links right now.",
      ),
    );
    expect(screen.queryByRole("button", { name: "Stop all shares" })).toBeNull();
    expect(screen.queryByTestId("location-chat-action-card")).toBeNull();
    expect(container).toBeEmptyDOMElement();
    unmount();

    // Non-conversational standalone mode still renders the result card (and no destructive button).
    vi.mocked(OneLocationService.getState).mockResolvedValueOnce({
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
      publicInvites: [],
      recipients: [],
    } as never);
    render(
      <LocationChatE2eActions
        proposal={{ id: "stop-none-card", action: "stop", stopAll: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
      />,
    );
    expect(
      await screen.findByText(/You’re not actively sharing your location or any public links right now/i),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop all shares" })).toBeNull();
  });

  it("preserves user-selected Connections picker and Public link stage across prop/token/proposal-clone re-renders (kills post-Ready click race)", async () => {
    const transcript = vi.fn();
    const proposalBase = { id: "share-stable-1", action: "share_live" as const, conversation: true };
    const { rerender } = render(
      <LocationChatActionPanel
        proposal={proposalBase}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );

    const connectionsBtn = await screen.findByRole("button", { name: /From my connections/i });
    fireEvent.click(connectionsBtn);
    expect(await screen.findByRole("button", { name: /Neelesh Meena/i })).toBeVisible();

    // Simulate stream settlement re-rendering with a cloned proposal object & refreshed token/callbacks.
    rerender(
      <LocationChatActionPanel
        proposal={{ ...proposalBase }}
        ownerId={ownerId}
        token="tok-2"
        allowReview
        isFreshProposal
        claimDirectShare={() => null}
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );

    // Connections picker MUST remain open — never reset back to mode pills!
    expect(screen.getByRole("button", { name: /Neelesh Meena/i })).toBeVisible();
    expect(screen.queryByRole("button", { name: /From my connections/i })).toBeNull();
  });

  it("keeps a closed view_self ('Where am I?') card dismissed across unmount/remount tab switches", async () => {
    const proposal = { id: "view-self-dismiss-1", action: "view_self" as const };
    const first = render(
      <LocationChatActionPanel
        proposal={proposal}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onUnlock={() => {}}
      />,
    );

    const closeBtn = await screen.findByRole("button", { name: "Close" });
    fireEvent.click(closeBtn);
    expect(await screen.findByText("Cancelled")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Show current location/i })).toBeNull();

    // Simulate navigating to /one/location and returning to One tab (unmount + remount).
    first.unmount();
    render(
      <LocationChatActionPanel
        proposal={proposal}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onUnlock={() => {}}
      />,
    );

    expect(await screen.findByText("Cancelled")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Show current location/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("omits data-agent-settled-row on live LocationChatConversationText to prevent post-Ready 88px content-visibility bounce", () => {
    const live = render(
      <LocationChatConversationText
        message={{ id: "live-1", status: "done", sentAtMs: Date.now(), restoredFromHistory: false }}
        text="Which person or circle would you like to share your location with?"
      />,
    );
    const liveRow = live.container.querySelector('[data-message-id="live-1"]');
    expect(liveRow).not.toBeNull();
    expect(liveRow?.getAttribute("data-agent-settled-row")).toBeNull();
    live.unmount();

    const restored = render(
      <LocationChatConversationText
        message={{ id: "hist-1", status: "done", sentAtMs: Date.now(), restoredFromHistory: true }}
        text="Cancelled."
      />,
    );
    const histRow = restored.container.querySelector('[data-message-id="hist-1"]');
    expect(histRow?.getAttribute("data-agent-settled-row")).toBe("true");
  });

  it("offers Pick from connections and Create temporary public link fallbacks when recipient is unknown", async () => {
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      { label: "rahul", targets: [] },
    ]);
    render(
      <LocationChatActionPanel
        proposal={{ id: "unknown-rahul", action: "share_live", people: ["rahul"], durationHours: 0.5, conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );

    expect(await screen.findByRole("button", { name: /Pick from my connections/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /Create temporary public link/i })).toBeVisible();
  });

  it("surfaces inline Turn on Location banner when account sharing is off and recovers in 1 tap", async () => {
    vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({
      user_id: ownerId,
      sharing_state: "off",
      precision: "precise",
      sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
      is_paused: false,
    } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    vi.mocked(updateLocationAccountSettings).mockResolvedValueOnce({
      settings: {
        user_id: ownerId,
        sharing_state: "on",
        precision: "precise",
        sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
        is_paused: false,
      },
    } as Awaited<ReturnType<typeof updateLocationAccountSettings>>);

    render(
      <LocationChatActionPanel
        proposal={{ id: "off-share", action: "share_live", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onFirstUse={vi.fn(async () => true)}
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );

    const turnOnBtn = await screen.findByRole("button", { name: "Turn on Location" });
    expect(screen.getByTestId("location-chat-posture-banner")).toHaveTextContent(
      /Location sharing is currently off/i,
    );
    fireEvent.click(turnOnBtn);
    await waitFor(() =>
      expect(updateLocationAccountSettings).toHaveBeenCalledWith("tok-1", { sharingState: "on" }),
    );
    await waitFor(() => expect(screen.queryByTestId("location-chat-posture-banner")).toBeNull());
  });

  it("nearby_check_in recovers smoothly from Location OFF and enters check-in stage without audience error", async () => {
    vi.mocked(getLocationAccountSettings).mockResolvedValueOnce({
      user_id: ownerId,
      sharing_state: "off",
      precision: "precise",
      sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
      is_paused: false,
    } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    vi.mocked(updateLocationAccountSettings).mockResolvedValueOnce({
      settings: {
        user_id: ownerId,
        sharing_state: "on",
        precision: "precise",
        sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
        is_paused: false,
      },
    } as Awaited<ReturnType<typeof updateLocationAccountSettings>>);
    vi.mocked(OneLocationService.getNearbyPresence).mockResolvedValueOnce({
      presence: {
        id: "np-live",
        status: "active",
        placeLabel: "Sukhdham enclave Rd",
        checkedInAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
      } as never,
      attendees: [],
    });

    render(
      <LocationChatActionPanel
        proposal={{ id: "nearby-off", action: "nearby_check_in", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );

    const turnOnBtn = await screen.findByRole("button", { name: "Turn on location" });
    fireEvent.click(turnOnBtn);

    await waitFor(() =>
      expect(updateLocationAccountSettings).toHaveBeenCalledWith("tok-1", { sharingState: "on" }),
    );
    expect(await screen.findByText(/Checked in at Sukhdham enclave Rd\./i)).toBeVisible();
  });

  it("discardLocationChatDirectory prevents stale in-flight directory loads from republishing after vault lock", async () => {
    let resolveCircles!: (value: never[]) => void;
    vi.mocked(OneLocationService.listCircles).mockImplementationOnce(
      () => new Promise((resolve) => { resolveCircles = resolve; }) as never,
    );
    vi.mocked(OneLocationService.listRecipientsPage).mockResolvedValueOnce({
      items: [],
      hasMore: false,
    } as never);

    const pending = loadLocationChatDirectory("owner-lock-test", "tok-lock");
    discardLocationChatDirectory("owner-lock-test");
    resolveCircles([]);
    await pending;

    expect(peekLocationChatDirectory("owner-lock-test")).toBeNull();
  });

  it("excludes Trusted and foreign SMS circles while keeping ordinary Member circles and own SMS circle shareable", () => {
    expect(isShareableLocationCircle({ isSystem: false, role: "owner", systemKind: "trusted" })).toBe(false);
    expect(isShareableLocationCircle({ isSystem: false, role: "member", systemKind: "trusted" })).toBe(false);
    expect(isShareableLocationCircle({ isSystem: true, role: "member", systemKind: "sms" })).toBe(false);
    expect(isShareableLocationCircle({ isSystem: true, role: "owner", systemKind: "sms" })).toBe(true);
    expect(isShareableLocationCircle({ isSystem: false, role: "member", systemKind: null })).toBe(true);
    expect(isShareableLocationCircle({ isSystem: false, role: "owner", systemKind: null })).toBe(true);
  });

  it("keeps Nearby check-in Close button immediately enabled while venues are loading asynchronously", async () => {
    let resolveNearby: ((value: never[]) => void) | undefined;
    vi.mocked(OneLocationService.getNearbyPresence).mockResolvedValueOnce({
      presence: null,
      attendees: [],
    });
    vi.mocked(OneLocationService.nearbyPlaces).mockImplementationOnce(
      () => new Promise((resolve) => { resolveNearby = resolve; }) as never,
    );

    const onConversationText = vi.fn();
    render(
      <LocationChatActionPanel
        proposal={{ id: "nearby-close-fast", action: "nearby_check_in", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={onConversationText}
      />,
    );

    const closeBtn = await screen.findByRole("button", { name: "Close" });
    expect(closeBtn).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    fireEvent.click(closeBtn);
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith("nearby-close-fast", "Cancelled."));
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    resolveNearby?.([]);
  });
});
