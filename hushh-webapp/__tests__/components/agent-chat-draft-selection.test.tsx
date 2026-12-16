import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

it.each(["", "Saved chat edits"])("isolates unsent New text when returning to a saved secondary chat with draft %j", async savedDraft => {
  const row = { id: "qa-saved", title: "QA saved chat", is_main_chat: false, status: "active", message_count: 1 };
  const main = { ...row, id: "qa-main", title: "One", is_main_chat: true };
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({ conversations: [main, row] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    Response.json({ conversation_id: conversationId, messages: [{
      id: "answer-" + conversationId, role: "assistant", status: "complete", conversation_id: conversationId,
      content: conversationId === row.id ? "QA saved answer" : "QA Main answer",
    }] }));
  const composer = () => screen.getByRole("textbox", { name: "Message One" });
  const choose = async (name: string | RegExp) => {
    fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close chat history" })).toBeNull());
  };
  render(<AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
    <AgentChatWorkspace />
  </AgentDockProvider>);
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  if (savedDraft) fireEvent.change(composer(), { target: { value: savedDraft } });
  await choose("Create new chat");
  expect(composer()).toHaveValue("");
  expect(screen.queryByText("QA saved answer")).toBeNull();
  fireEvent.change(composer(), { target: { value: "Only in New" } });
  expect(composer()).toHaveValue("Only in New");
  await choose(/^QA saved chat/);
  await screen.findByText("QA saved answer");
  expect(composer()).toHaveValue(savedDraft);
  await choose("Create new chat");
  expect(composer()).toHaveValue("");
  expect(vi.mocked(ApiService.agentChatRequest).mock.calls.some(([, , streaming]) => streaming)).toBe(false);
}, 15_000);
