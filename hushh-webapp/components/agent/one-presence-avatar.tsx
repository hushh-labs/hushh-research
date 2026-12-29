"use client";

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import NextImage from "next/image";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import {
  ONE_PRESENCE_FALLBACK,
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_ONE_SHOT,
  ONE_PRESENCE_STATES,
  ONE_PRESENCE_VIDEO,
  ONE_PRESENCE_WEBP_PASS_MS,
  loadOnePresenceWebp,
  onePresenceAlphaVideoSrc,
  onePresencePosterSrc,
  type OnePresenceAlphaMode,
  type OnePresenceState,
} from "@/lib/motion/one-presence-motion";

export { ONE_PRESENCE_STATES, type OnePresenceState };
export type PresenceAlphaFormat = OnePresenceAlphaMode;
export interface PresenceAlphaProbe {
  userAgent?: string;
  maxTouchPoints?: number;
  capacitorPlatform?: string;
  canPlayType?: (mimeType: string) => string;
}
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

const VP9_WEBM_MIME_PROBES = [
  'video/webm; codecs="vp9"',
  'video/webm; codecs="vp09.00.10.08"',
] as const;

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

function presenceEngine({ userAgent, maxTouchPoints, capacitorPlatform }: PresenceAlphaProbe): "apple" | "android" | "other" {
  const platform =
    capacitorPlatform ??
    (typeof window !== "undefined"
      ? (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
      : undefined);
  if (platform === "ios") return "apple";
  if (platform === "android") return "android";
  const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const touchPoints =
    maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints ?? 0 : 0);
  if (/\b(iPhone|iPad|iPod)\b/i.test(ua)) return "apple";
  if (/\bMacintosh\b/i.test(ua) && touchPoints > 1) return "apple";
  if (/\bAndroid\b/i.test(ua)) return "android";
  // An Android tablet, or a phone asked for the desktop site, calls itself Linux.
  if (/\bX11; Linux\b/i.test(ua) && touchPoints > 1) return "android";
  return /\bSafari\b/i.test(ua) &&
    !/\b(Chrome|HeadlessChrome|CriOS|Chromium|Edg|OPR|Firefox|FxiOS)\b/i.test(ua)
    ? "apple"
    : "other";
}

/**
 * Selects the true-alpha mascot playback tier for the current engine:
 * - `"hevc"`: Apple WebKit / iOS Capacitor / iPhone / iPad / Safari (VideoToolbox HEVC-with-Alpha `.mov`).
 * - `"webp"`: Android WebView and Android browsers (animated `.webp` in an `<img>`). Their hardware VP9
 *   decoder can drop the alpha plane, which paints a dark square, and no probe reports that beforehand.
 * - `"vp9"`: desktop Chromium / Chrome / Edge / Firefox / Opera supporting VP9 WebM (`.webm`, `alpha_mode=1`).
 * - `"still"`: Engines that support neither alpha video codec render pre-keyed transparent PNG stills only.
 */
export function resolvePresenceAlphaFormat(probe: PresenceAlphaProbe = {}): PresenceAlphaFormat {
  const engine = presenceEngine(probe);
  if (engine === "apple") return "hevc";
  if (engine === "android") return "webp";
  const canPlay =
    probe.canPlayType ??
    (typeof document !== "undefined"
      ? (() => {
          const video = document.createElement("video");
          return typeof video.canPlayType === "function"
            ? (mimeType: string) => video.canPlayType(mimeType)
            : undefined;
        })()
      : undefined);
  if (canPlay && VP9_WEBM_MIME_PROBES.some((mimeType) => canPlay(mimeType) !== "")) {
    return "vp9";
  }
  return "still";
}

function usePresenceMode(surfaceRef: React.RefObject<HTMLSpanElement | null>) {
  // `known` stays false until the first read of reduced motion and native alpha
  // video capability, so reduced-motion and still-only engines never mount or
  // request any video.
  const [mode, setMode] = useState<{
    reduced: boolean;
    active: boolean;
    known: boolean;
    alphaFormat: PresenceAlphaFormat;
  }>({ reduced: false, active: false, known: false, alphaFormat: "still" });
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const alphaFormat = resolvePresenceAlphaFormat();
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
      const wanted =
        alphaFormat !== "still" &&
        visible &&
        !reduced &&
        !document.hidden &&
        appInteractionCoordinator.getLifecycleSnapshot().state === "active";
      // Stopping is immediate; starting waits for the arrival to be painted.
      const apply = (arrived: boolean) => setMode((current) => {
        const active = wanted && (arrived || current.active);
        return current.known &&
          current.reduced === reduced &&
          current.active === active &&
          current.alphaFormat === alphaFormat
          ? current
          : { reduced, active, known: true, alphaFormat };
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
 * Every pose is its own long-lived clip layer (a video, or an image on
 * Android), mounted for the life of the avatar. `shown` is the opaque layer on top, `trail` the layers still visible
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
  const { reduced, active, known, alphaFormat } = usePresenceMode(surfaceRef);
  // `connecting` and `milestone` play once; when the clip ends the resting pose
  // takes over even while the caller still reports that state.
  const [endedOneShot, setEndedOneShot] = useState<OnePresenceState | null>(null);
  useEffect(() => {
    if (state !== endedOneShot) setEndedOneShot(null);
  }, [endedOneShot, state]);
  // A clip that cannot be loaded shows its fallback pose (or stays on transparent
  // stills when all poses fail) so the surface never drops to a blank box.
  const [unavailable, setUnavailable] = useState<readonly OnePresenceState[]>([]);
  const allVideoFailed = ONE_PRESENCE_STATES.every((pose) => unavailable.includes(pose));
  const clipFormat = alphaFormat === "still" ? null : alphaFormat;
  const showVideo = known && !reduced && clipFormat !== null && !allVideoFailed;
  const effectiveAlpha: PresenceAlphaFormat = showVideo && clipFormat ? clipFormat : "still";

  const handedOver: OnePresenceState = state === endedOneShot ? "connected" : state;
  const fallback = ONE_PRESENCE_FALLBACK[handedOver];
  const target: OnePresenceState = fallback && unavailable.includes(handedOver) ? fallback : handedOver;

  const [scene, setScene] = useState<Scene>(() => {
    // Opening starts from the resting pose underneath, so any opening lead-in
    // never shows an empty surface.
    const shown = state === "connecting" ? "connected" : state;
    return { shown, trail: [], loaded: shown === state ? [shown] : [shown, state], warm: [], ready: [] };
  });
  const committedAt = useRef(Number.NEGATIVE_INFINITY);
  // The incoming layer exists in the same render as the new state so it can
  // start loading at once.
  if (!scene.loaded.includes(target)) setScene({ ...scene, loaded: [...scene.loaded, target] });
  const { shown, trail, loaded } = scene;
  const awaiting = shown !== target;
  const targetReady = scene.ready.includes(target) && !unavailable.includes(target);

  const markWarm = useCallback((pose: OnePresenceState) => {
    setScene(scene => scene.warm.includes(pose) ? scene : { ...scene, warm: [...scene.warm, pose] });
  }, []);
  const markPresented = useCallback((pose: OnePresenceState) => {
    setScene(scene => scene.ready.includes(pose) ? scene : { ...scene, ready: [...scene.ready, pose] });
  }, []);
  const markEnded = useCallback((pose: OnePresenceState) => {
    if (ONE_PRESENCE_ONE_SHOT.includes(pose)) setEndedOneShot(pose);
  }, []);
  const markEmptied = useCallback((pose: OnePresenceState) => {
    setScene(scene =>
      scene.ready.includes(pose)
        ? { ...scene, ready: scene.ready.filter(item => item !== pose) }
        : scene,
    );
  }, []);
  const markUnavailable = useCallback((pose: OnePresenceState) => {
    setUnavailable(list => list.includes(pose) ? list : [...list, pose]);
    markEmptied(pose);
  }, [markEmptied]);

  // When video layers unmount (for example when reduced motion is turned on),
  // forget previously presented frames so re-enabling video keeps the still
  // visible until the newly mounted clip paints a fresh frame.
  useEffect(() => {
    if (showVideo) return;
    setScene(current =>
      current.ready.length === 0 && current.warm.length === 0 && current.trail.length === 0
        ? current
        : { ...current, trail: [], warm: [], ready: [] },
    );
  }, [showVideo]);

  // Show the newest pose as soon as it is really moving. Every layer keeps
  // playing through the crossfade, so no pose ever freezes while another one
  // takes over.
  useLayoutEffect(() => {
    if (!showVideo || !awaiting) return;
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
  }, [active, awaiting, showVideo, target, targetReady]);

  // Retire the layers underneath once the new pose is fully opaque. They pause
  // on their first frame, ready to start again with no seek.
  const retireMs = shown === "connecting" ? connectingFadeInMs : fadeMs;
  const retireTrail = useEffectEvent(() => {
    setScene(scene => ({
      ...scene, trail: [], ready: scene.ready.filter(pose => pose === scene.shown || pose === target),
    }));
  });
  useEffect(() => {
    if (!trail.length) return;
    const timer = window.setTimeout(() => retireTrail(), retireMs);
    return () => window.clearTimeout(timer);
  }, [retireMs, trail]);

  // Warm the other poses after the visible one has data, one file at a time.
  useEffect(() => {
    if (!showVideo || !active) return;
    if (!loaded.every(pose => scene.warm.includes(pose))) return;
    const next = warmOrder.find(pose => !loaded.includes(pose));
    if (!next) return;
    return whenIdle(() => setScene(scene => scene.loaded.includes(next) ? scene : { ...scene, loaded: [...scene.loaded, next] }));
  }, [active, loaded, scene.warm, showVideo]);

  // Until the shown clip has presented a real decoded frame (and has not errored),
  // the transparent still stays at opacity 1 on top, then fades out cleanly.
  const shownFailed = unavailable.includes(shown);
  // A paused video keeps its frame, but an image cannot pause: it is emptied, so
  // the still has to be back at full strength in the same commit.
  const emptied = clipFormat === "webp" && !active;
  const presented = showVideo && scene.ready.includes(shown) && !shownFailed && !emptied;
  const rootClass = `block relative isolate overflow-hidden ${className ?? "size-11 shrink-0 md:size-18"}`;

  return (
    <span
      ref={surfaceRef}
      aria-hidden="true"
      data-one-presence-state={state}
      data-one-presence-alpha={effectiveAlpha}
      className={rootClass}
    >
      {showVideo && clipFormat
        ? ONE_PRESENCE_STATES.map(pose => {
            const isShown = pose === shown;
            const underneath = !isShown && trail.includes(pose);
            const failed = unavailable.includes(pose);
            const wanted = isShown || pose === target || underneath;
            const layer: PresenceLayerProps = {
              pose,
              playback: !active || failed ? "held" : wanted ? "playing" : "parked",
              layer: isShown ? "current" : pose === target ? "incoming" : "parked",
              style: {
                opacity: isShown && !failed ? 1 : 0,
                zIndex: isShown ? 2 : underneath ? 1 : 0,
                // The clips are transparent, so the arriving pose cannot cover the
                // one below it. That one leaves in the second half of the same
                // fade: no old arm behind the new pose, and never a thin moment.
                // Over the still nothing fades in: the still fades out instead.
                transition: failed ? "none" : isShown && trail.some(p => scene.ready.includes(p) && !unavailable.includes(p))
                  ? `opacity ${pose === "connecting" ? connectingFadeInMs : fadeMs}ms ${easing}`
                  : underneath ? `opacity ${retireMs / 2}ms ${easing} ${retireMs / 2}ms` : "none",
              },
              onWarm: markWarm,
              onPresented: markPresented,
              onEnded: markEnded,
              onUnavailable: markUnavailable,
            };
            return clipFormat === "webp" ? (
              <PresenceImageLayer key={pose} {...layer} requested={loaded.includes(pose)} onEmptied={markEmptied} />
            ) : (
              <PresenceVideoLayer
                key={pose}
                {...layer}
                src={loaded.includes(pose) ? onePresenceAlphaVideoSrc(pose, clipFormat) : undefined}
              />
            );
          })
        : null}
      <span
        data-one-presence-artwork={showVideo ? undefined : target}
        data-one-presence-layer={showVideo ? undefined : "current"}
        className="absolute inset-0 size-full"
        style={showVideo ? { zIndex: 3, pointerEvents: "none" } : undefined}
      >
        <PresenceStill
          pose={stillPose(showVideo ? shown : target)}
          presentation={presentation}
          style={
            showVideo
              ? {
                  zIndex: 3,
                  opacity: presented ? 0 : 1,
                  transition: shownFailed || emptied ? "none" : `opacity ${presented ? retireMs : fadeMs}ms ${easing}`,
                }
              : undefined
          }
        />
      </span>
    </span>
  );
}

type PresenceLayerProps = {
  pose: OnePresenceState;
  /** `held` pauses where the clip is; `parked` also returns it to its first frame. */
  playback: "playing" | "held" | "parked";
  layer: "current" | "incoming" | "parked";
  style: React.CSSProperties;
  onWarm: (pose: OnePresenceState) => void;
  onPresented: (pose: OnePresenceState) => void;
  onEnded: (pose: OnePresenceState) => void;
  onUnavailable: (pose: OnePresenceState) => void;
};

/**
 * The Android layer. An `<img>` cannot be paused, sought or asked where it is, so
 * the layer holds a picture only while its pose plays, and every start is a fresh
 * address for the same bytes: that is what makes the browser begin again at the
 * first frame, and an empty layer is what keeps it from decoding out of sight.
 * The rest and the speed of the idle clip are inside its file.
 */
function PresenceImageLayer({ pose, requested, playback, layer, style, onWarm, onPresented, onEnded, onUnavailable, onEmptied }: PresenceLayerProps & {
  requested: boolean;
  /** The layer no longer holds a frame, so it must not count as presented. */
  onEmptied: (pose: OnePresenceState) => void;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  const [clip, setClip] = useState<Blob | null>(null);
  const [presented, setPresented] = useState(false);
  const passMs = ONE_PRESENCE_WEBP_PASS_MS[pose];

  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    loadOnePresenceWebp(pose).then(
      blob => { if (!cancelled) setClip(blob); },
      () => { if (!cancelled) onUnavailable(pose); },
    ).finally(() => { if (!cancelled) onWarm(pose); });
    return () => { cancelled = true; };
  }, [onUnavailable, onWarm, pose, requested]);

  useEffect(() => {
    const image = imageRef.current;
    if (!image || !clip || playback !== "playing") return;
    const url = URL.createObjectURL(clip);
    let cancelled = false;
    let cancelPaint: (() => void) | undefined;
    image.src = url;
    image.decode().then(
      () => {
        if (cancelled) return;
        // Decoded is not yet on screen: the second frame follows the paint.
        cancelPaint = afterArrival(() => { setPresented(true); onPresented(pose); });
      },
      () => { if (!cancelled) onUnavailable(pose); },
    );
    return () => {
      cancelled = true;
      cancelPaint?.();
      image.removeAttribute("src");
      URL.revokeObjectURL(url);
      setPresented(false);
      onEmptied(pose);
    };
  }, [clip, onEmptied, onPresented, onUnavailable, playback, pose]);

  // A browser may not run an image that is still at opacity 0, so the pass counts
  // from when it is both on screen and shown. The file stops on its last frame,
  // so counting late only holds that frame a moment longer.
  const running = presented && layer === "current";
  useEffect(() => {
    if (!running || !passMs) return;
    const timer = window.setTimeout(() => onEnded(pose), passMs);
    return () => window.clearTimeout(timer);
  }, [onEnded, passMs, pose, running]);

  return (
    // eslint-disable-next-line @next/next/no-img-element -- its address is set per play, next/image cannot do that.
    <img ref={imageRef} alt="" aria-hidden="true" draggable={false}
      data-one-presence-artwork={pose} data-one-presence-layer={layer}
      className="absolute inset-0 size-full bg-transparent object-contain" style={style} />
  );
}

function PresenceVideoLayer({ pose, src, playback, layer, style, onWarm, onPresented, onEnded, onUnavailable }: PresenceLayerProps & {
  src: string | undefined;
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
    if (!video || !src) return;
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
  }, [playback, pose, rate, restSec, src, startSec]);

  return (
    <video ref={videoRef} src={src} muted loop={loop} playsInline preload="auto"
      disablePictureInPicture disableRemotePlayback tabIndex={-1} aria-hidden="true"
      data-one-presence-artwork={pose} data-one-presence-layer={layer}
      className="absolute inset-0 size-full bg-transparent object-contain" style={style}
      onLoadedMetadata={(event) => { if (pass.current === "parked") rewind(event.currentTarget, startSec); }}
      onCanPlay={() => onWarm(pose)}
      onError={() => { if (!src) return; onUnavailable(pose); onWarm(pose); }}
      onEnded={() => onEnded(pose)} />
  );
}
