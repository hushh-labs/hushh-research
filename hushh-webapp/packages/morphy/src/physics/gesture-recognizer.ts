// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * One pan recognizer for every Morphy surface that follows a finger: drawers,
 * the `SwipeViews` pager and swipe rows. It is a pure state machine with no DOM
 * or React dependency, so each surface keeps its own event wiring and frame
 * writer while the arbitration rules stay identical everywhere:
 *
 * - scroll-first lockout: a pan that starts within `scrollLockoutMs` of the
 *   last scroll is refused, so momentum scrolling never turns into a drawer;
 * - horizontal (or vertical) cone: the first `slopPx` of travel decides the
 *   axis, and a movement more than `coneDeg` off the axis fails the gesture;
 * - 1:1 tracking from the recognition point: the reported offset starts at 0
 *   on the frame the gesture is recognized, so the surface never jumps by the
 *   slop distance;
 * - velocity: a rolling pointer velocity estimate (px/s) for release physics;
 * - rubber-band: travel beyond `bounds` is resisted with the iOS curve;
 * - edge handoff: an optional start lane restricts recognition to touches
 *   that begin near a screen edge.
 */
import { createPointerVelocityTracker } from "./closed-form-spring";
import { rubberBand } from "./gesture-frame";

export type GestureAxis = "x" | "y";
export type GestureDirection = -1 | 0 | 1;
export type GesturePhase = "idle" | "possible" | "tracking" | "failed" | "ended";

export type GestureEdgeLane = {
  /** Which viewport edge the touch must start from. */
  side: "left" | "right" | "top" | "bottom";
  /** Width of the start lane measured from that edge, in px. */
  lanePx: number;
  /** Viewport extent along the edge axis (needed for `right` / `bottom`). */
  viewportPx?: number;
};

export type GestureRecognizerConfig = {
  axis: GestureAxis;
  /** Allowed sign of travel along the axis once recognized; 0 accepts both. */
  direction?: GestureDirection;
  /** Travel (px) before the recognizer decides. */
  slopPx?: number;
  /** Maximum angle between the movement and the axis, in degrees. */
  coneDeg?: number;
  /** Refuse to start this long (ms) after the last scroll event. */
  scrollLockoutMs?: number;
  /** Travel (px) a release must exceed to count as a flick. */
  flickMinDistancePx?: number;
  /** Release speed (px/s) a release must exceed to count as a flick. */
  flickMinVelocityPxPerSec?: number;
  /** Offset bounds; travel beyond them is rubber-banded. */
  bounds?: { min: number; max: number; dimension?: number };
  /** Optional edge start lane. */
  edge?: GestureEdgeLane;
};

export type GesturePoint = { x: number; y: number; timeMs: number };

export type GestureFrame = {
  phase: GesturePhase;
  /** Offset along the axis since recognition, rubber-banded to `bounds`. */
  offset: number;
  /** Offset along the axis since recognition, without rubber-banding. */
  rawOffset: number;
  /** Signed velocity along the axis, px/s. */
  velocity: number;
};

export type GestureRelease = GestureFrame & {
  /** -1 or 1 when the release is a flick in that direction, otherwise 0. */
  flick: GestureDirection;
};

export const GESTURE_DEFAULTS = {
  slopPx: 10,
  coneDeg: 24,
  scrollLockoutMs: 180,
  flickMinDistancePx: 40,
  flickMinVelocityPxPerSec: 400,
} as const;

export type GestureRecognizer = {
  readonly phase: GesturePhase;
  begin(point: GesturePoint, context?: { lastScrollAtMs?: number | null }): GesturePhase;
  move(point: GesturePoint): GestureFrame;
  end(timeMs: number): GestureRelease;
  cancel(): void;
};

function inEdgeLane(edge: GestureEdgeLane, point: GesturePoint): boolean {
  switch (edge.side) {
    case "left":
      return point.x <= edge.lanePx;
    case "top":
      return point.y <= edge.lanePx;
    case "right":
      return edge.viewportPx !== undefined && point.x >= edge.viewportPx - edge.lanePx;
    case "bottom":
      return edge.viewportPx !== undefined && point.y >= edge.viewportPx - edge.lanePx;
  }
}

function applyBounds(value: number, bounds: GestureRecognizerConfig["bounds"]): number {
  if (!bounds) return value;
  const dimension = bounds.dimension ?? 40;
  if (value > bounds.max) return bounds.max + rubberBand(value - bounds.max, dimension);
  if (value < bounds.min) return bounds.min - rubberBand(bounds.min - value, dimension);
  return value;
}

export function createGestureRecognizer(config: GestureRecognizerConfig): GestureRecognizer {
  const slop = config.slopPx ?? GESTURE_DEFAULTS.slopPx;
  const cone = Math.tan(((config.coneDeg ?? GESTURE_DEFAULTS.coneDeg) * Math.PI) / 180);
  const lockout = config.scrollLockoutMs ?? GESTURE_DEFAULTS.scrollLockoutMs;
  const flickDistance = config.flickMinDistancePx ?? GESTURE_DEFAULTS.flickMinDistancePx;
  const flickVelocity = config.flickMinVelocityPxPerSec ?? GESTURE_DEFAULTS.flickMinVelocityPxPerSec;
  const direction = config.direction ?? 0;
  const along = (p: GesturePoint) => (config.axis === "x" ? p.x : p.y);
  const across = (p: GesturePoint) => (config.axis === "x" ? p.y : p.x);
  const tracker = createPointerVelocityTracker();

  let phase: GesturePhase = "idle";
  let start: GesturePoint | null = null;
  let anchor = 0;
  let rawOffset = 0;
  let lastTime = 0;

  const frame = (): GestureFrame => ({
    phase,
    rawOffset,
    offset: applyBounds(rawOffset, config.bounds),
    velocity: phase === "tracking" || phase === "ended" ? tracker.velocityPxPerSec(lastTime) : 0,
  });

  return {
    get phase() {
      return phase;
    },
    begin(point, context) {
      rawOffset = 0;
      start = point;
      lastTime = point.timeMs;
      const lastScroll = context?.lastScrollAtMs;
      if (lastScroll != null && point.timeMs - lastScroll < lockout) {
        phase = "failed";
        return phase;
      }
      if (config.edge && !inEdgeLane(config.edge, point)) {
        phase = "failed";
        return phase;
      }
      phase = "possible";
      return phase;
    },
    move(point) {
      lastTime = point.timeMs;
      if (!start || phase === "failed" || phase === "ended" || phase === "idle") return frame();
      if (phase === "possible") {
        const d = along(point) - along(start);
        const c = across(point) - across(start);
        if (Math.hypot(d, c) < slop) return frame();
        const offAxis = Math.abs(c) > Math.abs(d) * cone;
        const wrongWay = direction !== 0 && Math.sign(d) !== direction;
        if (offAxis || wrongWay) {
          phase = "failed";
          return frame();
        }
        phase = "tracking";
        anchor = along(point);
        tracker.reset(anchor, point.timeMs);
        rawOffset = 0;
        return frame();
      }
      tracker.push(along(point), point.timeMs);
      rawOffset = along(point) - anchor;
      return frame();
    },
    end(timeMs) {
      lastTime = timeMs;
      if (phase !== "tracking") {
        const failed = { ...frame(), phase: phase === "possible" ? ("failed" as const) : phase, flick: 0 as const };
        phase = "idle";
        start = null;
        return failed;
      }
      phase = "ended";
      const released = frame();
      const flick: GestureDirection =
        Math.abs(released.rawOffset) >= flickDistance && Math.abs(released.velocity) >= flickVelocity
          ? (Math.sign(released.velocity) as GestureDirection)
          : 0;
      phase = "idle";
      start = null;
      return { ...released, phase: "ended", flick };
    },
    cancel() {
      phase = "idle";
      start = null;
      rawOffset = 0;
    },
  };
}
