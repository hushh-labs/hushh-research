// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { usesLocationChildConversation } from "@/lib/agent/main-chat-location-conversation";
import { LiveShareStatusCard } from "@/components/one-location/redesign/live-share-status-card";
import { LocationChatCheckIn } from "../location-chat-check-in";

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getPermissionState: vi.fn(async () => ({ state: "granted", precise: true })),
    captureCurrentPosition: vi.fn(async () => ({
      latitude: 25.1825,
      longitude: 75.8648,
      accuracy: 12,
      capturedAt: new Date().toISOString(),
    })),
    getNearbyPresence: vi.fn(async () => ({ presence: null, attendees: [] })),
    nearbyPlaces: vi.fn(async () => [
      {
        placeId: "place-b21",
        name: "B-21, Sukhdham Enclave",
        text: "B-21, Sukhdham Enclave",
        address: "Kota, Rajasthan",
        distanceMeters: 22,
      },
    ]),
    checkInNearby: vi.fn(async () => ({ active: true })),
  },
}));

describe("Wave 11.3 + Check-In unification regression tests", () => {
  it("Row 72: registers manage_circles, invite_to_one, and nearby_check_in in usesLocationChildConversation", () => {
    expect(usesLocationChildConversation("manage_circles")).toBe(true);
    expect(usesLocationChildConversation("invite_to_one")).toBe(true);
    expect(usesLocationChildConversation("nearby_check_in")).toBe(true);
  });

  it("Row 40: keeps Stop visible alongside Resume when LiveShareStatusCard has updates paused", () => {
    const onResume = vi.fn();
    const onStop = vi.fn();
    render(
      <LiveShareStatusCard
        status={{
          count: 1,
          grantCount: 1,
          names: ["Neelesh Hushh - 1"],
          startedAt: new Date().toISOString(),
          endsAt: new Date(Date.now() + 3600_000).toISOString(),
          stoppableGrantId: "grant-1",
          singleGrantIsSms: false,
        }}
        paused
        onResume={onResume}
        onStop={onStop}
        onManage={vi.fn()}
      />,
    );

    const resumeBtn = screen.getByRole("button", { name: "Resume" });
    const stopBtn = screen.getByRole("button", { name: "Stop" });
    expect(resumeBtn).toBeTruthy();
    expect(stopBtn).toBeTruthy();

    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.click(resumeBtn);
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("renders unified GPS-grounded Check in nearby with Visible for duration options and zero Private check-in UI", async () => {
    render(
      <LocationChatCheckIn
        proposal={{ id: "unified-checkin", action: "check_in", durationHours: 0.5 }}
        ownerId="owner-1"
        token="tok-1"
        onBack={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    expect(await screen.findByText("B-21, Sukhdham Enclave")).toBeTruthy();
    expect(screen.getByText("Check in nearby")).toBeTruthy();
    expect(screen.queryByText(/private check-in/i)).toBeNull();
    expect(screen.getByText("30 min")).toBeTruthy();
    expect(screen.getByText("1 hour")).toBeTruthy();
    expect(screen.getByText("2 hours")).toBeTruthy();
  });
});
