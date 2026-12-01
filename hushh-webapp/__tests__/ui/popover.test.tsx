import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Popover backdrop", () => {
  it("uses the shared blurred scrim for a modal popover by default", () => {
    render(<Popover open modal><PopoverTrigger>Open</PopoverTrigger><PopoverContent>Options</PopoverContent></Popover>);

    expect(screen.getByText("Options")).toBeTruthy();
    expect(document.querySelector('[data-slot="popover-scrim"]')).toHaveClass(
      "[backdrop-filter:var(--app-scrim-filter)]",
      "[-webkit-backdrop-filter:var(--app-scrim-filter)]",
    );
  });

  it("keeps lightweight non-modal menus free of a page scrim", () => {
    render(<Popover open><PopoverTrigger>Open</PopoverTrigger><PopoverContent>Options</PopoverContent></Popover>);

    expect(screen.getByText("Options")).toBeTruthy();
    expect(document.querySelector('[data-slot="popover-scrim"]')).toBeNull();
  });

  it.each([false, true])("finishes dismissal before retiring a modal=%s popover and restores focus", async (modal) => {
    const getStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
      const style = getStyle(node);
      if (node.getAttribute("data-slot") === "popover-content") {
        // Presence reads a live CSS declaration in a browser. Model its
        // authored open/closed animation names without requiring layout.
        Object.defineProperty(style, "animationName", { get: () =>
          node.getAttribute("data-state") === "closed" ? "exit" : "enter" });
      }
      return style;
    });
    render(<Popover modal={modal}><PopoverTrigger>Open</PopoverTrigger><PopoverContent>Options</PopoverContent></Popover>);
    const trigger = screen.getByText("Open");
    trigger.focus();
    fireEvent.click(trigger);
    const content = await screen.findByText("Options");

    fireEvent.keyDown(content, { key: "Escape" });

    expect(content).toBeInTheDocument();
    expect(content).toHaveAttribute("data-state", "closed");
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: "exit" });
    fireEvent(content, end);
    await waitFor(() => expect(screen.queryByText("Options")).toBeNull());
    expect(document.querySelector('[data-slot="popover-scrim"]')).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});
