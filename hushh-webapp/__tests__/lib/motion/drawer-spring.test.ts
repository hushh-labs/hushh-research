// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  runCompositorSpring,
  sampleClosedFormSpring,
  SPRING_PRESETS,
  springLinearEasing,
  springSettleSeconds,
} from "@hushh/morphy/physics/closed-form-spring";
import { createFrameWriter, rubberBand, softCeiling, trackedDistance } from "@hushh/morphy/physics/gesture-frame";
import { installAnimationStub } from "../../components/drawer-motion-test-kit";

const drawer = SPRING_PRESETS.drawer;

describe("drawer spring preset", () => {
  it("is critically damped and settles like a UIKit drawer (0.35 to 0.5 s)", () => {
    expect(drawer.bounce).toBe(0);
    const settled = springSettleSeconds(drawer, 0.01);
    expect(settled).toBeGreaterThanOrEqual(0.35);
    expect(settled).toBeLessThanOrEqual(0.5);
    // No overshoot from rest.
    for (let t = 0; t <= 1; t += 0.01) {
      expect(sampleClosedFormSpring(0, 320, t, { ...drawer, restDelta: 0 }).value).toBeLessThanOrEqual(320);
    }
  });

  it("leaves the finger with the finger's velocity (C1 at release)", () => {
    for (const velocity of [-2400, -600, 0, 900, 3000]) {
      const options = { ...drawer, initialVelocity: velocity, restDelta: 0, restSpeed: 0 };
      const dt = 1e-5;
      const slope = (sampleClosedFormSpring(120, 320, dt, options).value - 120) / dt;
      expect(slope).toBeCloseTo(velocity, -1);
      expect(sampleClosedFormSpring(120, 320, 1e-5, options).velocity).toBeCloseTo(velocity, -1);
    }
  });

  it("is the exact easing the side-pane CSS uses for tap open and close", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");
    const { durationMs, easing } = springLinearEasing(drawer);
    expect(css).toContain(`--motion-spring-drawer-duration: ${durationMs}ms;`);
    expect(css).toContain(`--motion-spring-drawer-ease: ${easing};`);
    expect(css).toMatch(/@supports \(transition-timing-function: linear\(0, 1\)\) \{\s*:root \{\s*--motion-side-pane-enter-duration: var\(--motion-spring-drawer-duration\);/);
  });
});

describe("compositor spring driver", () => {
  let stub: ReturnType<typeof installAnimationStub>;
  afterEach(() => {
    stub?.restore();
    vi.restoreAllMocks();
  });

  it("drives panel and scrim on one timeline and holds the endpoint underneath (no finish flash)", () => {
    stub = installAnimationStub();
    const panel = document.createElement("div");
    const scrim = document.createElement("div");
    const done = vi.fn();
    runCompositorSpring({
      tracks: [
        { element: panel, property: "transform", format: (v) => `translate3d(${v - 320}px, 0, 0)` },
        { element: scrim, property: "opacity", format: (v) => String(v / 320) },
      ],
      from: 100,
      to: 320,
      options: { ...drawer, initialVelocity: 1500 },
      onComplete: done,
    });
    const [a, b] = stub.animations;
    expect(a!.duration).toBe(b!.duration);
    expect(a!.keyframes.length).toBe(b!.keyframes.length);
    expect(a!.keyframes[0]!.transform).toBe("translate3d(-220px, 0, 0)");
    expect(b!.keyframes.at(-1)!.opacity).toBe("1");
    expect(panel.style.transform).toBe("translate3d(0px, 0, 0)");
    expect(scrim.style.opacity).toBe("1");
    stub.finishAnimations();
    expect(done).toHaveBeenCalledOnce();
  });

  it("commits the exact drawn sample on interrupt so a re-grab continues from it", () => {
    stub = installAnimationStub();
    const panel = document.createElement("div");
    const handle = runCompositorSpring({
      tracks: [{ element: panel, property: "transform", format: (v) => `translate3d(${v}px, 0, 0)` }],
      from: 0,
      to: 300,
      options: drawer,
    });
    stub.animations[0]!.currentTime = 120;
    const expected = sampleClosedFormSpring(0, 300, 0.12, drawer);
    expect(handle.getState().value).toBeCloseTo(expected.value, 6);
    handle.cancel();
    expect(stub.animations[0]!.cancelled).toBe(true);
    expect(panel.style.transform).toBe(`translate3d(${expected.value}px, 0, 0)`);
    expect(handle.getState()).toMatchObject({ running: false, value: expected.value });
  });

  it("jumps to rest under reduced motion", () => {
    stub = installAnimationStub();
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("reduce") } as MediaQueryList));
    const panel = document.createElement("div");
    const done = vi.fn();
    runCompositorSpring({
      tracks: [{ element: panel, property: "transform", format: (v) => `translate3d(${v}px, 0, 0)` }],
      from: 0, to: 300, options: drawer, onComplete: done,
    });
    expect(stub.animations).toHaveLength(0);
    expect(panel.style.transform).toBe("translate3d(300px, 0, 0)");
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("gesture frame discipline", () => {
  it("writes once per frame with the latest finger position", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const write = vi.fn();
    const writer = createFrameWriter(write);
    for (let x = 0; x < 12; x += 1) writer.schedule(x);
    expect(write).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames.shift()!(0);
    expect(write).toHaveBeenCalledExactlyOnceWith(11);
    writer.schedule(20);
    writer.flush();
    expect(write).toHaveBeenLastCalledWith(20);
    vi.restoreAllMocks();
  });

  it("tracks 1:1 inside the travel and resists, continuously, past the open end", () => {
    expect(trackedDistance(-30, 320)).toBe(0);
    expect(trackedDistance(200, 320)).toBe(200);
    expect(trackedDistance(320, 320)).toBe(320);
    expect(trackedDistance(400, 320)).toBeGreaterThan(320);
    expect(trackedDistance(400, 320)).toBeLessThan(400);
    expect(trackedDistance(10_000, 320)).toBeLessThan(360);
    expect(rubberBand(1)).toBeCloseTo(0.55, 1);
    // The spring's soft ceiling has slope 1 at the edge (no velocity kink).
    expect((softCeiling(320.001, 320) - 320) / 0.001).toBeCloseTo(1, 2);
  });
});
