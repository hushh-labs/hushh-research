import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { measureCalendarPager } from "./calendar-swipe";

it("keeps the middle page after a reversal but advances on a short flick", () => {
  measureCalendarPager();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const select = vi.fn();
  const commit = vi.fn();
  const options = ["first", "middle", "last"].map(value => ({ value, label: value }));
  const view = render(
    <SwipeViews tabSetId="release" options={options} activeValue="middle" instantSelection
      onSelectionChange={select} onSelectionCommit={commit}>
      {options.map(({ value }) => <div key={value}>{value}</div>)}
    </SwipeViews>,
  );
  const panel = view.getByRole("tabpanel");
  const swipe = (positions: number[]) => {
    positions.forEach((clientX, i) => {
      if (i) act(() => { vi.advanceTimersByTime(i <= 3 ? 60 : 30); });
      const event = new TouchEvent(i ? "touchmove" : "touchstart", {
        bubbles: true, cancelable: true, touches: [{ clientX, clientY: 100 } as Touch],
      });
      Object.defineProperty(event, "timeStamp", { value: performance.now() });
      fireEvent(panel, event);
    });
    const end = new TouchEvent("touchend", { bubbles: true });
    Object.defineProperty(end, "timeStamp", { value: performance.now() });
    fireEvent(panel, end);
    act(() => { vi.advanceTimersByTime(1500); });
  };
  swipe([330, 280, 230, 180, 230, 290, 325]);
  expect(select).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  swipe([330, 275]);
  expect(select).toHaveBeenCalledExactlyOnceWith("last");
  expect(commit).toHaveBeenCalledExactlyOnceWith("last");
});
