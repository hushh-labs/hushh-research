// @vitest-environment jsdom

import { act, createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppEdgeBackGesture } from "@/components/app-ui/app-edge-back-gesture";
import { registerBackLayer } from "@/lib/navigation/back-layers";
import { resetPageSlideForTest } from "@/lib/navigation/page-slide";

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

function touch(id: number, x: number, y: number) {
  return { identifier: id, clientX: x, clientY: y } as unknown as Touch;
}

/** jsdom ignores a given timeStamp and uses the clock, so a slow machine turned a drag into a flick. */
function fireTouch(type: "touchStart" | "touchMove" | "touchEnd", target: Document | Element, init: { timeStamp?: number }) {
  const event = createEvent[type](target, init);
  if (init.timeStamp !== undefined) Object.defineProperty(event, "timeStamp", { value: init.timeStamp });
  return fireEvent(target, event);
}

/** The leaving page over the live tab that Back returns to. */
function LiveBack() {
  return (
    <div ref={(node) => { if (node) Object.defineProperty(node, "clientWidth", { configurable: true, value: 390 }); }}>
      <AppEdgeBackGesture />
      <main data-retained-tab-deck="" hidden>
        <div data-retained-tab-pane="dashboard" hidden>
          <div><div data-retained-tab-content="">
            <p data-testid="previous" ref={(node) => node?.style.setProperty("display", "none", "important")}>One</p>
          </div></div>
        </div>
      </main>
      <div data-app-route-stage="" data-testid="page">Finance</div>
    </div>
  );
}

describe("AppEdgeBackGesture", () => {
  beforeEach(() => {
    capacitor.native = true;
    capacitor.platform = "ios";
    backAction.navigate.mockClear();
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  });

  afterEach(() => {
    resetPageSlideForTest();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("data-app-edge-back-active");
    document.documentElement.style.removeProperty("--app-edge-back-offset");
  });

  it("enables when a local layer mounts and sends the gesture through the real hierarchy", async () => {
    const actual = await vi.importActual<typeof import("@/lib/navigation/top-shell-back")>("@/lib/navigation/top-shell-back");
    backAction.resolve.mockImplementation(() => null!);
    backAction.navigate.mockImplementation(params => actual.navigateTopShellBack(params));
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
      fireTouch("touchStart", document, { touches: [touch(99, 12, 300)], timeStamp: 0 });
      fireTouch("touchMove", document, { touches: [touch(99, 100, 304)], timeStamp: 100 });
      fireTouch("touchEnd", document, { changedTouches: [touch(99, 110, 304)], timeStamp: 120 });
      expect(feature).toHaveBeenCalledOnce();
    } finally {
      act(() => release());
      view.unmount();
      backAction.resolve.mockImplementation(() => ({ href: "/one", mode: "push", transitionMode: "full" }));
      backAction.navigate.mockReset();
    }
  });

  it("follows the finger over the live previous page, then goes back once it is away", async () => {
    const registrations = vi.spyOn(window, "addEventListener");
    const view = render(<LiveBack />);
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

    fireTouch("touchStart", document, {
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

    const page = view.getByTestId("page");
    const previous = view.getByTestId("previous");
    expect(page.style.transform).toBe("translate3d(40px, 0, 0)");
    expect(previous.style.display).toBe("");

    fireTouch("touchEnd", document, { changedTouches: [touch(1, 300, 306)], timeStamp: 120 });

    // The route waits for the page to leave, so it never shares a frame with it.
    expect(backAction.navigate).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(backAction.navigate).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(backAction.navigate.mock.calls[0]?.[0]).toMatchObject({ motion: "done" });
    view.unmount();
  });

  it("returns the page and hides the previous one again when let go early", async () => {
    const view = render(<LiveBack />);
    const page = view.getByTestId("page");
    fireTouch("touchStart", document, { touches: [touch(10, 10, 300)], timeStamp: 0 });
    fireTouch("touchMove", document, { touches: [touch(10, 44, 302)], timeStamp: 200 });
    expect(page.style.transform).toBe("translate3d(26px, 0, 0)");

    fireTouch("touchEnd", document, { changedTouches: [touch(10, 44, 302)], timeStamp: 350 });
    await vi.waitFor(() => expect(page.style.transform).toBe(""), { timeout: 2000 });
    expect(view.getByTestId("previous").style.display).toBe("none");
    expect(backAction.navigate).not.toHaveBeenCalled();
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
      fireTouch("touchStart", document, { touches: [touch(7, 12, 300)], timeStamp: 0 });
      fireTouch("touchMove", document, { touches: [touch(7, releaseX, 302)], timeStamp: 400 });
      fireTouch("touchEnd", document, { changedTouches: [touch(7, releaseX, 302)], timeStamp: 900 });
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

    fireTouch("touchStart", document, {
      touches: [touch(2, 120, 300)],
      timeStamp: 0,
    });
    fireTouch("touchMove", document, {
      touches: [touch(2, 240, 300)],
      timeStamp: 80,
    });
    fireTouch("touchEnd", document, {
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

    fireTouch("touchStart", document, {
      touches: [touch(3, 10, 300)],
      timeStamp: 0,
    });
    fireTouch("touchMove", document, {
      touches: [touch(3, 14, 340)],
      timeStamp: 60,
    });
    fireTouch("touchEnd", document, {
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

    fireTouch("touchStart", document, {
      touches: [touch(4, 12, 300)],
      timeStamp: 0,
    });
    fireTouch("touchMove", document, {
      touches: [touch(4, 90, 302)],
      timeStamp: 80,
    });
    fireTouch("touchEnd", document, {
      changedTouches: [touch(4, 110, 302)],
      timeStamp: 120,
    });

    expect(backAction.navigate).not.toHaveBeenCalled();
  });
});
