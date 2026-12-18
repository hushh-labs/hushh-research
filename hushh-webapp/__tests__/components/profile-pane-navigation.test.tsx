// @vitest-environment jsdom

import { createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProfileEdgeGesture } from "@/components/app-ui/app-profile-edge-gesture";
import { PROFILE_PANE_OPEN_EVENT, PROFILE_PANE_PREVIEW_EVENT } from "@/lib/navigation/profile-pane";
import { installDrawerMotionKit } from "./drawer-motion-test-kit";

const navigation = vi.hoisted(() => ({ pathname: "/one" }));
const native = vi.hoisted(() => ({ coherent: false }));
vi.mock("@/lib/capacitor/native-presentation-policy", () => ({
  customNativePresentationEnabled: () => native.coherent,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
}));

describe("Profile pane touch navigation", () => {
  beforeEach(() => {
    navigation.pathname = "/one";
    native.coherent = false;
  });

  it("only settles a preview that actually moved, including across tab switches", () => {
    const events: string[] = [];
    const record = (event: Event) => events.push((event as CustomEvent).detail.phase);
    window.addEventListener(PROFILE_PANE_PREVIEW_EVENT, record);
    const kit = installDrawerMotionKit();
    const view = render(<AppProfileEdgeGesture enabled />);
    const point = (x: number, y = 160) => ({ identifier: 1, clientX: x, clientY: y });
    try {
      fireEvent.blur(window);
      fireEvent(document, new Event("visibilitychange"));
      fireEvent.touchStart(document, { touches: [point(320)] });
      fireEvent.touchEnd(document, { changedTouches: [point(320)] });
      fireEvent.touchStart(document, { touches: [point(320)] });
      fireEvent.touchMove(document, { touches: [point(311, 161)] });
      fireEvent.touchEnd(document, { changedTouches: [point(311, 161)] });
      expect(events).toEqual([]);
      fireEvent.touchStart(document, { touches: [point(320)] });
      fireEvent.touchMove(document, { touches: [point(284)] });
      // Moves are written once per frame; nothing is sent until it paints.
      expect(events).toEqual([]);
      kit.paintFrame();
      fireEvent.blur(window);
      fireEvent(document, new Event("visibilitychange"));
      expect(events).toEqual(["drag", "cancel"]);
    } finally {
      view.unmount();
      kit.restore();
      vi.restoreAllMocks();
      window.removeEventListener(PROFILE_PANE_PREVIEW_EVENT, record);
    }
  });

  it("previews from the recognised point with one write per frame, never on <html> per move", () => {
    const details: Array<{ phase: string; distance: number; velocity?: number }> = [];
    const record = (event: Event) => details.push((event as CustomEvent).detail);
    window.addEventListener(PROFILE_PANE_PREVIEW_EVENT, record);
    const kit = installDrawerMotionKit();
    const view = render(<AppProfileEdgeGesture enabled />);
    const root = document.documentElement;
    const writes = vi.spyOn(root.style, "setProperty");
    const send = (type: string, x: number, timeStamp: number) => {
      const point = { identifier: 1, clientX: x, clientY: 160 };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        touches: { value: type === "touchend" ? [] : [point] },
        changedTouches: { value: [point] },
        timeStamp: { value: timeStamp },
      });
      fireEvent(document, event);
    };
    try {
      send("touchstart", 320, 1000);
      for (const [x, t] of [[300, 1016], [290, 1020], [280, 1024], [270, 1028]] as const) send("touchmove", x, t);
      expect(details).toEqual([]);
      kit.paintFrame();
      // 50 px of travel minus the 18 px it took to recognise the swipe.
      expect(details).toEqual([{ phase: "drag", distance: 32 }]);
      send("touchend", 240, 1040);
      expect(details.at(-1)).toMatchObject({ phase: "commit", distance: 62 });
      expect(details.at(-1)!.velocity).toBeLessThan(0);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      kit.restore();
      vi.restoreAllMocks();
      window.removeEventListener(PROFILE_PANE_PREVIEW_EVENT, record);
    }
  });

  it("leaves opening to the native Profile button instead of a competing React edge gesture", () => {
    native.coherent = true;
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    const view = render(<AppProfileEdgeGesture enabled />);
    try {
      fireEvent.touchStart(document, { touches: [{ identifier: 1, clientX: 320, clientY: 160 }] });
      fireEvent.touchMove(document, { touches: [{ identifier: 1, clientX: 180, clientY: 164 }] });
      fireEvent.touchEnd(document, { changedTouches: [{ identifier: 1, clientX: 150, clientY: 164 }] });
      expect(opened).not.toHaveBeenCalled();
      expect(document.documentElement.hasAttribute("data-app-profile-edge-active")).toBe(false);
    } finally {
      view.unmount();
      window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    }
  });

  afterEach(() => {
    document.documentElement.removeAttribute("data-app-profile-edge-active");
  });

  it.each(["/one", "/one/", "/one/index.html", "/"])("opens from a broad leftward body swipe on %s", (pathname) => {
    navigation.pathname = pathname;
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    render(<AppProfileEdgeGesture enabled />);

    fireEvent.touchStart(document, {
      touches: [{ identifier: 1, clientX: 320, clientY: 160 }],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [{ identifier: 1, clientX: 180, clientY: 164 }],
      timeStamp: 100,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 1, clientX: 150, clientY: 164 }],
      timeStamp: 140,
    });

    // The request also carries the shell's synchronous onResult answer.
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ source: "native_swipe" }),
      }),
    );
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });

  it("leaves the touch default alone while tracking a horizontal swipe", () => {
    // The listeners are passive so the compositor never waits on them; an
    // axis-locked leftward swipe still drives the indicator and opens the
    // pane, but it must not cancel the browser's own touch handling.
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    const registrations = vi.spyOn(window, "addEventListener");
    const view = render(<AppProfileEdgeGesture enabled />);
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

    fireEvent.touchStart(document, {
      touches: [{ identifier: 7, clientX: 320, clientY: 160 }],
      timeStamp: 0,
    });
    const move = new TouchEvent("touchmove", {
      bubbles: true,
      cancelable: true,
      touches: [
        { identifier: 7, clientX: 200, clientY: 162 } as unknown as Touch,
      ],
    });
    const cancellation = vi.spyOn(move, "preventDefault");
    document.dispatchEvent(move);
    expect(cancellation).not.toHaveBeenCalled();
    expect(move.defaultPrevented).toBe(false);
    expect(
      document.documentElement.getAttribute("data-app-profile-edge-active"),
    ).toBe("true");

    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 7, clientX: 150, clientY: 162 }],
      timeStamp: 140,
    });
    expect(opened).toHaveBeenCalled();
    view.unmount();
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });

  it("reserves the extreme-left back lane and yields to vertical scrolling", () => {
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    const view = render(<AppProfileEdgeGesture enabled />);

    fireEvent.touchStart(document, {
      touches: [{ identifier: 2, clientX: 20, clientY: 160 }],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [{ identifier: 2, clientX: 0, clientY: 164 }],
      timeStamp: 100,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 2, clientX: 0, clientY: 164 }],
      timeStamp: 140,
    });

    fireEvent.touchStart(document, {
      touches: [{ identifier: 3, clientX: 320, clientY: 160 }],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [{ identifier: 3, clientX: 318, clientY: 300 }],
      timeStamp: 100,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 3, clientX: 318, clientY: 340 }],
      timeStamp: 140,
    });

    expect(opened).not.toHaveBeenCalled();
    view.unmount();
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });

  it("opens from an admitted roster link drag without stealing its tap or a nested control", () => {
    const opened = vi.fn();
    const clicked = vi.fn((event: React.MouseEvent) => event.preventDefault());
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    const view = render(<><AppProfileEdgeGesture enabled /><a data-profile-body-swipe="" href="/one/calendar" onClick={clicked}>Calendar<button type="button"><svg data-testid="nested-control" /></button></a></>);
    const link = view.getByText("Calendar");
    // A quick, slightly drifting tap on an agent is still a link activation.
    const start = createEvent.touchStart(link, { touches: [{ identifier: 1, clientX: 320, clientY: 160 }] });
    const end = createEvent.touchEnd(link, { changedTouches: [{ identifier: 1, clientX: 311, clientY: 161 }] });
    Object.defineProperty(start, "timeStamp", { value: 100 });
    Object.defineProperty(end, "timeStamp", { value: 116 });
    fireEvent(link, start);
    fireEvent.touchMove(link, { touches: [{ identifier: 1, clientX: 311, clientY: 161 }] });
    fireEvent(link, end);
    fireEvent.click(link, { detail: 1 });
    expect(opened).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalledTimes(1);
    clicked.mockClear();
    const swipe = (target: Element) => {
      fireEvent.touchStart(target, { touches: [{ identifier: 1, clientX: 320, clientY: 160 }] });
      fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: 150, clientY: 162 }] });
      fireEvent.touchEnd(target, { changedTouches: [{ identifier: 1, clientX: 140, clientY: 162 }] });
    };
    swipe(view.getByTestId("nested-control"));
    expect(opened).not.toHaveBeenCalled();
    swipe(link);
    expect(opened).toHaveBeenCalledTimes(1);
    fireEvent.click(link, { detail: 1 });
    expect(clicked).not.toHaveBeenCalled();
    fireEvent.click(link, { detail: 0 }); // Keyboard activation is never consumed.
    expect(clicked).toHaveBeenCalledTimes(1);
    view.unmount();
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });

  it("does not attach the Profile opener to dedicated Profile routes", () => {
    navigation.pathname = "/one/profile/account";
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    render(<AppProfileEdgeGesture enabled />);

    fireEvent.touchStart(document, {
      touches: [{ identifier: 4, clientX: 320, clientY: 160 }],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [{ identifier: 4, clientX: 160, clientY: 164 }],
      timeStamp: 80,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 4, clientX: 120, clientY: 164 }],
      timeStamp: 120,
    });

    expect(opened).not.toHaveBeenCalled();
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });

  it.each(["/one/finance", "/one/finance/", "/one/finance/index.html"])("leaves %s to its own swipe surfaces", (pathname) => {
    navigation.pathname = pathname;
    const opened = vi.fn();
    window.addEventListener(PROFILE_PANE_OPEN_EVENT, opened);
    const view = render(<AppProfileEdgeGesture enabled />);

    fireEvent.touchStart(document, {
      touches: [{ identifier: 5, clientX: 320, clientY: 160 }],
      timeStamp: 0,
    });
    fireEvent.touchMove(document, {
      touches: [{ identifier: 5, clientX: 160, clientY: 164 }],
      timeStamp: 80,
    });
    fireEvent.touchEnd(document, {
      changedTouches: [{ identifier: 5, clientX: 120, clientY: 164 }],
      timeStamp: 120,
    });

    expect(opened).not.toHaveBeenCalled();
    view.unmount();
    window.removeEventListener(PROFILE_PANE_OPEN_EVENT, opened);
  });
});
