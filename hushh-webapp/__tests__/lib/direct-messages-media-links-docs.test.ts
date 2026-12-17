import { describe, expect, it } from "vitest";
import {
  extractThreadMediaLinksDocs,
  extractUrlsFromText,
  formatAttachmentBytes,
} from "@/lib/direct-messages/media-links-docs";
import {
  EMPTY_CONVERSATION_BOOKMARKS,
  clearMessageFromBookmarks,
  normalizeConversationBookmarks,
  togglePinnedMessage,
  toggleStarredMessage,
} from "@/lib/direct-messages/message-bookmarks";
import type { DirectMessage } from "@/lib/services/direct-messages-service";

function makeMessage(overrides: Partial<DirectMessage> & { id: string }): DirectMessage {
  return {
    conversationId: "conv-1",
    senderIsViewer: true,
    content: "",
    createdAt: "2026-12-16T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

describe("extractUrlsFromText", () => {
  it("extracts safe http and https links and strips trailing punctuation", () => {
    const result = extractUrlsFromText(
      "Check https://www.hushh.ai/docs?tab=one, and http://example.org/test).",
    );
    expect(result).toHaveLength(2);
    expect(result[0]?.host).toBe("hushh.ai");
    expect(result[0]?.url).toBe("https://www.hushh.ai/docs?tab=one");
    expect(result[1]?.host).toBe("example.org");
    expect(result[1]?.url).toBe("http://example.org/test");
  });

  it("ignores non-http protocols and deduplicates identical URLs", () => {
    const result = extractUrlsFromText(
      "javascript:alert(1) https://hushh.ai/a https://hushh.ai/a",
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.url).toBe("https://hushh.ai/a");
  });
});

describe("extractThreadMediaLinksDocs", () => {
  it("partitions media, links, and docs newest-first and skips deleted messages", () => {
    const messages: DirectMessage[] = [
      makeMessage({
        id: "m1",
        content: "See https://hushh.ai/guide for details",
        createdAt: "2026-12-16T10:00:00.000Z",
      }),
      makeMessage({
        id: "m2",
        content: "",
        attachment: {
          kind: "photo",
          name: "receipt.png",
          mimeType: "image/png",
          size: 4096,
        },
        createdAt: "2026-12-16T10:01:00.000Z",
      }),
      makeMessage({
        id: "m3",
        content: "",
        attachment: {
          kind: "document",
          name: "statement.pdf",
          mimeType: "application/pdf",
          size: 2 * 1024 * 1024,
        },
        createdAt: "2026-12-16T10:02:00.000Z",
      }),
      makeMessage({
        id: "m4",
        content: "Deleted https://secret.example/x",
        deletedForEveryoneAt: "2026-12-16T10:03:00.000Z",
        attachment: {
          kind: "audio",
          name: "voice.m4a",
          mimeType: "audio/mp4",
          size: 12000,
        },
      }),
      makeMessage({
        id: "m5",
        content: "",
        attachment: {
          kind: "audio",
          name: "voice-note.webm",
          mimeType: "audio/webm",
          size: 18432,
          durationMs: 4200,
        },
        createdAt: "2026-12-16T10:04:00.000Z",
      }),
    ];

    const grouped = extractThreadMediaLinksDocs(messages);
    expect(grouped.media.map((item) => item.messageId)).toEqual(["m5", "m2"]);
    expect(grouped.docs.map((item) => item.messageId)).toEqual(["m3"]);
    expect(grouped.links.map((item) => item.messageId)).toEqual(["m1"]);
    expect(formatAttachmentBytes(4096)).toBe("4 KB");
    expect(formatAttachmentBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });
});

describe("message-bookmarks reducers", () => {
  it("stars, unstars, pins, unpins, and clears messages cleanly", () => {
    const starred = toggleStarredMessage(EMPTY_CONVERSATION_BOOKMARKS, "m1", "2026-12-16T10:00:00Z");
    expect(starred.starredMessageIds).toEqual(["m1"]);

    const pinned = togglePinnedMessage(starred, "m1", "2026-12-16T10:01:00Z");
    expect(pinned.pinnedMessageId).toBe("m1");

    const unpinned = togglePinnedMessage(pinned, "m1", "2026-12-16T10:02:00Z");
    expect(unpinned.pinnedMessageId).toBeNull();

    const cleared = clearMessageFromBookmarks(pinned, "m1", "2026-12-16T10:03:00Z");
    expect(cleared.starredMessageIds).toEqual([]);
    expect(cleared.pinnedMessageId).toBeNull();

    const normalized = normalizeConversationBookmarks({
      starredMessageIds: ["m2", "", "m2", 42],
      pinnedMessageId: "m2",
      updatedAt: "2026-12-16T10:04:00Z",
    });
    expect(normalized.starredMessageIds).toEqual(["m2"]);
    expect(normalized.pinnedMessageId).toBe("m2");
  });
});
