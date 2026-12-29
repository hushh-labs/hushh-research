import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Capacitor, SystemBarsStyle } from "@capacitor/core";

import { resolveNativeSystemBarStyle, StatusBarManager } from "@/components/status-bar-manager";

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
});
