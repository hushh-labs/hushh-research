import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { LocationChatActionCard } from "@/components/agent/location-chat-action/location-chat-action-card";
import { LocationChatE2eActions } from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import {
  exactDirectSharePlans,
  locationDurationReply,
} from "@/lib/agent/main-chat-location-conversation";

const mockRevokeAll = vi.fn();
const mockStartEmergency = vi.fn();
const mockStopEmergency = vi.fn();
const mockPause = vi.fn();
const mockResume = vi.fn();
const mockGetState = vi.fn();
const mockListCircles = vi.fn();
const mockBlockPeer = vi.fn();

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    revokeAllOwnerGrants: (...args: unknown[]) => mockRevokeAll(...args),
    startEmergencyOverride: (...args: unknown[]) => mockStartEmergency(...args),
    stopEmergencySos: (...args: unknown[]) => mockStopEmergency(...args),
    getState: (...args: unknown[]) => mockGetState(...args),
    listCircles: (...args: unknown[]) => mockListCircles(...args),
    blockLocationPeer: (...args: unknown[]) => mockBlockPeer(...args),
    listGeofences: vi.fn().mockResolvedValue({ rules: [] }),
    getActivity: vi.fn().mockResolvedValue({ events: [] }),
  },
}));

vi.mock("@/lib/location/account-settings", () => ({
  LocationAccountSettingsResource: { write: vi.fn() },
  locationSettingsErrorCode: () => "",
  pauseLocationUpdates: (...args: unknown[]) => mockPause(...args),
  resumeLocationUpdates: (...args: unknown[]) => mockResume(...args),
  updateLocationAccountSettings: vi.fn(),
}));

vi.mock("@/lib/one-location/location-control-state", () => ({
  readOneLocationControlState: vi.fn(() => ({ paused: false })),
  subscribeOneLocationControlState: vi.fn(() => () => {}),
  updateOneLocationControlState: vi.fn(),
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: { invalidate: vi.fn() },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onOneLocationStateMutated: vi.fn() },
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

vi.mock("@/lib/one-location/sos-incident", () => ({
  clearSosIncident: vi.fn(),
}));

describe("Location Chat E2E Audit Regression Fixes (F1-F12)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("F1: keeps Confirm/Retry button enabled when a review card displays a transient error", () => {
    const onConfirm = vi.fn();
    render(
      <LocationChatActionCard
        model={{
          phase: "review",
          title: "Review private check-in",
          confirmLabel: "Retry check-in",
          error: "Temporary network error. Try again.",
        }}
        busy={false}
        onConfirm={onConfirm}
      />,
    );

    const retryBtn = screen.getByRole("button", { name: "Retry check-in" });
    expect((retryBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retryBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("F2: NEVER auto-executes pause_updates, stopAll, emergency_share, or sos_stop on mount", async () => {
    const proposals = [
      { id: "11111111-1111-4111-8111-111111111111", action: "pause_updates" as const, durationHours: 1 },
      { id: "22222222-2222-4222-8222-222222222222", action: "stop" as const, stopAll: true },
      { id: "33333333-3333-4333-8333-333333333333", action: "emergency_share" as const, durationHours: 2 },
      { id: "44444444-4444-4444-8444-444444444444", action: "sos_stop" as const },
    ];

    for (const proposal of proposals) {
      const onFinished = vi.fn();
      const { unmount } = render(
        <LocationChatE2eActions
          proposal={proposal}
          ownerId="owner-1"
          token="tok-1"
          allowReview={true}
          onFinished={onFinished}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("location-chat-action-card")).toHaveAttribute("data-phase", "review");
      });
      expect(mockPause).not.toHaveBeenCalled();
      expect(mockRevokeAll).not.toHaveBeenCalled();
      expect(mockStartEmergency).not.toHaveBeenCalled();
      expect(mockStopEmergency).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("F4 + F10: renders read-only historical card and reports finished=true when allowReview is false", async () => {
    const onFinished = vi.fn();
    render(
      <LocationChatE2eActions
        proposal={{
          id: "55555555-5555-4555-8555-555555555555",
          action: "forget_location_history",
          historyDays: 7,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview={false}
        onFinished={onFinished}
      />,
    );

    expect(screen.getByText("Proposed in an earlier turn.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Forget history" })).toBeNull();
    await waitFor(() => {
      expect(onFinished).toHaveBeenCalledWith(true);
    });
  });

  it("F12: stop_viewing dispatches hushh:location-stop-viewing event and marks finished", async () => {
    const handler = vi.fn();
    window.addEventListener("hushh:location-stop-viewing", handler);
    const onFinished = vi.fn();
    try {
      render(
        <LocationChatE2eActions
          proposal={{
            id: "66666666-6666-4666-8666-666666666666",
            action: "stop_viewing",
            people: ["Maya"],
          }}
          ownerId="owner-1"
          token="tok-1"
          allowReview={true}
          onFinished={onFinished}
        />,
      );
      await waitFor(() => {
        expect(handler).toHaveBeenCalledTimes(1);
        expect(onFinished).toHaveBeenCalledWith(true);
      });
    } finally {
      window.removeEventListener("hushh:location-stop-viewing", handler);
    }
  });

  it("F9: locationDurationReply parses non-binary-exact minute counts like 31 minutes and 62 minutes", () => {
    expect(locationDurationReply("31 minutes")).toBeCloseTo(31 / 60, 6);
    expect(locationDurationReply("62 min")).toBeCloseTo(62 / 60, 6);
    expect(locationDurationReply("15 minutes")).toBe(0.25);
    expect(locationDurationReply("1 hour")).toBe(1);
    expect(locationDurationReply("10 minutes")).toBeUndefined();
  });

  it("F8: exactDirectSharePlans allows user review latency > 60s within the 10-minute plan TTL", () => {
    const now = Date.now();
    // Plan prepared 3 minutes ago (valid for 7 more minutes; nextExpiresAt is 57 min from now).
    const plan = {
      planId: "plan-1",
      action: "share_live" as const,
      status: "pending" as const,
      personUserId: "u-maya",
      personDisplayLabel: "Maya",
      durationMode: "timed" as const,
      durationHours: 1,
      expiresAt: new Date(now + 7 * 60_000).toISOString(),
      nextExpiresAt: new Date(now + 57 * 60_000).toISOString(),
      recipientKey: { keyId: "k-1", publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" } },
    };
    const ok = exactDirectSharePlans(
      { audience: [{ label: "maya", circle: false, proposedCircle: false }], durationHours: 1, current: () => true },
      [{ label: "Maya", personUserId: "u-maya" }],
      [plan],
    );
    expect(ok).toBe(true);
  });

  it("BUG-1: exactDirectSharePlans accepts canonical masked-phone suffix from _identity_display_label", () => {
    const now = Date.now();
    const plan = {
      planId: "plan-phone",
      action: "share_live" as const,
      status: "pending" as const,
      personUserId: "u-neelesh",
      personDisplayLabel: "Neelesh Meena - ********8011",
      durationMode: "timed" as const,
      durationHours: 1,
      expiresAt: new Date(now + 9 * 60_000).toISOString(),
      nextExpiresAt: new Date(now + 60 * 60_000).toISOString(),
      recipientKey: { keyId: "k-nm", publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" } },
    };
    const ok = exactDirectSharePlans(
      { audience: [{ label: "neelesh meena", circle: false, proposedCircle: false }], durationHours: 1, current: () => true },
      [{ label: "Neelesh Meena", personUserId: "u-neelesh" }],
      [plan],
    );
    expect(ok).toBe(true);

    // Still rejects an unrelated name even with a masked-phone suffix.
    const mismatch = exactDirectSharePlans(
      { audience: [{ label: "neelesh meena", circle: false, proposedCircle: false }], durationHours: 1, current: () => true },
      [{ label: "Neelesh Meena", personUserId: "u-neelesh" }],
      [{ ...plan, personDisplayLabel: "Other Person - ********8011" }],
    );
    expect(mismatch).toBe(false);
  });

  it("BUG-2C: sos_stop immediately reports no active alert when owner has zero active SOS grants", async () => {
    mockGetState.mockResolvedValueOnce({ ownerGrants: [] });
    const onConversationText = vi.fn();
    render(
      <LocationChatE2eActions
        proposal={{ id: "77777777-7777-4777-8777-777777777773", action: "sos_stop" }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    expect(await screen.findByText(/You have no active SMS alert right now\./i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop SMS alert" })).toBeNull();
    expect(mockStopEmergency).not.toHaveBeenCalled();
  });

  it("keeps Stop all review card instead of auto-executing includeSos:false when getState fails", async () => {
    mockGetState.mockRejectedValueOnce(new Error("Temporary network error"));
    render(
      <LocationChatE2eActions
        proposal={{
          id: "88888888-8888-4888-8888-888888888888",
          action: "stop",
          stopAll: true,
          autoExecute: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    expect(await screen.findByRole("button", { name: "Stop all shares" })).toBeTruthy();
    expect(mockRevokeAll).not.toHaveBeenCalled();
  });
});
