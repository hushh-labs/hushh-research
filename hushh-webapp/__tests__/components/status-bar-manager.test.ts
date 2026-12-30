import { createElement, Fragment } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Capacitor, SystemBars, SystemBarsStyle, SystemBarType } from "@capacitor/core";

import { resolveNativeSystemBarStyle, StatusBarManager } from "@/components/status-bar-manager";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";

import ScreenFrame from "@/components/one-ui/lib/ScreenFrame";

const preference = vi.hoisted(() => ({ theme: "light", resolvedTheme: "light" }));
vi.mock("next-themes", () => ({ useTheme: () => preference }));
vi.mock("@capacitor/core", async (load) => ({
  ...await load<typeof import("@capacitor/core")>(),
  SystemBars: { setStyle: vi.fn().mockResolvedValue(undefined), show: vi.fn().mockResolvedValue(undefined) },
}));

describe("StatusBarManager contrast policy", () => {
  it("uses the ambient top surface before the global theme fallback", () => {
    expect(resolveNativeSystemBarStyle("dark", "light")).toBe(
      SystemBarsStyle.Dark,
    );
    expect(resolveNativeSystemBarStyle("light", "dark")).toBe(
      SystemBarsStyle.Light,
    );
  });

  it("keeps the theme fallback when no ambient surface has been sampled", () => {
    expect(resolveNativeSystemBarStyle(null, "dark")).toBe(
      SystemBarsStyle.Dark,
    );
    expect(resolveNativeSystemBarStyle(null, "light")).toBe(
      SystemBarsStyle.Light,
    );
  });
});

describe("StatusBarManager safe area", () => {
  const property = "--app-safe-area-top-probe";
  const style = document.documentElement.style;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    style.removeProperty(property);
  });

  it("avoids synchronous probe reads during mount, resize and rotation", () => {
    vi.useFakeTimers();
    const reads = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get");
    const writes = vi.spyOn(style, "setProperty");
    const end = beginMotion();
    try {
      render(createElement(StatusBarManager));
      for (let i = 0; i < 10; i++) window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("orientationchange"));
      vi.advanceTimersByTime(600);
      // Count JS layout requests, not browser layout events (jsdom has none).
      expect({
        offsetHeightReads: reads.mock.calls.length,
        probeWrites: writes.mock.calls.filter(([name]) => name === property).length,
      }).toEqual({ offsetHeightReads: 0, probeWrites: 0 });
    } finally {
      end();
    }
    vi.advanceTimersByTime(600);
    expect(reads).not.toHaveBeenCalled();
  });

  it.each(["dark", "light"])("uses the fixed paper on first paint and restores %s on departure", async (theme) => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    preference.theme = preference.resolvedTheme = theme;
    const setStyle = vi.mocked(SystemBars.setStyle);
    setStyle.mockClear();
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    root.classList.toggle("dark", theme === "dark");
    const screen = { Desktop: () => null, Phone: () => null };
    const tree = (name?: string) => createElement(Fragment, null, createElement(StatusBarManager),
      name && createElement(ScreenFrame, { name, screen, device: "desktop" }));
    const styles = () => setStyle.mock.calls.filter(([args]) => args.bar === SystemBarType.StatusBar).map(([args]) => args.style);
    const reads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    const end = beginMotion();
    try {
      const view = render(tree("Intro"));
      await act(async () => {});
      expect(styles()).toEqual([SystemBarsStyle.Light]);
      for (const name of ["Carousel1", "Carousel2", "Carousel3", "Carousel4", "Flow1Login", "Carousel4", "Flow1Login"]) {
        view.rerender(tree(name));
      }
      await act(async () => {});
      expect(styles()).toEqual([SystemBarsStyle.Light]);
      view.rerender(tree());
      await act(async () => {});
      expect(styles().at(-1)).toBe(theme === "dark" ? SystemBarsStyle.Dark : SystemBarsStyle.Light);
      view.rerender(tree("Intro"));
      await act(async () => {});
      expect(styles().at(-1)).toBe(SystemBarsStyle.Light);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      cleanup();
      root.classList.toggle("dark", wasDark);
      end();
    }
  });

  function captureProbe() {
    let deliver: (height: number) => void;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe = observe;
      disconnect = disconnect;
      constructor(callback: (entries: Partial<ResizeObserverEntry>[]) => void) {
        deliver = (height) => callback([{ contentRect: new DOMRect(0, 0, 1, height) }]);
      }
    });
    return { observe, disconnect, size: (height: number) => deliver(height) };
  }

  it("drops a moving inset and observes one fresh size after both motions", () => {
    vi.useFakeTimers();
    const probe = captureProbe();
    const writes = vi.spyOn(style, "setProperty");
    const { unmount } = render(createElement(StatusBarManager));
    probe.size(47);
    probe.size(0);
    probe.size(47);
    expect(style.getPropertyValue(property)).toBe("47px");
    expect(writes).toHaveBeenCalledTimes(1);
    const first = beginMotion();
    const second = beginMotion();
    try {
      probe.size(41);
      first();
      vi.advanceTimersByTime(500);
      expect(style.getPropertyValue(property)).toBe("47px");
      expect(probe.observe).toHaveBeenCalledTimes(1);
    } finally {
      first();
      second();
    }
    expect(probe.observe).toHaveBeenCalledTimes(2);
    probe.size(25);
    expect(style.getPropertyValue(property)).toBe("25px");

    const end = beginMotion();
    try {
      probe.size(12);
      unmount();
    } finally {
      end();
    }
    expect(probe.observe).toHaveBeenCalledTimes(2);
    expect(probe.observe.mock.calls[0]![0].isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a native Android zero inset already present at mount", () => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    const probe = captureProbe();
    style.setProperty(property, "0px");
    const { unmount } = render(createElement(StatusBarManager));
    expect(probe.observe).not.toHaveBeenCalled();
    unmount();
    expect(style.getPropertyValue(property)).toBe("0px");
  });

  it("yields to an Android inset arriving after mount", () => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    const probe = captureProbe();
    render(createElement(StatusBarManager));
    style.setProperty(property, "31px");
    probe.size(18);
    expect(style.getPropertyValue(property)).toBe("31px");
    expect(probe.disconnect).toHaveBeenCalledOnce();
  });

  it("re-applies dark-mode light status bar icons on Android when voice connects or focus returns", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    preference.theme = preference.resolvedTheme = "dark";
    const setStyle = vi.mocked(SystemBars.setStyle);
    setStyle.mockClear();
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    root.classList.add("dark");
    act(() => {
      useAgentVoiceState.getState().reset();
    });

    const statusCalls = () =>
      setStyle.mock.calls
        .filter(([args]) => args.bar === SystemBarType.StatusBar)
        .map(([args]) => args.style);

    try {
      render(createElement(StatusBarManager));
      await act(async () => {});
      expect(statusCalls()).toEqual([SystemBarsStyle.Dark]);

      // Entering voice connecting forces SystemBars.setStyle(Dark) so Android never falls back to dark icons.
      act(() => {
        useAgentVoiceState.getState().setActive(true);
        useAgentVoiceState.getState().setStatus("connecting");
      });
      await act(async () => {});
      expect(statusCalls().length).toBeGreaterThanOrEqual(2);
      expect(statusCalls().at(-1)).toBe(SystemBarsStyle.Dark);

      const countBeforeFocus = statusCalls().length;
      window.dispatchEvent(new Event("focus"));
      await act(async () => {});
      expect(statusCalls().length).toBe(countBeforeFocus + 1);
      expect(statusCalls().at(-1)).toBe(SystemBarsStyle.Dark);
    } finally {
      act(() => {
        useAgentVoiceState.getState().reset();
      });
      root.classList.toggle("dark", wasDark);
    }
  });
});
