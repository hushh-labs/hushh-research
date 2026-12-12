import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OnePresenceAvatar,
  ONE_PRESENCE_STATES,
  resolveOnePresenceState,
  type OnePresenceState,
} from "@/components/agent/one-presence-avatar";
import { ONE_PRESENCE_MOTION, ONE_PRESENCE_VIDEO, onePresenceVideoSrc } from "@/lib/motion/one-presence-motion";

const lifecycle = vi.hoisted(() => ({ state: "active", listeners: new Set<() => void>() }));
vi.mock("@/lib/interaction/interaction-intent-coordinator", () => ({
  appInteractionCoordinator: {
    getLifecycleSnapshot: () => ({ state: lifecycle.state }),
    subscribeLifecycle: (listener: () => void) => {
      lifecycle.listeners.add(listener);
      return () => lifecycle.listeners.delete(listener);
    },
  },
}));

type ViewportCallback = (entries: Array<{ isIntersecting: boolean }>) => void;
const viewport = new Set<ViewportCallback>();
let media: EventTarget & { matches: boolean };
const play = vi.fn();
const pause = vi.fn();
const { fadeMs, connectingFadeInMs, posterWaitMs, minDwellMs } = ONE_PRESENCE_MOTION;

beforeEach(() => {
  vi.useFakeTimers();
  lifecycle.state = "active";
  lifecycle.listeners.clear();
  viewport.clear();
  media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: ViewportCallback) { viewport.add(callback); }
    observe() {}
    disconnect() { viewport.delete(this.callback); }
  });
  play.mockReset().mockResolvedValue(undefined);
  pause.mockReset();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) { return play(this); });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) { pause(this); });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setViewport = (isIntersecting: boolean) => act(() => viewport.forEach(callback => callback([{ isIntersecting }])));

function mount(initial: OnePresenceState = "connected") {
  const element = (state: OnePresenceState) => (
    <StrictMode><OnePresenceAvatar state={state} /></StrictMode>
  );
  const view = render(element(initial));
  const video = (pose: OnePresenceState) =>
    view.container.querySelector<HTMLVideoElement>(`video[data-one-presence-artwork="${pose}"]`)!;
  return {
    ...view,
    video,
    videos: () => [...view.container.querySelectorAll<HTMLVideoElement>("video")],
    pose: (state: OnePresenceState) => view.rerender(element(state)),
    current: () => view.container.querySelector<HTMLElement>('[data-one-presence-layer="current"]')!.dataset.onePresenceArtwork,
  };
}

/** The first frame of a video reaches the screen (jsdom has no frame callback). */
const present = (video: HTMLVideoElement) => act(() => { fireEvent(video, new Event("timeupdate")); });
const playing = (video: HTMLVideoElement) => play.mock.calls.some(([element]) => element === video);

describe("One mascot video", () => {
  it("keeps one muted, inline, looping video mounted per state for the life of the avatar", async () => {
    const view = mount();
    setViewport(true);
    await advance();
    const mounted = view.videos();
    expect(mounted.map(video => video.dataset.onePresenceArtwork)).toEqual([...ONE_PRESENCE_STATES]);
    for (const video of mounted) {
      expect(video.muted).toBe(true);
      expect(video.getAttribute("preload")).toBe("auto");
      expect(video.hasAttribute("playsinline")).toBe(true);
      expect(video.hasAttribute("controls")).toBe(false);
      // The clips that play once (the opening, and the resting pose that rests
      // between its turns on its own timer) do not loop natively.
      expect(video.loop).toBe(!["connecting", "connected"].includes(video.dataset.onePresenceArtwork!));
    }
    // A state change must never swap or remount a layer: that left a static frame.
    for (const state of ["thinking", "working", "answering", "waiting", "connected"] as const) {
      view.pose(state);
      await advance(minDwellMs + posterWaitMs);
      expect(view.videos()).toHaveLength(ONE_PRESENCE_STATES.length);
      view.videos().forEach((video, index) => expect(video).toBe(mounted[index]));
    }
  });

  it("rests facing front for a second before and after every pass of the idle clip", async () => {
    const view = mount();
    setViewport(true);
    await advance();
    const idle = view.video("connected");
    const idlePlays = () => play.mock.calls.filter(([video]) => video === idle).length;
    const idlePauses = () => pause.mock.calls.filter(([video]) => video === idle).length;
    const rest = ONE_PRESENCE_VIDEO.connected.restSec! * 1000;
    expect(rest).toBe(1000);
    // First frame on screen: hold it, facing the person, before the first turn.
    expect(idlePlays()).toBe(1);
    present(idle);
    await advance(1);
    expect(idlePauses()).toBe(1);
    await advance(rest - 10);
    expect(idlePlays()).toBe(1);
    await advance(10);
    expect(idlePlays()).toBe(2);
    // The pass ends facing front: rest again, then turn again, with no native loop.
    act(() => { fireEvent(idle, new Event("ended")); });
    await advance(rest - 10);
    expect(idlePlays()).toBe(2);
    await advance(10);
    expect(idlePlays()).toBe(3);
    expect(idle.currentTime).toBe(0);
    // Hiding the surface cancels a pending rest, so nothing plays in the background.
    act(() => { fireEvent(idle, new Event("ended")); });
    await setViewport(false);
    await advance(rest * 2);
    expect(idlePlays()).toBe(3);
  });

  it("never rests the other poses: they loop natively", async () => {
    const view = mount("thinking");
    setViewport(true);
    await advance();
    present(view.video("thinking"));
    await advance(2000);
    expect(pause.mock.calls.some(([video]) => video === view.video("thinking"))).toBe(false);
    expect(view.video("thinking").loop).toBe(true);
  });

  it("requests the visible pose first and warms the others one at a time in idle time", async () => {
    const view = mount();
    setViewport(true);
    await advance();
    const withSource = () => view.videos().filter(video => video.getAttribute("src")).map(video => video.dataset.onePresenceArtwork);
    expect(withSource()).toEqual(["connected"]);
    expect(view.video("connected").getAttribute("src")).toBe(onePresenceVideoSrc("connected"));
    for (let count = 2; count <= ONE_PRESENCE_STATES.length; count += 1) {
      // Each file must have data before the next one is requested.
      act(() => { view.videos().filter(video => video.getAttribute("src")).forEach(video => fireEvent(video, new Event("canplay"))); });
      await advance(300);
      expect(withSource()).toHaveLength(count);
    }
  });

  it("starts the incoming pose before showing it and keeps the outgoing pose moving through the fade", async () => {
    const view = mount();
    setViewport(true);
    await advance(minDwellMs);
    view.pose("thinking");
    await advance(1);
    expect(playing(view.video("thinking"))).toBe(true);
    // Not shown until it is really moving, and the outgoing pose has not stopped.
    expect(view.current()).toBe("connected");
    present(view.video("thinking"));
    await advance(1);
    expect(view.current()).toBe("thinking");
    expect(pause.mock.calls.some(([video]) => video === view.video("connected"))).toBe(false);
    await advance(fadeMs);
    expect(pause.mock.calls.some(([video]) => video === view.video("connected"))).toBe(true);
    expect(view.video("thinking").style.opacity).toBe("1");
  });

  it("shows a pose that never reports a frame after a short wait instead of staying on the old one", async () => {
    const view = mount();
    setViewport(true);
    await advance(minDwellMs);
    view.pose("working");
    await advance(posterWaitMs + minDwellMs);
    expect(view.current()).toBe("working");
  });

  it("plays connecting once over the resting pose, then hands back to it when the clip ends", async () => {
    const view = mount("connecting");
    setViewport(true);
    await advance(10);
    expect(view.video("connecting").loop).toBe(false);
    // The blank lead-in never shows: the resting pose is what is visible first.
    expect(view.current()).toBe("connected");
    present(view.video("connecting"));
    await advance(minDwellMs);
    expect(view.current()).toBe("connecting");
    expect(view.video("connecting").style.transition).toContain(`${connectingFadeInMs}ms`);
    act(() => { fireEvent(view.video("connecting"), new Event("ended")); });
    await advance(posterWaitMs + minDwellMs);
    expect(view.current()).toBe("connected");
    expect(view.video("connected").style.opacity).toBe("1");
  });

  it("floats the mascot: no tile behind it and the clips' white keyed to transparent", async () => {
    const view = mount();
    await advance();
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    // The surface paints no tile; the filter is the only thing that removes the white.
    expect(surface.className).not.toMatch(/\bbg-|rounded|mix-blend/);
    expect(surface.style.filter).toBe("url(#one-presence-white-key)");
    const filter = view.container.querySelector("filter#one-presence-white-key");
    expect(filter).not.toBeNull();
    expect(filter!.querySelector("feComposite")?.getAttribute("operator")).toBe("in");
  });

  it("shows the static reference image and no video under reduced motion", async () => {
    media.matches = true;
    const view = mount("thinking");
    setViewport(true);
    await advance();
    expect(view.videos()).toHaveLength(0);
    expect(view.container.querySelector("img")).not.toBeNull();
    view.pose("working");
    await advance();
    expect(view.current()).toBe("working");
    expect(view.videos()).toHaveLength(0);
    expect(play).not.toHaveBeenCalled();
  });

  it("pauses every layer while offscreen and resumes only the current pose", async () => {
    const view = mount("thinking");
    setViewport(true);
    await advance();
    expect(playing(view.video("thinking"))).toBe(true);
    setViewport(false);
    await advance();
    expect(pause.mock.calls.some(([video]) => video === view.video("thinking"))).toBe(true);
    play.mockClear();
    setViewport(true);
    await advance();
    expect(play.mock.calls.map(([video]) => (video as HTMLVideoElement).dataset.onePresenceArtwork)).toEqual(["thinking"]);
  });
});

describe("resolveOnePresenceState", () => {
  const idle = { drafting: false, answering: false, thinking: false };
  it("picks the broad state by priority and never from text", () => {
    expect(resolveOnePresenceState(idle)).toBe("connected");
    expect(resolveOnePresenceState({ ...idle, connecting: true })).toBe("connecting");
    expect(resolveOnePresenceState({ ...idle, connecting: true, waiting: true })).toBe("waiting");
    expect(resolveOnePresenceState({ ...idle, waiting: true, done: true })).toBe("answering");
    expect(resolveOnePresenceState({ ...idle, done: true, thinking: true })).toBe("thinking");
    expect(resolveOnePresenceState({ ...idle, thinking: true, answering: true })).toBe("answering");
    expect(resolveOnePresenceState({ ...idle, answering: true, drafting: true })).toBe("working");
    expect(resolveOnePresenceState({ ...idle, thinking: true, working: true })).toBe("working");
  });
});
