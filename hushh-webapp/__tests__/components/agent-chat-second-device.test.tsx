import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider } from "@/components/agent/agent-dock";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";

beforeEach(resetCalendarChatFixture);
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

function liveStream() {
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } });
  return {
    response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    push: (event: string, payload: unknown) => act(async () => {
      channel.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
    }),
  };
}

const row = (id: string, role: string, content: string) =>
  ({ id, role, content, status: "complete", conversation_id: "main" });
const before = [row("m1", "user", "first question"), row("m2", "assistant", "first answer")];
const question = row("m3", "user", "asked on the phone");
const run = { conversationId: "main", transport: "native-adk-v1", startedAt: 1 };

function openMainChat() {
  const events = liveStream();
  const answer = liveStream();
  const pod = { saved: before, busy: false };
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: [{ id: "main", title: "One", is_main_chat: true, status: "active", message_count: 2 }],
  }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () => pod.busy
    ? Response.json({ code: "SANDBOX_OWNER_BUSY" }, { status: 503 })
    : Response.json({ conversation_id: "main", messages: pod.saved }));
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (route) => {
    if (route === "agent-chat/events") return events.response;
    if (route === "agent-chat/runs/main/stream") return answer.response;
    return Response.json({});
  });
  render(<AgentDockProvider><AgentChatWorkspace retainedCanonicalRoot /></AgentDockProvider>);
  return { events, answer, pod };
}

it("shows a question from another device before One's first words", async () => {
  const { events, answer, pod } = openMainChat();
  // The answer to this one was stopped, so nothing follows it.
  const stopped = [...before, row("stopped", "user", "stopped question")];
  pod.saved = stopped;
  await screen.findByText("stopped question");
  await events.push("snapshot", { active: [] });
  await events.push("run_started", run);
  pod.saved = [...stopped, question];
  const shown = await screen.findByText("asked on the phone", undefined, { timeout: 3_000 });

  await answer.push("start", { sessionId: "main" });
  await answer.push("message", {
    author: "one", partial: true, id: "a1", content: { parts: [{ text: "Half an answer" }] },
  });
  expect(shown.compareDocumentPosition(await screen.findByText(/Half an answer/)))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.getAllByText("asked on the phone")).toHaveLength(1);
}, 20_000);

it("shows a question from another device that is saved after its answer starts", async () => {
  const { events, answer, pod } = openMainChat();
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  await events.push("run_started", run);
  await answer.push("start", { sessionId: "main" });
  await answer.push("message", {
    author: "one", partial: true, id: "a1", content: { parts: [{ text: "Half an answer" }] },
  });
  await screen.findByText(/Half an answer/, undefined, { timeout: 7_000 });
  expect(screen.queryByText("asked on the phone")).toBeNull();

  pod.saved = [...before, question];
  const shown = await screen.findByText("asked on the phone", undefined, { timeout: 5_000 });
  expect(shown.compareDocumentPosition(screen.getByText(/Half an answer/)))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);

  pod.busy = true;
  await answer.push("message", {
    author: "one", partial: false, id: "a1", content: { parts: [{ text: "The full answer" }] },
  });
  await answer.push("done", {});
  await events.push("run_finished", run);
  pod.saved = [...before, question, row("m4", "assistant", "The saved answer")];
  pod.busy = false;
  await waitFor(() => expect(screen.getByText("The saved answer")).toBeInTheDocument(), { timeout: 8_000 });
  expect(screen.getAllByText("asked on the phone")).toHaveLength(1);
}, 20_000);

it("shows a question from another device that repeats the one before", async () => {
  const { events, pod } = openMainChat();
  pod.saved = [row("m1", "user", "yes"), row("m2", "assistant", "first answer")];
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  await events.push("run_started", run);
  expect(screen.getAllByText("yes")).toHaveLength(1);
  pod.saved = [...pod.saved, row("m3", "user", "yes")];
  await waitFor(() => expect(screen.getAllByText("yes")).toHaveLength(2), { timeout: 5_000 });
}, 20_000);

it("shows a question once when the chat reloads at the same moment", async () => {
  const { events, answer, pod } = openMainChat();
  pod.saved = [row("m1", "user", "yes"), row("m2", "assistant", "first answer")];
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  await events.push("run_started", run);
  await answer.push("start", { sessionId: "main" });
  await answer.push("message", {
    author: "one", partial: false, id: "a1", content: { parts: [{ text: "second answer" }] },
  });
  let reload!: (response: Response) => void;
  const reloading = new Promise<Response>((resolve) => { reload = resolve; });
  vi.mocked(ApiService.getAgentChatHistory).mockReturnValue(reloading);
  await answer.push("done", {});
  await events.push("run_finished", run);
  // The next look for the question waits for the same response as the reload.
  await act(() => new Promise((resolve) => window.setTimeout(resolve, 2_500)));
  await act(async () => reload(Response.json({
    conversation_id: "main",
    messages: [...pod.saved, row("m3", "user", "yes"), row("m4", "assistant", "second answer")],
  })));
  await waitFor(() => expect(screen.getAllByText("yes").length).toBeGreaterThan(1));
  expect(screen.getAllByText("yes")).toHaveLength(2);
}, 20_000);

const words = (text: string) => ({
  author: "one", partial: true, id: "a1", content: { parts: [{ text }] },
});
const wait = (ms: number) => act(() => new Promise((resolve) => window.setTimeout(resolve, ms)));

it("keeps an answer back until its question is there", async () => {
  const { events, answer, pod } = openMainChat();
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  await events.push("run_started", run);
  await answer.push("start", { sessionId: "main" });
  await answer.push("message", words("Half an answer"));
  await wait(300);
  expect(screen.queryByText(/Half an answer/)).toBeNull();

  pod.saved = [...before, question];
  const shown = await screen.findByText(/Half an answer/, undefined, { timeout: 2_000 });
  expect(screen.getByText("asked on the phone").compareDocumentPosition(shown))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
}, 20_000);

it("shows a finished answer with its question when the agent was busy", async () => {
  const { events, answer, pod } = openMainChat();
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  pod.busy = true;
  await events.push("run_started", run);
  await answer.push("start", { sessionId: "main" });
  await answer.push("message", { ...words("The full answer"), partial: false });
  await answer.push("done", {});
  await events.push("run_finished", run);
  await wait(300);
  expect(screen.queryByText("The full answer")).toBeNull();

  pod.saved = [...before, question, row("m4", "assistant", "The full answer")];
  pod.busy = false;
  const shown = await screen.findByText("The full answer", undefined, { timeout: 4_000 });
  expect(screen.getByText("asked on the phone").compareDocumentPosition(shown))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
}, 20_000);

it("shows an answer without its question when the agent stays busy", async () => {
  const { events, answer, pod } = openMainChat();
  await screen.findByText("first answer");
  await events.push("snapshot", { active: [] });
  pod.busy = true;
  await events.push("run_started", run);
  await answer.push("start", { sessionId: "main" });
  await answer.push("message", words("Half an answer"));
  await screen.findByText(/Half an answer/, undefined, { timeout: 7_000 });
}, 20_000);
