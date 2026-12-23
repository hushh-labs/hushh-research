// @vitest-environment jsdom

import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppEdgeBackGesture } from "@/components/app-ui/app-edge-back-gesture";
import { registerBackLayer } from "@/lib/navigation/back-layers";

const capacitor = vi.hoisted(() => ({ native: true, platform: "ios" }));
const navigation = vi.hoisted(() => ({ pathname: "/one/kai" }));
const backAction = vi.hoisted(() => ({
  resolve: vi.fn(() => ({ href: "/one", mode: "push", transitionMode: "full" })),
  navigate: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => capacitor.native,
    getPlatform: () => capacitor.platform,
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/navigation/top-shell-back", () => ({
  resolveTopShellBackAction: (...args: unknown[]) => backAction.resolve(...args),
  navigateTopShellBack: (...args: unknown[]) => backAction.navigate(...args),
}));

vi.mock("@/lib/utils/browser-navigation", () => ({
  requestInternalAppNavigation: vi.fn(),
}));

vi.mock("@/lib/capacitor/app-haptics", () => ({
  appHaptic: vi.fn(),
}));

// Load the production hierarchy during module setup, as static imports do.
// The gesture assertion must not include cold Vite module-graph compilation.
const actualBack = await vi.importActual<typeof import("@/lib/navigation/top-shell-back")>("@/lib/navigation/top-shell-back");

function touch(id: number, x: number, y: number) {
  return { identifier: id, clientX: x, clientY: y } as unknown as Touch;
}

describe("AppEdgeBackGesture", () => {
  beforeEach(() => {
    capacitor.native = true;
    capacitor.platform = "ios";
    backAction.navigate.mockClear();
  });

  afterEach(() => {
    document.documentElement.removeAttribute("data-app-edge-back-active");
    document.documentElement.style.removeProperty("--app-edge-back-offset");
  });

  it("enables when a local layer mounts and sends the gesture through the real hierarchy", async () => {
    backAction.resolve.mockImplementation(() => null!);
    backAction.navigate.mockImplementation(params => actualBack.navigateTopShellBack(params));
    const feature = vi.fn(() => true);
    const view = render(
      <>
        <AppEdgeBackGesture />
        <main data-app-shell-content="true" />
      </>,
    );
    let release: () => void = () => {};
    try {
      act(() => { release = registerBackLayer({ pathname: navigation.pathname, depth: 1, back: feature }); });
      fireEvent.touchStart(document, { touches: [touch(99, 12, 300)], timeStamp: 0 });
      fireEvent.touchMove(document, { touches: [touch(99, 100, 304)], timeStamp: 100 });
      fireEvent.touchEnd(document, { changedTouches: [touch(99, 110, 304)], timeStamp: 120 });
      expect(feature).toHaveBeenCalledOnce();
    } finally {
      act(() => release());
      view.unmount();
      backAction.resolve.mockImplementation(() => ({ href: "/one", mode: "push", transitionMode: "full" }));
      backAction.navigate.mockReset();
    }
  });

  it("tracks [data-app-shell-content] 1:1 with GPU translate3d and commits without cancelling the touch default", () => {
    const registrations = vi.spyOn(window, "addEventListener");
    const view = render(
      <>
        <AppEdgeBackGesture />
        <main data-testid="shell-surface" data-app-shell-content="true" />
      </>,
    );
    for (const name of ["pointerdown", "pointermove", "pointerup", "touchstart", "touchmove", "touchend"]) {
      const listeners = registrations.mock.calls.filter(([type]) => type === name);
      expect(listeners).toHaveLength(1);
      expect(listeners[0]).toEqual([name, expect.any(Function),
        expect.objectContaining({ capture: true, passive: true })]);
    }
    for (const [name, , options] of registrations.mock.calls) {
      if (/^(pointer|touch)/.test(name)) expect(options).not.toEqual(expect.objectContaining({ passive: false }));
    }
    registrations.mockRestore();

    // No detached floating arrow pill is rendered.
    expect(view.queryByTestId("app-edge-back-indicator")).toBeNull();

    fireEvent.touchStart(document, {
      touches: [touch(1, 12, 300)],
      timeStamp: 0,
    });

    // Passive listeners: the move must never be default-prevented.
    const move = new TouchEvent("touchmove", {
      bubbles: true,
      cancelable: true,
      touches: [touch(1, 60, 304)],
    });
    const cancellation = vi.spyOn(move, "preventDefault");
    document.dispatchEvent(move);
    expect(cancellation).not.toHaveBeenCalled();
    expect(move.defaultPrevented).toBe(false);

    const surface = view.getByTestId("shell-surface");
    expect(surface.dataset.edgeBackTracking).toBe("true");
    expect(surface.style.transform).toBe("translate3d(40px, 0, 0)");
    expect(document.documentElement.hasAttribute("data-app-edge-back-active")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("--app-edge-back-offset")).toBe("");

    fireEvent.touchEnd(document, {
      changedTouches: [touch(1, 96, 306)],
      timeStamp: 120,
    });

    expect(backAction.navigate).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("springs [data-app-shell-content] back to 0px via WAAPI compositor spring when released short of commit", () => {
    const view = render(
      <>
        <AppEdgeBackGesture />
        <main data-testid="shell-surface" data-app-shell-content="true" />
      </>,
    );
    const surface = view.getByTestId("shell-surface");
    let finishCallback: (() => void) | null = null;
    const animateSpy = vi.fn(() => {
      const animation = {
        currentTime: 0,
        cancel: vi.fn(),
        set onfinish(cb: (() => void) | null) {
          finishCallback = cb;
        },
        get onfinish() {
          return finishCallback;
        },
      } as unknown as Animation;
      return animation;
    });
    surface.animate = animateSpy;

    fireEvent.touchStart(document, { touches: [touch(10, 10, 300)], timeStamp: 0 });
    fireEvent.touchMove(document, { touches: [touch(10, 44, 302)], timeStamp: 200 });
    expect(surface.style.transform).toBe("translate3d(26px, 0, 0)");

    fireEvent.touchEnd(document, { changedTouches: [touch(10, 44, 302)], timeStamp: 350 });
    expect(backAction.navigate).not.toHaveBeenCalled();
    expect(animateSpy).toHaveBeenCalledOnce();

    act(() => {
      finishCallback?.();
    });
    expect(surface.dataset.edgeBackTracking).toBeUndefined();
    expect(surface.style.transform).toBe("");
    view.unmount();
  });

  it.each([
    ["goes back once", 110, 1],
    ["settles a short pull", 40, 0],
  ])("%s with Reduce Motion on", (_name, releaseX, navigations) => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query.includes("reduce"), media: query, onchange: null, addEventListener: vi.fn(),
      removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);
    const errors: string[] = [];
    const onError = (event: ErrorEvent) => { errors.push(event.message); event.preventDefault(); };
    window.addEventListener("error", onError);
    const view = render(
      <>
        <AppEdgeBackGesture />
        <main data-testid="shell-surface" data-app-shell-content="true" />
      </>,
    );
    try {
      fireEvent.touchStart(document, { touches: [touch(7, 12, 300)], timeStamp: 0 });
      fireEvent.touchMove(document, { touches: [touch(7, releaseX, 302)], timeStamp: 400 });
      fireEvent.touchEnd(document, { changedTouches: [touch(7, releaseX, 302)], timeStamp: 900 });
      expect(errors).toEqual([]);
      expect(backAction.navigate).toHaveBeenCalledTimes(navigations);
      const surface = view.getByTestId("shell-surface");
      expect(surface.style.transform).toBe("");
      expect(surface.dataset.edgeBackTracking).toBeUndefined();
    } finally {
      view.unmount();
      window.removeEventListener("error", onError);
      matchMedia.mockRestore();
    }
  });

  it("ignores a touch that starts outside the 28px edge lane", () => {
    const view = render(
      <>
        <AppEdgeBackGesture />
        <main data-testid="shell-surface" data-app-shell-content="true" />
      </>,
    );

    fireEvent.touchStart(document, {
      touches: [touch(2, 120, 300)],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [touch(2, 240, 300)],
      timeStamp: 80,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [touch(2, 240, 300)],
      timeStamp: 120,
    });

    expect(backAction.navigate).not.toHaveBeenCalled();
    expect(view.getByTestId("shell-surface").dataset.edgeBackTracking).toBeUndefined();
    expect(document.documentElement.hasAttribute("data-app-edge-back-active")).toBe(false);
    view.unmount();
  });

  it("yields to a vertical drag that begins in the edge lane", () => {
    render(
      <>
        <AppEdgeBackGesture />
        <main data-app-shell-content="true" />
      </>,
    );

    fireEvent.touchStart(document, {
      touches: [touch(3, 10, 300)],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [touch(3, 14, 340)],
      timeStamp: 60,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [touch(3, 20, 420)],
      timeStamp: 140,
    });

    expect(backAction.navigate).not.toHaveBeenCalled();
  });

  it("does nothing off native iOS", () => {
    capacitor.native = false;
    render(
      <>
        <AppEdgeBackGesture />
        <main data-app-shell-content="true" />
      </>,
    );

    fireEvent.touchStart(document, {
      touches: [touch(4, 12, 300)],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [touch(4, 90, 302)],
      timeStamp: 80,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [touch(4, 110, 302)],
      timeStamp: 120,
    });

    expect(backAction.navigate).not.toHaveBeenCalled();
  });
});
