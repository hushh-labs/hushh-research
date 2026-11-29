import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

import { beginRouteTransition, useRouteTransition } from "@/lib/morphy-ux/hooks/use-route-transition";

function RouteTransitionHarness() {
  useRouteTransition();
  return <main data-app-shell-content="true" />;
}

describe("route transition History compatibility observer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    delete document.documentElement.dataset.routeTransition;
  });

  it("commits a cross-route replaceState synchronously instead of replaying it", () => {
    const view = render(<RouteTransitionHarness />);

    window.history.replaceState({ source: "next-router" }, "", "/one/setup");

    expect(window.location.pathname).toBe("/one/setup");
    expect(document.documentElement.dataset.routeTransition).toBe("pending");

    view.unmount();
  });

  it("keeps a contextual navigation instant when Next writes history after the commit microtask", async () => {
    const view = render(<RouteTransitionHarness />);
    beginRouteTransition("/one/connect", () => undefined, "tap", "contextual");
    await Promise.resolve();

    window.history.pushState({ source: "next-router" }, "", "/one/connect/");

    expect(window.location.pathname).toBe("/one/connect/");
    expect(document.documentElement.dataset.routeTransition).toBe("idle");
    view.rerender(<RouteTransitionHarness />);
    view.unmount();
  });

  it("does not lend a contextual intent to an unrelated history destination", async () => {
    const view = render(<RouteTransitionHarness />);
    beginRouteTransition("/one/connect", () => undefined, "tap", "contextual");
    await Promise.resolve();

    window.history.replaceState({}, "", "/one/memory");

    expect(window.location.pathname).toBe("/one/memory");
    expect(document.documentElement.dataset.routeTransition).toBe("pending");
    view.rerender(<RouteTransitionHarness />);
    view.unmount();
  });

  it("releases the captured page on route commit while WebKit withholds animation frames", async () => {
    const settled = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => Promise<void>) => {
        const ready = update().then(settled);
        return { ready, finished: ready, skipTransition: vi.fn() };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      const href = "/portfolio/shared";
      beginRouteTransition(href, () => window.history.pushState({}, "", href), "programmatic");
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();

      view.rerender(<RouteTransitionHarness />);
      await Promise.resolve();
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it.each(["idle", "pending", "entering"])("skips an uncommitted snapshot from %s without fading the old canvas or the late commit", async (previousPhase) => {
    const skip = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => Promise<void>) => {
        const done = update();
        return { ready: done, finished: done, skipTransition: skip };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      document.documentElement.dataset.routeTransition = previousPhase;
      beginRouteTransition("/one/pkm", () => undefined, "tap", "full");
      vi.advanceTimersByTime(120);
      await Promise.resolve();

      expect(skip).toHaveBeenCalledOnce();
      expect(window.location.pathname).toBe("/");
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
      expect(document.documentElement.dataset.viewTransitionActive).toBeUndefined();

      window.history.pushState({}, "", "/one/pkm");
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
      view.rerender(<RouteTransitionHarness />);
      expect(document.documentElement.dataset.routeTransition).toBe("entering");
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("releases a pending capture after an outgoing query update settles its navigation", async () => {
    const skip = vi.fn();
    const settled = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => Promise<void>) => {
        const done = update().then(settled);
        return { ready: done, finished: done, skipTransition: skip };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/pkm", () => undefined, "tap", "full");
      window.history.replaceState({}, "", "/?pane=saved");
      view.rerender(<RouteTransitionHarness />);
      expect(settled).not.toHaveBeenCalled();

      vi.advanceTimersByTime(120);
      await Promise.resolve();

      expect(skip).toHaveBeenCalledOnce();
      expect(settled).toHaveBeenCalledOnce();
      expect(window.location.pathname).toBe("/");
      expect(document.documentElement.dataset.viewTransitionActive).toBeUndefined();
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("retires a rejected capture while preserving its admitted navigation", async () => {
    const skip = vi.fn();
    const navigate = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => Promise<void>) => ({
        ready: Promise.reject(new DOMException("Capture unavailable", "InvalidStateError")),
        finished: update(),
        skipTransition: skip,
      }),
    });
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/pkm", navigate, "tap", "full");
      await Promise.resolve();
      expect(navigate).toHaveBeenCalledOnce();
      expect(skip).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset.viewTransitionActive).toBeUndefined();
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("releases the snapshot before a non-link shell control handles its click", () => {
    const skip = vi.fn();
    const action = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => Promise<void>) => {
        const done = update();
        return { ready: done, finished: done, skipTransition: skip };
      },
    });
    const view = render(<><RouteTransitionHarness /><button onClick={action}>Actions</button></>);
    try {
      beginRouteTransition("/one/pkm", () => undefined, "tap", "full");
      fireEvent.click(view.getByText("Actions"));
      expect(skip).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset.viewTransitionActive).toBeUndefined();
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });
});
