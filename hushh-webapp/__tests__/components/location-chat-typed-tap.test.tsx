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
  return { share: vi.fn(), reply: vi.fn(), waiting: null as null | { actionId: string; names: string[] } };
});

// The card's own rules are tested with the card. This is what the chat does with its answer.
vi.mock("@/components/agent/location-chat-action-panel", () => ({
  LocationChatActionPanel: function Panel({ proposal, onConversationReply }: {
    proposal: { id: string };
    onConversationReply?: (id: string, handle: LocationConversationReply | null) => void;
  }) {
    useEffect(() => { onConversationReply?.(proposal.id, Object.assign((...args: Parameters<LocationConversationReply>) => card.reply(...args), { waiting: card.waiting })); }, [onConversationReply, proposal.id]);
    return <button type="button" data-testid="location-chat-confirm" onClick={card.share}>Share</button>;
  },
}));

beforeEach(() => { resetCalendarChatFixture(); card.reply.mockReset(); card.share.mockReset(); card.waiting = null; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

/** Opens the real chat with one Location card. Later turns are answered by `next`. */
async function open(action: string, next?: (waiting: Record<string, unknown> | undefined) => unknown) {
  const events = [
    { type: "RUN_STARTED", threadId: "same-conversation", runId: "run-location" },
    { type: "TOOL_CALL_START", toolCallId: "loc", toolCallName: "propose_location_action" },
    { type: "TOOL_CALL_ARGS", toolCallId: "loc", delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId: "loc" },
    { type: "TOOL_CALL_RESULT", messageId: "loc-result", toolCallId: "loc", role: "tool", content: JSON.stringify({
      type: "location.chat_action", id: "11111111-1111-4111-8111-111111111111", action, people: ["Ankit"], conversation: true,
    }) },
    { type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-location" },
  ];
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async (_path, init) => {
    const waiting = JSON.parse(String(init?.body)).forwardedProps?.screenContext?.waiting_card;
    const answer = next && stream.mock.calls.length > 1 ? next(waiting) : null;
    const sent = answer ? [events[0], { type: "STATE_DELTA", delta: [
      { op: "add", path: "/hussh:pending_directive:chat.answer_card", value: answer }] }, events.at(-1)] : events;
    return new Response(sent.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  const send = async (text: string) => {
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: text } });
    // Location only takes real typing. Unlike a dispatched click, this submit counts as real.
    await act(async () => { composer.form!.requestSubmit(); });
  };
  await send("Something about location for Ankit");
  await screen.findByTestId("location-chat-confirm");
  return { stream, send };
}

it("points a typed yes at the Location button and shares nothing", async () => {
  card.reply.mockReturnValue({ tap: "Share" });
  const { stream, send } = await open("share_live");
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

it.each([
  ["location.send_request", "ask", [1], "confirm"],
  ["location.add_emergency_contact", "sms_contacts", [], "cancel"],
])("answers %s in the owner's words, on the same card", async (actionId, action, approve, decision) => {
  card.reply.mockReturnValue(false);
  card.waiting = { actionId, names: ["Ankit"] };
  let told: Record<string, unknown> | undefined;
  const { send } = await open(action, (waiting) => {
    told = waiting;
    return { kind: "action", payload: { actionId: "chat.answer_card", slots: {
      cardId: waiting?.card_id, approve, decline: approve.length ? [] : [1], more: false } } };
  });
  await send("avan kitta kelu da");
  await waitFor(() => expect(card.reply).toHaveBeenCalledWith("", undefined, decision));
  expect(told).toMatchObject({ action_id: actionId, options: ["Ankit"], can_pick_some: false });
}, 20_000);

it("never offers a tap-only Location card for words, even if the card says so", async () => {
  card.reply.mockReturnValue(false);
  card.waiting = { actionId: "location.share_live", names: ["Ankit"] };
  let told: unknown = "not asked";
  const { send } = await open("share_live", (waiting) => {
    told = waiting;
    return { kind: "action", payload: { actionId: "chat.answer_card", slots: { cardId: "11111111-1111-4111-8111-111111111111", approve: [1], decline: [], more: false } } };
  });
  await send("pls share location");
  await screen.findByText("That didn\u2019t go through. If the card is still there, use its button.");
  expect(told).toBeUndefined();
  expect(card.reply).not.toHaveBeenCalledWith("", undefined, "confirm");
  expect(card.share).not.toHaveBeenCalled();
}, 20_000);
