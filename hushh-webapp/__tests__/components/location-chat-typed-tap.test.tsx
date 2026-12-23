import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import type { LocationConversationReply } from "@/lib/agent/main-chat-location-conversation";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";

const card = vi.hoisted(() => {
  // Read once when the chat module loads.
  process.env.NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED = "true";
  return { share: vi.fn(), reply: vi.fn() };
});

// The card's own rules are tested with the card. This is what the chat does with its answer.
vi.mock("@/components/agent/location-chat-action-panel", () => ({
  LocationChatActionPanel: function Panel({ proposal, onConversationReply }: {
    proposal: { id: string };
    onConversationReply?: (id: string, handle: LocationConversationReply | null) => void;
  }) {
    useEffect(() => { onConversationReply?.(proposal.id, card.reply); }, [onConversationReply, proposal.id]);
    return <button type="button" data-testid="location-chat-confirm" onClick={card.share}>Share</button>;
  },
}));

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

it("points a typed yes at the Location button and shares nothing", async () => {
  card.reply.mockReturnValue({ tap: "Share" });
  const events = [
    { type: "RUN_STARTED", threadId: "same-conversation", runId: "run-location" },
    { type: "TOOL_CALL_START", toolCallId: "loc", toolCallName: "propose_location_action" },
    { type: "TOOL_CALL_ARGS", toolCallId: "loc", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "loc" },
    { type: "TOOL_CALL_RESULT", messageId: "loc-result", toolCallId: "loc", role: "tool", content: JSON.stringify({
      type: "location.chat_action", id: "11111111-1111-4111-8111-111111111111", action: "share_live", people: ["Ankit"], conversation: true,
    }) },
    { type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-location" },
  ];
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }));
  render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  const send = async (text: string) => {
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: text } });
    // Location only takes real typing. Unlike a dispatched click, this submit counts as real.
    await act(async () => { composer.form!.requestSubmit(); });
  };
  await send("Share my location with Ankit");
  await screen.findByTestId("location-chat-confirm");

  await send("yes");
  await screen.findByText("Tap Share to confirm.");
  expect(card.reply).toHaveBeenCalledOnce();
  expect(card.share).not.toHaveBeenCalled();
  expect(stream).toHaveBeenCalledOnce();
  // The same card still answers the next message.
  await send("ama");
  await waitFor(() => expect(card.reply).toHaveBeenCalledTimes(2));
  expect(card.share).not.toHaveBeenCalled();
}, 20_000);
