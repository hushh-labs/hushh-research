import { afterEach, describe, expect, it, vi } from "vitest";

import { beginRouteTransition } from "@/lib/morphy-ux/hooks/use-route-transition";
const feedback = vi.hoisted(() => vi.fn());
vi.mock("@/lib/capacitor/app-haptics", () => ({ appHaptic: feedback }));

describe("route transition intent ownership", () => {
  afterEach(() => {
    feedback.mockClear();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    delete document.documentElement.dataset.routeTransition;
  });

  it("emits one authored cue for an accepted commit, not for cancelled, repeated or programmatic changes", () => {
    vi.useFakeTimers();
    const previousHref = window.location.href;
    window.history.replaceState(null, "", "/one");
    const discarded = vi.fn(); const accepted = vi.fn();
    beginRouteTransition("/one/memory", discarded, "tap", "full", "selection");
    beginRouteTransition("/one/profile", accepted, "tap", "full", "light");
    beginRouteTransition("/one/profile", accepted, "tap", "full", "light");
    expect(feedback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60);
    expect(discarded).not.toHaveBeenCalled(); expect(accepted).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledExactlyOnceWith("light", expect.any(String));
    beginRouteTransition("/one", () => undefined, "tap", "contextual", "selection");
    beginRouteTransition("/one/mail", () => undefined, "programmatic", "contextual", "selection");
    expect(feedback).toHaveBeenCalledOnce();
    beginRouteTransition("/one?search=1", () => undefined, "search", "contextual", "selection");
    expect(feedback).toHaveBeenCalledTimes(2);
    expect(feedback).toHaveBeenLastCalledWith("selection", expect.any(String));
    window.history.replaceState(null, "", previousHref);
  });

  it("commits only the latest target when taps arrive during the exit beat", () => {
    vi.useFakeTimers();
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();

    beginRouteTransition("/one", first, "tap");
    vi.advanceTimersByTime(40);
    beginRouteTransition("/one/kai", second, "tap");
    vi.advanceTimersByTime(40);
    beginRouteTransition("/one/profile", third, "tap");

    vi.advanceTimersByTime(59);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("coalesces duplicate target requests instead of scheduling a second commit", () => {
    vi.useFakeTimers();
    const navigate = vi.fn();

    beginRouteTransition("/one/kai", navigate, "tap");
    beginRouteTransition("/one/kai", navigate, "tap");
    vi.advanceTimersByTime(90);

    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("keeps the outgoing surface hidden until the new route has settled", () => {
    vi.useFakeTimers();
    const navigate = vi.fn();

    beginRouteTransition("/one/kai", navigate, "tap");
    vi.advanceTimersByTime(90);
    expect(navigate).toHaveBeenCalledTimes(1);

    // A route may take longer than the exit beat to resolve. The old surface
    // must not be replayed by a fixed timer while React/Next mounts the new
    // one; the route-key effect is the sole owner of the enter state.
    vi.advanceTimersByTime(500);
    expect(document.documentElement.dataset.routeTransition).toBe("pending");
  });

  it("commits contextual query selections immediately without a crossfade", () => {
    vi.useFakeTimers();
    const navigate = vi.fn();

    beginRouteTransition(
      "/one/kai?tab=portfolio",
      navigate,
      "tap",
      "contextual",
    );

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
  });

  it("does not fade out for a target on the current pathname", () => {
    // Tapping the active bottom-nav tab again used to set `pending`, and
    // because the pathname never changed nothing fired the enter beat: the
    // shell sat at opacity 0 until the 9s safety net. Same pathname means
    // no route switch, so the commit is instantaneous and nothing fades.
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const navigate = vi.fn();

    beginRouteTransition("/one", navigate, "tap", "full");

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
    vi.advanceTimersByTime(200);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
  });

  it("treats the native export's trailing slash as the same pathname", () => {
    // The native export is built with `trailingSlash: true`: on the phone the
    // page sits at `/one/connect/` while the nav's href is `/one/connect`.
    // Compared byte for byte, the active tab tapped again went `pending`
    // with nowhere to go and the screen stayed blank (bug log B51).
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one/connect/");
    const navigate = vi.fn();

    beginRouteTransition("/one/connect", navigate, "tap", "full");

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
    vi.advanceTimersByTime(200);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
  });

  it("uses native View Transitions without blanking to pending and classifies direction", async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const skipTransition = vi.fn();
    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const startViewTransition = vi.fn((update: () => void | Promise<void>) => {
      void update();
      return {
        ready: Promise.resolve(),
        finished,
        skipTransition,
      };
    });
    const doc = document as Document & {
      startViewTransition?: typeof startViewTransition;
    };
    const originalStart = doc.startViewTransition;
    doc.startViewTransition = startViewTransition;
    const content = document.createElement("main");
    content.dataset.appShellContent = "true";
    document.body.append(content);

    try {
      const navigate = vi.fn();
      beginRouteTransition("/one/files", navigate, "tap", "full");

      expect(startViewTransition).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("push");
      expect(document.documentElement.dataset.viewTransitionActive).toBe("true");
      expect(document.documentElement.dataset.routeTransition).not.toBe("pending");

      // Simulate Next.js resolving router.push asynchronously via history.pushState
      // while the View Transition is active: must never blank to pending.
      window.history.pushState(null, "", "/one/files");
      expect(document.documentElement.dataset.routeTransition).not.toBe("pending");

      const second = vi.fn();
      beginRouteTransition("/one/connect", second, "tap", "full");
      expect(skipTransition).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("pop");

      window.history.pushState(null, "", "/one/connect");
      const third = vi.fn();
      beginRouteTransition("/one/feed", third, "tap", "full");
      expect(third).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("tab-forward");

      resolveFinished();
      await Promise.resolve();
    } finally {
      content.remove();
      doc.startViewTransition = originalStart;
      delete document.documentElement.dataset.routeDirection;
      delete document.documentElement.dataset.viewTransitionActive;
    }
  });
});
