import { act } from "@testing-library/react";
import { vi } from "vitest";

export type StubAnimation = {
  element: Element;
  keyframes: Keyframe[];
  duration: number;
  currentTime: number;
  cancelled: boolean;
  finished: boolean;
  onfinish: (() => void) | null;
  cancel: () => void;
};

/** Record Web Animations (jsdom has none) so a test can read and finish springs. */
export function installAnimationStub() {
  const animations: StubAnimation[] = [];
  const prototype = Element.prototype as Element & { animate?: Element["animate"] };
  const original = prototype.animate;
  prototype.animate = function animate(this: Element, keyframes, options) {
    const duration = typeof options === "number" ? options : Number(options?.duration ?? 0);
    const animation: StubAnimation = {
      element: this,
      keyframes: keyframes as Keyframe[],
      duration,
      currentTime: 0,
      cancelled: false,
      finished: false,
      onfinish: null,
      cancel() { this.cancelled = true; },
    };
    animations.push(animation);
    return animation as unknown as Animation;
  };
  return {
    animations,
    /** Run every live spring to rest. */
    finishAnimations() {
      act(() => {
        for (const animation of animations) {
          if (animation.cancelled || animation.finished) continue;
          animation.finished = true;
          animation.currentTime = animation.duration;
          animation.onfinish?.();
        }
      });
    },
    restore() {
      if (original) prototype.animate = original;
      else delete prototype.animate;
    },
  };
}

/**
 * Deterministic frames for gesture tests: animation frames run only when the
 * test paints one, and Web Animations are recorded so a test can read a
 * spring's keyframes and finish it explicitly.
 */
export function installDrawerMotionKit() {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  const stub = installAnimationStub();
  return {
    ...stub,
    /** Number of frames waiting to paint. */
    pendingFrames: () => frames.size,
    /** Paint one frame (callbacks queued by this frame wait for the next). */
    paintFrame() {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => { for (const callback of callbacks) callback(performance.now()); });
    },
  };
}
