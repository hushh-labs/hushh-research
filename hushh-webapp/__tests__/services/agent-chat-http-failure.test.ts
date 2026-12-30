/**
 * QA (UAT, 15 to 18 Dec): a private agent that was not ready yet answered with a
 * gateway 503 and no structured body, and One showed the raw text
 * "Agent chat request failed (503)". A failed chat request must show one plain
 * cause and a next step, never a status code, request id or server text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockTransport = vi.hoisted(() => ({
  runAgent: vi.fn(),
  addMessage: vi.fn(),
  setMessages: vi.fn(),
  nativeMode: false,
  outcome: "success" as "success" | "interrupt",
  emitEvents: null as null | ((subscriber: Record<string, (input: any) => void>) => void),
  aborted: false,
  failWith: null as null | Error,
  endWithoutTerminal: false,
  hangAfterBodyEof: false,
  readBody: false,
}));

vi.mock("@ag-ui/client", async () => {
  const actual = await vi.importActual<typeof import("@ag-ui/client")>("@ag-ui/client");
  const { mockAgentHttpTransport } = await import("../lib/chat/mock-agent-http-transport");
  return { HttpAgent: mockAgentHttpTransport(actual, mockTransport) };
});
vi.mock("@/lib/observability/product-activity-client", () => ({
  captureProductAttempt: vi.fn(() => ({ started: vi.fn(), settled: vi.fn() })),
}));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  subscribeDurableOwnerReset: () => () => undefined,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: vi.fn().mockResolvedValue({ hostingMode: "byoc" }),
    apiFetch: vi.fn(),
    apiFetchStream: vi.fn(),
    agentChatRequest: vi.fn(),
    ownerPodRequest: vi.fn(),
    listAgentChatConversations: vi.fn(),
    getAgentChatHistory: vi.fn(),
    searchAgentChatHistory: vi.fn(),
    renameAgentChatConversation: vi.fn(),
    deleteAgentChatConversation: vi.fn(),
    clearMainAgentChatConversation: vi.fn(),
  },
}));

import {
  agentChatHttpFailureCause,
  chatClearMainFailureCause,
  clearMainAgentChatConversation,
  createQueuedInputPorts,
  getAgentChatHistory,
  listAgentChatConversations,
  renameAgentChatConversation,
  setAgentChatFeedback,
  streamAgentChat,
} from "@/lib/services/agent-chat-client";
import { isOwnerPodRoute } from "@/lib/services/pod-app-access";
import { ownerPodTurnRecoveryAction } from "@/lib/agent/owner-pod-turn-errors";
import { ApiService } from "@/lib/services/api-service";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const VAULT_KEY = "0f".repeat(32);
const NOT_READY =
  "Agent One isn't ready to chat yet. Try again in a moment. If this keeps happening, open Hosting in Profile.";
const RAW = /Agent chat request failed|\(\d{3}\)|\b50[234]\b|req-qa-503|upstream|nginx/i;

/** A gateway answer from an unready container: HTML, no structured body. */
function gatewayResponse(status: number): Response {
  return new Response("<html><body>503 Service Unavailable upstream nginx</body></html>", {
    status,
    headers: { "content-type": "text/html", "x-request-id": "req-qa-503" },
  });
}

type Surface = { name: string; call: () => Promise<unknown>; mock: () => ReturnType<typeof vi.fn> };

const surfaces: Surface[] = [
  {
    name: "chat list",
    mock: () => vi.mocked(ApiService.listAgentChatConversations) as unknown as ReturnType<typeof vi.fn>,
    call: () => listAgentChatConversations({ userId: "user-1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }),
  },
  {
    name: "chat history",
    mock: () => vi.mocked(ApiService.getAgentChatHistory) as unknown as ReturnType<typeof vi.fn>,
    call: () => getAgentChatHistory({ conversationId: "c1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }),
  },
  {
    name: "chat rename",
    mock: () => vi.mocked(ApiService.renameAgentChatConversation) as unknown as ReturnType<typeof vi.fn>,
    call: () => renameAgentChatConversation({ conversationId: "c1", title: "Trip", vaultOwnerToken: "t", vaultKey: VAULT_KEY }),
  },
  {
    name: "answer feedback",
    mock: () => vi.mocked(ApiService.agentChatRequest) as unknown as ReturnType<typeof vi.fn>,
    call: () => setAgentChatFeedback({ conversationId: "c1", messageId: "m1", rating: "up", vaultOwnerToken: "t" }),
  },
  {
    name: "message sent during a running turn",
    mock: () => vi.mocked(ApiService.agentChatRequest) as unknown as ReturnType<typeof vi.fn>,
    call: () => createQueuedInputPorts(() => "t").enqueue("c1", "client-1", "Also check Friday"),
  },
];

async function failureMessage(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the request to fail");
}

describe("agent chat request failures without a structured body", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    vi.mocked(ApiService.listAgentChatConversations).mockReset();
    vi.mocked(ApiService.getAgentChatHistory).mockReset();
    vi.mocked(ApiService.renameAgentChatConversation).mockReset();
    vi.mocked(ApiService.agentChatRequest).mockReset();
  });

  for (const surface of surfaces) {
    for (const status of [502, 503, 504]) {
      it(`${surface.name}: a gateway ${status} says the agent is not ready, with no status code`, async () => {
        surface.mock().mockResolvedValue(gatewayResponse(status));
        const message = await failureMessage(surface.call);
        expect(message).toBe(NOT_READY);
        expect(message).not.toMatch(RAW);
      });
    }
  }

  it("keeps the status and request id for diagnosis in a console warning only", async () => {
    vi.mocked(ApiService.listAgentChatConversations).mockResolvedValue(gatewayResponse(503));
    await failureMessage(() =>
      listAgentChatConversations({ userId: "user-1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }));
    expect(warn).toHaveBeenCalledWith(
      "[one-chat] agent chat request failed",
      { status: 503, requestId: "req-qa-503" },
    );
  });

  it("routes the not-ready sentence to the Hosting recovery action", () => {
    expect(ownerPodTurnRecoveryAction(agentChatHttpFailureCause(503))).toBe("hosting");
  });

  it.each([
    [401, "Your session expired. Unlock again, then try again."],
    [403, "Your session expired. Unlock again, then try again."],
    [429, "One is temporarily at capacity. Please try again in a moment."],
    [500, "Your private agent did not answer. Try again in a moment."],
    [507, "Your private agent did not answer. Try again in a moment."],
    [404, "Something went wrong. Try again."],
    [0, "One could not be reached. Check your internet connection, then try again."],
  ])("maps a bodiless %i to one plain cause", async (status, expected) => {
    expect(agentChatHttpFailureCause(status)).toBe(expected);
    if (status === 0) return;
    vi.mocked(ApiService.listAgentChatConversations).mockResolvedValue(
      new Response("Internal detail: pool exhausted at db-7", { status }),
    );
    const message = await failureMessage(() =>
      listAgentChatConversations({ userId: "user-1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }));
    expect(message).toBe(expected);
    expect(message).not.toMatch(/\d{3}|pool exhausted|db-7/);
  });

  describe("negative control: a structured server error keeps its own safe mapping", () => {
    it("a 503 with a known code shows that code's sentence, not the gateway sentence", async () => {
      vi.mocked(ApiService.listAgentChatConversations).mockResolvedValue(
        Response.json(
          { detail: { code: "DATABASE_UNAVAILABLE", message: "pool exhausted at db-7" } },
          { status: 503 },
        ),
      );
      const message = await failureMessage(() =>
        listAgentChatConversations({ userId: "user-1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }));
      expect(message).toBe("One's conversation history is temporarily unavailable. Please try again.");
      expect(warn).not.toHaveBeenCalled();
    });

    it("a coded pod refusal keeps its existing sentence", async () => {
      vi.mocked(ApiService.agentChatRequest).mockResolvedValue(
        Response.json({ detail: { code: "POD_CHAT_BUSY", message: "worker 3 busy" } }, { status: 503 }),
      );
      const message = await failureMessage(() =>
        setAgentChatFeedback({ conversationId: "c1", messageId: "m1", rating: "up", vaultOwnerToken: "t" }));
      expect(message).toBe("Agent One is finishing active work. Try again shortly.");
    });

    it("unknown structured server text is never shown", async () => {
      vi.mocked(ApiService.listAgentChatConversations).mockResolvedValue(
        Response.json({ detail: "SELECT * FROM chats WHERE owner = 'u1'" }, { status: 500 }),
      );
      const message = await failureMessage(() =>
        listAgentChatConversations({ userId: "user-1", vaultOwnerToken: "t", vaultKey: VAULT_KEY }));
      expect(message).toBe("One couldn't complete that response. Please try again.");
    });
  });
});

describe("sending a chat turn to an agent that is not ready", () => {
  beforeEach(() => {
    publishValidatedAuthSessionOwner("user-1");
  });

  afterEach(() => {
    mockTransport.failWith = null;
    publishValidatedAuthSessionOwner(null);
  });

  async function sendFailure(error: Error): Promise<{ thrown: string; shown: string[] }> {
    const onError = vi.fn();
    mockTransport.failWith = error;
    let thrown = "";
    try {
      await streamAgentChat({
        vaultKey: VAULT_KEY, userId: "user-1", message: "Hello",
        vaultOwnerToken: "owner-token", handlers: { onError },
      });
    } catch (caught) {
      thrown = caught instanceof Error ? caught.message : String(caught);
    }
    return { thrown, shown: onError.mock.calls.map(([text]) => String(text)) };
  }

  it("a gateway 503 on send shows the not-ready sentence", async () => {
    const { thrown, shown } = await sendFailure(
      Object.assign(new Error("HTTP 503: <html>upstream nginx</html>"), { status: 503 }),
    );
    expect(thrown).toBe(NOT_READY);
    expect(shown).toEqual([NOT_READY]);
  });

  it("negative control: a 400 on send keeps the generic sentence", async () => {
    const { thrown } = await sendFailure(
      Object.assign(new Error("HTTP 400: bad field"), { status: 400 }),
    );
    expect(thrown).toBe("One couldn't complete that response. Please try again.");
  });

  it("negative control: a coded refusal on a 503 keeps its own sentence", async () => {
    const { thrown } = await sendFailure(
      Object.assign(new Error("private transport detail"), { status: 503, code: "POD_CHAT_UPDATING" }),
    );
    expect(thrown).toBe("Agent One is updating. Check Agent updates in Profile before trying again.");
  });
});

describe("clearing the verified Main chat via POST /conversations/{id}/clear", () => {
  afterEach(() => {
    vi.mocked(ApiService.clearMainAgentChatConversation).mockReset();
  });

  it("allows the private pod /clear route in the owner pod allowlist", () => {
    expect(isOwnerPodRoute("agent-chat/conversations/conv_main_123/clear")).toBe(true);
    expect(isOwnerPodRoute("agent-chat/conversations/conv_main_123/clear/extra")).toBe(false);
  });

  it("returns the verified receipt and preserves the same Main conversation id", async () => {
    vi.mocked(ApiService.clearMainAgentChatConversation).mockResolvedValueOnce(
      Response.json({
        conversation_id: "conv_main_123",
        cleared: true,
        is_main_chat: true,
        title: "One",
        message_count: 0,
        updated_at: 1766000000,
      }),
    );
    const receipt = await clearMainAgentChatConversation({
      conversationId: "conv_main_123",
      vaultOwnerToken: "t",
      vaultKey: VAULT_KEY,
    });
    expect(receipt).toEqual({
      conversation_id: "conv_main_123",
      cleared: true,
      is_main_chat: true,
      title: "One",
      message_count: 0,
      updated_at: 1766000000,
    });
  });

  it("never treats a 404 from an older pod release as cleared", async () => {
    vi.mocked(ApiService.clearMainAgentChatConversation).mockResolvedValueOnce(
      Response.json({ detail: "Not Found" }, { status: 404 }),
    );
    let caught: unknown = null;
    try {
      await clearMainAgentChatConversation({
        conversationId: "conv_main_123",
        vaultOwnerToken: "t",
        vaultKey: VAULT_KEY,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    expect(chatClearMainFailureCause(caught)).toContain("not available on this agent yet");
  });

  it("maps 409 POD_CHAT_BUSY and 409 CHAT_IDENTITY_PROTECTED to plain sentences", async () => {
    vi.mocked(ApiService.clearMainAgentChatConversation).mockResolvedValueOnce(
      Response.json({ detail: { code: "POD_CHAT_BUSY" } }, { status: 409 }),
    );
    let busyError: unknown = null;
    try {
      await clearMainAgentChatConversation({
        conversationId: "conv_main_123",
        vaultOwnerToken: "t",
        vaultKey: VAULT_KEY,
      });
    } catch (error) {
      busyError = error;
    }
    expect(chatClearMainFailureCause(busyError)).toBe(
      "One is still replying. Try again when it finishes.",
    );

    vi.mocked(ApiService.clearMainAgentChatConversation).mockResolvedValueOnce(
      Response.json({ detail: { code: "CHAT_IDENTITY_PROTECTED" } }, { status: 409 }),
    );
    let protectedError: unknown = null;
    try {
      await clearMainAgentChatConversation({
        conversationId: "conv_main_123",
        vaultOwnerToken: "t",
        vaultKey: VAULT_KEY,
      });
    } catch (error) {
      protectedError = error;
    }
    expect(chatClearMainFailureCause(protectedError)).toBe(
      "This chat is protected and cannot be cleared.",
    );
  });

  it("says what to do when a turn was refused before it started", async () => {
    const { formatAgentChatErrorMessage } = await import("@/lib/services/agent-chat-client");
    const refused = (code: string) => `HTTP 429: {"detail":{"code":"${code}","message":"server text"}}`;

    expect(formatAgentChatErrorMessage(refused("CHAT_RATE_LIMITED"))).toBe(
      "Too many messages at once. Try again in a minute.",
    );
    expect(formatAgentChatErrorMessage("server text", "CHAT_UNAVAILABLE")).toBe(
      "One isn't responding. Try again in a moment.",
    );
  });
});
