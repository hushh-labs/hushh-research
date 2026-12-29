import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TopBarRouteExtension,
  TopBarRouteExtensionHost,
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
