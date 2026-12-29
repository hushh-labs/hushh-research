// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { afterMotion, beginMotion, isMotionActive } from "../src/physics/motion-activity";
import { runClosedFormSpring, runCompositorSpring } from "../src/physics/closed-form-spring";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(isMotionActive()).toBe(false);
});

describe("motion activity", () => {
  it("runs idle work synchronously and waits for the last overlapping owner", () => {
    const task = vi.fn();
    afterMotion(task)();
    expect(task).toHaveBeenCalledOnce();
    const first = beginMotion();
    const second = beginMotion();
    afterMotion(task);
    first();
    first();
    expect(isMotionActive()).toBe(true);
    expect(task).toHaveBeenCalledOnce();
    second();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("allows cancellation and bounds each wait even when motion continues", () => {
    vi.useFakeTimers();
    const end = beginMotion();
    const task = vi.fn();
    const cancelled = vi.fn();
    afterMotion(task);
    const cancel = afterMotion(cancelled);
    cancel();
    vi.advanceTimersByTime(119);
    expect(task).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(task).toHaveBeenCalledOnce();
    expect(isMotionActive()).toBe(true);
    end();
    expect(task).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("leaves remaining work queued if an idle task starts another motion", () => {
    const end = beginMotion();
    let finish = () => {};
    afterMotion(() => { finish = beginMotion(); });
    const task = vi.fn();
    afterMotion(task);
    end();
    expect(task).not.toHaveBeenCalled();
    finish();
    expect(task).toHaveBeenCalledOnce();
  });
});

const defaults = { from: 0, to: 1, onUpdate: () => {} };
function track() {
  return { element: document.createElement("div"), property: "opacity" as const, format: String };
}

describe("spring ownership", () => {
  it("balances RAF completion, cancellation and interruption inside an update", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const complete = vi.fn();
    runClosedFormSpring({ ...defaults, onComplete: complete });
    const second = runClosedFormSpring({ ...defaults, onUpdate: () => second.cancel() });
    expect(isMotionActive()).toBe(true);
    frames[0]!(performance.now() + 2000);
    expect(complete).toHaveBeenCalledOnce();
    expect(isMotionActive()).toBe(true);
    frames[1]!(performance.now());
    expect(frames).toHaveLength(2);
    expect(isMotionActive()).toBe(false);
  });

  it("releases the frame owner if a presentation callback throws", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    const spring = runClosedFormSpring({ ...defaults, onUpdate: () => { throw new Error("paint"); } });
    expect(() => frames[0]!(performance.now())).toThrow("paint");
    expect(spring.getState().running).toBe(false);
  });

  it("does not claim reduced-motion or empty-track completions", () => {
    const task = vi.fn(() => expect(isMotionActive()).toBe(false));
    runCompositorSpring({ ...defaults, tracks: [], onComplete: task });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    runClosedFormSpring({ ...defaults, onComplete: task });
    runCompositorSpring({ ...defaults, tracks: [track()], onComplete: task });
    expect(task).toHaveBeenCalledTimes(3);
  });

  it.each(["finish", "cancel", "native cancel"])("ends a compositor group once on %s", mode => {
    const animation = { cancel: vi.fn(), currentTime: 10, onfinish: () => {}, oncancel: () => {} };
    const lead = track();
    lead.element.animate = () => animation as unknown as Animation;
    const follower = track();
    const cancelFollower = vi.fn();
    follower.element.animate = () => ({ cancel: cancelFollower }) as unknown as Animation;
    const complete = vi.fn();
    const handle = runCompositorSpring({ ...defaults, tracks: [lead, follower], onComplete: complete });
    const idle = vi.fn();
    afterMotion(idle);
    expect(idle).not.toHaveBeenCalled();
    if (mode === "finish") animation.onfinish();
    else if (mode === "native cancel") animation.oncancel();
    else handle.cancel();
    expect(idle).toHaveBeenCalledOnce();
    animation.onfinish();
    handle.cancel();
    expect(complete).toHaveBeenCalledTimes(mode === "finish" ? 1 : 0);
    expect(cancelFollower).toHaveBeenCalledTimes(mode === "finish" ? 0 : 1);
    expect(handle.getState().running).toBe(false);
  });

  it("hands partial compositor failure to RAF without leaking a motion", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const first = track();
    const second = track();
    const cancel = vi.fn();
    first.element.animate = () => ({ cancel }) as unknown as Animation;
    second.element.animate = () => { throw new Error("unsupported track"); };
    const fallback = runCompositorSpring({ ...defaults, tracks: [first, second] });
    expect(cancel).toHaveBeenCalledOnce();
    expect(isMotionActive()).toBe(true);
    fallback.cancel();
    expect(isMotionActive()).toBe(false);
  });
});
