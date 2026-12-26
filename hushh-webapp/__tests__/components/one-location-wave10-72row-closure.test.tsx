import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { checkInPlaceMatchesAddress } from "@/components/agent/location-chat-action/location-chat-check-in";
import { LiveShareStatusCard } from "@/components/one-location/redesign/live-share-status-card";
import { resolveMainLocationChoices } from "@/lib/agent/main-chat-location";
import { circleSharePickerCountLabel } from "@/lib/one-location/circle-member-count";
import type { OneLocationState } from "@/lib/one-location/types";

function emptyState(overrides: Partial<OneLocationState> = {}): OneLocationState {
  return {
    recipients: [],
    ownerGrants: [],
    receivedGrants: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [],
    circles: [],
    ...overrides,
  };
}

describe("Wave 10 - 72-row Location QA Sheet Closure Regressions", () => {
  it("Row 21 (P0): checkInPlaceMatchesAddress uses word-boundary matching", () => {
    expect(
      checkInPlaceMatchesAddress(
        "Taj Hotel",
        "1, Sukhdham Enclave Rd, Police Line, Kota, Rajasthan 324001, India",
      ),
    ).toBe(false);
    expect(
      checkInPlaceMatchesAddress("Art Gallery", "Apartment 4B, Sector 5"),
    ).toBe(false);
    expect(
      checkInPlaceMatchesAddress(
        "Sukhdham Enclave",
        "1, Sukhdham Enclave Rd, Kota, Rajasthan",
      ),
    ).toBe(true);
  });

  it("Row 58 (P0): Stop with 1 active share auto-selects without broken disambiguation", async () => {
    const state = emptyState({
      ownerGrants: [
        {
          id: "g-1",
          ownerUserId: "u-owner",
          recipientUserId: "u-neelesh",
          recipientDisplayName: "Neelesh Meena",
          status: "active",
          shareKind: "share",
          durationMode: "timed",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        } as OneLocationState["ownerGrants"][number],
      ],
    });
    const choices = await resolveMainLocationChoices({
      token: "tok",
      ownerId: "u-owner",
      proposal: { id: "p-58", action: "stop", autoExecute: true },
      loadState: async () => state,
    });
    expect(choices).toHaveLength(1);
    expect(choices[0]?.requiresSelection).toBe(false);
    expect(choices[0]?.targets).toHaveLength(1);
    expect(choices[0]?.label).toBe("Neelesh Meena");
  });

  it("Row 58 (P0): Stop with 2 active shares uses clean promptQuestion (never Choose the Location activity)", async () => {
    const state = emptyState({
      ownerGrants: [
        {
          id: "g-1",
          ownerUserId: "u-owner",
          recipientUserId: "u-1",
          recipientDisplayName: "Neelesh Meena",
          status: "active",
          shareKind: "share",
          durationMode: "timed",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        } as OneLocationState["ownerGrants"][number],
        {
          id: "g-2",
          ownerUserId: "u-owner",
          recipientUserId: "u-2",
          recipientDisplayName: "Ankit Singh",
          status: "active",
          shareKind: "share",
          durationMode: "timed",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        } as OneLocationState["ownerGrants"][number],
      ],
    });
    const choices = await resolveMainLocationChoices({
      token: "tok",
      ownerId: "u-owner",
      proposal: { id: "p-58-multi", action: "stop" },
      loadState: async () => state,
    });
    expect(choices[0]?.requiresSelection).toBe(true);
    expect(choices[0]?.promptQuestion).toBe(
      "Which location share would you like to stop? Reply with the number.",
    );
  });

  it("Row 16 (P0): Stop sharing with a named recipient when idle reports not sharing", async () => {
    const state = emptyState({
      recipients: [
        {
          userId: "u-neelesh",
          displayName: "Neelesh Meena",
        } as OneLocationState["recipients"][number],
      ],
    });
    const choices = await resolveMainLocationChoices({
      token: "tok",
      ownerId: "u-owner",
      proposal: { id: "p-16", action: "stop", people: ["Neelesh"] },
      loadState: async () => state,
    });
    expect(choices).toHaveLength(1);
    expect(choices[0]?.targets).toHaveLength(0);
    expect(choices[0]?.unavailableReason).toContain(
      "You’re not currently sharing your location with Neelesh Meena.",
    );
  });

  it("Row 40 (P0): LiveShareStatusCard reflects Updates paused and offers Resume when paused", () => {
    const onResume = vi.fn();
    render(
      <LiveShareStatusCard
        status={{
          count: 1,
          grantCount: 1,
          names: ["Neelesh Meena"],
          stoppableGrantId: "g-1",
          singleGrantIsSms: false,
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() + 3600_000).toISOString(),
        }}
        paused
        onResume={onResume}
        onManage={vi.fn()}
        onStop={vi.fn()}
      />,
    );
    expect(screen.getByText("Updates paused")).toBeTruthy();
    expect(screen.queryByText("Sharing now")).toBeNull();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("Rows 28 & 32: circleSharePickerCountLabel aligns SMS contact count with Settings and Trusted member count with Detail", () => {
    expect(
      circleSharePickerCountLabel({
        memberCount: 2,
        systemKind: "sms",
        role: "owner",
      }),
    ).toBe("1 contact");
    expect(
      circleSharePickerCountLabel({
        memberCount: 2,
        systemKind: "trusted",
        role: "owner",
      }),
    ).toBe("2 members");
    expect(
      circleSharePickerCountLabel({
        memberCount: 1,
        systemKind: "sms",
        role: "owner",
      }),
    ).toBe("No contacts yet");
  });

  it("Wave 11 Row 17 (P0) & Row 59: stop-all fast-path sets locationComposerProposal and cancelled-share stop portals into sendHost", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const workspaceSrc = fs.readFileSync(
      path.join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    const stopIdx = workspaceSrc.indexOf("Stopping active location sharing");
    expect(stopIdx).toBeGreaterThan(-1);
    const stopBlock = workspaceSrc.slice(stopIdx, stopIdx + 240);
    expect(stopBlock).toContain("locationComposerProposal: true");

    const panelSrc = fs.readFileSync(
      path.join(process.cwd(), "components/agent/location-chat-action-panel.tsx"),
      "utf8",
    );
    const cancelIdx = panelSrc.indexOf('stage === "cancelled" && cancelledActiveShares.length > 0');
    expect(cancelIdx).toBeGreaterThan(-1);
    const cancelBlock = panelSrc.slice(cancelIdx, cancelIdx + 420);
    expect(cancelBlock).toContain("<LocationChatSend");
    expect(cancelBlock).toContain("host={sendHost}");
  });
});
