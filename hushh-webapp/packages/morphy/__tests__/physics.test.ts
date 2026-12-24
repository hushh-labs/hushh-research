import { describe, expect, it } from "vitest";
import {
  createGestureRecognizer,
  DECELERATION_RATE,
  decayDurationMs,
  projectDecay,
  sampleDecay,
  selectSnapPoint,
  SPRING_PRESETS,
  springLinearEasing,
  springSettleSeconds,
} from "@hushh/morphy/physics";

const at = (x: number, y: number, timeMs: number) => ({ x, y, timeMs });

describe("spring presets", () => {
  it("are critically damped except the single press preset", () => {
    for (const [name, preset] of Object.entries(SPRING_PRESETS)) {
      if (name === "press") expect(preset.bounce).toBeGreaterThan(0);
      else expect(preset.bounce ?? 0).toBe(0);
    }
  });

  it("emits a monotonic linear() curve for critically damped presets", () => {
    const { easing, durationMs } = springLinearEasing(SPRING_PRESETS.drawer);
    const stops = easing.slice("linear(".length, -1).split(",").map(Number);
    expect(durationMs).toBe(Math.round(springSettleSeconds(SPRING_PRESETS.drawer) * 1000));
    for (let i = 1; i < stops.length; i += 1) expect(stops[i]).toBeGreaterThanOrEqual(stops[i - 1]!);
    expect(stops.at(-1)).toBe(1);
  });
});

describe("gesture recognizer", () => {
  it("tracks 1:1 from the recognition point with no slop jump", () => {
    const g = createGestureRecognizer({ axis: "x", slopPx: 10 });
    expect(g.begin(at(100, 100, 0))).toBe("possible");
    expect(g.move(at(105, 100, 8)).phase).toBe("possible");
    const recognized = g.move(at(112, 101, 16));
    expect(recognized.phase).toBe("tracking");
    expect(recognized.offset).toBe(0);
    expect(g.move(at(142, 101, 32)).offset).toBe(30);
  });

  it("fails a pan outside the horizontal cone", () => {
    const g = createGestureRecognizer({ axis: "x", coneDeg: 24, slopPx: 10 });
    g.begin(at(0, 0, 0));
    expect(g.move(at(8, 8, 16)).phase).toBe("failed");
  });

  it("fails a pan in the wrong direction", () => {
    const g = createGestureRecognizer({ axis: "x", direction: 1 });
    g.begin(at(50, 0, 0));
    expect(g.move(at(30, 0, 16)).phase).toBe("failed");
  });

  it("refuses to start inside the scroll-first lockout", () => {
    const g = createGestureRecognizer({ axis: "x", scrollLockoutMs: 180 });
    expect(g.begin(at(0, 0, 1000), { lastScrollAtMs: 900 })).toBe("failed");
    expect(g.begin(at(0, 0, 1000), { lastScrollAtMs: 800 })).toBe("possible");
  });

  it("only recognizes touches that start in the edge lane", () => {
    const g = createGestureRecognizer({ axis: "x", edge: { side: "left", lanePx: 28 } });
    expect(g.begin(at(40, 0, 0))).toBe("failed");
    expect(g.begin(at(20, 0, 0))).toBe("possible");
    const right = createGestureRecognizer({ axis: "x", edge: { side: "right", lanePx: 28, viewportPx: 390 } });
    expect(right.begin(at(380, 0, 0))).toBe("possible");
    expect(right.begin(at(300, 0, 0))).toBe("failed");
  });

  it("rubber-bands travel beyond its bounds", () => {
    const g = createGestureRecognizer({ axis: "x", slopPx: 1, bounds: { min: 0, max: 100 } });
    g.begin(at(0, 0, 0));
    g.move(at(1, 0, 8));
    const past = g.move(at(201, 0, 16));
    expect(past.rawOffset).toBe(200);
    expect(past.offset).toBeGreaterThan(100);
    expect(past.offset).toBeLessThan(140);
  });

  it("reports a flick only past the distance and velocity floors", () => {
    const g = createGestureRecognizer({ axis: "x", slopPx: 1 });
    g.begin(at(0, 0, 0));
    g.move(at(2, 0, 8));
    g.move(at(40, 0, 24));
    g.move(at(80, 0, 40));
    const release = g.end(41);
    expect(release.phase).toBe("ended");
    expect(release.velocity).toBeGreaterThan(400);
    expect(release.flick).toBe(1);

    const slow = createGestureRecognizer({ axis: "x", slopPx: 1 });
    slow.begin(at(0, 0, 0));
    slow.move(at(2, 0, 8));
    slow.move(at(20, 0, 2000));
    expect(slow.end(2001).flick).toBe(0);
  });
});

describe("momentum and snap points", () => {
  it("projects a coast with UIScrollView's normal deceleration", () => {
    expect(projectDecay(0, 1000, DECELERATION_RATE.normal)).toBeCloseTo(499, 0);
    expect(sampleDecay(0, 1000, 0).value).toBe(0);
    expect(sampleDecay(0, 1000, 1e6).value).toBeCloseTo(projectDecay(0, 1000), 3);
    expect(decayDurationMs(5)).toBe(0);
    expect(decayDurationMs(1000)).toBeGreaterThan(0);
  });

  it("picks the snap point nearest the projected rest", () => {
    const detents = [0, 300, 600];
    expect(selectSnapPoint(detents, 280, 0)).toBe(300);
    expect(selectSnapPoint(detents, 280, 900)).toBe(600);
    expect(selectSnapPoint(detents, 320, -900)).toBe(0);
  });
});
