import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Capacitor } from "@capacitor/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocationChatActionPanel } from "@/components/agent/location-chat-action-panel";
import { LocationChatConversationText } from "@/components/agent/location-chat-action/location-chat-conversation-text";
import { LocationChatPublicShare } from "@/components/agent/location-chat-action/location-chat-public-share";
import { LocationChatSafety } from "@/components/agent/location-chat-action/location-chat-safety";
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
  preserveLiveLocationMessages,
  sanitizeHistoricalLocationText,
  type LocationConversationReply,
} from "@/lib/agent/main-chat-location-conversation";
import { parseMainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import {
  executeMainLocationPlan,
  prepareMainLocationPlan,
  resolveMainLocationChoices,
  restoreMainLocationPlans,
} from "@/lib/agent/main-chat-location";
import { getLocationAccountSettings, updateLocationAccountSettings } from "@/lib/location/account-settings";
import { loadChatSosActiveReview, loadChatSosReview } from "@/lib/one-location/chat-sos";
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

vi.mock("@/lib/one-location/chat-sos", () => ({
  loadChatSosReview: vi.fn(),
  loadChatSosActiveReview: vi.fn(),
  sendChatSos: vi.fn(),
  stopChatSos: vi.fn(),
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: vi.fn(),
    listCircles: vi.fn(),
    listRecipients: vi.fn(),
    listRecipientsPage: vi.fn(),
    addSmsContact: vi.fn(),
    removeSmsContact: vi.fn(),
    getNearbyPresence: vi.fn(),
    checkoutNearby: vi.fn(),
    nearbyPlaces: vi.fn(),
    getPermissionState: vi.fn(async () => ({ state: "granted", precise: true })),
    captureCurrentPosition: vi.fn(),
    invalidateCapturedPosition: vi.fn(),
    openAppSettings: vi.fn(async () => ({ opened: true })),
    openLocationSettings: vi.fn(async () => ({ opened: true })),
    revokeAllOwnerGrants: vi.fn(),
    createPublicInvite: vi.fn(),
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
    // P0 #9: parseShareAudienceModeReply cannot authorize public link creation.
    expect(parseShareAudienceModeReply("temporary public link")).toBeNull();
    expect(parseShareAudienceModeReply("public")).toBeNull();
    expect(parseShareAudienceModeReply("3")).toBeNull();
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
    // P0 #9: Public link is NEVER offered on private share choosers unless explicitly requested.
    expect(screen.queryByRole("button", { name: /Public link/i })).toBeNull();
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
        "You’re not actively sharing your location, any Save My Soul alerts, check-ins, or public links right now.",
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
      await screen.findByText(/You’re not actively sharing your location, any Save My Soul alerts, check-ins, or public links right now/i),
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

  it("P0 #9: offers private Pick from connections fallback when recipient is unknown with ZERO public link affordance", async () => {
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      { label: "rahul", targets: [] },
    ]);
    const transcript = vi.fn();
    render(
      <LocationChatActionPanel
        proposal={{ id: "unknown-rahul", action: "share_live", people: ["rahul"], durationHours: 0.5, conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );

    expect(await screen.findByRole("button", { name: /Pick from my connections/i })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Create temporary public link/i })).toBeNull();
    expect(screen.queryByText(/temporary public link/i)).toBeNull();
    expect(transcript.mock.calls.flat().join(" ")).not.toMatch(/temporary public link/i);
  });

  it("P0 #9: 'Share with family' stays private even when Family is empty or unmatched, while explicit public link request requires confirmation", async () => {
    // 1. Empty Family circle -> private Add members + Pick from connections ONLY, zero public link.
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      {
        label: "Family",
        targets: [],
        requiresSelection: true,
        exactMatch: false,
        emptyCircle: { id: "c-fam-empty", name: "Family" },
        unavailableReason:
          "Family doesn’t have any other members yet. Add members to Family in Circles, or pick from your connections below.",
      },
    ]);
    const familyTranscript = vi.fn();
    const emptyFamily = render(
      <LocationChatActionPanel
        proposal={{ id: "share-family-empty", action: "share_live", circles: ["Family"], conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={familyTranscript}
      />,
    );
    expect(await screen.findByRole("link", { name: /Add members to Family/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /Pick from my connections/i })).toBeVisible();
    expect(screen.queryByRole("button", { name: /public link/i })).toBeNull();
    expect(OneLocationService.createPublicInvite).not.toHaveBeenCalled();
    emptyFamily.unmount();

    // 2. Unmatched task_bound share does NOT auto-convert to share_public.
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      { label: "Driver", targets: [] },
    ]);
    const taskBound = render(
      <LocationChatActionPanel
        proposal={{
          id: "share-task-unmatched",
          action: "share_live",
          shareMode: "task_bound",
          people: ["Driver"],
          durationHours: 1,
          conversation: true,
        }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: /Pick from my connections/i })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Create public link/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Create temporary public link/i })).toBeNull();
    taskBound.unmount();

    // 3. LocationChatPublicShare refuses publication if explicitPublicScope is false.
    const blockedPublic = render(
      <LocationChatPublicShare
        token="tok-1"
        ownerId={ownerId}
        proposalId="blocked-public-1"
        explicitPublicScope={false}
        initialHours={1}
        loadState={vi.fn(async () => ({ publicInvites: [] }) as never)}
        capture={vi.fn()}
        renderPoint={() => null}
        messageForError={String}
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Create public link/i })).toBeNull();
    expect(OneLocationService.createPublicInvite).not.toHaveBeenCalled();
    blockedPublic.unmount();

    // 3b. A share_public proposal whose server affordances deny public links renders no public link action.
    const deniedAffordancePublic = render(
      <LocationChatActionPanel
        proposal={{
          id: "denied-public-1",
          action: "share_public",
          durationHours: 1,
          conversation: true,
          affordances: { allow_public_link: false },
        }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Create public link/i })).toBeNull();
    expect(OneLocationService.createPublicInvite).not.toHaveBeenCalled();
    deniedAffordancePublic.unmount();

    // 4. Separate explicit "Create a public share link" proposal requires explicit tap confirmation.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValueOnce({
      latitude: 18.52,
      longitude: 73.85,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    } as never);
    vi.mocked(OneLocationService.createPublicInvite).mockResolvedValueOnce({
      invite: {
        id: "pub-explicit-1",
        ownerUserId: ownerId,
        status: "active",
        durationHours: 1,
        expiresAt: future,
      },
      publicUrl: "https://one.hussh.si/one/location/view/explicit-token",
    } as never);
    render(
      <LocationChatActionPanel
        proposal={{
          id: "explicit-public-1",
          action: "share_public",
          durationHours: 1,
          conversation: true,
          explicitPublicLinkRequested: true,
          affordances: { allow_public_link: true, requires_explicit_tap: true },
        }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={vi.fn()}
      />,
    );
    const createBtn = await screen.findByRole("button", { name: "Create public link" });
    expect(OneLocationService.createPublicInvite).not.toHaveBeenCalled();
    fireEvent.click(createBtn);
    await waitFor(() => expect(OneLocationService.createPublicInvite).toHaveBeenCalledOnce());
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

  it("allows owner Trusted and own SMS circles while excluding foreign Trusted and foreign SMS circles", () => {
    expect(isShareableLocationCircle({ isSystem: false, role: "owner", systemKind: "trusted" })).toBe(true);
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

  it("D11 / Item 14: states OS permission block immediately with one-tap Open Settings and auto-resumes pending share (person + duration) on grant", async () => {
    const isNativeSpy = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    const platformSpy = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
    try {
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
      const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const target = { label: "Neelesh Meena", personUserId: "u-neelesh" };
      const plan = {
        planId: "plan-d11-30m",
        action: "share_live" as const,
        status: "pending" as const,
        personUserId: "u-neelesh",
        personDisplayLabel: "Neelesh Meena",
        durationHours: 0.5,
        durationMode: "timed" as const,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        recipientKey: { keyId: "neelesh-key", publicKeyJwk },
      };
      vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
        { label: "Neelesh Meena", targets: [target], exactMatch: true, requiresSelection: false },
      ]);
      vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
      vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
      vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
        state: "denied",
        precise: false,
        locationServicesEnabled: true,
      } as never);
      vi.mocked(OneLocationService.captureCurrentPosition).mockResolvedValue({
        latitude: 18.52,
        longitude: 73.85,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "ios",
      } as never);

      const transcript = vi.fn();
      render(
        <LocationChatActionPanel
          proposal={{
            id: "share-d11",
            action: "share_live",
            conversation: true,
            people: ["Neelesh Meena"],
            durationHours: 0.5,
          }}
          ownerId={ownerId}
          token="tok-1"
          allowReview
          isFreshProposal
          onUnlock={() => {}}
          onConversationText={transcript}
        />,
      );

      // OS block and one-tap Open Settings appear immediately without a blind retry loop.
      const openSettingsBtn = await screen.findByRole("button", { name: "Open Settings" });
      expect(openSettingsBtn).toBeVisible();
      await waitFor(() =>
        expect(transcript.mock.lastCall?.[1]).toMatch(/iPhone Settings is blocking location for Hussh.*Open Settings/i),
      );
      expect(transcript.mock.lastCall?.[1]).not.toMatch(/Tap Try again/i);

      fireEvent.click(openSettingsBtn);
      expect(OneLocationService.openAppSettings).toHaveBeenCalledTimes(1);

      // Simulate returning to app after granting Location permission in iOS Settings.
      vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
        state: "granted",
        precise: true,
        locationServicesEnabled: true,
      } as never);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });

      await waitFor(() =>
        expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith(
          "tok-1",
          "plan-d11-30m",
          expect.objectContaining({ recipientKeyId: "neelesh-key", ciphertext: expect.any(String) }),
        ),
      );
      await waitFor(() =>
        expect(transcript).toHaveBeenLastCalledWith(
          "share-d11",
          "Shared your live location with Neelesh Meena for 30 min.",
        ),
      );
    } finally {
      isNativeSpy.mockRestore();
      platformSpy.mockRestore();
    }
  });

  it("D11 / Item 14: surfaces permission recovery when commit rejects with denial and auto-resumes on grant", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const target = { label: "Ankit Kumar Singh", personUserId: "u-ankit" };
    const plan = {
      planId: "plan-d11-commit",
      action: "share_live" as const,
      status: "pending" as const,
      personUserId: "u-ankit",
      personDisplayLabel: "Ankit Kumar Singh",
      durationHours: 1,
      durationMode: "timed" as const,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      recipientKey: { keyId: "ankit-key", publicKeyJwk },
    };
    vi.mocked(resolveMainLocationChoices).mockResolvedValueOnce([
      { label: "Ankit Kumar Singh", targets: [target], exactMatch: true, requiresSelection: false },
    ]);
    vi.mocked(prepareMainLocationPlan).mockResolvedValueOnce(plan);
    vi.mocked(executeMainLocationPlan).mockResolvedValueOnce({ ...plan, status: "executed" });
    vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
      state: "prompt",
      precise: null,
      locationServicesEnabled: true,
    } as never);
    vi.mocked(OneLocationService.captureCurrentPosition)
      .mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "LocationPermissionDeniedError" }))
      .mockResolvedValueOnce({
        latitude: 18.52,
        longitude: 73.85,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      } as never);

    const transcript = vi.fn();
    render(
      <LocationChatActionPanel
        proposal={{
          id: "share-d11-commit",
          action: "share_live",
          conversation: true,
          people: ["Ankit Kumar Singh"],
          durationHours: 1,
        }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={transcript}
      />,
    );

    const sendBtn = await screen.findByRole("button", { name: "Share live location" });
    fireEvent.click(sendBtn);

    await waitFor(() =>
      expect(transcript.mock.lastCall?.[1]).toMatch(/Location permission was denied.*resume automatically/i),
    );
    expect(executeMainLocationPlan).not.toHaveBeenCalled();

    // Permission granted after user updates browser site settings and refocuses tab.
    vi.mocked(OneLocationService.getPermissionState).mockResolvedValue({
      state: "granted",
      precise: true,
      locationServicesEnabled: true,
    } as never);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() =>
      expect(executeMainLocationPlan).toHaveBeenCalledExactlyOnceWith(
        "tok-1",
        "plan-d11-commit",
        expect.objectContaining({ recipientKeyId: "ankit-key" }),
      ),
    );
  });

  it("minimize/restore seam: strips stale boilerplate instead of repeating 'This Location request was proposed in an earlier turn.' and preserves active live Location rows", () => {
    expect(sanitizeHistoricalLocationText("")).toBe("");
    expect(sanitizeHistoricalLocationText("Checking Location…")).toBe("");
    expect(sanitizeHistoricalLocationText("Tap Send Save My Soul alert to confirm, or Cancel.")).toBe("");

    const current = [
      {
        id: "old-1",
        restoredFromHistory: true,
        locationChatProposal: { id: "prop-old" },
        locationChatText: "Shared your live location with Maya for 15 min.",
      },
      {
        id: "live-1",
        restoredFromHistory: false,
        locationComposerProposal: true,
        locationChatProposal: { id: "prop-live" },
        locationChatText: "Location permission was denied — iPhone Settings is blocking location for Hussh.",
      },
      {
        id: "reply-1",
        locationReplyFor: "prop-live",
        text: "30 minutes",
      },
    ];
    const incomingFromHistory = [
      { id: "old-1", restoredFromHistory: true, locationChatProposal: { id: "prop-old" } },
      { id: "live-1", restoredFromHistory: true, locationChatProposal: { id: "prop-live" } },
    ];

    const preserved = preserveLiveLocationMessages(incomingFromHistory, current, "prop-live");
    expect(preserved).toHaveLength(3);
    expect(preserved[0]).toMatchObject({
      id: "old-1",
      restoredFromHistory: true,
      locationChatText: "Shared your live location with Maya for 15 min.",
    });
    expect(preserved[1]).toMatchObject({
      id: "live-1",
      restoredFromHistory: false,
      locationComposerProposal: true,
      locationChatText: "Location permission was denied — iPhone Settings is blocking location for Hussh.",
    });
    expect(preserved[2]).toMatchObject({ id: "reply-1", locationReplyFor: "prop-live" });
  });

  it("Save My Soul (SMS) aligns chat review/stop copy 1-to-1 with Send/Stop Save My Soul alert buttons and omits 'reply yes'", async () => {
    const review = {
      ownerId,
      generation: 0,
      contactUserIds: ["u-neelesh"],
      activeGrants: [],
      incident: null,
      recipients: [
        {
          userId: "u-neelesh",
          displayName: "Neelesh Meena",
          canReceiveLocation: true,
          keyId: "k-nm",
          publicKeyJwk: { kty: "EC" },
        },
      ],
    } as Awaited<ReturnType<typeof loadChatSosReview>>;
    vi.mocked(loadChatSosReview).mockResolvedValueOnce(review);

    const reviewTranscript = vi.fn();
    const { unmount } = render(
      <LocationChatSafety
        action="sos_review"
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onConversationText={(text) => reviewTranscript("sms-copy-review", text)}
      />,
    );

    const sendBtn = await screen.findByRole("button", { name: "Send Save My Soul alert" });
    expect(sendBtn).toBeVisible();
    await waitFor(() =>
      expect(reviewTranscript.mock.lastCall?.[1]).toContain(
        "Tap Send Save My Soul alert to confirm, or Cancel.",
      ),
    );
    expect(reviewTranscript.mock.lastCall?.[1]).not.toMatch(/reply yes/i);
    expect(reviewTranscript.mock.lastCall?.[1]).not.toMatch(/\bSOS\b/);
    unmount();

    vi.mocked(loadChatSosActiveReview).mockResolvedValueOnce({
      ...review,
      activeGrants: [{ id: "g-sms-1" }],
      incident: { grantIds: ["g-sms-1"], startedAt: new Date().toISOString(), ownerUserId: ownerId },
    } as never);
    const stopTranscript = vi.fn();
    render(
      <LocationChatSafety
        action="sos_stop"
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onConversationText={(text) => stopTranscript("sms-copy-stop", text)}
      />,
    );

    expect(await screen.findByRole("button", { name: "Stop Save My Soul alert" })).toBeVisible();
    await waitFor(() =>
      expect(stopTranscript.mock.lastCall?.[1]).toContain(
        "Tap Stop Save My Soul alert to confirm, or Cancel.",
      ),
    );
    expect(stopTranscript.mock.lastCall?.[1]).not.toMatch(/reply yes/i);
  });

  it("cached picker keeps explicit Circle requests strictly within Circles (prefers Family kind, never falls back to a same-name person) and parseMainLocationProposal preserves explicitPublicLinkRequested", async () => {
    // 1. parseMainLocationProposal preserves explicitPublicLinkRequested (camelCase & snake_case) + affordances across live/restored paths.
    const liveParsed = parseMainLocationProposal({
      type: "location.chat_action",
      status: "proposal_ready",
      id: "11111111-1111-4111-8111-111111111111",
      action: "share_public",
      durationHours: 1,
      explicitPublicLinkRequested: true,
      affordances: { allow_public_link: true, requires_explicit_tap: true },
    });
    expect(liveParsed?.explicitPublicLinkRequested).toBe(true);
    expect(liveParsed?.affordances?.allow_public_link).toBe(true);

    const snakeParsed = parseMainLocationProposal({
      type: "location.chat_action",
      status: "proposal_ready",
      id: "22222222-2222-4222-8222-222222222222",
      action: "share_public",
      durationHours: 1,
      explicit_public_link_requested: true,
    });
    expect(snakeParsed?.explicitPublicLinkRequested).toBe(true);

    // 2. parseQuickAudienceReply handles "my family circle".
    expect(parseQuickAudienceReply("my family circle")).toEqual({
      query: "family",
      explicitCircle: true,
      durationHours: undefined,
      durationMode: undefined,
    });

    // 3. Cached picker: explicit "Family circle" with an empty Family circle + same-name person "Family Adams"
    // stays in Circles (shows empty Family circle guidance, NEVER picks person "Family Adams").
    vi.mocked(OneLocationService.listRecipients).mockResolvedValueOnce([
      { userId: "person-family", displayName: "Family Adams", canReceiveLocation: true },
    ] as never);
    vi.mocked(OneLocationService.listCircles).mockResolvedValueOnce([
      { id: "fam-empty", name: "Home Crew", kind: "family", role: "owner", memberCount: 1 },
    ] as never);
    await loadLocationChatDirectory(ownerId, "tok-1");
    expect(peekLocationChatDirectory(ownerId)?.circles).toHaveLength(1);

    let replyHandler: LocationConversationReply | null = null;
    const panelTranscript = vi.fn();
    const { unmount } = render(
      <LocationChatActionPanel
        proposal={{ id: "cached-circle-empty", action: "share_options", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationReply={(_id, h) => {
          replyHandler = h;
        }}
        onConversationText={panelTranscript}
      />,
    );
    await waitFor(() => expect(replyHandler).not.toBeNull());
    await act(async () => {
      expect(replyHandler?.("my family circle")).toBe(true);
    });
    const addLink = await screen.findByRole("link", { name: /Add members to Home Crew/i });
    expect(addLink).toBeVisible();
    expect(addLink.className).toContain("whitespace-normal");
    expect(prepareMainLocationPlan).not.toHaveBeenCalled();
    unmount();

    // 4. Cached picker: explicit "Family circle" when NO Family circle exists but a same-name person exists
    // MUST NOT silently target the person connection.
    discardLocationChatDirectory(ownerId);
    vi.mocked(OneLocationService.listRecipients).mockResolvedValueOnce([
      { userId: "person-family", displayName: "Family Adams", canReceiveLocation: true },
    ] as never);
    vi.mocked(OneLocationService.listCircles).mockResolvedValueOnce([] as never);
    await loadLocationChatDirectory(ownerId, "tok-1");

    let replyHandler2: LocationConversationReply | null = null;
    render(
      <LocationChatActionPanel
        proposal={{ id: "cached-circle-missing", action: "share_options", conversation: true }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationReply={(_id, h) => {
          replyHandler2 = h;
        }}
        onConversationText={vi.fn()}
      />,
    );
    await waitFor(() => expect(replyHandler2).not.toBeNull());
    let handled: unknown = null;
    await act(async () => {
      handled = replyHandler2?.("Family circle");
    });
    expect(handled).toBe(false);
    expect(prepareMainLocationPlan).not.toHaveBeenCalled();
  });

  it("sms_contacts confirmation aligns copy 1-to-1 with clickable Add contact button", async () => {
    const neelesh = {
      userId: "u-neelesh",
      displayName: "Neelesh Meena",
      canReceiveLocation: true,
      keyId: "k-nm",
      publicKeyJwk: { kty: "EC" },
    };
    vi.mocked(OneLocationService.listRecipients).mockResolvedValueOnce([neelesh] as never);
    vi.mocked(OneLocationService.listCircles).mockResolvedValueOnce([] as never);
    vi.mocked(loadChatSosReview).mockResolvedValueOnce({
      ownerId,
      generation: 0,
      contactUserIds: [],
      activeGrants: [],
      incident: null,
      recipients: [neelesh],
    } as never);

    let replyHandler: LocationConversationReply | null = null;
    const contactTranscript = vi.fn();
    render(
      <LocationChatSafety
        action="sms_contacts"
        ownerId={ownerId}
        token="tok-1"
        allowReview
        onConversationReply={(handler) => {
          replyHandler = handler;
        }}
        onConversationText={(text) => contactTranscript("sms-contact", text)}
      />,
    );

    await waitFor(() =>
      expect(contactTranscript.mock.lastCall?.[1]).toContain("You have no named emergency contacts."),
    );

    const displayedQuestion = String(contactTranscript.mock.lastCall?.[1] ?? "");
    await act(async () => {
      expect(replyHandler?.("add Neelesh Meena", displayedQuestion)).toBe(true);
    });

    expect(await screen.findByRole("button", { name: "Add contact" })).toBeVisible();
    await waitFor(() =>
      expect(contactTranscript.mock.lastCall?.[1]).toContain(
        "Add Neelesh Meena to your emergency contacts? Tap Add contact to confirm, or Cancel.",
      ),
    );
    expect(contactTranscript.mock.lastCall?.[1]).not.toMatch(/reply yes/i);
  });
});
