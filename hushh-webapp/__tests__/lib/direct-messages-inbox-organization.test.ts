import { describe, expect, it } from "vitest";
import {
  applyConversationPreferenceUpdate,
  partitionAndSortInboxConversations,
} from "@/lib/direct-messages/inbox-organization";
import type { DirectMessageConversation } from "@/lib/services/direct-messages-service";

function makeConversation(
  id: string,
  overrides: Partial<DirectMessageConversation> = {},
): DirectMessageConversation {
  return {
    id,
    peerPersonRef: `person_${id}`,
    peerDisplayName: `Person ${id}`,
    peerPhotoUrl: null,
    createdAt: "2026-12-16T09:00:00.000Z",
    lastMessageAt: "2026-12-16T10:00:00.000Z",
    pinnedAt: null,
    archivedAt: null,
    latestMessage: null,
    unreadCount: 0,
    ...overrides,
  };
}

describe("partitionAndSortInboxConversations", () => {
  it("puts pinned conversations first and hides archived conversations in active view", () => {
    const items = [
      makeConversation("c1", { lastMessageAt: "2026-12-16T12:00:00.000Z" }),
      makeConversation("c2", {
        pinnedAt: "2026-12-16T11:00:00.000Z",
        lastMessageAt: "2026-12-16T08:00:00.000Z",
      }),
      makeConversation("c3", { archivedAt: "2026-12-16T12:30:00.000Z" }),
      makeConversation("c4", { pinnedAt: "2026-12-16T11:30:00.000Z" }),
    ];

    const active = partitionAndSortInboxConversations(items, {
      showArchived: false,
      searching: false,
    });
    expect(active.archivedCount).toBe(1);
    expect(active.visible.map((c) => c.id)).toEqual(["c4", "c2", "c1"]);

    const archived = partitionAndSortInboxConversations(items, {
      showArchived: true,
      searching: false,
    });
    expect(archived.visible.map((c) => c.id)).toEqual(["c3"]);

    const search = partitionAndSortInboxConversations(items, {
      showArchived: false,
      searching: true,
    });
    expect(search.visible.map((c) => c.id)).toEqual(["c4", "c2", "c1", "c3"]);
  });

  it("applies optimistic preference updates immutably", () => {
    const items = [makeConversation("c1"), makeConversation("c2")];
    const updated = applyConversationPreferenceUpdate(items, "c2", {
      pinnedAt: "2026-12-16T15:00:00.000Z",
    });
    expect(updated[0]?.pinnedAt).toBeNull();
    expect(updated[1]?.pinnedAt).toBe("2026-12-16T15:00:00.000Z");
  });
});
