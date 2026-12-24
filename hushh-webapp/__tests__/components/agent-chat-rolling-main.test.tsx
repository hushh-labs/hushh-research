import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import * as history from "@/lib/agent/agent-chat-history-cache";
import * as drive from "@/lib/agent/drive-oauth-chat-recovery";
import { rememberInAppChat, selectedInAppChat } from "@/lib/agent/in-app-chat-selection";
import { hasRetainedNewChat, useOneConversationSession } from "@/lib/agent/one-conversation-session";
import * as keptDraft from "@/lib/chat/kept-email-draft";
import * as navigation from "next/navigation";

const main = { id: "main", is_main_chat: true, title: "One", status: "active", message_count: 1 };
const side = { ...main, id: "side", is_main_chat: false, title: "Side chat" };
function transcript(id: string) {
  return Response.json({ conversation_id: id, messages: [
    { id: "answer-" + id, role: "assistant", status: "complete", conversation_id: id, content: "Saved answer from " + id },
  ] });
}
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

it("returns to Main after leaving a manually selected secondary thread", async () => {
  const view = render(workspace());
  await screen.findByText("Saved answer from main");
  fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Side chat/ }));
  await screen.findByText("Saved answer from side");
  view.unmount();
  render(workspace());
  expect(screen.getByText("Saved answer from main")).toBeVisible();
  expect(screen.queryByText("Saved answer from side")).toBeNull();
});

it("brings an unsent email back when the page loads, for the open chat only", async () => {
  const draft = { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" };
  vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(async ({ conversationId }) =>
    conversationId === "main" ? { draft, instruction: "Ask Maya", options: {} } : null);
  const view = render(workspace());
  expect(await screen.findByTestId("one-email-draft-message")).toHaveTextContent("Kept words");
  view.unmount();
  rememberInAppChat("owner", "side");
  render(workspace());
  await screen.findByText("Saved answer from side");
  expect(screen.queryByTestId("one-email-draft-message")).toBeNull();
});
