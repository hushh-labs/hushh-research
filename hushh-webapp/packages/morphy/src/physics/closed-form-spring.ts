/**
 * Refresh-rate-independent closed-form damped harmonic oscillator for 60Hz/120Hz UI physics.
 *
 * Parameterized by perceptual visual duration `visualDuration` (seconds) and `bounce` (0..0.35),
 * preserving C1 velocity continuity across interrupted gestures without main-thread React commits.
 */

export type ClosedFormSpringOptions = {
  /** Perceptual duration in seconds (e.g. 0.22..0.34). */
  visualDuration?: number;
  /** Perceptual bounce factor in [0, 0.35]. 0 is critically damped. */
  bounce?: number;
  /** Initial velocity in units per second (e.g. px/s). */
  initialVelocity?: number;
  /** Spatial rest threshold (e.g. 0.5..1.5 for px, 0.002 for unit progress). */
  restDelta?: number;
  /** Velocity rest threshold in units/s. */
  restSpeed?: number;
};

export type SpringSample = {
  value: number;
  velocity: number;
  done: boolean;
};

export function sampleClosedFormSpring(
  from: number,
  to: number,
  elapsedSeconds: number,
  options: ClosedFormSpringOptions = {},
): SpringSample {
  const T = Math.max(0.06, options.visualDuration ?? 0.28);
  const b = Math.max(0, Math.min(0.45, options.bounce ?? 0.06));
  const omega0 = (2 * Math.PI) / (1.2 * T);
  const zeta = Math.max(0.05, Math.min(1.2, 1 - b));
  const y0 = from - to;
  const v0 = Number.isFinite(options.initialVelocity) ? (options.initialVelocity as number) : 0;
  const restDelta = options.restDelta ?? 0.5;
  const restSpeed = options.restSpeed ?? 4;

  if (elapsedSeconds <= 0) {
    const alreadySettled = Math.abs(y0) <= restDelta && Math.abs(v0) <= restSpeed;
    return {
      value: alreadySettled ? to : from,
      velocity: alreadySettled ? 0 : v0,
      done: alreadySettled,
    };
  }

  const t = elapsedSeconds;
  let y = 0;
  let v = 0;

  if (zeta < 0.999) {
    const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
    const envelope = Math.exp(-zeta * omega0 * t);
    const cosTerm = Math.cos(omegaD * t);
    const sinTerm = Math.sin(omegaD * t);
    const bCoeff = (v0 + zeta * omega0 * y0) / omegaD;
    y = envelope * (y0 * cosTerm + bCoeff * sinTerm);
    v =
      envelope *
      ((bCoeff * omegaD - zeta * omega0 * y0) * cosTerm -
        (y0 * omegaD + zeta * omega0 * bCoeff) * sinTerm);
  } else if (zeta <= 1.001) {
    const envelope = Math.exp(-omega0 * t);
    const bCoeff = v0 + omega0 * y0;
    y = envelope * (y0 + bCoeff * t);
    v = envelope * (bCoeff - omega0 * (y0 + bCoeff * t));
  } else {
    const root = Math.sqrt(zeta * zeta - 1);
    const r1 = -omega0 * (zeta - root);
    const r2 = -omega0 * (zeta + root);
    const c2 = (v0 - r1 * y0) / (r2 - r1);
    const c1 = y0 - c2;
    const e1 = Math.exp(r1 * t);
    const e2 = Math.exp(r2 * t);
    y = c1 * e1 + c2 * e2;
    v = c1 * r1 * e1 + c2 * r2 * e2;
  }

  const done = (Math.abs(y) <= restDelta && Math.abs(v) <= restSpeed) || t >= T * 3.2;
  return {
    value: done ? to : to + y,
    velocity: done ? 0 : v,
    done,
  };
}

// One owner per live motion, independent of frame rate or number of tracks.
let activeMotions = 0;
const idleTasks = new Set<() => void>();

export function isMotionActive(): boolean {
  return activeMotions > 0;
}

export function beginMotion(): () => void {
  activeMotions++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeMotions--;
    for (const run of idleTasks) {
      if (isMotionActive()) break; // A preceding task may start another motion.
      run();
    }
  };
}

/** Let motion settle first, without starving work during a long gesture. */
export function afterMotion(task: () => void): () => void {
  if (!isMotionActive()) {
    task();
    return () => {};
  }
  const cancel = () => {
    idleTasks.delete(run);
    clearTimeout(timer);
  };
  const run = () => {
    cancel();
    task();
  };
  const timer = setTimeout(run, 120);
  idleTasks.add(run);
  return cancel;
}

export type SpringDriverHandle = {
  cancel: () => void;
  getState: () => { value: number; velocity: number; running: boolean };
};

export function runClosedFormSpring(params: {
  from: number;
  to: number;
  options?: ClosedFormSpringOptions;
  onUpdate: (value: number, velocity: number) => void;
  onComplete?: () => void;
}): SpringDriverHandle {
  const { from, to, options, onUpdate, onComplete } = params;
  const reduced = prefersReducedMotion();

  let currentValue = from;
  let currentVelocity = options?.initialVelocity ?? 0;
  let running = !reduced;
  let rafId = 0;

  if (reduced) {
    currentValue = to;
    currentVelocity = 0;
    onUpdate(to, 0);
    onComplete?.();
    return {
      cancel: () => undefined,
      getState: () => ({ value: currentValue, velocity: 0, running: false }),
    };
  }

  const startedAt = performance.now();

  const step = (now: number) => {
    if (!running) return;
    const elapsed = Math.max(0, (now - startedAt) / 1000);
    const sample = sampleClosedFormSpring(from, to, elapsed, options);
    currentValue = sample.value;
    currentVelocity = sample.velocity;
    try {
      onUpdate(sample.value, sample.velocity);
      if (!running) return;
      if (sample.done) {
        running = false;
        onComplete?.();
      } else {
        rafId = window.requestAnimationFrame(step);
      }
    } catch (error) {
      running = false;
      throw error;
    } finally {
      if (!running) endMotion();
    }
  };

  const endMotion = beginMotion();
  try {
    rafId = window.requestAnimationFrame(step);
  } catch (error) {
    endMotion();
    throw error;
  }

  return {
    cancel: () => {
      if (!running) return;
      running = false;
      window.cancelAnimationFrame(rafId);
      endMotion();
    },
    getState: () => ({ value: currentValue, velocity: currentVelocity, running }),
  };
}

/**
 * Named physical springs. Every surface that moves reads one of these, so a
 * tap, a gesture release and the CSS transition generated from the same preset
 * feel identical. `visualDuration` is Apple's perceptual duration
 * (response = 1.2 x visualDuration); `bounce` 0 is critically damped.
 */
export const SPRING_PRESETS = {
  /** Every other surface: critically damped, no bounce. The default for new motion. */
  default: { visualDuration: 0.28, bounce: 0 },
  /** Side drawers and panes: critically damped, 0.38 s response, visually settled in ~0.45 s like UIKit drawers, no bounce. */
  drawer: { visualDuration: 0.32, bounce: 0, restDelta: 0.5, restSpeed: 10 },
  /**
   * Press-release of small controls only (segmented thumb, toggles, chips):
   * the one preset with a trace of overshoot. Never use it for panes, sheets,
   * pagers or anything that travels.
   */
  press: { visualDuration: 0.24, bounce: 0.06 },
  /** Native route push (drill-in): critically damped, 0.22 s perceptual duration, zero overshoot. */
  routePush: { visualDuration: 0.22, bounce: 0 },
  /** Native route pop (back) & subtle peer-tab glide: critically damped, 0.19 s perceptual duration, zero overshoot. */
  routePop: { visualDuration: 0.19, bounce: 0 },
  /** Native fullscreen modal route rise/dismiss: critically damped, 0.22 s perceptual duration, zero overshoot. */
  routeModal: { visualDuration: 0.22, bounce: 0 },
} as const satisfies Record<string, ClosedFormSpringOptions>;

export type SpringPresetName = keyof typeof SPRING_PRESETS;

/** Seconds a zero-velocity unit move takes to come within `residual` of rest. */
export function springSettleSeconds(options: ClosedFormSpringOptions, residual = 0.005): number {
  const unit = { ...options, initialVelocity: 0, restDelta: 0, restSpeed: 0 };
  const T = Math.max(0.06, options.visualDuration ?? 0.28);
  const limit = T * 3.2;
  for (let t = 0.001; t < limit; t += 0.001) {
    // Settled once the remaining travel stays inside `residual` from here on.
    if (Math.abs(1 - sampleClosedFormSpring(0, 1, t, unit).value) <= residual &&
        Math.abs(1 - sampleClosedFormSpring(0, 1, t + 0.05, unit).value) <= residual) return t;
  }
  return limit;
}

/**
 * The same spring as a CSS `linear()` easing for zero-velocity transitions
 * (tap open and close). Compositor-only, no script per frame.
 */
export function springLinearEasing(
  options: ClosedFormSpringOptions,
  { residual = 0.005, points = 48 }: { residual?: number; points?: number } = {},
): { durationMs: number; easing: string } {
  const seconds = springSettleSeconds(options, residual);
  const unit = { ...options, initialVelocity: 0, restDelta: 0, restSpeed: 0 };
  const stops: string[] = ["0"];
  for (let i = 1; i < points; i += 1) {
    const value = sampleClosedFormSpring(0, 1, (seconds * i) / points, unit).value;
    stops.push(String(Number(value.toFixed(4))));
  }
  stops.push("1");
  return { durationMs: Math.round(seconds * 1000), easing: `linear(${stops.join(", ")})` };
}

export type CompositorSpringTrack = {
  element: HTMLElement;
  /** `borderRadius` only corrects the corners of a surface this spring scales. */
  property: "transform" | "opacity" | "borderRadius";
  format: (value: number, velocity: number) => string;
};

function prefersReducedMotion(): boolean {
  return typeof window === "undefined" ||
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

/**
 * Drives one closed-form spring on several compositor properties at once via
 * the Web Animations API (`transform` / `opacity` only), so a panel and its
 * scrim share a single timeline. The inline style holds the endpoint before
 * the animation starts: when it finishes there is no frame that shows the
 * start value, and `cancel()` commits the exact mid-flight sample so a re-grab
 * continues from where the surface is drawn, with its velocity.
 */
export function runCompositorSpring(params: {
  tracks: CompositorSpringTrack[];
  from: number;
  to: number;
  options?: ClosedFormSpringOptions;
  onUpdate?: (value: number, velocity: number) => void;
  onComplete?: () => void;
}): SpringDriverHandle {
  const { tracks, from, to, options, onUpdate, onComplete } = params;
  const writeAll = (value: number, velocity: number) => {
    for (const track of tracks) track.element.style[track.property] = track.format(value, velocity);
  };

  if (tracks.length === 0 || prefersReducedMotion()) {
    writeAll(to, 0);
    onUpdate?.(to, 0);
    onComplete?.();
    return {
      cancel: () => undefined,
      getState: () => ({ value: to, velocity: 0, running: false }),
    };
  }

  if (tracks.some((track) => typeof track.element.animate !== "function")) {
    return runClosedFormSpring({
      from,
      to,
      options,
      onUpdate: (value, velocity) => {
        writeAll(value, velocity);
        onUpdate?.(value, velocity);
      },
      onComplete,
    });
  }

  const T = Math.max(0.06, options?.visualDuration ?? 0.28);
  const maxDurationSec = T * 3.2;
  // One keyframe per 120 Hz frame keeps linear interpolation sub-pixel even
  // where a velocity-seeded curve bends hardest.
  let settleSec = maxDurationSec;
  for (let t = 1 / 120; t < maxDurationSec; t += 1 / 120) {
    if (sampleClosedFormSpring(from, to, t, options).done) {
      settleSec = t;
      break;
    }
  }
  const steps = Math.max(24, Math.ceil(settleSec * 120));
  const samples: SpringSample[] = [];
  for (let i = 0; i <= steps; i += 1) {
    samples.push(i === steps
      ? { value: to, velocity: 0, done: true }
      : sampleClosedFormSpring(from, to, (settleSec * i) / steps, options));
  }

  let running = true;
  let settledValue = to;
  let settledVelocity = 0;
  const startedAt = performance.now();
  const animations: Animation[] = [];
  writeAll(to, 0);
  try {
    for (const track of tracks) {
      animations.push(track.element.animate(
        samples.map((sample) => ({ [track.property]: track.format(sample.value, sample.velocity) })),
        { duration: Math.max(16, Math.round(settleSec * 1000)), easing: "linear", fill: "none" },
      ));
    }
  } catch {
    for (const animation of animations) animation.cancel();
    return runClosedFormSpring({
      from,
      to,
      options,
      onUpdate: (value, velocity) => {
        writeAll(value, velocity);
        onUpdate?.(value, velocity);
      },
      onComplete,
    });
  }

  const readCurrentSample = () => {
    if (!running) return { value: settledValue, velocity: settledVelocity };
    const lead = animations[0];
    const currentMs = lead && typeof lead.currentTime === "number"
      ? lead.currentTime
      : performance.now() - startedAt;
    const sample = sampleClosedFormSpring(from, to, Math.max(0, currentMs / 1000), options);
    return { value: sample.value, velocity: sample.velocity };
  };

  const lead = animations[0]!;
  const endMotion = beginMotion();
  lead.onfinish = () => {
    if (!running) return;
    running = false;
    try {
      onUpdate?.(to, 0);
      onComplete?.();
    } finally {
      endMotion();
    }
  };

  const cancel = () => {
    if (!running) return;
    const snap = readCurrentSample();
    running = false;
    try {
      settledValue = snap.value;
      settledVelocity = snap.velocity;
      writeAll(snap.value, snap.velocity);
      for (const animation of animations) {
        try {
          animation.cancel();
        } catch {
          // Already cancelled.
        }
      }
      onUpdate?.(snap.value, snap.velocity);
    } finally {
      endMotion();
    }
  };
  lead.oncancel = cancel;

  return {
    cancel,
    getState: () => {
      const snap = readCurrentSample();
      return { value: snap.value, velocity: snap.velocity, running };
    },
  };
}

/** Single-element transform spring; see `runCompositorSpring`. */
export function runCompositorTransformSpring(params: {
  element: HTMLElement | null;
  from: number;
  to: number;
  options?: ClosedFormSpringOptions;
  formatTransform: (value: number, velocity: number) => string;
  onUpdate?: (value: number, velocity: number) => void;
  onComplete?: () => void;
}): SpringDriverHandle {
  const { element, formatTransform, ...rest } = params;
  return runCompositorSpring({
    ...rest,
    tracks: element ? [{ element, property: "transform", format: formatTransform }] : [],
  });
}

/** Rolling 80ms pointer velocity estimator (returns px/second). */
export function createPointerVelocityTracker() {
  const samples: Array<{ x: number; t: number }> = [];

  return {
    reset(x: number, timeMs: number) {
      samples.length = 0;
      samples.push({ x, t: timeMs });
    },
    push(x: number, timeMs: number) {
      samples.push({ x, t: timeMs });
      const cutoff = timeMs - 90;
      while (samples.length > 2 && samples[0]!.t < cutoff) {
        samples.shift();
      }
    },
    velocityPxPerSec(nowMs?: number): number {
      if (samples.length < 2) return 0;
      const latest = samples[samples.length - 1]!;
      if (nowMs !== undefined && nowMs - latest.t > 90) return 0;
      const anchor = samples[0]!;
      const dt = (latest.t - anchor.t) / 1000;
      if (dt <= 0.002) return 0;
      return Math.max(-4200, Math.min(4200, (latest.x - anchor.x) / dt));
    },
  };
}
