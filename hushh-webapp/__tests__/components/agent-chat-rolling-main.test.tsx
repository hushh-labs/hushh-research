import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { Activity } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { clearActiveAgentTurnSession } from "@/lib/agent/active-agent-turn-session";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { ConnectionsService } from "@/lib/services/connections-service";
import * as history from "@/lib/agent/agent-chat-history-cache";
import { dispatchAgentChatHistoryInvalidated } from "@/lib/agent/agent-chat-history-events";
import * as drive from "@/lib/agent/drive-oauth-chat-recovery";
import { clearInAppChatSelection, rememberInAppChat, selectedInAppChat } from "@/lib/agent/in-app-chat-selection";
import { hasRetainedNewChat, useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import * as keptDraft from "@/lib/chat/kept-email-draft";
import { EmailDeliveryError, EmailDeliveryService } from "@/lib/services/email-delivery-service";
import * as podLiveMirror from "@/lib/services/pod-chat-live-mirror";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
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

it("honors New in the current view and restores Main after a retained tab round trip", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const view = render(workspace());
  await screen.findByText("Saved answer from main");
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
  await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));
  expect(screen.queryByText("Saved answer from main")).toBeNull();
  path.mockReturnValue("/one/feed");
  view.rerender(workspace());
  path.mockReturnValue("/");
  view.rerender(workspace());
  await screen.findByText("Saved answer from main");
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

it("keeps a manually selected secondary thread active across route navigation and retained tab switches", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const view = render(workspace());
  await screen.findByText("Saved answer from main");
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Side chat/ }));
  await screen.findByText("Saved answer from side");
  expect(selectedInAppChat("owner")).toBe("side");

  // Retained bottom-tab round trip must stay on the active side chat, not reset to Main.
  path.mockReturnValue("/one/feed");
  view.rerender(workspace());
  path.mockReturnValue("/");
  view.rerender(workspace());
  await screen.findByText("Saved answer from side");
  expect(screen.queryByText("Saved answer from main")).toBeNull();
  expect(selectedInAppChat("owner")).toBe("side");

  // Navigating to a non-retained route (unmount + remount) must also restore the active side chat.
  view.unmount();
  render(workspace());
  await screen.findByText("Saved answer from side");
  expect(screen.queryByText("Saved answer from main")).toBeNull();
});

it("keeps a newly messaged side chat active across tab switches and retains its saved title", async () => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  let createdId = "";
  let createdTitle = "New chat";
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (route, init) => {
    if (route === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (route !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    createdId = threadId;
    createdTitle = "Austin Weekend Plan";
    const answer = JSON.stringify({
      id: "evt-side-1",
      author: "one",
      partial: false,
      content: { parts: [{ text: "Here is your Austin weekend plan." }] },
    });
    return new Response(
      `event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\ndata: ${answer}\n\nevent: done\ndata: {}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({
      conversations: [
        ...(createdId
          ? [{
              id: createdId,
              is_main_chat: false,
              title: createdTitle,
              status: "active",
              message_count: 2,
            }]
          : []),
        side,
        main,
      ],
    }),
  );
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    conversationId === createdId
      ? Response.json({
          conversation_id: createdId,
          messages: [
            { id: "u1", role: "user", status: "complete", conversation_id: createdId, content: "Plan my Austin trip" },
            { id: "a1", role: "assistant", status: "complete", conversation_id: createdId, content: "Here is your Austin weekend plan." },
          ],
        })
      : transcript(conversationId),
  );
  try {
    const view = render(workspace());
    await screen.findByText("Saved answer from main");
    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
    await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));

    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), {
      target: { value: "Plan my Austin trip" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Here is your Austin weekend plan.");
    await waitFor(() => expect(createdId).not.toBe(""));
    expect(selectedInAppChat("owner")).toBe(createdId);
    await waitFor(() =>
      expect(screen.getByTestId("agent-chat-header-status")).toHaveTextContent("Austin Weekend Plan"),
    );

    // Switch bottom tabs and come back: must stay on the newly messaged side chat with its saved title.
    path.mockReturnValue("/connect");
    view.rerender(workspace());
    path.mockReturnValue("/");
    view.rerender(workspace());
    await screen.findByText("Here is your Austin weekend plan.");
    expect(screen.queryByText("Saved answer from main")).toBeNull();
    expect(screen.getByTestId("agent-chat-header-status")).toHaveTextContent("Austin Weekend Plan");

    // Full remount (non-retained navigation) must also reopen that side chat with its saved title.
    view.unmount();
    render(workspace());
    await screen.findByText("Here is your Austin weekend plan.");
    expect(screen.queryByText("Saved answer from main")).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("agent-chat-header-status")).toHaveTextContent("Austin Weekend Plan"),
    );
  } finally {
    vi.unstubAllEnvs();
    clearActiveAgentTurnSession("owner");
  }
});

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

it("cancels an in-flight switch to B when returning to A without re-selecting B", async () => {
  let resolveSide!: (value: Response) => void;
  const sideLoads: string[] = [];
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(({ conversationId }) => {
    if (conversationId === "side") {
      sideLoads.push(conversationId);
      return new Promise<Response>((resolve) => {
        resolveSide = resolve;
      });
    }
    return Promise.resolve(transcript(conversationId));
  });

  render(workspace());
  await screen.findByText("Saved answer from main");

  // Start switching from A (Main) to B (Side chat) while B's history load stays pending.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Side chat/ }));
  await waitFor(() => expect(sideLoads).toHaveLength(1));

  // Cancel B by re-selecting still-displayed A before B resolves.
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^One/ }));
  expect(selectedInAppChat("owner")).not.toBe("side");

  // Resolve the cancelled B fetch and confirm A remains active with no automatic re-select of B.
  await act(async () => resolveSide(transcript("side")));
  await screen.findByText("Saved answer from main");
  expect(screen.queryByText("Saved answer from side")).toBeNull();
  expect(selectedInAppChat("owner")).not.toBe("side");
  expect(sideLoads).toHaveLength(1);
});

it("preserves a non-empty unsaved New chat draft across retained Activity hide/show and tab switches", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const tree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}>{workspace()}</Activity>
  );
  const view = render(tree(true));
  await screen.findByText("Saved answer from main");

  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
  await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));

  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Unsent draft note" } });
  expect(composer).toHaveValue("Unsent draft note");

  // Hide and re-show through real React 19 Activity: non-empty unsaved New chat must survive.
  view.rerender(tree(false));
  view.rerender(tree(true));
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("Unsent draft note"),
  );
  expect(hasRetainedNewChat("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();

  // Bottom-tab pathname round trip must also keep the non-empty unsaved draft intact.
  path.mockReturnValue("/one/feed");
  view.rerender(tree(true));
  path.mockReturnValue("/");
  view.rerender(tree(true));
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("Unsent draft note"),
  );
  expect(hasRetainedNewChat("owner")).toBe(true);
  expect(screen.queryByText("Saved answer from main")).toBeNull();
});

it("deduplicates title recheck on reconnect snapshot and keeps fallback when run_finished supersedes post-turn list", async () => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  let emitRunEvent: ((event: podLiveMirror.PodChatRunEvent) => void) | undefined;
  vi.spyOn(podLiveMirror, "subscribePodChatRunEvents").mockImplementation(async ({ onEvent }) => {
    emitRunEvent = onEvent;
  });
  let createdId = "";
  let createdTitle = "New chat";
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (route, init) => {
    if (route === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (route !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    createdId = threadId;
    const answer = JSON.stringify({
      id: "evt-side-fallback",
      author: "one",
      partial: false,
      content: { parts: [{ text: "Here is your weekend outline." }] },
    });
    return new Response(
      `event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\ndata: ${answer}\n\nevent: done\ndata: {}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const listResolvers: Array<() => void> = [];
  let holdNextList = false;
  const listSpy = vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    const build = () =>
      Response.json({
        conversations: [
          ...(createdId
            ? [{
                id: createdId,
                is_main_chat: false,
                title: createdTitle,
                status: "active",
                message_count: 2,
              }]
            : []),
          side,
          main,
        ],
      });
    if (holdNextList) {
      holdNextList = false;
      await new Promise<void>((resolve) => {
        listResolvers.push(resolve);
      });
    }
    return build();
  });

  try {
    render(workspace());
    await screen.findByText("Saved answer from main");
    await waitFor(() => expect(emitRunEvent).toBeDefined());

    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
    await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));

    // Hold the immediate post-turn list so a run_finished event supersedes it.
    holdNextList = true;
    const timerSpies: number[] = [];
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), {
      target: { value: "Plan my weekend" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Here is your weekend outline.");
    await waitFor(() => expect(listResolvers).toHaveLength(1));

    // Supersede the post-turn list via run_finished while title is still "New chat".
    act(() => {
      emitRunEvent?.({ type: "run_finished", conversationId: createdId });
    });
    await act(async () => {
      listResolvers.shift()?.();
    });

    // The accepted run_finished list sees "New chat" and must arm the 3.5s fallback timer.
    await waitFor(() => {
      const armed = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 3_500);
      expect(armed.length).toBeGreaterThanOrEqual(1);
    });
    const armedIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 3_500);
    const armedTimerId = setTimeoutSpy.mock.results[armedIndex]?.value as number;
    timerSpies.push(armedTimerId);

    // Reconnect snapshot resolves the real title and MUST cancel the armed 3.5s timer.
    createdTitle = "Weekend Outline";
    const callsBeforeSnapshot = listSpy.mock.calls.length;
    act(() => {
      emitRunEvent?.({ type: "snapshot", active: [], resumed: true });
    });
    await waitFor(() =>
      expect(screen.getByTestId("agent-chat-header-status")).toHaveTextContent("Weekend Outline"),
    );
    expect(listSpy.mock.calls.length).toBeGreaterThan(callsBeforeSnapshot);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerSpies[0]);
  } finally {
    vi.unstubAllEnvs();
    clearActiveAgentTurnSession("owner");
  }
});

it("keeps the 8s retry alive when a resumed snapshot supersedes the first fallback list read", async () => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  let emitRunEvent: ((event: podLiveMirror.PodChatRunEvent) => void) | undefined;
  vi.spyOn(podLiveMirror, "subscribePodChatRunEvents").mockImplementation(async ({ onEvent }) => {
    emitRunEvent = onEvent;
  });
  let createdId = "";
  let createdTitle = "New chat";
  let holdFallbackList = false;
  let rejectFallbackList: ((err: unknown) => void) | undefined;

  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (route, init) => {
    if (route === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (route !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    createdId = threadId;
    const answer = JSON.stringify({
      id: "evt-side-retry-order",
      author: "one",
      partial: false,
      content: { parts: [{ text: "Here is your weekend outline." }] },
    });
    return new Response(
      `event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\ndata: ${answer}\n\nevent: done\ndata: {}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    if (holdFallbackList) {
      holdFallbackList = false;
      await new Promise<void>((_resolve, reject) => {
        rejectFallbackList = reject;
      });
    }
    return Response.json({
      conversations: [
        ...(createdId
          ? [{
              id: createdId,
              is_main_chat: false,
              title: createdTitle,
              status: "active",
              message_count: 2,
            }]
          : []),
        side,
        main,
      ],
    });
  });

  const capturedCallbacks: Array<{ delay: number; fn: () => void; id: number }> = [];
  const origSetTimeout = window.setTimeout;
  const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    const id = origSetTimeout(fn, delay, ...args);
    if (typeof fn === "function" && (delay === 3_500 || delay === 8_000)) {
      capturedCallbacks.push({ delay, fn: () => fn(), id });
    }
    return id;
  }) as typeof window.setTimeout);

  try {
    render(workspace());
    await screen.findByText("Saved answer from main");
    await waitFor(() => expect(emitRunEvent).toBeDefined());

    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
    await waitFor(() => expect(hasRetainedNewChat("owner")).toBe(true));

    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), {
      target: { value: "Plan my weekend" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Here is your weekend outline.");

    // First post-turn list sees "New chat" and arms the 3.5s fallback timer.
    await waitFor(() => expect(capturedCallbacks.some((c) => c.delay === 3_500)).toBe(true));
    const firstFallback = capturedCallbacks.find((c) => c.delay === 3_500)!;
    window.clearTimeout(firstFallback.id);

    // Hold the fallback's list read, trigger it, then fire a resumed snapshot that sees
    // "New chat" and arms the 8s retry BEFORE the older fallback read rejects/invalidates.
    holdFallbackList = true;
    act(() => {
      firstFallback.fn();
    });
    await waitFor(() => expect(rejectFallbackList).toBeDefined());

    act(() => {
      emitRunEvent?.({ type: "snapshot", active: [], resumed: true });
    });
    await waitFor(() => expect(capturedCallbacks.some((c) => c.delay === 8_000)).toBe(true));
    const secondFallback = capturedCallbacks.find((c) => c.delay === 8_000)!;
    window.clearTimeout(secondFallback.id);

    // Now the older fallback request fails/invalidates; it MUST NOT cancel the new 8s watch.
    await act(async () => {
      rejectFallbackList?.(new Error("superseded"));
      await Promise.resolve();
    });

    // The 8s retry fires and recovers the generated title cleanly.
    createdTitle = "Weekend Outline";
    act(() => {
      secondFallback.fn();
    });
    await waitFor(() =>
      expect(screen.getByTestId("agent-chat-header-status")).toHaveTextContent("Weekend Outline"),
    );
  } finally {
    setTimeoutSpy.mockRestore();
    vi.unstubAllEnvs();
    clearActiveAgentTurnSession("owner");
  }
});
