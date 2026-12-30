import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AMBIENT_CHROME_FULL_BLEED_ATTR,
  AMBIENT_CHROME_IGNORE_ATTR,
  AMBIENT_CHROME_MASK_ATTR,
  AMBIENT_CHROME_TOP_SURFACE_ATTR,
  AmbientColorSpring,
  createAmbientChromeEngine,
  flushAmbientChromeSampleSync,
  requestAmbientChromeSample,
  parseCssColor,
  parseCssRgb,
  parseGradientSurface,
} from "@hushh/morphy/ui/ambient-chrome";

describe("ambient chrome", () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.removeAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("parses opaque solid surfaces and averages gradient stops", () => {
    expect(parseCssRgb("rgb(12 34 56 / 1)")).toEqual([12, 34, 56]);
    expect(parseCssRgb("rgba(12, 34, 56, 0.4)")).toBeNull();
    expect(parseCssColor("oklch(0.971 0.003 286.4)")).not.toBeNull();
    expect(parseCssColor("lab(96.61 0.299901 -1.091)")).not.toBeNull();
    expect(
      parseGradientSurface(
        "linear-gradient(90deg, rgb(0, 0, 0), rgba(255, 255, 255, 1))",
      ),
    ).toEqual([128, 128, 128]);
  });

  it("primes from painted content while excluding chrome and selecting contrast", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: 2000 }) as DOMRect;
    document.body.append(mask);

    const chrome = document.createElement("div");
    chrome.setAttribute(AMBIENT_CHROME_IGNORE_ATTR, "");
    chrome.style.backgroundColor = "rgb(245, 245, 247)";
    document.body.append(chrome);

    const overlay = document.createElement("div");
    overlay.setAttribute("data-slot", "dialog-overlay");
    overlay.style.backgroundColor = "rgb(245, 245, 247)";
    document.body.append(overlay);

    const darkSurface = document.createElement("main");
    darkSurface.style.backgroundColor = "rgb(18, 24, 36)";
    darkSurface.getBoundingClientRect = () =>
      ({ top: 0, bottom: 800, height: 800, width: 2000 }) as DOMRect;
    document.body.append(darkSurface);

    const scrollRoot = document.createElement("div");
    scrollRoot.setAttribute("data-app-scroll-root", "true");
    document.body.append(scrollRoot);

    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [chrome, overlay, darkSurface]),
    });
    vi.useFakeTimers();
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const stop = createAmbientChromeEngine();

    expect(
      mask.style.getPropertyValue("--ambient-chrome-top-bg"),
    ).toBe("rgb(18, 24, 36)");
    expect(
      mask.style.getPropertyValue("--ambient-chrome-top-fg"),
    ).toBe("#f5f5f7");
    expect(
      document.documentElement.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR),
    ).toBe("dark");
    requestAnimationFrame.mockClear();
    scrollRoot.dispatchEvent(new Event("scroll"));
    // A scroll never samples in its own frame: the sampler does forced
    // layout reads. It arms an idle timer and samples once after it.
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    stop();
    expect(
      document.documentElement.hasAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR),
    ).toBe(false);
  });

  it("retires sampled contrast when top chrome disappears and restores it on return", () => {
    vi.useFakeTimers();
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
    const surface = document.createElement("main");
    surface.style.backgroundColor = "rgb(245, 245, 247)";
    surface.getBoundingClientRect = () =>
      ({ width: window.innerWidth, height: 200 }) as DOMRect;
    document.body.append(mask, surface);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [surface]),
    });
    let frame: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const sample = () => {
      requestAmbientChromeSample();
      vi.advanceTimersByTime(300);
      frame!(performance.now());
    };
    const stop = createAmbientChromeEngine();
    try {
      expect(document.documentElement.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("light");
      mask.remove();
      sample();
      expect(document.documentElement.hasAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe(false);
      document.body.append(mask);
      mask.style.display = "none";
      sample();
      expect(document.documentElement.hasAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe(false);
      mask.style.display = "";
      surface.style.backgroundColor = "rgb(18, 24, 36)";
      sample();
      expect(document.documentElement.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("dark");
    } finally {
      stop();
    }
  });

  it("uses the Foundation canvas before the document fallback", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "bottom");
    mask.getBoundingClientRect = () =>
      ({ top: 700, bottom: 800, height: 100, width: 2000 }) as DOMRect;
    document.body.append(mask);

    const foundation = document.createElement("div");
    foundation.setAttribute("data-foundation-canvas", "true");
    foundation.style.backgroundColor = "lab(34 4 -20)";
    document.body.append(foundation);

    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [document.body]),
    });
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const stop = createAmbientChromeEngine();
    expect(
      mask.style.getPropertyValue("--ambient-chrome-bottom-bg"),
    ).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
    stop();
  });

  it("uses the live painted surface and matching contrast for the bottom dock", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "bottom");
    mask.getBoundingClientRect = () =>
      ({ top: 700, bottom: 800, height: 100, width: 2000 }) as DOMRect;
    document.body.append(mask);

    const fullBleedSurface = document.createElement("main");
    fullBleedSurface.setAttribute(AMBIENT_CHROME_FULL_BLEED_ATTR, "");
    fullBleedSurface.style.backgroundColor = "rgb(80, 90, 100)";
    fullBleedSurface.getBoundingClientRect = () =>
      ({ top: 0, bottom: 800, height: 800, width: 2000 }) as DOMRect;
    document.body.append(fullBleedSurface);

    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [fullBleedSurface]),
    });
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const stop = createAmbientChromeEngine();
    expect(
      mask.style.getPropertyValue("--ambient-chrome-bottom-bg"),
    ).toBe("rgb(80, 90, 100)");
    expect(
      mask.style.getPropertyValue("--ambient-chrome-bottom-fg"),
    ).toBe("#f5f5f7");
    stop();
  });

  it("never writes custom properties on <html> and never observes the body subtree", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: 2000 }) as DOMRect;
    document.body.append(mask);
    const surface = document.createElement("main");
    surface.setAttribute(AMBIENT_CHROME_FULL_BLEED_ATTR, "");
    surface.style.backgroundColor = "rgb(18, 24, 36)";
    surface.getBoundingClientRect = () =>
      ({ top: 0, bottom: 800, height: 800, width: 2000 }) as DOMRect;
    document.body.append(surface);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [surface]),
    });
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const rootSetProperty = vi.spyOn(
      document.documentElement.style,
      "setProperty",
    );
    const observed: Array<{ target: Node; options?: MutationObserverInit }> = [];
    const observe = MutationObserver.prototype.observe;
    vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(
      function (this: MutationObserver, target: Node, options?: MutationObserverInit) {
        observed.push({ target, options });
        return observe.call(this, target, options);
      },
    );

    const stop = createAmbientChromeEngine();

    // The sampled colour lands on the mask; a custom-property write on <html>
    // invalidates style for the whole document.
    expect(rootSetProperty).not.toHaveBeenCalled();
    expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe(
      "rgb(18, 24, 36)",
    );
    // Only the theme class on <html> is observed; a body-wide subtree
    // observer woke the sampler on every DOM mutation in the app.
    expect(observed).toHaveLength(1);
    const [registration] = observed;
    if (!registration) throw new Error("Missing root theme observer");
    expect(registration.target).toBe(document.documentElement);
    expect(registration.options?.subtree).not.toBe(true);
    expect(registration.options?.attributeFilter).toEqual(["class"]);
    stop();
  });

  it("re-samples when the controller reports a route settle", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: 2000 }) as DOMRect;
    document.body.append(mask);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [document.body]),
    });
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    vi.useFakeTimers();
    const stop = createAmbientChromeEngine();
    requestAnimationFrame.mockClear();
    requestAmbientChromeSample();
    // A route settle samples after the enter beat, not on the frame the
    // incoming page takes its first layout and paint.
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    stop();
    requestAnimationFrame.mockClear();
    // Once stopped, a settle request is a no-op rather than a leak.
    requestAmbientChromeSample();
    vi.advanceTimersByTime(300);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("settles a bounded, non-overshooting OKLCH spring", () => {
    const spring = new AmbientColorSpring();
    spring.setTarget([30, 30, 30], true);
    spring.setTarget([230, 230, 230]);

    // White <-> dark changes are intentionally animated. Only first paint or
    // reduced motion may snap, matching the shared Search Console contract.
    const firstTransitionFrame = spring.step(16);
    expect(firstTransitionFrame).not.toBeNull();
    expect(firstTransitionFrame![0]).toBeGreaterThan(30);
    expect(firstTransitionFrame![0]).toBeLessThan(230);

    for (let frame = 0; frame < 180; frame += 1) {
      const color = spring.step(16);
      expect(color).not.toBeNull();
      expect(color!.every((channel) => channel >= 0 && channel <= 255)).toBe(
        true,
      );
      expect(color!.every((channel) => channel <= 230)).toBe(true);
    }

    expect(spring.settled).toBe(true);
  });

  it("updates cold contrast for late paint and resumes if a settling dock leaves", async () => {
    vi.useFakeTimers();
    const root = document.documentElement;
    const previous = root.dataset.ambientChromePrimed;
    delete root.dataset.ambientChromePrimed;
    document.body.innerHTML = '<div data-ambient-chrome-mask="top"></div><main></main>';
    const mask = document.querySelector("[data-ambient-chrome-mask]")!;
    const surface = document.querySelector("main")!;
    const measure = vi.spyOn(mask, "getBoundingClientRect").mockReturnValue(
      { top: 0, bottom: 80, height: 80, width: window.innerWidth } as DOMRect,
    );
    surface.style.backgroundColor = "white";
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [surface] });
    const stop = createAmbientChromeEngine();
    try {
      expect(root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("light");
      surface.style.backgroundColor = "rgb(18, 24, 36)";
      vi.advanceTimersByTime(350);
      expect.soft(root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("dark");
      measure.mockClear();

      const dock = document.createElement("div");
      dock.innerHTML = '<div data-ambient-chrome-mask="bottom" data-bottom-chrome-settling="true"></div>';
      document.body.append(dock);
      surface.style.backgroundColor = "white";
      flushAmbientChromeSampleSync();
      expect(measure).not.toHaveBeenCalled();
      dock.remove();
      await Promise.resolve();
      vi.advanceTimersByTime(350);
      expect(measure).toHaveBeenCalledOnce();
      expect(root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("light");
    } finally {
      stop();
      if (previous === undefined) delete root.dataset.ambientChromePrimed;
      else root.dataset.ambientChromePrimed = previous;
    }
  });

  it("samples late retained content once after movement and cancels on exit", () => {
    vi.useFakeTimers();
    const root = document.documentElement;
    const previous = root.dataset.ambientChromePrimed;
    root.dataset.ambientChromePrimed = "true";
    document.body.innerHTML = '<div data-retained-tab-pane="feed"></div><div data-ambient-chrome-mask="top"></div>';
    const mask = document.querySelector("[data-ambient-chrome-mask]")!;
    const measure = vi.spyOn(mask, "getBoundingClientRect").mockReturnValue(
      { top: 0, bottom: 80, height: 80, width: 400 } as DOMRect,
    );
    const surface = document.createElement("main");
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true, value: () => [surface],
    });
    let stop = createAmbientChromeEngine();
    try {
      vi.advanceTimersByTime(150);
      expect(measure).not.toHaveBeenCalled();
      surface.style.backgroundColor = "rgb(18, 24, 36)";
      document.body.append(surface);
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledOnce();
      expect(root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("dark");
      stop();
      stop = createAmbientChromeEngine();
      stop();
      vi.advanceTimersByTime(400);
      expect(measure).toHaveBeenCalledOnce();
    } finally {
      stop();
      if (previous === undefined) delete root.dataset.ambientChromePrimed;
      else root.dataset.ambientChromePrimed = previous;
    }
  });

  it("defers ambient reads through long and restarted motion then samples both masks once", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div data-ambient-chrome-mask="top"></div>
      <div data-ambient-chrome-mask="bottom"></div>
      <main style="background-color: rgb(18, 24, 36)"></main>`;
    const surface = document.querySelector("main")!;
    const hits = vi.fn(() => [surface]);
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: hits });
    const rect = vi.fn(() =>
      ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect,
    );
    for (const node of document.body.children) node.getBoundingClientRect = rect;
    const styles = vi.spyOn(window, "getComputedStyle");
    const scans = vi.spyOn(document, "querySelectorAll");
    const counts = () => ({
      scans: scans.mock.calls.length,
      rects: rect.mock.calls.length,
      styles: styles.mock.calls.length,
      hits: hits.mock.calls.length,
    });
    let end = beginMotion();
    const stop = createAmbientChromeEngine();
    try {
      requestAmbientChromeSample();
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("scroll"));
      flushAmbientChromeSampleSync();
      vi.advanceTimersByTime(480);
      end();
      // The frame released by the first gesture can land inside the next.
      end = beginMotion();
      vi.advanceTimersByTime(300);
      expect(counts()).toEqual({ scans: 0, rects: 0, styles: 0, hits: 0 });

      surface.style.backgroundColor = "rgb(240, 242, 246)";
      end();
      vi.advanceTimersByTime(500);
      const settled = counts();
      expect(settled).toEqual({ scans: 1, rects: 4, styles: 4, hits: 2 });
      expect(document.documentElement.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("light");
      const bottom = document.querySelector<HTMLElement>('[data-ambient-chrome-mask="bottom"]')!;
      expect(bottom.style.getPropertyValue("--ambient-chrome-bottom-bg")).toBe("rgb(240, 242, 246)");

      end = beginMotion();
      flushAmbientChromeSampleSync();
      vi.advanceTimersByTime(150);
      stop();
      end();
      vi.advanceTimersByTime(500);
      expect(counts()).toEqual(settled);
    } finally {
      stop();
      end();
    }
  });

  it("coalesces bottom reads across a route settle, scrolling and repeated resize events", async () => {
    vi.useFakeTimers();
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "bottom");
    document.body.append(mask);
    const measure = vi.spyOn(mask, "getBoundingClientRect");
    const dark = document.documentElement.classList.contains("dark");
    const stop = createAmbientChromeEngine();
    try {
      measure.mockClear();
      requestAmbientChromeSample();
      vi.advanceTimersByTime(230);
      window.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(80);
      window.dispatchEvent(new Event("scroll"));
      flushAmbientChromeSampleSync();
      vi.advanceTimersByTime(80);
      expect(measure).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200);
      expect(measure).toHaveBeenCalledOnce();

      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledOnce();
      const endMotion = beginMotion();
      window.dispatchEvent(new Event("resize"));
      endMotion();
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledOnce();
      vi.stubGlobal("innerWidth", window.innerWidth - 10);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledTimes(2);

      mask.setAttribute("data-bottom-chrome-settling", "true");
      requestAmbientChromeSample();
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledTimes(2);
      mask.removeAttribute("data-bottom-chrome-settling");
      await Promise.resolve();
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledTimes(3);

      requestAmbientChromeSample();
      document.documentElement.classList.toggle("dark");
      flushAmbientChromeSampleSync();
      expect(measure).toHaveBeenCalledTimes(4);
      await Promise.resolve();
      vi.advanceTimersByTime(300);
      expect(measure).toHaveBeenCalledTimes(4);
    } finally {
      stop();
      document.documentElement.classList.toggle("dark", dark);
      vi.unstubAllGlobals();
    }
  });

  it("samples each point once and cancels pending work when the shell unmounts", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div data-ambient-chrome-mask="top"></div>
      <div data-ambient-chrome-mask="bottom"></div>`;
    for (const mask of document.body.children) {
      mask.getBoundingClientRect = () =>
        ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
    }
    const hits = vi.fn(() => []);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: hits,
    });
    const stop = createAmbientChromeEngine();
    try {
      // Five depths, five top columns and four bottom columns, no paint.
      expect(hits).toHaveBeenCalledTimes(45);
      window.dispatchEvent(new Event("resize"));
    } finally {
      stop();
    }
    vi.advanceTimersByTime(200);
    expect(hits).toHaveBeenCalledTimes(45);
  });

  it("keeps the first scaffold ahead of Foundation but prefers later route paint", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div data-ambient-chrome-mask="top"></div>
      <div data-foundation-canvas="true" style="background: rgb(240, 242, 246)"></div>
      <main style="background: rgb(18, 24, 36)"></main>
      <section style="background: rgb(80, 90, 100)"></section>`;
    const mask = document.querySelector<HTMLElement>("[data-ambient-chrome-mask]")!;
    const scaffold = document.querySelector("main")!;
    const band = document.querySelector("section")!;
    mask.getBoundingClientRect = band.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
    scaffold.getBoundingClientRect = () =>
      ({ width: window.innerWidth, height: window.innerHeight }) as DOMRect;
    const hits = vi.fn(() => [scaffold]);
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: hits });
    const stop = createAmbientChromeEngine();
    try {
      expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe("rgb(18, 24, 36)");
      expect(hits).toHaveBeenCalledTimes(25);
      hits.mockReturnValueOnce([scaffold]).mockReturnValueOnce([band]);
      flushAmbientChromeSampleSync();
      expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe("rgb(80, 90, 100)");
      hits.mockReturnValueOnce([]);
      flushAmbientChromeSampleSync();
      expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe("rgb(240, 242, 246)");
    } finally {
      stop();
    }
  });

  it("shares reads across overlapping hits and depths without retaining stale paint", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
    const scaffold = document.createElement("main");
    scaffold.style.backgroundColor = "rgb(18, 24, 36)";
    scaffold.getBoundingClientRect = () =>
      ({ width: window.innerWidth, height: window.innerHeight }) as DOMRect;
    const child = document.createElement("span");
    scaffold.append(child);
    document.body.append(mask, scaffold);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => [child, scaffold, document.body]),
    });
    const reads = vi.spyOn(window, "getComputedStyle");
    vi.useFakeTimers();
    let frame: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const stop = createAmbientChromeEngine();
    try {
      expect(reads.mock.calls.filter(([node]) => node === scaffold)).toHaveLength(1);
      expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe("rgb(18, 24, 36)");

      scaffold.style.backgroundColor = "rgb(240, 242, 246)";
      reads.mockClear();
      requestAmbientChromeSample();
      vi.advanceTimersByTime(300);
      frame!(performance.now());
      expect(reads.mock.calls.filter(([node]) => node === scaffold)).toHaveLength(1);
      expect(mask.style.getPropertyValue("--ambient-chrome-top-bg")).toBe("rgb(240, 242, 246)");
      expect(mask.style.getPropertyValue("--ambient-chrome-top-fg")).toBe("#1d1d1f");
    } finally {
      stop();
    }
  });

  it("accepts a declared full-bleed surface before falling back to a scaffold", () => {
    const mask = document.createElement("div");
    mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
    mask.getBoundingClientRect = () =>
      ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
    document.body.append(mask);

    const surface = document.createElement("main");
    surface.setAttribute(AMBIENT_CHROME_FULL_BLEED_ATTR, "");
    surface.style.backgroundColor = "rgb(18, 24, 36)";
    surface.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: window.innerHeight,
        height: window.innerHeight,
        width: window.innerWidth,
      }) as DOMRect;
    document.body.append(surface);

    const elementsFromPoint = vi.fn(() => [surface]);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: elementsFromPoint,
    });
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const stop = createAmbientChromeEngine();

    expect(
      mask.style.getPropertyValue("--ambient-chrome-top-bg"),
    ).toBe("rgb(18, 24, 36)");
    expect(elementsFromPoint).toHaveBeenCalledTimes(1);
    stop();
  });

  it("samples again for a theme change, never for a keyboard class", async () => {
    document.body.innerHTML = `<div data-ambient-chrome-mask="top"></div>`;
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [] });
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const stop = createAmbientChromeEngine();
    const root = document.documentElement;
    try {
      frames.mockClear();
      root.classList.toggle("kb-open");
      await Promise.resolve();
      expect(frames).not.toHaveBeenCalled();
      root.classList.toggle("dark");
      await Promise.resolve();
      expect(frames).toHaveBeenCalledTimes(1);
    } finally { stop(); root.classList.remove("kb-open", "dark"); }
  });

  it("clears a stale light top surface immediately on a primed retained tab without a top mask and ignores voice edge glow", () => {
    const root = document.documentElement;
    root.dataset.ambientChromePrimed = "true";
    root.setAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR, "light");

    const retained = document.createElement("div");
    retained.setAttribute("data-retained-tab-pane", "chat");
    document.body.append(retained);

    const stop = createAmbientChromeEngine();
    try {
      // No top AmbientChromeMask exists on Chat (/), so stale "light" must clear immediately.
      expect(root.hasAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe(false);

      root.setAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR, "light");
      requestAmbientChromeSample();
      expect(root.hasAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe(false);

      // Even when a top mask exists, a bright rainbow voice glow overlay must be ignored.
      const mask = document.createElement("div");
      mask.setAttribute(AMBIENT_CHROME_MASK_ATTR, "top");
      mask.getBoundingClientRect = () =>
        ({ top: 0, bottom: 80, height: 80, width: window.innerWidth }) as DOMRect;
      const glow = document.createElement("div");
      glow.setAttribute("data-testid", "one-voice-edge-glow");
      const pool = document.createElement("span");
      pool.style.backgroundImage = "radial-gradient(closest-side, rgb(56, 189, 248) 0%, transparent 74%)";
      pool.getBoundingClientRect = () =>
        ({ top: 0, bottom: 120, height: 120, width: window.innerWidth }) as DOMRect;
      glow.append(pool);
      const darkCanvas = document.createElement("div");
      darkCanvas.setAttribute("data-foundation-canvas", "true");
      darkCanvas.style.backgroundColor = "rgb(10, 10, 12)";
      document.body.append(mask, glow, darkCanvas);
      Object.defineProperty(document, "elementsFromPoint", {
        configurable: true,
        value: () => [pool, glow],
      });
      flushAmbientChromeSampleSync();
      expect(root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR)).toBe("dark");
    } finally {
      stop();
      delete root.dataset.ambientChromePrimed;
      root.removeAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
    }
  });
});
