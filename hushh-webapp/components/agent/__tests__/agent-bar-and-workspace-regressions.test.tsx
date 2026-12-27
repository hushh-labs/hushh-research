// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const readinessState = {
  liveEnabled: false,
  commandsEnabled: false,
  readiness: {
    status: "resolved" as const,
    microphoneOwner: "none" as const,
    deploymentTarget: "sandbox",
    serverStatus: "unavailable",
  },
};

const commandMocks = {
  view: { phase: "idle" as const, message: "" },
  user: { uid: "owner-1" },
  recording: null as "starting" | "recording" | null,
  collapsed: false,
  setCollapsed: vi.fn(),
  startCapture: vi.fn(() => Promise.reject(new Error("Voice is unavailable."))),
  finishCapture: vi.fn(() => Promise.resolve()),
  cancelCapture: vi.fn(),
  cancelTask: vi.fn(),
  run: vi.fn(),
  hapticCancel: vi.fn(),
  active: false,
};

vi.mock("next/navigation", () => ({
  usePathname: () => "/one",
  useSearchParams: () => new URLSearchParams(""),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("@/lib/one-voice/readiness", () => ({
  useOneVoiceLiveEnabled: () => readinessState.liveEnabled,
  useOneVoiceCommandsEnabled: () => readinessState.commandsEnabled,
  useOneVoiceReadiness: () => readinessState.readiness,
}));

vi.mock("@/components/agent/location-command-provider", () => ({
  useLocationCommand: () => commandMocks,
  useOptionalLocationCommand: () => commandMocks,
  useLocationCommandLive: () => ({ level: 0, elapsedMs: 0 }),
}));

vi.mock("@/components/agent/location-command-card", () => ({
  LocationCommandCard: () => null,
}));

vi.mock("@/components/agent/agent-dock", () => ({
  useAgentDockSurface: () => null,
}));

vi.mock("@/components/agent/native-dock-port", () => ({
  useNativeDockPort: () => undefined,
  useNativeDockPorts: () => null,
  useNativeDockFrame: () => null,
}));

vi.mock("@/components/one-voice/one-voice-control", () => ({
  OneVoiceControl: () => <div data-testid="mock-one-voice-control" />,
}));

import { AgentBar } from "@/components/agent/agent-bar";
import { CHAT_TRANSCRIPT_CLASSNAME } from "@/components/agent/chat-message-styles";
import { resolveEffectiveBrowserTaskAnchors } from "@/components/agent/agent-chat-workspace";

describe("PR-A regressions: quiet voice bar, mobile header clearance, and stale browser cards", () => {
  it("does not render an unprompted voice-unavailable banner or Hosting button in AgentBar before mic tap", () => {
    commandMocks.run.mockClear();
    commandMocks.startCapture.mockClear();
    render(<AgentBar layout="slot" />);

    expect(screen.queryByText(/Live voice unavailable/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Hosting/i })).not.toBeInTheDocument();
    expect(screen.getByText("Talk to One")).toBeInTheDocument();

    const micButton = screen.getByTestId("one-voice-agent-bar-start-icon");
    expect(micButton).not.toBeDisabled();
    expect(commandMocks.run).not.toHaveBeenCalled();

    // Explicitly activating the mic invokes the command controller (which surfaces
    // the brief plain-English unavailable notice only after the tap).
    fireEvent.click(micButton);
    expect(commandMocks.startCapture).toHaveBeenCalledTimes(1);
    expect(commandMocks.run).toHaveBeenCalledTimes(1);
  });

  it("keeps the chat composer free of stray Hosting controls and gates voice-unavailable copy behind explicit mic taps", () => {
    const workspace = fs.readFileSync(
      path.resolve(__dirname, "../agent-chat-workspace.tsx"),
      "utf8",
    );
    const inlineStart = workspace.indexOf('data-testid="agent-chat-voice-unavailable-inline"');
    expect(inlineStart).toBeGreaterThan(0);
    const inlineBlock = workspace.slice(inlineStart - 120, inlineStart + 420);
    expect(inlineBlock).not.toContain("Hosting");
    expect(inlineBlock).not.toContain("openVoiceHostingPanel");
    expect(workspace).toContain("const [voiceUnavailableNotice, setVoiceUnavailableNotice] = useState<string | null>(null);");
    expect(workspace).toContain("const composerVoiceStatus =\n    applicationOwnerId && agentVoiceEnabled ? voiceUnavailableNotice : null;");
  });

  it("reserves mobile top-bar and safe-area clearance in CHAT_TRANSCRIPT_CLASSNAME so the first message is not clipped", () => {
    expect(CHAT_TRANSCRIPT_CLASSNAME).not.toMatch(/(^|\s)pt-5(\s|$)/);
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain(
      "pt-[calc(var(--one-chat-top-bar-height,56px)+var(--agent-chat-header-safe-top,0px)+1.25rem)]",
    );
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain(
      "scroll-pt-[calc(148px+var(--agent-chat-header-safe-top,0px))]",
    );
  });

  it("retires prior-turn browser task anchors once the user starts a new unrelated turn", () => {
    const task1 = "browser_11111111111111111111111111111111";
    const task2 = "browser_22222222222222222222222222222222";

    // On turn 1 (no newer user message yet), task 1 stays anchored.
    const turn1Messages = [
      { id: "u1", role: "user" as const },
      {
        id: "a1",
        role: "assistant" as const,
        compactActivityReceipts: [
          { v: 1 as const, kind: "browser_task" as const, state: "cancelled" as const, task_id: task1, operation_id: "op-12345678" },
        ],
      },
    ];
    expect(resolveEffectiveBrowserTaskAnchors(turn1Messages, { [task1]: "a1" })).toEqual({
      [task1]: "a1",
    });

    // Once the user starts a new unrelated turn (u2), prior-turn task1 anchor is dropped.
    const turn2Messages = [
      ...turn1Messages,
      { id: "u2", role: "user" as const },
      { id: "a2", role: "assistant" as const },
    ];
    expect(resolveEffectiveBrowserTaskAnchors(turn2Messages, { [task1]: "a1" })).toEqual({});

    // A new browser task created on the new turn (a2) is anchored cleanly.
    expect(
      resolveEffectiveBrowserTaskAnchors(turn2Messages, { [task1]: "a1", [task2]: "a2" }),
    ).toEqual({ [task2]: "a2" });

    // Hidden continuations do not advance the user turn boundary.
    const withHiddenContinuation = [
      ...turn1Messages,
      { id: "u-hidden", role: "user" as const, hiddenContinuation: true },
    ];
    expect(
      resolveEffectiveBrowserTaskAnchors(withHiddenContinuation, { [task1]: "a1" }),
    ).toEqual({ [task1]: "a1" });
  });
});
