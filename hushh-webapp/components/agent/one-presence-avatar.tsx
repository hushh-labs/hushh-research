"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import NextImage from "next/image";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import {
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_STATES,
  ONE_PRESENCE_VIDEO,
  onePresenceVideoSrc,
  type OnePresenceState,
} from "@/lib/motion/one-presence-motion";
import { onePresenceFallback } from "./one-presence-fallback.generated";

export { ONE_PRESENCE_STATES, type OnePresenceState };
type Presentation = "compact" | "profile";

/** Presentation only: observe running work, never infer intent from text. */
export function resolveOnePresenceState({
  working = false,
  drafting,
  answering,
  thinking,
  done = false,
  waiting = false,
  connecting = false,
}: {
  working?: boolean;
  drafting: boolean;
  answering: boolean;
  thinking: boolean;
  /** A reply has just finished: a short Answering pose before the resting one. */
  done?: boolean;
  /** Waiting on a helper (an authorization, a confirmation), not on a model. */
  waiting?: boolean;
  /** The app has just opened and is connecting. */
  connecting?: boolean;
}): OnePresenceState {
  if (working || drafting) return "working";
  if (answering) return "answering";
  if (thinking) return "thinking";
  if (done) return "answering";
  if (waiting) return "waiting";
  return connecting ? "connecting" : "connected";
}

// Static stills for reduced motion. `connecting` and `waiting` have no still of
// their own; they share the resting pose.
type StillKey = "connected" | "working" | "thinking" | "answering";
const stillKey = (state: OnePresenceState): StillKey =>
  state === "connecting" || state === "waiting" ? "connected" : state;
const profilePortrait = {
  connected: "/one-presence/profile-hd.png",
  working: "/one-presence/drafting-hd.png",
  thinking: "/one-presence/thinking-hd.png",
  answering: "/one-presence/answering-hd.png",
} satisfies Record<StillKey, string>;

// Motion timings live in lib/motion/one-presence-motion.ts so crossfades and
// minimum dwell stay configurable in one place.
const { fadeMs, connectingFadeInMs, posterWaitMs, minDwellMs, easing } = ONE_PRESENCE_MOTION;
// Every video is mounted at once, but its file is requested one at a time in
// idle time after the visible pose has loaded, so opening the app never waits
// on six downloads.
const warmOrder: readonly OnePresenceState[] = [
  "thinking", "working", "answering", "waiting", "connecting", "connected",
];

// The clips are rendered on white, and H.264 has no alpha channel. This filter
// turns that white into transparency on the finished frame, so the mascot floats
// on any surface and in either theme with no tile behind it. Only the flat
// background is removed: alpha falls from opaque to clear as the darkest channel
// of a pixel rises from 0.965 to 0.992 (the background decodes to 0.996), so the
// glossy highlights on the body, which stay below that, are kept exactly as
// rendered and the colour is never touched. The few pixels brighter than that
// on the silhouette's own rim are indistinguishable from background by colour
// and clear with it. It runs once per frame on a surface a few dozen pixels wide.
const WHITE_KEY_ID = "one-presence-white-key";
function WhiteKeyFilter() {
  return (
    <svg aria-hidden="true" focusable="false" width="0" height="0" className="pointer-events-none absolute size-0">
      <filter id={WHITE_KEY_ID} colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
        <feColorMatrix in="SourceGraphic" type="matrix" values="1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1" result="red" />
        <feColorMatrix in="SourceGraphic" type="matrix" values="0 1 0 0 0  0 1 0 0 0  0 1 0 0 0  0 0 0 0 1" result="green" />
        <feColorMatrix in="SourceGraphic" type="matrix" values="0 0 1 0 0  0 0 1 0 0  0 0 1 0 0  0 0 0 0 1" result="blue" />
        <feBlend in="red" in2="green" mode="darken" result="rg" />
        <feBlend in="rg" in2="blue" mode="darken" result="darkest" />
        <feColorMatrix in="darkest" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  -37.04 0 0 0 36.74" result="alpha" />
        <feComposite in="SourceGraphic" in2="alpha" operator="in" />
      </filter>
    </svg>
  );
}

function whenIdle(task: () => void) {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(task, { timeout: 1500 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(task, 250);
  return () => window.clearTimeout(id);
}

/** Calls back once the next frame of `video` has actually been presented. */
function whenFramePresented(video: HTMLVideoElement, task: () => void) {
  if (typeof video.requestVideoFrameCallback === "function") {
    const id = video.requestVideoFrameCallback(() => task());
    return () => video.cancelVideoFrameCallback?.(id);
  }
  const done = () => {
    video.removeEventListener("timeupdate", done);
    task();
  };
  video.addEventListener("timeupdate", done);
  return () => video.removeEventListener("timeupdate", done);
}

function rewind(video: HTMLVideoElement, seconds: number) {
  try {
    if (Math.abs(video.currentTime - seconds) > 0.01) video.currentTime = seconds;
  } catch {
    // Not seekable before metadata arrives; the loadedmetadata hook retries.
  }
}

function usePresenceMode(surfaceRef: React.RefObject<HTMLSpanElement | null>) {
  // `known` stays false until the first read of the user's preference, so no
  // video is requested for someone who has asked for reduced motion.
  const [mode, setMode] = useState({ reduced: false, active: false, known: false });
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
      const reduced = Boolean(preference?.matches);
      const active = visible && !reduced && !document.hidden &&
        appInteractionCoordinator.getLifecycleSnapshot().state === "active";
      setMode((current) => current.known && current.reduced === reduced && current.active === active ? current : { reduced, active, known: true });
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
  return mode;
}

/**
 * Every pose is its own long-lived video layer, mounted for the life of the
 * avatar. `shown` is the opaque layer on top, `trail` the layers still visible
 * underneath it while it fades in, `loaded` those whose file has been
 * requested, `warm` those with data ready and `ready` those that have presented
 * a frame since they last started playing.
 */
type Scene = {
  shown: OnePresenceState;
  trail: readonly OnePresenceState[];
  loaded: readonly OnePresenceState[];
  warm: readonly OnePresenceState[];
  ready: readonly OnePresenceState[];
};

export function OnePresenceAvatar({ state, className, presentation = "compact" }: {
  state: OnePresenceState;
  className?: string;
  presentation?: Presentation;
}) {
  const surfaceRef = useRef<HTMLSpanElement>(null);
  const { reduced, active, known } = usePresenceMode(surfaceRef);
  // `connecting` plays once; when it ends the resting pose takes over even
  // while the caller still reports `connecting`.
  const [connectingEnded, setConnectingEnded] = useState(false);
  useEffect(() => {
    if (state !== "connecting") setConnectingEnded(false);
  }, [state]);
  const target: OnePresenceState = state === "connecting" && connectingEnded ? "connected" : state;

  const [scene, setScene] = useState<Scene>(() => {
    // Opening starts from the resting pose underneath, so the blank lead-in of
    // the opening clip never shows.
    const shown = state === "connecting" ? "connected" : state;
    return { shown, trail: [], loaded: shown === state ? [shown] : [shown, state], warm: [], ready: [] };
  });
  const committedAt = useRef(Number.NEGATIVE_INFINITY);
  // The incoming layer exists in the same render as the new state so it can
  // start loading at once.
  if (!scene.loaded.includes(target)) setScene({ ...scene, loaded: [...scene.loaded, target] });
  const { shown, trail, loaded } = scene;
  const awaiting = shown !== target;
  const targetReady = scene.ready.includes(target);

  const markWarm = useCallback((pose: OnePresenceState) => {
    setScene(scene => scene.warm.includes(pose) ? scene : { ...scene, warm: [...scene.warm, pose] });
  }, []);
  const markPresented = useCallback((pose: OnePresenceState) => {
    setScene(scene => scene.ready.includes(pose) ? scene : { ...scene, ready: [...scene.ready, pose] });
  }, []);
  const markEnded = useCallback((pose: OnePresenceState) => {
    if (pose === "connecting") setConnectingEnded(true);
  }, []);

  // Show the newest pose as soon as it is really moving. Every layer keeps
  // playing through the crossfade, so no pose ever freezes while another one
  // takes over.
  useLayoutEffect(() => {
    if (reduced || !awaiting) return;
    const commit = () => {
      committedAt.current = performance.now();
      setScene(scene => scene.shown === target ? scene : {
        ...scene, shown: target,
        trail: [...scene.trail.filter(pose => pose !== target && pose !== scene.shown), scene.shown],
      });
    };
    // Offscreen or in the background nothing is playing, so there is no frame
    // to wait for; the short wait also lets a just-mounted surface learn that
    // it is visible before it commits.
    const delay = Math.max(
      targetReady && active ? 0 : posterWaitMs,
      active ? minDwellMs - (performance.now() - committedAt.current) : 0,
    );
    if (delay <= 0) {
      commit();
      return;
    }
    const timer = window.setTimeout(commit, delay);
    return () => window.clearTimeout(timer);
  }, [active, awaiting, reduced, target, targetReady]);

  // Retire the layers underneath once the new pose is fully opaque. They pause
  // on their first frame, ready to start again with no seek.
  const retireMs = shown === "connecting" ? connectingFadeInMs : fadeMs;
  useEffect(() => {
    if (!trail.length) return;
    const timer = window.setTimeout(() => setScene(scene => ({
      ...scene, trail: [], ready: scene.ready.filter(pose => pose === scene.shown),
    })), retireMs);
    return () => window.clearTimeout(timer);
  }, [retireMs, trail]);

  // Warm the other poses after the visible one has data, one file at a time.
  useEffect(() => {
    if (reduced || !active) return;
    if (!loaded.every(pose => scene.warm.includes(pose))) return;
    const next = warmOrder.find(pose => !loaded.includes(pose));
    if (!next) return;
    return whenIdle(() => setScene(scene => scene.loaded.includes(next) ? scene : { ...scene, loaded: [...scene.loaded, next] }));
  }, [active, loaded, reduced, scene.warm]);

  const still = (pose: OnePresenceState) => {
    const key = stillKey(pose);
    return presentation === "compact" ? `/one-presence/compact/${key}.webp` : profilePortrait[key];
  };
  const rootClass = `block relative isolate overflow-hidden ${className ?? "size-11 shrink-0 md:size-18"}`;

  if (reduced) {
    // Reduced motion shows the static reference image, never the video.
    return (
      <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={rootClass}>
        <span data-one-presence-artwork={target} data-one-presence-layer="current" className="absolute inset-0 size-full">
          <span className="absolute inset-0 bg-contain bg-center bg-no-repeat" data-one-presence-fallback=""
            style={{ backgroundImage: `url("${onePresenceFallback[stillKey(target)]}")` }} />
          <NextImage src={still(target)} alt="" width={presentation === "compact" ? 320 : 1254}
            height={presentation === "compact" ? 320 : 1254} unoptimized loading="eager" decoding="async"
            className="absolute inset-0 size-full object-contain" />
        </span>
      </span>
    );
  }

  return (
    <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={rootClass}
      style={{ filter: `url(#${WHITE_KEY_ID})` }}>
      <WhiteKeyFilter />
      {ONE_PRESENCE_STATES.map(pose => {
        const isShown = pose === shown;
        const underneath = !isShown && trail.includes(pose);
        const running = active && (isShown || pose === target || underneath);
        return (
          <PresenceVideoLayer key={pose} pose={pose} src={known && loaded.includes(pose) ? onePresenceVideoSrc(pose) : undefined}
            poster={still(pose)} play={running}
            layer={isShown ? "current" : pose === target ? "incoming" : "parked"}
            style={{
              opacity: isShown || underneath ? 1 : 0,
              zIndex: isShown ? 2 : underneath ? 1 : 0,
              // Only the layer arriving on top fades; the ones under it stay
              // opaque until it covers them.
              transition: isShown ? `opacity ${pose === "connecting" ? connectingFadeInMs : fadeMs}ms ${easing}` : "none",
            }}
            onWarm={markWarm} onPresented={markPresented} onEnded={markEnded} />
        );
      })}
    </span>
  );
}

function PresenceVideoLayer({ pose, src, poster, play, layer, style, onWarm, onPresented, onEnded }: {
  pose: OnePresenceState;
  src: string | undefined;
  poster: string;
  play: boolean;
  layer: "current" | "incoming" | "parked";
  style: React.CSSProperties;
  onWarm: (pose: OnePresenceState) => void;
  onPresented: (pose: OnePresenceState) => void;
  onEnded: (pose: OnePresenceState) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playing = useRef(false);
  const { loop, startSec, restSec } = ONE_PRESENCE_VIDEO[pose];
  const latest = useRef({ onPresented });
  useLayoutEffect(() => { latest.current = { onPresented }; }, [onPresented]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!play) {
      if (playing.current) {
        // Back to the first frame while hidden, so the next start needs no seek.
        playing.current = false;
        video.pause();
        rewind(video, startSec);
      }
      return;
    }
    playing.current = true;
    const restMs = (restSec ?? 0) * 1000;
    let cancelled = false;
    let cancelFrame: (() => void) | undefined;
    let restTimer: number | undefined;
    const start = () => void Promise.resolve(video.play?.()).catch(() => undefined);
    // Hold on the first frame, which faces the person, then play the clip.
    const rest = () => {
      window.clearTimeout(restTimer);
      restTimer = window.setTimeout(() => {
        if (cancelled) return;
        rewind(video, startSec);
        start();
      }, restMs);
    };
    const begin = () => {
      if (cancelled) return;
      rewind(video, startSec);
      cancelFrame?.();
      cancelFrame = whenFramePresented(video, () => {
        if (cancelled) return;
        latest.current.onPresented(pose);
        // The first frame is on screen; keep it there for the opening rest.
        if (restMs > 0) {
          video.pause();
          rewind(video, startSec);
          rest();
        }
      });
      start();
    };
    // A rested clip plays once per pass and waits again when the pass ends.
    const onPassEnded = () => { if (restMs > 0) rest(); };
    if (restMs > 0) video.addEventListener("ended", onPassEnded);
    if (video.readyState >= 1) begin();
    else video.addEventListener("loadedmetadata", begin, { once: true });
    return () => {
      cancelled = true;
      cancelFrame?.();
      window.clearTimeout(restTimer);
      video.removeEventListener("ended", onPassEnded);
      video.removeEventListener("loadedmetadata", begin);
    };
  }, [play, pose, restSec, startSec]);

  return (
    <video ref={videoRef} src={src} poster={poster} muted loop={loop} playsInline preload="auto"
      disablePictureInPicture disableRemotePlayback tabIndex={-1} aria-hidden="true"
      data-one-presence-artwork={pose} data-one-presence-layer={layer}
      className="absolute inset-0 size-full bg-white object-contain" style={style}
      onLoadedMetadata={(event) => { if (!playing.current) rewind(event.currentTarget, startSec); }}
      onCanPlay={() => onWarm(pose)}
      onError={() => onWarm(pose)}
      onEnded={() => onEnded(pose)} />
  );
}
