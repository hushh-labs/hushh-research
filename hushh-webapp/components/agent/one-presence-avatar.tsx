"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import NextImage from "next/image";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import {
  ONE_PRESENCE_FALLBACK,
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_ONE_SHOT,
  ONE_PRESENCE_STATES,
  ONE_PRESENCE_VIDEO,
  onePresenceAlphaVideoSrc,
  onePresencePosterSrc,
  onePresenceVideoSrc,
  type OnePresenceState,
} from "@/lib/motion/one-presence-motion";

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
  milestone = false,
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
  /** Something meaningful has just been finished or built: one celebration. */
  milestone?: boolean;
}): OnePresenceState {
  if (working || drafting) return "working";
  if (answering) return "answering";
  if (thinking) return "thinking";
  if (milestone) return "milestone";
  if (done) return "answering";
  if (waiting) return "waiting";
  return connecting ? "connecting" : "connected";
}

// The still is the first frame of the pose's own clip, so there is one artwork
// everywhere and never an older picture of the mascot.
// `connecting` and `waiting` share the resting pose, and `milestone` the
// answering one, because their first frames are not a pose worth holding.
const stillPose = (state: OnePresenceState): OnePresenceState =>
  state === "connecting" || state === "waiting" ? "connected" : state === "milestone" ? "answering" : state;

// Motion timings live in lib/motion/one-presence-motion.ts so crossfades and
// minimum dwell stay configurable in one place.
const { fadeMs, connectingFadeInMs, posterWaitMs, minDwellMs, easing } = ONE_PRESENCE_MOTION;
// Every video is mounted at once, but its file is requested one at a time in
// idle time after the visible pose has loaded, so opening the app never waits
// on six downloads.
const warmOrder: readonly OnePresenceState[] = [
  "thinking", "working", "answering", "waiting", "connecting", "connected", "milestone",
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

/**
 * Waits until the surface has been painted before a clip may start: opening or
 * coming back to One is a move, and a play, seek or decode in its first frame is
 * time taken from it.
 */
function afterArrival(task: () => void) {
  let id = window.requestAnimationFrame(() => {
    id = window.requestAnimationFrame(task);
  });
  return () => window.cancelAnimationFrame(id);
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

/**
 * Apple WebKit (iOS WKWebView, iOS browsers, and macOS Safari) composites
 * hardware-decoded `<video>` layers outside the CSS SVG filter pipeline, so
 * `filter: url(#one-presence-white-key)` is ignored there. Those engines all
 * natively hardware-decode HEVC-with-Alpha (`.mov`) via VideoToolbox instead.
 */
export function supportsNativeAlphaPresenceVideo(
  userAgent?: string,
  maxTouchPoints?: number,
  capacitorPlatform?: string,
): boolean {
  const platform =
    capacitorPlatform ??
    (typeof window !== "undefined"
      ? (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
      : undefined);
  if (platform === "ios") return true;
  const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const touchPoints =
    maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints ?? 0 : 0);
  if (/\b(iPhone|iPad|iPod)\b/i.test(ua)) return true;
  if (/\bMacintosh\b/i.test(ua) && touchPoints > 1) return true;
  return /\bSafari\b/i.test(ua) && !/\b(Chrome|CriOS|Chromium|Edg|OPR|Firefox|FxiOS|Android)\b/i.test(ua);
}

function usePresenceMode(surfaceRef: React.RefObject<HTMLSpanElement | null>) {
  // `known` stays false until the first read of the user's preference, so no
  // video is requested for someone who has asked for reduced motion.
  const [mode, setMode] = useState({ reduced: false, active: false, known: false, nativeAlpha: false });
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const nativeAlpha = supportsNativeAlphaPresenceVideo();
    const preference =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let visible = typeof IntersectionObserver === "undefined";
    let disposed = false;
    let cancelArrival: (() => void) | undefined;
    const sync = () => {
      if (disposed) return;
      cancelArrival?.();
      const reduced = Boolean(preference?.matches);
      const wanted = visible && !reduced && !document.hidden &&
        appInteractionCoordinator.getLifecycleSnapshot().state === "active";
      // Stopping is immediate; starting waits for the arrival to be painted.
      const apply = (arrived: boolean) => setMode((current) => {
        const active = wanted && (arrived || current.active);
        return current.known &&
          current.reduced === reduced &&
          current.active === active &&
          current.nativeAlpha === nativeAlpha
          ? current
          : { reduced, active, known: true, nativeAlpha };
      });
      apply(false);
      if (wanted) cancelArrival = afterArrival(() => apply(true));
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
      cancelArrival?.();
      // A retained tab keeps its state while hidden. Without this it would come
      // back as active and start the clip in the very frame that reveals it.
      setMode((current) => current.active ? { ...current, active: false } : current);
      observer?.disconnect();
      unsubscribe();
      preference?.removeEventListener?.("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [surfaceRef]);
  return mode;
}

// Carried by the bundle, so it is there without a request.
const RESTING_STILL = onePresencePosterSrc("connected", "compact");

/**
 * The picture that is always there first. It opens on the resting pose, so it is
 * in the first painted frame; another pose replaces it only once its own file
 * has loaded, so there is never a blank surface in between.
 */
function PresenceStill({ pose, presentation, style }: {
  pose: OnePresenceState;
  presentation: Presentation;
  style?: React.CSSProperties;
}) {
  const poster = onePresencePosterSrc(pose, presentation);
  const wanted = style?.opacity !== 0;
  const [loaded, setLoaded] = useState(RESTING_STILL);
  useEffect(() => {
    if (!wanted || poster === RESTING_STILL) return;
    const image = new Image();
    image.onload = () => setLoaded(poster);
    image.src = poster;
    return () => { image.onload = null; };
  }, [poster, wanted]);
  return (
    <NextImage src={loaded === poster ? poster : RESTING_STILL} alt="" width={256} height={256}
      unoptimized loading="eager" decoding="sync" draggable={false} data-one-presence-still=""
      className="absolute inset-0 size-full object-contain" style={style} />
  );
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
  const { reduced, active, known, nativeAlpha } = usePresenceMode(surfaceRef);
  // `connecting` and `milestone` play once; when the clip ends the resting pose
  // takes over even while the caller still reports that state.
  const [endedOneShot, setEndedOneShot] = useState<OnePresenceState | null>(null);
  useEffect(() => {
    if (state !== endedOneShot) setEndedOneShot(null);
  }, [endedOneShot, state]);
  // A clip that cannot be loaded shows its fallback pose instead.
  const [unavailable, setUnavailable] = useState<readonly OnePresenceState[]>([]);
  const handedOver: OnePresenceState = state === endedOneShot ? "connected" : state;
  const fallback = ONE_PRESENCE_FALLBACK[handedOver];
  const target: OnePresenceState = fallback && unavailable.includes(handedOver) ? fallback : handedOver;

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
    if (ONE_PRESENCE_ONE_SHOT.includes(pose)) setEndedOneShot(pose);
  }, []);
  const markUnavailable = useCallback((pose: OnePresenceState) => {
    setUnavailable(list => list.includes(pose) ? list : [...list, pose]);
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

  // Until the shown clip has presented a frame it is an empty box, so the still
  // lies over it, and then fades out over the moving clip.
  const presented = scene.ready.includes(shown);
  const rootClass = `block relative isolate overflow-hidden ${className ?? "size-11 shrink-0 md:size-18"}`;
  const useSvgWhiteKey = known && !nativeAlpha && !reduced;
  const keyed = useSvgWhiteKey ? { filter: `url(#${WHITE_KEY_ID})` } : undefined;

  if (reduced) {
    // Reduced motion shows the pre-keyed transparent PNG poster, never the video.
    return (
      <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={rootClass}>
        <span data-one-presence-artwork={target} data-one-presence-layer="current" className="absolute inset-0 size-full">
          <PresenceStill pose={stillPose(target)} presentation={presentation} />
        </span>
      </span>
    );
  }

  return (
    <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} data-one-presence-alpha={nativeAlpha ? "hevc" : "svg-key"} className={rootClass} style={keyed}>
      {useSvgWhiteKey ? <WhiteKeyFilter /> : null}
      {ONE_PRESENCE_STATES.map(pose => {
        const isShown = pose === shown;
        const underneath = !isShown && trail.includes(pose);
        const wanted = isShown || pose === target || underneath;
        const videoSrc = known && loaded.includes(pose)
          ? (nativeAlpha ? onePresenceAlphaVideoSrc(pose) : onePresenceVideoSrc(pose))
          : undefined;
        return (
          <PresenceVideoLayer key={pose} pose={pose} src={videoSrc}
            playback={!active ? "held" : wanted ? "playing" : "parked"}
            useWhiteKeyBackdrop={useSvgWhiteKey}
            layer={isShown ? "current" : pose === target ? "incoming" : "parked"}
            style={{
              opacity: isShown || underneath ? 1 : 0,
              zIndex: isShown ? 2 : underneath ? 1 : 0,
              // Only the layer arriving on top fades; the ones under it stay
              // opaque until it covers them. Over the still nothing fades in: the
              // still fades out instead, so the two never thin out together.
              transition: isShown && trail.some(pose => scene.ready.includes(pose)) ? `opacity ${pose === "connecting" ? connectingFadeInMs : fadeMs}ms ${easing}` : "none",
            }}
            onWarm={markWarm} onPresented={markPresented} onEnded={markEnded} onUnavailable={markUnavailable} />
        );
      })}
      <PresenceStill pose={stillPose(shown)} presentation={presentation}
        style={{ zIndex: 3, opacity: presented ? 0 : 1, transition: `opacity ${presented ? retireMs : fadeMs}ms ${easing}` }} />
    </span>
  );
}

function PresenceVideoLayer({ pose, src, playback, useWhiteKeyBackdrop, layer, style, onWarm, onPresented, onEnded, onUnavailable }: {
  pose: OnePresenceState;
  src: string | undefined;
  /** `held` pauses where the clip is; `parked` also returns it to its first frame. */
  playback: "playing" | "held" | "parked";
  useWhiteKeyBackdrop: boolean;
  layer: "current" | "incoming" | "parked";
  style: React.CSSProperties;
  onWarm: (pose: OnePresenceState) => void;
  onPresented: (pose: OnePresenceState) => void;
  onEnded: (pose: OnePresenceState) => void;
  onUnavailable: (pose: OnePresenceState) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  // Where the clip is in its pass. It outlives a pause, so coming back continues
  // from the frame on screen instead of seeking to the start and decoding again.
  const pass = useRef<"parked" | "opening" | "resting" | "running">("parked");
  const { loop, startSec, restSec, rate } = ONE_PRESENCE_VIDEO[pose];
  const latest = useRef({ onPresented });
  useLayoutEffect(() => { latest.current = { onPresented }; }, [onPresented]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (playback === "held") return;
    if (playback === "parked") {
      if (pass.current !== "parked") {
        // Back to the first frame while hidden, so the next start needs no seek.
        pass.current = "parked";
        rewind(video, startSec);
      }
      return;
    }
    const restMs = (restSec ?? 0) * 1000;
    let cancelled = false;
    let cancelFrame: (() => void) | undefined;
    let restTimer: number | undefined;
    const start = () => {
      if (rate) video.playbackRate = video.defaultPlaybackRate = rate;
      void Promise.resolve(video.play?.()).catch(() => undefined);
    };
    // Hold on the first frame, which faces the person, then play the clip.
    const rest = () => {
      pass.current = "resting";
      window.clearTimeout(restTimer);
      restTimer = window.setTimeout(() => {
        if (cancelled) return;
        pass.current = "running";
        rewind(video, startSec);
        start();
      }, restMs);
    };
    const begin = () => {
      if (cancelled) return;
      if (pass.current === "resting") {
        rest();
        return;
      }
      if (pass.current === "parked") {
        pass.current = "opening";
        rewind(video, startSec);
      }
      cancelFrame?.();
      cancelFrame = whenFramePresented(video, () => {
        if (cancelled) return;
        latest.current.onPresented(pose);
        if (pass.current !== "opening") return;
        pass.current = "running";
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
      // Activity disconnects effects while keeping the video mounted, so pause
      // here even when no further render follows. `pass` stays as it is.
      video.pause();
    };
  }, [playback, pose, rate, restSec, startSec]);

  return (
    <video ref={videoRef} src={src} muted loop={loop} playsInline preload="auto"
      disablePictureInPicture disableRemotePlayback tabIndex={-1} aria-hidden="true"
      data-one-presence-artwork={pose} data-one-presence-layer={layer}
      className={`absolute inset-0 size-full ${useWhiteKeyBackdrop ? "bg-white" : "bg-transparent"} object-contain`} style={style}
      onLoadedMetadata={(event) => { if (pass.current === "parked") rewind(event.currentTarget, startSec); }}
      onCanPlay={() => onWarm(pose)}
      onError={() => { onUnavailable(pose); onWarm(pose); }}
      onEnded={() => onEnded(pose)} />
  );
}
