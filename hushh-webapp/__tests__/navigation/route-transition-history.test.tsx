import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

import { beginRouteTransition, useRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";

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

  it("settles startViewTransition synchronously on Frame 1 without holding an unresolved 120ms snapshot freeze", async () => {
    const settled = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => void | Promise<void>) => {
        const ready = Promise.resolve(update()).then(settled);
        return { ready, finished: ready, skipTransition: vi.fn() };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      const href = "/portfolio/shared";
      beginRouteTransition(href, () => window.history.pushState({}, "", href), "programmatic");
      await Promise.resolve();
      expect(settled).toHaveBeenCalledOnce();

      view.rerender(<RouteTransitionHarness />);
      await Promise.resolve();
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it.each(["idle", "pending", "entering"])("does not freeze painting on an async destination from %s and plays enter when the late commit arrives", async (previousPhase) => {
    let finishVt!: () => void;
    const finished = new Promise<void>((resolve) => {
      finishVt = resolve;
    });
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => void | Promise<void>) => {
        const ready = Promise.resolve(update());
        return { ready, finished, skipTransition: vi.fn() };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      document.documentElement.dataset.routeTransition = previousPhase;
      beginRouteTransition("/one/pkm", () => undefined, "tap", "full");
      finishVt();
      await finished;
      await Promise.resolve();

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

  it("releases a capture immediately even when an outgoing query update runs before the destination commits", async () => {
    const settled = vi.fn();
    let finishVt!: () => void;
    const finished = new Promise<void>((resolve) => {
      finishVt = resolve;
    });
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => void | Promise<void>) => {
        const ready = Promise.resolve(update()).then(settled);
        return { ready, finished, skipTransition: vi.fn() };
      },
    });
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/pkm", () => undefined, "tap", "full");
      window.history.replaceState({}, "", "/?pane=saved");
      view.rerender(<RouteTransitionHarness />);
      await Promise.resolve();
      expect(settled).toHaveBeenCalledOnce();

      finishVt();
      await finished;
      await Promise.resolve();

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
      value: (update: () => void | Promise<void>) => ({
        ready: Promise.reject(new DOMException("Capture unavailable", "InvalidStateError")),
        finished: Promise.resolve(update()),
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
      value: (update: () => void | Promise<void>) => {
        const done = Promise.resolve(update());
        return { ready: done, finished: new Promise<void>(() => {}), skipTransition: skip };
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

  it("settles a contextual navigation immediately when returning to the already-committed route", () => {
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/connect", () => undefined, "tap", "contextual");
      beginRouteTransition("/", () => undefined, "tap", "contextual");

      const activeNavs = appInteractionCoordinator
        .getSnapshot()
        .filter(
          (intent) =>
            intent.kind === "navigation" &&
            (intent.status === "accepted" || intent.status === "committing"),
        );
      expect(activeNavs).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });

  it("settles an unacknowledged contextual navigation after the bounded timeout", () => {
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/connect", () => undefined, "tap", "contextual");
      expect(
        appInteractionCoordinator
          .getSnapshot()
          .some((intent) => intent.kind === "navigation" && intent.status === "committing"),
      ).toBe(true);

      vi.advanceTimersByTime(2600);

      const activeNavs = appInteractionCoordinator
        .getSnapshot()
        .filter(
          (intent) =>
            intent.kind === "navigation" &&
            (intent.status === "accepted" || intent.status === "committing"),
        );
      expect(activeNavs).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });
});
