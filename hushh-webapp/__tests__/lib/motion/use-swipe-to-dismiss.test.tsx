// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/** @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { useSwipeToDismiss } from "@hushh/morphy/physics/use-swipe-to-dismiss";

function SwipeHarness({
  direction = "down",
  onDismiss,
}: {
  direction?: "down" | "up" | "left" | "right";
  onDismiss: () => void;
}) {
  const handlers = useSwipeToDismiss<HTMLDivElement>({
    direction,
    onDismiss,
  });
  return (
    <div
      data-testid="swipe-surface"
      {...handlers}
      style={{ width: 240, height: 200 }}
    >
      <input data-testid="swipe-input" />
      <p>Menu content</p>
    </div>
  );
}

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: { pointerId: number; clientX: number; clientY: number; button?: number; pointerType?: string },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  fireEvent(target, event);
}

describe("useSwipeToDismiss", () => {
  it("tracks GPU translate3d and opacity immediately on drag and dismisses past threshold", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<SwipeHarness direction="down" onDismiss={onDismiss} />);
    const el = screen.getByTestId("swipe-surface");
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 240,
      height: 200,
      top: 0,
      left: 0,
      right: 240,
      bottom: 200,
      toJSON: () => ({}),
    });

    dispatchPointer(el, "pointerdown", { pointerId: 1, clientX: 100, clientY: 20 });
    dispatchPointer(el, "pointermove", { pointerId: 1, clientX: 100, clientY: 96 });

    expect(el.getAttribute("data-swipe-dragging")).toBe("true");
    expect(el.style.transform).toContain("translate3d(0.00px, 76.00px, 0)");
    expect(Number(el.style.opacity)).toBeLessThan(1);

    dispatchPointer(el, "pointerup", { pointerId: 1, clientX: 100, clientY: 96 });
    vi.advanceTimersByTime(150);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("ignores drags that start inside interactive text inputs", () => {
    const onDismiss = vi.fn();
    render(<SwipeHarness direction="down" onDismiss={onDismiss} />);
    const input = screen.getByTestId("swipe-input");
    const el = screen.getByTestId("swipe-surface");

    dispatchPointer(input, "pointerdown", { pointerId: 2, clientX: 40, clientY: 20 });
    dispatchPointer(el, "pointermove", { pointerId: 2, clientX: 40, clientY: 120 });
    dispatchPointer(el, "pointerup", { pointerId: 2, clientX: 40, clientY: 120 });

    expect(el.getAttribute("data-swipe-dragging")).toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("snaps back cleanly when released before threshold with low velocity", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<SwipeHarness direction="down" onDismiss={onDismiss} />);
    const el = screen.getByTestId("swipe-surface");
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 240,
      height: 200,
      top: 0,
      left: 0,
      right: 240,
      bottom: 200,
      toJSON: () => ({}),
    });

    dispatchPointer(el, "pointerdown", { pointerId: 3, clientX: 100, clientY: 20 });
    vi.advanceTimersByTime(120);
    dispatchPointer(el, "pointermove", { pointerId: 3, clientX: 100, clientY: 36 });
    dispatchPointer(el, "pointerup", { pointerId: 3, clientX: 100, clientY: 36 });
    vi.advanceTimersByTime(220);

    expect(onDismiss).not.toHaveBeenCalled();
    expect(el.style.transform).toBe("");
    vi.useRealTimers();
  });
});
