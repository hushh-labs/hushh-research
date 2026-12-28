import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, isNativePlatform: () => false },
  };
});

import { KeyboardInsetManager } from "@/components/keyboard-inset-manager";

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
const originalTouchPoints = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");

function setupMobileWebEnv(width = 393, height = 844) {
  const viewport = new EventTarget() as EventTarget & { height: number; offsetTop: number };
  viewport.height = height;
  viewport.offsetTop = 0;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({ matches: query.includes("coarse") || query.includes("820px") }),
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
  return viewport;
}

afterEach(() => {
  vi.useRealTimers();
  for (const [target, name, descriptor] of [
    [window, "matchMedia", originalMatchMedia],
    [window, "visualViewport", originalVisualViewport],
    [window, "innerHeight", originalInnerHeight],
    [window, "innerWidth", originalInnerWidth],
    [navigator, "maxTouchPoints", originalTouchPoints],
  ] as const) {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  }
  document.documentElement.classList.remove("kb-open", "kb-resizes", "native-keyboard-inset");
  document.documentElement.style.removeProperty("--kb-height");
  document.documentElement.style.removeProperty("--kb-visible-height");
  document.documentElement.style.removeProperty("--kb-visible-top");
});

describe("KeyboardInsetManager on mobile web", () => {
  it("publishes visual height and inset on iPhone web and clears them on close", () => {
    const viewport = setupMobileWebEnv(393, 844);

    const view = render(<KeyboardInsetManager />);
    act(() => {
      viewport.height = 500;
      viewport.offsetTop = 32;
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement).toHaveClass("kb-open");
    expect(document.documentElement).not.toHaveClass("native-keyboard-inset");
    expect(document.documentElement).not.toHaveClass("kb-resizes");
    expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("312px");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-height")).toBe("500px");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-top")).toBe("32px");

    act(() => {
      viewport.height = 844;
      viewport.offsetTop = 0;
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement).not.toHaveClass("kb-open");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-height")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-top")).toBe("");
    view.unmount();
  });

  it("keeps kb-open active when mobile Safari or Chrome pans visualViewport.offsetTop to the focused composer", () => {
    const viewport = setupMobileWebEnv(412, 840);
    const view = render(<KeyboardInsetManager />);

    // Browser shrinks visual viewport by 356px for keyboard + bottom URL bar
    // and auto-pans offsetTop by 280px so bottom overlap drops to 76px (< 120px).
    act(() => {
      viewport.height = 484;
      viewport.offsetTop = 280;
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement).toHaveClass("kb-open");
    expect(document.documentElement).not.toHaveClass("kb-resizes");
    expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("76px");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-height")).toBe("484px");
    expect(document.documentElement.style.getPropertyValue("--kb-visible-top")).toBe("280px");

    // Full pan (offsetTop = 356 -> bottom overlap = 0px) must STILL stay kb-open
    // so bottom tabs stay hidden and no dead gap appears under the composer.
    act(() => {
      viewport.offsetTop = 356;
      viewport.dispatchEvent(new Event("scroll"));
    });
    expect(document.documentElement).toHaveClass("kb-open");
    expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("0px");
    view.unmount();
  });

  it("detects layout-resizing keyboards on Android Chrome and Samsung Internet (kb-resizes)", () => {
    const viewport = setupMobileWebEnv(412, 840);
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    const view = render(<KeyboardInsetManager />);

    try {
      act(() => {
        input.focus();
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 490 });
        viewport.height = 490;
        viewport.offsetTop = 0;
        window.dispatchEvent(new Event("resize"));
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(document.documentElement).toHaveClass("kb-open");
      expect(document.documentElement).toHaveClass("kb-resizes");
      expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("0px");
      expect(document.documentElement.style.getPropertyValue("--kb-visible-height")).toBe("490px");

      // Partial layout shrink + bottom browser bar overlap (56px) preserves exact bottom inset.
      act(() => {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 546 });
        viewport.height = 490;
        viewport.offsetTop = 0;
        window.dispatchEvent(new Event("resize"));
      });
      expect(document.documentElement).toHaveClass("kb-open");
      expect(document.documentElement).toHaveClass("kb-resizes");
      expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("56px");

      // Closing the keyboard restores resting state cleanly.
      act(() => {
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 840 });
        viewport.height = 840;
        viewport.offsetTop = 0;
        window.dispatchEvent(new Event("resize"));
      });
      expect(document.documentElement).not.toHaveClass("kb-open");
      expect(document.documentElement).not.toHaveClass("kb-resizes");
      expect(document.documentElement.style.getPropertyValue("--kb-height")).toBe("0px");
    } finally {
      view.unmount();
      input.remove();
    }
  });

  it("ignores browser URL-bar height changes and unfocused split-screen resizes", () => {
    const viewport = setupMobileWebEnv(412, 840);
    const view = render(<KeyboardInsetManager />);

    // Chrome URL bar showing/hiding (~72px) must never trip keyboard avoidance.
    act(() => {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
      viewport.height = 768;
      window.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement).not.toHaveClass("kb-open");

    // Unfocused layout shrink (e.g. Android split-screen) must not trigger kb-open.
    act(() => {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 450 });
      viewport.height = 450;
      window.dispatchEvent(new Event("resize"));
    });
    expect(document.documentElement).not.toHaveClass("kb-open");
    view.unmount();
  });

  it("collapses mobile-web bottom navigation and locks the composer flush without native double-transition", () => {
    const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
    expect(css).toContain(
      "html.kb-open:not(.native-keyboard-inset) :is([data-agent-dock-chat], [data-messages-dock]) [data-bottom-shell-navigation-slot]",
    );
    expect(css).toContain(
      'html.kb-open:not(.native-keyboard-inset) :is([data-agent-dock-chat], [data-messages-dock]):not([data-native-agent-dock]) :is([data-bottom-shell-agent-slot], [data-testid="bottom-app-shell-mask-frame"])',
    );
    expect(css).toContain("translate: 0 calc(var(--kb-height, 0px) * -1);");
    expect(css).toContain(
      'html.native-keyboard-inset:not(.kb-resizes) :is([data-agent-dock-chat], [data-messages-dock]):not([data-native-agent-dock]) :is([data-bottom-shell-agent-slot], [data-testid="bottom-app-shell-mask-frame"])',
    );
  });

  it("sizes the open mobile-web history drawer against visualViewport metrics while preserving native Capacitor rules", () => {
    const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");

    // General mobile-web rule uses --kb-visible-top / --kb-visible-height with bottom: auto
    // so Android Chrome's bottom toolbar is never double-subtracted against 100dvh.
    expect(css).toContain(
      'html.kb-open:not(.native-keyboard-inset) [data-agent-history-drawer][data-state="open"]',
    );
    expect(css).toContain("var(--kb-visible-top, 0px)");
    expect(css).toContain("var(--kb-visible-height, 100dvh)");
    expect(css).toContain("bottom: auto !important;");

    // Mobile media-query rule explicitly anchors mobile web to the visible viewport band
    // and scopes the legacy --kb-height / 100dvh subtraction to native Capacitor shells.
    expect(css).toContain(
      'html.kb-open:not(.native-keyboard-inset):not(.native-reserved-chrome) [data-agent-history-drawer][data-state="open"]',
    );
    expect(css).toContain(
      'html.native-keyboard-inset [data-agent-history-drawer][data-state="open"]',
    );
    expect(css).toContain(
      'html.native-keyboard-inset.kb-open:not(.kb-resizes).native-reserved-chrome.native-full-window-overlays:not([data-session-check-active]) [data-agent-history-drawer][data-state="open"]',
    );
    expect(css).not.toContain(
      'html.kb-open:not(.kb-resizes) [data-agent-history-drawer][data-state="open"]',
    );
  });
});
