import { resetCalendarChatFixture, fixture } from "./calendar-chat-workspace-fixture";
import { Activity } from "react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

const title = (id: string) => `Chat ${id}`;
const answer = (id: string) => `Answer from ${id}`;
const row = (id: string, main = false) => ({ id, title: main ? "One" : title(id), is_main_chat: main,
  status: "active", message_count: 1 });

/** Opens chat A, then holds every later history read until the test settles it. */
async function openChatA() {
  let holding = false;
  const held: Record<string, Array<(outcome?: Error) => void>> = {};
  const reads: string[] = [];
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () =>
    Response.json({ conversations: [row("main", true), row("a"), row("b"), row("c")] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    reads.push(conversationId);
    if (holding) {
      const outcome = await new Promise<Error | undefined>(resolve => { (held[conversationId] ??= []).push(resolve); });
      if (outcome) throw outcome;
    }
    return Response.json({ conversation_id: conversationId, messages: [{ id: `answer-${conversationId}`,
      role: "assistant", status: "complete", conversation_id: conversationId, content: answer(conversationId) }] });
  });
  const tree = () => <AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace />
  </AgentDockProvider>;
  const view = render(tree());
  /** The tap is the last thing that runs: whatever follows sees the same frame. */
  const tap = async (id: string) => {
    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    const target = await screen.findByRole("button", { name: new RegExp(`^${id === "main" ? "One" : title(id)}`) });
    fireEvent.click(target);
  };
  const settle = async (id: string, error?: Error) => {
    await waitFor(() => expect(held[id]?.length).toBeGreaterThan(0));
    await act(async () => { held[id]!.splice(0).forEach(resolve => resolve(error)); });
  };
  await tap("a");
  await screen.findByText(answer("a"));
  holding = true;
  reads.length = 0;
  return { tap, settle, reads, rerender: () => view.rerender(tree()) };
}
const composer = () => screen.getByRole("textbox", { name: "Message One" });
const opening = (id: string) => screen.queryByRole("status", { name: `Opening ${title(id)}` });

it("shows the tapped chat's placeholder in the same frame, never the old messages", async () => {
  const { tap, settle } = await openChatA();
  await tap("b");
  expect(opening("b")).toBeVisible();
  expect(screen.getByText(answer("a"))).not.toBeVisible();
  await settle("b");
  expect(await screen.findByText(answer("b"))).toBeVisible();
  expect(opening("b")).toBeNull();
  expect(screen.queryByText(answer("a"))).toBeNull();
}, 15_000);

it("keeps only the last chat when an earlier one answers late", async () => {
  const { tap, settle } = await openChatA();
  await tap("b");
  await tap("c");
  expect(opening("c")).toBeVisible();
  expect(opening("b")).toBeNull();
  await settle("b");
  expect(screen.queryByText(answer("b"))).toBeNull();
  expect(opening("c")).toBeVisible();
  await settle("c");
  expect(await screen.findByText(answer("c"))).toBeVisible();
  expect(screen.queryByText(answer("b"))).toBeNull();
}, 15_000);

it("returns to the current chat at once when it is tapped again", async () => {
  const { tap, settle } = await openChatA();
  await tap("b");
  await tap("a");
  expect(opening("b")).toBeNull();
  expect(screen.getByText(answer("a"))).toBeVisible();
  await settle("b");
  expect(screen.getByText(answer("a"))).toBeVisible();
  expect(screen.queryByText(answer("b"))).toBeNull();
}, 15_000);

it("still opens a chat that is tapped twice, with one read", async () => {
  const { tap, settle, reads } = await openChatA();
  await tap("b");
  await tap("b");
  await waitFor(() => expect(reads).toEqual(["b"]));
  await settle("b");
  expect(await screen.findByText(answer("b"))).toBeVisible();
}, 15_000);

it("keeps each chat's draft, and holds sending until the chat is open", async () => {
  const { tap, settle } = await openChatA();
  fireEvent.change(composer(), { target: { value: "Draft for A" } });
  await tap("b");
  expect(composer()).toHaveValue("");
  fireEvent.change(composer(), { target: { value: "Draft for B" } });
  expect(screen.queryByRole("button", { name: "Send message" })?.hasAttribute("disabled") ?? true).toBe(true);
  fireEvent.submit(composer().closest("form")!);
  expect(vi.mocked(ApiService.agentChatRequest).mock.calls.some(([, , streaming]) => streaming)).toBe(false);
  expect(composer()).toHaveValue("Draft for B");
  await settle("b");
  await screen.findByText(answer("b"));
  expect(composer()).toHaveValue("Draft for B");
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  await tap("a");
  expect(composer()).toHaveValue("Draft for A");
}, 15_000);

it("goes back to the previous chat and its draft when the read fails", async () => {
  const { tap, settle } = await openChatA();
  fireEvent.change(composer(), { target: { value: "Draft for A" } });
  await tap("b");
  await settle("b", new Error("offline"));
  await waitFor(() => expect(opening("b")).toBeNull());
  expect(screen.getByText(answer("a"))).toBeVisible();
  expect(composer()).toHaveValue("Draft for A");
}, 15_000);

it("drops the placeholder and the late answer when the vault locks", async () => {
  const { tap, settle, rerender } = await openChatA();
  await tap("b");
  act(() => { fixture.vault.isVaultUnlocked = false; fixture.tokenAccess.available = false; rerender(); });
  expect(opening("b")).toBeNull();
  await settle("b");
  expect(screen.queryByText(answer("b"))).toBeNull();
}, 15_000);

it("shows the placeholder, not a blank page, while the first chat is restored", async () => {
  let release = () => {};
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ conversations: [row("main", true)] });
  });
  render(<AgentChatWorkspace />);
  expect(screen.getByRole("status", { name: "Opening conversation" })).toBeVisible();
  await waitFor(() => expect(ApiService.listAgentChatConversations).toHaveBeenCalled());
  await act(async () => { release(); });
  await waitFor(() => expect(screen.queryByRole("status", { name: "Opening conversation" })).toBeNull());
}, 15_000);

it("waits for the slide to settle before recounting messages and resumes after an interrupted return", async () => {
  const tree = (active: boolean) => (
    <Activity mode={active ? "visible" : "hidden"}><AgentChatWorkspace retainedCanonicalRoot /></Activity>
  );
  const view = render(tree(true));
  const transcript = screen.getByRole("region", { name: "Agent conversation history" });
  const rows = vi.spyOn(transcript, "querySelectorAll");
  const counted = () => rows.mock.calls.filter(([selector]) => selector === "[data-message-id]").length;
  await waitFor(() => expect(counted()).toBeGreaterThan(0));
  view.rerender(tree(false));
  rows.mockClear();
  const finish = beginMotion();
  try {
    view.rerender(tree(true));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 155)); });
    expect(counted()).toBe(0);
    view.rerender(tree(false));
    view.rerender(tree(true));
    view.rerender(tree(false));
    view.rerender(tree(true));
    act(() => finish());
    await waitFor(() => expect(counted()).toBe(1));
  } finally {
    finish();
  }
});
