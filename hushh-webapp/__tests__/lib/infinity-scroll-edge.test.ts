// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import {
  INFINITY_SCROLL_ACTIVE_ATTR,
  INFINITY_SCROLL_SELF_ATTR,
  INFINITY_SCROLL_STAGE_ATTR,
  createInfinityScrollEdgeEngine,
  requestInfinityScrollScan,
  resolveInfinityMaskTarget,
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

  it("finds the destination after pointer release and leaves the visible shell mask opaque at the bottom", () => {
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
      // The shell pseudo-element defaults to 1 unless overridden or inherited.
      expect(shell.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("");
      expect(mask.style.getPropertyValue("--infinity-shell-bottom-edge")).toBe("");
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
      <div data-one-transcript-viewport="true"><div role="region"></div></div>
      <div data-testid="puppy-transcript" data-puppy-chat-viewport="true"></div>
      <div data-infinity-scroll="true"></div>`;
    document.body.append(split);
    try {
      const scrollers = split.querySelectorAll<HTMLElement>('[role="region"], [data-testid], [data-infinity-scroll]');
      scrollers.forEach((node, index) => {
        node.style.overflowY = "auto";
        defineScrollGeometry(node, { scrollTop: index === 0 ? 128 : 0, scrollHeight: 1200, clientHeight: 600 });
        syncInfinityScrollElement(node);
      });
      expect(split.style.getPropertyValue("--infinity-shell-top-edge")).toBe("1");
      expect(split.style.getPropertyValue("--infinity-puppy-top-edge")).toBe("0");
    } finally {
      split.remove();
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
