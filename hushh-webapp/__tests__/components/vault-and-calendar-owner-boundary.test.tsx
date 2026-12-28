import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import result from "../../../consent-protocol/tests/fixtures/calendar/chat_proposal_result.json";
import { calendarChatStream as sse } from "../fixtures/calendar-chat-stream";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { ApiService } from "@/lib/services/api-service";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

function workspace() {
  return render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
}

it("offers the empty Vault editor directly in a settled chat without model streaming", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockRejectedValue(new Error("unexpected stream"));
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Save my website login for example.org" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByRole("button", { name: "Add website login in Vault" });
  await screen.findByText(/Open the encrypted Vault form/);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
  expect(stream).not.toHaveBeenCalled();
});

it("requires explicit approval for a Calendar card with guests even when autoExecute is set", async () => {
  const payload = { ...result.directive.payload, attendees: ["ari@example.com"], sendUpdates: false,
    autoExecute: true, summary: "Add Call to your calendar?" };
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
    sse("tool", { ...result, directive: { ...result.directive, payload } }));
  const execute = vi.spyOn(GoogleCalendarService, "executeProposal")
    .mockResolvedValue({ detail: "Added Call to your calendar." } as never);
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Add a call to my calendar" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const approve = await screen.findByRole("button", { name: "Add to Calendar" });
  expect(execute).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
});
