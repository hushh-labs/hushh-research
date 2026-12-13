"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import NextImage from "next/image";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import {
  ONE_PRESENCE_FALLBACK,
  ONE_PRESENCE_MOTION,
  ONE_PRESENCE_ONE_SHOT,
  ONE_PRESENCE_STATES,
  ONE_PRESENCE_VIDEO,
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

// Reduced motion and poster fallbacks use the first frame of the pose's own clip
// as a still, so there is one artwork everywhere and never an older picture of
// the mascot. `connecting` and `waiting` share the resting pose, and `milestone`
// the answering one, because their first frames are not a pose worth holding.
const stillPose = (state: OnePresenceState): OnePresenceState =>
  state === "connecting" || state === "waiting" ? "connected" : state === "milestone" ? "answering" : state;

// Motion timings live in lib/motion/one-presence-motion.ts so crossfades and
// minimum dwell stay configurable in one place.
const { fadeMs, connectingFadeInMs, posterWaitMs, minDwellMs, easing } = ONE_PRESENCE_MOTION;
// Every video is mounted at once, but its file is requested one at a time in
// idle time after the visible pose has loaded, so opening the app never waits
// on seven downloads.
const warmOrder: readonly OnePresenceState[] = [
  "thinking", "working", "answering", "waiting", "connecting", "connected", "milestone",
];

// The clips are rendered on white, and H.264 has no alpha channel. Keying maps
// the flat white background (darkest channel 0.965 -> 0.992, background 0.996)
// directly to alpha 0 while keeping glossy highlights and body colour untouched.
const WHITE_KEY_PREFIX = "one-presence-white-key";
const WHITE_KEY_ALPHA_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    const alpha = Math.max(0, Math.min(1, 36.74 - 37.04 * (i / 255)));
    lut[i] = Math.round(alpha * 255);
  }
  return lut;
})();

/**
 * Keys near-white pixels to transparent alpha in-place on an RGBA buffer.
 * Returns the count of visible non-background pixels so blank/evicted video
 * frames can be rejected before overwriting the visible canvas.
 */
export function keyWhitePixelsToAlpha(data: Uint8ClampedArray): number {
  let visiblePixels = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]!;
    if (a === 0) continue;
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const darkest = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const keyed = WHITE_KEY_ALPHA_LUT[darkest]!;
    const nextAlpha = a === 255 ? keyed : (a * keyed + 127) >> 8;
    data[i + 3] = nextAlpha;
    if (nextAlpha > 32) visiblePixels += 1;
  }
  return visiblePixels;
}

function WhiteKeyFilter({ id }: { id: string }) {
  return (
    <svg aria-hidden="true" focusable="false" width="0" height="0" className="pointer-events-none absolute size-0">
      <filter id={id} colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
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

type KeyedSource = HTMLVideoElement | HTMLImageElement;
type KeyedCanvasRenderer = {
  draw: (source: KeyedSource) => boolean;
  dispose: () => void;
};

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  vec4 c = texture2D(u_tex, v_uv);
  float darkest = min(c.r, min(c.g, c.b));
  float a = c.a * clamp(36.74 - 37.04 * darkest, 0.0, 1.0);
  gl_FragColor = vec4(c.rgb * a, a);
}
`;

function isUnmockedJsdomCanvas(canvas: HTMLCanvasElement): boolean {
  if (typeof navigator === "undefined" || !/\bjsdom\b/i.test(navigator.userAgent)) {
    return false;
  }
  const fn = canvas.getContext as unknown as { mock?: unknown; _isMockFunction?: boolean };
  return !fn?.mock && !fn?._isMockFunction;
}

function createWebGlWhiteKeyRenderer(
  canvas: HTMLCanvasElement,
  onContextLost: () => void,
): KeyedCanvasRenderer | null {
  if (isUnmockedJsdomCanvas(canvas)) return null;
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl!.createShader(type);
    if (!shader) return null;
    gl!.shaderSource(shader, source);
    gl!.compileShader(shader);
    if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) {
      gl!.deleteShader(shader);
      return null;
    }
    return shader;
  };

  const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  const buffer = gl.createBuffer();
  const texture = gl.createTexture();
  if (!buffer || !texture) {
    if (buffer) gl.deleteBuffer(buffer);
    if (texture) gl.deleteTexture(texture);
    gl.deleteProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const posLoc = gl.getAttribLocation(program, "a_pos");
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const handleContextLost = (event: Event) => {
    event.preventDefault();
    onContextLost();
  };
  canvas.addEventListener("webglcontextlost", handleContextLost);

  return {
    draw: (source) => {
      if (!gl || gl.isContextLost()) return false;
      try {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return true;
      } catch {
        return false;
      }
    },
    dispose: () => {
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      if (gl && !gl.isContextLost()) {
        gl.deleteTexture(texture);
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      }
    },
  };
}

function create2dWhiteKeyRenderer(canvas: HTMLCanvasElement): KeyedCanvasRenderer | null {
  if (isUnmockedJsdomCanvas(canvas)) return null;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    return null;
  }
  if (!ctx) return null;

  const scratch = document.createElement("canvas");
  scratch.width = canvas.width;
  scratch.height = canvas.height;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  try {
    scratchCtx = scratch.getContext("2d", { willReadFrequently: true });
  } catch {
    return null;
  }
  if (!scratchCtx) return null;

  return {
    draw: (source) => {
      try {
        const w = canvas.width;
        const h = canvas.height;
        if (scratch.width !== w || scratch.height !== h) {
          scratch.width = w;
          scratch.height = h;
        }
        scratchCtx!.clearRect(0, 0, w, h);
        scratchCtx!.drawImage(source, 0, 0, w, h);
        const frame = scratchCtx!.getImageData(0, 0, w, h);
        const visible = keyWhitePixelsToAlpha(frame.data);
        if (visible === 0) return false;
        ctx!.putImageData(frame, 0, 0);
        return true;
      } catch {
        return false;
      }
    },
    dispose: () => {
      scratch.width = 0;
      scratch.height = 0;
    },
  };
}

let sharedProbeCanvas: HTMLCanvasElement | null = null;
let sharedProbeCtx: CanvasRenderingContext2D | null = null;

/**
 * Verifies on a 16x16 offscreen probe that a video frame actually contains
 * non-white mascot pixels (not an evicted iOS decoder surface or blank white
 * lead-in). Called only on pose entry or playback resume, never per frame.
 */
function hasVisibleMascotPixels(video: HTMLVideoElement): boolean {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return false;
  }
  if (typeof document === "undefined") return false;
  try {
    if (!sharedProbeCanvas) {
      sharedProbeCanvas = document.createElement("canvas");
      sharedProbeCanvas.width = 16;
      sharedProbeCanvas.height = 16;
      sharedProbeCtx = isUnmockedJsdomCanvas(sharedProbeCanvas)
        ? null
        : sharedProbeCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (!sharedProbeCtx) return true;
    sharedProbeCtx.clearRect(0, 0, 16, 16);
    sharedProbeCtx.drawImage(video, 0, 0, 16, 16);
    const frame = sharedProbeCtx.getImageData(0, 0, 16, 16);
    return keyWhitePixelsToAlpha(frame.data) >= 4;
  } catch {
    return false;
  }
}

const posterCache = new Map<string, HTMLImageElement>();

function loadPosterImage(src: string, onReady: (image: HTMLImageElement) => void): () => void {
  const existing = posterCache.get(src);
  if (existing && existing.complete && existing.naturalWidth > 0) {
    onReady(existing);
    return () => {};
  }
  let cancelled = false;
  const image = existing ?? new window.Image();
  if (!existing) {
    image.decoding = "async";
    image.src = src;
    posterCache.set(src, image);
  }
  const handleLoad = () => {
    if (!cancelled && image.naturalWidth > 0) onReady(image);
  };
  image.addEventListener("load", handleLoad);
  if (image.complete && image.naturalWidth > 0) handleLoad();
  return () => {
    cancelled = true;
    image.removeEventListener("load", handleLoad);
  };
}

function isIosRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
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
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoElementsRef = useRef<Partial<Record<OnePresenceState, HTMLVideoElement | null>>>({});
  const rendererRef = useRef<KeyedCanvasRenderer | null>(null);
  const [rendererMode, setRendererMode] = useState<"webgl" | "2d">("webgl");
  const [composited, setComposited] = useState(false);

  const rawInstanceId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const whiteKeyId = `${WHITE_KEY_PREFIX}-${rawInstanceId || "0"}`;
  const canvasResolution = presentation === "compact" ? 128 : 256;

  const { reduced, active, known } = usePresenceMode(surfaceRef);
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
  const visiblePose = reduced ? stillPose(target) : shown;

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
  const registerVideo = useCallback((pose: OnePresenceState, element: HTMLVideoElement | null) => {
    videoElementsRef.current[pose] = element;
  }, []);

  // Initialize GPU WebGL white-key renderer (or 2D LUT fallback if WebGL is
  // unavailable or evicted by iOS backgrounding). This guarantees true alpha
  // transparency on iOS WKWebView where SVG filters do not run on hardware
  // composited `<video>` layers.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let renderer: KeyedCanvasRenderer | null = null;
    if (rendererMode === "webgl") {
      renderer = createWebGlWhiteKeyRenderer(canvas, () => {
        setRendererMode("2d");
      });
    }
    if (!renderer) {
      renderer = create2dWhiteKeyRenderer(canvas);
    }
    rendererRef.current = renderer;
    if (!renderer) {
      setComposited(false);
    }
    return () => {
      renderer?.dispose();
      if (rendererRef.current === renderer) rendererRef.current = null;
    };
  }, [canvasResolution, reduced, rendererMode]);

  // Paint the keyed transparent poster immediately as a floor and pump live
  // video frames on top whenever the active pose has real non-blank pixels.
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    let disposed = false;
    let frameVerified = false;
    let cancelPump: (() => void) | undefined;

    const paintPoster = () =>
      loadPosterImage(onePresencePosterSrc(stillPose(visiblePose), presentation), (image) => {
        if (disposed) return;
        if (renderer.draw(image)) setComposited(true);
      });

    const cancelPoster = paintPoster();
    if (reduced) {
      return () => {
        disposed = true;
        cancelPoster();
      };
    }

    const video = videoElementsRef.current[visiblePose];
    if (!video) {
      return () => {
        disposed = true;
        cancelPoster();
      };
    }

    const paintVideoFrame = (requireProbe: boolean): boolean => {
      if (disposed || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return false;
      }
      if (requireProbe || !frameVerified) {
        if (!hasVisibleMascotPixels(video)) {
          frameVerified = false;
          return false;
        }
        frameVerified = true;
      }
      if (renderer.draw(video)) {
        setComposited(true);
        return true;
      }
      return false;
    };

    const scheduleNextFrame = () => {
      cancelPump?.();
      cancelPump = undefined;
      if (disposed || !active || video.paused || video.ended) return;
      if (typeof video.requestVideoFrameCallback === "function") {
        const id = video.requestVideoFrameCallback(() => {
          if (disposed) return;
          paintVideoFrame(false);
          scheduleNextFrame();
        });
        cancelPump = () => video.cancelVideoFrameCallback?.(id);
      } else {
        const id = window.requestAnimationFrame(() => {
          if (disposed) return;
          paintVideoFrame(false);
          scheduleNextFrame();
        });
        cancelPump = () => window.cancelAnimationFrame(id);
      }
    };

    const syncStaticOrPlaying = () => {
      if (disposed) return;
      const painted = paintVideoFrame(true);
      if (!painted) {
        // Keep the transparent poster visible whenever the decoder surface is
        // cold, suspended, or evicted by iOS.
        paintPoster();
      }
      if (active && !video.paused && !video.ended) {
        scheduleNextFrame();
      } else {
        cancelPump?.();
        cancelPump = undefined;
      }
    };

    const onPlay = () => {
      frameVerified = false;
      syncStaticOrPlaying();
    };
    const onPauseOrEnded = () => {
      cancelPump?.();
      cancelPump = undefined;
      if (!paintVideoFrame(true)) {
        paintPoster();
      }
    };
    const onVisibility = () => {
      if (!document.hidden) {
        frameVerified = false;
        syncStaticOrPlaying();
      }
    };

    video.addEventListener("loadeddata", syncStaticOrPlaying);
    video.addEventListener("seeked", syncStaticOrPlaying);
    video.addEventListener("timeupdate", syncStaticOrPlaying);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", syncStaticOrPlaying);
    video.addEventListener("pause", onPauseOrEnded);
    video.addEventListener("ended", onPauseOrEnded);
    document.addEventListener("visibilitychange", onVisibility);

    syncStaticOrPlaying();

    return () => {
      disposed = true;
      cancelPoster();
      cancelPump?.();
      video.removeEventListener("loadeddata", syncStaticOrPlaying);
      video.removeEventListener("seeked", syncStaticOrPlaying);
      video.removeEventListener("timeupdate", syncStaticOrPlaying);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", syncStaticOrPlaying);
      video.removeEventListener("pause", onPauseOrEnded);
      video.removeEventListener("ended", onPauseOrEnded);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, presentation, reduced, rendererMode, visiblePose]);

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
  // On iOS, pre-warm lightweight transparent-keyed posters instead of opening
  // seven concurrent hardware H.264 video decoders (which triggers AVFoundation
  // surface eviction and blanks the idle clip).
  useEffect(() => {
    if (reduced || !active) return;
    if (isIosRuntime()) {
      const cancels: Array<() => void> = [];
      const cancelIdle = whenIdle(() => {
        for (const pose of warmOrder) {
          cancels.push(loadPosterImage(onePresencePosterSrc(stillPose(pose), presentation), () => undefined));
        }
      });
      return () => {
        cancelIdle();
        cancels.forEach(cancel => cancel());
      };
    }
    if (!loaded.every(pose => scene.warm.includes(pose))) return;
    const next = warmOrder.find(pose => !loaded.includes(pose));
    if (!next) return;
    return whenIdle(() => setScene(scene => scene.loaded.includes(next) ? scene : { ...scene, loaded: [...scene.loaded, next] }));
  }, [active, loaded, presentation, reduced, scene.warm]);

  const rootClass = `block relative isolate overflow-hidden ${className ?? "size-11 shrink-0 md:size-18"}`;
  const fallbackKeyedStyle: React.CSSProperties | undefined = composited
    ? { opacity: 0.001 }
    : { filter: `url(#${whiteKeyId})` };
  const iosRuntime = isIosRuntime();

  if (reduced) {
    // Reduced motion shows the static reference image, never the video.
    return (
      <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={rootClass}>
        <WhiteKeyFilter id={whiteKeyId} />
        <span
          data-one-presence-artwork={target}
          data-one-presence-layer="current"
          className="absolute inset-0 size-full"
          style={fallbackKeyedStyle}
        >
          <NextImage
            src={onePresencePosterSrc(stillPose(target), presentation)}
            alt=""
            width={presentation === "compact" ? 256 : 720}
            height={presentation === "compact" ? 256 : 720}
            unoptimized
            loading="eager"
            decoding="async"
            className="absolute inset-0 size-full object-contain"
          />
        </span>
        <canvas
          key={rendererMode}
          ref={canvasRef}
          width={canvasResolution}
          height={canvasResolution}
          aria-hidden="true"
          data-one-presence-canvas="true"
          className="pointer-events-none absolute inset-0 z-10 size-full"
          style={{ opacity: composited ? 1 : 0 }}
        />
      </span>
    );
  }

  return (
    <span ref={surfaceRef} aria-hidden="true" data-one-presence-state={state} className={rootClass}>
      <WhiteKeyFilter id={whiteKeyId} />
      <span
        data-one-presence-video-layers="true"
        className="pointer-events-none absolute inset-0 size-full"
        style={fallbackKeyedStyle}
      >
        {ONE_PRESENCE_STATES.map(pose => {
          const isShown = pose === shown;
          const underneath = !isShown && trail.includes(pose);
          const running = active && (isShown || pose === target || underneath);
          const shouldAttachSrc = known && loaded.includes(pose) && (
            !iosRuntime || isShown || pose === target || underneath || pose === "connected"
          );
          return (
            <PresenceVideoLayer
              key={pose}
              pose={pose}
              src={shouldAttachSrc ? onePresenceVideoSrc(pose) : undefined}
              poster={isShown || pose === target ? onePresencePosterSrc(pose, presentation) : undefined}
              play={running}
              layer={isShown ? "current" : pose === target ? "incoming" : "parked"}
              style={{
                opacity: isShown || underneath ? 1 : 0,
                zIndex: isShown ? 2 : underneath ? 1 : 0,
                // Only the layer arriving on top fades; the ones under it stay
                // opaque until it covers them.
                transition: isShown ? `opacity ${pose === "connecting" ? connectingFadeInMs : fadeMs}ms ${easing}` : "none",
              }}
              onRegister={registerVideo}
              onWarm={markWarm}
              onPresented={markPresented}
              onEnded={markEnded}
              onUnavailable={markUnavailable}
            />
          );
        })}
      </span>
      <canvas
        key={rendererMode}
        ref={canvasRef}
        width={canvasResolution}
        height={canvasResolution}
        aria-hidden="true"
        data-one-presence-canvas="true"
        className="pointer-events-none absolute inset-0 z-10 size-full"
        style={{ opacity: composited ? 1 : 0 }}
      />
    </span>
  );
}

function PresenceVideoLayer({
  pose,
  src,
  poster,
  play,
  layer,
  style,
  onRegister,
  onWarm,
  onPresented,
  onEnded,
  onUnavailable,
}: {
  pose: OnePresenceState;
  src: string | undefined;
  poster: string | undefined;
  play: boolean;
  layer: "current" | "incoming" | "parked";
  style: React.CSSProperties;
  onRegister: (pose: OnePresenceState, element: HTMLVideoElement | null) => void;
  onWarm: (pose: OnePresenceState) => void;
  onPresented: (pose: OnePresenceState) => void;
  onEnded: (pose: OnePresenceState) => void;
  onUnavailable: (pose: OnePresenceState) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playing = useRef(false);
  const { loop, startSec, restSec, rate } = ONE_PRESENCE_VIDEO[pose];
  const latest = useRef({ onPresented });
  useLayoutEffect(() => { latest.current = { onPresented }; }, [onPresented]);

  useEffect(() => {
    onRegister(pose, videoRef.current);
    return () => onRegister(pose, null);
  }, [onRegister, pose]);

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
    const start = () => {
      if (rate) video.playbackRate = video.defaultPlaybackRate = rate;
      void Promise.resolve(video.play?.()).catch(() => undefined);
    };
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
  }, [play, pose, rate, restSec, startSec]);

  return (
    <video
      ref={videoRef}
      src={src}
      poster={poster}
      muted
      loop={loop}
      playsInline
      preload="auto"
      disablePictureInPicture
      disableRemotePlayback
      tabIndex={-1}
      aria-hidden="true"
      data-one-presence-artwork={pose}
      data-one-presence-layer={layer}
      className="absolute inset-0 size-full bg-transparent object-contain"
      style={style}
      onLoadedMetadata={(event) => { if (!playing.current) rewind(event.currentTarget, startSec); }}
      onCanPlay={() => onWarm(pose)}
      onError={() => { onUnavailable(pose); onWarm(pose); }}
      onEnded={() => onEnded(pose)}
    />
  );
}
