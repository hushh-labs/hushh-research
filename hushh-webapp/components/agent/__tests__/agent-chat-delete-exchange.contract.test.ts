// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { type AgentMessage, withTurnRunId } from "@/components/agent/workspace/agent-message-transforms";
import { exchangeIds, isNamedIn, pairedExchange, restoreMessages } from "@/lib/services/agent-chat-message-actions";

// Run the shipped callback at its service ports. The workspace cannot be mounted here.
const program = (() => {
  const text = readFileSync(resolve(process.cwd(), "components/agent/agent-chat-workspace.tsx"), "utf8");
  const file = ts.createSourceFile("workspace.tsx", text, ts.ScriptTarget.ES2022);
  const workspace = file.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === "AgentChatWorkspace");
  const found = workspace?.body?.statements.filter(ts.isVariableStatement).find((statement) =>
    statement.declarationList.declarations.some((item) => ts.isIdentifier(item.name) && item.name.text === "handleDeleteMessage"));
  if (!found) throw new Error("handleDeleteMessage moved");
  return ts.transpileModule(`${found.getText(file)}\nreturn handleDeleteMessage;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
})();

const message = (id: string, role: "user" | "assistant", extra: Partial<AgentMessage> = {}) =>
  ({ id, role, text: id, timestamp: "", ...extra }) as AgentMessage;

function screen(start: AgentMessage[], isStreaming = false) {
  const messagesRef = { current: start };
  const cards = { putBack: vi.fn(), forget: vi.fn(), abandon: vi.fn() };
  const deps = {
    isNamedIn, takeExchangeCardsRef: { current: vi.fn((): typeof cards | null => cards) },
    useCallback: <T,>(callback: T) => callback,
    messagesRef, isStreaming, pairedExchange, exchangeIds, restoreMessages,
    setMessages: (next: (current: AgentMessage[]) => AgentMessage[]) => { messagesRef.current = next(messagesRef.current); },
    setReplyTarget: vi.fn(),
    conversationIdRef: { current: "chat" as string | null },
    workspaceOwnerIdRef: { current: "owner" }, applicationOwnerId: "owner",
    vaultKeyRef: { current: "key" },
    deleteAgentChatMessage: vi.fn(async (_chat: string, _id: string, _options?: object) => ({ deleted: true, messageIds: [] as string[], invocationIds: [] as string[] })),
    chatMemory: { withdrawMessages: vi.fn(async () => undefined) },
    clearAgentChatHistoryCache: vi.fn(),
    toast: { error: vi.fn(), info: vi.fn() },
  };
  const remove = new Function(...Object.keys(deps), program)(...Object.values(deps)) as (id: string) => void;
  return { ...deps, cards, remove, shown: () => messagesRef.current.map((item) => item.id) };
}

const chat = () => [
  message("u1", "user"), message("a1", "assistant"),
  message("u2", "user"), message("a2", "assistant", { serverMessageId: "saved-a2" }),
];

describe("deleting a message in One chat", () => {
  it.each(["u2", "a2"])("removes both sides at once from %s, then everywhere on this device", async (id) => {
    const view = screen(chat());
    view.remove(id);
    expect(view.shown()).toEqual(["u1", "a1"]);
    await vi.waitFor(() => expect(view.clearAgentChatHistoryCache).toHaveBeenCalledWith("owner", { includeDevice: true }));
    expect(view.deleteAgentChatMessage).toHaveBeenCalledExactlyOnceWith("chat", "saved-a2", { vaultKey: "key", mayBeUnsaved: false });
    expect(view.chatMemory.withdrawMessages).toHaveBeenCalledWith("chat", ["u2", "a2"], expect.any(Array));
    expect(view.toast.info).not.toHaveBeenCalled();
  });

  it("also removes what the agent says belonged to the exchange", async () => {
    const view = screen([...chat(), message("card", "assistant", { serverMessageId: "saved-card" })]);
    view.deleteAgentChatMessage.mockResolvedValue({ deleted: true, messageIds: ["saved-u2", "saved-a2", "saved-card"], invocationIds: ["turn"] });
    view.remove("u2");
    await vi.waitFor(() => expect(view.shown()).toEqual(["u1", "a1"]));
    // It named a turn, so it removed everything there is. Its cards go with it.
    expect(view.cards.forget).toHaveBeenCalledExactlyOnceWith(expect.any(Set), true);
    expect([...view.cards.forget.mock.calls[0]![0]]).toEqual(expect.arrayContaining(["a2", "saved-card", "turn"]));
  });

  it("deletes nothing while one of its emails may already be scheduled", () => {
    const view = screen(chat());
    view.takeExchangeCardsRef.current.mockReturnValue(null);
    view.remove("u2");
    expect(view.shown()).toHaveLength(4);
    expect(view.deleteAgentChatMessage).not.toHaveBeenCalled();
  });

  it("never sends a second saved id based on adjacency across legacy deletions", async () => {
    const view = screen([message("u", "user", { serverMessageId: "old-u" }),
      message("a", "assistant", { serverMessageId: "other-a" })]);
    view.deleteAgentChatMessage.mockResolvedValue({ deleted: true, messageIds: ["old-u"], invocationIds: ["old"] });
    view.remove("u");
    await vi.waitFor(() => expect(view.clearAgentChatHistoryCache).toHaveBeenCalled());
    expect(view.deleteAgentChatMessage).toHaveBeenCalledOnce();
    expect(view.shown()).toEqual(["a"]);
  });

  it("uses the restored question id even if the next reply has a server id", async () => {
    const view = screen([message("u", "user", { restoredFromHistory: true }),
      message("a", "assistant", { restoredFromHistory: true, serverMessageId: "a" })]);
    view.deleteAgentChatMessage.mockResolvedValue({ deleted: true, messageIds: ["u", "a"], invocationIds: ["turn"] });
    view.remove("u");
    await vi.waitFor(() => expect(view.shown()).toEqual([]));
    expect(view.deleteAgentChatMessage.mock.calls.map(call => call[1])).toEqual(["u"]);
  });

  it("withdraws dependent rows and clears stale history even after a partial failure", async () => {
    const view = screen([message("u", "user", { turnRunIds: ["one", "two"] }),
      message("a", "assistant", { turnRunIds: ["one", "two"] }),
      message("extra", "assistant", { serverMessageId: "saved-card" })]);
    view.deleteAgentChatMessage.mockResolvedValueOnce({ deleted: true, messageIds: ["saved-card"], invocationIds: ["turn"] })
      .mockRejectedValueOnce(new Error("offline"));
    view.remove("a");
    await vi.waitFor(() => expect(view.toast.error).toHaveBeenCalledOnce());
    expect(view.clearAgentChatHistoryCache).toHaveBeenCalledOnce();
    expect(view.chatMemory.withdrawMessages).toHaveBeenCalledWith("chat", ["u", "a", "extra"], expect.any(Array));
    expect(view.shown()).toEqual([]);
    // Only what the agent named is deleted for good. The rest waits for the next read.
    expect(view.cards.forget).toHaveBeenCalledExactlyOnceWith(new Set(["one", "saved-card", "turn"]), false);
  });

  it("does not send another attempt under a different owner", async () => {
    const view = screen([message("u", "user", { turnRunIds: ["one", "two"] })]);
    view.remove("u");
    view.workspaceOwnerIdRef.current = "other";
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.deleteAgentChatMessage).toHaveBeenCalledOnce();
    expect(view.chatMemory.withdrawMessages).not.toHaveBeenCalled();
    expect(view.cards.abandon).toHaveBeenCalledOnce();
    expect(view.cards.forget).not.toHaveBeenCalled();
  });

  it("puts both sides back when the agent cannot delete", async () => {
    const view = screen(chat());
    view.deleteAgentChatMessage.mockRejectedValue(new Error("offline"));
    view.remove("a1");
    expect(view.shown()).toEqual(["u2", "a2"]);
    await vi.waitFor(() => expect(view.toast.error).toHaveBeenCalledOnce());
    expect(view.shown()).toEqual(["u1", "a1", "u2", "a2"]);
    expect(view.cards.putBack).toHaveBeenCalledOnce();
    expect(view.cards.forget).not.toHaveBeenCalled();
    expect(view.chatMemory.withdrawMessages).not.toHaveBeenCalled();
    expect(view.clearAgentChatHistoryCache).not.toHaveBeenCalled();
  });

  it("removes a failed reply in one tap, by the request each attempt sent", async () => {
    const failed = [message("u3", "user"), message("a3", "assistant", { status: "error", text: "" })];
    const sent = ["run-1", "run-2"].reduce((now, run) => withTurnRunId(now, "a3", run), [...chat(), ...failed]);
    const view = screen(sent);
    view.remove("a3");
    expect(view.shown()).toEqual(["u1", "a1", "u2", "a2"]);
    await vi.waitFor(() => expect(view.clearAgentChatHistoryCache).toHaveBeenCalled());
    expect(view.deleteAgentChatMessage.mock.calls.map((call) => call[1])).toEqual(["run-1", "run-2"]);
    expect(view.deleteAgentChatMessage.mock.calls[0]![2]).toMatchObject({ mayBeUnsaved: true });
  });

  it("does nothing to a reply still being written", () => {
    const view = screen([...chat(), message("u3", "user"), message("a3", "assistant", { status: "streaming" })], true);
    view.remove("u3");
    expect(view.shown()).toHaveLength(6);
    expect(view.deleteAgentChatMessage).not.toHaveBeenCalled();
  });

  it("says plainly that a memory already saved stays", async () => {
    const view = screen([message("u1", "user"), message("a1", "assistant", { memoryCapture: { phase: "saved", saved: true } })]);
    view.remove("a1");
    await vi.waitFor(() => expect(view.toast.info).toHaveBeenCalledWith(expect.stringContaining("stays until you remove it")));
  });
});

describe("withTurnRunId", () => {
  it("marks the reply and only the messages sent with it", () => {
    const marked = withTurnRunId([message("u1", "user"), message("msg-9-user-0", "user"), message("msg-9-user-1", "user"),
      message("a9", "assistant")], "a9", "run-9");
    expect(marked.map((item) => item.turnRunIds?.[0])).toEqual([undefined, "run-9", "run-9", "run-9"]);
  });
});
