import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
const apiFetchStream = vi.hoisted(() => vi.fn());
const clearRead = vi.hoisted(() => vi.fn());
const activeKey = vi.hoisted(() => vi.fn(() => "fixture-key"));
vi.mock("@/lib/notifications/preview-keys", () => ({ activeNotificationKeyId: activeKey }));
vi.mock("@/lib/notifications/chat-system-notifications", () => ({ ChatSystemNotifications: { clearRead } }));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch, apiFetchStream },
}));

import {
  DIRECT_MESSAGE_MAX_LENGTH,
  DirectMessagesService,
  DirectMessagesServiceRequestError,
  FORWARDED_MESSAGE_PREFIX,
  normalizeDirectMessageContent,
} from "@/lib/services/direct-messages-service";
import { appendVoiceMessage, inspectVoiceMessage } from "@/lib/direct-messages/voice-message";
import { DirectMessagePreferencesService } from "@/lib/services/direct-message-preferences-service";

describe("People notification preferences", () => {
  it("requires a server-confirmed favorite and never sends unrelated settings", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ conversationId: "chat", muted: true, favorite: true }));
    await expect(DirectMessagePreferencesService.setFavorite({ idToken: "token", conversationId: "chat", favorite: true }))
      .resolves.toEqual({ conversationId: "chat", muted: true, favorite: true });
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/conversations/chat/preferences", expect.objectContaining({ method: "PATCH", body: '{"favorite":true}' }));
    apiFetch.mockResolvedValueOnce(Response.json({ conversationId: "chat", muted: false }));
    await expect(DirectMessagePreferencesService.setFavorite({ idToken: "token", conversationId: "chat", favorite: false }))
      .rejects.toThrow("favorites could not be confirmed");
  });
  it("uses the participant endpoint and sends only an explicit boolean setter", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ conversationId: "chat/1", muted: true }));
    await expect(DirectMessagePreferencesService.setMuted({ idToken: "owner-token", conversationId: "chat/1", muted: true }))
      .resolves.toEqual({ conversationId: "chat/1", muted: true });
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/conversations/chat%2F1/preferences", expect.objectContaining({
      method: "PATCH", cache: "no-store", body: '{"muted":true}',
      headers: expect.objectContaining({ Authorization: "Bearer owner-token" }),
    }));
  });

  it.each([
    [503, { conversationId: "chat", muted: false }],
    [200, { conversationId: "other", muted: false }],
    [200, { conversationId: "chat", muted: "false" }],
    [200, { conversationId: "chat" }],
    [200, null],
  ])("refuses unavailable, unrelated or unverified saved settings (%s)", async (status, payload) => {
    apiFetch.mockResolvedValueOnce(Response.json(payload, { status }));
    await expect(DirectMessagePreferencesService.get({ idToken: "token", conversationId: "chat" }))
      .rejects.toThrow("could not be confirmed");
  });
});

function voiceWav(durationMs = 1000): Uint8Array {
  const bytes = new Uint8Array(44 + durationMs * 32), view = new DataView(bytes.buffer);
  for (const [offset, tag] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const)
    bytes.set(new TextEncoder().encode(tag), offset);
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  view.setUint32(40, bytes.length - 44, true); view.setInt16(44, 16384, true);
  return bytes;
}

const conversation = {
  id: "conversation-1",
  peerPersonRef: "person-public-ref",
  peerDisplayName: "Priya Nair",
  peerPhotoUrl: null,
  createdAt: "2026-10-02T10:00:00.000Z",
  lastMessageAt: "2026-10-02T10:03:00.000Z",
  latestMessage: {
    id: "message-1",
    conversationId: "conversation-1",
    senderIsViewer: false,
    content: "Hello",
    createdAt: "2026-10-02T10:03:00.000Z",
    readAt: null,
  },
  unreadCount: 1,
};

describe("Server-filtered People inbox", () => {
  it.each(["unread", "favorites"] as const)("requests and verifies the whole %s collection", async filter => {
    apiFetch.mockResolvedValueOnce(Response.json({ filter, items: [{ ...conversation, favorite: true }], unreadCount: 1, nextCursor: null }));
    const result = await DirectMessagesService.listConversations({ idToken: "auth", filter, cursor: "continuation" });
    expect(result.items[0]?.favorite).toBe(true);
    expect(apiFetch).toHaveBeenLastCalledWith(`/api/one/messages/conversations?cursor=continuation&filter=${filter}`, expect.objectContaining({ method: "GET", cache: "no-store" }));
  });

  it("does not treat a legacy response that ignored the filter as an empty or matching collection", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ items: [], unreadCount: 0 }));
    await expect(DirectMessagesService.listConversations({ idToken: "auth", filter: "favorites" }))
      .rejects.toThrow("filter could not be confirmed");
  });

  it.each(["unread", "favorites"] as const)("refuses rows that contradict the acknowledged %s filter", async filter => {
    apiFetch.mockResolvedValueOnce(Response.json({ filter, items: [{ ...conversation, favorite: false, unreadCount: 0 }], nextCursor: null }));
    await expect(DirectMessagesService.listConversations({ idToken: "auth", filter }))
      .rejects.toThrow("filter could not be confirmed");
  });

  it("keeps an omitted favorite unknown in older conversation responses", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ items: [conversation], unreadCount: 1 }));
    const result = await DirectMessagesService.listConversations({ idToken: "auth" });
    expect(result.items[0]).not.toHaveProperty("favorite");
  });
});

describe("DirectMessagesService", () => {
  it.each([undefined, null, "2026-10-02T10:03:30Z", 42])("keeps recorded delivery distinct from a read fallback (%s)", async recorded => {
    const readAt = "2026-10-02T10:04:00Z";
    const message = { ...conversation.latestMessage, senderIsViewer: true, deliveredAt: readAt, readAt,
      ...(recorded === undefined ? {} : { deliveryAcknowledgedAt: recorded }) };
    apiFetch.mockResolvedValueOnce(Response.json({ conversation, items: [message], canSend: true }));
    const result = await DirectMessagesService.getConversationMessages({ idToken: "auth", conversationId: conversation.id });
    expect(result.items[0]?.deliveredAt).toBe(readAt);
    expect(result.items[0]?.readAt).toBe(readAt);
    expect(result.items[0]?.deliveryAcknowledgedAt).toBe(typeof recorded === "string" ? recorded : recorded === undefined ? undefined : null);
  });
  it("deletes the whole chat through the authenticated service and verifies the acknowledgment", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ conversationId: "chat/1", deleted: true, scope: "me" }));
    await expect(DirectMessagesService.deleteConversation({ idToken: "auth", conversationId: "chat/1" }))
      .resolves.toEqual({ conversationId: "chat/1", deleted: true, scope: "me" });
    expect(apiFetch).toHaveBeenCalledWith("/api/one/messages/conversations/chat%2F1", expect.objectContaining({ method: "DELETE", cache: "no-store", headers: expect.objectContaining({ Authorization: "Bearer auth" }) }));
    for (const result of [{ conversationId: "other", deleted: true, scope: "me" }, { conversationId: "chat/1", deleted: false, scope: "me" }, { conversationId: "chat/1", deleted: true, scope: "everyone" }]) {
      apiFetch.mockResolvedValueOnce(Response.json(result));
      await expect(DirectMessagesService.deleteConversation({ idToken: "auth", conversationId: "chat/1" })).rejects.toThrow("could not be verified");
    }
  });
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetchStream.mockReset();
    clearRead.mockReset(); activeKey.mockReset().mockReturnValue("fixture-key");
  });

  it("accepts the recorder WAV format and rejects malformed, wrong-format and overlong audio before sending", async () => {
    const bytes = voiceWav();
    expect(inspectVoiceMessage(bytes)).toMatchObject({ durationMs: 1000 });
    expect(inspectVoiceMessage(bytes).peaks[0]).toBe(0.5);
    expect(inspectVoiceMessage(voiceWav(60000)).durationMs).toBe(60000);
    const invalid = [bytes.slice(0, -1), voiceWav(60001), new Uint8Array(bytes)];
    new DataView(invalid[2]!.buffer).setUint32(24, 48000, true);
    for (const sample of invalid) {
      const file = new File([sample], "Voice message.wav", { type: "audio/wav" });
      Object.defineProperty(file, "arrayBuffer", { value: async () => sample.buffer });
      await expect(DirectMessagesService.sendMessage({ idToken: "auth", recipientPersonRef: "person", content: "", attachment: file })).rejects.toThrow("valid voice recording");
    }
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("normalizes duration-tagged WAV files and preserves downloadable old-server attachments", async () => {
    for (const durationMs of [1000, undefined]) {
      const message = { ...conversation.latestMessage, attachment: { kind: "document", name: "Voice message.wav", mimeType: "audio/wav", size: 32044, durationMs } };
      apiFetch.mockResolvedValueOnce(Response.json({ conversation, message }));
      const result = await DirectMessagesService.sendMessage({ idToken: "auth", recipientPersonRef: "person", content: "caption" });
      expect(result.message.attachment?.kind).toBe(durationMs ? "audio" : "document");
      expect(result.message.attachment?.name).toBe("Voice message.wav");
    }
  });

  it("joins paused audio in sample order without including RIFF metadata or paused silence", () => {
    const first = voiceWav();
    const second = voiceWav();
    const metadata = new Uint8Array(second.length + 12);
    metadata.set(second.subarray(0, 36));
    metadata.set(new TextEncoder().encode("JUNK"), 36);
    const metadataView = new DataView(metadata.buffer);
    metadataView.setUint32(40, 3, true);
    metadata.set([1, 2, 3], 44);
    metadata.set(second.subarray(36), 48);
    metadataView.setUint32(4, metadata.length - 8, true);
    metadataView.setInt16(56, -8192, true);
    const combined = appendVoiceMessage(first, metadata);
    const expected = new Uint8Array(64000);
    expected.set(first.subarray(44));
    expected.set(metadata.subarray(56), 32000);
    expect(combined.durationMs).toBe(2000);
    expect(combined.bytes.subarray(44)).toEqual(expected);
    expect(inspectVoiceMessage(combined.bytes).durationMs).toBe(2000);
    const invalid = new Uint8Array(second);
    new DataView(invalid.buffer).setUint32(24, 48000, true);
    expect(() => appendVoiceMessage(first, invalid)).toThrow("valid voice recording");
  });

  it("bounds resumed audio to one minute and retains sub-millisecond sample durations", () => {
    const combined = appendVoiceMessage(voiceWav(59999), voiceWav());
    expect(combined.durationMs).toBe(60000);
    expect(inspectVoiceMessage(combined.bytes).durationMs).toBe(60000);
    expect(combined.bytes.length).toBe(44 + 60000 * 32);
    const sample = voiceWav().slice(0, 46);
    const view = new DataView(sample.buffer);
    view.setUint32(4, 38, true);
    view.setUint32(40, 2, true);
    expect(appendVoiceMessage(null, sample).durationMs).toBe(0.0625);
    expect(appendVoiceMessage(sample, sample).durationMs).toBe(0.125);
  });

  it("sends bounded delivery acknowledgment with the owner fence and rejects unverified counts", async () => {
    const current = () => true;
    apiFetch.mockResolvedValueOnce(Response.json({ deliveredCount: 1 }));
    await DirectMessagesService.acknowledgeDelivery({ idToken: "auth", conversationId: "conversation-1", messageIds: ["message-1"], isEffectCurrent: current });
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/conversations/conversation-1/delivered", expect.objectContaining({ isEffectCurrent: current, body: JSON.stringify({ messageIds: ["message-1"] }) }));
    for (const deliveredCount of [2, -1, "1", undefined]) {
      apiFetch.mockResolvedValueOnce(Response.json({ deliveredCount }));
      await expect(DirectMessagesService.acknowledgeDelivery({ idToken: "auth", conversationId: "conversation-1", messageIds: ["message-1"], isEffectCurrent: current })).rejects.toThrow("could not be verified");
    }
  });

  it("forwards an opaque inbox cursor privately and rejects malformed continuation", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ items: [], unreadCount: 1, nextCursor: "next.signed" }));
    expect(await DirectMessagesService.listConversations({ idToken: "auth", cursor: "position.signed" }))
      .toEqual({ items: [], unreadCount: 1, nextCursor: "next.signed" });
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/conversations?cursor=position.signed", expect.objectContaining({ cache: "no-store", headers: expect.objectContaining({ Authorization: "Bearer auth" }) }));
    for (const nextCursor of [false, 1, {}, "", "x".repeat(513)]) {
      apiFetch.mockResolvedValueOnce(Response.json({ items: [], nextCursor }));
      await expect(DirectMessagesService.listConversations({ idToken: "auth" })).rejects.toThrow("could not be continued");
    }
  });

  it("normalizes retained reactions on a deleted message", async () => {
    apiFetch.mockResolvedValueOnce(Response.json({ items: [{ ...conversation, latestMessage: {
      ...conversation.latestMessage, deletedForEveryoneAt: "2026-11-09T10:00:00Z",
      reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }],
    } }] }));
    const result = await DirectMessagesService.listConversations({ idToken: "auth" });
    expect(result.items[0]?.latestMessage?.reactions).toEqual([]);
  });

  it("loads the authenticated inbox without exposing raw peer ids", async () => {
    apiFetch.mockResolvedValue(
      new Response(JSON.stringify({ items: [conversation], unreadCount: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await DirectMessagesService.listConversations({
      idToken: "firebase-token",
    });

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/one/messages/conversations",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    const options = apiFetch.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(options.headers).get("Authorization")).toBe(
      "Bearer firebase-token",
    );
    expect(result.items).toEqual([
      expect.objectContaining({
        id: "conversation-1",
        peerPersonRef: "person-public-ref",
        peerDisplayName: "Priya Nair",
        latestMessage: expect.objectContaining({ senderIsViewer: false }),
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("peerUserId");
    expect(result.nextCursor).toBeNull();
  });

  it.each([0, 1, 2, 100, 137, 12000])("reads the exact combined unread count %s without message previews", async (count) => {
    apiFetch.mockResolvedValueOnce(Response.json({ unreadCount: count }));

    expect(await DirectMessagesService.unreadCount({ idToken: "firebase-token" })).toBe(count);
    expect(apiFetch).toHaveBeenCalledWith("/api/one/messages/unread-count", expect.objectContaining({
      cache: "no-store",
      headers: expect.objectContaining({ Authorization: "Bearer firebase-token" }),
    }));
  });

  it.each([undefined, "2", -1, 1.5])("rejects an unverified count %s instead of claiming zero unread", async (count) => {
    apiFetch.mockResolvedValueOnce(Response.json({ unreadCount: count }));
    await expect(DirectMessagesService.unreadCount({ idToken: "firebase-token" })).rejects.toThrow("could not be verified");
  });

  it("sends through a public person reference and validates the response pair", async () => {
    const sentMessage = {
      ...conversation.latestMessage,
      id: "message-2",
      senderIsViewer: true,
      content: "Good morning",
    };
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          conversation: { ...conversation, latestMessage: sentMessage },
          message: sentMessage,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await DirectMessagesService.sendMessage({
      idToken: "firebase-token",
      recipientPersonRef: "person-public-ref",
      content: "  Good morning  ",
      replyToMessageId: "message-1",
    });

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/one/messages",
      expect.objectContaining({ method: "POST" }),
    );
    const options = apiFetch.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(options.body))).toEqual({
      recipientPersonRef: "person-public-ref",
      content: "Good morning",
      replyToMessageId: "message-1",
    });
    expect(result.message.senderIsViewer).toBe(true);
  });

  it("blocks empty and oversized sends before making a request", async () => {
    expect(() => normalizeDirectMessageContent("   ")).toThrow(
      "Write a message before sending.",
    );
    expect(() =>
      normalizeDirectMessageContent("x".repeat(DIRECT_MESSAGE_MAX_LENGTH + 1)),
    ).toThrow("Messages can be up to");

    await expect(
      DirectMessagesService.sendMessage({
        idToken: "firebase-token",
        recipientPersonRef: "person-public-ref",
        content: "   ",
      }),
    ).rejects.toThrow("Write a message before sending.");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("shows the server's accepted-connection refusal clearly", async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: {
            code: "DIRECT_MESSAGE_CONNECTION_REQUIRED",
            message: "You can only message an accepted connection.",
          },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(
      DirectMessagesService.sendMessage({
        idToken: "firebase-token",
        recipientPersonRef: "person-public-ref",
        content: "Hello",
      }),
    ).rejects.toThrow("You can only message an accepted connection.");
  });

  it("sends edit, deletion, and reaction actions through participant-scoped routes", async () => {
    const ownMessage = {
      ...conversation.latestMessage,
      senderIsViewer: true,
      reactions: [{ emoji: "😀", count: 1, reactedByViewer: true }],
    };
    apiFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: { ...ownMessage, content: "Edited" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ scope: "me", message: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: ownMessage }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    await DirectMessagesService.editMessage({
      idToken: "firebase-token",
      conversationId: "conversation-1",
      messageId: "message-1",
      content: " Edited ",
    });
    await DirectMessagesService.deleteMessage({
      idToken: "firebase-token",
      conversationId: "conversation-1",
      messageId: "message-1",
      scope: "me",
    });
    const reacted = await DirectMessagesService.reactToMessage({
      idToken: "firebase-token",
      conversationId: "conversation-1",
      messageId: "message-1",
      emoji: "😀",
    });

    expect(apiFetch).toHaveBeenNthCalledWith(
      1,
      "/api/one/messages/conversations/conversation-1/messages/message-1",
      expect.objectContaining({ method: "PATCH" }),
    );
    expect(apiFetch).toHaveBeenNthCalledWith(
      2,
      "/api/one/messages/conversations/conversation-1/messages/message-1?scope=me",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(apiFetch).toHaveBeenNthCalledWith(
      3,
      "/api/one/messages/conversations/conversation-1/messages/message-1/reaction",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(reacted.reactions).toEqual([{ emoji: "😀", count: 1, reactedByViewer: true }]);
  });

  it("uses the authenticated metadata-only realtime stream", async () => {
    const response = new Response(null, { status: 200 });
    apiFetchStream.mockResolvedValue(response);

    await expect(
      DirectMessagesService.openEvents({ idToken: "firebase-token" }),
    ).resolves.toBe(response);
    expect(apiFetchStream).toHaveBeenCalledWith(
      "/api/one/messages/events",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
  });

  it.each(["scope", "conversation", "message"] as const)("rejects a deletion acknowledgement with mismatched %s", async (mismatch) => {
    const message = { ...conversation.latestMessage, senderIsViewer: true, deletedForEveryoneAt: "2026-10-06T10:01:00.000Z" };
    apiFetch.mockResolvedValue(new Response(JSON.stringify({
      scope: mismatch === "scope" ? "me" : "everyone",
      message: { ...message, conversationId: mismatch === "conversation" ? "another-conversation" : message.conversationId,
        id: mismatch === "message" ? "another-message" : message.id },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await expect(DirectMessagesService.deleteMessage({
      idToken: "firebase-token", conversationId: "conversation-1", messageId: "message-1", scope: "everyone",
    })).rejects.toThrow("The deleted message could not be verified.");
  });

  it("forwards the retry identity and the owner-scoped read boundary without clearing later same-millisecond alerts", async () => {
    apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ conversation, message: conversation.latestMessage })));
    await DirectMessagesService.sendMessage({ idToken: "fixture", recipientPersonRef: "person-public-ref", content: "Hello", clientMessageId: "retry-uuid" });
    expect(JSON.parse(apiFetch.mock.calls[0]![1].body)).toMatchObject({ clientMessageId: "retry-uuid" });
    apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ readCount: 1, readAt: "2026-10-09T10:00:01Z", readThroughCreatedAt: "2026-10-09T10:00:00.123456Z" })));
    await DirectMessagesService.markConversationRead({ idToken: "fixture", ownerUserId: "alice", conversationId: "conversation-1", throughMessageId: "message-1", throughCreatedAt: "2026-10-09T09:00:00Z" });
    expect(activeKey).toHaveBeenCalledWith("alice");
    expect(apiFetch.mock.calls[1]![0]).toBe("/api/one/messages/conversations/conversation-1/read?throughMessageId=message-1");
    expect(clearRead).toHaveBeenCalledWith({ keyId: "fixture-key", threadId: "conversation-1", messageId: "direct-message:message-1", before: Date.parse("2026-10-09T10:00:00.123Z") - 1 });
    activeKey.mockReturnValue(null as unknown as string);
    apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ readCount: 0 })));
    await DirectMessagesService.markConversationRead({ idToken: "old-owner", ownerUserId: "alice", conversationId: "conversation-1", throughMessageId: "message-1" });
    expect(clearRead).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1])("rejects an unverified read count %s before clearing notifications", async (readCount) => {
    apiFetch.mockResolvedValueOnce(Response.json({ readCount, readThroughCreatedAt: "2026-10-26T10:00:00Z" }));
    await expect(DirectMessagesService.markConversationRead({
      idToken: "fixture", ownerUserId: "alice", conversationId: "conversation-1", throughMessageId: "message-1",
    })).rejects.toThrow("Read status could not be verified.");
    expect(clearRead).not.toHaveBeenCalled();
  });
});


describe("encrypted selection navigation", () => {
  it("puts only the server token in the browser href", async () => {
    apiFetch.mockResolvedValue(Response.json({ token: "dm1.opaque", kind: "conversation", ref: "internal-id" }));
    await expect(DirectMessagesService.routeHref({ idToken: "auth", conversationId: "internal-id" })).resolves.toBe("/one/messages?token=dm1.opaque");
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/route-token", expect.objectContaining({ method: "POST", body: JSON.stringify({ conversationId: "internal-id" }), cache: "no-store" }));
  });
});

describe("preflight sendMessage validation errors", () => {
  it("throws preflight DirectMessagesServiceRequestError for client validation failures without calling apiFetch", async () => {
    await expect(
      DirectMessagesService.sendMessage({
        idToken: "firebase-token",
        recipientPersonRef: "   ",
        content: "hello",
      }),
    ).rejects.toMatchObject({
      name: "DirectMessagesServiceRequestError",
      status: 400,
      code: "DIRECT_MESSAGE_VALIDATION_FAILED",
      preflight: true,
    });

    await expect(
      DirectMessagesService.sendMessage({
        idToken: "firebase-token",
        recipientPersonRef: "person-public-ref",
        content: "   ",
      }),
    ).rejects.toMatchObject({
      name: "DirectMessagesServiceRequestError",
      status: 422,
      code: "DIRECT_MESSAGE_VALIDATION_FAILED",
      preflight: true,
    });

    const badPngBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const badPng = new File([badPngBytes], "bad.png", { type: "image/png" });
    Object.defineProperty(badPng, "arrayBuffer", { value: async () => badPngBytes.buffer });
    const attachmentErr = await DirectMessagesService.sendMessage({
      idToken: "firebase-token",
      recipientPersonRef: "person-public-ref",
      content: "",
      attachment: badPng,
    }).catch((error: unknown) => error);
    expect(attachmentErr).toBeInstanceOf(DirectMessagesServiceRequestError);
    expect(attachmentErr).toMatchObject({
      status: 422,
      code: "DIRECT_MESSAGE_VALIDATION_FAILED",
      preflight: true,
    });

    const hugeFile = {
      name: "huge.pdf",
      type: "application/pdf",
      size: 5 * 1024 * 1024 + 1,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as File;
    await expect(
      DirectMessagesService.sendMessage({
        idToken: "firebase-token",
        recipientPersonRef: "person-public-ref",
        content: "",
        attachment: hugeFile,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "DIRECT_MESSAGE_VALIDATION_FAILED",
      preflight: true,
    });

    expect(apiFetch).not.toHaveBeenCalled();
  });

  it.each([1, 3981, 3982, 4000])("preserves attribution on a %i-character forwarded edit", async length => {
    const content = "x".repeat(length);
    const { id: messageId, conversationId } = conversation.latestMessage;
    apiFetch.mockImplementationOnce(async (_url, init) => {
      const wire = JSON.parse(init.body).content;
      expect(wire).toBe(FORWARDED_MESSAGE_PREFIX + content);
      return Response.json({ message: { ...conversation.latestMessage, content: wire } });
    });
    const edited = await DirectMessagesService.editMessage({
      idToken: "fixture", conversationId, messageId, content, forwarded: true,
    });
    expect(edited).toMatchObject({ content, forwarded: true });
  });

  it("rejects a 4001-character forwarded edit before sending", async () => {
    await expect(DirectMessagesService.editMessage({
      idToken: "fixture", conversationId: "chat", messageId: "msg",
      content: "x".repeat(4001), forwarded: true,
    })).rejects.toThrow(/characters/);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("encodes and unwraps forwarded message markers cleanly", async () => {
    const wire = FORWARDED_MESSAGE_PREFIX + "x".repeat(4000);
    apiFetch.mockResolvedValueOnce(
      Response.json({
        conversation: { ...conversation, latestMessage: { ...conversation.latestMessage, content: wire } },
        message: { ...conversation.latestMessage, senderIsViewer: true, content: wire },
      }),
    );
    const result = await DirectMessagesService.sendMessage({
      idToken: "firebase-token",
      recipientPersonRef: "person-public-ref",
      content: "x".repeat(4000),
      forwarded: true,
    });
    expect(apiFetch).toHaveBeenLastCalledWith(
      "/api/one/messages",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining(JSON.stringify(wire)),
      }),
    );
    expect(result.message.content).toBe("x".repeat(4000));
    expect(result.message.forwarded).toBe(true);
    expect(result.conversation.latestMessage?.content).toBe("x".repeat(4000));
    expect(result.conversation.latestMessage?.forwarded).toBe(true);
  });
});
