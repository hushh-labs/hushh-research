import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { beginRouteTransition, useRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";

const route = vi.hoisted(() => ({ pathname: "/one", router: { prefetch: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => route.router,
  usePathname: () => route.pathname,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/capacitor/app-haptics", () => ({ appHaptic: vi.fn() }));
vi.mock("@/lib/utils/browser-navigation", () => ({
  prefetchInternalRoute: vi.fn(),
  requestInternalAppNavigation: vi.fn(),
}));

beforeEach(() => {
  vi.useFakeTimers();
  route.pathname = "/one";
  window.history.replaceState(null, "", route.pathname);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps deferred retained history owned until route commit without a fallback timer", async () => {
  const { rerender, unmount } = renderHook(() => useRouteTransition());
  const schedule = vi.spyOn(window, "setTimeout");
  const query = vi.spyOn(document, "querySelectorAll");
  beginRouteTransition("/one/feed", markRetainedSwap => markRetainedSwap(), "tap", "contextual");
  expect(schedule.mock.calls.some(([, ms]) => ms === 2500)).toBe(false);
  const intent = appInteractionCoordinator.getSnapshot().find(entry => entry.status === "committing")!;
  expect(appInteractionCoordinator.isCurrentNavigation(intent.id)).toBe(true);
  await Promise.resolve();
  route.pathname = "/one/feed/";
  window.history.pushState(null, "", route.pathname);
  rerender();
  expect(document.documentElement.dataset.routeTransition).toBe("idle");
  expect(appInteractionCoordinator.isCurrentNavigation(intent.id)).toBe(false);
  vi.advanceTimersByTime(3000);
  expect(query).not.toHaveBeenCalledWith("a[href]");
  unmount();
});

it("cancels only the deferred intent that owns the discarded frame", () => {
  const { unmount } = renderHook(() => useRouteTransition());
  let cancelFirst!: () => void;
  let cancelSecond!: () => void;
  beginRouteTransition("/one/feed", mark => { cancelFirst = mark(); }, "tap", "contextual");
  beginRouteTransition("/one/connect", mark => { cancelSecond = mark(); }, "tap", "contextual");
  const second = appInteractionCoordinator.getSnapshot().find(entry => entry.status === "committing")!;
  cancelFirst();
  expect(appInteractionCoordinator.isCurrentNavigation(second.id)).toBe(true);
  cancelSecond();
  expect(appInteractionCoordinator.isCurrentNavigation(second.id)).toBe(false);
  unmount();
});

it("preserves timeout recovery for router fallback even when both URLs name primary tabs", () => {
  const { unmount } = renderHook(() => useRouteTransition());
  beginRouteTransition("/one/feed", () => {}, "tap", "contextual");
  vi.advanceTimersByTime(2500);
  expect(appInteractionCoordinator.getSnapshot()).toContainEqual(expect.objectContaining({
    target: "/one/feed", reason: "contextual_settle_timeout",
  }));
  unmount();
});

it("warms once per retained family and resumes scanning on drill-in and return", () => {
  const query = vi.spyOn(document, "querySelectorAll");
  const scans = () => query.mock.calls.filter(([selector]) => selector === "a[href]").length;
  const pane = document.createElement("div");
  pane.dataset.retainedTabPane = "dashboard";
  document.body.append(pane);
  const { rerender, unmount } = renderHook(() => useRouteTransition());
  vi.advanceTimersByTime(1600);
  expect(scans()).toBe(1);
  route.pathname = "/one/connect";
  rerender();
  vi.advanceTimersByTime(1600);
  expect(scans()).toBe(1);
  route.pathname = "/one/files";
  rerender();
  vi.advanceTimersByTime(1600);
  expect(scans()).toBe(2);
  route.pathname = "/one/feed";
  rerender();
  vi.advanceTimersByTime(1600);
  pane.remove();
  expect(scans()).toBe(3);
  unmount();
});
