import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { __resetProactiveWakeForTests } from "@/lib/feed/use-proactive-agent-wake";
import { useChatAgentWake } from "@/lib/agent/use-chat-agent-wake";

const wakePod = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { wakePod } }));
vi.mock("@/lib/feed/use-agent-deployment-follow", () => ({
  useAgentDeploymentFollow: () => ({
    state: "active", health: "healthy", deploymentTarget: "ace",
    update: { presentationState: "idle" },
  }),
}));
vi.mock("@/lib/services/pod-chat-turn-transport", () => ({ hasRecentAgentAnswer: () => false }));

afterEach(() => {
  vi.useRealTimers();
  publishValidatedAuthSessionOwner(null);
  __resetProactiveWakeForTests();
});

it("exposes pending Chat checks separately and discards a late verdict after disable", async () => {
  vi.useFakeTimers();
  publishValidatedAuthSessionOwner("owner-a");
  let resolve!: (value: { state: string; etaMs: number }) => void;
  wakePod.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const view = renderHook(({ enabled }) => useChatAgentWake("owner-a", enabled), {
    initialProps: { enabled: true },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(view.result.current).toMatchObject({
    isChecking: true, isWaking: false, isWarmingUp: false, livePresence: null,
  });
  view.rerender({ enabled: false });
  expect(view.result.current.isChecking).toBe(false);
  await act(async () => { resolve({ state: "awake", etaMs: 0 }); });
  expect(view.result.current.livePresence).toBeNull();
  expect(wakePod).toHaveBeenCalledTimes(1);
  view.unmount();
});
