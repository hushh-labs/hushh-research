import { afterEach, describe, expect, it, vi } from "vitest";

import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";

const feedback = vi.hoisted(() => vi.fn());
vi.mock("@/lib/capacitor/app-haptics", () => ({ appHaptic: feedback }));

describe("route transition intent ownership", () => {
  afterEach(() => {
    feedback.mockClear();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    delete document.documentElement.dataset.routeTransition;
    delete document.documentElement.dataset.routeDirection;
    delete document.documentElement.dataset.routeClass;
  });

  it("commits synchronously on Frame 0 (0ms) and emits authored haptic cues for user-triggered intents only", () => {
    vi.useFakeTimers();
    const previousHref = window.location.href;
    window.history.replaceState(null, "", "/one");

    const accepted = vi.fn();
    beginRouteTransition("/one/profile", accepted, "tap", "full", "light");
    // Coalesced same-frame double-tap to the identical destination does not fire twice.
    beginRouteTransition("/one/profile", accepted, "tap", "full", "light");

    // Committed synchronously on Frame 0 without needing any setTimeout advance.
    expect(accepted).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledExactlyOnceWith("light", expect.any(String));

    // TopAppBar Back (`source: "back"`) emits light haptic and classifies as stack-pop.
    const backNavigate = vi.fn();
    beginRouteTransition("/one/finance", backNavigate, "back", "full", "light");
    expect(backNavigate).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.routeDirection).toBe("pop");
    expect(document.documentElement.dataset.routeClass).toBe("stack-pop");
    expect(feedback).toHaveBeenCalledTimes(2);

    // Same-URL and programmatic contextual navigations emit zero haptics.
    beginRouteTransition("/one", () => undefined, "tap", "contextual", "selection");
    beginRouteTransition("/one/mail", () => undefined, "programmatic", "contextual", "selection");
    expect(feedback).toHaveBeenCalledTimes(2);

    beginRouteTransition("/one?search=1", () => undefined, "search", "contextual", "selection");
    expect(feedback).toHaveBeenCalledTimes(3);
    expect(feedback).toHaveBeenLastCalledWith("selection", expect.any(String));

    window.history.replaceState(null, "", previousHref);
  });

  it("commits on Frame 0 without a macrotask timer and sets direction/class immediately", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const navigate = vi.fn();

    beginRouteTransition("/one/files", navigate, "tap");

    // Zero macrotask lag: router.push callback ran synchronously on Frame 0.
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.routeDirection).toBe("push");
    expect(document.documentElement.dataset.routeClass).toBe("stack-push");
  });

  it("coalesces duplicate target requests within the same frame instead of committing twice", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const navigate = vi.fn();

    beginRouteTransition("/one/kai", navigate, "tap");
    beginRouteTransition("/one/kai", navigate, "tap");
    vi.advanceTimersByTime(90);

    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("keeps the transition state pending until the new route commits without replaying a stale enter on a timer", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const navigate = vi.fn();

    beginRouteTransition("/one/kai", navigate, "tap");
    expect(navigate).toHaveBeenCalledTimes(1);

    // A route may take longer to resolve. The old surface must stay crisp and
    // never replay an early enter from a fixed timer while React mounts the new one.
    vi.advanceTimersByTime(500);
    expect(document.documentElement.dataset.routeTransition).toBe("pending");
  });

  it("commits contextual query selections immediately without a route transition", () => {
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

  it("does not enter pending for a target on the current pathname", () => {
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
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one/connect/");
    const navigate = vi.fn();

    beginRouteTransition("/one/connect", navigate, "tap", "full");

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
    vi.advanceTimersByTime(200);
    expect(document.documentElement.dataset.routeTransition).not.toBe("pending");
  });

  it("never invokes broken synchronous startViewTransition (zero OLD->OLD ghost capture) and classifies all 4 route classes", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/one");
    const startViewTransition = vi.fn();
    const doc = document as Document & {
      startViewTransition?: typeof startViewTransition;
    };
    const originalStart = doc.startViewTransition;
    doc.startViewTransition = startViewTransition;
    const content = document.createElement("main");
    content.dataset.appShellContent = "true";
    document.body.append(content);

    try {
      const pushNav = vi.fn();
      beginRouteTransition("/one/files", pushNav, "tap", "full");
      expect(startViewTransition).not.toHaveBeenCalled();
      expect(pushNav).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("push");
      expect(document.documentElement.dataset.routeClass).toBe("stack-push");

      window.history.pushState(null, "", "/one/files");
      const backNav = vi.fn();
      beginRouteTransition("/one/finance", backNav, "back", "full");
      expect(startViewTransition).not.toHaveBeenCalled();
      expect(backNav).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("pop");
      expect(document.documentElement.dataset.routeClass).toBe("stack-pop");

      window.history.pushState(null, "", "/one/connect");
      const peerNav = vi.fn();
      beginRouteTransition("/one/feed", peerNav, "tap", "full");
      expect(peerNav).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("tab-forward");
      expect(document.documentElement.dataset.routeClass).toBe("tab-swap");

      window.history.pushState(null, "", "/one/location");
      const modalNav = vi.fn();
      beginRouteTransition("/one/location/map", modalNav, "tap", "full");
      expect(modalNav).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.routeDirection).toBe("modal-present");
      expect(document.documentElement.dataset.routeClass).toBe("modal-present");
    } finally {
      content.remove();
      doc.startViewTransition = originalStart;
    }
  });
});
