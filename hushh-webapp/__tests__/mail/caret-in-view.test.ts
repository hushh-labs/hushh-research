import { afterEach, expect, it, vi } from "vitest";

import { keepCaretInView } from "@/lib/mail/caret-in-view";

let resized = () => {};
const box = (top: number, bottom: number) => () => ({ top, bottom }) as DOMRect;
const open = () => {
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { resized = run; } observe() {} disconnect() { resized = () => {}; } });
  document.body.innerHTML = '<div style="overflow-y: auto"><textarea></textarea></div>';
  const scroller = document.body.firstElementChild as HTMLElement;
  const field = scroller.firstElementChild as HTMLTextAreaElement;
  // The caret's line ends 300 down the field, and the window shows 200 of it.
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(280);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(20);
  field.getBoundingClientRect = box(100, 500);
  scroller.getBoundingClientRect = box(100, 300);
  return { scroller, field, stop: keepCaretInView(field) };
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

it("scrolls the line being written above the faded bottom of its window, and leaves no copy of the words", () => {
  const { scroller, field, stop } = open();
  resized();
  expect(scroller.scrollTop).toBe(0); // Nobody is writing yet.
  field.focus();
  resized();
  expect(scroller.scrollTop).toBe(140);
  expect(scroller.children).toHaveLength(1);
  stop();
});

it("does not move a line that can be seen, or a message that cannot be changed", () => {
  const { scroller, field } = open();
  field.focus();
  field.readOnly = true;
  resized();
  field.readOnly = false;
  scroller.getBoundingClientRect = box(100, 500);
  resized();
  expect(scroller.scrollTop).toBe(0);
});
