import { resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import * as navigation from "next/navigation";
import * as readiness from "@/lib/one-voice/readiness";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

it("leaves Escape to the arriving tab until Chat owns the microphone notice again", async () => {
  resetCalendarChatFixture();
  const permissions = Object.getOwnPropertyDescriptor(navigator, "permissions");
  Object.defineProperty(navigator, "permissions", {
    configurable: true, value: { query: async () => ({ state: "prompt" }) },
  });
  const path = vi.spyOn(navigation, "usePathname").mockReturnValue("/");
  vi.spyOn(readiness, "useOneVoiceCommandsEnabled").mockReturnValue(true);
  const tree = (active: boolean) => (
    <AgentDockProvider>
      <AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
      <div data-retained-tab-pane="chat" hidden={!active}>
        <AgentChatWorkspace retainedCanonicalRoot />
      </div>
    </AgentDockProvider>
  );
  const escape = () => fireEvent.keyDown(window, { key: "Escape", cancelable: true });
  try {
    const view = render(tree(true));
    fireEvent.click(await screen.findByTestId("one-voice-agent-chat-start"));
    expect(await screen.findByTestId("one-voice-mic-consent")).toBeInTheDocument();
    view.rerender(tree(false));
    expect(escape()).toBe(true);
    path.mockReturnValue("/one/feed");
    view.rerender(tree(false));
    expect(escape()).toBe(true);
    path.mockReturnValue("/");
    view.rerender(tree(true));
    expect(escape()).toBe(false);
    expect(screen.queryByTestId("one-voice-mic-consent")).toBeNull();
  } finally {
    vi.restoreAllMocks();
    if (permissions) Object.defineProperty(navigator, "permissions", permissions);
    else Reflect.deleteProperty(navigator, "permissions");
    publishValidatedAuthSessionPrincipal(null);
  }
});
