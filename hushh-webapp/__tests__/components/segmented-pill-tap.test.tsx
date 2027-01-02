import { isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SegmentedPill } from "@hushh/morphy/ui/segmented-pill";

vi.mock("@/lib/capacitor/app-haptics", () => ({ appHaptic: vi.fn() }));

function Picker({ measured = false }: { measured?: boolean }) {
  const [value, setValue] = useState("Chat");
  return (
    <SegmentedPill
      liquidGlide
      measureScrubSeats={measured}
      ripple={false}
      hapticFeedback={false}
      options={["Chat", "Feed", "Connect"].map(label => ({ label, value: label }))}
      value={value}
      onValueChange={setValue}
    />
  );
}

function setup(reduced = false, measured = false) {
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  render(<Picker measured={measured} />);
  const group = screen.getByRole("radiogroup");
  const indicator = group.querySelector<HTMLElement>("[data-segment-indicator]")!;
  const cancel = vi.fn();
  const animate = vi.fn((_frames: Keyframe[]) => ({ cancel, currentTime: 10 }));
  Object.defineProperty(indicator, "animate", { value: animate });
  vi.spyOn(group, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 308, 52));
  function pointer(type: string, x: number, ms: number) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x });
    Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true });
    Object.defineProperty(event, "timeStamp", { value: ms });
    fireEvent(group, event);
  }
  return { indicator, animate, cancel, pointer };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SegmentedPill liquid glide", () => {
  it("releases motion when the pointer leaves the dock and a glide is cancelled", () => {
    const { pointer, indicator } = setup();
    pointer("pointerdown", 155, 0);
    expect(isMotionActive()).toBe(true);
    fireEvent(window, new Event("blur"));
    expect(isMotionActive()).toBe(false);
    const emit = (type: string) => fireEvent(indicator,
      Object.assign(new Event(type), { propertyName: "transform" }));
    emit("transitionrun");
    expect(isMotionActive()).toBe(true);
    emit("transitioncancel");
    expect(isMotionActive()).toBe(false);
  });

  it("retargets taps with the CSS press curve and no animation allocation or stretch", () => {
    const { indicator, animate, pointer } = setup();
    pointer("pointerdown", 155, 0);
    pointer("pointermove", 157, 12);
    pointer("pointerup", 157, 24);
    expect(screen.getByRole("radiogroup").getBoundingClientRect).not.toHaveBeenCalled();
    expect(indicator.className).toContain("motion-safe:[transition:transform_var(--morphy-spring-press-duration");
    expect(indicator.className).toContain("var(--morphy-spring-press-ease");
    // Replacing even a transparent child invalidates ancestor :has() selectors.
    const observer = new MutationObserver(() => {});
    observer.observe(indicator, { childList: true, subtree: true });
    for (const [index, name] of ["Feed", "Connect"].entries()) {
      fireEvent.click(screen.getByRole("radio", { name }));
      expect(indicator.style.transform).toBe(
        `translate3d(calc(${(index + 1) * 100}% + var(--segment-drag-x, 0px)), 0, 0)`,
      );
    }
    const changes = observer.takeRecords();
    observer.disconnect();
    expect(changes).toHaveLength(0);
    expect(animate).not.toHaveBeenCalled();
  });

  it("seeds the drag spring with release velocity and cancels it on the next tap", () => {
    const { indicator, animate, cancel, pointer } = setup();
    pointer("pointerdown", 54, 10);
    pointer("pointermove", 134, 50);
    expect(indicator.style.transition).toBe("none");
    pointer("pointerup", 134, 60);
    expect(screen.getByRole("radio", { name: "Feed" })).toHaveAttribute("aria-checked", "true");
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]![0][0]!.transform).toContain("scale3d");
    pointer("pointerdown", 254, 65);
    pointer("pointerup", 254, 75);
    fireEvent.click(screen.getByRole("radio", { name: "Connect" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(indicator.style.transition).toBe("");
    expect(indicator.style.transform).toContain("200%");
    expect(indicator.style.transform).not.toContain("scale3d");
  });

  it("scrubs to the visible tab on the far side of a voice key", () => {
    const { indicator, pointer } = setup(true, true);
    indicator.style.width = "80px";
    const buttons = screen.getAllByRole("radio");
    const boxes = [4, 84, 224].map((x, i) =>
      vi.spyOn(buttons[i]!, "getBoundingClientRect").mockReturnValue(new DOMRect(x, 0, 80, 52)));
    pointer("pointerdown", 44, 0);
    pointer("pointermove", 124, 20);
    expect(indicator.style.transform).toContain("100%");
    pointer("pointermove", 187, 45);
    pointer("pointerup", 187, 52);
    expect(buttons[1]).toHaveAttribute("aria-checked", "true");
    for (const box of boxes) expect(box).toHaveBeenCalledTimes(1);
  });

  it("snaps a cancelled drag back under reduced motion", () => {
    const { indicator, animate, pointer } = setup(true);
    expect(indicator.className).toContain("motion-reduce:transition-none");
    pointer("pointerdown", 54, 10);
    pointer("pointermove", 134, 50);
    pointer("pointercancel", 134, 60);
    expect(animate).not.toHaveBeenCalled();
    expect(indicator.style.transition).toBe("");
    expect(indicator.style.transform).toContain("calc(0%");
  });
});

describe("SegmentedPill select on press", () => {
  const FIRST = "Chat";

  function setupPress(accepts: (value: string) => boolean = () => true) {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const changes: string[] = [];
    function Bar() {
      const [value, setValue] = useState(FIRST);
      return (
        <SegmentedPill
          liquidGlide
          ripple={false}
          hapticFeedback={false}
          selectOnPress={accepts}
          options={[FIRST, "Feed", "Connect"].map(label => ({ label, value: label }))}
          value={value}
          onValueChange={next => {
            changes.push(next);
            setValue(next);
          }}
        />
      );
    }
    render(<Bar />);
    const measure = vi.spyOn(screen.getByRole("radiogroup"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 308, 52));
    function send(type: string, name: string, { x = 155, y = 26, pointerType = "touch" } = {}) {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, detail: 1 });
      Object.assign(event, { pointerId: 1, pointerType, isPrimary: true });
      fireEvent(screen.getByRole("radio", { name }), event);
    }
    return { changes, send, measure };
  }

  it("selects on touch-down, once, and leaves the matching click with nothing to do", () => {
    const { changes, send } = setupPress();
    send("pointerdown", "Feed");
    expect(screen.getByRole("radio", { name: "Feed" })).toHaveAttribute("aria-checked", "true");
    send("pointerup", "Feed");
    send("click", "Feed");
    expect(changes).toEqual(["Feed"]);
    // A tap on the tab that is already open still reaches its owner once.
    send("pointerdown", "Feed");
    send("pointerup", "Feed");
    send("click", "Feed");
    expect(changes).toEqual(["Feed", "Feed"]);
  });

  it.each([0, -8, 8])("avoids layout on a press released with %i px vertical drift", (dy) => {
    const { changes, send, measure } = setupPress();
    send("pointerdown", "Feed");
    expect(changes).toEqual(["Feed"]);
    send("pointerup", "Feed", { y: 26 + dy });
    send("click", "Feed");
    expect(measure).not.toHaveBeenCalled();
    expect(changes).toEqual(["Feed"]);
  });

  it.each([
    [1, -8, false],
    [1, -9, true],
    [51, 60, false],
    [51, 61, true],
  ] as const)("checks the live bar for a lift from %i to %i", (start, end, revert) => {
    const { changes, send, measure } = setupPress();
    send("pointerdown", "Feed", { y: start });
    send("pointerup", "Feed", { y: end });
    expect(measure).toHaveBeenCalledOnce();
    expect(changes).toEqual(revert ? ["Feed", FIRST] : ["Feed"]);
  });

  it("keeps the press when a vertical excursion returns to the bar", () => {
    const { changes, send } = setupPress();
    send("pointerdown", "Feed");
    send("pointermove", "Feed", { x: 170, y: -40 });
    send("pointerup", "Feed");
    send("click", "Feed");
    expect(changes).toEqual(["Feed"]);
  });

  it("puts the first selection back when the touch is taken over or lifted off the bar", () => {
    const { changes, send } = setupPress();
    send("pointerdown", "Feed");
    send("pointercancel", "Feed");
    expect(changes).toEqual(["Feed", FIRST]);
    send("pointerdown", "Connect", { x: 254 });
    send("pointerup", "Connect", { x: 254, y: -60 });
    expect(changes).toEqual(["Feed", FIRST, "Connect", FIRST]);
  });

  it("lets a sideways scrub that began with a press choose its own release target", () => {
    const { changes, send } = setupPress();
    send("pointerdown", "Feed");
    send("pointermove", "Feed", { x: 254 });
    send("pointerup", "Feed", { x: 254 });
    expect(changes).toEqual(["Feed", "Connect"]);
  });

  it("waits for the click with a mouse, a keyboard or an option its owner declines", () => {
    const { changes, send } = setupPress(value => value !== "Connect");
    send("pointerdown", "Feed", { pointerType: "mouse" });
    send("pointerdown", "Connect", { x: 254 });
    expect(changes).toEqual([]);
    send("click", "Connect", { x: 254 });
    fireEvent.click(screen.getByRole("radio", { name: "Feed" }));
    expect(changes).toEqual(["Connect", "Feed"]);
  });
});

describe("SegmentedPill badges", () => {
  const show = (option: { badge?: number | "dot"; badgeLabel?: string; badgeMax?: number }) => {
    const { container } = render(<SegmentedPill value="Chat" onValueChange={vi.fn()}
      options={[{ value: "Chat", label: "Chat" }, { value: "Feed", label: "Feed", ...option }]} />);
    return container.querySelectorAll<HTMLElement>("[role=radio]")[1]!;
  };

  it("keeps today's badge for a caller that asks for nothing new", () => {
    const feed = show({ badge: 12 });
    expect(feed).not.toHaveAttribute("aria-label");
    expect(screen.getByText("9+").className).toBe("absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-background bg-red-500 px-1 text-[11px] font-bold leading-none text-white");
  });

  it("reads a dot without words as before", () => {
    show({ badge: "dot" });
    expect(screen.getByRole("radio", { name: "New activity Feed" })).not.toHaveAttribute("aria-label");
  });

  it("counts to the caller's limit and says what the count means", () => {
    show({ badge: 120, badgeMax: 99, badgeLabel: "120 unread" });
    expect(screen.getByRole("radio", { name: "Feed, 120 unread" })).toBeInTheDocument();
    // Out of flow at a fixed height, so a wide count cannot move a tab or the bar.
    expect(screen.getByText("99+")).toHaveClass("absolute", "h-4", "right-1/2");
  });

  it("says nothing about a count that is not there", () => {
    const feed = show({ badge: 0, badgeMax: 99, badgeLabel: "0 unread" });
    expect(feed).not.toHaveAttribute("aria-label");
    expect(feed).toHaveTextContent(/^Feed$/);
  });
});
