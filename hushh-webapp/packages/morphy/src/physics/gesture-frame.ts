import type { SpringDriverHandle } from "./closed-form-spring";

/**
 * Frame discipline for finger-tracked surfaces. A touch handler records the
 * latest position; one animation-frame callback applies it. Many move events
 * inside one frame therefore cost one style write, and no move event reads
 * layout or commits React.
 */
export type FrameWriter = {
  schedule: (value: number) => void;
  /** Apply a pending value now (release must start from the drawn position). */
  flush: () => void;
  cancel: () => void;
};

export function createFrameWriter(write: (value: number) => void): FrameWriter {
  let pending: number | null = null;
  let frame = 0;
  const run = () => {
    frame = 0;
    const value = pending;
    pending = null;
    if (value !== null) write(value);
  };
  return {
    schedule(value) {
      pending = value;
      if (!frame) frame = window.requestAnimationFrame(run);
    },
    flush() {
      if (frame) window.cancelAnimationFrame(frame);
      run();
    },
    cancel() {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      pending = null;
    },
  };
}

/** UIScrollView's resistance past an end: 1:0.55 at first, never past `dimension`. */
export function rubberBand(overshoot: number, dimension = 40): number {
  if (overshoot <= 0) return 0;
  return (1 - 1 / ((overshoot * 0.55) / dimension + 1)) * dimension;
}

/** Finger distance mapped onto a panel with travel [0, max]: clamp below, resist above. */
export function trackedDistance(raw: number, max: number): number {
  if (raw <= 0) return 0;
  return raw <= max ? raw : max + rubberBand(raw - max);
}

/** C1-continuous soft ceiling for a spring that carries a flick past its end. */
export function softCeiling(value: number, max: number, dimension = 24): number {
  return value <= max ? value : max + dimension * (1 - Math.exp(-(value - max) / dimension));
}

/**
 * Run `task` after the current frame has been presented, so bookkeeping a
 * drag needs (native shell isolation, React subscribers) never shares the
 * first moved frame. Returns a cancel function.
 */
export function afterNextPaint(task: () => void): () => void {
  let timer = 0;
  let cancelled = false;
  const frame = window.requestAnimationFrame(() => {
    if (cancelled) return;
    timer = window.setTimeout(() => {
      if (!cancelled) task();
    }, 0);
  });
  return () => {
    cancelled = true;
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
  };
}

const springs = new WeakMap<HTMLElement, SpringDriverHandle>();

/** One spring owns a surface at a time; a new owner or a re-grab interrupts it. */
export function claimSurfaceSpring(element: HTMLElement, handle: SpringDriverHandle) {
  const previous = springs.get(element);
  if (previous && previous !== handle) previous.cancel();
  springs.set(element, handle);
}

/** Stop the surface's running spring at its drawn value and return that value. */
export function interruptSurfaceSpring(element: HTMLElement): number | null {
  const current = springs.get(element);
  if (!current) return null;
  springs.delete(element);
  if (!current.getState().running) return null;
  current.cancel();
  return current.getState().value;
}

export function surfaceSpringRunning(element: HTMLElement): boolean {
  return springs.get(element)?.getState().running === true;
}

export function surfaceSpringOwnedBy(element: HTMLElement, handle: SpringDriverHandle): boolean {
  return springs.get(element) === handle;
}

export function releaseSurfaceSpring(element: HTMLElement, handle: SpringDriverHandle) {
  if (springs.get(element) === handle) springs.delete(element);
}
