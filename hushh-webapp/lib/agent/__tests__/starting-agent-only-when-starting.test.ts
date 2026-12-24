import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isAgentKnownAwake } from "@/lib/agent/agent-known-awake";
import { sendWhileAgentWakes } from "@/lib/agent/owner-pod-wake";
import { useChatAgentWake } from "@/lib/agent/use-chat-agent-wake";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { __resetProactiveWakeForTests } from "@/lib/feed/use-proactive-agent-wake";

const wakePod = vi.hoisted(() => vi.fn());
const deployment = vi.hoisted(() => ({
  state: "active", health: "sleeping", deploymentTarget: "ace",
  update: { presentationState: "idle" },
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { wakePod } }));
vi.mock("@/lib/feed/use-agent-deployment-follow", () => ({ useAgentDeploymentFollow: () => deployment }));
vi.mock("@/lib/services/pod-chat-turn-transport", () => ({ hasRecentAgentAnswer: () => false }));

afterEach(() => {
  vi.useRealTimers();
  wakePod.mockReset();
  publishValidatedAuthSessionOwner(null);
  __resetProactiveWakeForTests();
});

async function settleWake(state: "awake" | "waking") {
  wakePod.mockResolvedValueOnce({ state, etaMs: state === "waking" ? 30_000 : 0 });
  const view = renderHook(() => useChatAgentWake("owner-a", true));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  return view;
}

/** A turn whose reply headers take 5 s, as a busy but awake agent can. */
async function slowTurn() {
  const onWaking = vi.fn();
  const sent = sendWhileAgentWakes(
    () => new Promise<Response>(done => setTimeout(() => done(new Response("ok")), 5_000)),
    { onWaking, isOwnerAgent: async () => true, isAlreadyAwake: () => isAgentKnownAwake() },
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  await sent;
  return onWaking;
}

describe("Starting your agent", () => {
  it("is not shown from a cached asleep health when no start is under way", async () => {
    vi.useFakeTimers();
    publishValidatedAuthSessionOwner("owner-a");
    const view = await settleWake("awake");
    expect(view.result.current.livePresence).toBe("awake");
    expect(view.result.current.isWarmingUp).toBe(false);
    // The awake verdict holds through normal idle reading and expires into "unknown" after the 5-minute window; the stale poll still says asleep.
    await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
    expect(view.result.current.livePresence).toBe("awake");
    await act(async () => { await vi.advanceTimersByTimeAsync(255_000); });
    expect(view.result.current.livePresence).toBe("unknown");
    expect(view.result.current.isWarmingUp).toBe(false);
    view.unmount();
  });

  it("is shown while the pod itself says it is starting", async () => {
    vi.useFakeTimers();
    publishValidatedAuthSessionOwner("owner-a");
    const view = await settleWake("waking");
    expect(view.result.current.isWarmingUp).toBe(true);
    view.unmount();
  });

  it("a slow reply after the pod said it is awake stays ordinary thinking", async () => {
    vi.useFakeTimers();
    publishValidatedAuthSessionOwner("owner-a");
    const view = await settleWake("awake");
    expect(await slowTurn()).not.toHaveBeenCalled();
    view.unmount();
  });

  it("a slow reply with no sign the agent is up still says it is starting", async () => {
    vi.useFakeTimers();
    publishValidatedAuthSessionOwner("owner-a");
    const view = await settleWake("waking");
    expect(await slowTurn()).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
