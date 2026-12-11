import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OnePresenceState } from "@/components/agent/one-presence-avatar";
import { onePresenceFallback } from "@/components/agent/one-presence-fallback.generated";
import {
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_STATES,
} from "@/lib/motion/one-presence-motion";

type RiveOptions = {
  canvas: HTMLCanvasElement;
  buffer: ArrayBuffer;
  enableRiveAssetCDN: boolean;
  onLoad: () => void;
  onLoadError: () => void;
};

const runtime = vi.hoisted(() => ({
  instances: [] as Array<{
    options: RiveOptions;
    play: ReturnType<typeof vi.fn>;
    stopRendering: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    resizeDrawingSurfaceToCanvas: ReturnType<typeof vi.fn>;
  }>,
  ready: vi.fn(),
}));
vi.mock("@rive-app/canvas", () => ({
  RuntimeLoader: {
    setWasmUrl: vi.fn(), setWasmFallbackUrl: vi.fn(), setWasmBinary: vi.fn(), awaitInstance: runtime.ready,
  },
  Fit: { Contain: "contain" }, Alignment: { Center: "center" },
  Layout: class {},
  Rive: class {
    play = vi.fn();
    pause = vi.fn();
    cleanup = vi.fn();
    stopRendering = vi.fn();
    resizeToCanvas = vi.fn();
    resizeDrawingSurfaceToCanvas = vi.fn(() => {
      this.options.canvas.width = 44;
      this.options.canvas.height = 44;
    });
    constructor(public options: RiveOptions) { runtime.instances.push(this); }
  },
}));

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
let presence: typeof import("@/components/agent/one-presence-avatar");
const fetchAsset = vi.fn();
const decode = vi.fn();
const pixels = vi.fn();
const fadeMs = 180;
const minDwellMs = 320;
const originalDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");

beforeEach(async () => {
  vi.resetModules();
  presence = await import("@/components/agent/one-presence-avatar");
  vi.useFakeTimers();
  runtime.instances.length = 0;
  runtime.ready.mockReset().mockResolvedValue(undefined);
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
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  fetchAsset.mockReset().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
  vi.stubGlobal("fetch", fetchAsset);
  decode.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode });
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(320);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 44, height: 44 } as DOMRect);
  pixels.mockReset().mockReturnValue({ data: new Uint8ClampedArray([0, 0, 0, 255]) });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    clearRect: vi.fn(), drawImage: vi.fn(), getImageData: pixels,
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalDecode) Object.defineProperty(HTMLImageElement.prototype, "decode", originalDecode);
  else Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
});

const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setViewport = (isIntersecting: boolean) => act(() => viewport.forEach(callback => callback([{ isIntersecting }])));
const setMotion = (reduced: boolean) => act(() => {
  media.matches = reduced;
  media.dispatchEvent(new Event("change"));
});
const setLifecycle = (state: string) => act(() => {
  lifecycle.state = state;
  lifecycle.listeners.forEach(listener => listener());
});

function mount(initial: OnePresenceState = "connected", profile = false) {
  const { OnePresenceAvatar } = presence;
  const element = (state: OnePresenceState) => (
    <StrictMode><OnePresenceAvatar state={state} presentation={profile ? "profile" : "compact"} /></StrictMode>
  );
  const view = render(element(initial));
  const layer = () => view.container.querySelector<HTMLElement>('[data-one-presence-layer="current"]')!;
  return {
    ...view,
    pose: (state: OnePresenceState) => view.rerender(element(state)),
    layer,
    canvas: () => layer().querySelector("canvas")!,
    poster: () => layer().querySelector("img")!,
    fallback: () => layer().querySelector<HTMLElement>("[data-one-presence-fallback]")!,
  };
}

async function paint(index: number) {
  const instance = runtime.instances[index]!;
  act(() => instance.options.onLoad());
  await advance(32);
  return instance;
}

describe("One mascot", () => {
  it("paints the cold compact asset and reuses it on remount", async () => {
    const first = mount();
    setViewport(true);
    await advance();
    expect(first.poster()).toBeVisible();
    expect(first.canvas()).not.toBeVisible();
    expect(runtime.instances).toHaveLength(1);
    const instance = runtime.instances[0]!;
    expect(instance.options.enableRiveAssetCDN).toBe(false);
    act(() => instance.options.onLoad());
    expect(instance.play).not.toHaveBeenCalled();
    await advance(32);
    expect(first.canvas()).toBeVisible();
    expect(instance.resizeDrawingSurfaceToCanvas).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(instance.cleanup).toHaveBeenCalledOnce();

    const next = mount();
    setViewport(true);
    await advance();
    await paint(1);
    expect(next.canvas()).toBeVisible();
    // StrictMode mounts each layer twice in development; the first request is aborted.
    expect([...new Set(fetchAsset.mock.calls.map(([url]) => url))]).toEqual([
      "/one-presence/compact/connected.riv", "/one-presence/rive.wasm",
    ]);
  });

  // Each warmed pose is created after the previous one painted, in this order.
  async function warmAllFrom(first: number) {
    for (let index = first; index <= 3; index++) {
      await advance(300);
      await paint(index);
    }
  }
  const pose = (container: HTMLElement, name: OnePresenceState) =>
    container.querySelector<HTMLElement>(`[data-one-presence-artwork="${name}"]`)!;

  it("warms the other compact poses one at a time and parks them on their first frame", async () => {
    const avatar = mount();
    setViewport(true);
    await advance();
    const idle = await paint(0);
    expect(runtime.instances).toHaveLength(1);
    await advance(300);
    expect(runtime.instances).toHaveLength(2);
    // The next pose waits for the previous one to paint.
    await advance(2000);
    expect(runtime.instances).toHaveLength(2);
    await paint(1);
    await warmAllFrom(2);
    expect(runtime.instances).toHaveLength(4);
    for (const parked of runtime.instances.slice(1)) {
      expect(parked.play).toHaveBeenCalledOnce();
      expect(parked.pause).toHaveBeenCalled();
      expect(parked.stopRendering).toHaveBeenCalled();
    }
    expect(idle.pause).not.toHaveBeenCalled();
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(avatar.container.querySelectorAll("canvas")).toHaveLength(4);
    // StrictMode mounts each layer twice in development; the first request is aborted.
    expect([...new Set(fetchAsset.mock.calls.map(([url]) => url))]).toEqual([
      "/one-presence/compact/connected.riv", "/one-presence/rive.wasm",
      "/one-presence/compact/thinking.riv", "/one-presence/compact/working.riv", "/one-presence/compact/answering.riv",
    ]);
  });

  it("changes pose between running animations without loading or freezing anything", async () => {
    const avatar = mount();
    setViewport(true);
    await advance();
    const idle = await paint(0);
    await warmAllFrom(1);
    const loaded = runtime.instances.length;
    const requests = fetchAsset.mock.calls.length;
    const [, thinking] = runtime.instances;

    avatar.pose("thinking");
    // The new pose is current in the same turn of the event loop: no poster
    // wait, no new instance, no request.
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "thinking");
    expect(avatar.layer()).toHaveStyle({ opacity: 1 });
    expect(pose(avatar.container, "connected")).toHaveStyle({ opacity: 0 });
    expect(thinking!.play).toHaveBeenCalledTimes(2);
    expect(idle.pause).not.toHaveBeenCalled();
    await advance(fadeMs - 20);
    expect(idle.pause).not.toHaveBeenCalled();
    await advance(40);
    // After the fade the old pose is parked, not destroyed.
    expect(idle.pause).toHaveBeenCalledOnce();
    expect(idle.cleanup).not.toHaveBeenCalled();
    expect(runtime.instances).toHaveLength(loaded);
    expect(fetchAsset).toHaveBeenCalledTimes(requests);
    expect(avatar.canvas()).toBeVisible();
    // Returning to the first pose resumes the parked animation the same way.
    await advance(minDwellMs);
    avatar.pose("connected");
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(idle.play).toHaveBeenCalledTimes(2);
    expect(runtime.instances).toHaveLength(loaded);
  });

  it("keeps the outgoing pose moving while a cold pose loads", async () => {
    const avatar = mount();
    setViewport(true);
    await advance();
    const idle = await paint(0);
    avatar.pose("thinking");
    await advance();
    // The incoming pose has its decoded poster, so it is current; the old one
    // never paused and is still the only animation on screen until the
    // incoming canvas paints.
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "thinking");
    expect(idle.pause).not.toHaveBeenCalled();
    expect(idle.stopRendering).not.toHaveBeenCalled();
    expect(pose(avatar.container, "connected").querySelector("canvas")!.style.visibility).toBe("visible");
    await paint(1);
    await advance(fadeMs);
    expect(idle.pause).toHaveBeenCalledOnce();
    expect(idle.cleanup).not.toHaveBeenCalled();
    expect(avatar.canvas()).toBeVisible();
  });

  it("shows only the latest pose when activity flickers", async () => {
    const avatar = mount();
    setViewport(true);
    await advance();
    await paint(0);
    await warmAllFrom(1);
    avatar.pose("thinking");
    await advance(100);
    avatar.pose("working");
    await advance(100);
    avatar.pose("thinking");
    await advance(1000);
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "thinking");
    expect(pose(avatar.container, "working")).toHaveStyle({ opacity: 0 });
    // A pose that does persist is shown once its minimum time has passed.
    avatar.pose("working");
    await advance(1);
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "working");
    await advance(500);
    avatar.pose("answering");
    avatar.pose("connected");
    await advance(1000);
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(runtime.instances).toHaveLength(4);
    for (const instance of runtime.instances) expect(instance.cleanup).not.toHaveBeenCalled();
    expect(avatar.container.querySelectorAll("[data-one-presence-layer=\"current\"]")).toHaveLength(1);
  });

  it("never freezes the compact artwork for scrolling, unlike the large profile artwork", async () => {
    const compact = mount();
    setViewport(true);
    await advance();
    const instance = await paint(0);
    act(() => { window.dispatchEvent(new Event("scroll")); });
    await advance(400);
    expect(instance.pause).not.toHaveBeenCalled();
    expect(compact.canvas()).toHaveAttribute("data-one-presence-playback", "playing");
    compact.unmount();

    const profile = mount("connected", true);
    setViewport(true);
    await advance();
    // The compact avatar above also warmed a second pose before it unmounted.
    const large = await paint(runtime.instances.length - 1);
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(large.pause).toHaveBeenCalled();
    expect(profile.canvas()).toHaveAttribute("data-one-presence-playback", "scroll-shed");
    await advance(200);
    expect(profile.canvas()).toHaveAttribute("data-one-presence-playback", "playing");
  });

  it("keeps the large profile artwork to the visible pose", async () => {
    const avatar = mount("thinking", true);
    setViewport(true);
    await advance();
    const outgoing = await paint(0);
    avatar.pose("connected");
    await advance();
    const incoming = await paint(1);
    await advance(fadeMs + 20);
    expect(outgoing.cleanup).toHaveBeenCalledOnce();
    expect(incoming.cleanup).not.toHaveBeenCalled();
    await advance(5000);
    expect(runtime.instances).toHaveLength(2);
    expect(avatar.container.querySelectorAll("canvas")).toHaveLength(1);
  });

  it("shows the correct poster while loading and an embedded still if the poster never decodes", async () => {
    const avatar = mount("working", true);
    setViewport(true);
    await advance();
    expect(avatar.poster()).toBeVisible();
    expect(avatar.poster()).toHaveAttribute("src", "/one-presence/drafting-hd.png");
    decode.mockImplementation(() => new Promise(() => {}));
    avatar.pose("connected");
    await advance(100);
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "working");
    expect(avatar.poster()).toBeVisible();
    await advance(60);
    await advance(200);
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(avatar.poster()).not.toBeVisible();
    expect(avatar.fallback()).toBeVisible();
    expect(avatar.fallback().style.backgroundImage).toContain("data:image/webp;base64,");
  });

  it("uses a still when the image request fails", async () => {
    vi.mocked(Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth")!.get!).mockReturnValue(0);
    const avatar = mount("answering");
    fireEvent.error(avatar.poster());
    expect(avatar.poster()).not.toBeVisible();
    expect(avatar.fallback()).toBeVisible();
  });

  it("retries a failed asset and cleans up the failed instance", async () => {
    const avatar = mount("thinking");
    setViewport(true);
    await advance();
    act(() => runtime.instances[0]!.options.onLoadError());
    await advance(250);
    expect(runtime.instances).toHaveLength(2);
    expect(runtime.instances[0]!.cleanup).toHaveBeenCalledOnce();
    expect(avatar.poster()).toBeVisible();
    await paint(1);
    expect(avatar.canvas()).toBeVisible();
  });

  it("aborts hanging asset requests and stops retrying after two attempts", async () => {
    const signals: AbortSignal[] = [];
    fetchAsset.mockImplementation((url: string, { signal }: { signal: AbortSignal }) => {
      if (url.endsWith(".wasm")) return Promise.resolve(new Response("wasm"));
      signals.push(signal);
      return new Promise(() => {});
    });
    const avatar = mount("thinking");
    setViewport(true);
    await advance(10_000);
    expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
    expect(runtime.instances).toHaveLength(0);
    expect(avatar.poster()).toBeVisible();
    expect(avatar.canvas()).toHaveAttribute("data-one-presence-playback", "load-timeout");
  });

  it("recovers when the shared runtime rejects once", async () => {
    runtime.ready.mockRejectedValueOnce(new Error("WASM rejected"));
    const avatar = mount();
    setViewport(true);
    await advance(250);
    expect(runtime.ready).toHaveBeenCalledTimes(2);
    expect(runtime.instances).toHaveLength(1);
    await paint(0);
    expect(avatar.canvas()).toBeVisible();
  });

  it("times out transparent first frames and destroys both instances", async () => {
    pixels.mockReturnValue({ data: new Uint8ClampedArray(4) });
    const avatar = mount("thinking");
    setViewport(true);
    await advance();
    await paint(0);
    await advance(4700);
    await paint(1);
    await advance(4500);
    for (const instance of runtime.instances) expect(instance.cleanup).toHaveBeenCalledOnce();
    expect(runtime.instances).toHaveLength(2);
    expect(avatar.poster()).toBeVisible();
    expect(avatar.canvas()).toHaveAttribute("data-one-presence-playback", "paint-timeout");
  });

  it("pauses offscreen and when reduced motion changes, then resumes the same canvas", async () => {
    media.matches = true;
    const avatar = mount();
    setViewport(true);
    await advance();
    expect(fetchAsset).not.toHaveBeenCalled();
    expect(avatar.poster()).toBeVisible();
    setMotion(false);
    await advance();
    const instance = await paint(0);
    setViewport(false);
    expect(instance.stopRendering).toHaveBeenCalled();
    expect(avatar.poster()).toBeVisible();
    setViewport(true);
    expect(avatar.canvas()).toBeVisible();
    setMotion(true);
    expect(avatar.canvas()).not.toBeVisible();
    expect(avatar.poster()).toBeVisible();
    setMotion(false);
    expect(avatar.canvas()).toBeVisible();
    expect(runtime.instances).toHaveLength(1);
  });

  it("resumes only the latest background pose and cleans up on unmount", async () => {
    const avatar = mount("working");
    setViewport(true);
    await advance();
    const working = await paint(0);
    setLifecycle("background");
    avatar.pose("answering");
    avatar.pose("connected");
    await advance(5000);
    expect(working.stopRendering).toHaveBeenCalled();
    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(avatar.poster()).toBeVisible();
    setLifecycle("active");
    await advance();
    const idle = await paint(1);
    expect(avatar.canvas()).toBeVisible();
    avatar.unmount();
    expect(idle.cleanup).toHaveBeenCalledOnce();
    expect(lifecycle.listeners.size).toBe(0);
    expect(viewport.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [{ drafting: false, answering: false, thinking: false }, "connected"],
    [{ drafting: false, answering: false, thinking: true }, "thinking"],
    [{ drafting: false, answering: true, thinking: true }, "answering"],
    [{ drafting: true, answering: true, thinking: true }, "working"],
    [{ working: true, drafting: false, answering: true, thinking: true }, "working"],
  ] as const)("maps overlapping activity %j to %s", (activity, expected) => {
    expect(presence.resolveOnePresenceState(activity)).toBe(expected);
  });

  it("uses centralized motion config and transitions cleanly across all four states in compact mode", async () => {
    expect(ONE_PRESENCE_STATES).toEqual(["connected", "thinking", "working", "answering"]);
    expect(ONE_PRESENCE_MOTION.fadeMs).toBeGreaterThan(0);
    expect(ONE_PRESENCE_MOTION.minDwellMs).toBeGreaterThanOrEqual(ONE_PRESENCE_MOTION.fadeMs);
    for (const state of ONE_PRESENCE_STATES) {
      expect(onePresenceFallback[state]).toContain("data:image/webp;base64,");
    }

    const avatar = mount("connected");
    setViewport(true);
    await advance();

    for (const next of ["connected", "thinking", "working", "answering", "connected"] as const) {
      avatar.pose(next);
      const root = avatar.container.querySelector("[data-one-presence-state]");
      expect(root).toHaveAttribute("data-one-presence-state", next);

      await advance(ONE_PRESENCE_MOTION.minDwellMs + ONE_PRESENCE_MOTION.fadeMs + 20);

      const current = avatar.layer();
      expect(current).toHaveAttribute("data-one-presence-artwork", next);
      expect(current).toHaveStyle({ opacity: 1 });
      expect(current.style.transition).toBe(
        `opacity ${ONE_PRESENCE_MOTION.fadeMs}ms ${ONE_PRESENCE_MOTION.easing}`,
      );

      const activeCanvas = avatar.canvas();
      const instance = runtime.instances.find(item => item.options.canvas === activeCanvas);
      expect(instance).toBeDefined();
      if (activeCanvas.dataset.onePresencePlayback !== "playing") {
        act(() => instance!.options.onLoad());
        await advance(32);
      }
      expect(activeCanvas).toBeVisible();
      expect(activeCanvas).toHaveAttribute("data-one-presence-playback", "playing");
      expect(
        fetchAsset.mock.calls.some(([url]) => url === `/one-presence/compact/${next}.riv`),
      ).toBe(true);
    }

    avatar.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["connected", "/one-presence/profile-hd.png"],
    ["thinking", "/one-presence/thinking-hd.png"],
    ["working", "/one-presence/drafting-hd.png"],
    ["answering", "/one-presence/answering-hd.png"],
  ] as const)("loads HD poster and asset for %s state in profile presentation", async (state, posterSrc) => {
    const avatar = mount(state, true);
    setViewport(true);
    await advance();

    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", state);
    expect(avatar.poster()).toHaveAttribute("src", posterSrc);
    expect(
      fetchAsset.mock.calls.some(([url]) => url === `/one-presence/hd/${state}.riv`),
    ).toBe(true);

    const activeCanvas = avatar.canvas();
    const instance = runtime.instances.find(item => item.options.canvas === activeCanvas);
    expect(instance).toBeDefined();
    act(() => instance!.options.onLoad());
    await advance(32);
    expect(avatar.canvas()).toBeVisible();

    avatar.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("switches immediately across all four states without fetches under reduced motion", async () => {
    media.matches = true;
    const avatar = mount("connected");
    setViewport(true);
    await advance();

    for (const next of ["thinking", "working", "answering", "connected"] as const) {
      avatar.pose(next);
      await advance();
      expect(fetchAsset).not.toHaveBeenCalled();
      expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", next);
      expect(avatar.layer().style.transition).toBe("");
      expect(avatar.container.querySelectorAll("[data-one-presence-artwork]")).toHaveLength(1);
      expect(avatar.poster()).toBeVisible();
    }

    avatar.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases cancelled uncommitted profile pose layers across rapid multi-state toggles", async () => {
    const avatar = mount("connected", true);
    setViewport(true);
    await advance();
    await paint(0);

    avatar.pose("thinking");
    avatar.pose("working");
    expect(avatar.container.querySelectorAll("[data-one-presence-artwork]").length).toBeGreaterThan(1);

    // Return before minDwellMs elapses so neither thinking nor working commits.
    avatar.pose("connected");
    await advance(50);

    expect(avatar.layer()).toHaveAttribute("data-one-presence-artwork", "connected");
    expect(avatar.container.querySelectorAll("[data-one-presence-artwork]")).toHaveLength(1);

    avatar.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
