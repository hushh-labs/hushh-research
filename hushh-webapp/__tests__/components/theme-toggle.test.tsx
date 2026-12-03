import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    themeState.theme = "light";
    themeState.resolvedTheme = "dark";
    themeState.setTheme.mockReset();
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
});
