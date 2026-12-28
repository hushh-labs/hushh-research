import { useLayoutEffect } from "react";
import { useNativeDockPorts } from "@/components/agent/native-dock-port";
import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { calendarChatStream } from "../fixtures/calendar-chat-stream";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { ApiService } from "@/lib/services/api-service";

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

vi.mock("@/components/agent/chat-tasks-dialog", () => ({
  default: ({ open }: { open: boolean }) => open ? <div>Task panel opened</div> : null,
}));

async function openSavedChat() {
  const observe = vi.fn<(ports: ReturnType<typeof useNativeDockPorts>) => void>();
  function Probe() {
    const ports = useNativeDockPorts();
    useLayoutEffect(() => { observe(ports); }, [ports]);
    return null;
  }
  const textPort = () => observe.mock.calls.at(-1)?.[0]?.get("text");
  const row = { id: "qa-saved", title: "QA saved chat", is_main_chat: false, status: "active", message_count: 1 };
  const main = { ...row, id: "qa-main", title: "One", is_main_chat: true };
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({ conversations: [main, row] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    Response.json({ conversation_id: conversationId, messages: [{
      id: "answer-" + conversationId, role: "assistant", status: "complete", conversation_id: conversationId,
      content: conversationId === row.id ? "QA saved answer" : "QA Main answer",
    }] }));
  // An attachment opens the second row, which renames the same box.
  const composer = () => screen.getByRole("textbox", { name: /^(Expanded m|M)essage One$/ });
  const expectDraftEmpty = (empty: boolean) => {
    const group = screen.getByRole("group", { name: empty ? "Message composer, empty" : "Message composer, in use" });
    expect(group).toContainElement(composer());
    expect(group).toHaveAttribute("data-composer-draft-empty", String(empty));
  };
  const choose = async (name: string | RegExp) => {
    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close chat history" })).toBeNull());
  };
  render(<AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
    <AgentChatWorkspace /><Probe />
  </AgentDockProvider>);
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  return { choose, composer, textPort, expectDraftEmpty };
}

it("reports content-free composer readiness across literal placeholders, attachments and optimistic sends", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => {
    await pending;
    return calendarChatStream("state");
  });
  const { composer, expectDraftEmpty } = await openSavedChat();
  await waitFor(() => expectDraftEmpty(true));
  for (const text of ["Message One", " "]) {
    fireEvent.change(composer(), { target: { value: text } });
    expectDraftEmpty(false);
  }
  fireEvent.change(composer(), { target: { value: "" } });
  expectDraftEmpty(true);
  fireEvent.paste(composer(), { clipboardData: { getData: () => "Attached notes. ".repeat(100) } });
  expect(composer()).toHaveValue("");
  expectDraftEmpty(false);
  fireEvent.click(screen.getByRole("button", { name: "Remove text attachment" }));
  expectDraftEmpty(true);

  fireEvent.change(composer(), { target: { value: "Find a time tomorrow" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  try {
    expect(composer()).toHaveValue("");
    expectDraftEmpty(false);
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    expectDraftEmpty(false);
  } finally {
    await act(async () => { release(); });
  }
  await waitFor(() => expectDraftEmpty(true));
}, 15_000);

it.each(["", "Saved chat edits"])("isolates unsent New text when returning to a saved secondary chat with draft %j", async savedDraft => {
  const { choose, composer, expectDraftEmpty } = await openSavedChat();
  if (savedDraft) fireEvent.change(composer(), { target: { value: savedDraft } });
  await choose("Create new chat");
  expect(composer()).toHaveValue("");
  await waitFor(() => expectDraftEmpty(true));
  expect(screen.queryByText("QA saved answer")).toBeNull();
  fireEvent.change(composer(), { target: { value: "Only in New" } });
  expect(composer()).toHaveValue("Only in New");
  expectDraftEmpty(false);
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  expect(composer()).toHaveValue(savedDraft);
  await waitFor(() => expectDraftEmpty(!savedDraft));
  await choose("Create new chat");
  expect(composer()).toHaveValue("");
  expect(vi.mocked(ApiService.agentChatRequest).mock.calls.some(([, , streaming]) => streaming)).toBe(false);
}, 15_000);

it.each(["valid", "expired", "retired vault"])("restores a %s Calendar window only with its saved attendee draft", async state => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => calendarChatStream("state"));
  const expectNoSend = () => {
    expect(stream).not.toHaveBeenCalled();
    expect(vi.mocked(ApiService.agentChatRequest).mock.calls.some(([, , streaming]) => streaming)).toBe(false);
  };
  const { choose, composer } = await openSavedChat();
  const start = new Date(Date.now() + 3600000).toISOString();
  const end = new Date(Date.parse(start) + 3600000).toISOString();
  act(() => { useOneConversationSession.getState().createHandoff({
    reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10),
      windowStart: start, windowEnd: end, durationMinutes: 30, timeZone: "UTC",
    },
  }); });
  await screen.findByText("Who should join?");
  const notes = "Attendee notes. ".repeat(90).trim();
  if (state !== "valid") fireEvent.paste(composer(), { clipboardData: { getData: () => notes } });
  fireEvent.change(composer(), { target: { value: "guest@example.com" } });
  await choose("Create new chat");
  expect(composer()).toHaveValue("");
  expect(screen.queryByText("Who should join?")).toBeNull();
  expect(useOneConversationSession.getState().composerDraft?.pendingSlot).toBeFalsy();
  if (state === "retired vault") act(() => advanceVaultSessionEpoch());
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  expect(composer()).toHaveValue("guest@example.com");
  if (state !== "valid") expect(useOneConversationSession.getState().composerDraft?.attachment?.text).toBe(notes);
  expectNoSend();
  if (state === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.parse(end) + 1);
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  if (state !== "valid") {
    await screen.findByText(state === "expired" ? "That free window has passed. What time would work for you?"
      : "Choose a free time in Calendar again before sending the attendee details.");
    expectNoSend();
    expect(composer()).toHaveValue("guest@example.com");
    expect(useOneConversationSession.getState().composerDraft?.attachment?.text).toBe(notes);
  } else {
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    const body = JSON.parse(String(stream.mock.calls[0][1]?.body));
    expect(body.threadId).toBe("qa-saved");
    const parts = body.messages.at(-1).content;
    expect(parts).toContainEqual({ type: "text", text: "guest@example.com" });
    const context = parts.find((part: { type: string }) => part.type === "document");
    expect(Buffer.from(context.source.value, "base64").toString()).toContain(start);
  }
  expect(useOneConversationSession.getState().composerDraft?.pendingSlot).toBeFalsy();
}, 15000);

it("opens Chat tasks only for the current saved editor", async () => {
  const availability = await import("@/lib/agent/chat-tasks-availability");
  vi.spyOn(availability, "chatTasksAvailable").mockReturnValue(true);
  const { choose, textPort } = await openSavedChat();
  const saved = textPort()!;
  expect(saved.projection.chatTasksAvailable).toBe(true);
  const event = { ...saved.projection, documentId: "test", ownerEpoch: "owner", revision: 1, updateSequence: 1,
    privacyGeneration: 0, sequence: 1, editRevision: 0, selectionStart: 0, selectionEnd: 0,
    kind: "action" as const, action: "open-chat-tasks" as const };
  await choose("Create new chat");
  expect(textPort()?.projection.chatTasksAvailable).toBe(false);
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  vi.mocked(ApiService.listAgentChatConversations).mockClear();
  act(() => { void saved.onAction(event); void textPort()?.onAction(event); });
  expect(ApiService.listAgentChatConversations).not.toHaveBeenCalled();
  const current = textPort()!;
  act(() => { void current.onAction({ ...event, context: current.projection.context }); });
  expect(await screen.findByText("Task panel opened")).toBeVisible();
}, 15000);
