import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import {
  AgentDockPortal,
  AgentDockProvider,
  AgentDockVoiceBoundary,
} from "@/components/agent/agent-dock";

describe("AgentDock & AgentBarSurface voice/composer arbitration", () => {
  it("reveals data-agent-dock-voice immediately when an active composer claims visible=false on expectsComposer", () => {
    const view = render(
      <AgentDockProvider>
        <AgentDockVoiceBoundary expectsComposer>
          <RetainedAgentBar>
            <AgentBarSurface>
              <button type="button" data-testid="voice-waveform-control">
                Listening
              </button>
            </AgentBarSurface>
          </RetainedAgentBar>
        </AgentDockVoiceBoundary>
        <AgentDockPortal enabled active visible>
          <form>
            <textarea aria-label="Message One" />
          </form>
        </AgentDockPortal>
      </AgentDockProvider>,
    );

    const bar = screen.getByTestId("one-voice-agent-bar");
    expect(bar).toHaveAttribute("data-agent-dock-surface", "text");
    expect(bar.querySelector("[data-agent-dock-voice]")).toHaveAttribute("hidden");

    // User clicks Voice on ROUTES.HOME (`showVoiceBar = true` -> `visible={false}` + `<form hidden>`).
    // Regression guard (`SS 12`): `useAgentDockSurface` must respect the active claim's `visible=false`
    // rather than seeing the mounted `[data-agent-dock-owner]` and overriding `composerVisible` to `true`.
    view.rerender(
      <AgentDockProvider>
        <AgentDockVoiceBoundary expectsComposer>
          <RetainedAgentBar>
            <AgentBarSurface>
              <button type="button" data-testid="voice-waveform-control">
                Listening
              </button>
            </AgentBarSurface>
          </RetainedAgentBar>
        </AgentDockVoiceBoundary>
        <AgentDockPortal enabled active visible={false}>
          <form hidden>
            <textarea aria-label="Message One" />
          </form>
        </AgentDockPortal>
      </AgentDockProvider>,
    );

    expect(bar).toHaveAttribute("data-agent-dock-surface", "voice");
    expect(bar).not.toHaveAttribute("hidden");
    expect(bar.querySelector("[data-agent-dock-voice]")).not.toHaveAttribute("hidden");
    expect(bar.querySelector("[data-agent-dock-composer]")).toHaveAttribute("hidden");
    expect(screen.getByTestId("voice-waveform-control")).toBeVisible();
  });

  it("hides the outer AgentBarSurface capsule if both voice and composer slots are simultaneously empty", () => {
    render(
      <AgentDockProvider>
        <AgentDockVoiceBoundary expectsComposer>
          <RetainedAgentBar>{null}</RetainedAgentBar>
        </AgentDockVoiceBoundary>
      </AgentDockProvider>,
    );

    const bar = screen.getByTestId("one-voice-agent-bar");
    expect(bar).toHaveAttribute("data-agent-dock-empty", "true");
    expect(bar).toHaveAttribute("hidden");
  });
});
