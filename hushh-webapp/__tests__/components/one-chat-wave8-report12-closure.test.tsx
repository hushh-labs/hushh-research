import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LocationChatPublicShare } from "@/components/agent/location-chat-action/location-chat-public-share";
import { chatLocationPermissionIssue } from "@/components/agent/location-chat-action/location-chat-permission";
import { locationDurationReply } from "@/lib/agent/main-chat-location-conversation";
import { parseTimestamp } from "@/lib/one-location/share-countdown";
import { OneLocationService } from "@/lib/one-location/service";

describe("Wave 8 Report 12 (#11252) Location closure regressions", () => {
  it("Row 12: parseTimestamp treats offset-less ISO timestamps as UTC (no +5h30m IST shift)", () => {
    const withZ = parseTimestamp("2026-12-21T10:00:00Z");
    const withoutOffset = parseTimestamp("2026-12-21T10:00:00");
    expect(withoutOffset).toBe(withZ);
  });

  it("Row 35: locationDurationReply understands natural correction phrases", () => {
    expect(locationDurationReply("make it 3 hours")).toBe(3);
    expect(locationDurationReply("no, 3 hours")).toBe(3);
    expect(locationDurationReply("change it to 2 hours please")).toBe(2);
    expect(locationDurationReply("actually 30 minutes")).toBe(0.5);
  });

  it("Row 13: chatLocationPermissionIssue classifies timeout and unavailable distinctly", () => {
    expect(chatLocationPermissionIssue({ code: 3, message: "Timeout" })).toBe("timeout");
    expect(chatLocationPermissionIssue({ code: 2, message: "Position unavailable" })).toBe("unavailable");
  });

  it("Row 38 (P0): cancelled public-link card stays dead even if conversational mode drops", async () => {
    const createSpy = vi.spyOn(OneLocationService, "createPublicInvite");
    const onText = vi.fn();
    const loadState = vi.fn(async () => ({
      recipients: [],
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
      referrals: [],
      publicInvites: [],
      publicInviteSubmissions: [],
      capabilityScopes: [],
    }));
    const props = {
      token: "tok-1",
      ownerId: "owner-row38",
      proposalId: "prop-row38-cancel",
      initialHours: 1,
      loadState,
      capture: vi.fn(),
      renderPoint: () => null,
      messageForError: () => "err",
      onChanged: vi.fn(),
      onBack: vi.fn(),
    };
    const { rerender } = render(
      <LocationChatPublicShare {...props} onConversationText={onText} />,
    );
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(onText).toHaveBeenCalledWith("Cancelled. No public link was created."),
    );

    // Simulate allowReview turning false -> childConversation becoming {} (onConversationText = undefined).
    rerender(<LocationChatPublicShare {...props} onConversationText={undefined} />);
    expect(screen.queryByRole("button", { name: /Create public link|Preview location/i })).toBeNull();
    expect(screen.getByText("Cancelled. No public link was created.")).toBeVisible();
    expect(createSpy).not.toHaveBeenCalled();
    createSpy.mockRestore();
  });
});
