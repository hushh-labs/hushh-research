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

  it("calls the Private Pod per-message DELETE endpoint and validates receipt", async () => {
    ownerPodRequestMock.mockResolvedValueOnce(
      Response.json({ conversation_id: "conv_42", message_id: "msg_7", deleted: true }, { status: 200 }),
    );

    const result = await deleteAgentChatMessage("conv_42", "msg_7");
    expect(result).toEqual({ deleted: true });
    expect(ownerPodRequestMock).toHaveBeenCalledWith(
      "agent-chat/conversations/conv_42/messages/msg_7",
      { method: "DELETE" },
    );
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
