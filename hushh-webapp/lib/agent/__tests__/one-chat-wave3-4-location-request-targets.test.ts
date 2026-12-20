import { describe, expect, it, vi } from "vitest";

import { resolveMainLocationChoices } from "@/lib/agent/main-chat-location";
import type { OneLocationState } from "@/lib/one-location/types";

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getNearbyPresence: vi.fn(async () => ({ presence: null })),
  },
}));

describe("Wave 3-4 list_requests status and timestamp formatting", () => {
  it("sorts pending requests first and includes status and expiry or sent timestamp", async () => {
    const futureExpiry = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const state = {
      ownerGrants: [],
      receivedGrants: [],
      circles: [],
      publicInvites: [],
      requests: [
        {
          id: "req-approved",
          ownerUserId: "user-ankit",
          ownerDisplayName: "Ankit Kumar Singh",
          requesterUserId: "user-me",
          status: "approved",
          requestedAt: "2026-12-19T10:00:00.000Z",
        },
        {
          id: "req-pending",
          ownerUserId: "user-jhumma",
          ownerDisplayName: "Jhumma",
          requesterUserId: "user-me",
          status: "pending",
          requestedAt: "2026-12-20T09:00:00.000Z",
          expiresAt: futureExpiry,
        },
        {
          id: "req-denied",
          ownerUserId: "user-kushal",
          ownerDisplayName: "Kushal",
          requesterUserId: "user-me",
          status: "denied",
          requestedAt: "2026-12-20T08:00:00.000Z",
        },
      ],
    } as unknown as OneLocationState;

    const groups = await resolveMainLocationChoices({
      proposal: {
        action: "list_requests",
        direction: "outgoing",
      },
      token: "tok",
      ownerId: "user-me",
      loadState: async () => state,
    });

    expect(groups).toHaveLength(1);
    const targets = groups[0]!.targets;
    expect(targets.map((t) => t.label)).toEqual([
      "Jhumma",
      "Kushal",
      "Ankit Kumar Singh",
    ]);
    expect(targets[0]!.detail).toContain("Pending");
    expect(targets[0]!.detail).toContain("Expires");
    expect(targets[1]!.detail).toContain("Declined");
    expect(targets[1]!.detail).toContain("Sent");
    expect(targets[2]!.detail).toContain("Approved");
    expect(targets[2]!.detail).toContain("Sent");
  });
});
