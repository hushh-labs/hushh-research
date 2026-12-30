import { act, render, renderHook } from "@testing-library/react";
import { createElement, Fragment, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getKaiBottomChromeProgress,
  onScroll,
  resetKaiBottomChromeVisibility,
  useRevealBottomChromeOnNavigation,
  snapKaiBottomChromeVisible,
  syncKaiBottomChromeVisibilityToScroll,
  useKaiBottomChromeProgressCssVar,
  useKaiBottomChromeVisibility,
} from "@/lib/navigation/finance-bottom-chrome-visibility";

// Drives the singleton's rAF-based progress animation to completion under fake
// timers. The animation uses an exponential approach, so we step several frames.
function flushAnimation(frames = 60, frameMs = 16) {
  for (let i = 0; i < frames; i += 1) {
    act(() => {
      vi.advanceTimersByTime(frameMs);
    });
  }
}

function mountScrollRoot(initialScrollTop = 0): HTMLDivElement {
  const root = document.createElement("div");
  root.dataset.appScrollRoot = "true";
  Object.defineProperty(root, "scrollTop", {
    configurable: true,
    writable: true,
    value: initialScrollTop,
  });
  document.body.append(root);
  return root;
}

describe("kai bottom chrome visibility singleton", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // jsdom rAF is timer-backed; ensure a clean window scroll baseline.
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      writable: true,
      value: 0,
    });
    Object.defineProperty(window, "pageYOffset", {
      configurable: true,
      writable: true,
      value: 0,
    });
    resetKaiBottomChromeVisibility();
  });

  afterEach(() => {
    resetKaiBottomChromeVisibility();
    document.querySelectorAll('[data-app-scroll-root="true"]').forEach((root) => {
      root.remove();
    });
    vi.useRealTimers();
  });

  it("writes the per-frame value to a chat composer that mounts after the shell collected its consumers", () => {
    mountScrollRoot(0);
    // The writer paces its composer lookup on performance.now(); let it follow
    // the faked clock.
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const shell = document.createElement("div");
    shell.dataset.bottomChromeProgressConsumer = "";
    document.body.append(shell);
    // The shell is up and has written once; no composer exists yet.
    const { unmount } = renderHook(() => useKaiBottomChromeProgressCssVar(true));
    act(() => {
      onScroll(0);
      onScroll(40);
      onScroll(120);
    });
    expect(shell.style.getPropertyValue("--bottom-chrome-progress")).not.toBe("");

    // The chat route resolves later and mounts its composer.
    const composer = document.createElement("form");
    composer.dataset.agentChatComposerForm = "root";
    document.body.append(composer);
    act(() => {
      vi.advanceTimersByTime(300);
      // Scrolling back up moves progress off its clamp, so a write happens.
      onScroll(80);
      onScroll(60);
    });
    const shellValue = shell.style.getPropertyValue("--bottom-chrome-progress");
    // Same value, same write: the composer rides the navigation frame for frame.
    expect(composer.style.getPropertyValue("--bottom-chrome-progress")).toBe(shellValue);
    expect(Number(shellValue)).toBeGreaterThan(0);
    expect(Number(shellValue)).toBeLessThan(1);

    unmount();
    shell.remove();
    composer.remove();
    nowSpy.mockRestore();
  });

  it("hides chrome (progress -> 1) on downward scroll and shows it on upward scroll", () => {
    const { result } = renderHook(() => useKaiBottomChromeVisibility(true));

    // Initialize at top, then scroll down past the hide threshold.
    act(() => onScroll(0));
    act(() => onScroll(120));
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    // Scroll back up: chrome returns to its mean (shown) position.
    act(() => onScroll(40));
    flushAnimation();
    expect(result.current.progress).toBeLessThan(0.1);
  });

  it("snaps a moving bottom shell visible before an interaction can move its target", () => {
    const { result } = renderHook(() => useKaiBottomChromeVisibility(true));

    act(() => onScroll(0));
    act(() => onScroll(120));
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    act(() => snapKaiBottomChromeVisible());
    expect(result.current.progress).toBe(0);
  });

  it("returns to mean position when a transient consumer remounts at the top after the singleton was left stuck hidden", () => {
    // Simulate the agent-bar lifecycle: it subscribes, the user scrolls down so
    // the singleton freezes at progress = 1, then the agent window opens and the
    // bar unmounts (without resetting the singleton because other consumers keep
    // the refcount > 0), then the bar remounts after the agent closes.

    // 1. A long-lived consumer keeps the singleton subscribed.
    const longLived = renderHook(() => useKaiBottomChromeVisibility(true));

    // 2. The transient consumer (agent bar) mounts.
    const transient = renderHook(() => useKaiBottomChromeVisibility(true));

    // 3. User scrolls down -> singleton freezes hidden.
    act(() => onScroll(0));
    act(() => onScroll(200));
    flushAnimation();
    expect(transient.result.current.progress).toBeGreaterThan(0.9);

    // 4. The transient consumer unmounts (agent window open). The singleton is
    //    NOT reset because the long-lived consumer keeps refcount > 0.
    transient.unmount();
    expect(longLived.result.current.progress).toBeGreaterThan(0.9);

    // 5. The user is now back at the top (e.g. scrolled inside the agent window,
    //    not the real root), so the real scroll position is at the top again.
    window.scrollY = 0;
    window.pageYOffset = 0;

    // 6. The transient consumer remounts after the agent closes. Its enable
    //    effect re-syncs the singleton to the real scroll position.
    const remounted = renderHook(() => useKaiBottomChromeVisibility(true));
    flushAnimation();

    // The bar is back at its mean position instead of stuck hidden.
    expect(remounted.result.current.progress).toBeLessThan(0.1);

    longLived.unmount();
    remounted.unmount();
  });

  it("preserves a genuinely hidden state when re-syncing while still scrolled down", () => {
    const longLived = renderHook(() => useKaiBottomChromeVisibility(true));

    act(() => onScroll(0));
    act(() => onScroll(200));
    flushAnimation();
    expect(longLived.result.current.progress).toBeGreaterThan(0.9);

    // Re-sync while the active scroll target is still scrolled down: the hidden
    // state must NOT be forced back to shown.
    window.scrollY = 200;
    window.pageYOffset = 200;
    act(() => syncKaiBottomChromeVisibilityToScroll());
    flushAnimation();
    expect(longLived.result.current.progress).toBeGreaterThan(0.9);

    longLived.unmount();
  });

  it("rebinds when route settlement replaces the app scroll root", async () => {
    const firstRoot = mountScrollRoot();
    const { result, unmount } = renderHook(() =>
      useKaiBottomChromeVisibility(true),
    );

    act(() => {
      window.dispatchEvent(new Event("touchmove"));
      firstRoot.scrollTop = 0;
      firstRoot.dispatchEvent(new Event("scroll"));
      firstRoot.scrollTop = 160;
      firstRoot.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    firstRoot.remove();
    const secondRoot = mountScrollRoot();
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(16);
    });
    expect(result.current.progress).toBeLessThan(0.1);

    act(() => {
      window.dispatchEvent(new Event("touchmove"));
      secondRoot.scrollTop = 120;
      secondRoot.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    unmount();
  });

  // Chat scrolls itself to the latest message after it paints; that hid the
  // tab bar and slid the composer down on every entry (Galaxy S24 Ultra).
  it("keeps the chrome where it is when the app scrolls on its own", () => {
    const root = mountScrollRoot();
    const { result, unmount } = renderHook(() => useKaiBottomChromeVisibility(true));
    act(() => {
      root.scrollTop = 0;
      root.dispatchEvent(new Event("scroll"));
      root.scrollTop = 900;
      root.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeLessThan(0.1);

    // The next real gesture measures from where the app left the list.
    act(() => {
      window.dispatchEvent(new Event("touchmove"));
      root.scrollTop = 1060;
      root.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);
    unmount();
  });

  it("does not count a tap as a scroll", () => {
    const root = mountScrollRoot();
    const { result, unmount } = renderHook(() => useKaiBottomChromeVisibility(true));
    act(() => {
      window.dispatchEvent(new Event("touchstart"));
      window.dispatchEvent(new Event("pointerdown"));
      root.scrollTop = 0;
      root.dispatchEvent(new Event("scroll"));
      root.scrollTop = 900;
      root.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeLessThan(0.1);
    unmount();
  });

  it("brings the chrome back at the top, whoever scrolled there", () => {
    const root = mountScrollRoot();
    const { result, unmount } = renderHook(() => useKaiBottomChromeVisibility(true));
    act(() => {
      window.dispatchEvent(new Event("touchmove"));
      root.scrollTop = 0;
      root.dispatchEvent(new Event("scroll"));
      root.scrollTop = 200;
      root.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    vi.advanceTimersByTime(5_000);
    act(() => {
      root.scrollTop = 0;
      root.dispatchEvent(new Event("scroll"));
    });
    flushAnimation();
    expect(result.current.progress).toBeLessThan(0.1);
    unmount();
  });
});

describe("bottom chrome on navigation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetKaiBottomChromeVisibility();
  });
  afterEach(() => {
    resetKaiBottomChromeVisibility();
    document.querySelectorAll("[data-test-scroll-pane]").forEach((root) => root.remove());
    vi.useRealTimers();
  });

  function pane(): HTMLDivElement {
    const root = document.createElement("div");
    root.dataset.testScrollPane = "true";
    Object.defineProperty(root, "scrollTop", { configurable: true, writable: true, value: 0 });
    document.body.append(root);
    return root;
  }

  function scrollAsPerson(root: HTMLElement, top: number) {
    window.dispatchEvent(new Event("touchmove"));
    root.scrollTop = top;
    root.dispatchEvent(new Event("scroll"));
  }

  it("defers geometry and rebinds only the latest destination while already revealed", () => {
    const feed = pane();
    const chat = pane();
    const connect = pane();
    feed.dataset.appScrollRoot = "true";
    const { rerender, unmount } = renderHook((key: string) => {
      useKaiBottomChromeVisibility(true);
      useRevealBottomChromeOnNavigation(key, false);
    }, { initialProps: "feed" });
    const read = vi.fn(() => 0);
    for (const root of [feed, chat, connect]) {
      Object.defineProperty(root, "scrollHeight", { configurable: true, get: read });
    }
    try {
      rerender("feed-again");
      delete feed.dataset.appScrollRoot;
      chat.dataset.appScrollRoot = "true";
      rerender("chat");
      delete chat.dataset.appScrollRoot;
      connect.dataset.appScrollRoot = "true";
      rerender("connect");
      expect(read).not.toHaveBeenCalled();
      flushAnimation(2);
      expect(read).not.toHaveBeenCalled();
      act(() => {
        scrollAsPerson(feed, 200);
        scrollAsPerson(chat, 200);
      });
      expect(getKaiBottomChromeProgress()).toBe(0);
      act(() => scrollAsPerson(connect, 200));
      expect(getKaiBottomChromeProgress()).toBe(1);
    } finally {
      unmount();
    }
  });

  it("seeds the first drag from the restored destination, even after the rebind", () => {
    const feed = pane();
    const chat = pane();
    feed.dataset.appScrollRoot = "true";
    const { rerender, unmount } = renderHook((key: string) => {
      useKaiBottomChromeVisibility(true);
      useRevealBottomChromeOnNavigation(key, false);
    }, { initialProps: "feed" });
    delete feed.dataset.appScrollRoot;
    chat.dataset.appScrollRoot = "true";
    rerender("chat");
    flushAnimation(2);
    chat.scrollTop = 500;
    act(() => scrollAsPerson(chat, 300));
    expect(getKaiBottomChromeProgress()).toBe(0);
    act(() => scrollAsPerson(chat, 500));
    expect(getKaiBottomChromeProgress()).toBe(1);
    unmount();
  });

  it("honors a drag on the destination before the deferred listener refresh", () => {
    const feed = pane();
    const chat = pane();
    feed.dataset.appScrollRoot = "true";
    const { rerender, unmount } = renderHook((key: string) => {
      useKaiBottomChromeVisibility(true);
      useRevealBottomChromeOnNavigation(key, false);
    }, { initialProps: "feed" });
    delete feed.dataset.appScrollRoot;
    chat.dataset.appScrollRoot = "true";
    rerender("chat");
    act(() => scrollAsPerson(chat, 200));
    flushAnimation(2);
    expect(getKaiBottomChromeProgress()).toBe(1);
    unmount();
  });

  // The first frame after a tab change, or after Profile closes back onto a
  // tab, must already show the tab bar. A passive effect would reveal it a
  // frame late; a layout effect runs before the browser paints, so a sibling
  // layout effect committed in the same pass already reads it as shown.
  it("shows the tab bar in the first committed frame of a tab change and after an overlay closes", () => {
    const feed = pane();
    feed.dataset.appScrollRoot = "true";
    const { result } = renderHook(() => useKaiBottomChromeVisibility(true));
    act(() => {
      scrollAsPerson(feed, 0);
      scrollAsPerson(feed, 200);
    });
    flushAnimation();
    expect(result.current.progress).toBeGreaterThan(0.9);

    const seenInLayout: number[] = [];
    function Probe() {
      useLayoutEffect(() => {
        seenInLayout.push(getKaiBottomChromeProgress());
      });
      return null;
    }
    function Shell({ routeKey, overlayOpen }: { routeKey: string; overlayOpen: boolean }) {
      useRevealBottomChromeOnNavigation(routeKey, overlayOpen);
      return null;
    }
    function Harness(props: { routeKey: string; overlayOpen: boolean }) {
      return createElement(Fragment, null, createElement(Shell, props), createElement(Probe));
    }
    const view = render(createElement(Harness, { routeKey: "/one/feed", overlayOpen: false }));

    // Hide again, open Profile over the tab, then close it.
    act(() => {
      scrollAsPerson(feed, 400);
      scrollAsPerson(feed, 600);
    });
    flushAnimation();
    expect(getKaiBottomChromeProgress()).toBeGreaterThan(0.9);
    view.rerender(createElement(Harness, { routeKey: "/one/feed", overlayOpen: true }));
    seenInLayout.length = 0;
    view.rerender(createElement(Harness, { routeKey: "/one/feed", overlayOpen: false }));
    expect(seenInLayout[0]).toBe(0);

    // Hide again, then change tab: the retained deck moves the scroll-root
    // marker to the next pane without replacing any node.
    act(() => {
      scrollAsPerson(feed, 800);
      scrollAsPerson(feed, 1000);
    });
    flushAnimation();
    expect(getKaiBottomChromeProgress()).toBeGreaterThan(0.9);
    const connect = pane();
    delete feed.dataset.appScrollRoot;
    connect.dataset.appScrollRoot = "true";
    seenInLayout.length = 0;
    view.rerender(createElement(Harness, { routeKey: "/one/connect", overlayOpen: false }));
    expect(seenInLayout[0]).toBe(0);

    // The next tab's own scroll drives the chrome, not the hidden pane's.
    act(() => {
      scrollAsPerson(connect, 0);
      scrollAsPerson(connect, 200);
    });
    flushAnimation();
    expect(getKaiBottomChromeProgress()).toBeGreaterThan(0.9);
    view.unmount();
  });
});
