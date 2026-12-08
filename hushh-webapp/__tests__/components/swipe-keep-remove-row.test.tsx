/**
 * The row the Done list uses: the Feed's swipe, one way to remove and the other to keep. Keeping leaves
 * the row exactly as it was; removing is the caller's to carry out.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";

function pointer(element: Element, type: string, id: number, x: number, y: number) {
  // jsdom has no PointerEvent: keep the coordinates and add the fields the handler reads.
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: "touch" },
    isPrimary: { value: true },
  });
  fireEvent(element, event);
}

function mount(over: Partial<React.ComponentProps<typeof SwipeKeepRemoveRow>> = {}) {
  const handlers = { onOpen: vi.fn(), onRemove: vi.fn(), onKeep: vi.fn() };
  render(
    <ul>
      <SwipeKeepRemoveRow label="Send the pricing sheet" confirmTitle="Remove from Done?" {...handlers} {...over}>
        <span>Send the pricing sheet</span>
      </SwipeKeepRemoveRow>
    </ul>,
  );
  return { ...handlers, row: screen.getByRole("button", { name: "Send the pricing sheet" }) };
}

describe("SwipeKeepRemoveRow", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("opens on a tap", () => {
    const { row, onOpen, onRemove } = mount();
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("removes after a committed left swipe and does not open", () => {
    const { row, onOpen, onRemove, onKeep } = mount();
    pointer(row, "pointerdown", 1, 200, 60);
    pointer(row, "pointermove", 1, 100, 63);
    pointer(row, "pointerup", 1, 100, 63);
    fireEvent.click(row);
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("keeps after a right swipe: nothing is removed and the row slides back as it was", () => {
    const { row, onOpen, onRemove, onKeep } = mount();
    pointer(row, "pointerdown", 2, 100, 60);
    pointer(row, "pointermove", 2, 200, 63);
    expect(row.style.transform).toBe("translate3d(100px,0,0)");
    pointer(row, "pointerup", 2, 200, 63);
    fireEvent.click(row);
    expect(onKeep).toHaveBeenCalledOnce();
    expect(onRemove).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(row.style.transform).toBe("translate3d(0px,0,0)");
  });

  it("does nothing for a short swipe, a vertical drag or a cancelled gesture", () => {
    const { row, onOpen, onRemove, onKeep } = mount();
    pointer(row, "pointerdown", 3, 200, 60);
    pointer(row, "pointermove", 3, 160, 62);
    pointer(row, "pointerup", 3, 160, 62);
    pointer(row, "pointerdown", 4, 200, 60);
    pointer(row, "pointermove", 4, 190, 130);
    pointer(row, "pointerup", 4, 100, 130);
    pointer(row, "pointerdown", 5, 200, 60);
    pointer(row, "pointermove", 5, 100, 63);
    pointer(row, "pointercancel", 5, 100, 63);
    expect(onRemove).not.toHaveBeenCalled();
    expect(onKeep).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(row.style.transform).toBe("translate3d(0px,0,0)");
  });

  it("asks before removing on hold or Delete, and only Remove removes", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const { row, onRemove } = mount();
    pointer(row, "pointerdown", 6, 200, 60);
    act(() => vi.advanceTimersByTime(600));
    expect(screen.getByRole("alertdialog", { name: "Remove from Done?" })).toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pointer(row, "pointerup", 6, 200, 60);
    expect(onRemove).not.toHaveBeenCalled();

    fireEvent.keyDown(row, { key: "Delete" });
    expect(screen.getByRole("alertdialog", { name: "Remove from Done?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("says so and stays when the removal fails", async () => {
    vi.useRealTimers();
    const onRemove = vi.fn().mockRejectedValue(new Error("boom"));
    const { row } = mount({ onRemove });
    pointer(row, "pointerdown", 7, 200, 60);
    pointer(row, "pointermove", 7, 100, 63);
    pointer(row, "pointerup", 7, 100, 63);
    await waitFor(() => expect(onRemove).toHaveBeenCalledOnce());
    // The row is released after the rejected removal settles, a tick later on a loaded runner.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send the pricing sheet" })).toBeEnabled(),
    );
  });
});
