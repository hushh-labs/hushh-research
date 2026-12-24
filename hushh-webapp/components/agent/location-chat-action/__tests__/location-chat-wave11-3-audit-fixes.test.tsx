// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { usesLocationChildConversation } from "@/lib/agent/main-chat-location-conversation";
import { LiveShareStatusCard } from "@/components/one-location/redesign/live-share-status-card";
import { PrivateCheckInPanel } from "@/components/one-location/nearby-check-in/private-check-in-panel";

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: {
    load: vi.fn(async () => ({ recipients: [], circles: [] })),
    invalidate: vi.fn(),
  },
}));

describe("Wave 11.3 full 72-row UAT re-audit polish fixes", () => {
  it("Row 72: registers manage_circles in usesLocationChildConversation for full multi-turn F5 persistence", () => {
    expect(usesLocationChildConversation("manage_circles")).toBe(true);
    expect(usesLocationChildConversation("invite_to_one")).toBe(true);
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

  it("Row 22: offers 15 min duration pill on PrivateCheckInPanel matching Chat parity", async () => {
    render(
      <PrivateCheckInPanel
        ownerId="owner-1"
        vaultOwnerToken="tok-1"
        captureCurrentPosition={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: "15 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "30 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 hour" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "2 hours" })).toBeTruthy();
  });
});
