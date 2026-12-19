// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Momentum and snap points, UIScrollView style. A released surface coasts with
 * exponential decay (`decelerationRate` per millisecond); a surface with snap
 * points (sheet detents, carousels, pickers) projects where that coast would
 * stop, picks the nearest snap point, and lands there with the critically
 * damped spring seeded by the release velocity, so the hand-off from finger
 * to physics keeps C1 continuity.
 */
import { runClosedFormSpring, SPRING_PRESETS, type ClosedFormSpringOptions, type SpringDriverHandle } from "./closed-form-spring";

/** UIScrollView.DecelerationRate.normal and .fast, per millisecond. */
export const DECELERATION_RATE = { normal: 0.998, fast: 0.99 } as const;

/** Where a coast that starts at `value` with `velocityPxPerSec` comes to rest. */
export function projectDecay(value: number, velocityPxPerSec: number, rate: number = DECELERATION_RATE.normal): number {
  return value + ((velocityPxPerSec / 1000) * rate) / (1 - rate);
}

/** Position and velocity of a coast `elapsedMs` after release. */
export function sampleDecay(
  value: number,
  velocityPxPerSec: number,
  elapsedMs: number,
  rate: number = DECELERATION_RATE.normal,
): { value: number; velocity: number } {
  const factor = Math.pow(rate, elapsedMs);
  const travel = ((velocityPxPerSec / 1000) * rate) / (1 - rate);
  return { value: value + travel * (1 - factor), velocity: velocityPxPerSec * factor };
}

/** Milliseconds until a coast slows below `restSpeedPxPerSec`. */
export function decayDurationMs(velocityPxPerSec: number, rate: number = DECELERATION_RATE.normal, restSpeedPxPerSec = 10): number {
  const speed = Math.abs(velocityPxPerSec);
  if (speed <= restSpeedPxPerSec) return 0;
  return Math.log(restSpeedPxPerSec / speed) / Math.log(rate);
}

/** The snap point nearest to where the release would coast to. */
export function selectSnapPoint(
  points: readonly number[],
  value: number,
  velocityPxPerSec: number,
  rate: number = DECELERATION_RATE.normal,
): number {
  if (points.length === 0) throw new Error("selectSnapPoint needs at least one snap point");
  const projected = projectDecay(value, velocityPxPerSec, rate);
  let best = points[0]!;
  for (const point of points) if (Math.abs(point - projected) < Math.abs(best - projected)) best = point;
  return best;
}

/**
 * Land a released surface on its snap point with the spring, seeded with the
 * release velocity. Returns the chosen point and the spring handle.
 */
export function runSnap(params: {
  from: number;
  velocityPxPerSec: number;
  points: readonly number[];
  rate?: number;
  spring?: ClosedFormSpringOptions;
  onUpdate: (value: number, velocity: number) => void;
  onComplete?: () => void;
}): { target: number; handle: SpringDriverHandle } {
  const target = selectSnapPoint(params.points, params.from, params.velocityPxPerSec, params.rate);
  const handle = runClosedFormSpring({
    from: params.from,
    to: target,
    options: { ...(params.spring ?? SPRING_PRESETS.default), initialVelocity: params.velocityPxPerSec },
    onUpdate: params.onUpdate,
    onComplete: params.onComplete,
  });
  return { target, handle };
}
