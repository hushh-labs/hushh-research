import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { Activity } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { clearActiveAgentTurnSession, setActiveAgentTurnSession } from "@/lib/agent/active-agent-turn-session";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { ConnectionsService } from "@/lib/services/connections-service";
import * as history from "@/lib/agent/agent-chat-history-cache";
import { dispatchAgentChatHistoryInvalidated } from "@/lib/agent/agent-chat-history-events";
import * as drive from "@/lib/agent/drive-oauth-chat-recovery";
import {
  clearInAppChatSelection,
  isInAppNewChatSelected,
  rememberInAppChat,
  rememberInAppNewChat,
  selectedInAppChat,
} from "@/lib/agent/in-app-chat-selection";
import { hasRetainedNewChat, useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import * as keptDraft from "@/lib/chat/kept-email-draft";
import { EmailDeliveryError, EmailDeliveryService } from "@/lib/services/email-delivery-service";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import * as navigation from "next/navigation";

const main = { id: "main", is_main_chat: true, title: "One", status: "active", message_count: 1 };
const side = { ...main, id: "side", is_main_chat: false, title: "Side chat" };
function transcript(id: string) {
  return Response.json({ conversation_id: id, messages: [
    { id: "answer-" + id, role: "assistant", status: "complete", conversation_id: id, content: "Saved answer from " + id },
  ] });
}
/** The editor is on screen a moment before its words are. */
const showsKeptWords = () => waitFor(() =>
  expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Kept words"));
function workspace() {
  return <AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
    <AgentChatWorkspace retainedCanonicalRoot />
  </AgentDockProvider>;
}

beforeEach(() => {
  resetCalendarChatFixture();
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: [side, main] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    transcript(conversationId));
});
afterEach(() => {
  cleanup();
  keptDraft.dropKeptEmailDraft("owner", "main");
  window.sessionStorage.clear();
  vi.restoreAllMocks();
  publishValidatedAuthSessionPrincipal(null);
});

it("falls back from a missing selection to Main without invalidating encrypted history", async () => {
  const clear = vi.spyOn(history, "clearAgentChatHistoryCache");
  rememberInAppChat("owner", "gone");
  rememberInAppChat("other", "unrelated");
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    conversationId === "gone" ? Response.json({}, { status: 404 }) : transcript(conversationId));
  render(workspace());
  await screen.findByText("Saved answer from main");
  expect(vi.mocked(ApiService.getAgentChatHistory).mock.calls.some(([args]) => args.conversationId === "gone")).toBe(true);
  expect(selectedInAppChat("owner")).toBeNull();
  expect(selectedInAppChat("other")).toBe("unrelated");
  expect(clear).not.toHaveBeenCalled();
  expect(history.peekAgentChatHistoryCache("owner")?.conversations.map(row => row.id)).toContain("side");
  expect(screen.queryByRole("group", { name: "Suggestions" })).toBeNull();
});

it("preserves a selected pointer on a transient failure", async () => {
  rememberInAppChat("owner", "side");
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    conversationId === "side" ? Response.json({}, { status: 503 }) : transcript(conversationId));
  render(workspace());
  await screen.findByRole("button", { name: "Retry conversation" });
  expect(selectedInAppChat("owner")).toBe("side");
});

// Guards that the saved chat opens after sign-in: a waiting request clears the history cache mid-load.
it.each(["list", "transcript"])("reads the chat again when a consent change lands during the %s", async (stage) => {
  let invalidated = false;
  const invalidateOnce = (at: string) => {
    if (at !== stage || invalidated) return;
    invalidated = true;
    dispatchAgentChatHistoryInvalidated("owner");
  };
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    invalidateOnce("list");
    return Response.json({ conversations: [side, main] });
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    invalidateOnce("transcript");
    return transcript(conversationId);
  });
  render(workspace());
  await screen.findByText("Saved answer from main");
  expect(invalidated).toBe(true);
  expect(screen.queryByRole("button", { name: "Retry conversation" })).toBeNull();
  expect(screen.queryByRole("status", { name: /Opening conversation/i })).toBeNull();
});

it("skips Drive inspection without a return and shows loading until Main resolves", async () => {
  const take = vi.spyOn(drive, "takeDriveChatRecovery").mockImplementation(() => new Promise(() => {}));
  let finish!: (value: Response) => void;
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(workspace());
  await waitFor(() => expect(finish).toBeDefined());
  expect(take).not.toHaveBeenCalled();
  expect(screen.getByRole("status", { name: /Opening conversation/i })).toBeVisible();
  expect(screen.queryByRole("group", { name: "Suggestions" })).toBeNull();
  await act(async () => finish(transcript("main")));
  await screen.findByText("Saved answer from main");
  expect(screen.queryByRole("status", { name: /Opening conversation/i })).toBeNull();
});

// Guards the owner's rule: a connection request shows in Feed and Connect, never in chat.
it.each([200, 503])("never shows a waiting connection request, and says the chat is loading, then after a %s", async (status) => {
  const requests = vi.spyOn(ConnectionsService, "listRequests").mockResolvedValue([
    { id: "invite", status: "pending", counterpartDisplayName: "Maya" },
  ] as unknown as Awaited<ReturnType<typeof ConnectionsService.listRequests>>);
  let finish!: () => void;
  const answered = new Promise<void>(resolve => { finish = resolve; });
  const load = vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    await answered;
    return status === 200 ? transcript(conversationId) : Response.json({}, { status });
  });
  render(workspace());
  await waitFor(() => expect(load).toHaveBeenCalled());
  expect(screen.getByRole("status", { name: /Opening conversation/i })).toBeVisible();

  await act(async () => finish());
  if (status !== 200) {
    const retry = await screen.findByRole("button", { name: "Retry conversation" });
    load.mockImplementation(async ({ conversationId }) => transcript(conversationId));
    fireEvent.click(retry);
  }
  await screen.findByText("Saved answer from main");
  expect(screen.queryByText(/wants to connect/)).toBeNull();
  expect(requests).not.toHaveBeenCalled();
  expect(screen.queryByRole("status", { name: /Opening conversation/i })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry conversation" })).toBeNull();
});

it("opens the Mail review over Main and leaves no explicit New chat on return", async () => {
  useOneConversationSession.getState().createHandoff({ reason: "user_requested", mailCompose: {
    intent: "compose", ownerId: "owner", accountKey: "google-sub-1", accountEmail: "owner@example.com",
    expectedAccount: "google-sub-1",
  } });
  const view = render(workspace());
  await screen.findByTestId("one-email-draft-message");
  expect(screen.getByText("Saved answer from main")).toBeInTheDocument();
  expect(hasRetainedNewChat("owner")).toBe(false);
  view.unmount();
  render(workspace());
  await screen.findByText("Saved answer from main");
});

it("keeps an explicit New chat across retained tab round trips, subagent remounts, and reload until switching back to One", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const retainedTree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}>{workspace()}</Activity>
  );
  const view = render(retainedTree(true));
  await screen.findByText("Saved answer from main");
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
  await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Retained tab round trip (/ -> /one/feed -> /) must stay on New chat.
  path.mockReturnValue("/one/feed");
  view.rerender(retainedTree(false));
  path.mockReturnValue("/");
  view.rerender(retainedTree(true));
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Full subagent unmount/remount (/ -> /one/location -> /) must stay on New chat.
  view.unmount();
  const remounted = render(workspace());
  await waitFor(() => expect(ApiService.listAgentChatConversations).toHaveBeenCalled());
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Full page refresh (RAM cache + in-memory session wiped, sessionStorage kept) stays on New chat.
  remounted.unmount();
  const storedKey = Object.keys(window.sessionStorage).find((key) => window.sessionStorage.getItem(key) === "__new__")!;
  expect(storedKey).toBeTruthy();
  clearInAppChatSelection();
  window.sessionStorage.setItem(storedKey, "__new__");
  history.evictInMemoryAgentChatHistoryForTests("owner");
  useOneConversationSession.getState().clearPrivatePayloads();

  render(workspace());
  await waitFor(() => expect(isInAppNewChatSelected("owner")).toBe(true));
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Explicitly choosing pinned Main ("One") exits New chat and opens Main.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^One\b/ }));
  await screen.findByText("Saved answer from main");
  expect(isInAppNewChatSelected("owner")).toBe(false);
  expect(hasRetainedNewChat("owner")).toBe(false);
});

it("recovers the owner's draft on Main when a Drive return references a missing chat before list hydration", async () => {
  vi.spyOn(drive, "hasPendingDriveChatRecovery").mockReturnValue(true);
  const take = vi.spyOn(drive, "takeDriveChatRecovery").mockResolvedValue({
    conversationId: "missing", input: "Unsent work", attachment: null, composerExpanded: false,
    drawerOpen: false, drawerMode: "chats", scrollTop: 0,
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    conversationId === "missing" ? Response.json({}, { status: 404 }) : transcript(conversationId));
  const clear = vi.spyOn(history, "clearAgentChatHistoryCache");
  render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("Unsent work"));
  expect(take).toHaveBeenCalledTimes(1);
  expect(clear).not.toHaveBeenCalled();
});

it("routes a Feed update to Main once, without replacing the existing transcript", async () => {
  const { armFeedAttention, FEED_ATTENTION_LABEL } = await import("@/lib/agent/feed-attention");
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
    new Response('data: {"type":"RUN_FINISHED","threadId":"main","runId":"update"}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }));
  armFeedAttention("owner", "372");
  render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(stream.mock.calls[0]?.[1]?.body))).toMatchObject({
    threadId: "main", forwardedProps: { mainChat: true, feedAttention: { itemId: "372" } },
  });
  expect(screen.getAllByText(FEED_ATTENTION_LABEL)).toHaveLength(1);
  expect(hasRetainedNewChat("owner")).toBe(false);
});

it("keeps the active latest or old chat across retained tab switches, subagent remounts, and full reload", async () => {
  const mainId = "11111111-1111-4111-8111-111111111111";
  const oldChat1 = "22222222-2222-4222-8222-222222222222";
  const oldChat2 = "33333333-3333-4333-8333-333333333333";
  const latestNewChat = "44444444-4444-4444-8444-444444444444";
  const rows = [
    { ...main, id: latestNewChat, is_main_chat: false, title: "Latest new chat" },
    { ...main, id: oldChat2, is_main_chat: false, title: "Older chat two" },
    { ...main, id: oldChat1, is_main_chat: false, title: "Older chat one" },
    { ...main, id: mainId, is_main_chat: true, title: "One" },
  ];
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: rows }));
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const retainedTree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}>{workspace()}</Activity>
  );

  const view = render(retainedTree(true));
  await screen.findByText(`Saved answer from ${mainId}`);

  // Switch to the latest new chat.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Latest new chat/ }));
  await screen.findByText(`Saved answer from ${latestNewChat}`);
  expect(selectedInAppChat("owner")).toBe(latestNewChat);

  // Navigate to a retained tab (/one/feed) and return to /: latest new chat MUST stay active.
  path.mockReturnValue("/one/feed");
  view.rerender(retainedTree(false));
  path.mockReturnValue("/");
  view.rerender(retainedTree(true));
  expect(screen.getByText(`Saved answer from ${latestNewChat}`)).toBeVisible();
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChat1}`)).toBeNull();

  // Navigate to a subagent route (unmount) and return to /: latest new chat MUST stay active.
  view.unmount();
  const afterSubagent = render(workspace());
  expect(await screen.findByText(`Saved answer from ${latestNewChat}`)).toBeVisible();
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();

  // Switch to an older chat session and simulate a full browser refresh.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Older chat one/ }));
  await screen.findByText(`Saved answer from ${oldChat1}`);
  expect(selectedInAppChat("owner")).toBe(oldChat1);

  afterSubagent.unmount();
  const storedKey = Object.keys(window.sessionStorage).find((key) => window.sessionStorage.getItem(key) === oldChat1)!;
  expect(storedKey).toBeTruthy();
  clearInAppChatSelection();
  window.sessionStorage.setItem(storedKey, oldChat1);
  history.evictInMemoryAgentChatHistoryForTests("owner");
  useOneConversationSession.getState().clearPrivatePayloads();

  render(workspace());
  expect(await screen.findByText(`Saved answer from ${oldChat1}`)).toBeVisible();
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${latestNewChat}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChat2}`)).toBeNull();
  expect(selectedInAppChat("owner")).toBe(oldChat1);
});

it("preserves both an active older chat and an explicit New chat across vault lock and unlock", async () => {
  const oldChatId = "55555555-5555-4555-8555-555555555555";
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: [{ ...side, id: oldChatId, title: "Older tax thread" }, main] }));
  const view = render(workspace());
  await screen.findByText("Saved answer from main");

  // Select older chat, lock vault, unlock vault -> stays on older chat.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Older tax thread/ }));
  await screen.findByText(`Saved answer from ${oldChatId}`);

  act(() => setLocked(true));
  view.rerender(workspace());
  expect(screen.queryByText(`Saved answer from ${oldChatId}`)).toBeNull();

  act(() => setLocked(false));
  view.rerender(workspace());
  await screen.findByText(`Saved answer from ${oldChatId}`);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Switch to explicit New chat, lock vault, unlock vault -> stays on New chat.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
  await waitFor(() => expect(isInAppNewChatSelected("owner")).toBe(true));

  act(() => setLocked(true));
  view.rerender(workspace());
  act(() => setLocked(false));
  view.rerender(workspace());
  await waitFor(() => expect(isInAppNewChatSelected("owner")).toBe(true));
  expect(screen.queryByText("Saved answer from main")).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChatId}`)).toBeNull();
});

it("syncs an external deliberate chat open delivered while Chat is hidden without looping on 503", async () => {
  const targetId = "66666666-6666-4666-8666-666666666666";
  const failedId = "77777777-7777-4777-8777-777777777777";
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({
      conversations: [
        { ...side, id: targetId, title: "Replied thread" },
        { ...side, id: failedId, title: "Flaky thread" },
        main,
      ],
    }));
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const retainedTree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}>{workspace()}</Activity>
  );

  const view = render(retainedTree(true));
  await screen.findByText("Saved answer from main");

  // User leaves to /one/feed; while away, "One replied" Open selects targetId.
  path.mockReturnValue("/one/feed");
  view.rerender(retainedTree(false));
  rememberInAppChat("owner", targetId);

  path.mockReturnValue("/");
  view.rerender(retainedTree(true));
  await screen.findByText(`Saved answer from ${targetId}`);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // If an external open points to a 503 chat while hidden, returning must attempt at most once (no retry storm).
  let flakyReads = 0;
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    if (conversationId === failedId) {
      flakyReads += 1;
      return Response.json({}, { status: 503 });
    }
    return transcript(conversationId);
  });
  path.mockReturnValue("/one/feed");
  view.rerender(retainedTree(false));
  rememberInAppChat("owner", failedId);
  path.mockReturnValue("/");
  view.rerender(retainedTree(true));
  await waitFor(() => expect(flakyReads).toBe(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(flakyReads).toBe(1);
});

it("never lets a settled active turn session for another chat overwrite the selected chat or explicit New chat", async () => {
  const chatA = "88888888-8888-4888-8888-888888888888";
  const chatB = "99999999-9999-4999-8999-999999999999";
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({
      conversations: [
        { ...side, id: chatA, title: "Chat A" },
        { ...side, id: chatB, title: "Chat B" },
        main,
      ],
    }));
  setActiveAgentTurnSession({
    ownerId: "owner",
    vaultEpoch: snapshotVaultSessionEpoch(),
    turnToken: Symbol("settled-chat-a"),
    conversationId: chatA,
    messages: [{ id: "m-a", role: "assistant", text: "Stale settled reply from A", timestamp: "Now", status: "done" }],
    isChatLoading: false,
    isStreaming: false,
    stoppableTurn: false,
    startedAtMs: Date.now(),
    abort: null,
    stop: null,
  });

  try {
    rememberInAppChat("owner", chatB);
    const firstView = render(workspace());
    await screen.findByText(`Saved answer from ${chatB}`);
    expect(screen.queryByText("Stale settled reply from A")).toBeNull();
    firstView.unmount();

    rememberInAppNewChat("owner");
    render(workspace());
    await waitFor(() => expect(isInAppNewChatSelected("owner")).toBe(true));
    expect(screen.queryByText("Stale settled reply from A")).toBeNull();
    expect(screen.queryByText("Saved answer from main")).toBeNull();
  } finally {
    clearActiveAgentTurnSession("owner");
  }
});

it("transitions to explicit New chat when the active chat is deleted and stays on New chat after reload", async () => {
  const deletableId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let deleted = false;
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({
      conversations: deleted
        ? [main]
        : [{ ...side, id: deletableId, title: "Disposable chat" }, main],
    }));
  const deleteSpy = vi.spyOn(ApiService, "deleteAgentChatConversation").mockImplementation(async ({ conversationId }) => {
    deleted = true;
    return Response.json({ deleted: true, conversation_id: conversationId });
  });

  const view = render(workspace());
  await screen.findByText("Saved answer from main");

  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Disposable chat/ }));
  await screen.findByText(`Saved answer from ${deletableId}`);

  // Delete the active chat via its row actions menu.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.keyDown(await screen.findByRole("button", { name: "Open actions for Disposable chat" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete$/i }));
  const confirmButtons = await screen.findAllByRole("button", { name: /^Delete$/i });
  fireEvent.click(confirmButtons.at(-1)!);

  await waitFor(() => expect(deleted).toBe(true));
  expect(deleteSpy).toHaveBeenCalled();
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText(`Saved answer from ${deletableId}`)).toBeNull();

  // Reloading after deleting the active chat must stay on New chat and never request the deleted ID.
  view.unmount();
  vi.mocked(ApiService.getAgentChatHistory).mockClear();
  const storedKey = Object.keys(window.sessionStorage).find((key) => window.sessionStorage.getItem(key) === "__new__")!;
  expect(storedKey).toBeTruthy();
  clearInAppChatSelection();
  window.sessionStorage.setItem(storedKey, "__new__");
  history.evictInMemoryAgentChatHistoryForTests("owner");
  useOneConversationSession.getState().clearPrivatePayloads();

  render(workspace());
  await waitFor(() => expect(ApiService.listAgentChatConversations).toHaveBeenCalled());
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();
  expect(vi.mocked(ApiService.getAgentChatHistory).mock.calls.some(([args]) => args.conversationId === deletableId)).toBe(false);
});

it("opens fresh new chat on fresh login, restores the latest active chat after VaultLockGuard lock/unlock and refresh, and resets to fresh new chat on re-login", async () => {
  const mainId = "11111111-1111-4111-8111-111111111111";
  const oldChatId = "22222222-2222-4222-8222-222222222222";
  const latestChatId = "33333333-3333-4333-8333-333333333333";
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({
      conversations: [
        { ...main, id: latestChatId, is_main_chat: false, title: "Latest active chat" },
        { ...main, id: oldChatId, is_main_chat: false, title: "Older chat" },
        { ...main, id: mainId, is_main_chat: true, title: "One" },
      ],
    }));

  // 1. Fresh interactive login marks explicit new chat -> must open fresh new chat screen ONLY.
  rememberInAppNewChat("owner");
  const firstView = render(workspace());
  await waitFor(() => expect(ApiService.listAgentChatConversations).toHaveBeenCalled());
  expect(isInAppNewChatSelected("owner")).toBe(true);
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChatId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${latestChatId}`)).toBeNull();

  // 2. User opens their latest active chat session.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Latest active chat/ }));
  await screen.findByText(`Saved answer from ${latestChatId}`);
  expect(selectedInAppChat("owner")).toBe(latestChatId);

  // 3. Vault locks (VaultLockGuard unmounts workspace + VaultContext drops RAM caches, keeps IDB & sessionStorage).
  firstView.unmount();
  act(() => {
    history.clearAgentChatHistoryCache("owner", { includeDevice: false });
    useOneConversationSession.getState().clearPrivatePayloads();
    setLocked(true);
  });

  // 4. Vault unlocks -> VaultLockGuard remounts workspace -> latest active chat MUST appear.
  act(() => setLocked(false));
  const afterVaultUnlock = render(workspace());
  expect(await screen.findByText(`Saved answer from ${latestChatId}`)).toBeVisible();
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChatId}`)).toBeNull();

  // 5. User switches to an older chat, then vault locks and unlocks -> that active older chat MUST appear.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Older chat/ }));
  await screen.findByText(`Saved answer from ${oldChatId}`);

  afterVaultUnlock.unmount();
  act(() => {
    history.clearAgentChatHistoryCache("owner", { includeDevice: false });
    useOneConversationSession.getState().clearPrivatePayloads();
    setLocked(true);
  });
  act(() => setLocked(false));
  const afterSecondUnlock = render(workspace());
  expect(await screen.findByText(`Saved answer from ${oldChatId}`)).toBeVisible();
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${latestChatId}`)).toBeNull();

  // 6. User signs out and logs in again -> must open fresh new chat screen ONLY.
  afterSecondUnlock.unmount();
  act(() => {
    useOneConversationSession.getState().clearSession();
    window.sessionStorage.clear();
    history.clearAgentChatHistoryCache("owner", { includeDevice: true });
    rememberInAppNewChat("owner");
  });
  render(workspace());
  await waitFor(() => expect(isInAppNewChatSelected("owner")).toBe(true));
  expect(screen.queryByText(`Saved answer from ${mainId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${oldChatId}`)).toBeNull();
  expect(screen.queryByText(`Saved answer from ${latestChatId}`)).toBeNull();
}, 15_000);

it("brings an unsent email back when the page loads, for the open chat only", async () => {
  const draft = { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" };
  vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(async ({ conversationId }) =>
    conversationId === "main" ? { draft, instruction: "Ask Maya", options: {} } : null);
  const view = render(workspace());
  await showsKeptWords();
  view.unmount();
  rememberInAppChat("owner", "side");
  render(workspace());
  await screen.findByText("Saved answer from side");
  expect(screen.queryByTestId("one-email-draft-message")).toBeNull();
});

const unsent = { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" };
const keepUnsent = (extra = {}) => keptDraft.keepEmailDraft(
  { ownerId: "owner", vaultKey: fixture.vault.vaultKey, conversationId: "main" },
  { draft: unsent, instruction: "Ask Maya", options: {}, ...extra }, { now: true });
const card = () => screen.queryByTestId("one-email-draft-message");
const readUnsent = () => keptDraft.readKeptEmailDraft(
  { ownerId: "owner", vaultKey: "12".repeat(32), conversationId: "main" });

function setLocked(locked: boolean) {
  fixture.vault.isVaultUnlocked = !locked;
  fixture.vault.vaultKey = locked ? null as never : "12".repeat(32);
  fixture.tokenAccess.available = !locked;
  if (locked) keptDraft.lockKeptEmailDrafts();
  advanceVaultSessionEpoch();
}

it("waits for vault unlock before restoring the tab's selected thread over Main", async () => {
  const id = "13230b09-0345-453a-b126-b5a5cb2d57dd";
  rememberInAppChat("owner", id);
  // Simulate a fresh page with only the tab pointer, no selection in memory.
  const key = Object.keys(window.sessionStorage).find(key => window.sessionStorage.getItem(key) === id)!;
  expect(key).toBeTruthy();
  clearInAppChatSelection();
  window.sessionStorage.setItem(key, id);
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: [main, { ...side, id }] }));
  setLocked(true);
  const view = render(workspace());
  expect(ApiService.getAgentChatHistory).not.toHaveBeenCalled();
  expect(screen.queryByText(`Saved answer from ${id}`)).toBeNull();
  act(() => setLocked(false));
  view.rerender(workspace());
  await screen.findByText(`Saved answer from ${id}`);
  expect(screen.queryByText("Saved answer from main")).toBeNull();
});

/** The chat's first draft waits for the test. Its places for more drafts are empty. */
const holdReads = (finish: ((kept: keptDraft.KeptEmailDraft | null) => void)[]) =>
  vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(({ conversationId }) =>
    conversationId === "main" ? new Promise((resolve) => { finish.push(resolve); }) : Promise.resolve(null));

it.each(["lock", "lock and unlock at once"])("never shows a draft whose read ends after a %s", async (change) => {
  const finish: ((kept: keptDraft.KeptEmailDraft | null) => void)[] = [];
  holdReads(finish);
  const view = render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(finish.length).toBeGreaterThan(0));
  const old = finish.splice(0);
  act(() => setLocked(true));
  view.rerender(workspace());
  if (change !== "lock") {
    act(() => setLocked(false));
    view.rerender(workspace());
  }
  await act(async () => old.forEach((resolve) => resolve({ draft: { ...unsent, body: "Old read" }, instruction: "", options: {} })));
  expect(card()).toBeNull();
  if (change === "lock") return;
  // The new unlock reads again, so the words are not lost.
  await waitFor(() => expect(finish.length).toBeGreaterThan(0));
  await act(async () => finish.forEach((resolve) => resolve({ draft: unsent, instruction: "", options: {} })));
  await showsKeptWords();
});

it("reads a kept draft again when a token renewal cut the first read off", async () => {
  const finish: ((kept: keptDraft.KeptEmailDraft | null) => void)[] = [];
  holdReads(finish);
  render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(finish.length).toBeGreaterThan(0));
  const reads = finish.length;
  act(() => advanceVaultSessionEpoch());
  await waitFor(() => expect(finish.length).toBeGreaterThan(reads));
  await act(async () => finish.forEach((resolve) => resolve({ draft: unsent, instruction: "", options: {} })));
  await showsKeptWords();
});

async function openAndSend() {
  keepUnsent();
  const view = render(workspace());
  await screen.findByTestId("one-email-draft-message");
  const sendEmail = screen.getByTestId("one-email-draft-send");
  expect(sendEmail).toHaveAccessibleName(/^Send/);
  await act(async () => { fireEvent.click(sendEmail); });
  await waitFor(() => expect(card()).toBeNull());
  return view;
}

it("keeps an unsent email through a failed sign-in and a reload", async () => {
  const signIn = vi.spyOn(fixture.auth.user, "getIdToken").mockRejectedValue(new Error("signed out"));
  const prepare = vi.spyOn(EmailDeliveryService, "prepare");
  const view = await openAndSend();
  await waitFor(() => expect(signIn).toHaveBeenCalled());
  expect(prepare).not.toHaveBeenCalled();
  signIn.mockRestore();
  view.unmount();
  render(workspace());
  await showsKeptWords();
});

it("forgets an email once it is sent", async () => {
  vi.spyOn(EmailDeliveryService, "prepare").mockResolvedValue({ actionId: "action-1", expiresAt: null });
  vi.spyOn(EmailDeliveryService, "send").mockResolvedValue(
    { actionId: "action-1", messageId: "m", threadId: "t", outcomeUnknown: false });
  await openAndSend();
  await waitFor(async () => expect(await readUnsent()).toBeNull());
});

it("leaves newer words alone when an earlier email is sent", async () => {
  let sent!: () => void;
  vi.spyOn(EmailDeliveryService, "prepare").mockResolvedValue({ actionId: "action-2", expiresAt: null });
  const send = vi.spyOn(EmailDeliveryService, "send").mockImplementation(() => new Promise((resolve) => {
    sent = () => resolve({ actionId: "action-2", messageId: "m", threadId: "t", outcomeUnknown: false });
  }));
  await openAndSend();
  await waitFor(() => expect(send).toHaveBeenCalled());
  keepUnsent({ draft: { ...unsent, body: "Another email" } });
  await act(async () => sent());
  await waitFor(async () => expect((await readUnsent())?.draft.body).toBe("Another email"));
});

it.each([
  ["outcome_unknown", false], ["sending", false], ["sent", false], ["failed", true], ["expired", true],
] as const)("after a reload, an email whose send is %s comes back: %s", async (state, back) => {
  const status = vi.spyOn(EmailDeliveryService, "sendStatus").mockResolvedValue({ actionId: "action-3", state });
  keepUnsent({ actionId: "action-3" });
  render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(status).toHaveBeenCalled());
  if (back) await showsKeptWords();
  else expect(card()).toBeNull();
  await waitFor(async () => expect((await readUnsent()) === null).toBe(state === "sent"));
});

it.each([
  ["scheduled", false], ["missing", true], ["still arriving", false], ["unreachable", false],
] as const)("after a reload, an email whose schedule is %s comes back: %s", async (found, back) => {
  const status = vi.spyOn(EmailDeliveryService, "sendStatus");
  if (found === "scheduled") status.mockResolvedValue({ actionId: "plan-1", state: "scheduled" });
  else status.mockRejectedValue(new EmailDeliveryError("no", found === "unreachable" ? 503 : 404, found === "unreachable" ? undefined : "ACTION_NOT_FOUND"));
  keepUnsent({ actionId: "plan-1", scheduling: Date.now() - (found === "missing" ? 180_000 : 0) });
  render(workspace());
  await screen.findByText("Saved answer from main");
  await waitFor(() => expect(status).toHaveBeenCalled());
  if (back) await showsKeptWords();
  else expect(card()).toBeNull();
  await waitFor(async () => expect((await readUnsent()) === null).toBe(found === "scheduled"));
});

it("does not send an email whose send this device could not save", async () => {
  vi.spyOn(EmailDeliveryService, "prepare").mockResolvedValue({ actionId: "action-8", expiresAt: null });
  vi.spyOn(keptDraft, "markKeptEmailPrepared").mockResolvedValue(false);
  const send = vi.spyOn(EmailDeliveryService, "send");
  await openAndSend();
  await screen.findByText(/Nothing was sent/);
  expect(send).not.toHaveBeenCalled();
});

it("does not offer an email again when nobody knows if it went out", async () => {
  vi.spyOn(EmailDeliveryService, "prepare").mockResolvedValue({ actionId: "action-4", expiresAt: null });
  vi.spyOn(EmailDeliveryService, "send").mockRejectedValue(
    new EmailDeliveryError("lost", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN"));
  const status = vi.spyOn(EmailDeliveryService, "sendStatus").mockResolvedValue({ actionId: "action-4", state: "outcome_unknown" });
  const view = await openAndSend();
  await waitFor(() => expect(status).toHaveBeenCalled());
  await waitFor(async () => expect((await readUnsent())?.actionId).toBe("action-4"));
  view.unmount();
  status.mockClear();
  render(workspace());
  await waitFor(() => expect(status).toHaveBeenCalled());
  expect(card()).toBeNull();
});

const sentResult = (actionId: string) => ({ actionId, messageId: "m", threadId: "t", outcomeUnknown: false });
type Prepared = Awaited<ReturnType<typeof EmailDeliveryService.prepare>>;
function slowPrepare(actionId: string) {
  let finish!: () => void;
  const prepare = vi.spyOn(EmailDeliveryService, "prepare").mockImplementation(() => new Promise<Prepared>((resolve) => {
    finish = () => resolve({ actionId, expiresAt: null });
  }));
  return { prepare, finish: () => finish() };
}

it("still knows which send took the words when the token renews while it is prepared", async () => {
  const { prepare, finish } = slowPrepare("action-5");
  vi.spyOn(EmailDeliveryService, "send").mockRejectedValue(new EmailDeliveryError("lost", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN"));
  vi.spyOn(EmailDeliveryService, "sendStatus").mockResolvedValue({ actionId: "action-5", state: "outcome_unknown" });
  await openAndSend();
  await waitFor(() => expect(prepare).toHaveBeenCalled());
  act(() => advanceVaultSessionEpoch());
  await act(async () => finish());
  await waitFor(async () => expect((await readUnsent())?.actionId).toBe("action-5"));
  expect(card()).toBeNull();
});

it("does not send once the vault locks, and gives the words back after unlock", async () => {
  const { prepare, finish } = slowPrepare("action-6");
  const send = vi.spyOn(EmailDeliveryService, "send");
  const view = await openAndSend();
  await waitFor(() => expect(prepare).toHaveBeenCalled());
  act(() => setLocked(true));
  view.rerender(workspace());
  await act(async () => finish());
  expect(send).not.toHaveBeenCalled();
  expect(card()).toBeNull();
  act(() => setLocked(false));
  view.rerender(workspace());
  await showsKeptWords();
});

it.each([["sent", false], ["failed", true]] as const)(
  "does not offer an email again while a page that closed is still sending it: %s", async (outcome, back) => {
    const { prepare, finish } = slowPrepare("action-7");
    const send = vi.spyOn(EmailDeliveryService, "send").mockResolvedValue(sentResult("action-7"));
    if (outcome === "failed") {
      send.mockRejectedValue(new EmailDeliveryError("no", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN"));
      vi.spyOn(EmailDeliveryService, "sendStatus").mockResolvedValue({ actionId: "action-7", state: "failed" });
    }
    const view = await openAndSend();
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    view.unmount();
    const reads = vi.spyOn(keptDraft, "readKeptEmailDraft");
    render(workspace());
    await waitFor(() => expect(reads).toHaveBeenCalled());
    await act(async () => { await Promise.all(reads.mock.results.map(({ value }) => value)); });
    expect(card()).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(send).toHaveBeenCalled());
    if (back) await showsKeptWords();
    else {
      await waitFor(async () => expect(await readUnsent()).toBeNull());
      expect(card()).toBeNull();
    }
  });

it("forgets an email once it is scheduled, and keeps it again when the schedule is cancelled", async () => {
  vi.spyOn(EmailDeliveryService, "scheduleSend").mockResolvedValue({ actionId: "action-8", sendAt: "2027-01-02T09:00:00Z" } as never);
  vi.spyOn(EmailDeliveryService, "cancelScheduledSend").mockResolvedValue({ cancelled: true, state: "cancelled" } as never);
  keepUnsent({ options: { primaryAction: "schedule", scheduledSendAt: "2027-01-02T09:00:00Z" } });
  render(workspace());
  fireEvent.click(await screen.findByTestId("one-email-draft-schedule-confirm"));
  await waitFor(async () => expect(await readUnsent()).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: /^Cancel/ }));
  await waitFor(async () => expect((await readUnsent())?.draft.body).toBe("Kept words"));
});

it.each(["sent", "draft_saved", "outcome_unknown"])("an email %s by typing does not come back unsent", async (status) => {
  const proposalId = "gmod_" + "d".repeat(32);
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const result = (name: string, response: unknown) => `data: ${JSON.stringify({ id: "evt-" + name, author: "one",
    partial: false, content: { parts: [{ functionResponse: { id: "call-" + name, name, response } }] } })}\n\n`;
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  const answers = [
    result("open_gmail_email_draft", { status: "draft_opened", envelope: { to: "maya@example.test", cc: "", bcc: "" },
      draft: { ...unsent, instruction: "Email Maya", proposalId }, gmail_send: "ready" }),
    result("gmail_manage_drafts", { status, proposal_id: proposalId }),
  ];
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (path !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    return new Response(frame("start", { sessionId: threadId }) + answers.shift() + frame("done", {}),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const kept = vi.spyOn(keptDraft, "keepEmailDraft");
  const dropped = vi.spyOn(keptDraft, "dropKeptEmailDraft");
  try {
    render(workspace());
    await screen.findByText("Saved answer from main");
    const say = async (text: string) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    await say("Email Maya about lunch");
    await screen.findByTestId("one-email-draft-send");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    await waitFor(async () => expect(await readUnsent()).not.toBeNull());
    await say("Confirm and send");
    await waitFor(() => expect(screen.queryByTestId("one-email-draft-send")).toBeNull());
    if (status === "outcome_unknown") {
      await waitFor(async () => expect((await readUnsent())?.actionId).toBe(proposalId));
      expect(kept.mock.lastCall?.[1].actionId).toBe(proposalId);
    } else {
      expect(dropped).toHaveBeenCalled();
      await waitFor(async () => expect(await readUnsent()).toBeNull());
    }
    expect(keptDraft.isKeptEmailSending("owner", "main")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    clearActiveAgentTurnSession("owner");
  }
});

it("keeps a schedule nobody could confirm on the card when a chat turn rewrites the draft", async () => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  const opened = JSON.stringify({ id: "evt-1", author: "one", partial: false, content: { parts: [{ functionResponse: {
    id: "call-1", name: "open_gmail_email_draft", response: { status: "draft_opened", gmail_send: "ready",
      envelope: { to: "maya@example.test", cc: "", bcc: "" }, draft: { ...unsent, body: "Rewritten", instruction: "Shorter" } } } }] } });
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (path !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    return new Response(`event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\ndata: ${opened}\n\nevent: done\ndata: {}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const told = vi.spyOn(toast, "info");
  vi.spyOn(EmailDeliveryService, "scheduleSend").mockRejectedValue(new TypeError("network"));
  vi.spyOn(EmailDeliveryService, "sendStatus").mockRejectedValue(new TypeError("network"));
  try {
    keepUnsent({ options: { primaryAction: "schedule", scheduledSendAt: "2099-12-05T03:30:00Z" } });
    render(workspace());
    fireEvent.click(await screen.findByTestId("one-email-draft-schedule-confirm"));
    await screen.findByRole("button", { name: "Check again" });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Make it shorter" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(told).toHaveBeenCalledWith(expect.stringContaining("Check whether your last email was scheduled")));
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect((await readUnsent())?.scheduling).toBeGreaterThan(0);
  } finally {
    vi.unstubAllEnvs();
    clearActiveAgentTurnSession("owner");
  }
});

it("keeps the expanded header and reading position on a retained Chat return", async () => {
  const tree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}>{workspace()}</Activity>
  );
  const view = render(tree(true));
  await screen.findByText("Saved answer from main");
  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const header = document.querySelector<HTMLElement>(".agent-chat-header")!;
  Object.defineProperties(transcript, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
  fireEvent.wheel(transcript);
  transcript.scrollTop = 1200;
  fireEvent.scroll(transcript);
  expect(header.style.getPropertyValue("--one-header-compact")).toBe("1.0000");
  transcript.scrollTop = 1104;
  fireEvent.scroll(transcript);
  expect(header.style.getPropertyValue("--one-header-compact")).toBe("0.0000");
  view.rerender(tree(false));
  view.rerender(tree(true));
  expect(transcript.scrollTop).toBe(1104);
  expect(header.style.getPropertyValue("--one-header-compact")).toBe("0.0000");
});
