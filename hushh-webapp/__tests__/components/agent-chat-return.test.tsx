import { fixture as chat, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { Activity } from "react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as navigation from "next/navigation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { __resetSettledChatWakeForTests } from "@/lib/agent/use-settled-chat-wake";
import { publishValidatedAuthSessionPrincipal, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { clearAgentChatHistoryCache } from "@/lib/agent/agent-chat-history-cache";
import { requestMemoryEdit } from "@/lib/agent/memory-edit-handoff";
import { ApiService } from "@/lib/services/api-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const wake = vi.hoisted(() => ({ value: {
  isChecking: false, isWaking: false, isWarmingUp: false, wakeNow: () => undefined,
  livePresence: "awake" as string | null, state: "active" as string | null, health: "healthy" as string | null,
} }));
vi.mock("@/lib/agent/use-chat-agent-wake", () => ({ useChatAgentWake: () => wake.value }));

const settled = { ...wake.value };
beforeEach(() => { resetCalendarChatFixture(); __resetSettledChatWakeForTests(); wake.value = { ...settled }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

const HEIGHT = 600;
const tree = (active: boolean) => (
  <AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
    <Activity mode={active ? "visible" : "hidden"}><AgentChatWorkspace retainedCanonicalRoot /></Activity>
  </AgentDockProvider>
);
const pause = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const history = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: `m${index + 1}`, role: index % 2 ? "assistant" : "user", status: "complete",
  conversation_id: "main", content: `text ${index + 1}` }));

/** The chat with a layout: jsdom has none, and a browser drops the scroll place of a hidden element. */
async function openChat() {
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({ conversations: [
    { id: "main", title: "One", is_main_chat: true, status: "active", message_count: 4 }] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () =>
    Response.json({ conversation_id: "main", messages: history(4) }));
  const view = render(tree(true));
  await screen.findByText("text 4");
  await pause(200);
  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const layout = { top: 1400, height: 2000 };
  Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => HEIGHT });
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => layout.top, set: value => { layout.top = value; } });
  // Rows sit 400 px apart, and the end closes the thread.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === transcript) return new DOMRect(0, 0, 390, HEIGHT);
    if (this.parentElement && transcript.contains(this) && this.matches("div[aria-hidden=true].h-px")) {
      return new DOMRect(0, layout.height - layout.top, 390, 1);
    }
    const row = [...transcript.querySelectorAll("[data-message-id]")].indexOf(this);
    return row < 0 ? new DOMRect() : new DOMRect(0, row * 400 - layout.top, 390, 380);
  });
  transcript.scrollTo = ((options: ScrollToOptions) => { layout.top = options.top ?? layout.top; }) as typeof transcript.scrollTo;
  const scroll = (top: number) => { layout.top = top; fireEvent.scroll(transcript); };
  const read = (top: number) => {
    fireEvent.wheel(transcript);
    scroll(1400);
    scroll(top);
  };
  const leave = () => { view.rerender(tree(false)); layout.top = 0; };
  return { view, transcript, layout, scroll, read, leave, back: () => view.rerender(tree(true)) };
}

it("is where the reader left it on the first frame, while the tab is still sliding in", async () => {
  const { layout, read, leave, back, scroll } = await openChat();
  read(500);
  leave();
  const finish = beginMotion();
  try {
    back();
    // Nothing has run since the commit: this is what the first frame shows.
    expect(layout.top).toBe(500);
    scroll(500);
    expect(layout.top).toBe(500);
  } finally { act(() => finish()); }
  await pause();
  expect(layout.top).toBe(500);
  leave();
  back();
  expect(layout.top).toBe(500);
}, 20_000);

it("is at the latest message on the first frame when it was left there", async () => {
  const { layout, read, leave, back } = await openChat();
  read(1380);
  leave();
  layout.height = 2600;
  const finish = beginMotion();
  try { back(); expect(layout.top).toBe(2000); } finally { act(() => finish()); }
}, 20_000);

it("does not take the browser's own reset for the reader scrolling", async () => {
  const { layout, read, leave, back, scroll, transcript } = await openChat();
  read(500);
  leave();
  // The reset arrives while the tab is away.
  fireEvent.scroll(transcript);
  back();
  expect(layout.top).toBe(500);
  // Once back, the reader's own move wins over the kept place.
  await pause(700);
  scroll(300);
  leave();
  back();
  expect(layout.top).toBe(300);
}, 20_000);

/** Sends a message whose answer is held until `answer` is called. */
async function ask() {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const push = (event: string, payload: unknown) =>
    channel.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (path !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      channel = controller;
      controller.enqueue(encoder.encode(`event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\n`));
    } }), { headers: { "Content-Type": "text/event-stream" } });
  });
  const chat = await openChat();
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "And later?" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(channel).toBeDefined());
  await pause(300);
  return { ...chat, answer: async () => {
    await act(async () => {
      push("message", { id: "late", author: "one", content: { parts: [{ text: "Here is the late answer." }] } });
      push("done", {});
      channel.close();
    });
    await pause(900);
  } };
}

it("keeps the place when One answers while away, and offers the new reply in one tap", async () => {
  try {
    const { layout, read, leave, back, answer } = await ask();
    read(500);
    leave();
    await answer();
    layout.height = 2600;
    back();
    expect(layout.top).toBe(500);
    const button = await screen.findByRole("button", { name: /^New reply/ });
    expect(button).toHaveTextContent("New reply");
    expect(screen.getByText("Here is the late answer.")).toBeInTheDocument();
    expect(layout.top).toBe(500);
    fireEvent.click(button);
    expect(layout.top).toBe(2000);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^New reply/ })).toBeNull());
  } finally { vi.unstubAllEnvs(); }
}, 20_000);

it("lands on the new reply when it was left at the end", async () => {
  try {
    const { layout, read, leave, back, answer } = await ask();
    read(1390);
    leave();
    await answer();
    layout.height = 2600;
    back();
    expect(layout.top).toBe(2000);
    expect(screen.queryByRole("button", { name: /^New reply/ })).toBeNull();
  } finally { vi.unstubAllEnvs(); }
}, 20_000);

it("shows no loading words or pose when it asks an agent again that already answered", async () => {
  const { leave, back } = await openChat();
  const status = () => screen.getByTestId("agent-chat-header-status").textContent;
  const pill = () => document.querySelector("[data-agent-chat-identity-pill]")!.getAttribute("data-agent-state");
  await waitFor(() => expect(pill()).toBe("online"));
  const quiet = status();
  for (const again of [
    { isChecking: true, livePresence: null },
    { isWaking: true, isWarmingUp: true, livePresence: "waking" },
    { livePresence: "unknown" },
  ]) {
    leave();
    wake.value = { ...settled, ...again };
    back();
    await pause(120);
    expect(pill()).toBe("online");
    expect(status()).toBe(quiet);
    expect(screen.queryByRole("status", { name: /^Opening/ })).toBeNull();
  }
  // Real trouble is still said.
  leave();
  wake.value = { ...settled, livePresence: "gone" };
  back();
  await waitFor(() => expect(pill()).toBe("error"));
}, 20_000);

it("shows the first start until the agent has answered once", async () => {
  wake.value = { ...settled, isChecking: true, livePresence: null };
  await openChat();
  expect(document.querySelector("[data-agent-chat-identity-pill]")!.getAttribute("data-agent-state")).toBe("starting");
}, 20_000);

it("opens memory editing from another screen once, in this chat, and Done takes the person back", async () => {
  const { leave, back } = await openChat();
  const ownerId = snapshotValidatedAuthSessionOwner()!.userId;
  leave();
  act(() => { expect(requestMemoryEdit({ ownerId, returnTo: "/one/files?tab=wiki" })).toBe(true); });
  expect(screen.queryByTestId("memory-edit-chat-card")).toBeNull();
  back();
  const card = await screen.findByTestId("memory-edit-chat-card");
  expect(screen.getByRole("region", { name: "Agent conversation history" })).toContainElement(card);
  expect(card).toBeVisible();
  // It joins no message and starts no turn.
  expect(card.closest("[data-message-id]")).toBeNull();
  leave();
  back();
  expect(await screen.findByTestId("memory-edit-chat-card")).toBe(card);
  fireEvent.click(within(card).getByRole("button", { name: "Done" }));
  expect(chat.router.push).toHaveBeenCalledWith("/one/files?tab=wiki");
  expect(screen.queryByTestId("memory-edit-chat-card")).toBeNull();
  leave();
  back();
  await pause();
  expect(screen.queryByTestId("memory-edit-chat-card")).toBeNull();
}, 20_000);

it("keeps an empty Welcome chat scrolled with zero skeletons across Chat -> Connect -> Chat and Chat -> Finance -> Chat", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  let listCalls = 0;
  let releasePendingList: (() => void) | null = null;
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    listCalls += 1;
    if (listCalls === 1) {
      return Response.json({ conversations: [] });
    }
    await new Promise<void>((resolve) => { releasePendingList = resolve; });
    return Response.json({ conversations: [] });
  });
  const encoder = new TextEncoder();
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (route) => {
    if (route === "agent-chat/events") {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            try {
              controller.enqueue(encoder.encode('event: snapshot\ndata: {"active":[]}\n\n'));
            } catch {
              // stream aborted
            }
          }, 40);
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({});
  });

  const view = render(tree(true));
  await waitFor(() => expect(screen.queryByRole("status", { name: /^Opening/ })).toBeNull());
  await pause(120);

  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const layout = { top: 0, height: 883 };
  Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => 560 });
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => layout.top, set: (v) => { layout.top = v; } });
  transcript.scrollTo = ((options: ScrollToOptions) => { layout.top = options.top ?? layout.top; }) as typeof transcript.scrollTo;

  // Scroll the Welcome screen to 129px before leaving Chat.
  layout.top = 129;
  fireEvent.scroll(transcript);
  await pause(50);

  // Leave Chat -> Connect (both pathname and Activity change, plus cold cache & silent token renewal).
  path.mockReturnValue("/one/connect");
  view.rerender(tree(false));
  layout.top = 0;
  clearAgentChatHistoryCache("owner");
  act(() => { advanceVaultSessionEpoch({ renewal: true }); });

  // Return Connect -> Chat: frame 1 and post-SSE-snapshot (+180ms) must stay at 129px with ZERO skeletons.
  path.mockReturnValue("/");
  view.rerender(tree(true));
  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  await pause(180);
  expect(listCalls).toBeGreaterThanOrEqual(2);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.queryByRole("status", { name: /^Opening/ })).toBeNull();
  expect(layout.top).toBe(129);
  expect(screen.getByRole("region", { name: "Agent conversation history" })).toBe(transcript);

  // Leave Chat -> Finance -> Chat: same invariant.
  path.mockReturnValue("/one/finance");
  view.rerender(tree(false));
  layout.top = 0;
  path.mockReturnValue("/");
  view.rerender(tree(true));
  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  await pause(180);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(layout.top).toBe(129);

  releasePendingList?.();
}, 20_000);

it("keeps a zero-message pinned main chat and loaded main chat free of skeletons across real pathname + Activity returns", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: [{ id: "main", title: "One", is_main_chat: true, status: "active", message_count: 0 }] }),
  );
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () =>
    Response.json({ conversation_id: "main", messages: [] }),
  );

  const view = render(tree(true));
  await waitFor(() => expect(screen.queryByRole("status", { name: /^Opening/ })).toBeNull());
  await pause(100);

  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const layout = { top: 0, height: 883 };
  Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => 560 });
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => layout.top, set: (v) => { layout.top = v; } });
  transcript.scrollTo = ((options: ScrollToOptions) => { layout.top = options.top ?? layout.top; }) as typeof transcript.scrollTo;

  layout.top = 129;
  fireEvent.scroll(transcript);

  // Leave to Connect + silent token renewal + return to Chat.
  path.mockReturnValue("/one/connect");
  view.rerender(tree(false));
  layout.top = 0;
  act(() => { advanceVaultSessionEpoch({ renewal: true }); });
  path.mockReturnValue("/");
  view.rerender(tree(true));

  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  await pause(150);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(layout.top).toBe(129);
}, 20_000);

it("keeps a loaded conversation scrolled with zero skeletons across real pathname + Activity returns and defers dock stack measurement off commit", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  const dockTree = (active: boolean) => (
    <AgentDockProvider>
      <AgentDockVoiceBoundary>
        <RetainedAgentBar>{null}</RetainedAgentBar>
      </AgentDockVoiceBoundary>
      <Activity mode={active ? "visible" : "hidden"}><AgentChatWorkspace retainedCanonicalRoot /></Activity>
    </AgentDockProvider>
  );
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({ conversations: [
    { id: "main", title: "One", is_main_chat: true, status: "active", message_count: 4 }] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () =>
    Response.json({ conversation_id: "main", messages: history(4) }));
  const view = render(dockTree(true));
  await screen.findByText("text 4");
  await pause(200);
  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const layout = { top: 1400, height: 2000 };
  Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => HEIGHT });
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => layout.top, set: value => { layout.top = value; } });
  transcript.scrollTo = ((options: ScrollToOptions) => { layout.top = options.top ?? layout.top; }) as typeof transcript.scrollTo;
  fireEvent.wheel(transcript);
  layout.top = 1400;
  fireEvent.scroll(transcript);
  layout.top = 500;
  fireEvent.scroll(transcript);

  // Leave Chat -> Connect with real pathname + Activity toggle.
  path.mockReturnValue("/one/connect");
  view.rerender(dockTree(false));
  layout.top = 0;

  // Instrument dock frame ([data-agent-bar-shell]) getBoundingClientRect right before returning to Chat.
  const dockFrame = document.querySelector<HTMLElement>("[data-agent-bar-shell]");
  expect(dockFrame).not.toBeNull();
  const dockRectSpy = vi.spyOn(dockFrame!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 500, 390, 72));
  dockRectSpy.mockClear();

  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });

  try {
    path.mockReturnValue("/");
    view.rerender(dockTree(true));

    // Zero synchronous forced reflow on the dock frame during Into-Chat effect commit.
    expect(dockRectSpy).not.toHaveBeenCalled();
    expect(layout.top).toBe(500);
    expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
    expect(screen.getByText("text 4")).toBeInTheDocument();

    // Deferred measurement runs cleanly on the next animation frame.
    act(() => {
      const queued = rafQueue.splice(0);
      queued.forEach((cb) => cb(16));
    });
    expect(dockRectSpy).toHaveBeenCalled();
  } finally {
    rafSpy.mockRestore();
  }

  await pause(120);
  expect(layout.top).toBe(500);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.getByRole("region", { name: "Agent conversation history" })).toBe(transcript);
}, 20_000);

it("retries silently with zero skeletons and keeps scroll intact on Chat -> Connect -> Chat and Chat -> Finance -> Chat after a failed initial load, while Retry conversation and recovery still work", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  let listCalls = 0;
  let shouldSucceed = false;
  let releaseRetry: (() => void) | null = null;
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    listCalls += 1;
    if (listCalls >= 2 && releaseRetry === null && !shouldSucceed) {
      await new Promise<void>((resolve) => { releaseRetry = resolve; });
    }
    if (!shouldSucceed) {
      return Response.json({ error: "POD_DIRECT_NOT_READY" }, { status: 409 });
    }
    return Response.json({
      conversations: [{ id: "main", title: "One", is_main_chat: true, status: "active", message_count: 2 }],
    });
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () =>
    Response.json({ conversation_id: "main", messages: history(2) }),
  );

  const view = render(tree(true));
  const retryButton = await screen.findByRole("button", { name: "Retry conversation" });
  expect(retryButton).toBeInTheDocument();
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(listCalls).toBe(1);

  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const layout = { top: 0, height: 883 };
  Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => 560 });
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => layout.height });
  Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => layout.top, set: (v) => { layout.top = v; } });
  transcript.scrollTo = ((options: ScrollToOptions) => { layout.top = options.top ?? layout.top; }) as typeof transcript.scrollTo;

  // Scroll the failed-slot Chat view (e.g. with open-ended arrival cards) to 129px.
  layout.top = 129;
  fireEvent.scroll(transcript);
  await pause(50);

  // Leave Chat -> Connect -> Chat: silent background retry runs with ZERO skeletons,
  // existing alert/cards stay mounted, and scroll stays pinned at 129px while in flight and after settling.
  path.mockReturnValue("/one/connect");
  view.rerender(tree(false));
  layout.top = 0;
  path.mockReturnValue("/");
  view.rerender(tree(true));

  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry conversation" })).toBeInTheDocument();
  await waitFor(() => expect(listCalls).toBe(2));
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry conversation" })).toBeInTheDocument();
  expect(layout.top).toBe(129);
  act(() => { releaseRetry?.(); releaseRetry = null; });
  await pause(120);
  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry conversation" })).toBeInTheDocument();

  // Leave Chat -> Finance -> Chat: same invariant while pod still fails.
  path.mockReturnValue("/one/finance");
  view.rerender(tree(false));
  layout.top = 0;
  path.mockReturnValue("/");
  view.rerender(tree(true));

  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  await waitFor(() => expect(listCalls).toBe(3));
  act(() => { releaseRetry?.(); releaseRetry = null; });
  await pause(120);
  expect(layout.top).toBe(129);
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry conversation" })).toBeInTheDocument();

  // Explicit Retry conversation tap clears the failed banner immediately and restores the thread.
  shouldSucceed = true;
  fireEvent.click(screen.getByRole("button", { name: "Retry conversation" }));
  await screen.findByText("text 2");
  expect(screen.queryByRole("button", { name: "Retry conversation" })).toBeNull();
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
}, 20_000);

it("silently recovers a failed Chat slot on return when the pod wakes up while away without flashing skeletons", async () => {
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  let shouldSucceed = false;
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    if (!shouldSucceed) {
      return Response.json({ error: "POD_DIRECT_NOT_READY" }, { status: 409 });
    }
    return Response.json({
      conversations: [{ id: "main", title: "One", is_main_chat: true, status: "active", message_count: 2 }],
    });
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () =>
    Response.json({ conversation_id: "main", messages: history(2) }),
  );

  const view = render(tree(true));
  await screen.findByRole("button", { name: "Retry conversation" });

  // Leave to Connect; pod finishes waking while away.
  path.mockReturnValue("/one/connect");
  view.rerender(tree(false));
  shouldSucceed = true;

  // Return to Chat: zero skeleton flash on frame 1, and quiet background retry restores messages.
  path.mockReturnValue("/");
  view.rerender(tree(true));
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
  await screen.findByText("text 2");
  expect(screen.queryByRole("button", { name: "Retry conversation" })).toBeNull();
  expect(screen.queryByTestId("agent-chat-opening")).toBeNull();
}, 20_000);
