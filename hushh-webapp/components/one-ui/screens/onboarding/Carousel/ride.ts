import { useLayoutEffect, useRef, type Ref } from 'react';
import type { Step } from './steps';

/** One round of the ride in seconds, where it starts, and between which seconds One is well inside the screen. */
type Track = { loop: number; start: number; seen: [number, number] };
export const PHONE: Track = { loop: 24, start: 12.9, seen: [5.4, 18.6] };
export const DESKTOP: Track = { loop: 41, start: 17.04, seen: [7.7, 33.3] };

// Only a deliberate step change in this mounted carousel carries the position
// forward. A reload, a different layout or a fresh visit starts a new lap.
export type Arrival = { step: Step; from: number; last?: Step };
export type RideProps = { step: Step; handle: Ref<RideHandle>; arrival: Arrival | undefined };

export type RideHandle = {
  leave: (next: Step) => Arrival | undefined;
  speedOff: (done: () => void) => void;
};

export const lessMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)');

/**
 * What both layouts share. `root` goes on the element that holds the ride, `rider` on the one that makes the round.
 * `last` is the screen the person came from: its banners fall off while the new ones unroll.
 */
export function useRide(step: Step, track: Track, arrival: Arrival | undefined) {
  const root = useRef<HTMLDivElement>(null);
  const rider = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const { from, last } = arrival?.step === step ? arrival : { from: track.start };

  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);

  // The waves are SVG animations, and CSS can not stop those for people who ask for less motion.
  useLayoutEffect(() => {
    const calm = lessMotion();
    const hush = () => root.current!.querySelectorAll('svg').forEach((svg) => (calm.matches || document.hidden ? svg.pauseAnimations?.() : svg.unpauseAnimations?.()));
    hush();
    document.addEventListener('visibilitychange', hush);
    calm.addEventListener('change', hush);
    return () => {
      document.removeEventListener('visibilitychange', hush);
      calm.removeEventListener('change', hush);
    };
  }, []);

  const leave = (next: Step): Arrival | undefined => {
    const loop = rider.current?.getAnimations?.().find(
      (animation) => animation.effect?.getComputedTiming().iterations === Infinity,
    );
    const progress = loop?.effect?.getComputedTiming().progress;
    if (progress == null) return;
    const from = Math.round(progress * track.loop * 100) / 100;
    if (from <= track.seen[0] || from >= track.seen[1]) return;
    return { step: next, last: step, from };
  };

  /** Runs `tick` with the seconds passed, once per frame, until it returns false. */
  const everyFrame = (tick: (seconds: number) => boolean) => {
    const t0 = performance.now();
    const run = (now: number) => {
      if (!root.current) return;
      if (tick((now - t0) / 1000)) frame.current = requestAnimationFrame(run);
    };
    frame.current = requestAnimationFrame(run);
  };

  return { root, rider, from, last, leave, everyFrame };
}
