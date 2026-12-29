// @vitest-environment jsdom

import { Activity } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAnimatedStreamText } from "@/components/agent/workspace/use-animated-stream-text";

const TEXT = "| Reisebuchung | 12 |\n".repeat(200);

let now = 0;
let queue: FrameRequestCallback[] = [];
let paints = 0;
const renderFor = (cost: number) => {
  now += cost;
  paints += 1;
};

/** Rendering the text takes `cost` ms, as a long table does. */
function Reply({ text, active, cost }: { text: string; active: boolean; cost: number }) {
  const { displayedText } = useAnimatedStreamText(text, active);
  return <Block text={displayedText} cost={cost} />;
}
function Block({ text, cost }: { text: string; cost: number }) {
  renderFor(cost);
  return <p>{text}</p>;
}

/** Runs the display for `ms`. A frame that is still busy when the next is due is late. */
function run(ms: number, hz: number) {
  const end = now + ms;
  while (now < end) {
    now = (Math.floor((now * hz) / 1000 + 1e-6) + 1) * (1000 / hz);
    const due = queue;
    queue = [];
    act(() => due.forEach((callback) => callback(now)));
  }
}

function reveal(cost: number, hz: number) {
  now = 1000;
  queue = [];
  const view = render(<Reply text={TEXT} active cost={cost} />);
  paints = 0;
  const from = view.container.textContent!.length;
  run(600, hz);
  const shown = view.container.textContent!.length - from;
  view.rerender(<Reply text={TEXT} active={false} cost={cost} />);
  const settled = view.container.textContent;
  view.unmount();
  return { paints, shown, settled };
}

function TranscriptRow({ text, active }: { text: string; active: boolean }) {
  const { displayedText, tailSettling } = useAnimatedStreamText(text, active);
  return <p data-settling={tailSettling}>{displayedText}</p>;
}

function row(mode: "visible" | "hidden", text: string, active: boolean) {
  return <Activity mode={mode}><TranscriptRow text={text} active={active} /></Activity>;
}

describe("useAnimatedStreamText", () => {
  beforeEach(() => {
    queue = [];
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => queue.push(callback));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { delete queue[id - 1]; });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("skips motion queries and frames for settled history, including Activity reconnect", () => {
    const media = vi.spyOn(window, "matchMedia").mockClear();
    const view = render(row("visible", TEXT, false));
    view.rerender(row("hidden", TEXT, false));
    view.rerender(row("visible", TEXT, false));
    expect(view.container.textContent).toBe(TEXT);
    expect(media).not.toHaveBeenCalled();
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    view.rerender(row("visible", "Edited reply", false));
    expect(view.container.textContent).toBe("Edited reply");
  });

  it.each([true, false])("catches up interrupted text on return (still streaming: %s), then animates new chunks", active => {
    const view = render(row("visible", TEXT, true));
    run(60, 60);
    expect(view.container.textContent!.length).toBeLessThan(TEXT.length);
    view.rerender(row("hidden", TEXT, true));
    expect(window.cancelAnimationFrame).toHaveBeenCalled();
    const updated = TEXT + "Added while away.";
    view.rerender(row("hidden", updated, active));
    view.rerender(row("visible", updated, active));
    expect(view.container.textContent).toBe(updated);
    expect(view.container.firstElementChild).toHaveAttribute("data-settling", "false");
    view.rerender(row("visible", updated + TEXT, true));
    expect(view.container.textContent).toBe(updated);
    run(60, 60);
    expect(view.container.textContent!.length).toBeGreaterThan(updated.length);
    expect(view.container.textContent!.length).toBeLessThan(updated.length + TEXT.length);
  });

  it("finishes a buffered stream even when its target does not change while hidden", () => {
    const view = render(row("visible", TEXT, true));
    expect(view.container.textContent).not.toBe(TEXT);
    view.rerender(row("hidden", TEXT, true));
    view.rerender(row("visible", TEXT, true));
    expect(view.container.textContent).toBe(TEXT);
    expect(queue.filter(Boolean)).toHaveLength(0);
  });

  it("retires a pending tail when Activity interrupts its timer", () => {
    const view = render(row("visible", TEXT, true));
    view.rerender(row("visible", TEXT, false));
    expect(view.container.firstElementChild).toHaveAttribute("data-settling", "true");
    view.rerender(row("hidden", TEXT, false));
    view.rerender(row("visible", TEXT, false));
    expect(view.container.firstElementChild).toHaveAttribute("data-settling", "false");
    expect(view.container.textContent).toBe(TEXT);
  });

  it("honors reduced motion on a new stream and replacement text without a settling tail", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    const view = render(row("visible", "", false));
    view.rerender(row("visible", TEXT, true));
    expect(view.container.textContent).toBe(TEXT);
    view.rerender(row("visible", "Replacement", true));
    expect(view.container.textContent).toBe("Replacement");
    view.rerender(row("visible", TEXT, false));
    expect(view.container.firstElementChild).toHaveAttribute("data-settling", "false");
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("paints ordinary text on every 60 Hz frame", () => {
    expect(reveal(0.5, 60).paints).toBeGreaterThanOrEqual(34);
  });

  it.each([60, 120])("leaves half of the main thread free for a long block at %i Hz", (hz) => {
    const { paints: count, settled } = reveal(20, hz);
    // Half, plus the first paint, which has no earlier one to learn from.
    expect(count * 20).toBeLessThanOrEqual(600 * 0.6);
    expect(count).toBeGreaterThanOrEqual(10);
    expect(settled).toBe(TEXT);
  });

  it("reveals a long block as fast as ordinary text", () => {
    const light = reveal(0.5, 60).shown;
    const heavy = reveal(15, 60).shown;
    expect(heavy / light).toBeGreaterThan(0.85);
    expect(heavy / light).toBeLessThan(1.15);
  });

  it("never waits longer than 48 ms, however slow a block is", () => {
    const { paints: count } = reveal(60, 60);
    expect(count).toBeGreaterThanOrEqual(8);
  });
});
