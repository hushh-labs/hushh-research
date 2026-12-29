// @vitest-environment jsdom
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { describe, expect, it, vi } from "vitest";

import {
  INFINITY_SCROLL_ACTIVE_ATTR,
  INFINITY_SCROLL_SELF_ATTR,
  INFINITY_SCROLL_STAGE_ATTR,
  createInfinityScrollEdgeEngine,
  requestInfinityScrollScan,
  resolveInfinityMaskTarget,
  scanInfinityScrollContainers,
  syncInfinityScrollElement,
} from "@hushh/morphy/ui/infinity-scroll-edge";

function defineScrollGeometry(
  el: HTMLElement,
  dims: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, "scrollTop", {
    value: dims.scrollTop,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(el, "scrollHeight", {
    value: dims.scrollHeight,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(el, "clientHeight", {
    value: dims.clientHeight,
    writable: true,
    configurable: true,
  });
}

describe("Infinity Display scroll-edge alpha mask engine", () => {
  it("batches edge reads after long and restarted motion, including scroll and content changes", () => {
    vi.useFakeTimers();
    let resize!: (target: Element) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        resize = (target) => callback([{ target } as ResizeObserverEntry], this);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    });
    const host = document.createElement("div");
    host.innerHTML = "<div data-infinity-scroll><p></p></div><div data-infinity-scroll></div>";
    document.body.append(host);
    const first = host.firstElementChild as HTMLElement;
    const second = host.lastElementChild as HTMLElement;
    const order: string[] = [];
    let height = 600;
    for (const el of [first, second]) {
      Object.defineProperties(el, {
        scrollTop: { get: () => { order.push("top"); return 0; } },
        scrollHeight: { get: () => { order.push("height"); return height; } },
        clientHeight: { get: () => { order.push("client"); return 600; } },
      });
    }
    const dispose = createInfinityScrollEdgeEngine();
    vi.advanceTimersByTime(32);
    order.length = 0;
    const scans = vi.spyOn(document, "querySelectorAll");
    const styles = vi.spyOn(window, "getComputedStyle");
    const setProperty = first.style.setProperty.bind(first.style);
    const writes = vi.spyOn(first.style, "setProperty").mockImplementation((...args) => {
      order.push("write");
      setProperty(...args);
    });
    const counts = () => ({
      scans: scans.mock.calls.length,
      computedStyles: styles.mock.calls.length,
      geometryReads: order.filter((op) => op !== "write").length,
    });
    const end = beginMotion();
    let finish = () => {};
    try {
      first.dispatchEvent(new Event("scroll"));
      resize(first.firstElementChild!);
      scanInfinityScrollContainers();
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(200); // beyond afterMotion's starvation timeout
      requestInfinityScrollScan();
      vi.advanceTimersByTime(32);
      end();
      finish = beginMotion(); // another transition before the queued frame
      vi.advanceTimersByTime(32);
      const moving = counts();
      order.length = 0;
      scans.mockClear();
      styles.mockClear();
      height = 1200;
      finish();
      vi.advanceTimersByTime(32);
      expect({ moving, settled: counts() }).toEqual({
        moving: { scans: 0, computedStyles: 0, geometryReads: 0 },
        settled: { scans: 1, computedStyles: 1, geometryReads: 6 },
      });
      expect(order.slice(0, 6)).toEqual(["top", "height", "client", "top", "height", "client"]);
      expect(first.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
      expect(second.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
    } finally {
      dispose();
      end();
      finish();
      scans.mockRestore();
      styles.mockRestore();
      writes.mockRestore();
      host.remove();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("coalesces discovery through movement and cancels a deferred scan on disposal", () => {
    vi.useFakeTimers();
    const stop = createInfinityScrollEdgeEngine();
    const full = vi.spyOn(document, "querySelectorAll");
    const end = beginMotion();
    try {
      requestInfinityScrollScan();
      vi.advanceTimersByTime(32);
      expect(full).not.toHaveBeenCalled();
      requestInfinityScrollScan();
      end();
      vi.advanceTimersByTime(32);
      expect(full).toHaveBeenCalledOnce();
      const next = beginMotion();
      requestInfinityScrollScan();
      vi.advanceTimersByTime(32);
      stop();
      next();
      vi.advanceTimersByTime(200);
      expect(full).toHaveBeenCalledOnce();
    } finally {
      end();
      full.mockRestore();
      vi.useRealTimers();
    }
  });

  it("scans only requested panes and coalesces full scans without losing a null fallback", () => {
    vi.useFakeTimers();
    const panes = [0, 1, 2].map(() => {
      const pane = document.createElement("div");
      pane.innerHTML = "<div data-infinity-scroll></div>";
      document.body.append(pane);
      return pane;
    });
    const [first, second, outside] = panes;
    const fullScan = vi.spyOn(document, "querySelectorAll");
    const scopedScan = vi.spyOn(first!, "querySelectorAll");
    try {
      requestInfinityScrollScan(first);
      requestInfinityScrollScan(second);
      requestInfinityScrollScan(first);
      vi.advanceTimersByTime(32);
      expect(scopedScan).toHaveBeenCalledTimes(1);
      expect(fullScan).not.toHaveBeenCalled();
      expect(second!.firstElementChild?.hasAttribute(INFINITY_SCROLL_SELF_ATTR)).toBe(true);
      expect(outside!.firstElementChild?.hasAttribute(INFINITY_SCROLL_SELF_ATTR)).toBe(false);

      requestInfinityScrollScan();
      requestInfinityScrollScan(null);
      requestInfinityScrollScan(first);
      vi.advanceTimersByTime(32);
      expect(fullScan).toHaveBeenCalledTimes(1);
      expect(outside!.firstElementChild?.hasAttribute(INFINITY_SCROLL_SELF_ATTR)).toBe(true);
    } finally {
      fullScan.mockRestore();
      scopedScan.mockRestore();
      panes.forEach((pane) => pane.remove());
      vi.useRealTimers();
    }
  });

  it("updates the dock when lazy route content grows behind a fixed spacer without scrolling", () => {
    const host = document.createElement("div");
    host.innerHTML = `
      <div data-app-bottom-shell><div class="ambient-chrome-mask--bottom"></div></div>
      <div data-infinity-scroll-stage="route">
        <div data-app-scroll-root="true">
          <div data-app-shell-top-spacer="true"></div>
          <div data-app-shell-content="true"></div>
        </div>
      </div>`;
    document.body.append(host);
    const scroller = host.querySelector<HTMLElement>("[data-app-scroll-root]")!;
    const content = scroller.lastElementChild!;
    const dock = host.querySelector<HTMLElement>(".ambient-chrome-mask--bottom")!;
    const observe = vi.fn();
    let resize!: (target: Element) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        resize = (target) => callback([{ target } as ResizeObserverEntry], this);
      }
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    });
    const dispose = createInfinityScrollEdgeEngine();
    try {
      defineScrollGeometry(scroller, { scrollTop: 0, scrollHeight: 600, clientHeight: 600 });
      syncInfinityScrollElement(scroller);
      expect(dock.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("0");
      expect(observe).toHaveBeenCalledWith(content);
      observe.mockClear();
      defineScrollGeometry(scroller, { scrollTop: 0, scrollHeight: 1200, clientHeight: 600 });
      resize(content);
      expect(dock.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("1");
      expect(observe).not.toHaveBeenCalled();
    } finally {
      dispose();
      vi.unstubAllGlobals();
      host.remove();
    }
  });

  it("follows a pane's list when loaded rows replace its placeholder", () => {
    vi.useFakeTimers();
    let resize: (element: Element) => void = () => {};
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        resize = (target) => callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    });
    const scroller = document.createElement("div");
    scroller.dataset.profilePaneScrollRoot = "true";
    scroller.innerHTML = "<p></p>";
    document.body.append(scroller);
    defineScrollGeometry(scroller, { scrollTop: 0, scrollHeight: 600, clientHeight: 600 });
    const dispose = createInfinityScrollEdgeEngine();
    try {
      vi.advanceTimersByTime(32);
      expect(scroller.style.getPropertyValue("--infinity-bottom-edge")).toBe("0");
      const placeholder = scroller.firstElementChild!;
      const rows = document.createElement("div");
      placeholder.replaceWith(rows);
      defineScrollGeometry(scroller, { scrollTop: 0, scrollHeight: 1800, clientHeight: 600 });
      resize(placeholder);
      vi.advanceTimersByTime(32);
      expect(scroller.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
      expect(observe).toHaveBeenCalledWith(rows);
    } finally {
      dispose();
      vi.unstubAllGlobals();
      scroller.remove();
      vi.useRealTimers();
    }
  });

  it("finds the destination after pointer release and fades the dock with remaining route travel", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    host.innerHTML = `
      <div data-app-bottom-shell><div class="ambient-chrome-mask--bottom"></div></div>
      <div data-retained-tab-pane="chat"></div>
      <div data-retained-tab-pane="feed" hidden data-infinity-scroll-stage="route">
        <div data-app-scroll-root="true"></div>
      </div>`;
    document.body.append(host);
    const shell = host.children[0] as HTMLElement;
    const chat = host.children[1] as HTMLElement;
    const feed = host.children[2] as HTMLElement;
    const mask = shell.firstElementChild as HTMLElement;
    const scroller = feed.firstElementChild as HTMLElement;
    defineScrollGeometry(scroller, { scrollTop: 600, scrollHeight: 1200, clientHeight: 600 });
    const dispose = createInfinityScrollEdgeEngine();
    const scopedScan = vi.spyOn(feed, "querySelectorAll");
    try {
      vi.advanceTimersByTime(32);
      shell.dispatchEvent(new Event("pointerup", { bubbles: true }));
      chat.hidden = true;
      feed.hidden = false;
      vi.advanceTimersByTime(32);
      expect(scopedScan).toHaveBeenCalledTimes(1);
      expect(feed.style.getPropertyValue("--infinity-bottom-edge")).toBe("0");
      const progress = () => mask.style.getPropertyValue("--infinity-shell-bottom-edge");
      expect(progress()).toBe("0");
      scroller.scrollTop = 592;
      syncInfinityScrollElement(scroller);
      expect(progress()).toBe("0.50");
      scroller.scrollTop = 300;
      syncInfinityScrollElement(scroller);
      expect(progress()).toBe("1");
      const writes = vi.spyOn(mask.style, "setProperty");
      scroller.scrollTop = 200;
      syncInfinityScrollElement(scroller);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();

      scroller.dataset.appScrollMode = "hidden-shell";
      syncInfinityScrollElement(scroller);
      expect(progress()).toBe("");
      scroller.dataset.appScrollMode = "standard";
      syncInfinityScrollElement(scroller);
      expect(progress()).toBe("1");
    } finally {
      dispose();
      scopedScan.mockRestore();
      host.remove();
      vi.useRealTimers();
    }
  });

  it("keeps the two retained transcripts independent of each other and inner cards", () => {
    const split = document.createElement("section");
    split.dataset.oneChatSplitSection = "true";
    split.innerHTML = `
      <header class="agent-chat-header"></header>
      <form data-agent-chat-composer-form="embedded"></form>
      <div data-one-transcript-viewport="true"><div role="region"></div></div>
      <div data-testid="puppy-transcript" data-puppy-chat-viewport="true"></div>
      <div data-infinity-scroll="true"></div>`;
    const app = document.createElement("div");
    app.dataset.appChatActive = "true";
    app.innerHTML = '<div data-app-bottom-shell><div class="ambient-chrome-mask--bottom"></div></div>';
    const dock = app.querySelector<HTMLElement>(".ambient-chrome-mask--bottom")!;
    app.append(split);
    document.body.append(app);
    const header = split.querySelector<HTMLElement>("header")!;
    const composer = split.querySelector<HTMLElement>("form")!;
    try {
      const scrollers = split.querySelectorAll<HTMLElement>('[role="region"], [data-testid], [data-infinity-scroll]');
      scrollers.forEach((node, index) => {
        node.style.overflowY = "auto";
        defineScrollGeometry(node, { scrollTop: index === 0 ? 600 : 0, scrollHeight: 1200, clientHeight: 600 });
        syncInfinityScrollElement(node);
      });
      expect(header.style.getPropertyValue("--infinity-shell-top-edge")).toBe("1");
      expect(header.style.getPropertyValue("--infinity-puppy-top-edge")).toBe("0");
      expect(dock.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("0");
      split.dataset.agentSurfaceMode = "puppy";
      syncInfinityScrollElement(scrollers[1]!);
      syncInfinityScrollElement(scrollers[0]!);
      expect(dock.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("1");
      expect(composer.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("0");
      // On the section these would restyle every message on each frame.
      expect(split.getAttribute("style")).toBeNull();
    } finally {
      app.remove();
    }
  });

  it("keeps resting topmost chat blocks 100% unmasked at scrollTop = 0 and activates symmetric top/bottom masks as content scrolls", () => {
    const viewport = document.createElement("div");
    viewport.setAttribute("data-one-transcript-viewport", "true");
    const scroller = document.createElement("div");
    scroller.setAttribute("role", "region");
    scroller.className = "h-full w-full overflow-y-auto";
    viewport.appendChild(scroller);
    document.body.appendChild(viewport);

    try {
      defineScrollGeometry(scroller, {
        scrollTop: 0,
        scrollHeight: 1400,
        clientHeight: 600,
      });
      syncInfinityScrollElement(scroller);

      expect(viewport.style.getPropertyValue("--infinity-top-edge")).toBe("0");
      expect(viewport.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
      expect(viewport.getAttribute(INFINITY_SCROLL_ACTIVE_ATTR)).toBe("true");
      expect(viewport.hasAttribute(INFINITY_SCROLL_SELF_ATTR)).toBe(false);

      // Mid-scroll: both top and bottom edges dissolve to 0px / 100%
      defineScrollGeometry(scroller, {
        scrollTop: 120,
        scrollHeight: 1400,
        clientHeight: 600,
      });
      syncInfinityScrollElement(scroller);
      expect(viewport.style.getPropertyValue("--infinity-top-edge")).toBe("1");
      expect(viewport.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");

      // Steady-state mid-scroll: zero redundant DOM style writes on 120Hz frames
      const setPropertySpy = vi.spyOn(viewport.style, "setProperty");
      defineScrollGeometry(scroller, {
        scrollTop: 260,
        scrollHeight: 1400,
        clientHeight: 600,
      });
      syncInfinityScrollElement(scroller);
      expect(setPropertySpy).not.toHaveBeenCalled();
      setPropertySpy.mockRestore();

      // Scrolled to latest message at bottom: bottom edge clears to 100% crisp
      defineScrollGeometry(scroller, {
        scrollTop: 800,
        scrollHeight: 1400,
        clientHeight: 600,
      });
      syncInfinityScrollElement(scroller);
      expect(viewport.style.getPropertyValue("--infinity-top-edge")).toBe("1");
      expect(viewport.style.getPropertyValue("--infinity-bottom-edge")).toBe("0");
    } finally {
      viewport.remove();
    }
  });

  it("maps standard and tabbed AppTopShell scroll roots onto their stationary route stage while skipping fullscreen-flow locks", () => {
    const stage = document.createElement("div");
    stage.setAttribute(INFINITY_SCROLL_STAGE_ATTR, "route");
    const scrollRoot = document.createElement("div");
    scrollRoot.setAttribute("data-app-scroll-root", "true");
    scrollRoot.setAttribute("data-app-scroll-mode", "standard");
    scrollRoot.className = "flex-1 overflow-y-auto";
    stage.appendChild(scrollRoot);
    document.body.appendChild(stage);

    try {
      expect(resolveInfinityMaskTarget(scrollRoot)).toEqual({
        target: stage,
        selfStage: false,
      });

      defineScrollGeometry(scrollRoot, {
        scrollTop: 8,
        scrollHeight: 1200,
        clientHeight: 500,
      });
      syncInfinityScrollElement(scrollRoot);
      expect(stage.style.getPropertyValue("--infinity-top-edge")).toBe("0.50");
      expect(stage.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
      expect(stage.getAttribute(INFINITY_SCROLL_ACTIVE_ATTR)).toBe("true");

      scrollRoot.setAttribute("data-app-scroll-mode", "fullscreen-flow");
      expect(resolveInfinityMaskTarget(scrollRoot)).toBeNull();
    } finally {
      stage.remove();
    }
  });

  it("applies self-contained parent-div boundary masks to inner drawers, sheets, and tables while leaving non-overflowing containers unmasked", () => {
    const drawerScroll = document.createElement("div");
    drawerScroll.setAttribute("data-profile-pane-scroll-root", "true");
    drawerScroll.className = "profile-pane-scroll-root overflow-y-auto";
    document.body.appendChild(drawerScroll);

    try {
      defineScrollGeometry(drawerScroll, {
        scrollTop: 0,
        scrollHeight: 400,
        clientHeight: 400,
      });
      syncInfinityScrollElement(drawerScroll);
      expect(drawerScroll.hasAttribute(INFINITY_SCROLL_ACTIVE_ATTR)).toBe(false);
      expect(drawerScroll.style.getPropertyValue("--infinity-top-edge")).toBe("0");
      expect(drawerScroll.style.getPropertyValue("--infinity-bottom-edge")).toBe("0");

      defineScrollGeometry(drawerScroll, {
        scrollTop: 64,
        scrollHeight: 960,
        clientHeight: 400,
      });
      syncInfinityScrollElement(drawerScroll);
      expect(drawerScroll.getAttribute(INFINITY_SCROLL_SELF_ATTR)).toBe("true");
      expect(drawerScroll.getAttribute(INFINITY_SCROLL_ACTIVE_ATTR)).toBe("true");
      expect(drawerScroll.style.getPropertyValue("--infinity-top-edge")).toBe("1");
      expect(drawerScroll.style.getPropertyValue("--infinity-bottom-edge")).toBe("1");
    } finally {
      drawerScroll.remove();
    }
  });
});
