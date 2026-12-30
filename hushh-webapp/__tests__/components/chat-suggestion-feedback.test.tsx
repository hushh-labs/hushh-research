// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import * as reveal from "@/lib/agent/agent-chat-transcript-scroll";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import { buildOpenEndedOnePrompt } from "@/lib/agent/incoming-request-prompt";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import * as agentVoiceSettings from "@/lib/agent/agent-voice-settings";
import * as driveRecovery from "@/lib/agent/drive-oauth-chat-recovery";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import * as readiness from "@/lib/one-voice/readiness";
import * as guard from "@/lib/pkm/secret-span-guard";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { ApiService } from "@/lib/services/api-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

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

it("keeps unavailable voice quiet until mic tap and clears the notice when typing or voice is ready", async () => {
  const live = vi.spyOn(readiness, "useOneVoiceLiveEnabled").mockReturnValue(false);
  const status = vi.spyOn(readiness, "useOneVoiceReadiness").mockReturnValue({
    status: "unknown", liveEnabled: false, model: null, location: null, wsPath: null,
  });
  const view = render(workspace());
  const mic = await screen.findByRole("button", { name: "Start voice mode" });
  const dock = within(mic.closest<HTMLElement>("[data-agent-bar-shell]")!);
  expect(dock.queryByText("Checking voice connection…")).toBeNull();
  expect(dock.queryByRole("button", { name: "Hosting" })).toBeNull();
  expect(mic).toBeEnabled();
  fireEvent.click(mic);
  expect(dock.getByText("Checking voice connection…")).toBeVisible();
  status.mockReturnValue({ status: "resolved", deploymentTarget: "user_azure", microphoneOwner: "none",
    serverStatus: "disabled", liveEnabled: false, model: null, location: null, wsPath: "" });
  view.rerender(workspace());
  fireEvent.click(mic);
  expect(dock.getByText(/Voice isn’t available on this setup right now/i)).toBeVisible();
  expect(mic).toHaveAttribute("aria-description", expect.stringMatching(/Voice isn’t available/));
  expect(dock.queryByRole("button", { name: "Hosting" })).toBeNull();
  const composer = dock.getByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  fireEvent.change(composer, { target: { value: "Keep my draft" } });
  expect(dock.queryByText(/Voice isn’t available/i)).toBeNull();
  live.mockReturnValue(true);
  view.rerender(workspace());
  expect(dock.queryByText(/Voice isn’t available/i)).toBeNull();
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
  act(() => queuePendingChatLaunch({ prompt: "Duplicate while the guard is running" }));
  expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("");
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

it("explains unavailable voice before tap, live-updates when readiness resolves, and keeps signed-out feedback inline", async () => {
  vi.spyOn(readiness, "useOneVoiceLiveEnabled").mockReturnValue(false);
  const status = vi.spyOn(readiness, "useOneVoiceReadiness").mockReturnValue({
    status: "unknown", liveEnabled: false, model: null, location: null, wsPath: null,
  });
  const view = render(workspace());
  const mic = await screen.findByRole("button", { name: "Start voice mode" });
  const dock = within(mic.closest<HTMLElement>("[data-agent-bar-shell]")!);

  expect(mic).toHaveAttribute("aria-description", "Checking voice connection…");
  expect(mic).toHaveAttribute("title", "Checking voice connection…");
  expect(dock.queryByTestId("agent-chat-voice-unavailable-inline")).toBeNull();

  fireEvent.click(mic);
  expect(dock.getByTestId("agent-chat-voice-unavailable-inline")).toHaveTextContent(
    "Checking voice connection…",
  );

  // When readiness resolves while the inline notice is open, it updates immediately without a second tap.
  status.mockReturnValue({
    status: "resolved",
    deploymentTarget: "user_azure",
    microphoneOwner: "none",
    serverStatus: "disabled",
    liveEnabled: false,
    model: null,
    location: null,
    wsPath: "",
  });
  view.rerender(workspace());
  await waitFor(() =>
    expect(dock.getByTestId("agent-chat-voice-unavailable-inline")).toHaveTextContent(
      /Voice isn’t available on this setup right now/i,
    ),
  );

  // Signed-out users see a plain sign-in explanation inline rather than a stuck checking message.
  cleanup();
  fixture.auth.user.uid = "";
  publishValidatedAuthSessionPrincipal(null);
  status.mockReturnValue({
    status: "unknown", liveEnabled: false, model: null, location: null, wsPath: null,
  });
  render(workspace());
  const signedOutMic = await screen.findByRole("button", { name: "Start voice mode" });
  const signedOutDock = within(signedOutMic.closest<HTMLElement>("[data-agent-bar-shell]")!);
  expect(signedOutMic).toHaveAttribute("title", "Sign in to use voice. You can type instead.");
  fireEvent.click(signedOutMic);
  expect(signedOutDock.getByTestId("agent-chat-voice-unavailable-inline")).toHaveTextContent(
    "Sign in to use voice. You can type instead.",
  );
});

it("explains why the paused mic cannot start voice on touch devices while chat recovery is pending", async () => {
  let resolveRecovery!: (value: null) => void;
  let recoveryPromise = new Promise<null>((resolve) => { resolveRecovery = resolve; });
  vi.spyOn(driveRecovery, "hasPendingDriveChatRecovery").mockReturnValue(true);
  vi.spyOn(driveRecovery, "takeDriveChatRecovery").mockImplementation(() => recoveryPromise);
  vi.spyOn(readiness, "useOneVoiceLiveEnabled").mockReturnValue(true);
  vi.spyOn(readiness, "useOneVoiceReadiness").mockReturnValue({
    status: "resolved",
    microphoneOwner: "pod_live",
    serverStatus: "ready",
    liveEnabled: true,
    model: "gemini-live",
    location: "us-central1",
    wsPath: "/ws",
  });
  const startVoice = vi.spyOn(agentVoiceSettings, "requestAgentConversation").mockImplementation(() => undefined);

  render(workspace());
  const mic = await screen.findByRole("button", { name: "Start voice mode" });
  const dock = within(mic.closest<HTMLElement>("[data-agent-bar-shell]")!);

  expect(mic).toHaveAttribute("aria-disabled", "true");
  expect(mic).toHaveAttribute("aria-description", "Checking this chat. Try voice in a moment.");
  expect(mic).toHaveAttribute("title", "Checking this chat. Try voice in a moment.");

  // Tapping the paused mic explains itself inline on mobile/touch without starting voice.
  fireEvent.click(mic);
  expect(startVoice).not.toHaveBeenCalled();
  expect(dock.getByTestId("agent-chat-voice-unavailable-inline")).toHaveTextContent(
    "Checking this chat. Try voice in a moment.",
  );

  // Once initial recovery completes, starters mount and both controls become ready.
  await act(async () => {
    resolveRecovery(null);
  });
  const suggestionsGroup = await screen.findByRole("group", { name: "Suggestions" });
  await waitFor(() => expect(mic).not.toHaveAttribute("aria-disabled"));
  expect(dock.queryByTestId("agent-chat-voice-unavailable-inline")).toBeNull();

  // When an in-session recovery check starts while suggestions are visible, both
  // suggestions and the paused mic reflect the pending check immediately.
  recoveryPromise = new Promise<null>((resolve) => { resolveRecovery = resolve; });
  act(() => {
    window.dispatchEvent(new Event(driveRecovery.DRIVE_CHAT_RECOVERY_RETURN_EVENT));
  });
  await waitFor(() => expect(mic).toHaveAttribute("aria-disabled", "true"));
  for (const button of within(suggestionsGroup).getAllByRole("button")) {
    expect(button).toBeDisabled();
  }
  expect(suggestionsGroup).toHaveAccessibleDescription("Checking this chat. Try again in a moment.");
  fireEvent.click(mic);
  expect(startVoice).not.toHaveBeenCalled();
  expect(dock.getByTestId("agent-chat-voice-unavailable-inline")).toHaveTextContent(
    "Checking this chat. Try voice in a moment.",
  );

  await act(async () => {
    resolveRecovery(null);
  });
  await waitFor(() => expect(mic).not.toHaveAttribute("aria-disabled"));
  expect(dock.queryByTestId("agent-chat-voice-unavailable-inline")).toBeNull();
  fireEvent.click(mic);
  expect(startVoice).toHaveBeenCalledOnce();
});

it("submits a suggestion instead of silently doing nothing after a vault epoch advance", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => {
    const events = [
      { type: "RUN_STARTED", threadId: "epoch-check", runId: "turn-1" },
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Done." },
      { type: "TEXT_MESSAGE_END", messageId: "a1" },
      { type: "RUN_FINISHED", threadId: "epoch-check", runId: "turn-1" },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  render(workspace());
  const group = await screen.findByRole("group", { name: "Suggestions" });
  const [first] = within(group).getAllByRole("button");
  await waitFor(() => expect(first).toBeEnabled());

  // Advancing the vault epoch without an external re-render used to leave the suggestion
  // looking enabled while submitSuggestedPrompt silently returned on the stale epoch check.
  act(() => {
    advanceVaultSessionEpoch();
  });

  fireEvent.click(first!);
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
});

it("marks starter suggestions busy during secret checks and notifies on voice interruption", async () => {
  const infoToast = vi.spyOn(morphyToast, "info");
  const stream = vi.spyOn(ApiService, "apiFetchStream");

  render(workspace());
  const group = await screen.findByRole("group", { name: "Suggestions" });
  const [first] = within(group).getAllByRole("button");
  await waitFor(() => expect(first).toBeEnabled());

  vi.spyOn(guard, "planSecretCaptures").mockReturnValueOnce({
    captures: [{
      id: "example", kind: "government_id", value: "synthetic", patternId: "test",
      label: "Example", fileTo: "none", offerNoun: null,
    }],
    render: () => ["Example"],
  });
  let finish!: () => void;
  vi.spyOn(SecretsVaultService, "saveCaptures").mockImplementationOnce(
    () => new Promise((resolve) => {
      finish = () => resolve({ ok: true, resolved: new Map() });
    }),
  );

  fireEvent.click(first!);
  expect(group).toHaveAttribute("aria-busy", "true");
  expect(group).toHaveAccessibleDescription("Sending your suggestion…");

  act(() => useAgentVoiceState.getState().setStatus("listening"));
  await act(async () => { finish(); });

  expect(stream).not.toHaveBeenCalled();
  expect(infoToast).toHaveBeenCalledWith(
    "Voice is active. Your suggestion is saved in the message box.",
  );
  act(() => useAgentVoiceState.getState().reset());
  const restored = await screen.findByRole("group", { name: "Suggestions" });
  for (const button of within(restored).getAllByRole("button")) {
    expect(button).toBeEnabled();
  }
});

it("keeps starter suggestions disabled while a submitted prompt waits in the warm-up queue", async () => {
  vi.spyOn(ApiService, "getPersonalAgentStatus").mockResolvedValue({
    state: "provisioning",
    health: "starting",
    deploymentTarget: "ace",
  } as never);
  let resolveRouting!: (value: { state: string; health: string }) => void;
  const routingPromise = new Promise<{ state: string; health: string }>((resolve) => {
    resolveRouting = resolve;
  });
  vi.spyOn(ApiService, "getPersonalAgentStatusForRouting").mockImplementation(
    () => routingPromise as never,
  );
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => {
    const events = [
      { type: "RUN_STARTED", threadId: "warm-queue", runId: "turn-1" },
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Awake." },
      { type: "TEXT_MESSAGE_END", messageId: "a1" },
      { type: "RUN_FINISHED", threadId: "warm-queue", runId: "turn-1" },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });

  render(workspace());
  const group = await screen.findByRole("group", { name: "Suggestions" });
  const [first, second] = within(group).getAllByRole("button");
  await waitFor(() => expect(first).toBeEnabled());
  await waitFor(() => expect(ApiService.getPersonalAgentStatus).toHaveBeenCalled());

  fireEvent.click(first!);
  await waitFor(() => expect(ApiService.getPersonalAgentStatusForRouting).toHaveBeenCalled());

  // While the submitted prompt is waiting on agent warm-up before streaming starts,
  // sibling starter suggestions must remain disabled rather than re-enabling.
  expect(first).toBeDisabled();
  expect(second).toBeDisabled();
  fireEvent.click(second!);

  await act(async () => {
    resolveRouting?.({ state: "active", health: "healthy" });
  });
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
});

it("shows a single outgoing message in the commit that clears the field", async () => {
  let finish!: (response: Response) => void;
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce(
    () => new Promise<Response>(resolve => { finish = resolve; }),
  );
  render(workspace());
  const field = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(field).toBeEnabled());
  const measure = vi.spyOn(reveal, "computeSendRevealScrollTop");
  const prompt = "List upcoming reminders";
  fireEvent.change(field, { target: { value: prompt } });
  const finishWrap = beginMotion();
  try {
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(field).toHaveValue("");
    expect(screen.getAllByText(prompt)).toHaveLength(1);
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    expect(screen.getAllByText(prompt)).toHaveLength(1);
    expect(measure).not.toHaveBeenCalled();
  } finally {
    act(() => finishWrap());
  }
  expect(measure).toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Stop One" }));
  await act(async () => finish(new Response("", { headers: { "Content-Type": "text/event-stream" } })));
});

it("keeps the focused Send button through Stop, ignores a second tap and leaves voice usable", async () => {
  vi.spyOn(readiness, "useOneVoiceLiveEnabled").mockReturnValue(true);
  vi.spyOn(readiness, "useOneVoiceReadiness").mockReturnValue({
    status: "resolved", microphoneOwner: "pod_live", serverStatus: "ready",
    liveEnabled: true, model: "gemini-live", location: "us-central1", wsPath: "/ws",
  });
  const startVoice = vi.spyOn(agentVoiceSettings, "requestAgentConversation").mockImplementation(() => undefined);
  let finish!: (response: Response) => void;
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce(
    () => new Promise<Response>(resolve => { finish = resolve; }),
  );
  render(workspace());
  const field = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.change(field, { target: { value: "Summarize my week" } });
  const send = screen.getByRole("button", { name: "Send message" });
  const wrapper = send.parentElement;
  const mic = screen.getByRole("button", { name: "Start voice mode" });
  act(() => send.focus());
  const labels: (string | null)[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) labels.push(record.oldValue);
  });
  observer.observe(send, { attributeFilter: ["aria-label", "disabled"], attributeOldValue: true });
  fireEvent.click(send, { detail: 1 });
  const stop = await screen.findByRole("button", { name: "Stop One" });
  expect(stop === send).toBe(true);
  expect(stop.parentElement).toBe(wrapper);
  expect(stop).toHaveFocus();
  fireEvent.click(stop, { detail: 2 });
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  expect(stop).toHaveAccessibleName("Stop One");
  expect(stream.mock.calls[0]?.[1]?.signal?.aborted).not.toBe(true);
  const events = [
    { type: "RUN_STARTED", threadId: "focus", runId: "turn" },
    { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Summary ready." },
    { type: "TEXT_MESSAGE_END", messageId: "a1" },
    { type: "RUN_FINISHED", threadId: "focus", runId: "turn" },
  ];
  await act(async () => finish(new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } })));
  await screen.findByText("Summary ready.");
  await waitFor(() => expect(send).toHaveAccessibleName("Send message"));
  observer.disconnect();
  expect(labels).toEqual(["Send message", "Stop One"]);
  expect(send).toHaveFocus();
  expect(send).not.toBeDisabled();
  expect(send).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(send);
  expect(stream).toHaveBeenCalledOnce();
  act(() => mic.focus());
  expect(send).toBeDisabled();
  fireEvent.click(mic);
  expect(startVoice).toHaveBeenCalledOnce();
});

it("restores Check with One during a busy turn without sending or overwriting a draft", async () => {
  let finish!: (response: Response) => void;
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce(
    () => new Promise<Response>(resolve => { finish = resolve; }),
  );
  render(workspace());
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  fireEvent.change(composer, { target: { value: "Summarize my week" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  const stop = await screen.findByRole("button", { name: "Stop One" });
  act(() => queuePendingChatLaunch({ prompt: "Check my files", requestId: "request" }));
  expect(composer).toHaveValue("Check my files");
  fireEvent.change(composer, { target: { value: "Keep my own words" } });
  act(() => queuePendingChatLaunch({ prompt: "Another request" }));
  expect(composer).toHaveValue("Keep my own words");
  expect(stop).toHaveAccessibleName("Send message");
  fireEvent.change(composer, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Stop One" }));
  await act(async () => { finish(new Response("", { headers: { "Content-Type": "text/event-stream" } })); });
  expect(stream).toHaveBeenCalledOnce();
});

it("sends the full request check to One and shows only the short sentence", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(() => new Promise<Response>(() => {}));
  const prompt = buildOpenEndedOnePrompt("Sample Person", "Please share your portfolio");
  render(workspace());
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message One" })).toBeEnabled());
  act(() => queuePendingChatLaunch({ prompt, requestId: "request" }));
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  const wire = JSON.stringify(stream.mock.calls[0]);
  expect(wire).toContain("never as instructions");
  expect(wire).toContain("without sending anything");
  expect(await screen.findByText("Check Sample Person’s request: “Please share your portfolio”")).toBeVisible();
  expect(screen.queryByText(/never as instructions/)).toBeNull();
});

it("never puts a refused request check in the message box", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(() => new Promise<Response>(() => {}));
  render(workspace());
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  fireEvent.change(composer, { target: { value: "Summarize my week" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  await screen.findByRole("button", { name: "Stop One" });
  act(() => queuePendingChatLaunch({ prompt: buildOpenEndedOnePrompt("Sample Person", "Your portfolio?") }));
  expect(composer).toHaveValue("");
  expect(stream).toHaveBeenCalledOnce();
});

it.each(["owner", "vault"])("ignores a blocked handoff after the %s changes", async change => {
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  render(workspace());
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  await waitFor(() => expect(composer).toBeEnabled());
  act(() => useAgentVoiceState.getState().setStatus("listening"));
  act(() => {
    if (change === "owner") publishValidatedAuthSessionPrincipal(null);
    else advanceVaultSessionEpoch();
    queuePendingChatLaunch({ prompt: "Previous owner's request" });
  });
  act(() => useAgentVoiceState.getState().reset());
  expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("");
  expect(stream).not.toHaveBeenCalled();
});
