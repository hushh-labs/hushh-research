import { Profiler } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AudioLines, BOTTOM_NAVIGATION_ICONS, Plus, PlusIcon } from "@/components/icons";
import { AgentPlusIcon, AgentVoiceIcon } from "@/components/icons/agent-bar-icons";
import definitions from "@/components/icons/bottom-navigation-icons.json";
import { renderNavigationArtwork } from "@/components/icons/native-navigation-artwork.mjs";
import {
  NAV_ICON_CYCLE_CLEAR_MS,
  NAV_ICON_PLAYING_ATTR,
} from "@/components/icons/nav-icon-motion";

function dispatchAnimationEvent(
  target: Element,
  type: "animationstart" | "animationend" | "animationcancel",
  animationName: string,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "animationName", { value: animationName });
  target.dispatchEvent(event);
}

function dispatchPointerEvent(
  target: Element,
  type: "pointerenter" | "pointerdown",
  init: { pointerType: "mouse" | "touch" | "pen"; button?: number },
) {
  const event = new Event(type, { bubbles: type === "pointerdown", cancelable: true });
  Object.defineProperty(event, "pointerType", { value: init.pointerType });
  Object.defineProperty(event, "button", { value: init.button ?? 0 });
  target.dispatchEvent(event);
}

function mockReducedMotion(matches: boolean) {
  const listeners = new Set<() => void>();
  const mql = {
    matches,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;
  const spy = vi.spyOn(window, "matchMedia").mockReturnValue(mql);
  return {
    spy,
    setMatches(next: boolean) {
      Object.defineProperty(mql, "matches", { value: next, configurable: true });
      for (const listener of listeners) listener();
    },
  };
}

describe("Bottom chrome 6-icon 720ms micro-motion engine", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
  });

  it("renders single-layer Phosphor SVG geometry with data-nav-motion across all 6 bottom chrome icons", () => {
    const OneIcon = BOTTOM_NAVIGATION_ICONS.chat.icon;
    const DashboardIcon = BOTTOM_NAVIGATION_ICONS.dashboard.icon;
    const ConnectIcon = BOTTOM_NAVIGATION_ICONS.connect.icon;
    const FeedIcon = BOTTOM_NAVIGATION_ICONS.feed.icon;

    const { container } = render(
      <div>
        <button type="button" aria-label="One"><OneIcon /></button>
        <button type="button" aria-label="Dashboard"><DashboardIcon /></button>
        <button type="button" aria-label="Connect"><ConnectIcon /></button>
        <button type="button" aria-label="Feed"><FeedIcon /></button>
        <button type="button" aria-label="Voice"><AgentVoiceIcon /></button>
        <button type="button" aria-label="Attach"><AgentPlusIcon className="rotate-45" /></button>
      </div>,
    );

    const expected: Array<[string, string]> = [
      ["One", "one"],
      ["Dashboard", "dashboard"],
      ["Connect", "connect"],
      ["Feed", "feed"],
      ["Voice", "voice"],
      ["Attach", "plus"],
    ];

    for (const [label, motionKey] of expected) {
      const svg = screen.getByRole("button", { name: label }).querySelector("svg")!;
      expect(svg).toHaveAttribute("viewBox", "0 0 256 256");
      expect(svg).toHaveAttribute("data-nav-motion", motionKey);
      expect(svg.querySelector("path")).not.toBeNull();
    }

    const plusSvg = screen.getByRole("button", { name: "Attach" }).querySelector("svg")!;
    expect(plusSvg).toHaveClass("rotate-45");
    expect(container.querySelectorAll("svg[data-nav-motion]")).toHaveLength(6);
  });

  it("keeps shared AudioLines, Plus, and PlusIcon untouched with zero bar motion listeners", () => {
    render(
      <div>
        <button type="button" aria-label="SharedVoice"><AudioLines /></button>
        <button type="button" aria-label="SharedPlus"><Plus /></button>
        <button type="button" aria-label="SharedPlusIcon"><PlusIcon /></button>
      </div>,
    );

    for (const name of ["SharedVoice", "SharedPlus", "SharedPlusIcon"]) {
      const button = screen.getByRole("button", { name });
      const svg = button.querySelector("svg")!;
      expect(svg).not.toHaveAttribute("data-nav-motion");
      dispatchPointerEvent(button, "pointerenter", { pointerType: "mouse" });
      dispatchPointerEvent(button, "pointerdown", { pointerType: "touch", button: 0 });
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);
    }
  });

  it.each([
    ["One", BOTTOM_NAVIGATION_ICONS.chat.icon, "nav-icon-one-lift"],
    ["Dashboard", BOTTOM_NAVIGATION_ICONS.dashboard.icon, "nav-icon-dashboard-bloom"],
    ["Connect", BOTTOM_NAVIGATION_ICONS.connect.icon, "nav-icon-compass-sweep"],
    ["Feed", BOTTOM_NAVIGATION_ICONS.feed.icon, "nav-icon-feed-tilt"],
    ["AgentVoiceIcon", AgentVoiceIcon, "nav-icon-voice-pulse"],
    ["AgentPlusIcon", AgentPlusIcon, "nav-icon-plus-bloom"],
  ] as const)(
    "latches %s on desktop hover and touch finger-down with zero React rerenders and clears cleanly",
    (label, Icon, keyframeName) => {
      vi.useFakeTimers();
      const onRender = vi.fn();
      function Harness() {
        return (
          <button type="button" aria-label={label}>
            <Icon />
          </button>
        );
      }

      render(<Profiler id="bar" onRender={onRender}><Harness /></Profiler>);
      expect(onRender).toHaveBeenCalledTimes(1);

      const button = screen.getByRole("button", { name: label });
      const svg = button.querySelector("svg")!;
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);

      // Touch pointerenter is ignored so touch never double-fires synthetic hover.
      dispatchPointerEvent(button, "pointerenter", { pointerType: "touch" });
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);

      // Secondary mouse clicks do not trigger motion.
      dispatchPointerEvent(button, "pointerdown", { pointerType: "mouse", button: 2 });
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);

      // Desktop mouse hover triggers a single cycle and clears on timeout.
      dispatchPointerEvent(button, "pointerenter", { pointerType: "mouse" });
      expect(button).toHaveAttribute(NAV_ICON_PLAYING_ATTR, "true");
      expect(onRender).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(NAV_ICON_CYCLE_CLEAR_MS);
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);
      expect(onRender).toHaveBeenCalledTimes(1);

      // Touch finger-down triggers immediately and clears on animationend.
      dispatchPointerEvent(button, "pointerdown", { pointerType: "touch", button: 0 });
      expect(button).toHaveAttribute(NAV_ICON_PLAYING_ATTR, "true");

      // Unrelated keyframes do not truncate active playback.
      dispatchAnimationEvent(svg, "animationend", "unrelated-fade");
      expect(button).toHaveAttribute(NAV_ICON_PLAYING_ATTR, "true");

      dispatchAnimationEvent(svg, "animationstart", keyframeName);
      dispatchAnimationEvent(svg, "animationend", keyframeName);
      expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);
      expect(onRender).toHaveBeenCalledTimes(1);
    },
  );

  it("suppresses playback when prefers-reduced-motion is active and drains on document hide", () => {
    const reduced = mockReducedMotion(true);
    const ConnectIcon = BOTTOM_NAVIGATION_ICONS.connect.icon;
    render(
      <button type="button" aria-label="Connect">
        <ConnectIcon />
      </button>,
    );

    const button = screen.getByRole("button", { name: "Connect" });
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
    expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);

    // Turning motion back on allows latching; hiding the page drains immediately.
    reduced.setMatches(false);
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    expect(button).toHaveAttribute(NAV_ICON_PLAYING_ATTR, "true");

    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(button).not.toHaveAttribute(NAV_ICON_PLAYING_ATTR);
  });

  it("keeps bottom-navigation-icons.json 100% compatible with native iOS asset generation", () => {
    expect(Object.keys(definitions)).toEqual(["chat", "dashboard", "connect", "feed", "search"]);
    for (const definition of Object.values(definitions)) {
      expect(renderNavigationArtwork(definition, false)).toContain('viewBox="0 0 256 256"');
      expect(renderNavigationArtwork(definition, true)).toContain('viewBox="0 0 256 256"');
    }
  });
});
