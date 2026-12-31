import { act, render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TopBarExtensionScope,
  TopBarRouteExtension,
  TopBarRouteExtensionHost,
  setTabsOpen,
} from "@/components/app-ui/top-bar-route-extension";
import {
  SIDE_PANE_CLOSE_EVENT,
  isOpeningScrimSameGesture,
  nowSidePaneTimestamp,
  requestOtherSidePanesClose,
} from "@/components/app-ui/side-pane-surface";
import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty("--top-shell-extension-h");
  delete document.documentElement.dataset.topShellHasExtension;
});

describe("TopBarRouteExtension layout-level slot", () => {
  it("gives an open tab's header height to the header, that tab and notices, never the whole page", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.childElementCount > 0 ? 84 : 0 } as DOMRect;
    });
    const tree = (route: string, open: boolean) => (
      <>
        <div data-testid="app-top-shell-layout"><TopBarRouteExtensionHost /></div>
        <div data-retained-tab-pane="feed" hidden={!open} data-testid="pane" />
        <TopBarExtensionScope><div data-testid="notice" /></TopBarExtensionScope>
        <TopBarRouteExtension key={route}><div>{route}</div></TopBarRouteExtension>
      </>
    );
    const height = (node: HTMLElement | null) => node?.style.getPropertyValue("--top-shell-extension-h");
    const root = document.documentElement;
    try {
      setTabsOpen(true);
      root.style.removeProperty("--top-shell-extension-h");
      const { rerender } = render(tree("feed", true));
      expect(height(root)).toBe("");
      expect([screen.getByTestId("app-top-shell-layout"), screen.getByTestId("pane"), screen.getByTestId("notice").parentElement].map(height))
        .toEqual(["84px", "84px", "84px"]);
      // A page outside the tabs reads the root, which gets the height on the way out.
      setTabsOpen(false);
      rerender(tree("calendar", false));
      expect(height(root)).toBe("84px");
    } finally {
      setTabsOpen(false);
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // Every element of a tab reads this height, so one extra write is a stall.
  it("never rewrites a tab's own height while a screen without a top bar opens over it and closes", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.childElementCount > 0 ? 84 : 0 } as DOMRect;
    });
    const tree = (feedOpen: boolean) => (
      <>
        {feedOpen ? <div data-testid="app-top-shell-layout"><TopBarRouteExtensionHost /></div> : null}
        <div data-retained-tab-pane="chat" hidden={feedOpen} data-testid="chat" />
        <div data-retained-tab-pane="feed" hidden={!feedOpen} data-testid="feed" />
        <VoiceSurfaceActivityBoundary active={feedOpen}>
          <TopBarRouteExtension><div>Search</div></TopBarRouteExtension>
        </VoiceSurfaceActivityBoundary>
      </>
    );
    try {
      setTabsOpen(true);
      const { rerender } = render(tree(true));
      const feed = screen.getByTestId("feed");
      await act(async () => {});
      expect(feed.style.getPropertyValue("--top-shell-extension-h")).toBe("84px");
      const write = vi.spyOn(feed.style, "setProperty");
      await act(async () => { rerender(tree(false)); });
      expect(screen.getByTestId("chat").style.getPropertyValue("--top-shell-extension-h")).toBe("0px");
      await act(async () => { rerender(tree(true)); });
      expect(write).not.toHaveBeenCalled();
      expect(screen.getByTestId("app-top-shell-layout").style.getPropertyValue("--top-shell-extension-h")).toBe("84px");
    } finally {
      setTabsOpen(false);
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("falls back inline when rendered without AppTopShell host", () => {
    render(
      <TopBarRouteExtension width="reading">
        <div data-testid="inline-tabs">Tabs</div>
      </TopBarRouteExtension>,
    );
    expect(screen.getByTestId("inline-tabs")).toBeInTheDocument();
  });

  it("portals only the active retained tab slot into the host and resets height on unmount", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.slot === "top-bar-route-extension" && this.childElementCount > 0) {
          return { height: 84, width: 390, top: 60, left: 0, right: 390, bottom: 144, x: 0, y: 60, toJSON: () => ({}) };
        }
        return { height: 0, width: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) };
      });

    try {
      const { rerender, unmount } = render(
        <>
          <TopBarRouteExtensionHost />
          <VoiceSurfaceActivityBoundary active={true}>
            <TopBarRouteExtension width="connect">
              <div data-testid="connect-ext">Connect tabs</div>
            </TopBarRouteExtension>
          </VoiceSurfaceActivityBoundary>
          <VoiceSurfaceActivityBoundary active={false}>
            <TopBarRouteExtension width="reading">
              <div data-testid="feed-ext">Feed search</div>
            </TopBarRouteExtension>
          </VoiceSurfaceActivityBoundary>
        </>,
      );

      const host = screen.getByTestId("top-bar-route-extension");
      expect(host.querySelector('[data-testid="connect-ext"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="feed-ext"]')).toBeNull();
      expect(document.documentElement.style.getPropertyValue("--top-shell-extension-h")).toBe("84px");
      expect(document.documentElement.dataset.topShellHasExtension).toBe("true");

      rerender(
        <>
          <TopBarRouteExtensionHost />
          <VoiceSurfaceActivityBoundary active={false}>
            <TopBarRouteExtension width="connect">
              <div data-testid="connect-ext">Connect tabs</div>
            </TopBarRouteExtension>
          </VoiceSurfaceActivityBoundary>
          <VoiceSurfaceActivityBoundary active={true}>
            <TopBarRouteExtension width="reading">
              <div data-testid="feed-ext">Feed search</div>
            </TopBarRouteExtension>
          </VoiceSurfaceActivityBoundary>
        </>,
      );

      expect(host.querySelector('[data-testid="connect-ext"]')).toBeNull();
      expect(host.querySelector('[data-testid="feed-ext"]')).not.toBeNull();

      unmount();
      expect(document.documentElement.style.getPropertyValue("--top-shell-extension-h")).toBe("0px");
      expect(document.documentElement.dataset.topShellHasExtension).toBeUndefined();
    } finally {
      rectSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("side pane mutual exclusion and scrim same-gesture guard", () => {
  it("dispatches openingSide so the opposite edge drawer closes cleanly", () => {
    const received: string[] = [];
    const listener = (event: Event) => {
      const side = (event as CustomEvent<{ openingSide: string }>).detail?.openingSide;
      if (side) received.push(side);
    };
    window.addEventListener(SIDE_PANE_CLOSE_EVENT, listener);
    try {
      requestOtherSidePanesClose("right");
      requestOtherSidePanesClose("left");
      expect(received).toEqual(["right", "left"]);
    } finally {
      window.removeEventListener(SIDE_PANE_CLOSE_EVENT, listener);
    }
  });

  it("guards slow touch/double-tap frames past 32ms up to 220ms", () => {
    const now = nowSidePaneTimestamp();
    expect(isOpeningScrimSameGesture(now - 120)).toBe(true);
    expect(isOpeningScrimSameGesture(now - 260)).toBe(false);
  });
});
