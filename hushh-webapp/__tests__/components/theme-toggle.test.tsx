import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const themeState = {
  theme: "light" as string | undefined,
  resolvedTheme: "dark" as string | undefined,
  setTheme: vi.fn(),
};

vi.mock("next-themes", () => ({
  useTheme: () => themeState,
}));

import { ThemeToggleLean } from "@/components/theme-toggle";
import { nextThemePreference } from "@/lib/theme/theme-preference";

describe("ThemeToggleLean", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.themeTransitioning;
    themeState.theme = "light";
    themeState.resolvedTheme = "dark";
    themeState.setTheme.mockReset();
  });

  afterEach(async () => {
    // The previous transition can still reapply its palette on the next frame.
    await waitFor(() => {
      expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
    });
  });

  it("uses the persisted preference while the provider is unavailable", async () => {
    window.localStorage.setItem("theme", "dark");
    themeState.theme = undefined;
    render(<ThemeToggleLean />);

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Dark" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });
    expect(screen.getByRole("radio", { name: "Light" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("updates the selected segment optimistically before the provider rerenders", async () => {
    window.localStorage.setItem("theme", "dark");
    themeState.theme = "dark";
    render(<ThemeToggleLean />);

    await screen.findByRole("radio", { name: "Dark", checked: true });
    fireEvent.click(screen.getByRole("radio", { name: "System" }));

    expect(themeState.setTheme).toHaveBeenCalledWith("system");
    expect(screen.getByRole("radio", { name: "System" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("cycles System, Light, and Dark without losing the System preference", () => {
    expect(nextThemePreference("system")).toBe("light");
    expect(nextThemePreference("light")).toBe("dark");
    expect(nextThemePreference("dark")).toBe("system");
    expect(nextThemePreference(undefined)).toBe("light");
  });

  it("orders theme options Light, System (centered), Dark and respects keyboard navigation", async () => {
    render(<ThemeToggleLean size="compact" />);
    const radios = await screen.findAllByRole("radio");
    expect(radios.map((node) => node.getAttribute("aria-label") ?? node.textContent?.trim())).toEqual([
      "Light",
      "System",
      "Dark",
    ]);
    const light = screen.getByRole("radio", { name: "Light", checked: true });
    expect(radios.filter(node => node.tabIndex === 0)).toHaveLength(1);
    fireEvent.click(light);
    expect(themeState.setTheme).not.toHaveBeenCalled();
    fireEvent.keyDown(light, { key: "End" });
    const dark = screen.getByRole("radio", { name: "Dark", checked: true });
    expect(dark).toHaveFocus();
    expect(themeState.setTheme).toHaveBeenCalledExactlyOnceWith("dark");
    fireEvent.keyDown(dark, { key: "ArrowLeft", metaKey: true });
    expect(themeState.setTheme).toHaveBeenCalledTimes(1);
  });

  it("keeps the session selection when an older stored preference cannot be updated", async () => {
    window.localStorage.setItem("theme", "dark");
    themeState.theme = "dark";
    const { rerender, unmount } = render(<ThemeToggleLean />);
    await screen.findByRole("radio", { name: "Dark", checked: true });
    fireEvent.click(screen.getByRole("radio", { name: "System" }));
    // Simulate the provider accepting the session choice while its storage
    // write failed, leaving the old readable value in place.
    themeState.theme = "system";
    rerender(<ThemeToggleLean />);
    expect(screen.getByRole("radio", { name: "System", checked: true })).toBeInTheDocument();
    unmount();
    render(<ThemeToggleLean />);
    expect(screen.getByRole("radio", { name: "System", checked: true })).toBeInTheDocument();
  });

  it("commits Dark-to-Light atomically at 0ms without View Transition snapshots, deduplicates pointerdown/click echoes, and cleans up markers after 2 frames", async () => {
    document.documentElement.classList.add("dark");
    document.documentElement.classList.remove("light");
    themeState.theme = "dark";
    themeState.resolvedTheme = "dark";

    const docWithVt = document as Document & {
      startViewTransition?: () => unknown;
    };
    const startVtSpy = vi.fn();
    docWithVt.startViewTransition = startVtSpy;

    try {
      render(<ThemeToggleLean />);
      await screen.findByRole("radio", { name: "Dark", checked: true });
      const lightRadio = screen.getByRole("radio", { name: "Light" });

      fireEvent.pointerDown(lightRadio, { button: 0 });
      // Immediate synchronous 0ms commit:
      expect(document.documentElement.classList.contains("light")).toBe(true);
      expect(document.documentElement.classList.contains("dark")).toBe(false);
      expect(document.documentElement.dataset.themeTransitioning).toBe("true");
      expect(document.documentElement.dataset.themeVt).toBeUndefined();

      // Trailing click echo does not start a View Transition or break active freeze:
      fireEvent.click(lightRadio);
      expect(startVtSpy).not.toHaveBeenCalled();
      expect(themeState.setTheme).toHaveBeenCalledWith("light");

      await waitFor(() => {
        expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
      });
    } finally {
      delete docWithVt.startViewTransition;
    }
  });

  it("skips theme freeze when effective color scheme is unchanged (Dark -> System on dark OS)", async () => {
    document.documentElement.classList.add("dark");
    document.documentElement.classList.remove("light");
    themeState.theme = "dark";

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-color-scheme: dark"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(<ThemeToggleLean />);
      await screen.findByRole("radio", { name: "Dark", checked: true });
      fireEvent.click(screen.getByRole("radio", { name: "System" }));

      expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
      expect(themeState.setTheme).toHaveBeenCalledWith("system");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("allows immediate reverse interruption (Dark -> Light -> Dark) at 0ms without dropping clicks or premature marker teardown", async () => {
    document.documentElement.classList.add("dark");
    document.documentElement.classList.remove("light");
    themeState.theme = "dark";
    themeState.resolvedTheme = "dark";

    render(<ThemeToggleLean />);
    await screen.findByRole("radio", { name: "Dark", checked: true });
    const lightRadio = screen.getByRole("radio", { name: "Light" });
    const darkRadio = screen.getByRole("radio", { name: "Dark" });

    fireEvent.click(lightRadio);
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.dataset.themeTransitioning).toBe("true");

    // Immediately reverse back to Dark while freeze is active:
    fireEvent.click(darkRadio);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.dataset.themeTransitioning).toBe("true");

    await waitFor(() => {
      expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
    });
  });
});
