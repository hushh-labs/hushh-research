import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Activity, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OnePresenceAvatar,
  ONE_PRESENCE_STATES,
  resolveOnePresenceState,
  resolvePresenceAlphaFormat,
  type OnePresenceState,
} from "@/components/agent/one-presence-avatar";
import {
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_ONE_SHOT,
  ONE_PRESENCE_VIDEO,
  ONE_PRESENCE_WEBP_PASS_MS,
  onePresenceAlphaVideoSrc,
  onePresenceHevcAlphaVideoSrc,
  onePresencePosterSrc,
  onePresenceVp9AlphaVideoSrc,
  onePresenceWebpAlphaSrc,
} from "@/lib/motion/one-presence-motion";
import { ONE_PRESENCE_RESTING_STILL } from "@/lib/motion/one-presence-resting-still";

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

const loadWebp = vi.hoisted(() => vi.fn<(state: string) => Promise<Blob>>());
vi.mock("@/lib/motion/one-presence-motion", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/motion/one-presence-motion")>()),
  loadOnePresenceWebp: loadWebp,
}));

type ViewportCallback = (entries: Array<{ isIntersecting: boolean }>) => void;
const viewport = new Set<ViewportCallback>();
let media: EventTarget & { matches: boolean };
/** Every still file asked for, each loaded by hand. */
const requested: Array<{ url: string; load: () => void }> = [];
const play = vi.fn();
const pause = vi.fn();
const { fadeMs, connectingFadeInMs, posterWaitMs, minDwellMs } = ONE_PRESENCE_MOTION;

const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Mobile Safari/537.36";
const MAC_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
const HEADLESS_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/135.0.0.0 Safari/537.36";
const MAC_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";
const IOS_WKWEBVIEW_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";
const FIREFOX_UA =
  "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0";
const ANDROID_FIREFOX_UA = "Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0";
/** What Chrome on an Android tablet sends, and on a phone asked for the desktop site. */
const ANDROID_DESKTOP_SITE_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
const LEGACY_NO_VP9_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) LegacyBrowser/1.0";

beforeEach(() => {
  vi.useFakeTimers();
  lifecycle.state = "active";
  lifecycle.listeners.clear();
  viewport.clear();
  requested.length = 0;
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null;
    set src(url: string) { requested.push({ url, load: () => act(() => this.onload?.()) }); }
  });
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
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) =>
    /video\/webm.*vp0?9/i.test(type) ? "probably" : "",
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Tells the avatar whether it is on screen, without letting a frame pass. */
const reveal = (isIntersecting: boolean) => act(() => viewport.forEach(callback => callback([{ isIntersecting }])));
/** The same, followed by the two frames a clip waits for before it starts. */
const setViewport = (isIntersecting: boolean) => {
  reveal(isIntersecting);
  act(() => { vi.advanceTimersByTime(32); });
};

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
    still: () => view.container.querySelector<HTMLImageElement>("img[data-one-presence-still]")!,
    current: () => view.container.querySelector<HTMLElement>('[data-one-presence-layer="current"]')!.dataset.onePresenceArtwork,
  };
}

/** The first frame of a video reaches the screen (fallback when rVFC is absent). */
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
      // The clips that play once (the opening, the milestone, and the resting
      // pose that rests between its turns on its own timer) do not loop natively.
      expect(video.loop).toBe(![...ONE_PRESENCE_ONE_SHOT, "connected"].includes(video.dataset.onePresenceArtwork as OnePresenceState));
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
    // Longer than the one second it started at, and the turn itself is slower.
    expect(rest).toBe(1500);
    expect(ONE_PRESENCE_VIDEO.connected.rate).toBe(0.75);
    // First frame on screen: hold it, facing the person, before the first turn.
    expect(idlePlays()).toBe(1);
    expect(idle.playbackRate).toBe(0.75);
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

  it("never rests or slows the other poses: they loop natively at full speed", async () => {
    const view = mount("thinking");
    setViewport(true);
    await advance();
    present(view.video("thinking"));
    await advance(2000);
    expect(pause.mock.calls.some(([video]) => video === view.video("thinking"))).toBe(false);
    expect(view.video("thinking").loop).toBe(true);
    expect(view.video("thinking").playbackRate).toBe(1);
    expect(ONE_PRESENCE_VIDEO.milestone).toEqual({ stem: "milestone", loop: false, startSec: 0 });
  });

  it("opens on the still the bundle carries, and shows a clip only once it has a frame", async () => {
    const view = mount();
    // Before any effect, preference or file: the picture is already there.
    expect(view.still().getAttribute("src")).toMatch(/^data:image\/webp;base64,/);
    expect(view.still().getAttribute("src")).toBe(onePresencePosterSrc("connected"));
    expect(view.still().style.opacity).toBe("1");
    setViewport(true);
    await advance(1000);
    // No frame yet, however long it takes: the still stays over the empty clip.
    expect(view.still().style.opacity).toBe("1");
    expect(Number(view.still().style.zIndex)).toBeGreaterThan(Number(view.video("connected").style.zIndex));
    present(view.video("connected"));
    expect(view.still().style.opacity).toBe("0");
    expect(view.still().style.transition).toContain(`${fadeMs}ms`);
    // The clip was opaque all along, so the two never thin out together.
    expect(view.video("connected").style.opacity).toBe("1");
    expect(requested).toEqual([]);
  });

  it("keeps the transparent still at opacity 1 until requestVideoFrameCallback fires for the shown pose", async () => {
    const frameCallbacks = new Map<HTMLVideoElement, Map<number, VideoFrameRequestCallback>>();
    let nextCallbackId = 1;
    const originalRvfc = HTMLVideoElement.prototype.requestVideoFrameCallback;
    const originalCancelRvfc = HTMLVideoElement.prototype.cancelVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (
      this: HTMLVideoElement,
      callback: VideoFrameRequestCallback,
    ): number {
      const id = nextCallbackId++;
      let map = frameCallbacks.get(this);
      if (!map) {
        map = new Map();
        frameCallbacks.set(this, map);
      }
      map.set(id, callback);
      return id;
    };
    HTMLVideoElement.prototype.cancelVideoFrameCallback = function (
      this: HTMLVideoElement,
      id: number,
    ): void {
      frameCallbacks.get(this)?.delete(id);
    };

    try {
      const view = mount("connected");
      setViewport(true);
      await advance(500);
      const idle = view.video("connected");
      expect(frameCallbacks.get(idle)?.size).toBe(1);
      // With requestVideoFrameCallback available, plain timeupdate must not drop the still early.
      present(idle);
      expect(view.still().style.opacity).toBe("1");

      // Fire the registered video frame callback once the first real decoded frame paints.
      const pending = [...(frameCallbacks.get(idle)?.values() ?? [])];
      frameCallbacks.get(idle)?.clear();
      act(() => {
        pending.forEach((cb) => cb(performance.now(), {} as VideoFrameCallbackMetadata));
      });
      expect(view.still().style.opacity).toBe("0");
      expect(view.still().style.transition).toContain(`${fadeMs}ms`);
    } finally {
      HTMLVideoElement.prototype.requestVideoFrameCallback = originalRvfc;
      HTMLVideoElement.prototype.cancelVideoFrameCallback = originalCancelRvfc;
    }
  });

  it("holds a still over a pose whose clip is late, and swaps it only for a file that has loaded", async () => {
    const view = mount();
    setViewport(true);
    present(view.video("connected"));
    await advance(minDwellMs);
    view.pose("thinking");
    await advance(posterWaitMs);
    expect(view.current()).toBe("thinking");
    expect(view.still().style.opacity).toBe("1");
    expect(view.still().getAttribute("src")).toBe(onePresencePosterSrc("connected"));
    expect(requested.map(({ url }) => url)).toEqual(["/one-presence/poster/compact/thinking.png"]);
    requested[0]!.load();
    expect(view.still().getAttribute("src")).toBe("/one-presence/poster/compact/thinking.png");
    present(view.video("thinking"));
    expect(view.still().style.opacity).toBe("0");
  });

  it("requests the visible pose first and warms the others one at a time in idle time", async () => {
    const view = mount();
    setViewport(true);
    await advance();
    const withSource = () => view.videos().filter(video => video.getAttribute("src")).map(video => video.dataset.onePresenceArtwork);
    expect(withSource()).toEqual(["connected"]);
    expect(view.video("connected").getAttribute("src")).toBe(onePresenceVp9AlphaVideoSrc("connected"));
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

  it("keeps an incoming frame ready when the previous fade ends during the minimum dwell", async () => {
    const view = mount();
    setViewport(true);
    present(view.video("connected"));
    view.pose("thinking");
    present(view.video("thinking"));
    await advance(fadeMs - 1);
    view.pose("working");
    present(view.video("working"));
    await advance(1);
    expect(view.current()).toBe("thinking");
    await advance(minDwellMs);
    expect(view.current()).toBe("working");
    expect(view.still().style.opacity).toBe("0");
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
    present(view.video("connected"));
    await advance(10);
    expect(view.video("connecting").loop).toBe(false);
    // The opening clip fades in over the resting pose.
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

  it("gives the profile sheet the large still and the header the small one", async () => {
    const profile = render(<OnePresenceAvatar state="working" presentation="profile" />);
    await advance();
    expect(requested.map(({ url }) => url)).toEqual(["/one-presence/poster/working.png"]);
    requested[0]!.load();
    expect(profile.container.querySelector("img")!.getAttribute("src")).toBe("/one-presence/poster/working.png");
  });

  it("plays milestone once over whatever is showing, then hands back to the resting pose", async () => {
    const view = mount("answering");
    setViewport(true);
    present(view.video("answering"));
    await advance(minDwellMs);
    view.pose("milestone");
    await advance(1);
    expect(view.video("milestone").loop).toBe(false);
    // Not shown until it is really moving; the answering pose keeps playing under it.
    expect(view.current()).toBe("answering");
    present(view.video("milestone"));
    await advance(1);
    expect(view.current()).toBe("milestone");
    // The clip has a full first frame, so it uses the ordinary crossfade.
    expect(view.video("milestone").style.transition).toContain(`${fadeMs}ms`);
    act(() => { fireEvent(view.video("milestone"), new Event("ended")); });
    await advance(posterWaitMs + minDwellMs);
    expect(view.current()).toBe("connected");
    // Still reporting milestone: it does not replay.
    await advance(5000);
    expect(view.current()).toBe("connected");
    expect(play.mock.calls.filter(([video]) => video === view.video("milestone"))).toHaveLength(1);
    // Reporting it again later is a new moment and plays again.
    view.pose("connected");
    await advance(minDwellMs);
    view.pose("milestone");
    await advance(1);
    present(view.video("milestone"));
    await advance(1);
    expect(view.current()).toBe("milestone");
  });

  it("falls back to answering when the milestone clip cannot be loaded, with no error and no blank box", async () => {
    const view = mount();
    setViewport(true);
    await advance(minDwellMs);
    view.pose("milestone");
    await advance(1);
    act(() => { fireEvent(view.video("milestone"), new Event("error")); });
    await advance(posterWaitMs + minDwellMs);
    expect(view.current()).toBe("answering");
    expect(view.video("answering").style.opacity).toBe("1");
    expect(view.container.querySelectorAll("video")).toHaveLength(ONE_PRESENCE_STATES.length);
    // Leaving the moment returns to the resting pose.
    view.pose("connected");
    await advance(posterWaitMs + minDwellMs);
    expect(view.current()).toBe("connected");
  });

  it("never drops the transparent still to a blank box on video errors, and falls back to still-only if all poses fail", async () => {
    const view = mount("connected");
    setViewport(true);
    await advance();
    const idle = view.video("connected");
    present(idle);
    expect(view.still().style.opacity).toBe("0");

    // If the active clip errors, the transparent still returns immediately to cover it.
    act(() => { fireEvent(idle, new Event("error")); });
    expect(view.still().style.opacity).toBe("1");
    expect(view.still().style.transition).toBe("none");
    expect(idle.style.opacity).toBe("0");
    expect(idle.style.transition).toBe("none");

    // If every pose fails to decode, tear down all video elements and switch cleanly to still-only mode.
    for (const pose of ONE_PRESENCE_STATES) {
      if (pose === "connected") continue;
      view.pose(pose);
      await advance(1);
      const layer = view.container.querySelector<HTMLVideoElement>(`video[data-one-presence-artwork="${pose}"]`);
      if (layer) act(() => { fireEvent(layer, new Event("error")); });
    }
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    expect(surface.dataset.onePresenceAlpha).toBe("still");
    expect(view.videos()).toHaveLength(0);
    expect(view.still()).toBeTruthy();
    expect(view.still().style.opacity).toBe("");
  });

  it("uses native VP9-with-Alpha WebM without SVG white-key filter or bg-white on desktop Chrome and Firefox", async () => {
    const vp9Capable = (mime: string) => (/video\/webm.*vp0?9/i.test(mime) ? "probably" : "");
    for (const userAgent of [MAC_CHROME_UA, HEADLESS_CHROME_UA, FIREFOX_UA, ANDROID_DESKTOP_SITE_UA]) {
      expect(resolvePresenceAlphaFormat({ userAgent, maxTouchPoints: 0, canPlayType: vp9Capable })).toBe("vp9");
    }
    expect(
      resolvePresenceAlphaFormat({
        userAgent: MAC_CHROME_UA,
        maxTouchPoints: 0,
        canPlayType: (mime) => (mime === 'video/webm; codecs="vp09.00.10.08"' ? "maybe" : ""),
      }),
    ).toBe("vp9");

    const view = mount("connected");
    setViewport(true);
    await advance();
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    expect(surface.className).not.toMatch(/\bbg-|rounded|mix-blend/);
    expect(surface.dataset.onePresenceAlpha).toBe("vp9");
    expect(surface.style.filter).toBe("");
    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.container.querySelector("filter")).toBeNull();
    const video = view.video("connected");
    expect(video.getAttribute("src")).toBe(onePresenceVp9AlphaVideoSrc("connected"));
    expect(video.getAttribute("src")).toBe("/one-presence/video/alpha/idle.webm");
    expect(loadWebp).not.toHaveBeenCalled();
    for (const layer of view.videos()) {
      expect(layer.className).toContain("bg-transparent");
      expect(layer.className).not.toContain("bg-white");
    }
  });

  it("uses native HEVC-with-Alpha MOV without SVG filter or bg-white on iOS WKWebView and Safari", async () => {
    const vp9Capable = (mime: string) => (/video\/webm.*vp0?9/i.test(mime) ? "probably" : "");
    expect(resolvePresenceAlphaFormat({ userAgent: IOS_WKWEBVIEW_UA, maxTouchPoints: 5, canPlayType: vp9Capable })).toBe("hevc");
    expect(resolvePresenceAlphaFormat({ userAgent: MAC_SAFARI_UA, maxTouchPoints: 0, canPlayType: vp9Capable })).toBe("hevc");
    expect(resolvePresenceAlphaFormat({ userAgent: IPAD_DESKTOP_UA, maxTouchPoints: 5, canPlayType: vp9Capable })).toBe("hevc");
    expect(resolvePresenceAlphaFormat({ capacitorPlatform: "ios", userAgent: ANDROID_CHROME_UA, canPlayType: vp9Capable })).toBe("hevc");

    vi.stubGlobal("Capacitor", { getPlatform: () => "ios" });
    const view = mount("connected");
    setViewport(true);
    await advance();
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    expect(surface.dataset.onePresenceAlpha).toBe("hevc");
    expect(surface.style.filter).toBe("");
    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.container.querySelector("filter")).toBeNull();
    const video = view.video("connected");
    expect(video.getAttribute("src")).toBe(onePresenceHevcAlphaVideoSrc("connected"));
    expect(video.getAttribute("src")).toBe(onePresenceAlphaVideoSrc("connected", "hevc"));
    expect(video.getAttribute("src")).toBe("/one-presence/video/alpha/idle.mov");
    for (const layer of view.videos()) {
      expect(layer.className).toContain("bg-transparent");
      expect(layer.className).not.toContain("bg-white");
    }
  });

  it("falls back to transparent stills with zero video tags on unsupported non-Apple engines", async () => {
    expect(
      resolvePresenceAlphaFormat({
        userAgent: LEGACY_NO_VP9_UA,
        maxTouchPoints: 0,
        canPlayType: () => "",
      }),
    ).toBe("still");

    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const view = mount("thinking");
    setViewport(true);
    await advance();
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    expect(surface.dataset.onePresenceAlpha).toBe("still");
    expect(surface.style.filter).toBe("");
    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.videos()).toHaveLength(0);
    expect(play).not.toHaveBeenCalled();
    expect(view.current()).toBe("thinking");
    expect(view.still().getAttribute("src")).toBe(onePresencePosterSrc("connected"));
    requested.at(-1)!.load();
    expect(view.still().getAttribute("src")).toBe("/one-presence/poster/compact/thinking.png");

    view.pose("working");
    await advance();
    expect(view.videos()).toHaveLength(0);
    expect(view.current()).toBe("working");
    requested.at(-1)!.load();
    expect(view.still().getAttribute("src")).toBe("/one-presence/poster/compact/working.png");
  });

  it("shows the pre-keyed transparent reference image and no video under reduced motion", async () => {
    media.matches = true;
    const view = mount("thinking");
    setViewport(true);
    await advance();
    expect(view.videos()).toHaveLength(0);
    const surface = view.container.querySelector<HTMLElement>("[data-one-presence-state]")!;
    expect(surface.dataset.onePresenceAlpha).toBe("still");
    // The still is the first frame of the pose's own clip, pre-keyed to RGBA transparency.
    const still = () => view.still().getAttribute("src");
    const load = () => requested.at(-1)!.load();
    // The resting pose stands in until the pose's own file has loaded.
    expect(still()).toBe(onePresencePosterSrc("connected"));
    load();
    expect(still()).toBe("/one-presence/poster/compact/thinking.png");
    expect(surface.style.filter).toBe("");
    view.pose("working");
    await advance();
    expect(view.current()).toBe("working");
    load();
    expect(still()).toBe("/one-presence/poster/compact/working.png");
    // Milestone has no still of its own; waiting and connecting share the resting pose.
    view.pose("milestone");
    await advance();
    load();
    expect(still()).toBe("/one-presence/poster/compact/answering.png");
    view.pose("waiting");
    await advance();
    expect(still()).toBe(onePresencePosterSrc("connected"));
    expect(view.videos()).toHaveLength(0);
    expect(play).not.toHaveBeenCalled();
  });

  it("pauses a retained tab without a viewport event and resumes the same video on reveal", async () => {
    const tab = (mode: "visible" | "hidden") => (
      <Activity mode={mode}><OnePresenceAvatar state="thinking" /></Activity>
    );
    const view = render(tab("visible"));
    const current = () => view.container.querySelector<HTMLVideoElement>(
      'video[data-one-presence-artwork="thinking"]',
    )!;
    setViewport(true);
    await advance();
    const video = current();
    expect(playing(video)).toBe(true);

    pause.mockClear();
    play.mockClear();
    view.rerender(tab("hidden"));
    await advance();
    expect(current()).toBe(video);
    expect(pause).toHaveBeenCalledWith(video);
    expect(play).not.toHaveBeenCalled();

    view.rerender(tab("visible"));
    setViewport(true);
    await advance();
    expect(current()).toBe(video);
    expect(playing(video)).toBe(true);
  });

  it("comes back on the frame it left, and starts only after the arrival is painted", async () => {
    const tab = (mode: "visible" | "hidden") => (
      <Activity mode={mode}><OnePresenceAvatar state="thinking" /></Activity>
    );
    const view = render(tab("visible"));
    setViewport(true);
    const video = view.container.querySelector<HTMLVideoElement>('video[data-one-presence-artwork="thinking"]')!;
    present(video);
    video.currentTime = 1.4;
    const seek = vi.spyOn(video, "currentTime", "set");
    const leaveAndReturn = [
      () => { view.rerender(tab("hidden")); view.rerender(tab("visible")); reveal(true); },
      () => {
        for (const state of ["inactive", "active"]) {
          lifecycle.state = state;
          act(() => lifecycle.listeners.forEach(listener => listener()));
        }
      },
    ];
    for (const move of leaveAndReturn) {
      play.mockClear();
      move();
      // The arrival frame: the last frame is on screen and nothing touches the clip.
      expect(view.container.querySelector<HTMLElement>("[data-one-presence-still]")!.style.opacity).toBe("0");
      expect(play).not.toHaveBeenCalled();
      await advance(32);
      expect(play.mock.calls).toEqual([[video]]);
      expect(seek).not.toHaveBeenCalled();
      expect(video.currentTime).toBe(1.4);
    }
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

describe("One mascot on Android", () => {
  /** The pose each live address was made for, in the order they were made. */
  const addresses: Array<{ url: string; pose: string; live: boolean }> = [];
  const decodes: Array<{ url: string; settle: (ok: boolean) => Promise<void> }> = [];

  beforeEach(() => {
    addresses.length = 0;
    decodes.length = 0;
    vi.stubGlobal("Capacitor", { getPlatform: () => "android" });
    loadWebp.mockReset().mockImplementation(async (pose) => new Blob([pose], { type: "image/webp" }));
    const poseOf = new Map<Blob, string>();
    const load = loadWebp.getMockImplementation()!;
    loadWebp.mockImplementation(async (pose) => {
      const blob = await load(pose);
      poseOf.set(blob, pose);
      return blob;
    });
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => {
        const url = `blob:one/${addresses.length}`;
        addresses.push({ url, pose: poseOf.get(blob)!, live: true });
        return url;
      },
      revokeObjectURL: (url: string) => { addresses.find(entry => entry.url === url)!.live = false; },
    }));
    HTMLImageElement.prototype.decode = function (this: HTMLImageElement) {
      const url = this.getAttribute("src")!;
      return new Promise<void>((resolve, reject) => {
        decodes.push({
          url,
          settle: (ok) => act(async () => { if (ok) resolve(); else reject(new Error("EncodingError")); }),
        });
      });
    };
  });
  afterEach(() => { Reflect.deleteProperty(HTMLImageElement.prototype, "decode"); });

  function mountAndroid(initial: OnePresenceState = "connected") {
    const view = mount(initial);
    const image = (pose: OnePresenceState) =>
      view.container.querySelector<HTMLImageElement>(`img[data-one-presence-artwork="${pose}"]`)!;
    const src = (pose: OnePresenceState) => image(pose).getAttribute("src");
    return {
      ...view,
      image,
      src,
      images: () => [...view.container.querySelectorAll<HTMLImageElement>("img[data-one-presence-artwork]")],
      /** The first frame of the pose's current play is decoded, then painted. */
      show: async (pose: OnePresenceState) => {
        await decodes.find(({ url }) => url === src(pose))!.settle(true);
        await advance(32);
      },
      holding: () => ONE_PRESENCE_STATES.filter(pose => src(pose) !== null),
    };
  }

  /** Every file arrives, one after the other: each needs its own render. */
  const warmAll = async () => {
    for (let index = 0; index < ONE_PRESENCE_STATES.length; index += 1) await advance(300);
  };

  it("is chosen for the app and for Android browsers, whatever VP9 support they report", () => {
    for (const canPlayType of [() => "probably", () => ""]) {
      expect(resolvePresenceAlphaFormat({ capacitorPlatform: "android", userAgent: ANDROID_CHROME_UA, canPlayType })).toBe("webp");
      expect(resolvePresenceAlphaFormat({ capacitorPlatform: "web", userAgent: ANDROID_CHROME_UA, maxTouchPoints: 5, canPlayType })).toBe("webp");
      expect(resolvePresenceAlphaFormat({ userAgent: ANDROID_FIREFOX_UA, maxTouchPoints: 5, canPlayType })).toBe("webp");
      expect(resolvePresenceAlphaFormat({ userAgent: ANDROID_DESKTOP_SITE_UA, maxTouchPoints: 5, canPlayType })).toBe("webp");
    }
  });

  it("plays images and no video, and keeps the still until a frame has been painted", async () => {
    const view = mountAndroid();
    setViewport(true);
    await advance(1000);
    expect(view.container.querySelector<HTMLElement>("[data-one-presence-state]")!.dataset.onePresenceAlpha).toBe("webp");
    expect(view.videos()).toHaveLength(0);
    expect(view.images().map(image => image.dataset.onePresenceArtwork)).toEqual([...ONE_PRESENCE_STATES]);
    expect(view.src("connected")).toMatch(/^blob:/);
    expect(view.still().style.opacity).toBe("1");
    await decodes.find(({ url }) => url === view.src("connected"))!.settle(true);
    // Decoded, but not on screen yet.
    expect(view.still().style.opacity).toBe("1");
    await advance(32);
    expect(view.still().style.opacity).toBe("0");
    expect(view.still().style.transition).toContain(`${fadeMs}ms`);
    expect(view.image("connected").style.opacity).toBe("1");
  });

  it("asks for the visible pose first and warms the others, but only the visible one holds a picture", async () => {
    const view = mountAndroid();
    setViewport(true);
    expect(loadWebp.mock.calls.every(([pose]) => pose === "connected")).toBe(true);
    await warmAll();
    expect(new Set(loadWebp.mock.calls.map(([pose]) => pose))).toEqual(new Set(ONE_PRESENCE_STATES));
    expect(view.holding()).toEqual(["connected"]);
    expect(addresses.filter(({ live }) => live)).toHaveLength(1);
  });

  it("starts the incoming pose before showing it, and empties the outgoing one after the fade", async () => {
    const view = mountAndroid();
    setViewport(true);
    await warmAll();
    await view.show("connected");
    const mounted = view.images();
    view.pose("thinking");
    await advance(1);
    expect(view.current()).toBe("connected");
    expect(view.holding()).toEqual(["connected", "thinking"]);
    await view.show("thinking");
    expect(view.current()).toBe("thinking");
    expect(view.holding()).toEqual(["connected", "thinking"]);
    expect(view.still().style.opacity).toBe("0");
    await advance(fadeMs);
    expect(view.holding()).toEqual(["thinking"]);
    // A loop has no end to report.
    await advance(20_000);
    expect(view.current()).toBe("thinking");
    view.images().forEach((image, index) => expect(image).toBe(mounted[index]));
  });

  it("plays each one-shot for the length of its file, then rests, and starts over on its next use", async () => {
    for (const pose of ONE_PRESENCE_ONE_SHOT) {
      const view = mountAndroid();
      setViewport(true);
      await warmAll();
      await view.show("connected");
      view.pose(pose);
      await advance(1);
      await view.show(pose);
      expect(view.current()).toBe(pose);
      const first = view.src(pose);
      await advance(ONE_PRESENCE_WEBP_PASS_MS[pose]! - 40);
      expect(view.current()).toBe(pose);
      await advance(40);
      await view.show("connected");
      expect(view.current()).toBe("connected");
      // Still reported: it does not replay.
      await advance(5000);
      expect(view.holding()).toEqual(["connected"]);
      view.pose("connected");
      await advance(minDwellMs);
      view.pose(pose);
      await advance(1);
      // A new address is what makes the browser begin at the first frame.
      expect(view.src(pose)).toMatch(/^blob:/);
      expect(view.src(pose)).not.toBe(first);
      expect(addresses.find(({ url }) => url === first)!.live).toBe(false);
      view.unmount();
    }
    expect(addresses.some(({ live }) => live)).toBe(false);
  });

  it("counts a one-shot from when it is shown, not from when it was ready underneath", async () => {
    const view = mountAndroid("thinking");
    setViewport(true);
    await warmAll();
    await view.show("thinking");
    view.pose("answering");
    await advance(1);
    await view.show("answering");
    // Ready inside the minimum dwell of the pose before it.
    view.pose("milestone");
    await advance(1);
    await view.show("milestone");
    expect(view.current()).toBe("answering");
    await advance(minDwellMs);
    expect(view.current()).toBe("milestone");
    await advance(ONE_PRESENCE_WEBP_PASS_MS.milestone! - minDwellMs);
    expect(view.current()).toBe("milestone");
    await advance(minDwellMs);
    await advance(posterWaitMs);
    expect(view.current()).toBe("connected");
  });

  it("empties every layer offscreen, in the background and in a hidden tab, with the still back at once", async () => {
    const setLifecycle = (state: string) => {
      lifecycle.state = state;
      act(() => lifecycle.listeners.forEach(listener => listener()));
    };
    const moves = [
      [() => reveal(false), () => reveal(true)],
      [() => setLifecycle("inactive"), () => setLifecycle("active")],
    ] as const;
    const view = mountAndroid("thinking");
    setViewport(true);
    await advance();
    await view.show("thinking");
    for (const [leave, comeBack] of moves) {
      leave();
      expect(view.holding()).toEqual([]);
      expect(view.still().style.opacity).toBe("1");
      expect(view.still().style.transition).toBe("none");
      const made = addresses.length;
      await advance(5000);
      expect(addresses).toHaveLength(made);
      comeBack();
      // The arrival frame: the still, and no decode.
      expect(view.holding()).toEqual([]);
      expect(view.still().style.opacity).toBe("1");
      await advance(32);
      expect(view.holding()).toEqual(["thinking"]);
      // The new play has not painted yet, so the still may not leave early.
      expect(view.still().style.opacity).toBe("1");
      await view.show("thinking");
      expect(view.still().style.opacity).toBe("0");
    }
  });

  it("comes back from a hidden tab on the still, then plays again", async () => {
    const tab = (mode: "visible" | "hidden") => (
      <Activity mode={mode}><OnePresenceAvatar state="thinking" /></Activity>
    );
    const view = render(tab("visible"));
    const image = () => view.container.querySelector<HTMLImageElement>('img[data-one-presence-artwork="thinking"]')!;
    const still = () => view.container.querySelector<HTMLImageElement>("img[data-one-presence-still]")!;
    setViewport(true);
    await advance();
    await decodes.at(-1)!.settle(true);
    await advance(32);
    expect(still().style.opacity).toBe("0");
    view.rerender(tab("hidden"));
    await advance();
    expect(image().getAttribute("src")).toBeNull();
    view.rerender(tab("visible"));
    expect(still().style.opacity).toBe("1");
    setViewport(true);
    await advance();
    expect(image().getAttribute("src")).toMatch(/^blob:/);
    expect(still().style.opacity).toBe("1");
  });

  it("falls back when a file is missing or cannot be decoded, and to stills alone when all fail", async () => {
    const load = loadWebp.getMockImplementation()!;
    loadWebp.mockImplementation(async (pose) => {
      if (pose === "milestone") throw new Error("404");
      return load(pose);
    });
    const view = mountAndroid();
    setViewport(true);
    await warmAll();
    await view.show("connected");
    view.pose("milestone");
    await advance(1);
    await view.show("answering");
    expect(view.current()).toBe("answering");
    view.unmount();

    const broken = mountAndroid();
    setViewport(true);
    await warmAll();
    for (const pose of ONE_PRESENCE_STATES.filter(pose => pose !== "milestone")) {
      broken.pose(pose);
      await advance(posterWaitMs + minDwellMs);
      expect(broken.still().style.opacity).toBe("1");
      await decodes.find(({ url }) => url === broken.src(pose))!.settle(false);
      await advance(1);
    }
    expect(broken.images()).toHaveLength(0);
    expect(broken.container.querySelector<HTMLElement>("[data-one-presence-state]")!.dataset.onePresenceAlpha).toBe("still");
    expect(broken.still().style.opacity).toBe("");
  });

  it("requests nothing under reduced motion", async () => {
    media.matches = true;
    const view = mountAndroid("thinking");
    setViewport(true);
    await advance(5000);
    expect(view.images().filter(image => image !== view.still())).toHaveLength(0);
    expect(loadWebp).not.toHaveBeenCalled();
  });

  it("requests each file once for every avatar, and asks again only after a failure", async () => {
    const actual = await vi.importActual<typeof import("@/lib/motion/one-presence-motion")>("@/lib/motion/one-presence-motion");
    const answer = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValue({ ok: true, blob: async () => new Blob(["clip"]) });
    vi.stubGlobal("fetch", answer);
    await expect(actual.loadOnePresenceWebp("waiting")).rejects.toThrow("404");
    const [first, second] = await Promise.all([actual.loadOnePresenceWebp("waiting"), actual.loadOnePresenceWebp("waiting")]);
    expect(first).toBe(second);
    expect(answer.mock.calls).toEqual([["/one-presence/video/alpha/waiting.webp"], ["/one-presence/video/alpha/waiting.webp"]]);
  });
});

describe("One presence native-alpha asset contract", () => {
  const publicRoot = path.resolve(process.cwd(), "public");

  it("ships all 7 HEVC .mov and 7 VP9 .webm alpha clips", () => {
    for (const pose of ONE_PRESENCE_STATES) {
      const movPath = path.join(publicRoot, onePresenceHevcAlphaVideoSrc(pose).replace(/^\//, ""));
      const webmPath = path.join(publicRoot, onePresenceVp9AlphaVideoSrc(pose).replace(/^\//, ""));
      expect(fs.existsSync(movPath), `missing HEVC alpha clip for ${pose}: ${movPath}`).toBe(true);
      expect(fs.existsSync(webmPath), `missing VP9 alpha clip for ${pose}: ${webmPath}`).toBe(true);
      expect(fs.statSync(movPath).size).toBeGreaterThan(0);
      expect(fs.statSync(webmPath).size).toBeGreaterThan(0);
      expect(onePresenceAlphaVideoSrc(pose, "hevc")).toBe(onePresenceHevcAlphaVideoSrc(pose));
      expect(onePresenceAlphaVideoSrc(pose, "vp9")).toBe(onePresenceVp9AlphaVideoSrc(pose));
    }
  });

  it("ships 7 animated WebP clips with alpha, timed like the videos and lighter than them", () => {
    let webpBytes = 0;
    let webmBytes = 0;
    for (const pose of ONE_PRESENCE_STATES) {
      const bytes = fs.readFileSync(path.join(publicRoot, onePresenceWebpAlphaSrc(pose)));
      webpBytes += bytes.length;
      webmBytes += fs.statSync(path.join(publicRoot, onePresenceVp9AlphaVideoSrc(pose))).size;
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(bytes.subarray(8, 16).toString("ascii")).toBe("WEBPVP8X");
      // Alpha (0x10) and animation (0x02).
      expect(bytes[20]! & 0x12).toBe(0x12);
      const durations: number[] = [];
      let loops: number | undefined;
      for (let at = 12; at < bytes.length;) {
        const id = bytes.subarray(at, at + 4).toString("ascii");
        const size = bytes.readUInt32LE(at + 4);
        if (id === "ANIM") loops = bytes.readUInt16LE(at + 12);
        if (id === "ANMF") {
          durations.push(bytes.readUIntLE(at + 20, 3));
          expect(bytes.subarray(at + 24, at + 28).toString("ascii"), `${pose} frame without alpha`).toBe("ALPH");
        }
        at += 8 + size + (size % 2);
      }
      const { restSec = 0, rate = 1 } = ONE_PRESENCE_VIDEO[pose];
      const clipMs = pose === "milestone" ? 2000 : 3000;
      expect(durations.reduce((sum, ms) => sum + ms, 0), pose).toBe(restSec * 1000 + clipMs / rate);
      if (restSec) expect(durations[0]).toBeGreaterThanOrEqual(restSec * 1000);
      // Browsers slow a frame of 10 ms or less down to 100 ms.
      expect(Math.min(...durations)).toBeGreaterThan(10);
      const once = ONE_PRESENCE_ONE_SHOT.includes(pose);
      expect(loops, pose).toBe(once ? 1 : 0);
      expect(ONE_PRESENCE_WEBP_PASS_MS[pose]).toBe(once ? clipMs : undefined);
    }
    expect(webpBytes).toBeLessThan(webmBytes * 0.8);
  });

  it("ships true RGBA transparent PNG posters and an alpha WebP resting still", () => {
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const pose of ONE_PRESENCE_STATES) {
      for (const rel of [
        `one-presence/poster/${pose}.png`,
        `one-presence/poster/compact/${pose}.png`,
      ]) {
        const full = path.join(publicRoot, rel);
        expect(fs.existsSync(full), `missing poster ${rel}`).toBe(true);
        const bytes = fs.readFileSync(full);
        expect(bytes.subarray(0, 8).equals(pngSignature)).toBe(true);
        // PNG IHDR byte 25 is colorType: 6 = truecolor with alpha (RGBA).
        expect(bytes[25], `${rel} must be RGBA (colorType 6)`).toBe(6);
      }
    }

    const match = /^data:image\/webp;base64,(.+)$/.exec(ONE_PRESENCE_RESTING_STILL);
    expect(match).not.toBeNull();
    const webp = Buffer.from(match![1]!, "base64");
    expect(webp.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(webp.subarray(8, 16).toString("ascii")).toBe("WEBPVP8X");
    // VP8X feature flags byte (offset 20): bit 4 (0x10) indicates alpha chunk present.
    expect(webp[20]! & 0x10).toBe(0x10);
    expect(webp.includes(Buffer.from("ALPH"))).toBe(true);
  });
});

describe("resolveOnePresenceState", () => {
  const idle = { drafting: false, answering: false, thinking: false };
  it("picks the broad state by priority and never from text", () => {
    expect(resolveOnePresenceState(idle)).toBe("connected");
    expect(resolveOnePresenceState({ ...idle, connecting: true })).toBe("connecting");
    expect(resolveOnePresenceState({ ...idle, connecting: true, waiting: true })).toBe("waiting");
    expect(resolveOnePresenceState({ ...idle, waiting: true, done: true })).toBe("answering");
    // Milestone is a rare moment: it yields to anything still running, and wins
    // over the ordinary Done pose and the quiet ones.
    expect(resolveOnePresenceState({ ...idle, milestone: true })).toBe("milestone");
    expect(resolveOnePresenceState({ ...idle, milestone: true, done: true, waiting: true, connecting: true })).toBe("milestone");
    expect(resolveOnePresenceState({ ...idle, milestone: true, thinking: true })).toBe("thinking");
    expect(resolveOnePresenceState({ ...idle, milestone: true, working: true })).toBe("working");
    expect(resolveOnePresenceState({ ...idle, milestone: true, answering: true })).toBe("answering");
    expect(resolveOnePresenceState({ ...idle, done: true, thinking: true })).toBe("thinking");
    expect(resolveOnePresenceState({ ...idle, thinking: true, answering: true })).toBe("answering");
    expect(resolveOnePresenceState({ ...idle, answering: true, drafting: true })).toBe("working");
    expect(resolveOnePresenceState({ ...idle, thinking: true, working: true })).toBe("working");
  });
});
