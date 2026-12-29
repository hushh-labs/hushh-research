import { isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

import {
  beginRouteTransition,
  useRouteTransition,
} from "@hushh/morphy/ui/hooks/use-route-transition";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { INTERNAL_APP_NAVIGATION_REQUEST_EVENT } from "@/lib/utils/browser-navigation";

function RouteTransitionHarness() {
  useRouteTransition();
  return <main data-app-shell-content="true" />;
}

describe("route transition History compatibility observer & commit-synced springs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    router.push.mockReset();
    router.replace.mockReset();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    delete document.documentElement.dataset.routeTransition;
    delete document.documentElement.dataset.routeDirection;
    delete document.documentElement.dataset.routeClass;
  });

  it("commits a cross-route replaceState synchronously and classifies modal/stack transitions through the 4-class resolver", () => {
    const view = render(<RouteTransitionHarness />);

    window.history.replaceState({ source: "next-router" }, "", "/one/setup");

    expect(window.location.pathname).toBe("/one/setup");
    expect(document.documentElement.dataset.routeTransition).toBe("pending");
    expect(document.documentElement.dataset.routeDirection).toBe("modal-present");
    expect(document.documentElement.dataset.routeClass).toBe("modal-present");

    view.rerender(<RouteTransitionHarness />);
    expect(document.documentElement.dataset.routeTransition).toBe("entering");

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
    expect(document.documentElement.dataset.routeDirection).toBe("push");
    expect(document.documentElement.dataset.routeClass).toBe("stack-push");
    view.rerender(<RouteTransitionHarness />);
    view.unmount();
  });

  it("commits on Frame 0 and starts the spring enter synchronously in useLayoutEffect([pathname]) with zero OLD->OLD sync VT", () => {
    const startViewTransition = vi.fn();
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: startViewTransition,
    });
    const view = render(<RouteTransitionHarness />);
    try {
      const href = "/one/pkm";
      beginRouteTransition(href, () => window.history.pushState({}, "", href), "tap");
      expect(startViewTransition).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/one/pkm");
      expect(document.documentElement.dataset.routeDirection).toBe("push");
      expect(document.documentElement.dataset.routeTransition).toBe("pending");

      view.rerender(<RouteTransitionHarness />);
      expect(document.documentElement.dataset.routeTransition).toBe("entering");

      expect(isMotionActive()).toBe(true);
      const finish = (target: Element, animationName: string) => {
        const event = new Event("animationend", { bubbles: true });
        Object.assign(event, { animationName });
        fireEvent(target, event);
      };
      const shell = view.getByRole("main");
      // Neither a child's animation nor a retained tab's own glide ends it.
      finish(shell, "badge-pulse");
      const retained = document.createElement("div");
      retained.dataset.appShellContent = "true";
      retained.dataset.retainedTabGlide = "forward";
      shell.append(retained);
      finish(retained, "app-route-push-in");
      expect(document.documentElement.dataset.routeTransition).toBe("entering");

      finish(shell, "app-route-push-in");
      expect(isMotionActive()).toBe(false);
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("still settles, from the authored duration, when no animation end arrives", () => {
    document.documentElement.style.setProperty("--motion-route-push-duration", "200ms");
    const view = render(<RouteTransitionHarness />);
    try {
      beginRouteTransition("/one/pkm", () => window.history.pushState({}, "", "/one/pkm"), "tap");
      view.rerender(<RouteTransitionHarness />);
      vi.advanceTimersByTime(200);
      expect(document.documentElement.dataset.routeTransition).toBe("entering");
      vi.advanceTimersByTime(80);
      expect(document.documentElement.dataset.routeTransition).toBe("idle");
    } finally {
      view.unmount();
      document.documentElement.style.removeProperty("--motion-route-push-duration");
    }
  });

  it("routes <Link> clicks targeting a retained primary tab through requestInternalAppNavigation so <Link> and Navbar share Frame-0 switching", () => {
    const onInternalNav = vi.fn();
    window.addEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onInternalNav);
    const view = render(
      <>
        <RouteTransitionHarness />
        <div data-retained-tab-pane="chat" />
        <a href="/one/connect">Connect</a>
        <a href="/one/files">Files</a>
      </>,
    );
    try {
      fireEvent.click(view.getByText("Connect"));
      expect(onInternalNav).toHaveBeenCalledTimes(1);
      expect((onInternalNav.mock.calls[0]?.[0] as CustomEvent).detail).toMatchObject({
        href: "/one/connect",
        source: "tap",
        transitionMode: "contextual",
      });
      expect(router.push).not.toHaveBeenCalled();

      fireEvent.click(view.getByText("Files"));
      expect(router.push).toHaveBeenCalledWith("/one/files");
    } finally {
      window.removeEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onInternalNav);
      view.unmount();
    }
  });

  it("sets pop direction on browser popstate and modal-dismiss when leaving a modal route", () => {
    window.history.replaceState({}, "", "/one/files");
    const view = render(<RouteTransitionHarness />);
    try {
      window.history.replaceState({}, "", "/one");
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(document.documentElement.dataset.routeDirection).toBe("pop");
      expect(document.documentElement.dataset.routeClass).toBe("stack-pop");

      view.rerender(<RouteTransitionHarness />);
      expect(document.documentElement.dataset.routeTransition).toBe("entering");

      window.history.replaceState({}, "", "/one/location/map");
      view.rerender(<RouteTransitionHarness />);
      window.history.replaceState({}, "", "/one/location");
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(document.documentElement.dataset.routeDirection).toBe("modal-dismiss");
      expect(document.documentElement.dataset.routeClass).toBe("modal-dismiss");
    } finally {
      view.unmount();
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
