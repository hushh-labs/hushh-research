// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppChatHistoryEdgeGesture } from "@/components/app-ui/app-chat-history-edge-gesture";
import { SPRING_PRESETS } from "@hushh/morphy/physics/closed-form-spring";
import { installDrawerMotionKit } from "./drawer-motion-test-kit";

const native = vi.hoisted(() => ({ blocked: false, dragging: false, coherent: false }));
vi.mock("@/lib/capacitor/native-presentation-policy", () => ({
  customNativePresentationEnabled: () => native.coherent,
}));
vi.mock("@/lib/capacitor/native-navigation", () => ({
  nativeShellOverlayBlocked: () => native.blocked,
  acquireNativeNavigationBlock: () => {
    native.dragging = true;
    return () => { native.dragging = false; };
  },
}));

let kit: ReturnType<typeof installDrawerMotionKit>;
// Timers are fake (not frames): native isolation runs one macrotask after a paint.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  kit = installDrawerMotionKit();
});

// A finger moves through time: every event lands 120 ms after the previous
// one, so a short pull is slow (no velocity commit) and a long one commits
// on distance.
let clock = 0;
function touch(type: string, x: number, y: number, target: EventTarget = document.body) {
  clock += 120;
  const point = { identifier: 1, clientX: x, clientY: y, target } as unknown as Touch;
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  Object.defineProperty(event, "timeStamp", { value: clock });
  act(() => { target.dispatchEvent(event); });
  // Each event lands in its own display frame, then the post-paint task runs.
  kit.paintFrame();
  act(() => { vi.advanceTimersByTime(0); });
}

function mountChat() {
  document.body.innerHTML =
    '<div class="agent-chat-workspace" data-agent-chat-route="root">' +
    '<button aria-label="Open chat history">history</button>' +
    '<section data-transcript>transcript</section>' +
    "</div>" +
    // The scrim and panel are portalled to <body>, outside the workspace, so
    // they can stack above the fixed bottom bar (founder direction, 2026-09-28).
    '<div data-agent-history-scrim class="fixed invisible"></div>' +
    '<div role="dialog" data-agent-history-drawer class="invisible" aria-label="Agent chat history" aria-hidden="true" style="width: 320px; visibility: hidden"></div>';
  const drawer = document.querySelector<HTMLElement>('[role="dialog"]')!;
  Object.defineProperty(drawer, "offsetWidth", { value: 320 });
  return {
    drawer,
    overlay: document.querySelector<HTMLElement>("[data-agent-history-scrim]")!,
    toggle: document.querySelector<HTMLButtonElement>("button")!,
    transcript: document.querySelector<HTMLElement>("[data-transcript]")!,
  };
}

function mountGesture(open = false) {
  const nodes = mountChat();
  const onOpen = vi.fn();
  const onClose = vi.fn();
  nodes.drawer.setAttribute("aria-hidden", String(!open));
  const view = render(<AppChatHistoryEdgeGesture enabled open={open} onOpen={onOpen} onClose={onClose}
    surfaceRef={{ current: nodes.transcript }} drawerRef={{ current: nodes.drawer }} scrimRef={{ current: nodes.overlay }} />);
  return { ...nodes, onOpen, onClose, view };
}

describe("chat history body gesture", () => {
  afterEach(() => {
    cleanup();
    kit.restore();
    native.blocked = false;
    native.coherent = false;
    document.documentElement.classList.remove("kb-open");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not start a competing React gesture when the complete native family owns History", () => {
    native.coherent = true;
    const { drawer, transcript, onOpen } = mountGesture();
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 180, 302, transcript);
    touch("touchend", 220, 303, transcript);
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("");
    expect(drawer.style.visibility).toBe("hidden");
  });

  it("re-grabs a button-driven opening transition at its rendered position rather than its endpoint", () => {
    const { drawer, overlay, transcript } = mountChat();
    drawer.setAttribute("aria-hidden", "false");
    const motion = document.createElement("section"); drawer.append(motion);
    Object.defineProperty(motion, "offsetWidth", { value: 320 });
    const onClose = vi.fn();
    const view = render(<AppChatHistoryEdgeGesture enabled open onOpen={vi.fn()} onClose={onClose}
      surfaceRef={{ current: transcript }} drawerRef={{ current: drawer }} motionRef={{ current: motion }} scrimRef={{ current: overlay }} />);
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation(element => {
      const style = computed(element);
      return element === motion ? new Proxy(style, { get: (target, key) => key === "transform"
        ? "matrix(1, 0, 0, 1, -120, 0)" : Reflect.get(target, key, target) }) : style;
    });
    touch("touchstart", 200, 300, motion);
    expect(motion.style.transform).toBe("translate3d(-120px, 0, 0)");
    expect(native.dragging).toBe(true); // Native choices stay fenced during a re-grab.
    touch("touchmove", 170, 301, motion);
    expect(motion.style.transform).toBe("translate3d(-150px, 0, 0)");
    expect(drawer.style.transform).toBe("");
    touch("touchcancel", 170, 301, motion);
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each([false, true])("tracks a horizontal trackpad swipe from open=%s without stealing vertical scroll or zoom", (open) => {
    const { transcript, drawer, onOpen, onClose } = mountGesture(open);
    const origin = open ? drawer : transcript;
    function wheel(dx: number, dy: number, ctrlKey = false) {
      const event = new WheelEvent("wheel", { deltaX: dx, deltaY: dy, clientX: 150, ctrlKey, bubbles: true, cancelable: true });
      act(() => { origin.dispatchEvent(event); });
      kit.paintFrame();
      return event.defaultPrevented;
    }
    const delta = open ? 48 : -48;
    expect(wheel(delta, 100)).toBe(false);
    expect(wheel(delta, 0, true)).toBe(false);
    expect(wheel(-delta, 1)).toBe(false);
    expect(wheel(delta, 1)).toBe(true);
    expect(drawer.style.transform).toBe(`translate3d(${open ? -48 : -272}px, 0, 0)`);
    expect(wheel(delta, 1)).toBe(true);
    act(() => vi.advanceTimersByTime(155));
    expect(open ? onClose : onOpen).toHaveBeenCalledTimes(1);
    kit.finishAnimations();
    expect(drawer.style.transform).toBe("");
  });

  it("tracks the finger with the portalled panel and visible scrim without moving the body; commits through the owner", () => {
    const { drawer, overlay, transcript, onOpen } = mountGesture();

    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 140, 302, transcript);
    // 60 px of travel minus the 16 px it took to recognise the pull: no jump.
    expect(drawer.style.transform).toBe("translate3d(-276px, 0, 0)");
    expect(drawer.style.transition).toBe("none");
    expect(drawer.style.visibility).toBe("visible");
    expect(drawer.getAttribute("aria-hidden")).toBe("true");
    expect(Number(overlay.style.opacity)).toBeCloseTo(44 / 320, 3);
    expect(overlay.style.visibility).toBe("visible");
    expect(native.dragging).toBe(true);
    expect(transcript.style.transform).toBe("");
    expect(document.body.style.transform).toBe("");

    touch("touchend", 170, 303, transcript);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(drawer.style.transform).toBe("translate3d(0px, 0, 0)");
    touch("touchend", 170, 303, transcript);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("lets a short pull go back and never starts on the composer or with the drawer open", () => {
    const { drawer, transcript, onOpen, view } = mountGesture();

    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 100, 301, transcript);
    touch("touchend", 100, 301, transcript);
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("translate3d(-320px, 0, 0)");
    view.unmount();
    expect(drawer.style.transform).toBe("");
    expect(drawer.style.visibility).toBe("");
    const next = render(<AppChatHistoryEdgeGesture enabled onOpen={onOpen} onClose={vi.fn()}
      surfaceRef={{ current: transcript }} drawerRef={{ current: drawer }} scrimRef={{ current: document.querySelector<HTMLElement>("[data-agent-history-scrim]") }} />);

    const textarea = document.createElement("textarea");
    transcript.append(textarea);
    touch("touchstart", 80, 300, textarea);
    touch("touchmove", 200, 300, textarea);
    touch("touchend", 200, 300, textarea);
    expect(onOpen).not.toHaveBeenCalled();

    drawer.setAttribute("aria-hidden", "false");
    drawer.style.transform = "";
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 200, 300, transcript);
    expect(drawer.style.transform).toBe("");
    next.unmount();
  });

  it("preserves vertical scroll, horizontal tables, edge-back and overlay ownership, and cancels partial drags", () => {
    const { drawer, overlay, transcript, toggle, onOpen, view } = mountGesture();
    touch("touchstart", 80, 300, toggle); // Outside the bound body.
    touch("touchmove", 200, 300, toggle);
    touch("touchstart", 20, 300, transcript); // Edge-back lane.
    touch("touchmove", 200, 300, transcript);
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 85, 400, transcript);
    touch("touchend", 200, 400, transcript);
    expect(drawer.style.transform).toBe("");
    const table = document.createElement("div");
    table.style.overflowX = "auto";
    Object.defineProperty(table, "scrollWidth", { value: 600 });
    Object.defineProperty(table, "clientWidth", { value: 200 });
    transcript.append(table);
    touch("touchstart", 80, 300, table);
    touch("touchmove", 200, 300, table);
    native.blocked = true;
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 200, 300, transcript);
    native.blocked = false;
    document.documentElement.classList.add("kb-open");
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 200, 300, transcript);
    document.documentElement.classList.remove("kb-open");
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("");
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 200, 300, transcript);
    touch("touchcancel", 200, 300, transcript);
    touch("touchend", 220, 300, transcript);
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("translate3d(-320px, 0, 0)");
    view.unmount();
    expect(drawer.style.transform).toBe("");
    expect(overlay.style.visibility).toBe("");
    expect(drawer.style.willChange).toBe("");
  });
  it("reconciles an immediate owner close instead of pinning the opening presentation", () => {
    const nodes = mountChat();
    const refs = { surfaceRef: { current: nodes.transcript }, drawerRef: { current: nodes.drawer }, scrimRef: { current: nodes.overlay } };
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const view = render(<AppChatHistoryEdgeGesture enabled open={false} onOpen={onOpen} onClose={onClose} {...refs} />);
    touch("touchstart", 80, 300, nodes.transcript);
    touch("touchmove", 200, 300, nodes.transcript);
    touch("touchend", 200, 300, nodes.transcript);
    expect(onOpen).toHaveBeenCalledOnce();
    view.rerender(<AppChatHistoryEdgeGesture enabled open onOpen={onOpen} onClose={onClose} {...refs} />);
    view.rerender(<AppChatHistoryEdgeGesture enabled open={false} onOpen={onOpen} onClose={onClose} {...refs} />);
    expect(nodes.drawer.style.transform).toBe("translate3d(-320px, 0, 0)");
    kit.finishAnimations();
    expect(nodes.drawer.style.transform).toBe("");
    expect(nodes.overlay.style.visibility).toBe("");
    expect(native.dragging).toBe(false);
    view.unmount();
  });

  it("tracks closing from a chat row without selecting it or moving the page, and commits once", () => {
    const { drawer, overlay, transcript, onOpen, onClose } = mountGesture(true);
    native.blocked = true; // The open drawer itself owns native isolation.
    const row = document.createElement("button");
    drawer.append(row);
    const select = vi.fn();
    row.addEventListener("click", select);
    touch("touchstart", 250, 300, row);
    touch("touchmove", 190, 302, row);
    expect(drawer.style.transform).toBe("translate3d(-50px, 0, 0)");
    expect(drawer.style.transition).toBe("none");
    expect(Number(overlay.style.opacity)).toBeCloseTo(270 / 320, 3);
    expect(transcript.style.transform).toBe("");
    expect(document.body.style.transform).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    touch("touchend", 100, 303, row);
    touch("touchend", 100, 303, row);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("translate3d(-320px, 0, 0)");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(select).not.toHaveBeenCalled();
  });

  // Guards one single close: without the landing the pane reappears open and slides out twice.
  it("lands a swiped-closed pane at rest for one frame, and never one that is still open", () => {
    const { drawer, overlay } = mountGesture(true);
    drawer.dataset.state = "open";
    touch("touchstart", 250, 300, drawer);
    touch("touchmove", 200, 301, drawer);
    touch("touchend", 200, 301, drawer);
    kit.finishAnimations(); // A short pull springs back open.
    expect(drawer.dataset.sidePaneLanded).toBeUndefined();
    touch("touchstart", 250, 300, drawer);
    touch("touchmove", 140, 301, drawer);
    touch("touchend", 100, 301, drawer);
    drawer.dataset.state = "closed"; // The owner committed the close.
    kit.finishAnimations();
    expect(drawer.dataset.agentHistoryPreview).toBeUndefined();
    expect(drawer.dataset.sidePaneLanded).toBe("true");
    expect(overlay.dataset.sidePaneLanded).toBe("true");
    kit.paintFrame();
    act(() => { vi.advanceTimersByTime(0); });
    expect(drawer.dataset.sidePaneLanded).toBeUndefined();
    expect(overlay.dataset.sidePaneLanded).toBeUndefined();
  });

  it("restores an incomplete close; retains vertical scrolling, taps and nested-overlay ownership", () => {
    const { drawer, overlay, onClose } = mountGesture(true);
    const backdropClick = vi.fn();
    overlay.addEventListener("click", backdropClick);
    touch("touchstart", 350, 300, overlay);
    touch("touchmove", 330, 300, overlay);
    touch("touchend", 330, 300, overlay);
    expect(drawer.style.transform).toBe("translate3d(0px, 0, 0)");
    expect(onClose).not.toHaveBeenCalled();
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(backdropClick).not.toHaveBeenCalled();
    // A fresh tap during snap-back is intentional, not the prior drag's click.
    // Do not wait for settlement before checking this regression.
    touch("touchstart", 350, 300, overlay);
    touch("touchend", 350, 300, overlay);
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(backdropClick).toHaveBeenCalledOnce();
    kit.finishAnimations();
    expect(drawer.style.transform).toBe("");
    expect(native.dragging).toBe(false);
    touch("touchstart", 250, 300, drawer);
    touch("touchmove", 245, 200, drawer);
    touch("touchend", 100, 200, drawer);
    expect(drawer.style.transform).toBe("");
    const row = document.createElement("button");
    drawer.append(row);
    const selected = vi.fn();
    row.addEventListener("click", selected);
    touch("touchstart", 200, 300, row);
    touch("touchend", 200, 300, row);
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(selected).toHaveBeenCalledOnce();
    const modal = document.createElement("div");
    modal.dataset.slot = "alert-dialog-content";
    modal.dataset.state = "open";
    document.body.append(modal);
    touch("touchstart", 250, 300, drawer);
    touch("touchmove", 100, 300, drawer);
    touch("touchend", 100, 300, drawer);
    expect(drawer.style.transform).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    modal.remove();
    touch("touchstart", 250, 300, drawer);
    touch("touchmove", 100, 300, drawer);
    touch("touchcancel", 100, 300, drawer);
    touch("touchend", 100, 300, drawer);
    expect(drawer.style.transform).toBe("translate3d(0px, 0, 0)");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("coalesces many moves into one transform per frame and keeps isolation off the first moved frame", () => {
    const { drawer, transcript } = mountGesture();
    touch("touchstart", 80, 300, transcript);
    const raw = (x: number) => {
      clock += 4;
      const point = { identifier: 1, clientX: x, clientY: 300, target: transcript } as unknown as Touch;
      const event = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
      Object.defineProperty(event, "touches", { value: [point] });
      Object.defineProperty(event, "changedTouches", { value: [point] });
      Object.defineProperty(event, "timeStamp", { value: clock });
      act(() => { transcript.dispatchEvent(event); });
    };
    for (const x of [100, 110, 120, 130, 140]) raw(x);
    // Moves only record the finger: nothing is written until the frame.
    expect(drawer.style.transform).toBe("");
    kit.paintFrame();
    expect(drawer.style.transform).toBe("translate3d(-276px, 0, 0)");
    // Shell isolation is claimed after that frame is presented, never inside it.
    expect(native.dragging).toBe(false);
    act(() => { vi.advanceTimersByTime(0); });
    expect(native.dragging).toBe(true);
  });

  it("releases into the drawer spring from the drawn position with the finger's velocity, and a re-grab continues from the drawn frame", () => {
    const { drawer, overlay, transcript } = mountChat();
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const refs = { surfaceRef: { current: transcript }, drawerRef: { current: drawer }, scrimRef: { current: overlay } };
    const view = render(<AppChatHistoryEdgeGesture enabled open={false} onOpen={onOpen} onClose={onClose} {...refs} />);
    touch("touchstart", 80, 300, transcript);
    touch("touchmove", 180, 302, transcript);
    expect(drawer.style.transform).toBe("translate3d(-236px, 0, 0)");
    touch("touchend", 200, 303, transcript);
    expect(onOpen).toHaveBeenCalledOnce();
    const [panelSpring, scrimSpring] = kit.animations.slice(-2);
    expect(panelSpring!.element).toBe(drawer);
    expect(scrimSpring!.element).toBe(overlay);
    // Shared timeline, continuous with the finger, ending at rest.
    expect(scrimSpring!.duration).toBe(panelSpring!.duration);
    expect(panelSpring!.keyframes[0]!.transform).toBe("translate3d(-236px, 0, 0)");
    expect(panelSpring!.keyframes.at(-1)!.transform).toBe("translate3d(0px, 0, 0)");
    expect(drawer.style.transform).toBe("translate3d(0px, 0, 0)"); // No flash of the start value at finish.
    // Critically damped: never visibly past the open edge.
    const offsets = panelSpring!.keyframes.map((frame) => Number(/\((-?[\d.]+)px/.exec(String(frame.transform))![1]));
    expect(Math.max(...offsets)).toBeLessThanOrEqual(24);
    expect(panelSpring!.duration).toBeGreaterThan(SPRING_PRESETS.drawer.visualDuration * 1000);
    // The owner commits open; grab it mid-flight: the drawer stops where it is drawn.
    drawer.setAttribute("aria-hidden", "false");
    view.rerender(<AppChatHistoryEdgeGesture enabled open onOpen={onOpen} onClose={onClose} {...refs} />);
    panelSpring!.currentTime = 80;
    touch("touchstart", 200, 300, drawer);
    expect(panelSpring!.cancelled).toBe(true);
    const caught = Number(/\((-?[\d.]+)px/.exec(drawer.style.transform)![1]);
    expect(caught).toBeLessThan(0);
    expect(caught).toBeGreaterThan(-236);
    touch("touchmove", 190, 300, drawer);
    expect(Number(/\((-?[\d.]+)px/.exec(drawer.style.transform)![1])).toBeCloseTo(caught - 10, 5);
  });

  it("registers non-passive touchmove and calls preventDefault only after horizontal drag locks", () => {
    const { transcript, drawer } = mountGesture();
    const dispatchTouch = (type: string, x: number, y: number, target: EventTarget) => {
      clock += 60;
      const point = { identifier: 2, clientX: x, clientY: y, target } as unknown as Touch;
      const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [point] });
      Object.defineProperty(event, "changedTouches", { value: [point] });
      Object.defineProperty(event, "timeStamp", { value: clock });
      act(() => { target.dispatchEvent(event); });
      kit.paintFrame();
      return event.defaultPrevented;
    };

    // Vertical scroll stays unblocked (defaultPrevented === false).
    dispatchTouch("touchstart", 80, 300, transcript);
    expect(dispatchTouch("touchmove", 82, 340, transcript)).toBe(false);
    dispatchTouch("touchend", 82, 340, transcript);

    // Small undecided horizontal wiggle does not block scroll prematurely.
    dispatchTouch("touchstart", 80, 300, transcript);
    expect(dispatchTouch("touchmove", 88, 301, transcript)).toBe(false);

    // Once horizontal drag crosses axis lock, preventDefault locks out vertical scroll & overscroll.
    expect(dispatchTouch("touchmove", 140, 302, transcript)).toBe(true);
    expect(drawer.style.transform).toBe("translate3d(-276px, 0, 0)");
    expect(dispatchTouch("touchmove", 180, 303, transcript)).toBe(true);
    dispatchTouch("touchend", 180, 303, transcript);
  });

  it("supports full touch pointer drag parity (open, close, mouse ignore, and paired touchmove preventDefault)", () => {
    const { drawer, overlay, transcript, onOpen, onClose, view } = mountGesture(false);
    drawer.dataset.slot = "sheet-content";
    drawer.dataset.state = "closed";

    const pointer = (
      type: string,
      x: number,
      y: number,
      target: EventTarget,
      pointerType = "touch",
      pointerId = 7,
    ) => {
      clock += 60;
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      }) as PointerEvent;
      Object.defineProperty(event, "pointerId", { value: pointerId });
      Object.defineProperty(event, "pointerType", { value: pointerType });
      Object.defineProperty(event, "isPrimary", { value: true });
      Object.defineProperty(event, "timeStamp", { value: clock });
      act(() => { target.dispatchEvent(event); });
      kit.paintFrame();
      act(() => { vi.advanceTimersByTime(0); });
      return event;
    };

    // Mouse drags never steal text selection.
    pointer("pointerdown", 80, 300, transcript, "mouse", 99);
    pointer("pointermove", 200, 300, transcript, "mouse", 99);
    pointer("pointerup", 200, 300, transcript, "mouse", 99);
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer.style.transform).toBe("");

    // Touch pointer drag opens 1:1 with the finger and prevents paired touchmove scroll once locked.
    pointer("pointerdown", 80, 300, transcript, "touch", 7);
    pointer("pointermove", 140, 301, transcript, "touch", 7);
    expect(drawer.style.transform).toBe("translate3d(-276px, 0, 0)");
    expect(Number(overlay.style.opacity)).toBeCloseTo(44 / 320, 3);

    // Paired browser touchmove while pointer gesture is horizontally locked must still preventDefault.
    const pairedTouch = new Event("touchmove", { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(pairedTouch, "touches", {
      value: [{ identifier: 7, clientX: 140, clientY: 301, target: transcript }],
    });
    act(() => { transcript.dispatchEvent(pairedTouch); });
    expect(pairedTouch.defaultPrevented).toBe(true);

    pointer("pointerup", 180, 302, transcript, "touch", 7);
    expect(onOpen).toHaveBeenCalledOnce();
    kit.finishAnimations();

    // Open drawer with RetainedSidePane's data-slot="sheet-content" can still swipe-close via pointer drag.
    drawer.setAttribute("aria-hidden", "false");
    drawer.dataset.state = "open";
    view.rerender(
      <AppChatHistoryEdgeGesture
        enabled
        open
        onOpen={onOpen}
        onClose={onClose}
        surfaceRef={{ current: transcript }}
        drawerRef={{ current: drawer }}
        scrimRef={{ current: overlay }}
      />,
    );
    pointer("pointerdown", 250, 300, drawer, "touch", 8);
    pointer("pointermove", 150, 301, drawer, "touch", 8);
    expect(drawer.style.transform).toBe("translate3d(-90px, 0, 0)");
    pointer("pointerup", 100, 302, drawer, "touch", 8);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
