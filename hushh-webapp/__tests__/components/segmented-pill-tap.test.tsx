import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SegmentedPill } from "@hushh/morphy/ui/segmented-pill";

vi.mock("@/lib/capacitor/app-haptics", () => ({ appHaptic: vi.fn() }));

function Picker() {
  const [value, setValue] = useState("Chat");
  return (
    <SegmentedPill
      liquidGlide
      ripple={false}
      hapticFeedback={false}
      options={["Chat", "Feed", "Connect"].map(label => ({ label, value: label }))}
      value={value}
      onValueChange={setValue}
    />
  );
}

function setup(reduced = false) {
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  render(<Picker />);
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
  it("retargets taps with the CSS press curve and no animation allocation or stretch", () => {
    const { indicator, animate, pointer } = setup();
    pointer("pointerdown", 155, 0);
    pointer("pointermove", 157, 12);
    pointer("pointerup", 157, 24);
    expect(screen.getByRole("radiogroup").getBoundingClientRect).not.toHaveBeenCalled();
    expect(indicator.className).toContain("motion-safe:[transition:transform_var(--morphy-spring-press-duration");
    expect(indicator.className).toContain("var(--morphy-spring-press-ease");
    for (const [index, name] of ["Feed", "Connect"].entries()) {
      fireEvent.click(screen.getByRole("radio", { name }));
      expect(indicator.style.transform).toBe(
        `translate3d(calc(${(index + 1) * 100}% + var(--segment-drag-x, 0px)), 0, 0)`,
      );
    }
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
