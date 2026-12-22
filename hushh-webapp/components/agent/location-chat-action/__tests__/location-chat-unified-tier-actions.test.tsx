import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LocationChatActionPanel } from "../../location-chat-action-panel";
import { resolveMainLocationChoices } from "@/lib/agent/main-chat-location";
import {
  resolveUnconnectedLocationPeople,
  sendChatConnectionRequest,
} from "@/lib/agent/location-people-resolution";
import { OneLocationService } from "@/lib/one-location/service";
import { getLocationAccountSettings } from "@/lib/location/account-settings";

vi.mock("@/lib/agent/main-chat-location", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/main-chat-location")>();
  return {
    ...actual,
    resolveMainLocationChoices: vi.fn(),
    prepareMainLocationPlan: vi.fn(),
    inspectMainLocationPlan: vi.fn(),
    executeMainLocationPlan: vi.fn(),
    restoreMainLocationPlans: vi.fn(async () => []),
  };
});

vi.mock("@/lib/agent/location-people-resolution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/location-people-resolution")>();
  return {
    ...actual,
    resolveUnconnectedLocationPeople: vi.fn(),
    sendChatConnectionRequest: vi.fn(),
  };
});

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: vi.fn(),
    listPublicLinks: vi.fn(async () => ({ links: [] })),
    getCheckInHistory: vi.fn(async () => ({ items: [], activeCheckIn: null })),
    getSettings: vi.fn(async () => ({})),
  },
}));

vi.mock("@/lib/location/account-settings", () => ({
  getLocationAccountSettings: vi.fn(),
  updateLocationAccountSettings: vi.fn(),
  resumeLocationUpdates: vi.fn(),
  LocationAccountSettingsResource: { invalidate: vi.fn() },
}));

vi.mock("@/lib/agent/location-chat-cache", () => ({
  loadLocationChatDirectory: vi.fn(async () => ({
    recipients: [],
    circles: [],
    fetchedAt: Date.now(),
  })),
  peekLocationChatDirectory: vi.fn(() => null),
  warmLocationChatCache: vi.fn(async () => undefined),
}));

vi.mock("@/components/agent/location-chat-action/location-chat-permission", () => ({
  captureChatLocation: vi.fn(),
  captureChatPublicLinkLocation: vi.fn(),
  chatLocationPermissionIssue: vi.fn(() => null),
  detectBlockedChatLocationPermission: vi.fn(() => false),
  enableChatDeviceLocation: vi.fn(),
  formatChatLocationPermissionBlock: vi.fn(() => ""),
  LocationChatPermissionRecovery: () => null,
  useAutoResumeOnLocationPermissionGrant: vi.fn(),
}));

describe("LocationChatActionPanel unified tier-2 primary CTA grouping", () => {
  const ownerId = "owner-giri-test";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(OneLocationService.getState).mockResolvedValue({
      ownerGrants: [],
      recipientGrants: [],
      requests: [],
      circles: [],
      eligibleRecipients: [],
    } as unknown as Awaited<ReturnType<typeof OneLocationService.getState>>);
    vi.mocked(getLocationAccountSettings).mockResolvedValue({
      user_id: ownerId,
      sharing_state: "on",
      precision: "precise",
      sharing_consent_accepted_at: "2026-01-01T00:00:00Z",
      is_paused: false,
    } as Awaited<ReturnType<typeof getLocationAccountSettings>>);
    vi.mocked(resolveMainLocationChoices).mockResolvedValue([{ label: "giri", targets: [] }]);
    vi.mocked(resolveUnconnectedLocationPeople).mockResolvedValue({
      onHussh: [
        {
          query: "giri",
          userId: "user-girisangar",
          displayName: "Girisangar J",
          relationship: "none",
        },
      ],
      notOnHussh: [],
      unchecked: [],
    });
    vi.mocked(sendChatConnectionRequest).mockResolvedValue(undefined);
  });

  it("renders Send connection request primary CTA inside the unified sendHost inline action bar before secondary fallbacks with zero detached block", async () => {
    const sendHost = document.createElement("div");
    sendHost.setAttribute("data-testid", "assistant-bubble-send-host");
    document.body.appendChild(sendHost);

    try {
      const { container } = render(
        <LocationChatActionPanel
          proposal={{
            id: "giri-unknown-tier2",
            action: "share_live",
            people: ["giri"],
            durationHours: 1,
            conversation: true,
          }}
          ownerId={ownerId}
          token="tok-1"
          allowReview
          isFreshProposal
          sendHost={sendHost}
          onUnlock={() => {}}
          onConversationText={vi.fn()}
        />,
      );

      await within(sendHost).findByRole("button", {
        name: "Send connection request to Girisangar J",
      });
      const unifiedBar = within(sendHost).getByTestId(
        "location-chat-unknown-recipient-fallbacks",
      );
      const buttons = within(unifiedBar).getAllByRole("button");
      const labels = buttons.map((button) => button.textContent?.trim());

      expect(labels).toEqual([
        "Send connection request to Girisangar J",
        "Pick from my connections",
        "Create temporary public link",
        "Cancel",
      ]);

      // Must never detach into a separate action cluster outside sendHost.
      expect(screen.queryByTestId("location-chat-three-tier-actions")).toBeNull();
      expect(container.querySelector("button")).toBeNull();

      fireEvent.click(buttons[0]!);
      await waitFor(() =>
        expect(sendChatConnectionRequest).toHaveBeenCalledWith({
          ownerId,
          addresseeUserId: "user-girisangar",
        }),
      );
      expect(
        await within(unifiedBar).findByRole("button", { name: "Request sent to Girisangar J" }),
      ).toBeDisabled();
      expect(within(unifiedBar).getByRole("status")).toHaveTextContent(
        /Connection request sent to Girisangar J/i,
      );
    } finally {
      sendHost.remove();
    }
  });

  it.each([
    ["two people with the name", [
      { query: "giri", userId: "u1", displayName: "Giri Vale", relationship: "none" as const, ambiguous: true as const },
      { query: "giri", userId: "u2", displayName: "Giri Shaw", relationship: "none" as const, ambiguous: true as const },
    ]],
    ["only a similar spelling", [
      { query: "giri", userId: "u1", displayName: "Girie Vale", relationship: "none" as const, similar: true as const },
    ]],
  ])("offers no connection request for %s until the owner chooses", async (_case, onHussh) => {
    vi.mocked(resolveUnconnectedLocationPeople).mockResolvedValue({
      people: [], onHussh, notOnHussh: [], unchecked: [],
    });
    render(
      <LocationChatActionPanel
        proposal={{
          id: `giri-${onHussh.length}`,
          action: "share_live",
          people: ["giri"],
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
    const first = onHussh[0]!;
    const choose = await screen.findByRole("button", { name: `I mean ${first.displayName}` });
    expect(screen.queryByRole("button", { name: /Send connection request/ })).toBeNull();
    expect(sendChatConnectionRequest).not.toHaveBeenCalled();

    fireEvent.click(choose);
    expect(
      await screen.findByRole("button", { name: `Send connection request to ${first.displayName}` }),
    ).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^I mean/ })).toBeNull();
    expect(sendChatConnectionRequest).not.toHaveBeenCalled();
  });

  it("labels two people with one name apart and still names whoever could not be checked", async () => {
    const same = { query: "giri", displayName: "Giri Vale", relationship: "none" as const, ambiguous: true as const };
    vi.mocked(resolveUnconnectedLocationPeople).mockResolvedValue({
      people: [],
      onHussh: [
        { ...same, userId: "u1", detail: "g***@one.example" },
        { ...same, userId: "u2", detail: "g***@two.example" },
      ],
      notOnHussh: ["Cato"],
      unchecked: ["Bela"],
    });
    const onConversationText = vi.fn();
    const { container } = render(
      <LocationChatActionPanel
        proposal={{
          id: "giri-mixed", action: "share_live", people: ["giri", "bela", "cato"],
          durationHours: 1, conversation: true,
        }}
        ownerId={ownerId}
        token="tok-1"
        allowReview
        isFreshProposal
        onUnlock={() => {}}
        onConversationText={onConversationText}
      />,
    );
    expect(await screen.findByRole("button", { name: "I mean Giri Vale (g***@one.example)" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "I mean Giri Vale (g***@two.example)" }));
    expect(
      await screen.findByRole("button", { name: "Send connection request to Giri Vale (g***@two.example)" }),
    ).toBeEnabled();
    const said = `${container.textContent} ${onConversationText.mock.calls.flat().join(" ")}`;
    expect(said).toContain("couldn’t check Hussh for Bela");
    expect(said).toContain("Cato");
    expect(sendChatConnectionRequest).not.toHaveBeenCalled();
  });
});
