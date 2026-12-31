import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";

describe("MaterialRipple", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("attaches Zero documentElement MutationObservers on mount", () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");

    render(
      <div>
        <button type="button">
          First
          <MaterialRipple variant="link" effect="glass" />
        </button>
        <button type="button">
          Second
          <MaterialRipple variant="gradient" effect="fill" />
        </button>
      </div>,
    );

    const rootObservations = observeSpy.mock.calls.filter(
      ([target]) =>
        target === document.documentElement || target === document.body,
    );
    expect(rootObservations).toHaveLength(0);
  });

  it("starts a GPU-composited ripple synchronously at 0ms on pointerdown without a 150ms touch delay", () => {
    const { container } = render(
      <button type="button">
        Open
        <MaterialRipple variant="link" effect="glass" />
      </button>,
    );

    const button = container.querySelector("button")!;
    const ripple = button.querySelector<HTMLElement & { attachedTo?: HTMLElement | null }>(
      "md-ripple.morphy-md-ripple",
    );
    expect(ripple).toBeTruthy();
    expect(ripple?.attachedTo).toBe(button);

    fireEvent.pointerDown(button, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      clientX: 24,
      clientY: 16,
    });

    const surface = ripple?.shadowRoot?.querySelector(".surface");
    expect(ripple?.getAttribute("data-pressed")).toBe("true");
    expect(surface?.classList.contains("pressed")).toBe(true);

    fireEvent.pointerUp(button, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 24,
      clientY: 16,
    });

    expect(ripple?.hasAttribute("data-pressed")).toBe(false);
    expect(surface?.classList.contains("pressed")).toBe(false);
  });

  it("presses and releases a centered action without reading layout or computed style", () => {
    const { container } = render(
      <button type="submit" data-ripple-centered="true">
        Send
        <MaterialRipple effect="fill" />
      </button>,
    );
    const button = container.querySelector("button")!;
    const ripple = button.querySelector("md-ripple")!;
    const wave = ripple.shadowRoot!.querySelector<HTMLElement>("[data-ripple-wave]")!;
    wave.animate = vi.fn(() => ({ cancel: vi.fn() } as unknown as Animation));
    const bounds = vi.spyOn(Element.prototype, "getBoundingClientRect");
    const computed = vi.spyOn(window, "getComputedStyle");
    fireEvent.pointerDown(button, { pointerId: 1, pointerType: "touch" });
    expect(ripple.hasAttribute("data-pressed")).toBe(true);
    expect(wave.animate).toHaveBeenCalledOnce();
    fireEvent.pointerUp(button, { pointerId: 1, pointerType: "touch" });
    expect(ripple.hasAttribute("data-pressed")).toBe(false);
    expect(wave.animate).toHaveBeenCalledTimes(2);
    expect(bounds).not.toHaveBeenCalled();
    expect(computed).not.toHaveBeenCalled();
  });

  it("attaches through a visual wrapper to the enclosing actionable", () => {
    const { container } = render(
      <button type="button">
        Open
        <span aria-hidden className="pointer-events-none">
          <MaterialRipple variant="link" effect="glass" />
        </span>
      </button>,
    );

    const button = container.querySelector("button")!;
    const ripple = button.querySelector<HTMLElement & { attachedTo?: HTMLElement | null }>(
      "md-ripple.morphy-md-ripple",
    );
    expect(ripple?.attachedTo).toBe(button);
  });

  it("cancels an active ripple immediately when the pointer drifts past 8px like a scroll gesture", () => {
    const dispatchPointer = (
      target: EventTarget,
      type: string,
      x: number,
      y: number,
      pointerId = 7,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientX: x,
        clientY: y,
        button: 0,
      });
      Object.assign(event, {
        pointerId,
        pointerType: "touch",
        isPrimary: true,
      });
      fireEvent(target, event);
    };
    const onClick = vi.fn();
    const { container } = render(
      <button type="button" onClick={onClick}>
        Scroll row
        <MaterialRipple variant="link" effect="glass" />
      </button>,
    );

    const button = container.querySelector("button")!;
    const ripple = button.querySelector<HTMLElement>("md-ripple.morphy-md-ripple")!;

    dispatchPointer(button, "pointerdown", 20, 20);
    expect(ripple.getAttribute("data-pressed")).toBe("true");

    // 5px micro-wobble keeps the press alive.
    dispatchPointer(button, "pointermove", 23, 24);
    expect(ripple.getAttribute("data-pressed")).toBe("true");

    // >8px scroll movement cancels the press cleanly.
    dispatchPointer(button, "pointermove", 20, 32);
    expect(ripple.hasAttribute("data-pressed")).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("clears an iOS touchcancel without taking ownership of the button tap", () => {
    const onClick = vi.fn();
    const { container } = render(
      <button type="button" onClick={onClick}>
        Open
        <MaterialRipple variant="link" effect="glass" />
      </button>,
    );

    const button = container.querySelector("button")!;
    const ripple = button.querySelector<HTMLElement>("md-ripple.morphy-md-ripple")!;

    fireEvent.pointerDown(button, {
      pointerId: 3,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
    });
    expect(ripple.getAttribute("data-pressed")).toBe("true");

    act(() => {
      button.dispatchEvent(new Event("touchcancel", { bubbles: true }));
    });

    expect(ripple.hasAttribute("data-pressed")).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });
});
