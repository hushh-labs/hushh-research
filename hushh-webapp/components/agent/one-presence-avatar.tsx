"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Rive } from "@rive-app/canvas";
import NextImage from "next/image";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { fetchOnePresenceBytes, loadOnePresenceRuntime } from "@/lib/agent/one-presence-assets";
import {
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_STATES,
  type OnePresenceState,
} from "@/lib/motion/one-presence-motion";
import { onePresenceFallback } from "./one-presence-fallback.generated";

export { ONE_PRESENCE_STATES, type OnePresenceState };
type Presentation = "compact" | "profile";
type ReadyKind = "poster" | "painted";

/** Presentation only: observe running work, never infer intent from text. */
export function resolveOnePresenceState({ working = false, drafting, answering, thinking }: {
  working?: boolean;
  drafting: boolean;
  answering: boolean;
  thinking: boolean;
}): OnePresenceState {
  if (working || drafting) return "working";
  if (answering) return "answering";
  return thinking ? "thinking" : "connected";
}

const profilePortrait = {
  connected: "/one-presence/profile-hd.png",
  working: "/one-presence/drafting-hd.png",
  thinking: "/one-presence/thinking-hd.png",
  answering: "/one-presence/answering-hd.png",
} satisfies Record<OnePresenceState, string>;

// Motion timings live in lib/motion/one-presence-motion.ts so crossfades,
// minimum dwell thresholds, and scroll resume stay configurable in one place.
const {
  fadeMs,
  posterWaitMs,
  minDwellMs,
  loadDeadlineMs,
  retryDelayMs,
  scrollResumeMs,
  easing,
} = ONE_PRESENCE_MOTION;
const stateMachine = "State Machine 1";
// Compact artwork is tiny, so the remaining poses are warmed one at a time in
// idle time. Changing pose is then a crossfade between running animations.
const warmOrder: readonly OnePresenceState[] = ["thinking", "working", "answering", "connected"];

// Only painted exports enter the cache. There are four assets per size and
// each canvas owns its own playback position.
const paintedAssets = new Map<string, ArrayBuffer>();

function whenIdle(task: () => void) {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(task, { timeout: 1500 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(task, 250);
  return () => window.clearTimeout(id);
}

function usePresenceMotion(surfaceRef: React.RefObject<HTMLSpanElement | null>) {
  const [motion, setMotion] = useState(false);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const preference =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let visible = typeof IntersectionObserver === "undefined";
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      setMotion(visible && !preference?.matches && !document.hidden &&
        appInteractionCoordinator.getLifecycleSnapshot().state === "active");
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      visible = entries.at(-1)?.isIntersecting ?? false;
      sync();
    });
    observer?.observe(surface);
    const unsubscribe = appInteractionCoordinator.subscribeLifecycle(sync);
    preference?.addEventListener?.("change", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      disposed = true;
      observer?.disconnect();
      unsubscribe();
      preference?.removeEventListener?.("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [surfaceRef]);
  return motion;
}

/**
 * Every pose is its own long-lived layer. `shown` is the opaque one, `trail`
 * the poses still fading out, `mounted` the layers that exist (kept warm and
 * parked on their first frame once painted), `ready` those that can be shown
 * now and `painted` those whose animation canvas has produced a frame.
 */
type Scene = {
  shown: OnePresenceState;
  trail: readonly OnePresenceState[];
  mounted: readonly OnePresenceState[];
  ready: readonly OnePresenceState[];
  painted: readonly OnePresenceState[];
};

function keep(scene: Scene, mounted: readonly OnePresenceState[]): Scene {
  return {
    ...scene, mounted,
    trail: scene.trail.filter(pose => mounted.includes(pose)),
    ready: scene.ready.filter(pose => mounted.includes(pose)),
    painted: scene.painted.filter(pose => mounted.includes(pose)),
  };
}

export function OnePresenceAvatar({ state, className, presentation = "compact" }: {
  state: OnePresenceState;
  className?: string;
  presentation?: Presentation;
}) {
  const surfaceRef = useRef<HTMLSpanElement>(null);
  const motion = usePresenceMotion(surfaceRef);
  const compact = presentation === "compact";
  const [scene, setScene] = useState<Scene>(() => ({
    shown: state, trail: [], mounted: [state], ready: [], painted: [],
  }));
  const stateRef = useRef(state);
  const committedAt = useRef(Number.NEGATIVE_INFINITY);
  useLayoutEffect(() => { stateRef.current = state; }, [state]);
  // The incoming layer exists in the same render as the new state so it can
  // start loading at once.
  if (!scene.mounted.includes(state)) setScene({ ...scene, mounted: [...scene.mounted, state] });
  const { shown, trail, mounted } = scene;
  const awaiting = shown !== state;
  const targetReady = scene.ready.includes(state);

  const markReady = useCallback((pose: OnePresenceState, kind: ReadyKind) => {
    setScene(scene => {
      const ready = scene.ready.includes(pose) ? scene.ready : [...scene.ready, pose];
      const painted = kind === "painted" && !scene.painted.includes(pose) ? [...scene.painted, pose] : scene.painted;
      return ready === scene.ready && painted === scene.painted ? scene : { ...scene, ready, painted };
    });
  }, []);

  // Show the newest pose as soon as it can be drawn. Every layer keeps playing
  // through the crossfade, so no pose ever freezes while another one loads.
  useLayoutEffect(() => {
    if (!awaiting) return;
    const target = state;
    const commit = () => {
      committedAt.current = performance.now();
      setScene(scene => scene.shown === target ? scene : {
        ...scene, shown: target,
        trail: motion ? [...scene.trail.filter(pose => pose !== target && pose !== scene.shown), scene.shown] : [],
      });
    };
    if (!motion) {
      commit();
      return;
    }
    const delay = Math.max(
      targetReady ? 0 : posterWaitMs,
      minDwellMs - (performance.now() - committedAt.current),
    );
    if (delay <= 0) {
      commit();
      return;
    }
    const timer = window.setTimeout(commit, delay);
    return () => window.clearTimeout(timer);
  }, [awaiting, motion, state, targetReady]);

  // Retire a pose once its fade has finished. Compact keeps it warm; the large
  // profile artwork only keeps the pose on screen and the one being requested.
  useEffect(() => {
    if (!trail.length) return;
    const timer = window.setTimeout(() => setScene(scene => {
      const next = { ...scene, trail: [] };
      if (compact) return next;
      return keep(next, scene.mounted.filter(pose => pose === scene.shown || pose === stateRef.current));
    }), fadeMs);
    return () => window.clearTimeout(timer);
  }, [compact, trail]);

  // In profile mode, if rapid toggling cancels an uncommitted incoming pose
  // before any crossfade starts, release that idle HD layer promptly.
  useEffect(() => {
    if (compact || awaiting || trail.length > 0 || mounted.length <= 1) return;
    setScene(scene =>
      scene.mounted.length <= 1 || scene.trail.length > 0 || scene.shown !== stateRef.current
        ? scene
        : keep(scene, [scene.shown]),
    );
  }, [awaiting, compact, mounted.length, trail.length]);

  // Reduced motion, background and offscreen surfaces hold one still pose.
  useEffect(() => {
    if (motion) return;
    setScene(scene => scene.mounted.length === 1 && !scene.trail.length ? scene : keep({ ...scene, trail: [] }, [scene.shown]));
  }, [motion, shown]);

  // Warm the other compact poses after the visible one has painted, one at a time.
  useEffect(() => {
    if (!motion || !compact || awaiting) return;
    if (!mounted.every(pose => scene.painted.includes(pose))) return;
    const next = warmOrder.find(pose => !mounted.includes(pose));
    if (!next) return;
    return whenIdle(() => setScene(scene => scene.mounted.includes(next) ? scene : { ...scene, mounted: [...scene.mounted, next] }));
  }, [awaiting, compact, motion, mounted, scene.painted]);

  const fading = trail.length > 0;
  return (
    <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={`block relative isolate ${className ?? "size-11 shrink-0 md:size-18"}`}>
      {mounted.map(pose => {
        const isShown = pose === shown;
        const running = motion && (isShown || pose === state || trail.includes(pose));
        return (
          <span key={pose} data-one-presence-artwork={pose}
            data-one-presence-layer={isShown ? "current" : pose === state ? "incoming" : "parked"}
            className="absolute inset-0 size-full"
            style={{
              mixBlendMode: fading ? "plus-lighter" : "normal",
              opacity: isShown ? 1 : 0,
              transition: motion ? `opacity ${fadeMs}ms ${easing}` : undefined,
            }}>
            <OnePresencePlayback state={pose} presentation={presentation} play={running}
              park={motion && compact && !running} onReady={kind => markReady(pose, kind)} />
          </span>
        );
      })}
    </span>
  );
}

type PlaybackAttempt = {
  controller: AbortController;
  instance?: Rive;
  loaded: boolean;
  painted: boolean;
  bytes?: ArrayBuffer;
  deadline?: number;
};

function OnePresencePlayback({ state, presentation, play, park, onReady }: {
  state: OnePresenceState;
  presentation: Presentation;
  /** Animate now. */
  play: boolean;
  /** Not animating, but stay loaded, painted and parked on the last frame. */
  park: boolean;
  onReady?: (kind: ReadyKind) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const posterRef = useRef<HTMLImageElement>(null);
  const fallbackRef = useRef<HTMLSpanElement>(null);
  const readyRef = useRef(onReady);
  const syncRef = useRef<((play: boolean, park: boolean) => void) | null>(null);
  useLayoutEffect(() => { readyRef.current = onReady; }, [onReady]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const poster = posterRef.current;
    const fallback = fallbackRef.current;
    if (!canvas || !poster || !fallback) return;

    const compact = presentation === "compact";
    const url = `/one-presence/${compact ? "compact" : "hd"}/${state}.riv`;
    const maxSurface = compact ? 320 : 768;
    let context: CanvasRenderingContext2D | null | undefined;
    let attempt: PlaybackAttempt | undefined;
    let failures = 0;
    let retryTimer: number | undefined;
    let paintFrame: number | undefined;
    let resizeFrame: number | undefined;
    let scrollShedding = false;
    let scrollResumeTimer: number | null = null;
    let disposed = false;
    let shouldPlay = false;
    let shouldPark = false;
    let posterReady = false;
    let decodingPoster = false;
    let playing = false;

    const showArtwork = () => {
      const canvasVisible = Boolean(attempt?.painted && (shouldPlay || shouldPark || scrollShedding || !posterReady));
      canvas.style.visibility = canvasVisible ? "visible" : "hidden";
      poster.style.visibility = !canvasVisible && posterReady ? "visible" : "hidden";
      fallback.style.visibility = canvasVisible || posterReady ? "hidden" : "visible";
    };

    const decodePoster = () => {
      if (decodingPoster || posterReady || !poster.complete || !poster.naturalWidth) return;
      decodingPoster = true;
      // WebKit can report a cached async image complete before it is drawable.
      const decoded = typeof poster.decode === "function" ? poster.decode() : Promise.resolve();
      void decoded.then(() => {
        if (disposed) return;
        posterReady = true;
        showArtwork();
        readyRef.current?.("poster");
      }, () => {
        decodingPoster = false;
      });
    };

    const cancelPaint = () => {
      if (paintFrame !== undefined) window.cancelAnimationFrame(paintFrame);
      paintFrame = undefined;
    };

    const release = () => {
      const previous = attempt;
      attempt = undefined;
      playing = false;
      cancelPaint();
      window.clearTimeout(previous?.deadline);
      previous?.controller.abort();
      previous?.instance?.cleanup();
    };

    const fail = (candidate: PlaybackAttempt, status: string) => {
      if (attempt !== candidate) return;
      failures += 1;
      paintedAssets.delete(url);
      release();
      showArtwork();
      canvas.dataset.onePresencePlayback = status;
      if ((shouldPlay || shouldPark) && !scrollShedding && failures < 2) {
        retryTimer = window.setTimeout(() => {
          retryTimer = undefined;
          sync();
        }, retryDelayMs);
      }
    };

    const awaitPaint = (candidate: PlaybackAttempt) => {
      if (paintFrame !== undefined) return;
      canvas.dataset.onePresencePlayback = "waiting-for-paint";
      paintFrame = window.requestAnimationFrame(() => {
        paintFrame = undefined;
        if (attempt !== candidate || !(shouldPlay || shouldPark) || scrollShedding) return;
        try {
          if (context === undefined) {
            const probe = document.createElement("canvas");
            probe.width = probe.height = 8;
            context = probe.getContext("2d", { willReadFrequently: true });
          }
          context?.clearRect(0, 0, 8, 8);
          context?.drawImage(canvas, 0, 0, 8, 8);
          const pixels = context?.getImageData(0, 0, 8, 8).data;
          if (!pixels?.some((alpha, index) => index % 4 === 3 && alpha > 0)) {
            awaitPaint(candidate);
            return;
          }
        } catch {
          fail(candidate, "paint-error");
          return;
        }
        candidate.painted = true;
        window.clearTimeout(candidate.deadline);
        candidate.deadline = undefined;
        if (candidate.bytes) paintedAssets.set(url, candidate.bytes);
        canvas.dataset.onePresencePlayback = shouldPlay ? "playing" : "parked";
        showArtwork();
        readyRef.current?.("painted");
        // A warmed pose needs exactly one frame; stop drawing it now.
        if (!shouldPlay) drive(candidate);
      });
    };

    const drive = (candidate: PlaybackAttempt) => {
      const { instance } = candidate;
      if (!instance || !candidate.loaded) return;
      // Measure untransformed layout dimensions so CSS scroll-compaction scale()
      // never shrinks the Rive backing buffer and blurs the artwork when expanding back up.
      const rect = canvas.getBoundingClientRect();
      const width = canvas.offsetWidth || rect.width;
      const height = canvas.offsetHeight || rect.height;
      const edge = Math.max(width, height);
      if (edge <= 0 || width <= 0 || height <= 0) return;
      // Only Rive resizes the backing buffer. Clearing it directly can consume
      // its next changed-frame draw and leave a transparent canvas.
      const target = Math.min(maxSurface, Math.ceil(edge * (window.devicePixelRatio || 1) - 0.001));
      const ratio = (target + 0.01) / edge;
      if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio)) {
        instance.resizeDrawingSurfaceToCanvas(ratio);
        candidate.painted = false;
        showArtwork();
      }
      // A parked pose still needs one frame on a fresh or resized surface.
      if (shouldPlay || !candidate.painted) {
        if (!playing) {
          playing = true;
          instance.play(stateMachine);
        }
      } else if (playing) {
        playing = false;
        instance.pause(stateMachine);
        instance.stopRendering();
      }
      if (candidate.painted) {
        canvas.dataset.onePresencePlayback = shouldPlay ? "playing" : "parked";
        showArtwork();
      } else {
        candidate.deadline ??= window.setTimeout(() => fail(candidate, "paint-timeout"), loadDeadlineMs);
        awaitPaint(candidate);
      }
    };

    const start = () => {
      const candidate: PlaybackAttempt = { controller: new AbortController(), loaded: false, painted: false };
      attempt = candidate;
      candidate.deadline = window.setTimeout(() => fail(candidate, candidate.loaded ? "paint-timeout" : "load-timeout"), loadDeadlineMs);
      canvas.dataset.onePresencePlayback = "loading";
      const cached = paintedAssets.get(url);
      void Promise.all([
        loadOnePresenceRuntime(),
        cached ?? fetchOnePresenceBytes(url, candidate.controller.signal, failures ? "reload" : undefined),
      ]).then(([runtime, bytes]) => {
        if (attempt !== candidate) return;
        candidate.bytes = bytes;
        const instance = new runtime.Rive({
          canvas, buffer: bytes, enableRiveAssetCDN: false, stateMachine,
          shouldDisableRiveListeners: true, autoplay: false,
          layout: new runtime.Layout({ fit: runtime.Fit.Contain, alignment: runtime.Alignment.Center }),
          onLoad: () => {
            // Rive initializes its paused state machines after onLoad returns.
            queueMicrotask(() => {
              if (attempt !== candidate) return;
              candidate.loaded = true;
              instance.resizeToCanvas();
              if ((shouldPlay || shouldPark) && !scrollShedding) drive(candidate);
            });
          },
          onLoadError: () => queueMicrotask(() => fail(candidate, "asset-error")),
        });
        candidate.instance = instance;
      }).catch(() => fail(candidate, "asset-error"));
    };

    const sync = () => {
      if ((shouldPlay || shouldPark) && !scrollShedding) {
        if (attempt) drive(attempt);
        else if (failures < 2 && retryTimer === undefined) start();
        return;
      }
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      if (attempt?.painted) {
        playing = false;
        attempt.instance?.pause(stateMachine);
        attempt.instance?.stopRendering();
      } else if (attempt && !scrollShedding) {
        release();
      }
      // Keep the crisp last-painted canvas frame frozen during active scroll
      // so 120Hz scrolling avoids both Rive rasterization and poster swap flicker.
      canvas.dataset.onePresencePlayback = scrollShedding ? "scroll-shed" : "paused";
      showArtwork();
    };

    syncRef.current = (play, park) => {
      shouldPlay = play;
      shouldPark = park;
      sync();
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      // Run after the SDK's own resize observer, which can restore device DPR
      // after zero-size recovery. Preserve our presentation pixel budget.
      if (resizeFrame !== undefined) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = undefined;
        if (!disposed && (shouldPlay || shouldPark) && !scrollShedding) sync();
      });
    });
    resize?.observe(canvas);
    // The compact header artwork is a few dozen pixels and costs nothing to
    // keep moving, so a scroll anywhere on the page must never freeze it. Only
    // the large profile artwork steps aside while its sheet scrolls.
    const onScrollActivity = () => {
      if (disposed || !shouldPlay) return;
      if (!scrollShedding && attempt?.painted && attempt.instance && attempt.loaded) {
        scrollShedding = true;
        sync();
      }
      if (scrollResumeTimer !== null) window.clearTimeout(scrollResumeTimer);
      scrollResumeTimer = window.setTimeout(() => {
        scrollResumeTimer = null;
        if (disposed || !scrollShedding) return;
        scrollShedding = false;
        sync();
      }, scrollResumeMs);
    };
    if (!compact) window.addEventListener("scroll", onScrollActivity, { capture: true, passive: true });
    poster.addEventListener("load", decodePoster);
    decodePoster();
    return () => {
      disposed = true;
      syncRef.current = null;
      resize?.disconnect();
      if (resizeFrame !== undefined) window.cancelAnimationFrame(resizeFrame);
      if (scrollResumeTimer !== null) window.clearTimeout(scrollResumeTimer);
      if (!compact) window.removeEventListener("scroll", onScrollActivity, true);
      window.clearTimeout(retryTimer);
      poster.removeEventListener("load", decodePoster);
      release();
    };
  }, [presentation, state]);

  useEffect(() => { syncRef.current?.(play, park); }, [play, park, presentation, state]);

  const compact = presentation === "compact";
  return (
    <>
      <NextImage ref={posterRef} src={compact ? `/one-presence/compact/${state}.webp` : profilePortrait[state]}
        alt="" width={compact ? 320 : 1254} height={compact ? 320 : 1254}
        unoptimized loading="eager" decoding="async" className="absolute inset-0 size-full object-contain"
        style={{ visibility: "hidden" }} />
      <span ref={fallbackRef} className="absolute inset-0 bg-contain bg-center bg-no-repeat"
        data-one-presence-fallback="" style={{ backgroundImage: `url("${onePresenceFallback[state]}")` }} />
      <canvas ref={canvasRef} className="absolute inset-0 size-full" style={{ visibility: "hidden" }} />
    </>
  );
}
