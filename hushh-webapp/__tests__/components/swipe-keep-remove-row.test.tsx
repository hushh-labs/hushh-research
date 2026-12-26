/**
 * The row the Done list uses: the Feed's swipe, one way to remove and the other to keep. Keeping leaves
 * the row exactly as it was; removing is the caller's to carry out.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SwipeKeepRemoveRow } from "@/components/app-ui/swipe-keep-remove-row";

function pointer(element: Element, type: string, id: number, x: number, y: number, pointerType = "touch") {
  // jsdom has no PointerEvent: keep the coordinates and add the fields the handler reads.
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: pointerType },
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

  it("asks first when a swipe removal cannot be undone, by finger and by trackpad", () => {
    const { row, onRemove } = mount({ confirmOnSwipe: true, confirmAction: "Cancel meeting" });
    pointer(row, "pointerdown", 8, 200, 60);
    pointer(row, "pointermove", 8, 100, 63);
    pointer(row, "pointerup", 8, 100, 63);
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel meeting" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.wheel(row.closest("li")!, { deltaX: 200, deltaY: 0 });
    act(() => void vi.advanceTimersByTime(1000));
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel meeting" })).toBeTruthy();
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


/**
 * A row with its own buttons and text on it (a Recent update). Its controls keep their taps, its text can still be
 * selected with a mouse, and a finger or a held mouse button moves it.
 */
describe("SwipeKeepRemoveRow as a region", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function mountRegion() {
    const onRemove = vi.fn();
    const onKeep = vi.fn();
    const onView = vi.fn();
    render(
      <ul>
        <SwipeKeepRemoveRow region label="Google Account access granted" confirmTitle="Remove this update?" onRemove={onRemove} onKeep={onKeep}>
          <p>Google reports that Hushh was allowed access.</p>
          <button type="button" onClick={onView}>
            View email
          </button>
        </SwipeKeepRemoveRow>
      </ul>,
    );
    return { onRemove, onKeep, onView, row: screen.getByRole("group", { name: "Google Account access granted" }) };
  }

  it("is a group, not a button, so its own button can be pressed", () => {
    const { onView } = mountRegion();
    fireEvent.click(screen.getByRole("button", { name: "View email" }));
    expect(onView).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Google Account access granted" })).toBeNull();
  });

  it("moves with a finger at once: a left swipe removes", () => {
    const { row, onRemove, onKeep } = mountRegion();
    pointer(row, "pointerdown", 1, 200, 60);
    pointer(row, "pointermove", 1, 100, 63);
    pointer(row, "pointerup", 1, 100, 63);
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("and a right swipe keeps, leaving the row as it was", () => {
    const { row, onRemove, onKeep } = mountRegion();
    pointer(row, "pointerdown", 2, 100, 60);
    pointer(row, "pointermove", 2, 200, 63);
    pointer(row, "pointerup", 2, 200, 63);
    expect(onKeep).toHaveBeenCalledOnce();
    expect(onRemove).not.toHaveBeenCalled();
    expect(row.style.transform).toBe("translate3d(0px,0,0)");
  });

  it("does not start a move, or a hold, from a press on the row's own button", () => {
    const { onRemove } = mountRegion();
    const button = screen.getByRole("button", { name: "View email" });
    pointer(button, "pointerdown", 3, 200, 60);
    pointer(button, "pointermove", 3, 100, 63);
    pointer(button, "pointerup", 3, 100, 63);
    act(() => vi.advanceTimersByTime(700));
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("leaves a quick mouse drag to the browser, so text can be selected and copied", () => {
    const { row, onRemove, onKeep } = mountRegion();
    pointer(row, "pointerdown", 4, 300, 60, "mouse");
    pointer(row, "pointermove", 4, 120, 62, "mouse");
    expect(row.style.transform).toBe("translate3d(0px,0,0)");
    pointer(row, "pointerup", 4, 120, 62, "mouse");
    act(() => vi.advanceTimersByTime(700));
    expect(onRemove).not.toHaveBeenCalled();
    expect(onKeep).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("picks the row up when the mouse button is held, then moves it like a finger", () => {
    const { row, onRemove } = mountRegion();
    pointer(row, "pointerdown", 5, 300, 60, "mouse");
    act(() => vi.advanceTimersByTime(360));
    expect(row).toHaveAttribute("data-grab");
    pointer(row, "pointermove", 5, 200, 62, "mouse");
    expect(row.style.transform).toBe("translate3d(-100px,0,0)");
    pointer(row, "pointerup", 5, 200, 62, "mouse");
    expect(onRemove).toHaveBeenCalledOnce();
    expect(row).not.toHaveAttribute("data-grab");
  });

  it("asks before removing when the mouse button is held still, and on Delete; right-click stays the browser's", () => {
    const { row, onRemove } = mountRegion();
    pointer(row, "pointerdown", 6, 300, 60, "mouse");
    act(() => vi.advanceTimersByTime(650));
    expect(screen.getByRole("alertdialog", { name: "Remove this update?" })).toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pointer(row, "pointerup", 6, 300, 60, "mouse");
    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    fireEvent(row, context);
    expect(context.defaultPrevented).toBe(false);
    fireEvent.keyDown(row, { key: "Delete" });
    expect(screen.getByRole("alertdialog", { name: "Remove this update?" })).toBeInTheDocument();
  });
});
