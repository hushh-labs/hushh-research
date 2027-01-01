// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  PeopleHub,
  type LocationHubViewModel,
} from "@/components/one-location/redesign/location-redesign-hub";
import { isShareReadyRecipient } from "@/lib/one-location/share-recipient-selection";
import type {
  OneLocationAccessRequest,
  OneLocationGrant,
  OneLocationRecipient,
} from "@/lib/one-location/types";

const native = vi.hoisted(() => ({ active: false, sections: [] as import("@/lib/capacitor/native-workspace-surface").NativeWorkspaceSurfaceSection[] }));
vi.mock("@/components/one-location/redesign/native-location-workspace", () => ({
  useNativeLocationPaneActive: () => native.active,
  useNativeLocationEnabled: () => native.active,
  useNativeLocationClose: () => undefined,
  NativeLocationLayer: ({ sections, children, when }: { sections: typeof native.sections; children: import("react").ReactNode; when?: boolean }) => { if (when !== false) native.sections = sections; return children; },
}));
beforeEach(() => { native.active = false; native.sections = []; });

const recipient: OneLocationRecipient = {
  userId: "owner_roopmann",
  displayName: "Roopmann V",
} as OneLocationRecipient;

const activeGrant: OneLocationGrant = {
  id: "grant_live",
  ownerUserId: "owner_roopmann",
  recipientUserId: "viewer_jhumma",
  recipientKeyId: "key_viewer",
  status: "active",
  consentScope: "cap.location.live.view",
  capabilityScopes: ["cap.location.live.view"],
  durationHours: 1,
  createdAt: "2026-08-25T00:20:00.000Z",
  expiresAt: "2026-08-25T01:05:00.000Z",
  durationMode: "timed",
} as OneLocationGrant;

const approvedRequest: OneLocationAccessRequest = {
  id: "request_approved",
  ownerUserId: "owner_roopmann",
  requesterUserId: "viewer_jhumma",
  status: "approved",
  requestedAt: "2026-08-25T00:00:00.000Z",
  approvedGrantId: activeGrant.id,
  requestedDurationHours: 1,
  requestedDurationMode: "timed",
} as OneLocationAccessRequest;

function vm(overrides: Partial<LocationHubViewModel> = {}): LocationHubViewModel {
  return {
    userId: "viewer_jhumma",
    canShare: true,
    busy: null,
    revokingGrantId: null,
    withdrawingRequestId: null,
    requestedByMe: [approvedRequest],
    circles: [],
    incomingCircleMemberInvites: [],
    incomingCircleMemberInvitesLoading: false,
    incomingCircleMemberInvitesError: null,
    incomingCircleMemberInviteFocusResolved: true,
    recipients: [recipient],
    visibleRecipients: [recipient],
    recipientSearch: "",
    setRecipientSearch: vi.fn(),
    onSyncContacts: vi.fn(),
    activeOwnerGrants: [],
    receivedGrants: [activeGrant],
    expiresCountdownLabel: () => "Stops in 42 min",
    recipientLabel: (row: OneLocationRecipient) => row.displayName ?? "Person",
    recipientSubtitle: () => "Existing trust or sharing history makes this a strong match.",
    isRecipientShareReady: () => true,
    requestOwnerLabel: () => "Roopmann V",
    editingGrantId: activeGrant.id,
    savingGrantId: null,
    requestingMoreTimeKey: null,
    onEditGrantStart: vi.fn(),
    onEditGrantCancel: vi.fn(),
    editGrantDurationHours: "1",
    setEditGrantDurationHours: vi.fn(),
    onEditGrantSave: vi.fn(),
    onRequestMoreTime: vi.fn().mockResolvedValue(undefined),
    onWithdrawRequest: vi.fn(),
    onStopGrant: vi.fn(),
    onShowMyLocation: vi.fn(),
    onHideMyLocation: vi.fn(),
    onResumeMyLocation: vi.fn(),
    onAutoApproveRequestsChange: vi.fn(),
    onRequestPermission: vi.fn(),
    onOpenLocationSettings: vi.fn(),
    onOpenShareReview: vi.fn(),
    onEnterShareConfirm: vi.fn(),
    onConfirmShare: vi.fn(),
    onSendRequest: vi.fn().mockResolvedValue(true),
    onAskReshare: vi.fn(),
    onApprove: vi.fn(),
    onDeny: vi.fn(),
    onViewGrant: vi.fn(),
    toggleRequestOwner: vi.fn(),
    ...overrides,
  } as unknown as LocationHubViewModel;
}

describe("PeopleHub requests sent manage surface", () => {
  function renderPeopleHub({
    viewModel = vm(),
    onStartShare = vi.fn(),
    onStartAsk = vi.fn(),
    onOpenSharedWithMe = vi.fn(),
    onOpenActiveShares = vi.fn(),
    onOpenNeedsReview = vi.fn(),
    onAddConnections = vi.fn(),
    onInvite = vi.fn(),
  }: {
    viewModel?: LocationHubViewModel;
    onStartShare?: ReturnType<typeof vi.fn>;
    onStartAsk?: ReturnType<typeof vi.fn>;
    onOpenSharedWithMe?: ReturnType<typeof vi.fn>;
    onOpenActiveShares?: ReturnType<typeof vi.fn>;
    onOpenNeedsReview?: ReturnType<typeof vi.fn>;
    onAddConnections?: ReturnType<typeof vi.fn>;
    onInvite?: ReturnType<typeof vi.fn>;
  } = {}) {
    render(
      <PeopleHub
        vm={viewModel}
        onAddConnections={onAddConnections}
        onInvite={onInvite}
        onOpenCircleManager={vi.fn()}
        focusedInviteId={null}
        onDismissFocusedInvite={vi.fn()}
        onStartShare={onStartShare}
        onStartAsk={onStartAsk}
        onOpenActiveShares={onOpenActiveShares}
        onOpenSharedWithMe={onOpenSharedWithMe}
        onOpenNeedsReview={onOpenNeedsReview}
      />,
    );
    return {
      onStartShare,
      onStartAsk,
      onOpenSharedWithMe,
      onOpenActiveShares,
      onOpenNeedsReview,
      onAddConnections,
      onInvite,
    };
  }

  it("keeps a full 50-person native reader within the portrait limit without dropping people or callbacks", () => {
    native.active = true;
    const people = Array.from({ length: 50 }, (_, index) => ({ ...recipient, userId: `person-${index}`, displayName: `Person ${index}` }));
    const { onStartAsk } = renderPeopleHub({ viewModel: vm({ recipients: people, visibleRecipients: people, requestedByMe: [], receivedGrants: [] }) });
    const rows = () => native.sections.find(section => section.key === "people")!.rows;
    const page = (key: string) => act(() => { void native.sections.find(section => section.key === "people-actions")!.rows.find(row => row.key === key)!.run!(); });
    expect(rows()).toHaveLength(24);
    expect(rows()[0]!.key).toBe("person-0");
    page("next-page");
    expect(rows()).toHaveLength(24);
    expect(rows()[0]!.key).toBe("person-24");
    page("next-page");
    expect(rows().map(row => row.key)).toEqual(["person-48", "person-49"]);
    act(() => { void rows()[0]!.inlineActions!.find(action => action.key.startsWith("ask:"))!.run!(); });
    expect(onStartAsk).toHaveBeenCalledExactlyOnceWith("person-48");
    page("previous-page");
    expect(rows()[0]!.key).toBe("person-24");
  });

  it("uses the Connect avatar renderer for Location people rows", () => {
    renderPeopleHub({
      viewModel: vm({
          requestedByMe: [],
          receivedGrants: [],
          editingGrantId: null,
          visibleRecipients: [
            {
              ...recipient,
              photoUrl: "https://cdn.example.test/roopmann-location.jpg",
              isRia: true,
            },
          ],
        }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(
      peopleList.querySelector(
        '[data-photo-url="https://cdn.example.test/roopmann-location.jpg"]',
      ),
    ).toBeTruthy();
    expect(
      within(peopleList).getByLabelText("Verified advisor"),
    ).toBeInTheDocument();
  });

  it("opens received-location actions from the row instead of inline controls", () => {
    const onOpenSharedWithMe = vi.fn();
    const onStartShare = vi.fn();
    renderPeopleHub({ onOpenSharedWithMe, onStartShare });

    expect(screen.getByText("Sharing with you · 42 min left")).toBeTruthy();
    expect(screen.queryByText("Ask for more time")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop viewing" })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Open Location actions for Roopmann V/i,
      }),
    );

    expect(
      screen.getByRole("dialog", { name: "Roopmann V" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View their location" }));
    expect(onOpenSharedWithMe).toHaveBeenCalled();
    expect(onStartShare).not.toHaveBeenCalled();
  });

  it("hands neutral people to the existing Share and Ask composers", () => {
    const onStartShare = vi.fn();
    const onStartAsk = vi.fn();
    renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        editingGrantId: null,
      }),
      onStartShare,
      onStartAsk,
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Location actions for Roopmann V",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Share my location" }));
    expect(onStartShare).toHaveBeenCalledWith("owner_roopmann");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Location actions for Roopmann V",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask for location" }));
    expect(onStartAsk).toHaveBeenCalledWith("owner_roopmann");
  });

  it("keeps inline Ask and Share as independent, accessible actions", () => {
    const onStartShare = vi.fn();
    const onStartAsk = vi.fn();
    const readyRecipient = {
      ...recipient,
      canReceiveLocation: true,
      keyId: "recipient-key",
      publicKeyJwk: { kty: "EC" },
    };
    renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        editingGrantId: null,
        recipients: [readyRecipient],
        visibleRecipients: [readyRecipient],
        isRecipientShareReady: isShareReadyRecipient,
      }),
      onStartShare,
      onStartAsk,
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    const group = within(peopleList).getByRole("group", {
      name: "Actions for Roopmann V",
    });
    expect(within(group).getAllByRole("button").map((button) => button.textContent?.trim()))
      .toEqual(["Share", "Ask"]);
    for (const button of within(group).getAllByRole("button")) {
      expect(button.querySelector<HTMLElement>(".morphy-ripple-host")
        ?.style.getPropertyValue("--md-ripple-hover-opacity")).toBe("0");
    }
    fireEvent.click(within(group).getByRole("button", {
      name: "Ask Roopmann V for their location",
    }));
    fireEvent.click(within(group).getByRole("button", {
      name: "Share your location with Roopmann V",
    }));

    expect(group.querySelector("svg")).toBeNull();
    expect(onStartAsk).toHaveBeenCalledExactlyOnceWith("owner_roopmann");
    expect(onStartShare).toHaveBeenCalledExactlyOnceWith("owner_roopmann");
    expect(peopleList.querySelector("button button")).toBeNull();
  });

  it.each([
    { canReceiveLocation: false, keyId: "recipient-key", publicKeyJwk: { kty: "EC" } },
    { canReceiveLocation: true, keyId: null, publicKeyJwk: { kty: "EC" } },
    { canReceiveLocation: true, keyId: "recipient-key", publicKeyJwk: null },
  ])("hides unavailable Share action, explains readiness cleanly, and keeps Ask active: %j", (readiness) => {
    const blockedRecipient = { ...recipient, ...readiness };
    const { onStartShare, onStartAsk, onInvite } = renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        editingGrantId: null,
        recipients: [blockedRecipient],
        visibleRecipients: [blockedRecipient],
        isRecipientShareReady: isShareReadyRecipient,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText("Needs to open One")).toBeInTheDocument();
    expect(
      within(peopleList).queryByRole("button", { name: "Share your location with Roopmann V" }),
    ).toBeNull();
    expect(
      within(peopleList).getByRole("button", { name: "Ask Roopmann V for their location" }),
    ).toBeEnabled();

    fireEvent.click(
      within(peopleList).getByRole("button", {
        name: /Open Location actions for Roopmann V/i,
      }),
    );

    const dialog = screen.getByRole("dialog", { name: "Roopmann V" });
    expect(within(dialog).getByText(
      "Roopmann V is connected on One, but needs to open One before you can share your location privately. You can still ask for their location.",
    )).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Share my location" })).toBeNull();
    expect(onStartShare).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole("button", { name: "Invite to One" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Manage connection" })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Ask for location" }));
    expect(onStartAsk).toHaveBeenCalledExactlyOnceWith("owner_roopmann");
    expect(onInvite).not.toHaveBeenCalled();
    expect(onStartShare).not.toHaveBeenCalled();
  });

  it("renders unnamed masked-phone contacts with clean One member label, last-four hint, and no asterisk initials", () => {
    const unnamedUnready: OneLocationRecipient = {
      userId: "owner_phone_only",
      displayName: "********4854",
      maskedPhone: "********4854",
      phoneVerified: true,
      canReceiveLocation: false,
      keyId: null,
      publicKeyJwk: null,
    };
    renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        editingGrantId: null,
        recipients: [unnamedUnready],
        visibleRecipients: [unnamedUnready],
        recipientLabel: () => "One member",
        isRecipientShareReady: isShareReadyRecipient,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText("One member")).toBeInTheDocument();
    expect(within(peopleList).getByText("Ending in 4854 · Needs to open One")).toBeInTheDocument();
    expect(peopleList.textContent).not.toContain("********4854");
    expect(peopleList.textContent).not.toContain("**");
    expect(
      within(peopleList).queryByRole("button", { name: /Share your location/i }),
    ).toBeNull();
    expect(
      within(peopleList).getByRole("button", { name: "Ask One member for their location" }),
    ).toBeEnabled();
  });

  it("renders up to three stacked circle initial avatars and an overflow pill inline before Manage", () => {
    renderPeopleHub({
      viewModel: vm({
        circles: [
          { id: "a", name: "Family", memberCount: 3, role: "owner" },
          { id: "b", name: "Friends", memberCount: 5, role: "owner" },
          { id: "c", name: "Neighbors", memberCount: 1, role: "owner" },
          { id: "d", name: "Team", memberCount: 6, role: "member" },
        ] as LocationHubViewModel["circles"],
      }),
    });

    const summary = screen.getByTestId("one-location-circles-summary");
    expect(summary.querySelector("[data-circle-identity-stack]")).toBeTruthy();
    expect(within(summary).getByText("Circles")).toBeTruthy();
    expect(within(summary).getByTestId("one-location-circles-total-count")).toHaveTextContent("4");
    expect(within(summary).getByText("3 created · 1 joined")).toBeTruthy();
    expect(within(summary).getByText("Manage")).toBeTruthy();
    expect(summary.querySelectorAll("[data-circle-avatar]")).toHaveLength(3);
    expect(summary.querySelector('[data-circle-avatar="a"]')).toHaveTextContent("F");
    expect(summary.querySelector('[data-circle-avatar="b"]')).toHaveTextContent("F");
    expect(summary.querySelector('[data-circle-avatar="c"]')).toHaveTextContent("N");
    expect(within(summary).getByTestId("one-location-circles-extra-count")).toHaveTextContent("+1");
    expect(summary.querySelector("[data-circle-overflow-count]")).toHaveTextContent("+1");
  });

  it("shows stacked initial avatars for SMS circles without a bottom chip strip", () => {
    renderPeopleHub({
      viewModel: vm({
        circles: [
          {
            id: "sms_empty",
            name: "SMS Circle",
            memberCount: 1,
            role: "owner",
            systemKind: "sms",
            isSystem: true,
          },
          {
            id: "sms_one",
            name: "Backup SMS",
            memberCount: 2,
            role: "owner",
            systemKind: "sms",
            isSystem: true,
          },
        ] as LocationHubViewModel["circles"],
      }),
    });

    const summary = screen.getByTestId("one-location-circles-summary");
    expect(summary.querySelector("[data-circle-identity-stack]")).toBeTruthy();
    expect(summary.querySelectorAll("[data-circle-avatar]")).toHaveLength(2);
    expect(summary.querySelector('[data-circle-avatar="sms_empty"]')).toHaveTextContent("S");
    expect(summary.querySelector('[data-circle-avatar="sms_one"]')).toHaveTextContent("B");
    expect(within(summary).queryByTestId("one-location-circles-extra-count")).toBeNull();
    expect(within(summary).queryByTestId("one-location-circles-preview-chips")).toBeNull();
  });

  it("omits the circle count pill and avatar stack when no circles exist", () => {
    renderPeopleHub({
      viewModel: vm({ circles: [] }),
    });

    const emptySummary = screen.getByTestId("one-location-circles-summary");
    expect(within(emptySummary).getByText("Create or join a Circle")).toBeTruthy();
    expect(within(emptySummary).getByText("Open")).toBeTruthy();
    expect(within(emptySummary).queryByTestId("one-location-circles-total-count")).toBeNull();
    expect(emptySummary.querySelector("[data-circle-identity-stack]")).toBeNull();
    expect(within(emptySummary).queryByTestId("one-location-circles-preview-chips")).toBeNull();
  });

  it("wires the add-people plus button directly to Invite to One and separates secondary actions", () => {
    const onInvite = vi.fn();
    renderPeopleHub({ onInvite });
    const inviteButton = screen.getByRole("button", { name: "Invite to One" });
    fireEvent.click(inviteButton);
    expect(onInvite).toHaveBeenCalledTimes(1);

    const secondaryActions = screen.getByTestId(
      "one-location-people-secondary-actions",
    );
    const syncContactsButton = within(secondaryActions).getByRole("button", {
      name: "Sync contacts",
    });
    expect(syncContactsButton).toBeTruthy();
    expect(syncContactsButton.querySelector('svg[viewBox="0 0 16 16"]')).toBeTruthy();
    expect(
      within(secondaryActions).getByRole("button", {
        name: "Manage connections",
      }),
    ).toBeTruthy();
  });

  it("keeps pending request cancellation in the person actions sheet", () => {
    const pendingRequest = {
      ...approvedRequest,
      id: "request_pending",
      status: "pending",
      extendsGrantId: undefined,
    } as OneLocationAccessRequest;
    const onWithdrawRequest = vi.fn();
    renderPeopleHub({
      viewModel: vm({
        requestedByMe: [pendingRequest],
        receivedGrants: [],
        editingGrantId: null,
        onWithdrawRequest,
      }),
    });

    expect(screen.getByText("Waiting for response")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Requests sent" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Open Location actions for Roopmann V/i,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
    expect(onWithdrawRequest).toHaveBeenCalledWith("request_pending");
  });

  it("shows a Timed Pause banner with Resume on People when updates are paused", () => {
    const onResumeLocationUpdates = vi.fn();
    renderPeopleHub({
      viewModel: vm({
        locationPausedUntil: "2026-12-29T10:30:00.000Z",
        onResumeLocationUpdates,
      }),
    });

    const banner = screen.getByTestId("one-location-people-paused-banner");
    expect(banner.textContent).toContain("Updates paused until");
    expect(banner.textContent).toContain("SMS alerts (Save My Soul) stay ready.");
    const resumeBtn = within(banner).getByRole("button", { name: "Resume" });
    expect(resumeBtn.className).toContain("min-h-11");
    fireEvent.click(resumeBtn);
    expect(onResumeLocationUpdates).toHaveBeenCalledTimes(1);
  });

  it("does not show the Timed Pause banner on People when updates are not timed-paused", () => {
    renderPeopleHub({
      viewModel: vm({
        locationPausedUntil: null,
      }),
    });

    expect(screen.queryByTestId("one-location-people-paused-banner")).toBeNull();
  });

  it("renders Stop as plain red text matching Share and Ask without a tinted box", () => {
    renderPeopleHub({
      viewModel: vm({
        activeOwnerGrants: [
          {
            ...activeGrant,
            id: "grant_outgoing_live",
            ownerUserId: "viewer_jhumma",
            recipientUserId: "owner_roopmann",
          },
        ],
      }),
    });

    const stopBtn = screen.getByRole("button", {
      name: "Stop sharing your location with Roopmann V",
    });
    const label = stopBtn.querySelector("[data-location-action-surface]");
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe("Stop");
    expect(label?.className).toContain("!text-[color:var(--app-destructive)]");
    expect(label?.className).not.toContain("!bg-[color:var(--app-destructive)]");
    expect(label?.className).not.toContain("!border-[color:var(--app-destructive)]");

    fireEvent.click(stopBtn);
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Stop sharing with Roopmann V?")).toBeTruthy();
    expect(dialog.textContent).not.toContain("will immediately stop seeing your live location");
    expect(dialog.textContent).not.toContain("Scheduled to end");
  });

  it("surfaces incoming pending location requests in People with Review inline and dialog actions", () => {
    const incomingRequest: OneLocationAccessRequest = {
      id: "request_incoming_1",
      ownerUserId: "viewer_jhumma",
      requesterUserId: "owner_roopmann",
      requesterDisplayName: "Roopmann V",
      status: "pending",
      requestedAt: "2026-08-25T00:10:00.000Z",
      requestedDurationHours: 1,
      requestedDurationMode: "timed",
    };
    const { onOpenNeedsReview, onStartShare, onStartAsk } = renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        activeOwnerGrants: [],
        pendingOwnerRequests: [incomingRequest],
        editingGrantId: null,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText("Asked for your location")).toBeInTheDocument();
    expect(
      within(peopleList).queryByRole("button", { name: "Share your location with Roopmann V" }),
    ).toBeNull();
    const reviewButton = within(peopleList).getByRole("button", {
      name: "Review Roopmann V's location request",
    });
    fireEvent.click(reviewButton);
    expect(onOpenNeedsReview).toHaveBeenCalledTimes(1);
    expect(onStartShare).not.toHaveBeenCalled();

    fireEvent.click(
      within(peopleList).getByRole("button", {
        name: /Open Location actions for Roopmann V/i,
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Roopmann V" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review request" }));
    expect(onOpenNeedsReview).toHaveBeenCalledTimes(2);
    expect(onStartAsk).not.toHaveBeenCalled();
  });

  it("surfaces incoming extension requests alongside Stop when already sharing", () => {
    const extensionRequest: OneLocationAccessRequest = {
      id: "request_ext_1",
      ownerUserId: "viewer_jhumma",
      requesterUserId: "owner_roopmann",
      requesterDisplayName: "Roopmann V",
      status: "pending",
      requestedAt: "2026-08-25T00:30:00.000Z",
      extendsGrantId: "grant_outgoing_live",
      isExtension: true,
    };
    const { onOpenNeedsReview } = renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        activeOwnerGrants: [
          {
            ...activeGrant,
            id: "grant_outgoing_live",
            ownerUserId: "viewer_jhumma",
            recipientUserId: "owner_roopmann",
          },
        ],
        pendingOwnerRequests: [extensionRequest],
        editingGrantId: null,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText(/Asked for more time/)).toBeInTheDocument();
    expect(
      within(peopleList).getByRole("button", { name: "Stop sharing your location with Roopmann V" }),
    ).toBeTruthy();
    fireEvent.click(
      within(peopleList).getByRole("button", { name: "Review Roopmann V's location request" }),
    );
    expect(onOpenNeedsReview).toHaveBeenCalledTimes(1);
  });

  it("surfaces an off-page incoming requester in People when not searching", () => {
    const offPageRequest: OneLocationAccessRequest = {
      id: "request_offpage_1",
      ownerUserId: "viewer_jhumma",
      requesterUserId: "user_offpage_priya",
      requesterDisplayName: "Priya Sharma",
      status: "pending",
      requestedAt: "2026-08-25T00:15:00.000Z",
    };
    const { onOpenNeedsReview } = renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        receivedGrants: [],
        activeOwnerGrants: [],
        pendingOwnerRequests: [offPageRequest],
        requesterLabel: (req: OneLocationAccessRequest) =>
          req.requesterDisplayName ?? "One member",
        editingGrantId: null,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText("Priya Sharma")).toBeInTheDocument();
    expect(within(peopleList).getByText("Asked for your location")).toBeInTheDocument();
    fireEvent.click(
      within(peopleList).getByRole("button", { name: "Review Priya Sharma's location request" }),
    );
    expect(onOpenNeedsReview).toHaveBeenCalledTimes(1);
  });

  it("surfaces an off-page incoming sharer in People and opens Shared with me without false readiness warnings", () => {
    const offPageGrant: OneLocationGrant = {
      ...activeGrant,
      id: "grant_offpage_zara",
      ownerUserId: "user_offpage_zara",
      ownerDisplayName: "Zara Kapoor",
    };
    const { onOpenSharedWithMe } = renderPeopleHub({
      viewModel: vm({
        requestedByMe: [],
        activeOwnerGrants: [],
        pendingOwnerRequests: [],
        receivedGrants: [offPageGrant],
        grantOwnerLabel: (grant: OneLocationGrant) =>
          grant.ownerDisplayName ?? "One member",
        isRecipientShareReady: isShareReadyRecipient,
        editingGrantId: null,
      }),
    });

    const peopleList = screen.getByTestId("one-location-people-list");
    expect(within(peopleList).getByText("Zara Kapoor")).toBeInTheDocument();
    expect(within(peopleList).getByText("Sharing with you · 42 min left")).toBeInTheDocument();

    fireEvent.click(
      within(peopleList).getByRole("button", {
        name: /Open Location actions for Zara Kapoor/i,
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Zara Kapoor" });
    expect(dialog.textContent).not.toContain("needs to open One");
    fireEvent.click(within(dialog).getByRole("button", { name: "View their location" }));
    expect(onOpenSharedWithMe).toHaveBeenCalledTimes(1);
  });
});
