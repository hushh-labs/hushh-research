// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import * as readiness from "@/lib/one-voice/readiness";
import * as profile from "@/lib/navigation/profile-pane";
import * as guard from "@/lib/pkm/secret-span-guard";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { ApiService } from "@/lib/services/api-service";

beforeEach(resetCalendarChatFixture);
afterEach(() => {
  cleanup();
  useAgentVoiceState.getState().reset();
  vi.restoreAllMocks();
  publishValidatedAuthSessionPrincipal(null);
});

function workspace() {
  return <AgentDockProvider>
    <AgentDockVoiceBoundary><RetainedAgentBar><AgentBarSurface /></RetainedAgentBar></AgentDockVoiceBoundary>
    <AgentChatWorkspace />
  </AgentDockProvider>;
}

it("explains the unavailable mic by the editor and removes the reason when voice is ready", async () => {
  const hosting = vi.spyOn(profile, "openProfilePane").mockImplementation(() => undefined);
  const live = vi.spyOn(readiness, "useOneVoiceLiveEnabled").mockReturnValue(false);
  const status = vi.spyOn(readiness, "useOneVoiceReadiness").mockReturnValue({
    status: "unknown", liveEnabled: false, model: null, location: null, wsPath: null,
  });
  const view = render(workspace());
  const mic = await screen.findByRole("button", { name: "Start voice mode" });
  const dock = within(mic.closest<HTMLElement>("[data-agent-bar-shell]")!);
  expect(dock.getByText("Checking voice connection…")).toBeVisible();
  expect(mic).toBeDisabled();
  expect(dock.queryByRole("button", { name: "Hosting" })).toBeNull();
  status.mockReturnValue({ status: "resolved", deploymentTarget: "user_azure", microphoneOwner: "none",
    serverStatus: "disabled", liveEnabled: false, model: null, location: null, wsPath: "" });
  view.rerender(workspace());
  expect(dock.getByText(/voice unavailable on Azure/i)).toBeVisible();
  expect(mic).toHaveAttribute("aria-description", expect.stringMatching(/Azure/));
  const composer = dock.getByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  fireEvent.change(composer, { target: { value: "Keep my draft" } });
  fireEvent.click(dock.getByRole("button", { name: "Hosting" }));
  expect(hosting).toHaveBeenCalledWith(expect.any(String), expect.any(String),
    { panel: "hosting", detail: null }, { returnsToOrigin: true });
  live.mockReturnValue(true);
  view.rerender(workspace());
  expect(dock.queryByText(/voice unavailable/i)).toBeNull();
  expect(mic).toBeEnabled();
  expect(composer).toHaveValue("Keep my draft");
});

it.each(["rejection", "voice activation"])("blocks pending starter suggestions through %s", async (reason) => {
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  render(workspace());
  const group = await screen.findByRole("group", { name: "Suggestions" });
  const [first, second] = within(group).getAllByRole("button");
  await waitFor(() => expect(first).toBeEnabled());
  vi.spyOn(guard, "planSecretCaptures").mockReturnValueOnce({
    captures: [{ id: "example", kind: "government_id", value: "synthetic", patternId: "test", label: "Example",
      fileTo: "none", offerNoun: null }], render: () => ["Example"],
  });
  let finish!: () => void;
  const save = vi.spyOn(SecretsVaultService, "saveCaptures").mockImplementationOnce(
    () => new Promise((resolve, reject) => {
      finish = () => reason === "rejection"
        ? reject(new Error("test refusal"))
        : resolve({ ok: true, resolved: new Map() });
    }),
  );
  fireEvent.click(first!);
  expect(save).toHaveBeenCalledOnce();
  expect(first).toBeDisabled();
  expect(second).toBeDisabled();
  fireEvent.click(second!);
  if (reason === "voice activation") act(() => useAgentVoiceState.getState().setStatus("listening"));
  await act(async () => { finish(); });
  act(() => useAgentVoiceState.getState().reset());
  const restored = await screen.findByRole("group", { name: "Suggestions" });
  for (const button of within(restored).getAllByRole("button")) expect(button).toBeEnabled();
  expect(stream).not.toHaveBeenCalled();
});

it("keeps follow-ups disabled during voice capture, then submits exactly once", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => {
    const events = [
      { type: "RUN_STARTED", threadId: "question", runId: "turn" },
      { type: "TEXT_MESSAGE_START", messageId: "answer", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "A synthetic answer." },
      { type: "TEXT_MESSAGE_END", messageId: "answer" },
      { type: "TOOL_CALL_START", toolCallId: "ideas", toolCallName: "suggest_follow_ups" },
      { type: "TOOL_CALL_END", toolCallId: "ideas" },
      { type: "TOOL_CALL_RESULT", toolCallId: "ideas", messageId: "suggested", role: "tool",
        content: JSON.stringify({ status: "shown", suggestions: ["Show another example", "Explain further"] }) },
      { type: "RUN_FINISHED", threadId: "question", runId: "turn" },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  render(workspace());
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  fireEvent.change(composer, { target: { value: "Explain this" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const prompt = await screen.findByRole("button", { name: "Show another example" });
  act(() => useAgentVoiceState.getState().setStatus("listening"));
  expect(prompt).toBeDisabled();
  fireEvent.click(prompt);
  expect(stream).toHaveBeenCalledOnce();
  act(() => useAgentVoiceState.getState().reset());
  expect(prompt).toBeEnabled();
  fireEvent.click(prompt);
  fireEvent.click(prompt);
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
});
