// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";

const { ownerPodRequestMock, gmailKycMocks } = vi.hoisted(() => ({
  ownerPodRequestMock: vi.fn(),
  gmailKycMocks: {
    getPreference: vi.fn(),
    setPreference: vi.fn(),
    list: vi.fn(),
    scanStream: vi.fn(),
  },
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    ownerPodRequest: ownerPodRequestMock,
  },
}));

vi.mock("@/lib/services/gmail-information-requests-service", () => ({
  GmailInformationRequestsService: gmailKycMocks,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/lib/navigation/agent-navigation", () => ({
  navigateToAgentChat: vi.fn(),
}));

vi.mock("@/lib/agent/one-conversation-session", () => ({
  useOneConversationSession: (selector: (state: { createHandoff: () => void }) => unknown) =>
    selector({ createHandoff: vi.fn() }),
}));

import {
  buildReplyExcerpt,
  deleteAgentChatMessage,
  exchangeIds,
  isNamedIn,
  pairedExchange,
  possibleReply,
  replyIds,
  restoreMessages,
  formatReplyDraftText,
  saveChatCardAnswered,
} from "@/lib/services/agent-chat-message-actions";
import { isOwnerPodRoute } from "@/lib/services/pod-app-access";
import {
  rememberPrivateConnectorCustody,
  resetConnectorCustodyForTests,
} from "@/lib/one/connector-custody";
import { CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import GmailInformationRequestsSection from "@/components/gmail/gmail-information-requests-section";

describe("agent-chat-message-actions", () => {
  beforeEach(() => {
    ownerPodRequestMock.mockReset();
    gmailKycMocks.getPreference.mockReset();
    gmailKycMocks.list.mockReset();
    resetConnectorCustodyForTests();
    advanceVaultSessionEpoch();
    CacheService.getInstance().clear();
  });

  afterEach(() => {
    cleanup();
    resetConnectorCustodyForTests();
  });

  it("finds a reply by any of its names, and nothing by an empty one", () => {
    const named = new Set(["turn-1", "saved-a", ""]);
    expect(isNamedIn(named, [null, "other", "saved-a"])).toBe(true);
    // A row without a saved id is called after its turn.
    expect(isNamedIn(named, ["turn-1:2"])).toBe(true);
    expect(isNamedIn(named, ["turn-10:2", "saved-ab", "", ":2", undefined])).toBe(false);
    expect(replyIds({ id: "a", role: "assistant", serverMessageId: "saved-a", turnRunIds: ["first", "second"] }))
      .toEqual(["a", "saved-a", "second"]);
  });

  it("names the reply a lone question may own, and nothing for a pair or a reply", () => {
    const question = { id: "u", role: "user" as const };
    const notice = { id: "n", role: "assistant" as const, ephemeral: true };
    const answer = { id: "a", role: "assistant" as const };
    expect(possibleReply([question, notice, answer], [question])).toEqual([answer]);
    expect(possibleReply([question, { ...question, id: "u2" }, answer], [question])).toEqual([]);
    expect(possibleReply([question, answer], [question, answer])).toEqual([]);
    expect(possibleReply([answer, { ...answer, id: "a2" }], [answer])).toEqual([]);
  });

  it("calls the Private Pod per-message DELETE endpoint and validates receipt", async () => {
    ownerPodRequestMock.mockResolvedValueOnce(
      Response.json({
        conversation_id: "conv_42", message_id: "msg_7", deleted: true, deleted_message_ids: ["msg_6", "msg_7"],
        deleted_invocation_ids: ["turn_3", 4, ""],
      }, { status: 200 }),
    );

    const result = await deleteAgentChatMessage("conv_42", "msg_7");
    expect(result).toEqual({ deleted: true, messageIds: ["msg_6", "msg_7"], invocationIds: ["turn_3", ""] });
    expect(ownerPodRequestMock).toHaveBeenCalledWith(
      "agent-chat/conversations/conv_42/messages/msg_7",
      { method: "DELETE" },
    );
  });

  it("sends the chat key, and reads an older agent's shorter receipt", async () => {
    ownerPodRequestMock.mockResolvedValueOnce(Response.json({ deleted: true }));
    expect(await deleteAgentChatMessage("conv_42", "msg_7", { vaultKey: "ab".repeat(32) }))
      .toEqual({ deleted: true, messageIds: [], invocationIds: [] });
    const sent = ownerPodRequestMock.mock.calls[0]![1] as { headers?: Record<string, string> };
    expect(Object.keys(sent.headers ?? {})).toHaveLength(1);
  });

  it("treats a failed reply the agent never saved as already deleted", async () => {
    ownerPodRequestMock.mockImplementation(async () => Response.json({ detail: "Conversation not found." }, { status: 404 }));
    expect(await deleteAgentChatMessage("conv_1", "run_1", { mayBeUnsaved: true }))
      .toEqual({ deleted: true, messageIds: [], invocationIds: [] });
    await expect(deleteAgentChatMessage("conv_1", "run_1")).rejects.toThrow("Conversation not found.");
  });

  describe("whole exchanges", () => {
    const chat = [
      { id: "u1", role: "user" as const }, { id: "a1", role: "assistant" as const },
      { id: "u2", role: "user" as const, turnRunIds: ["run-2"] }, { id: "n", role: "assistant" as const, ephemeral: true },
      { id: "a2", role: "assistant" as const, serverMessageId: "saved-a2", turnRunIds: ["run-2"] },
      { id: "u3", role: "user" as const },
    ];
    const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id);

    it("pairs either side with the other", () => {
      expect(ids(pairedExchange(chat, "u2"))).toEqual(["u2", "n", "a2"]);
      expect(ids(pairedExchange(chat, "saved-a2"))).toEqual(["u2", "n", "a2"]);
      expect(ids(pairedExchange(chat, "u3"))).toEqual(["u3"]);
      expect(pairedExchange(chat, "missing")).toEqual([]);
    });

    it("keeps messages that were sent together with their one reply", () => {
      const together = [{ id: "u0", role: "user" as const },
        ...["q1", "q2"].map((id) => ({ id, role: "user" as const, turnRunIds: ["run-9"] })),
        { id: "a9", role: "assistant" as const, turnRunIds: ["run-9"] }];
      expect(ids(pairedExchange(together, "a9"))).toEqual(["q1", "q2", "a9"]);
      expect(ids(pairedExchange(together, "q1"))).toEqual(["q1", "q2", "a9"]);
    });

    it("names a turn by ids the agent saved, not by the id on screen", () => {
      expect(exchangeIds(pairedExchange(chat, "u2"))).toEqual(["saved-a2", "run-2"]);
      expect(exchangeIds(pairedExchange(chat, "u1"))).toEqual(["u1"]);
    });

    it("puts messages back in place around anything that arrived meanwhile", () => {
      const removed = pairedExchange(chat, "u2");
      const now = [...chat.filter((item) => !removed.includes(item)), { id: "new", role: "assistant" as const }];
      expect(ids(restoreMessages(now, chat, removed))).toEqual(["u1", "a1", "u2", "n", "a2", "u3", "new"]);
    });
  });

  it("rejects empty ids and surfaces pod failure responses cleanly", async () => {
    await expect(deleteAgentChatMessage("", "msg_1")).rejects.toThrow(/required/i);
    await expect(deleteAgentChatMessage("conv_1", "   ")).rejects.toThrow(/required/i);

    ownerPodRequestMock.mockResolvedValueOnce(
      Response.json({ detail: "Conversation not found." }, { status: 404 }),
    );
    await expect(deleteAgentChatMessage("conv_missing", "msg_1")).rejects.toThrow(
      "Conversation not found.",
    );
  });

  it("admits per-message delete routes in pod-app-access and rejects path traversal", () => {
    expect(isOwnerPodRoute("agent-chat/conversations/conv_42/messages/msg_7.v1")).toBe(true);
    expect(isOwnerPodRoute("agent-chat/conversations/conv_42/messages/bad/path")).toBe(false);
    expect(isOwnerPodRoute("agent-chat/conversations/conv_42/messages/")).toBe(false);
  });

  it("saves an answered card by id, tries a dropped connection once more, and accepts an older agent", async () => {
    const path = "agent-chat/conversations/conv_42/answered-cards/card-1";
    expect(isOwnerPodRoute(path)).toBe(true);
    expect(isOwnerPodRoute(`${path}/more`)).toBe(false);
    expect(isOwnerPodRoute("agent-chat/conversations/conv_42/answered-cards/")).toBe(false);

    ownerPodRequestMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await saveChatCardAnswered("conv_42", "card-1");
    expect(ownerPodRequestMock.mock.calls).toEqual([[path, { method: "PUT" }], [path, { method: "PUT" }]]);

    ownerPodRequestMock.mockReset().mockResolvedValue(Response.json({}, { status: 404 }));
    await saveChatCardAnswered("conv_42", "card-1");
    await saveChatCardAnswered("conv_42", "../messages/msg_1");
    expect(ownerPodRequestMock).toHaveBeenCalledOnce();
  });

  it("formats reply excerpts and preserves existing draft text", () => {
    expect(buildReplyExcerpt("  Line one\n\nLine two  ")).toBe("Line one Line two");
    expect(buildReplyExcerpt("a".repeat(30), 10)).toBe("aaaaaaaaa…");

    expect(
      formatReplyDraftText(
        { role: "assistant", text: "Your flight departs at 4:15 PM." },
        "Please add that to my calendar.",
      ),
    ).toBe("> One: Your flight departs at 4:15 PM.\n\nPlease add that to my calendar.");

    expect(
      formatReplyDraftText(
        { role: "user", text: "Check my open invoices" },
        "Include April too",
      ),
    ).toBe("> You: Check my open invoices\n\nInclude April too");
  });

  it("suppresses hub-only Gmail information request fetches on Private Pod custody", async () => {
    rememberPrivateConnectorCustody("pod-owner");

    const { container } = render(
      createElement(GmailInformationRequestsSection, {
        userId: "pod-owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    await waitFor(() => {
      expect(container.innerHTML).toBe("");
    });
    expect(gmailKycMocks.getPreference).not.toHaveBeenCalled();
    expect(gmailKycMocks.list).not.toHaveBeenCalled();
  });
});
