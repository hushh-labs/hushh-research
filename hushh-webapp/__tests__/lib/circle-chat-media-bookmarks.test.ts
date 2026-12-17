import { describe, expect, it } from "vitest";
import { extractCircleThreadMediaLinksDocs } from "@/lib/circle-chat/circle-media-links-docs";
import {
  EMPTY_CIRCLE_CHAT_BOOKMARKS,
  toggleCirclePinnedMessage,
  toggleCircleStarredMessage,
} from "@/lib/circle-chat/circle-message-bookmarks";
import type { OpenChatMessage } from "@/components/connect/circles/circle-chat-message";

function makeCircleMessage(
  id: string,
  overrides: Partial<OpenChatMessage> = {},
): OpenChatMessage {
  return {
    id,
    circleId: "circle-1",
    sequence: 1,
    senderUserId: "user-1",
    senderName: "Maya",
    createdAt: "2026-12-16T10:00:00.000Z",
    keyEpoch: 1,
    ciphertext: "",
    iv: "",
    content: { text: "" },
    failed: false,
    ...overrides,
  } as OpenChatMessage;
}

describe("extractCircleThreadMediaLinksDocs", () => {
  it("groups circle photos, docs, and safe links newest-first while skipping deleted messages", () => {
    const messages: OpenChatMessage[] = [
      makeCircleMessage("m1", { content: { text: "Agenda: https://hushh.ai/plan." } }),
      makeCircleMessage("m2", {
        content: {
          text: "",
          attachment: {
            kind: "document",
            name: "itinerary.pdf",
            type: "application/pdf",
            size: 2048,
            sha256: "abc",
            key: "k",
            iv: "i",
            mediaId: "med-1",
          } as NonNullable<OpenChatMessage["content"]>["attachment"],
        },
      }),
      makeCircleMessage("m3", {
        deletedForEveryoneAt: "2026-12-16T10:05:00.000Z",
        content: { text: "https://deleted.example/x" },
      }),
      makeCircleMessage("m4", {
        content: {
          text: "",
          image: {
            name: "trip.jpg",
            type: "image/jpeg",
            size: 1024,
            sha256: "def",
            key: "k2",
            iv: "i2",
            mediaId: "med-2",
          } as NonNullable<OpenChatMessage["content"]>["image"],
        },
      }),
    ];

    const grouped = extractCircleThreadMediaLinksDocs(messages);
    expect(grouped.media.map((item) => item.messageId)).toEqual(["m4"]);
    expect(grouped.docs.map((item) => item.messageId)).toEqual(["m2"]);
    expect(grouped.links.map((item) => item.messageId)).toEqual(["m1"]);
    expect(grouped.links[0]?.url).toBe("https://hushh.ai/plan");
  });
});

describe("circle-message-bookmarks reducers", () => {
  it("toggles starred and pinned circle messages cleanly", () => {
    const starred = toggleCircleStarredMessage(EMPTY_CIRCLE_CHAT_BOOKMARKS, "m1", "2026-12-16T10:00:00Z");
    expect(starred.starredMessageIds).toEqual(["m1"]);
    const unstarred = toggleCircleStarredMessage(starred, "m1", "2026-12-16T10:01:00Z");
    expect(unstarred.starredMessageIds).toEqual([]);

    const pinned = toggleCirclePinnedMessage(EMPTY_CIRCLE_CHAT_BOOKMARKS, "m2", "2026-12-16T10:02:00Z");
    expect(pinned.pinnedMessageId).toBe("m2");
    const unpinned = toggleCirclePinnedMessage(pinned, "m2", "2026-12-16T10:03:00Z");
    expect(unpinned.pinnedMessageId).toBeNull();
  });
});
