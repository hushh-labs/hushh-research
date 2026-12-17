/**
 * The proactive-wake hook fires a network side effect (POST /api/one/pod/wake) on a
 * shared, costed fleet, so the load-bearing behavior is NOT "does it wake" but "does it
 * refuse to over-wake": one wake per cooldown across every surface and trigger, one
 * in-flight request coalescing a burst, and no wake at all on the fault path or on a
 * pod that is not yet live. Foreground entry may wake a healthy pod; status refreshes must not keep it warm.
 */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const { wakePod } = vi.hoisted(() => ({ wakePod: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { wakePod } }));

const { subscribeLifecycle, getLifecycleSnapshot, lifecycleListeners } =
  vi.hoisted(() => {
    const listeners = new Set<() => void>();
    return {
      lifecycleListeners: listeners,
      subscribeLifecycle: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      getLifecycleSnapshot: vi.fn(() => ({ state: "active" })),
    };
  });
vi.mock("@/lib/interaction/interaction-intent-coordinator", () => ({
  appInteractionCoordinator: { subscribeLifecycle, getLifecycleSnapshot },
}));

import {
  __resetProactiveWakeForTests,
  useProactiveAgentWake,
} from "@/lib/feed/use-proactive-agent-wake";

beforeEach(() => {
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-a");
  wakePod.mockReset();
  wakePod.mockResolvedValue({ state: "waking", etaMs: 12_000 });
  subscribeLifecycle.mockClear();
  getLifecycleSnapshot.mockReturnValue({ state: "active" });
  lifecycleListeners.clear();
  __resetProactiveWakeForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useProactiveAgentWake", () => {
  it.each(["read_only", "preparation_only", "bounded_mutation"] as const)(
    "preserves wake admission while withholding reviewer background writes (%s)",
    async (policy) => {
      const originalBridge = window.__HUSHH_NATIVE_TEST__;
      window.__HUSHH_NATIVE_TEST__ = {
        enabled: true,
        autoReviewerLogin: true,
        reviewerMutationPolicy: policy,
      };
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const view = renderHook(
        ({ health }) =>
          useProactiveAgentWake({
            userId: "owner-a",
            state: "active",
            health,
          }),
        { initialProps: { health: "sleeping" } },
      );
      try {
        await act(async () => {});
        expect(wakePod).not.toHaveBeenCalled();
        await act(async () => {
          view.result.current.wakeNow("composer_focus");
          lifecycleListeners.forEach((listener) => listener());
        });
        view.rerender({ health: "healthy" });
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        expect(wakePod).not.toHaveBeenCalled();
        window.__HUSHH_NATIVE_TEST__.reviewerMutationPolicy =
          "mutation_authorized";
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        expect(wakePod).toHaveBeenCalledTimes(1);
      } finally {
        view.unmount();
        window.__HUSHH_NATIVE_TEST__ = originalBridge;
      }
    },
  );

  it("wakes on mount when the pod is active and asleep", async () => {
    await act(async () => {
      renderHook(() =>
        useProactiveAgentWake({
          userId: "owner-a",
          state: "active",
          health: "sleeping",
        }),
      );
    });
    expect(wakePod).toHaveBeenCalledTimes(1);
  });

  it("does not wake unresolved, inactive, or faulted pods", async () => {
    for (const props of [
      { state: null, health: null },
      { state: "connecting", health: "sleeping" },
      { state: "suspended", health: "sleeping" },
      { state: "active", health: "unreachable" },
      { state: "active", health: "degraded" },
    ]) {
      wakePod.mockClear();
      __resetProactiveWakeForTests();
      await act(async () => {
        renderHook(() =>
          useProactiveAgentWake({ ...props, userId: "owner-a" }),
        );
      });
      expect(wakePod).not.toHaveBeenCalled();
    }
  });

  it("wakes on foreground entry without polling an idle visible pod", async () => {
    vi.useFakeTimers();
    const { rerender } = renderHook(
      ({ health }) =>
        useProactiveAgentWake({ userId: "owner-a", state: "active", health }),
      { initialProps: { health: "healthy" } },
    );
    await act(async () => {});
    expect(wakePod).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    expect(wakePod).toHaveBeenCalledTimes(1);
    // A status refresh can observe scale-down. It is not new owner activity.
    for (const health of ["sleeping", "healthy", "unknown"]) {
      rerender({ health });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(wakePod).toHaveBeenCalledTimes(1);
    }
    rerender({ health: "unreachable" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(480_000);
    });
    expect(wakePod).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(wakePod).toHaveBeenCalledTimes(1); // Current fault still refuses wake.
    rerender({ health: "healthy" });
    await act(async () => {});
    expect(wakePod).toHaveBeenCalledTimes(1); // Recovery observation is not activity.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(wakePod).toHaveBeenCalledTimes(2); // Actual return uses the latest health.
  });

  it.each(["healthy", "sleeping", "unknown"])(
    "does not wake a %s pod while the tab is hidden",
    async (health) => {
      vi.useFakeTimers();
      const visibility = vi.spyOn(document, "visibilityState", "get");
      visibility.mockReturnValue("hidden");
      renderHook(() =>
        useProactiveAgentWake({
          userId: "owner-a",
          state: "active",
          health,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(480_000);
      });
      expect(wakePod).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(wakePod).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("hidden");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(480_000);
      });
      expect(wakePod).toHaveBeenCalledTimes(1);
    },
  );

  it("does not wake again within the cooldown window", async () => {
    const { result } = renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    await act(async () => {}); // flush the mount wake
    expect(wakePod).toHaveBeenCalledTimes(1);
    await act(async () => {
      result.current.wakeNow("composer_focus");
    });
    expect(wakePod).toHaveBeenCalledTimes(1); // cooldown suppressed the second
  });

  it("coalesces a concurrent burst of triggers into a single request", async () => {
    wakePod.mockReturnValue(new Promise(() => {})); // never resolves -> stays in flight
    const { result } = renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    act(() => {
      result.current.wakeNow("a");
      result.current.wakeNow("b");
    });
    expect(wakePod).toHaveBeenCalledTimes(1);
  });

  it("surfaces isWaking while warming and clears it once the pod is awake", async () => {
    wakePod.mockResolvedValue({ state: "waking", etaMs: 12_000 });
    const warming = renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    await act(async () => {});
    expect(warming.result.current.isWaking).toBe(true);

    __resetProactiveWakeForTests();
    wakePod.mockResolvedValue({ state: "awake", etaMs: 0 });
    const awake = renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    await act(async () => {});
    expect(awake.result.current.isWaking).toBe(false);
  });

  it("subscribes to lifecycle and wakes on resume-to-active, not on background", async () => {
    renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    await act(async () => {});
    expect(subscribeLifecycle).toHaveBeenCalled();

    // Fresh slate: clear the mount wake and the module cooldown so the listener's
    // effect is what we are measuring.
    wakePod.mockClear();
    __resetProactiveWakeForTests();

    getLifecycleSnapshot.mockReturnValue({ state: "background" });
    await act(async () => {
      lifecycleListeners.forEach((listener) => listener());
    });
    expect(wakePod).not.toHaveBeenCalled();

    getLifecycleSnapshot.mockReturnValue({ state: "active" });
    await act(async () => {
      lifecycleListeners.forEach((listener) => listener());
    });
    expect(wakePod).toHaveBeenCalledTimes(1);
  });
});

describe("wake observation boundaries", () => {
  it("expires the Waking label without inventing an awake result", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useProactiveAgentWake({
        userId: "owner-a",
        state: "active",
        health: "sleeping",
      }),
    );
    await act(async () => {});
    expect(result.current.livePresence).toBe("waking");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(result.current.isWaking).toBe(false);
    expect(result.current.livePresence).toBe("unknown");
  });

  it("does not share a pending wake or its result between owners", async () => {
    let finishOld!: (value: { state: string; etaMs: number }) => void;
    wakePod.mockReturnValueOnce(
      new Promise((resolve) => {
        finishOld = resolve;
      }),
    );
    wakePod.mockResolvedValue({ state: "gone", etaMs: 0 });
    const { result, rerender } = renderHook(
      ({ userId }) =>
        useProactiveAgentWake({ userId, state: "active", health: "sleeping" }),
      { initialProps: { userId: "owner-a" } },
    );
    publishValidatedAuthSessionOwner("owner-b");
    rerender({ userId: "owner-b" });
    await act(async () => {});
    expect(wakePod).toHaveBeenCalledTimes(2);
    expect(result.current.livePresence).toBe("gone");
    await act(async () => {
      finishOld({ state: "awake", etaMs: 0 });
    });
    expect(result.current.livePresence).toBe("gone");
  });
});

it("invalidates an awake observation when foreground re-entry fails", async () => {
  vi.useFakeTimers();
  wakePod.mockResolvedValueOnce({ state: "awake", etaMs: 0 });
  const { result } = renderHook(() =>
    useProactiveAgentWake({
      userId: "owner-a",
      state: "active",
      health: "healthy",
    }),
  );
  await act(async () => {});
  expect(result.current.livePresence).toBe("awake");
  wakePod.mockRejectedValue(new Error("offline"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(240_000);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(result.current.livePresence).toBe("unknown");
  let finish!: (value: { state: string; etaMs: number }) => void;
  wakePod.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(result.current.isChecking).toBe(true);
  expect(result.current.livePresence).toBe("unknown");
  await act(async () => { finish({ state: "awake", etaMs: 0 }); });
  expect(result.current.livePresence).toBe("awake");
  expect(result.current.isChecking).toBe(false);
  expect(wakePod).toHaveBeenCalledTimes(3);
});

describe("pending wake observations", () => {
  const input = { userId: "owner-a", state: "active", health: "sleeping" };

  it("delays checking, rejoins a pending request on resume and waits for a waking verdict", async () => {
    vi.useFakeTimers();
    let resolve!: (value: { state: string; etaMs: number }) => void;
    wakePod.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const { result } = renderHook(() => useProactiveAgentWake(input));
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(result.current.isChecking).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.current.isChecking).toBe(true);
    expect(result.current.isWaking).toBe(false);
    expect(result.current.livePresence).not.toBe("awake");
    for (const state of ["background", "active"]) {
      getLifecycleSnapshot.mockReturnValue({ state });
      await act(async () => {
        lifecycleListeners.forEach(listener => listener());
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(result.current.isChecking).toBe(state === "active");
    }
    await act(async () => {
      result.current.wakeNow("composer_focus");
      resolve({ state: "waking", etaMs: 12_000 });
    });
    expect(result.current.isChecking).toBe(false);
    expect(result.current.isWaking).toBe(true);
    expect(wakePod).toHaveBeenCalledTimes(1);
  });

  it("discards checking and a late response on sign-out without waiting for a rerender", async () => {
    vi.useFakeTimers();
    let resolve!: (value: { state: string; etaMs: number }) => void;
    wakePod.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const { result } = renderHook(() => useProactiveAgentWake(input));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(result.current.isChecking).toBe(true);
    act(() => publishValidatedAuthSessionOwner(null));
    expect(result.current.isChecking).toBe(false);
    await act(async () => { resolve({ state: "awake", etaMs: 0 }); });
    expect(result.current.livePresence).toBeNull();
  });

  it("clears a slow healthy probe on error and never flashes checking for cooldown", async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    wakePod.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const { result } = renderHook(() => useProactiveAgentWake({ ...input, health: "healthy" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(result.current.isChecking).toBe(true);
    await act(async () => { reject(new Error("unavailable")); });
    expect(result.current.isChecking).toBe(false);
    expect(result.current.livePresence).toBe("unknown");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current.isChecking).toBe(false);
    expect(wakePod).toHaveBeenCalledTimes(1);
  });
});

it("keeps a fast verdict and subsequent healthy lifecycle-only signals quiet", async () => {
  vi.useFakeTimers();
  wakePod.mockResolvedValue({ state: "awake", etaMs: 0 });
  const seen: boolean[] = [];
  renderHook(() => {
    const wake = useProactiveAgentWake({ userId: "owner-a", state: "active", health: "healthy" });
    seen.push(wake.isChecking);
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  for (const state of ["background", "active"]) {
    getLifecycleSnapshot.mockReturnValue({ state });
    act(() => lifecycleListeners.forEach(listener => listener()));
  }
  expect(seen).not.toContain(true);
  expect(wakePod).toHaveBeenCalledTimes(1);
});

it("handles visibility before native resume without probing in the background", async () => {
  vi.useFakeTimers();
  getLifecycleSnapshot.mockReturnValue({ state: "background" });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const { result } = renderHook(() => useProactiveAgentWake({
    userId: "owner-a", state: "active", health: "healthy",
  }));
  visibility.mockReturnValue("visible");
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(wakePod).not.toHaveBeenCalled();
  getLifecycleSnapshot.mockReturnValue({ state: "active" });
  await act(async () => { lifecycleListeners.forEach(listener => listener()); });
  expect(wakePod).toHaveBeenCalledTimes(1);
  expect(result.current.isWaking).toBe(true);
});
