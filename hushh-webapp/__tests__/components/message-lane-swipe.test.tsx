import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";

import { useLaneSwipe } from "@/components/direct-messages/use-lane-swipe";

const change = vi.fn(), open = vi.fn();
let phone = true;

function Lists({ lane = "people" as const, enabled = true }: { lane?: "people" | "circles"; enabled?: boolean }) {
  const page = useRef<HTMLElement>(null);
  useLaneSwipe(page, { lane, enabled, onChange: change });
  const list = (name: string) => <>
    <input aria-label={`Search ${name}`} /><div data-lane-tabs />
    <div data-testid={`${name}-body`}><button onClick={open}>{name} row</button></div>
  </>;
  return <section ref={page} data-testid="page">
    <aside data-lane-list="people">{list("people")}</aside>
    <div><aside data-lane-list="circles">{list("circles")}</aside></div>
  </section>;
}
const at = (x: number, y = 300) => ({ touches: [{ identifier: 1, clientX: x, clientY: y }] });
function swipe(target: Element, from: number, to: number, y = 300) {
  fireEvent.touchStart(target, at(from));
  for (let step = 1; step <= 8; step += 1) fireEvent.touchMove(target, at(from + ((to - from) * step) / 8, 300 + ((y - 300) * step) / 8));
}

describe("swiping between People and Circles", () => {
  beforeEach(() => {
    change.mockClear(); open.mockClear(); phone = true;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    // Reduced motion ends the release at once, so the test needs no clock.
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion") || phone,
      addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("carries both lists with the finger, changes once, and does not open the row under it", () => {
    render(<Lists />);
    const row = screen.getByText("people row");
    swipe(row, 340, 90);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(screen.getByTestId("page")).toHaveAttribute("data-lane-swiping", "people");
    expect(screen.getByTestId("people-body").style.transform).toMatch(/translate3d\(-2/);
    expect(screen.getByTestId("circles-body").style.transform).toMatch(/translate3d\(2/);
    expect(change).not.toHaveBeenCalled();
    fireEvent.touchEnd(row, { touches: [] });
    fireEvent.click(row);
    expect(change).toHaveBeenCalledExactlyOnceWith("circles");
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId("people-body").style.transform).toBe("");
    expect(screen.getByTestId("page")).not.toHaveAttribute("data-lane-swiping");
    fireEvent.click(row);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("goes back from Circles, and has nothing on the outer side", () => {
    render(<Lists lane="circles" />);
    const row = screen.getByText("circles row");
    swipe(row, 300, 40); fireEvent.touchEnd(row, { touches: [] });
    expect(change).not.toHaveBeenCalled();
    swipe(row, 60, 330); fireEvent.touchEnd(row, { touches: [] });
    expect(change).toHaveBeenCalledExactlyOnceWith("people");
  });

  it.each([
    ["a vertical scroll", () => swipe(screen.getByText("people row"), 300, 280, 80)],
    ["the search box", () => swipe(screen.getByLabelText("Search people"), 340, 90)],
    ["the back edge", () => swipe(screen.getByText("people row"), 12, 260)],
    ["a wide screen", () => { phone = false; swipe(screen.getByText("people row"), 340, 90); }],
  ])("leaves %s alone", (_name, gesture) => {
    render(<Lists />);
    gesture();
    fireEvent.touchEnd(screen.getByText("people row"), { touches: [] });
    expect(screen.getByTestId("page")).not.toHaveAttribute("data-lane-swiping");
    expect(change).not.toHaveBeenCalled();
  });

  it("does nothing while a conversation is open", () => {
    render(<Lists enabled={false} />);
    swipe(screen.getByText("people row"), 340, 90);
    fireEvent.touchEnd(screen.getByText("people row"), { touches: [] });
    expect(change).not.toHaveBeenCalled();
  });
});
