import { fireEvent } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";

// Supply the layout missing in jsdom so the real Embla drag handler mounts.
export function measureCalendarPager() {
  const width = 390;
  const parent = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  const size = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.closest("[data-swipe-views-root]") ? width : 0;
  });
  const left = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches('[role="tabpanel"]') ? Array.from(this.parentElement!.children).indexOf(this) * width : 0;
  });
  onTestFinished(() => { parent.mockRestore(); size.mockRestore(); left.mockRestore(); });
}

export function swipeCalendar(target: Element, direction: "left" | "right" = "left") {
  const start = direction === "left" ? 330 : 60;
  const end = direction === "left" ? 60 : 330;
  const touch = (clientX: number) => ({ clientX, clientY: 100 });
  fireEvent.touchStart(target, { touches: [touch(start)] });
  fireEvent.touchMove(target, { touches: [touch(end)], cancelable: true });
  fireEvent.touchEnd(target, { changedTouches: [touch(end)] });
}
